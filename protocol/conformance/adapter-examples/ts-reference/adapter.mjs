#!/usr/bin/env node
// ClassRupted conformance adapter over the repository's canonical TypeScript packages (READ-ONLY).
//
// Protocol: protocol/conformance/ADAPTER-PROTOCOL.md (JSON Lines on stdin/stdout, version 1).
// Scope: CC-1 (codec), CC-2 (crypto), CC-3 & CC-4 (constants, errors, envelopes),
//        CC-5 (RFC 9421 request signatures), CC-6a (cycle matching), CC-6b (local matching).
//
// Prerequisites: Node >= 22.18 (native TypeScript type stripping) and workspace `node_modules`
// installed (`corepack pnpm install --frozen-lockfile`). Run with `TZ=UTC` so V8 `Date.parse`
// matches the UTC oracle for offset-less `createdAt` forms.
//
//   TZ=UTC cr-conformance run --adapter --class CC-1 --class CC-2 --class CC-3 --class CC-4 \
//       --class CC-5 --class CC-6a --class CC-6b -- \
//       node protocol/conformance/adapter-examples/ts-reference/adapter.mjs
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { jsonLines } from '../wasm-common/lines.mjs';

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 18)) {
  process.stderr.write(`ts-reference adapter requires Node >= 22.18, found ${process.versions.node}\n`);
  process.exit(2);
}

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(process.env.CLASSRUPTED_ROOT || path.resolve(here, '../../../..'));
const loadPkg = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);

// Import repository TypeScript packages read-only.
const [kernel, sec, fed, dedup, mutiny, blindmatch] = await Promise.all([
  loadPkg('packages/kernel/src/index.ts'),
  loadPkg('packages/security/src/index.ts'),
  loadPkg('packages/federation/src/protocol/signatures/index.ts'),
  loadPkg('packages/federation/src/relay_sync/dedup/index.ts'),
  loadPkg('packages/mutiny/src/cycle_matching/index.ts'),
  loadPkg('packages/blindmatch/src/local_matching/matcher/index.ts'),
]);

// Load the single-source error catalogue for mapping Mutiny engine errors (type, message) -> code.
const catalogPath = path.join(ROOT, 'protocol/schemas/error-codes.json');
const catalogDoc = JSON.parse(readFileSync(catalogPath, 'utf8'));
const MATCHING_ERROR_MAP = new Map();
for (const entry of catalogDoc.matching ?? []) {
  if (entry.tsKind && entry.tsMessage && entry.code) {
    MATCHING_ERROR_MAP.set(`${entry.tsKind}\0${entry.tsMessage}`, entry.code);
  }
}

// Wire error tables exposed by `errors.describe` (common + federation_signature + security_signature).
const WIRE_ERRORS = {
  ...kernel.COMMON_ERRORS,
  ...fed.federationSignatureErrors.codes,
  ...sec.securitySignatureErrors.codes,
};

const PROTOCOL = 1;
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const F64_BUF = new Float64Array(1);
const U64_BUF = new BigUint64Array(F64_BUF.buffer);

class BadRequest extends Error {}

class ProtocolReject extends Error {
  constructor(code, extra = {}) {
    super(code);
    this.code = code;
    this.extra = extra;
  }
}

function need(obj, key, check = null) {
  if (obj === null || typeof obj !== 'object' || !(key in obj)) {
    throw new BadRequest(`missing input member \`${key}\``);
  }
  const v = obj[key];
  if (check && !check(v)) {
    throw new BadRequest(`input member \`${key}\` has the wrong type`);
  }
  return v;
}

const isStr = (v) => typeof v === 'string';
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isArr = (v) => Array.isArray(v);

function hexEncode(bytes) {
  return Buffer.from(bytes).toString('hex');
}

function hexDecode(s, label = 'hex') {
  if (typeof s !== 'string' || s.length % 2 !== 0 || (s.length > 0 && !/^[0-9a-fA-F]+$/.test(s))) {
    throw new BadRequest(`\`${label}\` is not valid even-length hex`);
  }
  return new Uint8Array(Buffer.from(s, 'hex'));
}

