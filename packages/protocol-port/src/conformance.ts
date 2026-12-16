// runConformance(port, corpus): framework-agnostic protocol conformance for ANY ProtocolPort (legacy TS, Rust SDK).
// Returns data, never throws, never touches fs (corpus is supplied by the caller). Case names are stable ids:
// '<area>/<...>' with areas info|corpus|jcs|sha256|did|cid|rfc8032|sign|verify|tamper|golden.
import { canonicalizeBytes, decodeBase64url, sha256Base64url } from '@classrup/security';
import { bytesEqual, bytesToHex, cloneJson, utf8 } from './bytes.ts';
import type { ConformanceCorpus } from './corpus.ts';
import { stableStringify } from './oracles/stable-stringify.ts';
import type { EnvelopeDraft, PortResult, ProtocolPort } from './port.ts';
import {
  INVALID_ARG_CASES,
  SHA256_VECTORS,
  buildCanonVectors,
  buildCidVectors,
  buildDidDecodeVectors,
  buildDidEncodeVectors,
  buildRfc8032SignVectors,
  buildSignVectors,
  buildVerifyVectors,
  draftOf,
  goldenEnvelope,
  goldenNames,
  goldenSeed,
  invalidArgCaseName,
  type Expect,
} from './vectors.ts';
import { SMALL_ORDER_KEYS_HEX } from './vectors-forgery.ts';

