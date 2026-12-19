#!/usr/bin/env node
// did:key (Ed25519, multicodec 0xed01, base58btc 'z') vectors with verdicts recorded from the
// canonical TypeScript implementation (primitives.ts `didFromPublicKey` / `publicKeyFromDid`).
// Deterministic; synthetic keys only.
//   node protocol/test-vectors/crypto/gen/gen-did-key.mjs > protocol/test-vectors/crypto/did-key.json
import { createHash } from 'node:crypto';

const repo = new URL('../../../../', import.meta.url);
const sec = await import(new URL('packages/security/src/index.ts', repo).href);
const hex = (u) => Buffer.from(u).toString('hex');
const unhex = (s) => new Uint8Array(Buffer.from(s, 'hex'));
const stream = (label, n) => { const out = []; let c = 0; while (out.length < n) out.push(...createHash('sha256').update(`${label}:${c++}`).digest()); return Uint8Array.from(out.slice(0, n)); };
const A58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

const encodeCases = [];
const pks = [
  new Uint8Array(32), new Uint8Array(32).fill(0xff), new Uint8Array(32).fill(1),
  Uint8Array.from({ length: 32 }, (_, i) => i), Uint8Array.from({ length: 32 }, (_, i) => 0x10 + i), Uint8Array.from({ length: 32 }, (_, i) => 0x20 + i),
  unhex('d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a'),
  Uint8Array.from({ length: 32 }, (_, i) => (i === 0 ? 0 : 0x80)),
];
for (let i = 0; i < 60; i++) pks.push(stream(`pk${i}`, 32));
for (const pk of pks) encodeCases.push({ pk_hex: hex(pk), did: sec.didFromPublicKey(pk) });
const badEncode = [];
for (const n of [0, 1, 31, 33, 34, 64]) {
  let ts_error; try { sec.didFromPublicKey(new Uint8Array(n)); } catch (e) { ts_error = String(e.message); }
  badEncode.push({ len: n, expect: ts_error === undefined ? 'accept' : 'reject' });
}

// decode: curated + generated
const decodeCases = [];
function dec(did, covers) {
  const c = { did, covers };
  try { c.pk_hex = hex(sec.publicKeyFromDid(did)); c.expect = 'accept'; } catch (e) { c.expect = 'reject'; c.ts_error = String(e?.message ?? e); }
  decodeCases.push(c);
}
const b58 = (bytes) => { let n = 0n; for (const b of bytes) n = n * 256n + BigInt(b); let t = ''; while (n > 0n) { t = A58[Number(n % 58n)] + t; n /= 58n; } return t; };
const valid = encodeCases.map((c) => c.did);
for (const d of valid) dec(d, 'valid');
const g = valid[3];
const body = g.slice('did:key:z'.length);
for (const [d, c] of [
  ['', 'empty'], ['did:key:z', 'prefix only'], ['did:key:', 'no multibase'], [g.replace('did:key:z', 'did:key:Z'), 'upper Z'], [g.replace('did:key:z', 'did:key:f'), 'wrong multibase'],
  [g.replace('did:key:', 'did:web:'), 'wrong method'], [g.replace('did:key:', 'DID:key:'), 'upper DID'], [g.replace('did:key:', 'did:KEY:'), 'upper KEY'], [' ' + g, 'leading space'], [g + ' ', 'trailing space'], [g + '\n', 'trailing newline'],
  [g.slice('did:key:z'.length), 'no prefix'], ['did:key:z' + body.slice(0, -1), 'truncated by one'], ['did:key:z' + body + '1', 'one char longer'], ['did:key:z' + body.slice(1), 'first char removed'],
  ['did:key:z' + '1' + body, 'leading 1 (non-canonical)'], ['did:key:z' + '11' + body.slice(2), 'leading 11'],
  ['did:key:z' + body.replace(body[5], '0'), 'zero not in alphabet'], ['did:key:z' + body.replace(body[5], 'O'), 'O not in alphabet'], ['did:key:z' + body.replace(body[5], 'I'), 'I not in alphabet'],
  ['did:key:z' + body.replace(body[5], 'l'), 'l not in alphabet'], ['did:key:z' + body.replace(body[5], '+'), 'plus'], ['did:key:z' + body.replace(body[5], 'é'), 'non-ascii'], ['did:key:z' + body.replace(body[5], 'Ａ'), 'fullwidth'],
  ['did:key:z' + 'z'.repeat(47), 'all z'], ['did:key:z' + '1'.repeat(47), 'all 1'], ['did:key:z' + '2'.repeat(47), 'all 2'], ['did:key:z' + 'z'.repeat(46), 'all z len46'], ['did:key:z' + 'z'.repeat(48), 'all z len48'], ['did:key:z' + 'z'.repeat(49), 'len49'], ['did:key:z' + 'z'.repeat(45), 'len45'],
  [g + g, 'concatenated'], [g + ':fragment', 'fragment suffix'], [g + '#' + g.slice(8), 'key fragment'],
]) dec(d, c);
// other multicodecs / lengths with a canonical base58 body
const pk32 = stream('codec-pk', 32);
for (const [name, prefix, key] of [
  ['ed25519 ok', [0xed, 0x01], pk32], ['secp256k1-pub e7 01', [0xe7, 0x01], stream('k33', 33)], ['x25519 ec 01', [0xec, 0x01], pk32], ['p256 80 24', [0x80, 0x24], stream('k33b', 33)],
  ['ed25519 prefix + 33 bytes', [0xed, 0x01], stream('k33c', 33)], ['ed25519 prefix + 31 bytes', [0xed, 0x01], stream('k31', 31)], ['ed25519 prefix + 0 bytes', [0xed, 0x01], new Uint8Array(0)],
  ['ed 02', [0xed, 0x02], pk32], ['ee 01', [0xee, 0x01], pk32], ['ed 00 01', [0xed, 0x00, 0x01], stream('k31b', 31)], ['00 ed 01', [0x00, 0xed, 0x01], stream('k31c', 31)],
]) dec('did:key:z' + b58(new Uint8Array([...prefix, ...key])), `codec: ${name}`);
// generated single-character mutations of valid DIDs
let st = 20261216;
const rnd = () => { st ^= st << 13; st >>>= 0; st ^= st >>> 17; st ^= st << 5; st >>>= 0; return st; };
for (let i = 0; i < 160; i++) {
  const d = valid[rnd() % valid.length];
  const pos = 'did:key:z'.length + (rnd() % (d.length - 'did:key:z'.length));
  const ch = A58[rnd() % 58];
  const m = d.slice(0, pos) + ch + d.slice(pos + 1);
  dec(m, 'generated: one base58 character replaced');
}
for (let i = 0; i < 40; i++) {
  const d = valid[rnd() % valid.length];
  const pos = 'did:key:z'.length + (rnd() % (d.length - 'did:key:z'.length));
  dec(d.slice(0, pos) + d.slice(pos + 1), 'generated: one character deleted');
  dec(d.slice(0, pos) + A58[rnd() % 58] + d.slice(pos), 'generated: one character inserted');
}

process.stdout.write(JSON.stringify({
  suite: 'did-key',
  version: 1,
  source: { generator: 'protocol/test-vectors/crypto/gen/gen-did-key.mjs', oracle: 'packages/security/src/cryptography/primitives.ts didFromPublicKey / publicKeyFromDid' },
  encode: encodeCases,
  encode_wrong_length: badEncode,
  decode: decodeCases,
}) + '\n');
