#!/usr/bin/env node
// Differential vectors for the RFC 9421 request-signature profile (CR-PROTO-0008), verdicts recorded from
// the CANONICAL TypeScript library (packages/federation/src/protocol/signatures/http-sig.ts):
// `computeContentDigest`, `verifyContentDigest`, `buildRfc9421SignatureBase`, `signRequest`, `verifyRequest`
// with `createInMemoryNonceStore`. Read-only use of the TS sources.
//
//   TZ=UTC node protocol/tools/vectorgen/federation/gen-rfc9421-differential.mjs [--check]
//
// Output: protocol/test-vectors/federation/rfc9421-differential.json
//   { suite, version, source, cases:[ {id, kind, covers, ...} ] }, kinds:
//   content_digest  { body|body_hex, expect:"sha-256=:...:" }
//   verify_digest   { header, body|body_hex, expect:bool }
//   signature_base  { method, target_uri, headers:[[n,v]], covered:[...], params_tail, expect:{ok,base}|{ok:false} }
//   sign            { seed_hex, keyid, nonce, now_ms, request:{method,target_uri,headers,body|body_hex}, options:{profile,expires_in_sec?},
//                     expect:{ok,signature_input,signature,content_digest}|{ok:false} }
//   verify          { keys:{<keyid>:{public_key_hex,kind}}, resolver_throws:[keyid], profile, preload_nonces:[{keyid,nonce,expires_at_ms}],
//                     steps:[{ request:{method,target_uri,headers:[[n,v]],body|body_hex}, now_ms,
//                              expect:{ok:true,keyid,kind,tag?}|{ok:false,reason?,outcome} }] }
// A `verify` step may carry `nonce_store_after`: the (keyid,nonce) pairs the TS store holds after the step.
// Everything is deterministic: fixed seeds, injected clock, local PRNG.
import { isNormalHttpUri, NOW_MS, assertUtc, emit, enc, hex, loadGolden, loadTs, makeRng, oracleDigest, unhex } from './lib.mjs';

assertUtc();
const { sig, sec } = await loadTs();
const golden = loadGolden();
const rng = makeRng(9421);
const { pick, int } = rng;

const KEYS = {
  root: { seed: unhex(golden.keys.root.seedHex), did: golden.keys.root.did },
  device: { seed: unhex(golden.keys.device.seedHex), did: golden.keys.device.did },
  relay: { seed: unhex(golden.keys.relay.seedHex), did: golden.keys.relay.did },
};
for (const k of Object.values(KEYS)) k.pub = sec.publicKeyFromDid(k.did);
const ROOT = KEYS.root.did, DEV = KEYS.device.did, RELAY = KEYS.relay.did;
const KEYSET = {
  [ROOT]: { public_key_hex: hex(KEYS.root.pub), kind: 'device' },
  [DEV]: { public_key_hex: hex(KEYS.device.pub), kind: 'device' },
  [RELAY]: { public_key_hex: hex(KEYS.relay.pub), kind: 'peer_relay' },
};
const SEED_OF = { [ROOT]: KEYS.root.seed, [DEV]: KEYS.device.seed, [RELAY]: KEYS.relay.seed };

const URI = 'https://relay-a.example/fed/v1/inbox';
const BODY = '{"envelopes":[]}';
const NONCE0 = '0192f3a4-5b6c-7d8e-9f01-23456789abcd';
const SEC_NOW = Math.floor(NOW_MS / 1000);

const cases = [];
const ids = new Set();
const bodyField = (b) => (typeof b === 'string' ? { body: b } : { body_hex: hex(b) });
const bodyOf = (r) => (r.body !== undefined ? r.body : r.body_hex !== undefined ? unhex(r.body_hex) : undefined);
function push(c) {
  if (ids.has(c.id)) throw new Error('duplicate id ' + c.id);
  ids.add(c.id);
  cases.push(c);
}
const rec = (r) => (r.ok ? { ok: true, keyid: r.value.keyid, kind: r.value.kind, ...(r.value.tag !== undefined ? { tag: r.value.tag } : {}) } : { ok: false });

// ---------------------------------------------------------------- content digest
const DIGEST_BODIES = [['empty', ''], ['json', BODY], ['unicode', 'é😀\u0000'], ['bin-00ff', Uint8Array.from([0, 255, 128, 1])], ['newline', 'a\nb\r\n'], ['large', 'x'.repeat(5000)], ['one-byte', 'a']];
for (const [n, b] of DIGEST_BODIES) {
  push({ id: `digest-${n}`, kind: 'content_digest', covers: ['CRP-SIG-040'], ...bodyField(b), expect: sig.computeContentDigest(b) });
}
const goodDigest = sig.computeContentDigest(BODY);
const b64 = goodDigest.slice('sha-256=:'.length, -1);
const DIGEST_HEADERS = [
  ['valid', goodDigest], ['upper-alg', `SHA-256=:${b64}:`], ['mixed-alg', `Sha-256=:${b64}:`], ['spaces-around', `  ${goodDigest}  `], ['space-after-comma-other-first', `sha-512=:AAAA:, ${goodDigest}`],
  ['other-alg-first', `sha-512=:AAAA:,${goodDigest}`], ['other-alg-last', `${goodDigest},sha-512=:AAAA:`], ['other-alg-only', 'sha-512=:AAAA:'], ['two-sha256', `${goodDigest},${goodDigest}`],
  ['two-sha256-different', `${goodDigest},${sig.computeContentDigest('x')}`], ['empty', ''], ['no-equals', 'sha-256'], ['equals-first', `=:${b64}:`], ['no-colons', `sha-256=${b64}`],
  ['leading-colon-only', `sha-256=:${b64}`], ['trailing-colon-only', `sha-256=${b64}:`], ['empty-value', 'sha-256=::'], ['one-colon', 'sha-256=:'], ['url-alphabet', `sha-256=:${b64.replace(/\+/g, '-').replace(/\//g, '_')}:`],
  ['unpadded', `sha-256=:${b64.replace(/=+$/, '')}:`], ['double-padded', `sha-256=:${b64}=:`], ['wrong-length-31', `sha-256=:${sec.encodeBase64(sec.sha256(enc.encode(BODY)).slice(0, 31))}:`],
  ['wrong-length-33', `sha-256=:${sec.encodeBase64(Uint8Array.from([...sec.sha256(enc.encode(BODY)), 0]))}:`], ['non-canonical-tail', `sha-256=:${b64.slice(0, -2)}${b64.slice(-2, -1) === 'E' ? 'F' : 'F'}=:`],
  ['trailing-comma', `${goodDigest},`], ['leading-comma', `,${goodDigest}`], ['internal-whitespace', `sha-256 = :${b64}:`], ['tab-whitespace', `\t${goodDigest}\t`], ['nbsp-around', ` ${goodDigest} `],
  ['feff-around', `﻿${goodDigest}`], ['newline-inside', `${goodDigest}\n`], ['body-of-other', sig.computeContentDigest('other')], ['all-zero-digest', `sha-256=:${sec.encodeBase64(new Uint8Array(32))}:`],
  ['parameters', `${goodDigest};x=1`], ['sha-256-quoted', `sha-256=":${b64}:"`], ['value-with-comma-split', `sha-256=:${b64.slice(0, 10)},${b64.slice(10)}:`],
];
for (const [n, h] of DIGEST_HEADERS) push({ id: `verify-digest-${n}`, kind: 'verify_digest', covers: ['CRP-SIG-041'], header: h, body: BODY, expect: sig.verifyContentDigest(h, BODY) });
push({ id: 'verify-digest-empty-body', kind: 'verify_digest', covers: ['CRP-SIG-040', 'CRP-SIG-041'], header: 'sha-256=:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=:', body: '', expect: sig.verifyContentDigest('sha-256=:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=:', '') });
push({ id: 'verify-digest-binary-body', kind: 'verify_digest', covers: ['CRP-SIG-041'], header: sig.computeContentDigest(Uint8Array.from([0, 255])), body_hex: '00ff', expect: true });
for (let i = 0; i < 160; i++) {
  let h = goodDigest;
  const k = 1 + int(2);
  for (let j = 0; j < k; j++) {
    const p = int(h.length + 1);
    const op = rng.next();
    const ch = pick(['=', ':', ',', ' ', 'A', '+', '/', '-', '_', 's', 'S', '\t', '"', ';']);
    if (op < 0.4) h = h.slice(0, p) + ch + h.slice(p);
    else if (op < 0.7) h = h.slice(0, p) + h.slice(p + 1);
    else h = h.slice(0, p) + ch + h.slice(p + 1);
  }
  push({ id: `verify-digest-fuzz-${String(i).padStart(3, '0')}`, kind: 'verify_digest', covers: ['CRP-SIG-041'], header: h, body: BODY, expect: sig.verifyContentDigest(h, BODY) });
}

