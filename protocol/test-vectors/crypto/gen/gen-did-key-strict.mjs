#!/usr/bin/env node
// Strict did:key (Ed25519, multicodec 0xed01, base58btc 'z') decode vectors (IR-010 / N1).
//
// Legacy decode (CRP-DID-002/003) validates only syntax, multicodec 0xed01, 32-byte payload length,
// and base58btc round-trip (recorded from `packages/security/src/cryptography/primitives.ts`).
// Strict decode additionally requires the 32-byte payload to be a canonical encoding of a prime-order
// (non-small-order, torsion-free) Ed25519 curve point, rejecting otherwise with
// `FEDERATION_DID_UNSUPPORTED` and a diagnostic reason (`small_order`, `non_canonical`,
// `not_on_curve`, `not_torsion_free`).
//
// Deterministic; synthetic keys only. Read-only use of repo sources.
//   node protocol/test-vectors/crypto/gen/gen-did-key-strict.mjs > protocol/test-vectors/crypto/did-key-strict.json
import { readFileSync } from 'node:fs';

const repo = new URL('../../../../', import.meta.url);
const sec = await import(new URL('packages/security/src/index.ts', repo).href);
const noble = await import(new URL('packages/security/node_modules/@noble/curves/ed25519.js', repo).href);
const { ed25519, ED25519_TORSION_SUBGROUP } = noble;
const Point = ed25519.Point;

const rfc8032 = JSON.parse(readFileSync(new URL('protocol/test-vectors/federation/rfc8032.json', repo), 'utf8'));
const golden = JSON.parse(readFileSync(new URL('protocol/test-vectors/federation/envelope-golden.json', repo), 'utf8'));