function makeClock(desc) {
  if (!isObj(desc) || !isStr(desc.kind)) throw new BadRequest('bad clock descriptor');
  switch (desc.kind) {
    case 'zero':
      return () => 0;
    case 'tick': {
      if (!isNum(desc.step)) throw new BadRequest('clock `tick` needs numeric `step`');
      let t = 0;
      return () => (t += desc.step) - desc.step;
    }
    case 'list': {
      if (!isArr(desc.values) || desc.values.length === 0) throw new BadRequest('clock `list` needs values');
      let i = 0;
      return () => desc.values[Math.min(i++, desc.values.length - 1)];
    }
    case 'nan':
      return () => Number.NaN;
    case 'infinity':
      return () => Number.POSITIVE_INFINITY;
    default:
      throw new BadRequest(`unknown clock kind \`${desc.kind}\``);
  }
}

function headersObject(pairs) {
  if (!isArr(pairs)) throw new BadRequest('`headers` is not an array');
  const out = {};
  for (const pair of pairs) {
    if (!isArr(pair) || pair.length !== 2 || !isStr(pair[0]) || !isStr(pair[1])) {
      throw new BadRequest('a header is not a [name, value] pair of strings');
    }
    Object.defineProperty(out, pair[0], {
      value: pair[1],
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

// ---- CC-1: Codec -------------------------------------------------------------------------------

function opJsonParseStrict(inp) {
  const bytes = hexDecode(need(inp, 'input_hex', isStr), 'input_hex');
  let opts = {};
  if ('options' in inp && inp.options !== undefined) {
    if (!isObj(inp.options)) throw new BadRequest('`options` is not an object');
    opts = inp.options;
  }
  let text;
  try {
    text = UTF8_DECODER.decode(bytes);
  } catch {
    throw new ProtocolReject('CODEC_REJECTED', { reason: 'invalid_utf8' });
  }
  try {
    const v = sec.parseStrictJson(text, opts);
    const canonOpts = opts.maxDepth === undefined ? {} : { maxDepth: opts.maxDepth };
    const canonical = sec.jcs(v, canonOpts);
    return { canonical };
  } catch (e) {
    throw new ProtocolReject('CODEC_REJECTED', { message: String(e?.message ?? e) });
  }
}

function opJcsNumber(inp) {
  const bitsHex = need(inp, 'bits_hex', isStr);
  if (!/^[0-9a-fA-F]{16}$/.test(bitsHex)) {
    throw new BadRequest('`bits_hex` is not a 16-digit hex number');
  }
  U64_BUF[0] = BigInt('0x' + bitsHex);
  try {
    return { text: sec.jcs(F64_BUF[0]) };
  } catch (e) {
    throw new ProtocolReject('CODEC_REJECTED', { message: String(e?.message ?? e) });
  }
}

function opBase64Encode(url) {
  return (inp) => {
    const bytes = hexDecode(need(inp, 'bytes_hex', isStr), 'bytes_hex');
    return { text: url ? sec.encodeBase64url(bytes) : sec.encodeBase64(bytes) };
  };
}

function opBase64Decode(url) {
  return (inp) => {
    const text = need(inp, 'text', isStr);
    const maxBytes = need(inp, 'max_bytes', (v) => Number.isInteger(v) && v >= 0);
    try {
      const bytes = url ? sec.decodeBase64url(text, maxBytes) : sec.decodeBase64(text, maxBytes);
      return { bytes_hex: hexEncode(bytes) };
    } catch (e) {
      throw new ProtocolReject('CODEC_REJECTED', { message: String(e?.message ?? e) });
    }
  };
}

// ---- CC-2: Crypto ------------------------------------------------------------------------------

function opEd25519PublicKey(inp) {
  const seed = hexDecode(need(inp, 'seed_hex', isStr), 'seed_hex');
  if (seed.length !== 32) throw new BadRequest('`seed_hex` is not 32 bytes');
  return { pk_hex: hexEncode(sec.ed25519GetPublicKey(seed)) };
}

function opEd25519Sign(inp) {
  const seed = hexDecode(need(inp, 'seed_hex', isStr), 'seed_hex');
  if (seed.length !== 32) throw new BadRequest('`seed_hex` is not 32 bytes');
  const msg = hexDecode(need(inp, 'msg_hex', isStr), 'msg_hex');
  return { sig_hex: hexEncode(sec.ed25519Sign(msg, seed)) };
}

function opEd25519VerifyStrict(inp) {
  const pk = hexDecode(need(inp, 'pk_hex', isStr), 'pk_hex');
  const msg = hexDecode(need(inp, 'msg_hex', isStr), 'msg_hex');
  const sig = hexDecode(need(inp, 'sig_hex', isStr), 'sig_hex');
  if (sec.ed25519VerifyStrict(sig, msg, pk)) return {};
  throw new ProtocolReject('FED_SIGNATURE_INVALID');
}

function opDidEncode(inp) {
  const pk = hexDecode(need(inp, 'pk_hex', isStr), 'pk_hex');
  const r = fed.didKeyEncode(pk);
  if (r.ok) return { did: r.value };
  throw new ProtocolReject(r.error.code);
}

function opDidDecode(inp) {
  const did = need(inp, 'did', isStr);
  const r = fed.didKeyDecode(did);
  if (r.ok) return { pk_hex: hexEncode(r.value) };
  throw new ProtocolReject(r.error.code);
}

// ---- CC-3 & CC-4: Constants, Errors & Envelopes ------------------------------------------------

function opConstantsGet() {
  return {
    limits: {
      MAX_PROTOCOL_ENVELOPE_BYTES: fed.MAX_PROTOCOL_ENVELOPE_BYTES,
      MAX_PROTOCOL_ENVELOPE_DEPTH: fed.MAX_PROTOCOL_ENVELOPE_DEPTH,
      MAX_EXT_BYTES: fed.MAX_EXT_BYTES,
      MAX_CRIT_ITEMS: fed.MAX_CRIT_ITEMS,
      REQUEST_WINDOW_SEC: fed.REQUEST_WINDOW_SEC,
      NONCE_TTL_SEC: fed.NONCE_TTL_SEC,
      MAX_PAYLOAD_BYTES: sec.MAX_PAYLOAD_BYTES,
    },
    strings: {
      RELAY_REQUEST_TAG: fed.RELAY_REQUEST_TAG,
      ENVELOPE_FORMAT: sec.ENVELOPE_FORMAT,
    },
  };
}

function opErrorsDescribe(inp) {
  const code = need(inp, 'code', isStr);
  if (!Object.hasOwn(WIRE_ERRORS, code)) {
    throw new ProtocolReject('UNKNOWN_ERROR_CODE');
  }
  const spec = WIRE_ERRORS[code];
  return { status: spec.status, retryable: spec.retryable };
}

function opCreatedAtParse(inp) {
  // Exact check performed by `packages/federation/src/protocol/signatures/envelope.ts` (L304, L477).
  // TS has no portable/compat profile flag; any divergence under `--profile portable` is genuine (KD-07).
  const value = need(inp, 'value', isStr);
  return { valid: Number.isFinite(Date.parse(value)) };
}

function opEnvelopeVerify(inp) {
  const understood = need(inp, 'understood_ext', isArr);
  if (!understood.every(isStr)) throw new BadRequest('`understood_ext` has a non-string member');
  let raw;
  if ('bytes_hex' in inp && inp.bytes_hex !== undefined) {
    raw = hexDecode(need(inp, 'bytes_hex', isStr), 'bytes_hex');
  } else {
    raw = need(inp, 'envelope_json', isStr);
  }
  const r = fed.verifyProtocolEnvelope(raw, { understoodExt: understood });
  if (r.ok) {
    return {
      cid: r.value.cid,
      author: r.value.author,
      signer_key: r.value.signerKey,
    };
  }
  throw new ProtocolReject(r.error.code, { fields: r.error.fields ?? [] });
}

function opEnvelopeSign(inp) {
  const seed = hexDecode(need(inp, 'seed_hex', isStr), 'seed_hex');
  if (seed.length !== 32) throw new BadRequest('`seed_hex` is not 32 bytes');
  const draftIn = need(inp, 'draft', isObj);
  const signerKey =
    'signer_key' in inp && inp.signer_key !== undefined && inp.signer_key !== null
      ? need(inp, 'signer_key', isStr)
      : undefined;
  const draft = { v: 1, ...draftIn };
  const r = fed.signProtocolEnvelope(draft, seed, signerKey);
  if (r.ok) {
    const canonical = Buffer.from(sec.canonicalizeBytes(r.value)).toString('utf8');
    return { canonical, cid: r.value.cid, sig: r.value.sig };
  }
  throw new ProtocolReject(r.error.code, { fields: r.error.fields ?? [] });
}

// ---- CC-5: Request Signatures (RFC 9421 / RFC 9530) --------------------------------------------

function opRequestContentDigest(inp) {
  const body = hexDecode(need(inp, 'body_hex', isStr), 'body_hex');
  return { header: fed.computeContentDigest(body) };
}

function opRequestVerifyDigest(inp) {
  const header = need(inp, 'header', isStr);
  const body = hexDecode(need(inp, 'body_hex', isStr), 'body_hex');
  return { valid: fed.verifyContentDigest(header, body) };
}

function opRequestSignatureBase(inp) {
  const method = need(inp, 'method', isStr);
  const targetUri = need(inp, 'target_uri', isStr);
  const headers = headersObject(need(inp, 'headers', isArr));
  const covered = need(inp, 'covered', isArr);
  if (!covered.every(isStr)) throw new BadRequest('`covered` has a non-string member');
  const tail = need(inp, 'params_tail', isStr);
  const r = fed.buildRfc9421SignatureBase({ method, targetUri, headers }, covered, tail);
  if (r.ok) return { base: r.value };
  // Per ADAPTER-PROTOCOL.md §4.4, signature_base failure carries no `reason`.
  throw new ProtocolReject('FEDERATION_REQUEST_SIGNATURE_INVALID');
}

function opRequestSign(inp) {
  const seed = hexDecode(need(inp, 'seed_hex', isStr), 'seed_hex');
  if (seed.length !== 32) throw new BadRequest('`seed_hex` is not 32 bytes');
  const keyid = need(inp, 'keyid', isStr);
  const nonce = need(inp, 'nonce', isStr);
  const rawNow = need(inp, 'now_ms');
  const nowMs = rawNow === null ? Number.NaN : rawNow;
  const reqObj = need(inp, 'request', isObj);
  const method = need(reqObj, 'method', isStr);
  const targetUri = need(reqObj, 'target_uri', isStr);
  const headers = headersObject(need(reqObj, 'headers', isArr));
  const body = 'body_hex' in reqObj && reqObj.body_hex !== undefined ? hexDecode(reqObj.body_hex, 'body_hex') : new Uint8Array(0);
  const optsIn = need(inp, 'options', isObj);
  const opts = {};
  if ('profile' in optsIn && optsIn.profile !== undefined) opts.profile = optsIn.profile;
  if ('expires_in_sec' in optsIn && optsIn.expires_in_sec !== undefined) {
    opts.expiresInSec = optsIn.expires_in_sec === null ? Number.NaN : optsIn.expires_in_sec;
  }
  const r = fed.signRequest({ method, targetUri, headers, body }, seed, keyid, nonce, nowMs, opts);
  if (r.ok) {
    return {
      signature_input: r.value['Signature-Input'],
      signature: r.value.Signature,
      content_digest: r.value['Content-Digest'],
    };
  }
  // Per ADAPTER-PROTOCOL.md §4.4, request.sign failure carries no `reason`.
  throw new ProtocolReject('FEDERATION_REQUEST_SIGNATURE_INVALID');
}

async function opRequestVerifySequence(inp) {
  const keys = need(inp, 'keys', isObj);
  const throwsSet = new Set(need(inp, 'resolver_throws', isArr));
  const preload = need(inp, 'preload_nonces', isArr);
  const steps = need(inp, 'steps', isArr);
  const reqProfile =
    'request_profile' in inp && inp.request_profile !== undefined && inp.request_profile !== null
      ? need(inp, 'request_profile', isStr)
      : undefined;

  const store = fed.createInMemoryNonceStore();
  for (const p of preload) {
    const exp = need(p, 'expires_at_ms', isNum);
    store.checkAndInsert(need(p, 'keyid', isStr), need(p, 'nonce', isStr), exp - 1, exp);
  }

  const resolveKey = (keyid) => {
    if (throwsSet.has(keyid)) throw new Error('resolver down');
    if (!Object.hasOwn(keys, keyid)) return null;
    const entry = keys[keyid];
    const pk = hexDecode(need(entry, 'public_key_hex', isStr), 'public_key_hex');
    return { publicKey: pk, kind: need(entry, 'kind', isStr) };
  };

  const outSteps = [];
  for (const st of steps) {
    const reqObj = need(st, 'request', isObj);
    const nowMs = need(st, 'now_ms', isNum);
    const req = {
      method: need(reqObj, 'method', isStr),
      targetUri: need(reqObj, 'target_uri', isStr),
      headers: headersObject(need(reqObj, 'headers', isArr)),
      body: 'body_hex' in reqObj && reqObj.body_hex !== undefined ? hexDecode(reqObj.body_hex, 'body_hex') : new Uint8Array(0),
    };
    const outcomes = [];
    const obs = {
      metrics: {
        counter: () => ({
          inc: (labels) => outcomes.push(labels.outcome),
        }),
      },
    };
    const opts = { ...(reqProfile ? { profile: reqProfile } : {}), observability: obs };
    const r = await fed.verifyRequest(req, resolveKey, store, nowMs, opts);
    if (r.ok) {
      const stepRes = { ok: true, keyid: r.value.keyid, kind: r.value.kind };
      if (r.value.tag !== undefined) stepRes.tag = r.value.tag;
      outSteps.push(stepRes);
    } else {
      const stepRes = {
        ok: false,
        code: r.error.code,
        outcome: outcomes[0] ?? 'invalid',
      };
      if (r.error.params?.reason !== undefined) stepRes.reason = r.error.params.reason;
      outSteps.push(stepRes);
    }
  }
  return { steps: outSteps };
}

// ---- CC-6a: Cycle Matching (Mutiny) ------------------------------------------------------------

function mapMutinyError(e) {
  const key = `${e?.constructor?.name ?? ''}\0${e?.message ?? ''}`;
  const code = MATCHING_ERROR_MAP.get(key);
  if (code) return new ProtocolReject(code, { message: String(e.message) });
  return null;
}

async function opCyclesDiscover(inp) {
  const edges = need(inp, 'edges', isArr);
  const now = need(inp, 'now');
  const options = 'options' in inp && inp.options !== undefined ? need(inp, 'options', isObj) : {};
  const clockFn = makeClock(need(inp, 'clock', isObj));
  try {
    const r = await mutiny.discoverCycles(edges, { now, ...options, monotonicNow: clockFn });
    const stats = { ...r.stats };
    if (typeof stats.durationMs === 'number' && !Number.isFinite(stats.durationMs)) {
      stats.durationMs = null;
    }
    return { suggestions: r.suggestions, inputHash: r.inputHash, stats };
  } catch (e) {
    const mapped = mapMutinyError(e);
    if (mapped) throw mapped;
    throw e;
  }
}

function opCyclesCanonicalRing(inp) {
  const legs = need(inp, 'legs', isArr);
  try {
    return { ring: mutiny.canonicalRing(legs) };
  } catch (e) {
    const mapped = mapMutinyError(e);
    if (mapped) throw mapped;
    throw e;
  }
}

async function opCyclesCycleKey(inp) {
  const legs = need(inp, 'legs', isArr);
  try {
    return { key: await mutiny.cycleKey(legs) };
  } catch (e) {
    const mapped = mapMutinyError(e);
    if (mapped) throw mapped;
    throw e;
  }
}

// ---- CC-6b: Local Matching (BlindMatch) --------------------------------------------------------

function opLocalMatch(inp) {
  const criteria = need(inp, 'criteria');
  const candidates = need(inp, 'candidates');
  const rawOptions = need(inp, 'options');
  const cancelled = Boolean(inp.cancelled);
  let options = rawOptions;
  if (isObj(rawOptions)) {
    options = { ...rawOptions };
    if (cancelled) {
      const ac = new AbortController();
      ac.abort();
      options.signal = ac.signal;
    }
  }
  const r = blindmatch.matchLocalCandidates(criteria, candidates, options);
  if (r.ok) return { value: r.value };
  throw new ProtocolReject(r.error.code);
}

// ---- Chain ordering (advisory `chain-order`, CRP-ENV-070/071) ----------------------------------

function chainErrorExtra(error) {
  const extra = {};
  if (error.params?.reason !== undefined) extra.reason = error.params.reason;
  if (error.params?.cap !== undefined) extra.cap = error.params.cap;
  if (error.fields !== undefined) {
    extra.fields = error.fields.map((f) => ({ path: f.path, code: f.code }));
  }
  return extra;
}

function chainForkSummary(list) {
  return list.map((f) => {
    const out = { reason: f.reason, seq: f.seq, cid: f.cid };
    if (f.existingCid !== undefined) out.existingCid = f.existingCid;
    if (f.expectedPrev !== undefined) out.expectedPrev = f.expectedPrev;
    if (f.actualPrev !== undefined) out.actualPrev = f.actualPrev;
    return out;
  });
}

function opChainDecide(inp) {
  const envelopeText = need(inp, 'envelope', isStr);
  const viewIn = need(inp, 'view', isObj);
  const source = need(inp, 'source', isStr);
  const nowMs = need(inp, 'nowMs', isNum);

  const verified = dedup.verifyChainEnvelope(envelopeText);
  if (!verified.ok) {
    throw new ProtocolReject(verified.error.code, chainErrorExtra(verified.error));
  }
  const { bufferedEntries = [], neighbours = [], ...restView } = viewIn;
  const r = dedup.decide(
    verified.value,
    {
      knownCids: [],
      ...restView,
      head: restView.head ?? null,
      neighbours: Object.fromEntries(neighbours.map((n) => [n.seq, n])),
      bufferedEntries,
    },
    { source, nowMs },
  );
  if (r.ok) return r.value;
  throw new ProtocolReject(r.error.code, chainErrorExtra(r.error));
}

function opChainDrain(inp) {
  const head = need(inp, 'head', isObj);
  const bufferedEntries = need(inp, 'bufferedEntries', isArr);
  const r = dedup.drain(bufferedEntries, head);
  return {
    accepted: r.accepted.map((x) => x.id),
    skippedDuplicates: r.skippedDuplicates.map((x) => x.id),
    forks: chainForkSummary(r.forks),
    remaining: r.remaining.map((x) => x.id),
    head: r.head,
  };
}

function opChainExpired(inp) {
  const bufferedEntries = need(inp, 'bufferedEntries', isArr);
  const nowMs = need(inp, 'nowMs', isNum);
  const { bufferedEntries: _b, nowMs: _n, ...options } = inp;
  const r = dedup.expired(bufferedEntries, nowMs, options);
  if (!r.ok) throw new ProtocolReject(r.error.code, chainErrorExtra(r.error));
  return {
    released: r.value.released.map((x) => ({ id: x.entry.id, chainGap: x.chainGap })),
    remaining: r.value.remaining.map((x) => x.id),
    fetch: r.value.fetch,
    fetchByChain: r.value.fetchByChain,
    nextObservedNowMs: r.value.nextObservedNowMs,
  };
}

function opChainVerify(inp) {
  const links = need(inp, 'links', isArr);
  const r = dedup.verifyChain(links);
  if (!r.ok) throw new ProtocolReject(r.error.code, chainErrorExtra(r.error));
  return {
    segments: r.value.segments,
    gaps: r.value.gaps,
    forks: chainForkSummary(r.value.forks),
  };
}

// ---- Dispatch ----------------------------------------------------------------------------------

const HANDLERS = {
  'meta.hello': () => ({
    adapter: 'ts-reference',
    version: '0.1.0',
    protocol: PROTOCOL,
    ops: Object.keys(HANDLERS),
  }),
  // CC-1
  'json.parse_strict': opJsonParseStrict,
  'jcs.number': opJcsNumber,
  'base64url.encode': opBase64Encode(true),
  'base64url.decode': opBase64Decode(true),
  'base64.encode': opBase64Encode(false),
  'base64.decode': opBase64Decode(false),
  // CC-2
  'ed25519.public_key': opEd25519PublicKey,
  'ed25519.sign': opEd25519Sign,
  'ed25519.verify_strict': opEd25519VerifyStrict,
  'did.encode': opDidEncode,
  'did.decode': opDidDecode,
  // CC-3 & CC-4
  'constants.get': opConstantsGet,
  'errors.describe': opErrorsDescribe,
  'created_at.parse': opCreatedAtParse,
  'envelope.verify': opEnvelopeVerify,
  'envelope.sign': opEnvelopeSign,
  // Chain ordering (advisory)
  'chain.decide': opChainDecide,
  'chain.drain': opChainDrain,
  'chain.expired': opChainExpired,
  'chain.verify_chain': opChainVerify,
  // CC-5
  'request.content_digest': opRequestContentDigest,
  'request.verify_digest': opRequestVerifyDigest,
  'request.signature_base': opRequestSignatureBase,
  'request.sign': opRequestSign,
  'request.verify_sequence': opRequestVerifySequence,
  // CC-6a
  'cycles.discover': opCyclesDiscover,
  'cycles.canonical_ring': opCyclesCanonicalRing,
  'cycles.cycle_key': opCyclesCycleKey,
  // CC-6b
  'local.match': opLocalMatch,
};

async function handleRequest(req) {
  const id = req.id;
  const op = req.op;
  const handler = Object.hasOwn(HANDLERS, op) ? HANDLERS[op] : null;
  if (!handler) {
    return { id, ok: false, error: { code: 'ADAPTER_UNSUPPORTED', op } };
  }
  try {
    const result = await handler(req.input, req.profile);
    return { id, ok: true, result };
  } catch (e) {
    if (e instanceof ProtocolReject) {
      return { id, ok: false, error: { code: e.code, ...e.extra } };
    }
    if (e instanceof BadRequest) {
      return { id, ok: false, error: { code: 'ADAPTER_BAD_REQUEST', message: e.message } };
    }
    return {
      id,
      ok: false,
      error: { code: 'ADAPTER_INTERNAL', message: `${e?.name ?? 'Error'}: ${e?.message ?? String(e)}` },
    };
  }
}

for await (const raw of jsonLines(process.stdin)) {
  const line = raw.trim();
  if (!line) continue;
  let req;
  try {
    req = JSON.parse(line);
    if (!isObj(req) || !('id' in req)) throw new Error('not a request object');
  } catch (e) {
    process.stdout.write(
      JSON.stringify({ id: null, ok: false, error: { code: 'ADAPTER_BAD_REQUEST', message: String(e?.message ?? e) } }) +
        '\n',
    );
    continue;
  }
  const resp = await handleRequest(req);
  process.stdout.write(JSON.stringify(resp) + '\n');
}