// ---------------------------------------------------------------- signature base
const baseHeaders = [['Content-Digest', goodDigest], ['Content-Type', 'application/json'], ['X-Dup', 'a']];
function baseCase(id, covers, req, covered, tail) {
  const r = sig.buildRfc9421SignatureBase({ method: req.method, targetUri: req.target_uri, headers: Object.fromEntries(req.headers) }, covered, tail);
  push({ id, kind: 'signature_base', covers, method: req.method, target_uri: req.target_uri, headers: req.headers, covered, params_tail: tail, expect: r.ok ? { ok: true, base: r.value } : { ok: false } });
}
const TAIL = '("@method" "@target-uri" "content-digest");created=1793786400;keyid="k";nonce="n";alg="ed25519"';
const R0 = { method: 'POST', target_uri: URI, headers: baseHeaders };
baseCase('base-profile-components', ['CRP-SIG-043', 'CRP-SIG-044'], R0, ['@method', '@target-uri', 'content-digest'], TAIL);
baseCase('base-lowercase-method', ['CRP-SIG-043'], { ...R0, method: 'post' }, ['@method'], '("@method")');
baseCase('base-mixed-method', ['CRP-SIG-043'], { ...R0, method: 'Get' }, ['@method'], '("@method")');
baseCase('base-empty-method', ['CRP-SIG-043'], { ...R0, method: '' }, ['@method'], '("@method")');
baseCase('base-method-custom', ['CRP-SIG-043'], { ...R0, method: 'PROPFIND' }, ['@method'], '("@method")');
for (const [n, uri] of [['query', 'https://relay-a.example/fed/v1/inbox?a=1&b=2'], ['port', 'https://relay-a.example:8443/x'], ['default-port-explicit', 'https://relay-a.example:443/x'], ['http', 'http://relay-a.example/x'], ['no-path', 'https://relay-a.example'], ['root-path', 'https://relay-a.example/'], ['empty-query', 'https://relay-a.example/x?'], ['fragment', 'https://relay-a.example/x#frag'], ['uppercase-host', 'https://RELAY-A.example/x'], ['dot-segments', 'https://relay-a.example/a/../b/./c'], ['percent', 'https://relay-a.example/a%20b'], ['space-in-path', 'https://relay-a.example/a b'], ['userinfo', 'https://user:pw@relay-a.example/x'], ['ipv6', 'https://[::1]:8080/x'], ['unicode-host', 'https://bücher.example/x'], ['not-a-url', 'not a url'], ['relative', '/fed/v1/inbox'], ['empty', ''], ['scheme-only', 'https:'], ['no-host', 'https://'], ['opaque', 'mailto:a@b.example'], ['trailing-space', 'https://relay-a.example/x '], ['leading-space', ' https://relay-a.example/x'], ['backslash', 'https://relay-a.example\\x'], ['file', 'file:///etc/hosts']]) {
  const req = { ...R0, target_uri: uri };
  baseCase(`base-target-${n}`, ['CRP-SIG-043', 'KD-14'], req, ['@method', '@target-uri', 'content-digest'], TAIL);
  baseCase(`base-derived-${n}`, ['CRP-SIG-043', 'KD-14'], req, ['@authority', '@scheme', '@path', '@query', '@request-target'], '("@authority" "@scheme" "@path" "@query" "@request-target")');
}
for (const [n, comps] of [['duplicate', ['@method', '@method']], ['empty-name', ['']], ['signature-params', ['@method', '@signature-params']], ['unknown-derived', ['@foo']], ['query-param', ['@query-param']], ['status', ['@status']], ['uppercase-header', ['Content-Digest']], ['missing-header', ['x-missing']], ['empty-covered', []], ['content-type', ['content-type']], ['duplicate-header-same-case', ['content-type', 'content-type']]]) {
  baseCase(`base-covered-${n}`, ['CRP-SIG-044'], R0, comps, '()');
}
baseCase('base-header-trimmed', ['CRP-SIG-043'], { ...R0, headers: [['content-type', '  application/json \t']] }, ['content-type'], '("content-type")');
baseCase('base-header-ambiguous-case', ['CRP-SIG-043'], { ...R0, headers: [['Content-Type', 'a'], ['content-type', 'b']] }, ['content-type'], '("content-type")');
baseCase('base-header-case-insensitive-lookup', ['CRP-SIG-043'], { ...R0, headers: [['CONTENT-TYPE', 'a']] }, ['content-type'], '("content-type")');
baseCase('base-header-empty-value', ['CRP-SIG-043'], { ...R0, headers: [['x-e', '']] }, ['x-e'], '("x-e")');
baseCase('base-header-nbsp-trim', ['CRP-SIG-043'], { ...R0, headers: [['x-e', ' v ']] }, ['x-e'], '("x-e")');
baseCase('base-header-ls-trim', ['CRP-SIG-043'], { ...R0, headers: [['x-e', ' v ']] }, ['x-e'], '("x-e")');
baseCase('base-header-feff-trim', ['CRP-SIG-043'], { ...R0, headers: [['x-e', '﻿v﻿']] }, ['x-e'], '("x-e")');
baseCase('base-header-nel-no-trim', ['CRP-SIG-043'], { ...R0, headers: [['x-e', '\u0085v\u0085']] }, ['x-e'], '("x-e")');
baseCase('base-header-value-with-colon-space', ['CRP-SIG-044'], { ...R0, headers: [['x-e', 'a: b\tc']] }, ['x-e'], '("x-e")');
baseCase('base-params-empty-tail', ['CRP-SIG-044'], R0, ['@method'], '');
{
  const fx = JSON.parse((await import('node:fs')).readFileSync(new URL('../../../test-vectors/federation/rfc9421.json', import.meta.url), 'utf8'));
  const b = fx.appendixB26;
  const hdrs = Object.entries(b.headers);
  const params = b.signatureInput.slice(b.signatureInput.indexOf('=') + 1);
  baseCase('base-rfc9421-appendix-b26', ['CRP-SIG-044'], { method: b.method, target_uri: b.targetUri, headers: hdrs }, b.coveredComponents, params);
}