export interface ConformanceCaseResult {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

export interface ConformanceReport {
  readonly implementation: string;
  readonly sdkVersion: string | null;
  readonly results: readonly ConformanceCaseResult[];
  readonly totals: { readonly total: number; readonly passed: number; readonly failed: number };
  /**
   * `sha256-<base64url>` of the JCS bytes of the corpus that was run ({rfc8785, rfc8032, envelopeGolden}), or null when the
   * corpus is not canonicalizable (malformed). Port-independent. A gate compares it with COMMITTED_CORPUS_DIGEST (or passes
   * it as `expectedCorpusDigest`), so a corpus that quietly lost vectors cannot produce a green run.
   */
  readonly corpusDigest: string | null;
}

/**
 * Digest of the committed fixtures tests/fixtures/federation/{rfc8785,rfc8032,envelope-golden}.json as runConformance reads them.
 * It changes ONLY with a reviewed fixture change; conformance.test.ts pins the same literal independently.
 */
export const COMMITTED_CORPUS_DIGEST = 'sha256-xg75BfzOxr5fKsoe7kckIwcai5kRpjftQlAmm-vRK1Q';

/** Smallest corpus the shape check accepts. Anything smaller is a trimmed corpus, not a different one. */
export const CORPUS_MIN_COUNTS = Object.freeze({ rfc8785Vectors: 2, rfc8785NumberSamples: 24, rfc8032Vectors: 5 });

/**
 * Minimum number of cases a FULL run (no `only`) must have produced per area, for the committed corpus: the counts of the day
 * they were pinned. A full run ends with `corpus/area-counts`, which fails when an area ran fewer cases than this (a vector
 * list that silently shrank, a builder that returned nothing). Raise it when cases are added; lowering it is a contract
 * decision, never a way to get green.
 */
export const AREA_MIN_CASES: Readonly<Record<string, number>> = Object.freeze({
  info: 1,
  jcs: 49,
  sha256: 6,
  did: 38,
  cid: 13,
  rfc8032: 6,
  sign: 61,
  verify: 64,
  tamper: 60,
  golden: 18,
});

/**
 * `only`: run just the cases whose name starts with one of these prefixes (plus `info/shape` and `corpus/shape`, which
 * always run). For mutation tests that need a mutant's targeted cases, not for a release gate: a gate calls
 * runConformance(port, corpus) with no options, which runs every case.
 */
export interface ConformanceOptions {
  readonly only?: readonly string[];
  /** When set, `corpus/shape` fails unless the corpus digest equals it. A release gate passes COMMITTED_CORPUS_DIGEST. */
  readonly expectedCorpusDigest?: string;
}

class Fail extends Error {}

const must = (cond: boolean, msg: string): void => {
  if (!cond) throw new Fail(msg);
};
const show = (r: PortResult<unknown>): string => (r.ok ? 'ok' : r.error.code);
const errMsg = (e: unknown): string => (e instanceof Error ? `${e.name}: ${e.message}` : String(e));

function expectResult(r: PortResult<unknown>, expect: Expect): void {
  const got = show(r);
  must(got === expect, `expected ${expect}, got ${got}${r.ok ? '' : ` (${r.error.message})`}`);
}

function corpusDigestOf(c: ConformanceCorpus): string | null {
  try {
    return `sha256-${sha256Base64url(canonicalizeBytes({ rfc8785: c.rfc8785, rfc8032: c.rfc8032, envelopeGolden: c.envelopeGolden }))}`;
  } catch {
    return null;
  }
}

function assertCorpusShape(c: ConformanceCorpus, expectedDigest: string | undefined): void {
  const g = c.envelopeGolden;
  const min = CORPUS_MIN_COUNTS;
  must(Array.isArray(c.rfc8785?.vectors) && c.rfc8785.vectors.length >= min.rfc8785Vectors, `rfc8785.vectors needs >= ${min.rfc8785Vectors} entries`);
  must(Array.isArray(c.rfc8785.numberSamples) && c.rfc8785.numberSamples.length >= min.rfc8785NumberSamples, `rfc8785.numberSamples needs >= ${min.rfc8785NumberSamples} entries`);
  must(Array.isArray(c.rfc8032?.vectors) && c.rfc8032.vectors.length >= min.rfc8032Vectors, `rfc8032.vectors needs >= ${min.rfc8032Vectors} entries`);
  // The forged-signature vectors are built from the pinned list; a corpus that omits or edits it must FAIL, never skip.
  const so: unknown = c.rfc8032.smallOrderPublicKeys;
  must(Array.isArray(so), 'rfc8032.smallOrderPublicKeys missing: the 8 canonical small-order Ed25519 keys are required');
  const list = so as unknown[];
  must(list.every((k) => typeof k === 'string' && /^[0-9a-f]{64}$/.test(k)), 'rfc8032.smallOrderPublicKeys entries must be 64 lowercase hex chars');
  must(new Set(list).size === list.length, 'rfc8032.smallOrderPublicKeys has duplicates');
  must(
    list.length === SMALL_ORDER_KEYS_HEX.length && SMALL_ORDER_KEYS_HEX.every((k) => list.includes(k)),
    `rfc8032.smallOrderPublicKeys must be exactly the ${SMALL_ORDER_KEYS_HEX.length} canonical small-order encodings`,
  );
  for (const k of ['root', 'device', 'relay'] as const) must(typeof g?.keys?.[k]?.seedHex === 'string', `golden key ${k} missing`);
  for (const k of ['root', 'device', 'relay'] as const) {
    must(typeof g.keys[k].did === 'string' && typeof g.keys[k].publicKeyBase64url === 'string', `golden key ${k} needs did and publicKeyBase64url`);
  }
  for (const n of goldenNames) {
    const e = g?.federationEnvelopes?.[n];
    must(typeof e?.cid === 'string' && typeof e.sig === 'string' && typeof e.author === 'string', `golden envelope ${n} missing (needs cid, sig, author)`);
  }
  if (expectedDigest !== undefined) {
    const got = corpusDigestOf(c);
    must(got === expectedDigest, `corpus digest ${String(got)} is not the expected ${expectedDigest}: the corpus differs from the one the gate pins`);
  }
}

const DRAFT_MEMBERS = ['v', 'type', 'author', 'createdAt', 'seq', 'prev', 'payload', 'ext'] as const;

function isDeepFrozen(x: unknown): boolean {
  if (x === null || typeof x !== 'object') return true;
  return Object.isFrozen(x) && Object.values(x).every(isDeepFrozen);
}

/** Wire text as the verifier sees it (strings as-is, bytes as UTF-8), parsed with plain JSON.parse. Null when it is not JSON. */
function parseWire(wire: string | Uint8Array): unknown {
  try {
    return JSON.parse(typeof wire === 'string' ? wire : new TextDecoder().decode(wire)) as unknown;
  } catch {
    return null;
  }
}

export async function runConformance(port: ProtocolPort, corpus: ConformanceCorpus, options: ConformanceOptions = {}): Promise<ConformanceReport> {
  const results: ConformanceCaseResult[] = [];
  const only = options.only;
  const selected = (name: string): boolean => only === undefined || only.some((prefix) => name.startsWith(prefix));
  const run = async (name: string, fn: () => Promise<string | void> | string | void, always = false): Promise<void> => {
    if (!always && !selected(name)) return;
    try {
      const detail = await fn();
      results.push({ name, ok: true, detail: detail ?? 'ok' });
    } catch (e) {
      results.push({ name, ok: false, detail: e instanceof Fail ? e.message : `threw: ${errMsg(e)}` });
    }
  };

  let implementation = 'unknown';
  let sdkVersion: string | null = null;
  await run('info/shape', async () => {
    const info = await port.info();
    implementation = info.implementation;
    sdkVersion = info.sdkVersion;
    must(typeof info.implementation === 'string' && info.implementation.length > 0, 'implementation must be a non-empty string');
    must(info.protocolVersion === 1, `protocolVersion must be 1, got ${String(info.protocolVersion)}`);
    must(info.sdkVersion === null || typeof info.sdkVersion === 'string', 'sdkVersion must be string|null');
    return `${info.implementation} sdk=${String(info.sdkVersion)}`;
  }, true);

  const corpusDigest = corpusDigestOf(corpus);
  await run('corpus/shape', () => assertCorpusShape(corpus, options.expectedCorpusDigest), true);
  if (results.some((r) => r.name === 'corpus/shape' && !r.ok)) return finish(results, implementation, sdkVersion, corpusDigest);

  // JCS ---------------------------------------------------------------------
  for (const v of buildCanonVectors(corpus)) {
    await run(v.name, async () => {
      const r = await port.canonicalize(v.value());
      expectResult(r, v.expect);
      if (r.ok && v.expectBytes) {
        must(bytesEqual(r.value, v.expectBytes), `bytes differ: got ${new TextDecoder().decode(r.value).slice(0, 80)}`);
        if (v.expectHex) must(bytesToHex(r.value) === v.expectHex, 'hex differs from expectedHex');
      }
      return show(r);
    });
  }
  await run('jcs/key-order', async () => {
    const a = await port.canonicalize({ a: 1, b: { c: 1, d: 2 } });
    const b = await port.canonicalize({ b: { d: 2, c: 1 }, a: 1 });
    must(a.ok && b.ok, 'canonicalize failed');
    if (a.ok && b.ok) {
      must(bytesEqual(a.value, b.value), 'key order changed output');
      must(bytesEqual(a.value, utf8('{"a":1,"b":{"c":1,"d":2}}')), 'unexpected canonical text');
    }
  });

  // SHA-256 -------------------------------------------------------------------
  for (const v of SHA256_VECTORS) {
    await run(`sha256/${v.name}`, async () => {
      const r = await port.sha256Base64url(v.bytes);
      must(r.ok && r.value === v.expect, `expected ${v.expect}, got ${r.ok ? r.value : show(r)}`);
    });
  }

  // Mistyped arguments ------------------------------------------------------------
  for (const c of INVALID_ARG_CASES) {
    await run(invalidArgCaseName(c), async () => {
      expectResult(await (port[c.op] as (x: unknown) => Promise<PortResult<unknown>>)(c.arg), 'PORT_INVALID_INPUT');
    });
  }

  // did:key -----------------------------------------------------------------------
  for (const v of buildDidEncodeVectors(corpus)) {
    await run(v.name, async () => {
      const r = await port.didKeyEncode(v.bytes());
      expectResult(r, v.expect);
      if (r.ok && v.expectDid !== undefined) must(r.value === v.expectDid, `did differs: ${r.value}`);
      if (r.ok) {
        const back = await port.didKeyDecode(r.value);
        must(back.ok && bytesEqual(back.value, v.bytes()), 'decode(encode(pk)) != pk');
      }
      return show(r);
    });
  }
  for (const v of buildDidDecodeVectors(corpus)) {
    await run(v.name, async () => {
      const r = await port.didKeyDecode(v.did);
      expectResult(r, v.expect);
      if (r.ok && v.expectBytes) must(bytesEqual(r.value, v.expectBytes), 'public key bytes differ');
      return show(r);
    });
  }

  // cidOf --------------------------------------------------------------------------
  for (const v of buildCidVectors(corpus)) {
    await run(v.name, async () => {
      const r = await port.cidOf(v.input() as Readonly<Record<string, unknown>>);
      expectResult(r, v.expect);
      if (r.ok && v.expectCid !== undefined) must(r.value === v.expectCid, `cid differs: ${r.value}`);
      return show(r);
    });
  }

  // sign (golden re-sign, determinism, rejects) --------------------------------------------
  for (const v of buildSignVectors(corpus)) {
    await run(v.name, async () => {
      const r = await port.signEnvelope(v.draft(), v.secretKey());
      expectResult(r, v.expect);
      if (r.ok && v.expectEnvelope) {
        must(stableStringify(cloneJson(r.value)) === stableStringify(v.expectEnvelope), 'signed envelope differs from golden');
      }
      if (r.ok) {
        // The signature covers exactly what the caller gave: no member is trimmed, defaulted, normalised or added.
        const draft = v.draft() as unknown as Record<string, unknown>;
        const signed = r.value as unknown as Record<string, unknown>;
        for (const k of DRAFT_MEMBERS) {
          if (draft[k] !== undefined) must(stableStringify(signed[k]) === stableStringify(draft[k]), `signed ${k} differs from the draft`);
        }
        const extra = Object.keys(signed).filter((k) => !(DRAFT_MEMBERS as readonly string[]).includes(k) && k !== 'cid' && k !== 'sig');
        must(extra.length === 0, `signed envelope carries members the draft did not: ${extra.join(',')}`);
        must(typeof signed['cid'] === 'string' && typeof signed['sig'] === 'string', 'signed envelope needs string cid and sig');
      }
      return show(r);
    });
  }
  await run('sign/deterministic', async () => {
    const g = goldenEnvelope(corpus, 'rootSigned');
    const a = await port.signEnvelope(draftOf(g), goldenSeed(corpus, 'rootSigned'));
    const b = await port.signEnvelope(draftOf(g), goldenSeed(corpus, 'rootSigned'));
    must(a.ok && b.ok && stableStringify(a.value) === stableStringify(b.value), 'two signs of one draft differ');
  });
  await run('sign/does-not-mutate-input', async () => {
    const g = goldenEnvelope(corpus, 'rootSigned');
    const d = { ...draftOf(g), payload: { nested: { a: 1 }, list: [1, 2] } };
    const before = stableStringify(d);
    const r = await port.signEnvelope(d, goldenSeed(corpus, 'rootSigned'));
    must(r.ok, `sign failed: ${show(r)}`);
    must(stableStringify(d) === before, 'draft content changed');
    must(!Object.isFrozen(d.payload) && !Object.isFrozen(d.payload.nested), 'draft payload was frozen in place');
  });

  await run('sign/result-deep-frozen', async () => {
    const g = goldenEnvelope(corpus, 'rootSigned');
    const r = await port.signEnvelope({ ...draftOf(g), payload: { nested: { a: 1 }, list: [1, { b: 2 }] }, ext: { stream: 'pub', k: { z: 1 } } }, goldenSeed(corpus, 'rootSigned'));
    must(r.ok, `sign failed: ${show(r)}`);
    if (r.ok) must(isDeepFrozen(r.value), 'the signed envelope must be deep-frozen (a mutable result can be edited after it was signed)');
  });

  // RFC 8032 keys through the port -----------------------------------------------------------
  try {
    const rfc = await buildRfc8032SignVectors(corpus, port);
    const signed: string[] = [];
    for (const v of rfc) {
      await run(v.name, async () => {
        const a = await port.signEnvelope(v.draft(), v.secretKey());
        const b = await port.signEnvelope(v.draft(), v.secretKey());
        must(a.ok && b.ok, `sign failed: ${show(a)}/${show(b)}`);
        if (!a.ok || !b.ok) return;
        must(stableStringify(a.value) === stableStringify(b.value), 'signing not deterministic');
        must(a.value.sig.length === 86, `sig must be 86 chars, got ${a.value.sig.length}`);
        const ver = await port.verifyEnvelope(JSON.stringify(a.value));
        must(ver.ok && ver.value.cid === a.value.cid && ver.value.author === a.value.author, `verify: ${show(ver)}`);
        signed.push(a.value.author);
      });
    }
    const [v0, v1] = rfc;
    if (v0 && v1) {
      await run('rfc8032/cross-key', async () => {
        // author = key 1, signature made with secret 0 => must not verify.
        const s = await port.signEnvelope({ ...v1.draft() }, v0.secretKey());
        must(s.ok, `sign failed: ${show(s)}`);
        if (s.ok) expectResult(await port.verifyEnvelope(JSON.stringify(s.value)), 'PORT_SIGNATURE_INVALID');
      });
    }
  } catch (e) {
    results.push({ name: 'rfc8032/setup', ok: false, detail: `threw: ${errMsg(e)}` });
  }


  // Input mutation + output aliasing ------------------------------------------------------------------------------
  // Output-only comparison (diffPorts) cannot see these, so conformance owns them (mutants: visibleToDiff=false).
  await run('sign/does-not-mutate-secret-key', async () => {
    const key = goldenSeed(corpus, 'rootSigned');
    const before = bytesToHex(key);
    const ok = await port.signEnvelope(draftOf(goldenEnvelope(corpus, 'rootSigned')), key);
    must(ok.ok, `sign failed: ${show(ok)}`);
    must(bytesToHex(key) === before, 'secretKey bytes changed after a successful sign');
    const bad = await port.signEnvelope({ ...draftOf(goldenEnvelope(corpus, 'rootSigned')), seq: 0 }, key);
    must(!bad.ok, 'seq 0 must fail');
    must(bytesToHex(key) === before, 'secretKey bytes changed after a failed sign');
  });
  await run('verify/does-not-mutate-input-bytes', async () => {
    const good = utf8(JSON.stringify(goldenEnvelope(corpus, 'deviceSigned')));
    const bad = utf8(JSON.stringify({ ...goldenEnvelope(corpus, 'rootSigned'), sig: 'A'.repeat(86) }));
    for (const [label, bytes] of [['valid', good], ['rejected', bad]] as const) {
      const before = bytesToHex(bytes);
      await port.verifyEnvelope(bytes);
      must(bytesToHex(bytes) === before, `raw wire bytes changed by verify (${label} envelope)`);
    }
  });
  await run('did/does-not-mutate-public-key', async () => {
    for (const len of [32, 31]) {
      const pk = Uint8Array.from({ length: len }, (_, i) => i + 1);
      const before = bytesToHex(pk);
      await port.didKeyEncode(pk);
      must(bytesToHex(pk) === before, `publicKey (${len} bytes) changed by didKeyEncode`);
    }
  });
  await run('sha256/does-not-mutate-input-bytes', async () => {
    const bytes = utf8('abc');
    const before = bytesToHex(bytes);
    await port.sha256Base64url(bytes);
    must(bytesToHex(bytes) === before, 'input bytes changed by sha256Base64url');
  });
  await run('jcs/output-not-aliased', async () => {
    const value = { a: 1, b: [true, null] };
    const first = await port.canonicalize(value);
    const second = await port.canonicalize(value);
    must(first.ok && second.ok, 'canonicalize failed');
    if (!first.ok || !second.ok) return;
    must(first.value !== second.value && first.value.buffer !== second.value.buffer, 'two calls returned the same buffer');
    const expected = bytesToHex(first.value);
    first.value.fill(0);
    must(bytesToHex(second.value) === expected, 'zeroing one result corrupted another');
    const third = await port.canonicalize(value);
    must(third.ok && bytesToHex(third.value) === expected, 'zeroing a result corrupted later results (shared cache)');
  });
  await run('did/decode-output-not-aliased', async () => {
    const k = corpus.envelopeGolden.keys.root;
    const want = bytesToHex(decodeBase64url(k.publicKeyBase64url, 32));
    const first = await port.didKeyDecode(k.did);
    const second = await port.didKeyDecode(k.did);
    must(first.ok && second.ok, 'didKeyDecode failed');
    if (!first.ok || !second.ok) return;
    must(first.value !== second.value && first.value.buffer !== second.value.buffer, 'two calls returned the same buffer');
    first.value.fill(0);
    must(bytesToHex(second.value) === want, 'zeroing one result corrupted another');
    const third = await port.didKeyDecode(k.did);
    must(third.ok && bytesToHex(third.value) === want, 'zeroing a result corrupted later results (cache poisoning)');
  });
  await run('sign/output-not-aliased', async () => {
    const d = { ...draftOf(goldenEnvelope(corpus, 'rootSigned')), payload: { nested: { a: 1 }, list: [1] } };
    const r = await port.signEnvelope(d, goldenSeed(corpus, 'rootSigned'));
    must(r.ok, `sign failed: ${show(r)}`);
    if (!r.ok) return;
    const before = stableStringify(r.value);
    d.payload.nested.a = 999;
    d.payload.list.push(2);
    must(stableStringify(r.value) === before, 'editing the draft after signing changed the signed envelope (shared objects)');
  });
  await run('sign/does-not-mutate-input-with-extra-nonjson-key', async () => {
    // Unknown top-level members make the sign REFUSE (PORT_ENVELOPE_INVALID). Refusing must not touch the caller's objects.
    const payload = { nested: { a: 1 }, list: [1, 2] };
    const ext = { stream: 'pub', k: { z: 1 } };
    const d = { ...draftOf(goldenEnvelope(corpus, 'rootSigned')), payload, ext, note: undefined, when: new Date(0), cb: () => 1, n: Number.NaN };
    const r = await port.signEnvelope(d as unknown as EnvelopeDraft, goldenSeed(corpus, 'rootSigned'));
    expectResult(r, 'PORT_ENVELOPE_INVALID');
    must(!Object.isFrozen(payload) && !Object.isFrozen(payload.nested) && !Object.isFrozen(payload.list), 'payload was frozen in place');
    must(!Object.isFrozen(ext) && !Object.isFrozen(ext.k), 'ext was frozen in place');
    must(stableStringify(payload) === stableStringify({ nested: { a: 1 }, list: [1, 2] }), 'payload content changed');
  });
  await run('cid/unknown-top-level-field-changes-cid', async () => {
    const { cid: _cid, sig: _sig, ...bare } = cloneJson(goldenEnvelope(corpus, 'rootSigned'));
    const plain = await port.cidOf(bare);
    const extra = await port.cidOf({ ...bare, extra: 1 });
    must(plain.ok && extra.ok, `cidOf failed: ${show(plain)}/${show(extra)}`);
    if (plain.ok && extra.ok) must(plain.value !== extra.value, 'an unknown top-level member did not change the cid (it must be part of the hashed bytes)');
  });

  // verify (golden, tamper, strict parse, ext.crit) ---------------------------------------------------
  for (const v of buildVerifyVectors(corpus, port)) {
    await run(v.name, async () => {
      const wire = await v.wire();
      const r = await port.verifyEnvelope(wire, v.opts);
      expectResult(r, v.expect);
      if (r.ok) {
        must(typeof r.value.signerIsAuthor === 'boolean' && r.value.signerIsAuthor === (r.value.signerKey === r.value.author), `signerIsAuthor must equal (signerKey === author): ${stableStringify(r.value)}`);
        // The verified content: what the app must use. Exactly the parsed wire, owned by the result, deep-frozen.
        const env: unknown = r.value.envelope;
        must(env !== null && typeof env === 'object', 'verify result needs an envelope object');
        must(isDeepFrozen(r.value), 'the verify result (and its envelope) must be deep-frozen');
        must(stableStringify(env) === stableStringify(parseWire(wire)), 'result.envelope differs from the verified wire content');
        must(r.value.envelope.cid === r.value.cid && r.value.envelope.author === r.value.author, 'envelope.cid/author disagree with the result');
        for (const [field, want] of Object.entries(v.expectValue ?? {})) {
          must((r.value as unknown as Record<string, unknown>)[field] === want, `verified ${field} differs: ${stableStringify(r.value)}`);
        }
      }
      return show(r);
    });
  }
  await run('verify/bytes-equals-string', async () => {
    const wire = JSON.stringify(goldenEnvelope(corpus, 'deviceSigned'));
    const s = await port.verifyEnvelope(wire);
    const b = await port.verifyEnvelope(utf8(wire));
    must(s.ok && b.ok && stableStringify(s.value) === stableStringify(b.value), `string=${show(s)} bytes=${show(b)}`);
  });
  await run('verify/result-envelope-detached', async () => {
    const wire = JSON.stringify(goldenEnvelope(corpus, 'deviceSigned'));
    const a = await port.verifyEnvelope(wire);
    const b = await port.verifyEnvelope(wire);
    must(a.ok && b.ok, `verify failed: ${show(a)}/${show(b)}`);
    if (!a.ok || !b.ok) return;
    must(isDeepFrozen(a.value) && isDeepFrozen(b.value), 'verify results must be deep-frozen');
    must(a.value !== b.value && a.value.envelope !== b.value.envelope, 'two verifies returned the same result object');
    must(a.value.envelope.payload !== b.value.envelope.payload && a.value.envelope.ext !== b.value.envelope.ext, 'two verify results share nested objects');
    const before = stableStringify(a.value.envelope);
    for (const o of [a.value.envelope, a.value.envelope.payload, a.value.envelope.ext]) {
      try {
        (o as unknown as Record<string, unknown>)['__probe'] = 1;
      } catch {
        // frozen: the write throws in strict mode, which is the contract
      }
    }
    must(stableStringify(a.value.envelope) === before, 'a caller edit changed the verified envelope');
    must(stableStringify(b.value.envelope) === before, 'editing one verify result changed another');
  });
  await run('cid/ignores-cid-and-sig', async () => {
    const g = goldenEnvelope(corpus, 'rootSigned');
    const withBoth = await port.cidOf(cloneJson(g) as unknown as Record<string, unknown>);
    const { cid: _c, sig: _s, ...bare } = cloneJson(g);
    const without = await port.cidOf(bare);
    must(withBoth.ok && without.ok && withBoth.value === without.value, `with=${show(withBoth)} without=${show(without)}`);
  });
  await run('cid/nested-cid-sig-keys-are-hashed', async () => {
    // Only the TOP-LEVEL cid and sig are excluded from the hashed bytes. The same names inside payload are content.
    const { cid: _c, sig: _s, ...bare } = cloneJson(goldenEnvelope(corpus, 'rootSigned'));
    const of = (payload: unknown): Promise<PortResult<string>> => port.cidOf({ ...bare, payload });
    const [empty, flat, flatReordered, innerEmpty, inner] = [await of({}), await of({ cid: 'x', sig: 'y' }), await of({ sig: 'y', cid: 'x' }), await of({ k: {} }), await of({ k: { cid: 1, sig: 2 } })];
    must(empty.ok && flat.ok && flatReordered.ok && innerEmpty.ok && inner.ok, 'cidOf failed');
    if (empty.ok && flat.ok && flatReordered.ok && innerEmpty.ok && inner.ok) {
      must(empty.value !== flat.value, 'payload members named cid/sig were dropped from the hashed bytes');
      must(innerEmpty.value !== inner.value, 'nested members named cid/sig were dropped from the hashed bytes');
      must(flat.value === flatReordered.value, 'key order of payload members changed the cid');
    }
  });
  await run('cid/consistent-with-sign', async () => {
    const s = await port.signEnvelope(draftOf(goldenEnvelope(corpus, 'relaySigned')), goldenSeed(corpus, 'relaySigned'));
    must(s.ok, `sign failed: ${show(s)}`);
    if (s.ok) {
      const c = await port.cidOf(s.value);
      must(c.ok && c.value === s.value.cid, `cidOf=${c.ok ? c.value : show(c)} sign.cid=${s.value.cid}`);
    }
  });
  await run('did/golden-pubkey-b64url', async () => {
    const k = corpus.envelopeGolden.keys.root;
    const r = await port.didKeyDecode(k.did);
    must(r.ok && bytesEqual(r.value, decodeBase64url(k.publicKeyBase64url, 32)), 'did does not decode to publicKeyBase64url');
  });

  // A full run proves its own size: every area produced at least its pinned minimum (a sliced run makes no such claim).
  if (only === undefined) {
    await run('corpus/area-counts', () => {
      const per = new Map<string, number>();
      for (const r of results) per.set(r.name.split('/')[0] ?? '', (per.get(r.name.split('/')[0] ?? '') ?? 0) + 1);
      const short = Object.entries(AREA_MIN_CASES).filter(([area, min]) => (per.get(area) ?? 0) < min).map(([area, min]) => `${area}: ${per.get(area) ?? 0} < ${min}`);
      must(short.length === 0, `areas ran fewer cases than pinned: ${short.join('; ')}`);
      return [...per].map(([a, n]) => `${a}=${n}`).join(' ');
    }, true);
  }

  return finish(results, implementation, sdkVersion, corpusDigest);
}

function finish(results: ConformanceCaseResult[], implementation: string, sdkVersion: string | null, corpusDigest: string | null): ConformanceReport {
  const passed = results.filter((r) => r.ok).length;
  return { implementation, sdkVersion, results, totals: { total: results.length, passed, failed: results.length - passed }, corpusDigest };
}