const P = 2n ** 255n - 19n;
const hex = (u) => Buffer.from(u).toString('hex');
const unhex = (s) => new Uint8Array(Buffer.from(s, 'hex'));
const bigToLe = (n, len) => {
  const o = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    o[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  return o;
};

/** Canonical Edwards point encoding check (mirrors primitives.ts `isCanonicalPointEncoding` / ed25519.rs). */
function isCanonicalPointEncoding(bytes) {
  if (bytes.length !== 32) return false;
  const top = bytes[31] & 0x7f;
  const sign = (bytes[31] & 0x80) !== 0;
  let allFf = true;
  let allZero = true;
  for (let i = 1; i < 31; i++) {
    if (bytes[i] !== 0xff) allFf = false;
    if (bytes[i] !== 0x00) allZero = false;
  }
  if (top === 0x7f && allFf) {
    if (bytes[0] >= 0xed) return false; // y >= p = 2^255 - 19
    if (bytes[0] === 0xec && sign) return false; // y = p - 1 (x = 0) with sign bit
  } else if (top === 0x00 && bytes[0] === 0x01 && sign && allZero) {
    return false; // y = 1 (identity, x = 0) with sign bit
  }
  return true;
}

/** Independent strict Ed25519 public-key classifier for cross-checking every generated vector. */
function classifyStrictKey(pk) {
  if (!isCanonicalPointEncoding(pk)) return { ok: false, reason: 'non_canonical' };
  let pt;
  try {
    pt = Point.fromBytes(pk, false);
  } catch {
    return { ok: false, reason: 'not_on_curve' };
  }
  if (pt.isSmallOrder()) return { ok: false, reason: 'small_order' };
  if (!pt.isTorsionFree()) return { ok: false, reason: 'not_torsion_free' };
  return { ok: true, reason: null };
}

const cases = [];
const seenIds = new Set();

function addCase({ id, category, covers, pk, expectedStrictReason, expectedDid = null, note = null }) {
  if (seenIds.has(id)) throw new Error(`duplicate case id: ${id}`);
  seenIds.add(id);
  const pkHex = hex(pk);
  const did = sec.didFromPublicKey(pk);
  if (expectedDid !== null && did !== expectedDid) {
    throw new Error(`${id}: didFromPublicKey mismatch: got ${did}, expected ${expectedDid}`);
  }
  // Verify legacy decode accepts and round-trips identically to pk.
  const legacyDecoded = sec.publicKeyFromDid(did);
  if (hex(legacyDecoded) !== pkHex) {
    throw new Error(`${id}: legacy publicKeyFromDid did not round-trip`);
  }
  // Cross-check independent strict classifier.
  const strict = classifyStrictKey(pk);
  const wantAccept = expectedStrictReason === null;
  if (strict.ok !== wantAccept || strict.reason !== expectedStrictReason) {
    throw new Error(
      `${id}: strict classification mismatch: got (${strict.ok}, ${strict.reason}), expected (${wantAccept}, ${expectedStrictReason})`,
    );
  }
  const entry = {
    id,
    category,
    covers,
    did,
    pk_hex: pkHex,
    expect_legacy: 'accept',
    expect_strict: wantAccept ? 'accept' : 'reject',
    ...(wantAccept ? {} : { strict_error_code: 'FEDERATION_DID_UNSUPPORTED', strict_reason: expectedStrictReason }),
    ...(note ? { note } : {}),
  };
  cases.push(entry);
}

// ---- 1. All 8 small-order Ed25519 keys from rfc8032.json ----
if (rfc8032.smallOrderPublicKeys.length !== 8) {
  throw new Error(`expected 8 smallOrderPublicKeys in rfc8032.json, found ${rfc8032.smallOrderPublicKeys.length}`);
}
for (const [i, pkHex] of rfc8032.smallOrderPublicKeys.entries()) {
  addCase({
    id: `small-order-${i}`,
    category: 'small_order',
    covers: ['CRP-DID-002', 'CRP-DID-003', 'CRP-SIG-003'],
    pk: unhex(pkHex),
    expectedStrictReason: 'small_order',
    note: `rfc8032.json smallOrderPublicKeys[${i}]`,
  });
}

// ---- 2. Non-canonical Edwards point encodings (y >= p, x = 0 with sign bit) ----
const nonCanonicalExplicit = [
  ['non-canonical-y1-signbit', '0100000000000000000000000000000000000000000000000000000000000080', 'y = 1 (x = 0) with sign bit set'],
  ['non-canonical-y-p-minus-1-signbit', 'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff', 'y = p - 1 (x = 0) with sign bit set'],
  ['non-canonical-y-p', 'edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f', 'y = p = 2^255 - 19 (unreduced)'],
  ['non-canonical-y-p-signbit', 'edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff', 'y = p with sign bit set'],
  ['non-canonical-y-p-plus-1', 'eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f', 'y = p + 1 (unreduced)'],
  ['non-canonical-y-p-plus-1-signbit', 'eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff', 'y = p + 1 with sign bit set'],
  ['non-canonical-y-max', 'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f', 'y = 2^255 - 1 (max unreduced y)'],
  ['non-canonical-all-ff', 'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff', 'y = 2^255 - 1 with sign bit set (0xff * 32)'],
];
for (const [id, pkHex, note] of nonCanonicalExplicit) {
  addCase({
    id,
    category: 'non_canonical',
    covers: ['CRP-DID-002', 'CRP-DID-003', 'CRP-SIG-003'],
    pk: unhex(pkHex),
    expectedStrictReason: 'non_canonical',
    note,
  });
}
// Valid low-y curve points (y in 2..18) re-encoded non-canonically as y + p < 2^255.
for (let y = 2; y <= 18; y++) {
  let onCurve = false;
  try {
    Point.fromBytes(bigToLe(BigInt(y), 32), false);
    onCurve = true;
  } catch {
    onCurve = false;
  }
  if (!onCurve) continue;
  addCase({
    id: `non-canonical-y${y}-plus-p`,
    category: 'non_canonical',
    covers: ['CRP-DID-002', 'CRP-DID-003', 'CRP-SIG-003'],
    pk: bigToLe(BigInt(y) + P, 32),
    expectedStrictReason: 'non_canonical',
    note: `valid curve point y = ${y} encoded non-canonically as y + p`,
  });
}

// ---- 3. Canonical-y 32-byte encodings that are not on the Edwards curve ----
let offCurveFound = 0;
for (let y = 2n; y < 200n && offCurveFound < 4; y++) {
  const pk = bigToLe(y, 32);
  try {
    Point.fromBytes(pk, false);
  } catch {
    addCase({
      id: `not-on-curve-y${y}`,
      category: 'not_on_curve',
      covers: ['CRP-DID-002', 'CRP-DID-003', 'CRP-SIG-003'],
      pk,
      expectedStrictReason: 'not_on_curve',
      note: `canonical y = ${y} has no square root for x^2 on edwards25519`,
    });
    offCurveFound++;
  }
}

// ---- 4. Mixed-order / non-torsion-free public keys (prime-order A + non-identity torsion T) ----
const torsionPoints = ED25519_TORSION_SUBGROUP.map(unhex);
const baseKeys = [
  ['golden-root', sec.ed25519GetPublicKey(unhex(golden.keys.root.seedHex))],
  ['golden-device', sec.ed25519GetPublicKey(unhex(golden.keys.device.seedHex))],
  ['rfc8032-test1', unhex(rfc8032.vectors[0].publicKey)],
];
for (const [baseName, basePk] of baseKeys) {
  const A = Point.fromBytes(basePk, false);
  if (!A.isTorsionFree()) throw new Error(`base key ${baseName} is not torsion-free`);
  for (const [ti, tb] of torsionPoints.entries()) {
    const T = Point.fromBytes(tb, true);
    if (T.is0()) continue; // adding identity produces A (prime-order), not mixed-order
    const pkMixed = A.add(T).toBytes();
    addCase({
      id: `mixed-order-${baseName}-torsion-${ti}`,
      category: 'not_torsion_free',
      covers: ['CRP-DID-002', 'CRP-DID-003', 'CRP-SIG-003'],
      pk: pkMixed,
      expectedStrictReason: 'not_torsion_free',
      note: `A (${baseName}) + ED25519_TORSION_SUBGROUP[${ti}]`,
    });
  }
}

// ---- 5. Valid prime-order Ed25519 keys from envelope-golden.json & rfc8032.json ----
for (const keyName of ['root', 'device', 'relay']) {
  const entry = golden.keys[keyName];
  const pk = sec.ed25519GetPublicKey(unhex(entry.seedHex));
  addCase({
    id: `valid-golden-${keyName}`,
    category: 'valid',
    covers: ['CRP-DID-001', 'CRP-DID-002', 'CRP-SIG-003'],
    pk,
    expectedStrictReason: null,
    expectedDid: entry.did,
    note: `envelope-golden.json keys.${keyName}`,
  });
}
for (const v of rfc8032.vectors) {
  const slug = v.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  addCase({
    id: `valid-rfc8032-${slug}`,
    category: 'valid',
    covers: ['CRP-DID-001', 'CRP-DID-002', 'CRP-SIG-003'],
    pk: unhex(v.publicKey),
    expectedStrictReason: null,
    note: `rfc8032.json ${v.name}`,
  });
}

const out = {
  suite: 'did-key-strict',
  version: 1,
  synthetic: true,
  source: {
    synthetic: true,
    generator: 'protocol/test-vectors/crypto/gen/gen-did-key-strict.mjs',
    oracle:
      'packages/security/src/cryptography/primitives.ts (didFromPublicKey / publicKeyFromDid) + @noble/curves ed25519 canonical/subgroup checks (IR-010 / N1)',
    files: [
      'packages/security/src/cryptography/primitives.ts',
      'protocol/test-vectors/federation/rfc8032.json',
      'protocol/test-vectors/federation/envelope-golden.json',
    ],
    note: 'Synthetic keys only. Legacy decode follows CRP-DID-002/003 (format, multicodec 0xed01, length 32, base58btc round-trip); strict decode additionally rejects non-canonical, off-curve, small-order, and mixed-order (non-torsion-free) points with FEDERATION_DID_UNSUPPORTED.',
  },
  caseCount: cases.length,
  cases,
};

process.stdout.write(JSON.stringify(out, null, 2) + '\n');
const counts = {};
for (const c of cases) counts[c.category] = (counts[c.category] ?? 0) + 1;
console.error(`did-key-strict: total=${cases.length} categories=${JSON.stringify(counts)}`);