// ---------------------------------------------------------------- signing
function signCase(id, covers, { seed = KEYS.root.seed, keyid = ROOT, nonce = NONCE0, now = NOW_MS, request = { method: 'POST', target_uri: URI, headers: [], body: BODY }, options = {} }) {
  const body = bodyOf(request);
  const treq = { method: request.method, targetUri: request.target_uri, body, headers: Object.fromEntries(request.headers ?? []) };
  const r = sig.signRequest(treq, seed, keyid, nonce, now, { ...(options.profile ? { profile: options.profile } : {}), ...(options.expires_in_sec !== undefined ? { expiresInSec: options.expires_in_sec } : {}) });
  const c = { id, kind: 'sign', covers, seed_hex: hex(seed), keyid, nonce, now_ms: now, request: { method: request.method, target_uri: request.target_uri, headers: request.headers ?? [], ...(request.body !== undefined ? { body: request.body } : request.body_hex !== undefined ? { body_hex: request.body_hex } : {}) }, options };
  c.expect = r.ok ? { ok: true, signature_input: r.value['Signature-Input'], signature: r.value.Signature, content_digest: r.value['Content-Digest'] } : { ok: false };
  push(c);
  return r;
}
signCase('sign-golden-device', ['CRP-SIG-045', 'CRP-SIG-050', 'CRP-SIG-044'], { options: { profile: 'device' } });
signCase('sign-default-profile-is-device', ['CRP-SIG-045'], {});
signCase('sign-relay-no-expires', ['CRP-SIG-051'], { options: { profile: 'relay' } });
signCase('sign-relay-with-expires', ['CRP-SIG-051'], { options: { profile: 'relay', expires_in_sec: 60 } });
signCase('sign-device-expires-1', ['CRP-SIG-050'], { options: { profile: 'device', expires_in_sec: 1 } });
signCase('sign-device-expires-300', ['CRP-SIG-050'], { options: { profile: 'device', expires_in_sec: 300 } });
for (const [n, e] of [['0', 0], ['301', 301], ['neg', -1], ['half', 1.5], ['big', 1e9], ['nan', NaN]]) signCase(`sign-expires-${n}`, ['CRP-SIG-050'], { options: { profile: 'device', expires_in_sec: e } }).ok;
signCase('sign-empty-body', ['CRP-SIG-040'], { request: { method: 'POST', target_uri: URI, headers: [] } });
signCase('sign-binary-body', ['CRP-SIG-040'], { request: { method: 'PUT', target_uri: URI, headers: [], body_hex: '00ff80' } });
signCase('sign-lowercase-method', ['CRP-SIG-043'], { request: { method: 'post', target_uri: URI, headers: [], body: BODY } });
signCase('sign-query-target', ['CRP-SIG-043'], { request: { method: 'GET', target_uri: URI + '?a=1&b=%20', headers: [], body: '' } });
signCase('sign-unicode-body', ['CRP-SIG-040'], { request: { method: 'POST', target_uri: URI, headers: [], body: 'é😀' } });
signCase('sign-caller-content-digest-replaced', ['CRP-SIG-042'], { request: { method: 'POST', target_uri: URI, headers: [['content-digest', 'sha-256=:AAAA:'], ['Content-Digest', 'x']], body: BODY } });
signCase('sign-other-headers-ignored', ['CRP-SIG-043'], { request: { method: 'POST', target_uri: URI, headers: [['X-A', '1'], ['Date', 'x']], body: BODY } });
signCase('sign-created-floor', ['CRP-SIG-045'], { now: 1793786400999 });
signCase('sign-created-fractional-floor', ['CRP-SIG-045'], { now: 1793786400999.9 });
signCase('sign-now-zero', ['CRP-SIG-045'], { now: 0 });
signCase('sign-now-negative', ['CRP-SIG-045'], { now: -1 });
signCase('sign-now-nan', ['CRP-SIG-045'], { now: NaN });
signCase('sign-device-key-signs-as-device', ['CRP-SIG-045'], { seed: KEYS.device.seed, keyid: DEV });
signCase('sign-relay-key', ['CRP-SIG-051'], { seed: KEYS.relay.seed, keyid: RELAY, options: { profile: 'relay' } });
for (const [n, k] of [['quote', 'k"q'], ['backslash', 'k\\b'], ['both', '"\\'], ['unicode', 'kéy😀'], ['space', 'k y'], ['semicolon', 'k;x=1'], ['paren', 'k)'], ['comma', 'a,b'], ['equals', 'a=b'], ['empty', ''], ['nul', 'k\u0000'], ['tab', 'k\t'], ['newline', 'k\n'], ['del', 'k\u007f'], ['c1', 'k\u0085'], ['long', 'k'.repeat(1000)]]) {
  signCase(`sign-keyid-${n}`, ['CRP-SIG-045'], { keyid: k });
  signCase(`sign-nonce-${n}`, ['CRP-SIG-045'], { nonce: k });
}
signCase('sign-target-invalid', ['CRP-SIG-043'], { request: { method: 'POST', target_uri: 'not a url', headers: [], body: BODY } });
signCase('sign-target-relative', ['CRP-SIG-043'], { request: { method: 'POST', target_uri: '/x', headers: [], body: BODY } });
signCase('sign-method-empty', ['CRP-SIG-043'], { request: { method: '', target_uri: URI, headers: [], body: BODY } });

// ---------------------------------------------------------------- verification
const MetricsStub = (sink) => ({ counter: () => ({ inc: (labels) => sink.push(labels.outcome) }) });

/**
 * Executes `c.steps` against TS: one shared nonce store, resolver from `c.keys`.
 */
async function runVerify(c) {
  const store = sig.createInMemoryNonceStore();
  for (const p of c.preload_nonces ?? []) store.checkAndInsert(p.keyid, p.nonce, NOW_MS, p.expires_at_ms);
  const resolveKey = (keyid) => {
    if ((c.resolver_throws ?? []).includes(keyid)) throw new Error('resolver down');
    const k = c.keys[keyid];
    return k ? { publicKey: unhex(k.public_key_hex), kind: k.kind } : null;
  };
  for (const st of c.steps) {
    const sink = [];
    const req = { method: st.request.method, targetUri: st.request.target_uri, headers: Object.fromEntries(st.request.headers), body: bodyOf(st.request) };
    const r = await sig.verifyRequest(req, resolveKey, store, st.now_ms, { ...(c.profile ? { profile: c.profile } : {}), observability: { metrics: MetricsStub(sink) } });
    const e = rec(r);
    if (!r.ok) {
      if (r.error.code !== 'FEDERATION_REQUEST_SIGNATURE_INVALID') throw new Error('unexpected code ' + r.error.code);
      if (r.error.params?.reason) e.reason = r.error.params.reason;
    }
    e.outcome = sink[0];
    st.expect = e;
  }
  return c;
}

const verifyCases = [];
function verifyCase(id, covers, { keys = KEYSET, profile, preload = [], throws = [], steps }) {
  verifyCases.push({ id, kind: 'verify', covers, keys, resolver_throws: throws, ...(profile ? { profile } : {}), preload_nonces: preload, steps });
}
const hdrList = (s) => [['Signature-Input', s['Signature-Input']], ['Signature', s.Signature], ['Content-Digest', s['Content-Digest']]];
function mkReq({ method = 'POST', target = URI, body = BODY, keyid = ROOT, nonce = NONCE0, now = NOW_MS, options = { profile: 'device' }, seed, extraHeaders = [] } = {}) {
  const s = sig.signRequest({ method, targetUri: target, body }, seed ?? SEED_OF[keyid] ?? KEYS.root.seed, keyid, nonce, now, { ...(options.profile ? { profile: options.profile } : {}), ...(options.expires_in_sec !== undefined ? { expiresInSec: options.expires_in_sec } : {}) });
  if (!s.ok) throw new Error('mkReq failed ' + JSON.stringify(options));
  return { method, target_uri: target, headers: [...hdrList(s.value), ...extraHeaders], ...bodyField(body), _signed: s.value };
}
const strip = (r) => { const { _signed, ...rest } = r; return rest; };
const step = (r, now = NOW_MS) => ({ request: strip(r), now_ms: now });

// A. valid combinations
{
  const g = mkReq();
  verifyCase('verify-golden-device-unspecified', ['CRP-SIG-060', 'CRP-SIG-050'], { steps: [step(g)] });
  verifyCase('verify-golden-device-profile', ['CRP-SIG-050'], { profile: 'device', steps: [step(g)] });
  verifyCase('verify-golden-relay-profile-rejects-tag', ['CRP-SIG-051'], { profile: 'relay', steps: [step(g)] });
  const rl = mkReq({ keyid: RELAY, options: { profile: 'relay' } });
  verifyCase('verify-relay-key-relay-profile', ['CRP-SIG-051'], { profile: 'relay', steps: [step(rl)] });
  verifyCase('verify-relay-key-unspecified', ['CRP-SIG-052'], { steps: [step(rl)] });
  verifyCase('verify-relay-key-device-profile', ['CRP-SIG-050', 'CRP-SIG-051'], { profile: 'device', steps: [step(rl)] });
  const rlExp = mkReq({ keyid: RELAY, options: { profile: 'relay', expires_in_sec: 120 } });
  verifyCase('verify-relay-with-expires', ['CRP-SIG-051'], { profile: 'relay', steps: [step(rlExp)] });
  verifyCase('verify-device-key-with-relay-signed-request', ['CRP-SIG-052'], { keys: { [ROOT]: { public_key_hex: KEYSET[ROOT].public_key_hex, kind: 'peer_relay' } }, steps: [step(g)] });
  verifyCase('verify-tag-key-mismatch-peer-relay-key', ['CRP-SIG-053'], { keys: { [ROOT]: { public_key_hex: KEYSET[ROOT].public_key_hex, kind: 'peer_relay' } }, profile: 'relay', steps: [step(g)] });
  verifyCase('verify-device-key-relay-request-no-tag', ['CRP-SIG-052'], { keys: { [RELAY]: { public_key_hex: KEYSET[RELAY].public_key_hex, kind: 'device' } }, steps: [step(rl)] });
  // key kind not defined
  verifyCase('verify-key-kind-unknown', ['CRP-SIG-053'], { keys: { [ROOT]: { public_key_hex: KEYSET[ROOT].public_key_hex, kind: 'service' } }, steps: [step(g)] });
  verifyCase('verify-key-kind-unknown-relay-profile', ['CRP-SIG-053'], { keys: { [RELAY]: { public_key_hex: KEYSET[RELAY].public_key_hex, kind: 'service' } }, profile: 'relay', steps: [step(rl)] });
  // replay
  verifyCase('verify-replay-same-store', ['CRP-SIG-061', 'CRP-SIG-062'], { steps: [step(g), step(g)] });
  verifyCase('verify-replay-twice-then-third', ['CRP-SIG-062'], { steps: [step(g), step(g), step(g)] });
  verifyCase('verify-replay-preloaded', ['CRP-SIG-062'], { preload: [{ keyid: ROOT, nonce: NONCE0, expires_at_ms: SEC_NOW * 1000 + 600000 }], steps: [step(g)] });
  verifyCase('verify-replay-preloaded-expired-entry-replaced', ['CRP-SIG-062'], { preload: [{ keyid: ROOT, nonce: NONCE0, expires_at_ms: NOW_MS - 1 }], steps: [step(g)] });
  verifyCase('verify-replay-preloaded-expires-exactly-now', ['CRP-SIG-062'], { preload: [{ keyid: ROOT, nonce: NONCE0, expires_at_ms: NOW_MS }], steps: [step(g)] });
  verifyCase('verify-replay-preloaded-expires-now-plus-1', ['CRP-SIG-062'], { preload: [{ keyid: ROOT, nonce: NONCE0, expires_at_ms: NOW_MS + 1 }], steps: [step(g)] });
  verifyCase('verify-replay-other-key-same-nonce-ok', ['CRP-SIG-061'], { preload: [{ keyid: DEV, nonce: NONCE0, expires_at_ms: NOW_MS + 600000 }], steps: [step(g)] });
  verifyCase('verify-replay-same-key-other-nonce-ok', ['CRP-SIG-061'], { preload: [{ keyid: ROOT, nonce: 'other', expires_at_ms: NOW_MS + 600000 }], steps: [step(g)] });
  // nonce is recorded only after a valid signature
  const bad = { ...g, headers: g.headers.map(([n, v]) => (n === 'Signature' ? [n, v.replace(/.$/, (c) => c)] : [n, v])) };
  const tampered = mkReq({ body: BODY });
  tampered.headers = tampered.headers.map(([n, v]) => (n === 'Signature' ? [n, 'sig1=:' + 'A'.repeat(86) + '==:'] : [n, v]));
  verifyCase('verify-bad-signature-does-not-consume-nonce', ['CRP-SIG-061'], { steps: [step(tampered), step(g)] });
  void bad;
  // two different requests sharing a nonce after verify
  const g2 = mkReq({ body: '{"envelopes":[1]}' });
  verifyCase('verify-replay-nonce-reused-with-different-body', ['CRP-SIG-061'], { steps: [step(g), step(g2)] });
  // resolver
  verifyCase('verify-resolver-throws', ['CRP-SIG-060'], { throws: [ROOT], steps: [step(g)] });
  verifyCase('verify-unknown-key', ['CRP-SIG-060'], { keys: {}, steps: [step(g)] });
  verifyCase('verify-key-for-other-id', ['CRP-SIG-060'], { keys: { [DEV]: KEYSET[DEV] }, steps: [step(g)] });
  verifyCase('verify-wrong-key-bytes', ['CRP-SIG-048'], { keys: { [ROOT]: { public_key_hex: hex(KEYS.device.pub), kind: 'device' } }, steps: [step(g)] });
  verifyCase('verify-key-31-bytes', ['CRP-SIG-060'], { keys: { [ROOT]: { public_key_hex: hex(KEYS.root.pub).slice(0, 62), kind: 'device' } }, steps: [step(g)] });
  verifyCase('verify-key-small-order', ['CRP-SIG-048'], { keys: { [ROOT]: { public_key_hex: '01' + '00'.repeat(31), kind: 'device' } }, steps: [step(g)] });
  // time window around created
  for (const [n, delta] of [['now-minus-300s', -300000], ['now-minus-300001ms', -300001], ['now-plus-300s', 300000], ['now-plus-300001ms', 300001], ['now-plus-299999ms', 299999], ['now-plus-1ms', 1], ['now-minus-1ms', -1], ['far-future', 86400000], ['far-past', -86400000]]) {
    verifyCase(`verify-window-${n}`, ['CRP-SIG-060', 'CRP-SIG-050'], { steps: [step(g, NOW_MS + delta)] });
  }
  for (const [n, e] of [['1', 1], ['60', 60], ['300', 300]]) {
    const r = mkReq({ options: { profile: 'device', expires_in_sec: e } });
    verifyCase(`verify-expires-${n}-at-boundary`, ['CRP-SIG-050'], { steps: [step(r, SEC_NOW * 1000 + e * 1000), step(mkReq({ nonce: 'b-' + n, options: { profile: 'device', expires_in_sec: e } }), SEC_NOW * 1000 + e * 1000 + 1)] });
  }
  // device profile, request without expires or tag
  const noExp = mkReq({ keyid: ROOT, options: { profile: 'relay' } });
  verifyCase('verify-device-key-no-tag-no-expires', ['CRP-SIG-050'], { steps: [step(noExp)] });
  verifyCase('verify-device-profile-no-tag', ['CRP-SIG-050'], { profile: 'device', steps: [step(noExp)] });
  const relayExpNoTag = mkReq({ keyid: ROOT, options: { profile: 'relay', expires_in_sec: 30 } });
  verifyCase('verify-device-key-no-tag-with-expires', ['CRP-SIG-050'], { steps: [step(relayExpNoTag)] });
  // request tampering
  const t = (over) => ({ ...strip(g), ...over });
  verifyCase('verify-tamper-method', ['CRP-SIG-048'], { steps: [step(t({ method: 'PUT' }))] });
  verifyCase('verify-tamper-method-lowercase-ok', ['CRP-SIG-043'], { steps: [step(t({ method: 'post' }))] });
  verifyCase('verify-tamper-target-host', ['CRP-SIG-043', 'CRP-SIG-048'], { steps: [step(t({ target_uri: 'https://relay-b.example/fed/v1/inbox' }))] });
  verifyCase('verify-tamper-target-path', ['CRP-SIG-048'], { steps: [step(t({ target_uri: URI + '/x' }))] });
  verifyCase('verify-tamper-target-query', ['CRP-SIG-048'], { steps: [step(t({ target_uri: URI + '?a=1' }))] });
  verifyCase('verify-tamper-target-invalid-url', ['CRP-SIG-043'], { steps: [step(t({ target_uri: 'not a url' }))] });
  verifyCase('verify-tamper-body', ['CRP-SIG-060'], { steps: [step(t({ body: '{"envelopes":[1]}' }))] });
  verifyCase('verify-tamper-body-empty', ['CRP-SIG-060'], { steps: [step({ method: 'POST', target_uri: URI, headers: g.headers.map(([n, v]) => [n, v]), body: '' })] });
}

// B. header presence, spelling and duplicates
{
  const g = mkReq();
  const H = g.headers;
  const hv = (n) => H.find(([k]) => k === n)[1];
  const withHeaders = (hs) => ({ ...strip(g), headers: hs });
  const only = (names) => H.filter(([n]) => names.includes(n));
  verifyCase('verify-headers-lowercase', ['CRP-SIG-043'], { steps: [step(withHeaders(H.map(([n, v]) => [n.toLowerCase(), v])))] });
  verifyCase('verify-headers-uppercase', ['CRP-SIG-043'], { steps: [step(withHeaders(H.map(([n, v]) => [n.toUpperCase(), v])))] });
  verifyCase('verify-headers-reordered', ['CRP-SIG-043'], { steps: [step(withHeaders([...H].reverse()))] });
  for (const n of ['Signature-Input', 'Signature', 'Content-Digest']) {
    verifyCase(`verify-header-missing-${n}`, ['CRP-SIG-060'], { steps: [step(withHeaders(H.filter(([k]) => k !== n)))] });
    verifyCase(`verify-header-empty-${n}`, ['CRP-SIG-060'], { steps: [step(withHeaders(H.map(([k, v]) => [k, k === n ? '' : v])))] });
    verifyCase(`verify-header-duplicate-diff-case-${n}`, ['CRP-SIG-043'], { steps: [step(withHeaders([...H, [n.toLowerCase(), hv(n)]]))] });
    verifyCase(`verify-header-whitespace-padded-${n}`, ['CRP-SIG-043'], { steps: [step(withHeaders(H.map(([k, v]) => [k, k === n ? ` \t${v}\t ` : v])))] });
  }
  verifyCase('verify-no-headers', ['CRP-SIG-060'], { steps: [step(withHeaders([]))] });
  verifyCase('verify-extra-headers-ignored', ['CRP-SIG-043'], { steps: [step(withHeaders([...H, ['X-Other', 'v'], ['Date', 'Tue, 20 Apr 2021 02:07:55 GMT']]))] });
  void only;
}

// C. Signature-Input parser: mutated parameter text, re-signed over the mutated tail so only the parser decides
const mkSigned = (tail, covered, comps = { method: 'POST', target: URI, body: BODY }, seed = KEYS.root.seed, label = 'sig1') => {
  const req = { method: comps.method, targetUri: comps.target, headers: { 'Content-Digest': goodDigest } };
  const b = sig.buildRfc9421SignatureBase(req, covered, tail);
  if (!b.ok) return null;
  const sg = sec.ed25519Sign(enc.encode(b.value), seed);
  return { method: comps.method, target_uri: comps.target, headers: [['Signature-Input', `${label}=${tail}`], ['Signature', `${label}=:${sec.encodeBase64(sg)}:`], ['Content-Digest', goodDigest]], body: BODY };
};
const COVERED3 = ['@method', '@target-uri', 'content-digest'];
const PARAMS = (extra) => `("@method" "@target-uri" "content-digest");created=${SEC_NOW};expires=${SEC_NOW + 300};keyid="${ROOT}";nonce="n-1";alg="ed25519";tag="classrup/relay-request/v1"${extra ?? ''}`;
{
  const sigIn = [
    ['valid', PARAMS()],
    ['extra-quoted-param', PARAMS(';foo="bar"')],
    ['extra-unquoted-int-param', PARAMS(';foo=5')],
    ['extra-unquoted-token-param', PARAMS(';foo=bar')],
    ['extra-bool-param-no-value', PARAMS(';foo')],
    ['extra-empty-quoted-param', PARAMS(';foo=""')],
    ['duplicate-param-created', PARAMS(`;created=${SEC_NOW}`)],
    ['duplicate-param-keyid', PARAMS(`;keyid="${ROOT}"`)],
    ['uppercase-param-name', PARAMS(';Foo="x"')],
    ['param-name-star-underscore', PARAMS(';a_b*c-d="x"')],
    ['param-name-dot', PARAMS(';a.b="x"')],
    ['trailing-semicolon', PARAMS(';')],
    ['double-semicolon', PARAMS(';;foo="x"')],
    ['leading-zero-created', `("@method" "@target-uri" "content-digest");created=0${SEC_NOW};keyid="${ROOT}";nonce="n";alg="ed25519"`],
    ['created-zero-literal', `("@method" "@target-uri" "content-digest");created=0;keyid="${ROOT}";nonce="n";alg="ed25519"`],
    ['created-negative', `("@method" "@target-uri" "content-digest");created=-5;keyid="${ROOT}";nonce="n";alg="ed25519"`],
    ['created-float', `("@method" "@target-uri" "content-digest");created=${SEC_NOW}.5;keyid="${ROOT}";nonce="n";alg="ed25519"`],
    ['created-exp-notation', `("@method" "@target-uri" "content-digest");created=1e9;keyid="${ROOT}";nonce="n";alg="ed25519"`],
    ['created-quoted', `("@method" "@target-uri" "content-digest");created="${SEC_NOW}";keyid="${ROOT}";nonce="n";alg="ed25519"`],
    ['created-huge', `("@method" "@target-uri" "content-digest");created=99999999999999999999;keyid="${ROOT}";nonce="n";alg="ed25519"`],
    ['created-max-safe', `("@method" "@target-uri" "content-digest");created=9007199254740991;keyid="${ROOT}";nonce="n";alg="ed25519"`],
    ['created-max-safe-plus-1', `("@method" "@target-uri" "content-digest");created=9007199254740992;keyid="${ROOT}";nonce="n";alg="ed25519"`],
    ['expires-quoted-ignored', `("@method" "@target-uri" "content-digest");created=${SEC_NOW};expires="x";keyid="${ROOT}";nonce="n";alg="ed25519";tag="classrup/relay-request/v1"`],
    ['expires-leading-zero', PARAMS().replace(`expires=${SEC_NOW + 300}`, `expires=0${SEC_NOW + 300}`)],
    ['missing-created', `("@method" "@target-uri" "content-digest");keyid="${ROOT}";nonce="n";alg="ed25519"`],
    ['missing-keyid', `("@method" "@target-uri" "content-digest");created=${SEC_NOW};nonce="n";alg="ed25519"`],
    ['missing-nonce', `("@method" "@target-uri" "content-digest");created=${SEC_NOW};keyid="${ROOT}";alg="ed25519"`],
    ['missing-alg', `("@method" "@target-uri" "content-digest");created=${SEC_NOW};keyid="${ROOT}";nonce="n"`],
    ['alg-uppercase', `("@method" "@target-uri" "content-digest");created=${SEC_NOW};keyid="${ROOT}";nonce="n";alg="Ed25519"`],
    ['alg-other', `("@method" "@target-uri" "content-digest");created=${SEC_NOW};keyid="${ROOT}";nonce="n";alg="rsa-pss-sha512"`],
    ['keyid-empty', `("@method" "@target-uri" "content-digest");created=${SEC_NOW};keyid="";nonce="n";alg="ed25519"`],
    ['nonce-empty', `("@method" "@target-uri" "content-digest");created=${SEC_NOW};keyid="${ROOT}";nonce="";alg="ed25519"`],
    ['keyid-unquoted', `("@method" "@target-uri" "content-digest");created=${SEC_NOW};keyid=${ROOT};nonce="n";alg="ed25519"`],
    ['keyid-int', `("@method" "@target-uri" "content-digest");created=${SEC_NOW};keyid=5;nonce="n";alg="ed25519"`],
    ['alg-unquoted', `("@method" "@target-uri" "content-digest");created=${SEC_NOW};keyid="${ROOT}";nonce="n";alg=ed25519`],
    ['tag-int', PARAMS().replace('tag="classrup/relay-request/v1"', 'tag=5')],
    ['tag-other', PARAMS().replace('classrup/relay-request/v1', 'other/tag')],
    ['tag-empty', PARAMS().replace('tag="classrup/relay-request/v1"', 'tag=""')],
    ['tag-uppercase', PARAMS().replace('classrup/relay-request/v1', 'CLASSRUP/relay-request/v1')],
    ['escape-in-nonce', `("@method" "@target-uri" "content-digest");created=${SEC_NOW};keyid="${ROOT}";nonce="a\\"b\\\\c";alg="ed25519"`],
    ['escape-invalid-n', `("@method" "@target-uri" "content-digest");created=${SEC_NOW};keyid="${ROOT}";nonce="a\\nb";alg="ed25519"`],
    ['escape-trailing-backslash', `("@method" "@target-uri" "content-digest");created=${SEC_NOW};keyid="${ROOT}";nonce="a\\";alg="ed25519"`],
    ['unterminated-quote', `("@method" "@target-uri" "content-digest");created=${SEC_NOW};keyid="${ROOT}";nonce="n;alg="ed25519"`],
    ['control-char-in-nonce', `("@method" "@target-uri" "content-digest");created=${SEC_NOW};keyid="${ROOT}";nonce="a\tb";alg="ed25519"`],
    ['nonce-with-semicolon-quoted', `("@method" "@target-uri" "content-digest");created=${SEC_NOW};keyid="${ROOT}";nonce="a;b=c";alg="ed25519"`],
    ['nonce-unicode', `("@method" "@target-uri" "content-digest");created=${SEC_NOW};keyid="${ROOT}";nonce="é😀";alg="ed25519"`],
    ['space-before-semicolon', `("@method" "@target-uri" "content-digest") ;created=${SEC_NOW};keyid="${ROOT}";nonce="n";alg="ed25519"`],
    ['space-after-semicolon', `("@method" "@target-uri" "content-digest"); created=${SEC_NOW};keyid="${ROOT}";nonce="n";alg="ed25519"`],
    ['space-around-equals', `("@method" "@target-uri" "content-digest");created = ${SEC_NOW};keyid="${ROOT}";nonce="n";alg="ed25519"`],
    ['no-parens', `"@method" "@target-uri" "content-digest";created=${SEC_NOW};keyid="${ROOT}";nonce="n";alg="ed25519"`],
    ['no-close-paren', `("@method" "@target-uri" "content-digest";created=${SEC_NOW};keyid="${ROOT}";nonce="n";alg="ed25519"`],
    ['empty-list', `();created=${SEC_NOW};keyid="${ROOT}";nonce="n";alg="ed25519"`],
    ['list-trailing-space', `("@method" "@target-uri" "content-digest" );created=${SEC_NOW};keyid="${ROOT}";nonce="n";alg="ed25519"`],
    ['list-leading-space', `( "@method" "@target-uri" "content-digest");created=${SEC_NOW};keyid="${ROOT}";nonce="n";alg="ed25519"`],
    ['list-double-space', `("@method"  "@target-uri" "content-digest");created=${SEC_NOW};keyid="${ROOT}";nonce="n";alg="ed25519"`],
    ['list-no-space', `("@method""@target-uri" "content-digest");created=${SEC_NOW};keyid="${ROOT}";nonce="n";alg="ed25519"`],
    ['list-empty-component', `("@method" "" "@target-uri" "content-digest");created=${SEC_NOW};keyid="${ROOT}";nonce="n";alg="ed25519"`],
    ['list-unquoted-component', `(@method "@target-uri" "content-digest");created=${SEC_NOW};keyid="${ROOT}";nonce="n";alg="ed25519"`],
    ['list-missing-method', `("@target-uri" "content-digest");created=${SEC_NOW};keyid="${ROOT}";nonce="n";alg="ed25519"`],
    ['list-missing-target-uri', `("@method" "content-digest");created=${SEC_NOW};keyid="${ROOT}";nonce="n";alg="ed25519"`],
    ['list-missing-content-digest', `("@method" "@target-uri");created=${SEC_NOW};keyid="${ROOT}";nonce="n";alg="ed25519"`],
    ['list-reordered', `("content-digest" "@target-uri" "@method");created=${SEC_NOW};keyid="${ROOT}";nonce="n";alg="ed25519"`],
    ['list-duplicate', `("@method" "@method" "@target-uri" "content-digest");created=${SEC_NOW};keyid="${ROOT}";nonce="n";alg="ed25519"`],
    ['list-extra-authority', `("@method" "@target-uri" "content-digest" "@authority");created=${SEC_NOW};keyid="${ROOT}";nonce="n";alg="ed25519"`],
    ['list-extra-unknown-derived', `("@method" "@target-uri" "content-digest" "@foo");created=${SEC_NOW};keyid="${ROOT}";nonce="n";alg="ed25519"`],
    ['list-extra-uppercase-header', `("@method" "@target-uri" "content-digest" "Content-Digest");created=${SEC_NOW};keyid="${ROOT}";nonce="n";alg="ed25519"`],
    ['list-extra-signature-params', `("@method" "@target-uri" "content-digest" "@signature-params");created=${SEC_NOW};keyid="${ROOT}";nonce="n";alg="ed25519"`],
    ['list-extra-missing-header', `("@method" "@target-uri" "content-digest" "x-missing");created=${SEC_NOW};keyid="${ROOT}";nonce="n";alg="ed25519"`],
    ['trailing-garbage', PARAMS() + 'x'],
    ['trailing-space', PARAMS() + ' '],
    ['leading-space-in-tail', ' ' + PARAMS()],
    ['inner-list-parameter', `("@method";req "@target-uri" "content-digest");created=${SEC_NOW};keyid="${ROOT}";nonce="n";alg="ed25519"`],
    ['very-long-keyid', `("@method" "@target-uri" "content-digest");created=${SEC_NOW};keyid="${'k'.repeat(5000)}";nonce="n";alg="ed25519"`],
    ['length-4096', (() => { const base = `("@method" "@target-uri" "content-digest");created=${SEC_NOW};keyid="${ROOT}";nonce="n";alg="ed25519";x="`; return base + 'y'.repeat(4096 - 'sig1='.length - base.length - 1) + '"'; })()],
    ['length-4097', (() => { const base = `("@method" "@target-uri" "content-digest");created=${SEC_NOW};keyid="${ROOT}";nonce="n";alg="ed25519";x="`; return base + 'y'.repeat(4097 - 'sig1='.length - base.length - 1) + '"'; })()],
  ];
  const SIGNING_KEY_OK = { [ROOT]: KEYSET[ROOT] };
  for (const [n, tail] of sigIn) {
    // covered list for the base: what the tail declares when it parses; fall back to the profile triple
    const declared = [...tail.slice(tail.indexOf('(') + 1, tail.indexOf(')') < 0 ? tail.length : tail.indexOf(')')).matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]);
    let r = mkSigned(tail, declared.length ? declared : COVERED3);
    if (!r) r = mkSigned(tail, COVERED3);
    if (!r) continue;
    verifyCase(`siginput-${n}`, ['CRP-SIG-046', 'CRP-SIG-043', 'CRP-SIG-044'], { keys: SIGNING_KEY_OK, steps: [step(r)] });
    verifyCase(`siginput-${n}-device`, ['CRP-SIG-046', 'CRP-SIG-050'], { keys: SIGNING_KEY_OK, profile: 'device', steps: [step(r)] });
  }
  // Signature header forms
  const tail = PARAMS();
  const base = mkSigned(tail, COVERED3);
  const sgv = base.headers[1][1];
  const b64sig = sgv.slice('sig1=:'.length, -1);
  const mutSig = [
    ['valid', sgv], ['other-label', sgv.replace('sig1=', 'sig2=')], ['no-label', `:${b64sig}:`], ['no-colons', `sig1=${b64sig}`], ['one-colon', `sig1=:${b64sig}`],
    ['empty-value', 'sig1=::'], ['url-alphabet', `sig1=:${b64sig.replace(/\+/g, '-').replace(/\//g, '_')}:`], ['unpadded', `sig1=:${b64sig.replace(/=+$/, '')}:`], ['63-bytes', `sig1=:${sec.encodeBase64(sec.decodeBase64(b64sig, 64).slice(0, 63))}:`],
    ['65-bytes', `sig1=:${sec.encodeBase64(Uint8Array.from([...sec.decodeBase64(b64sig, 64), 0]))}:`], ['two-signatures', `${sgv}, sig2=:${b64sig}:`], ['two-signatures-comma-no-space', `${sgv},sig2=:${b64sig}:`],
    ['leading-trailing-space', `  ${sgv}  `], ['non-canonical-tail', `sig1=:${b64sig.slice(0, -3)}${b64sig.slice(-3, -2) === 'R' ? 'S' : 'S'}==:`], ['space-after-label', `sig1= :${b64sig}:`], ['uppercase-label', sgv.replace('sig1', 'SIG1')],
    ['too-long-1025', 'sig1=:' + 'A'.repeat(1025 - 'sig1=:'.length - 1) + ':'], ['label-with-equals', `sig1=x=:${b64sig}:`],
  ];
  for (const [n, v] of mutSig) {
    const r = { ...base, headers: [base.headers[0], ['Signature', v], base.headers[2]] };
    verifyCase(`sigheader-${n}`, ['CRP-SIG-047'], { keys: SIGNING_KEY_OK, steps: [step(r)] });
  }
  // label variants: Signature-Input and Signature agree on a non-sig1 label
  for (const lab of ['sig1', 'sig-b26', 'a', 'A.b*c_d-e', 'x y', '1']) {
    const r = mkSigned(tail, COVERED3, undefined, undefined, lab);
    verifyCase(`label-${lab.replace(/[^A-Za-z0-9]/g, '_')}`, ['CRP-SIG-046', 'CRP-SIG-047'], { keys: SIGNING_KEY_OK, steps: [step(r)] });
  }
}

// D. fuzz: random edits applied to signed requests (sometimes re-signed over the edited Signature-Input)
{
  const kinds = [
    () => ({ keyid: ROOT, options: { profile: 'device' } }),
    () => ({ keyid: RELAY, options: { profile: 'relay' } }),
    () => ({ keyid: RELAY, options: { profile: 'relay', expires_in_sec: 1 + int(300) } }),
    () => ({ keyid: DEV, options: { profile: 'device', expires_in_sec: 1 + int(300) } }),
  ];
  const profiles = [undefined, undefined, 'device', 'relay'];
  const alphabet = ['"', '\\', ';', '=', ' ', '(', ')', ',', ':', '0', '9', 'a', 'Z', '-', '_', '*', '@', '\t'];
  for (let i = 0; i < 1500; i++) {
    const k = kinds[int(kinds.length)]();
    const nonce = 'n-' + i;
    const created = NOW_MS + pick([0, 0, 0, 1000, -1000, 299000, -299000, 300000, -300000, 301000, -301000]);
    const body = pick([BODY, '', 'x'.repeat(int(50)), '{"envelopes":[1,2]}']);
    const r = mkReq({ ...k, nonce, body, now: created });
    let hs = r.headers.map(([n, v]) => [n, v]);
    const ops = int(4);
    let resign = false;
    for (let j = 0; j < ops; j++) {
      const target = pick([0, 0, 0, 1, 2]);
      let [n, v] = hs[target];
      const p = int(v.length + 1);
      const op = rng.next();
      const ch = pick(alphabet);
      if (op < 0.35) v = v.slice(0, p) + ch + v.slice(p);
      else if (op < 0.6) v = v.slice(0, p) + v.slice(p + 1);
      else if (op < 0.85) v = v.slice(0, p) + ch + v.slice(p + 1);
      else { const q = int(v.length); v = v.slice(0, Math.min(p, q)) + v.slice(Math.max(p, q)); }
      hs[target] = [n, v];
      if (target === 0 && rng.next() < 0.7) resign = true;
    }
    if (rng.next() < 0.15) hs = hs.filter((_, idx) => idx !== int(3));
    let reqObj = { ...strip(r), headers: hs };
    if (resign) {
      const si = hs.find(([n]) => n === 'Signature-Input')?.[1] ?? '';
      const eq = si.indexOf('=');
      if (eq > 0) {
        const tail = si.slice(eq + 1).trim();
        const declared = [...tail.slice(1, tail.indexOf(')') < 0 ? tail.length : tail.indexOf(')')).matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]);
        const key = SEED_OF[k.keyid];
        const rr = mkSigned(tail, declared.length ? declared : COVERED3, { method: reqObj.method, target: reqObj.target_uri, body: BODY }, key, si.slice(0, eq).trim() || 'sig1');
        if (rr) {
          hs = hs.map(([n, v]) => (n === 'Signature' ? ['Signature', rr.headers[1][1]] : [n, v]));
          reqObj = { ...reqObj, headers: hs };
        }
      }
    }
    verifyCase(`verify-fuzz-${String(i).padStart(4, '0')}`, ['CRP-SIG-060', 'CRP-SIG-046', 'CRP-SIG-047', 'CRP-SIG-041'], { profile: pick(profiles), steps: [{ request: reqObj, now_ms: NOW_MS }] });
  }
}

// RFC 9421 appendix B.2.6 key through the whole profile is impossible (no nonce/alg): verify must reject it
{
  const fx = JSON.parse((await import('node:fs')).readFileSync(new URL('../../../test-vectors/federation/rfc9421.json', import.meta.url), 'utf8')).appendixB26;
  const pub = sec.decodeBase64url(fx.publicKeyBase64url, 32);
  verifyCase('verify-rfc9421-appendix-b26-rejected-no-nonce', ['CRP-SIG-046'], {
    keys: { 'test-key-ed25519': { public_key_hex: hex(pub), kind: 'device' } },
    steps: [{ request: { method: fx.method, target_uri: fx.targetUri, headers: [...Object.entries(fx.headers), ['Signature-Input', fx.signatureInput], ['Signature', fx.signature], ['Content-Digest', goodDigest]], body: '{"hello": "world"}' }, now_ms: fx.created * 1000 }],
  });
}

for (const c of verifyCases) { await runVerify(c); push(c); }

// ---------------------------------------------------------------- output
const hist = {};
for (const c of cases) hist[c.kind] = (hist[c.kind] || 0) + 1;
const vhist = {};
for (const c of cases.filter((x) => x.kind === 'verify')) for (const st of c.steps) { const k = st.expect.ok ? 'ok' : st.expect.reason ?? 'invalid(no reason)'; vhist[k] = (vhist[k] || 0) + 1; }
// ---- KD-14 / type-violation annotations (independent predicates, see lib.mjs) ----
for (const c of cases) {
  if (c.kind === 'signature_base' || c.kind === 'sign') {
    const uri = c.kind === 'sign' ? c.request.target_uri : c.target_uri;
    if (!isNormalHttpUri(uri)) c.uri_failclosed = true;
  } else if (c.kind === 'verify') {
    for (const st of c.steps) if (!isNormalHttpUri(st.request.target_uri)) st.request.uri_failclosed = true;
    if (Object.values(c.keys).some((k) => k.kind !== 'device' && k.kind !== 'peer_relay')) c.type_violation = 'key kind outside {device, peer_relay}';
  }
}

emit('rfc9421-differential.json', {
  suite: 'rfc9421-differential',
  version: 1,
  source: {
    generator: 'protocol/tools/vectorgen/federation/gen-rfc9421-differential.mjs',
    oracle: 'packages/federation/src/protocol/signatures/http-sig.ts (computeContentDigest, verifyContentDigest, buildRfc9421SignatureBase, signRequest, verifyRequest + createInMemoryNonceStore); verdict, `params.reason` and metric outcome recorded verbatim',
    oracle_sha256: oracleDigest(['packages/federation/src/protocol/signatures/http-sig.ts', 'packages/federation/src/protocol/signatures/envelope.ts', 'packages/security/src/cryptography/primitives.ts']),
    keys: 'repo golden seeds (protocol/test-vectors/federation/envelope-golden.json); all keys synthetic',
    clock: 'injected `now_ms`; fixed 2026-11-04T10:00:00.000Z unless a case moves it',
    kinds: hist,
    verify_step_histogram: vhist,
    notes: [
      'headers are [name, value] pairs in order; the TS oracle receives them as a Record (duplicates differing only in case are preserved by key spelling)',
      'KD-14: only URIs whose WHATWG normal form equals the input (and that fit the grammar of isNormalHttpUri in lib.mjs) are portable; cases with other URIs record what TS does and carry `uri_failclosed` (case level for signature_base/sign, `request.uri_failclosed` per verify step): the Rust verifier fails closed at the signature-base step instead',
      '`type_violation` marks cases that feed the TS oracle a value outside its declared types (a key kind other than device/peer_relay); the Rust types cannot express them, so Rust harnesses skip them',
    ],
  },
  cases,
});
