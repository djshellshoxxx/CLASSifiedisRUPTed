#!/usr/bin/env node
// Writes the shared audit evidence vectors (docs/protocol/AUDIT_EVIDENCE.md section 8). Usage:
//   node packages/security/scripts/gen-audit-evidence-vectors.mjs [--check]
//   --check   compare the checked-in file with a fresh generation; exit 1 when they differ
// Every expected report below is worked out by hand from the specification. The generator assembles the evidence itself,
// without buildAuditEvidence, and throws when the TypeScript verifier disagrees with an expectation.
// Deterministic: seeds are 32 equal bytes, ids and times are fixed, no clock and no randomness.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ed25519 } from '@noble/curves/ed25519.js';
import { sha512 } from '@noble/hashes/sha2.js';
import {
  ED25519_ORDER,
  canonicalizeBytes,
  decodeBase64,
  decodeBase64url,
  didFromPublicKey,
  ed25519GetPublicKey,
  ed25519Sign,
  encodeBase64,
  encodeBase64url,
  jcs,
} from '../src/cryptography/index.ts';
import { buildAuditEvidence } from '../src/authz/authorization/evidence.ts';
import {
  canonicalAuditReport,
  verifyAuditEvidence,
  verifyLegacyAuditLog,
} from '../src/authz/authorization/evidence-verify.ts';

const OUT = new URL('../../../sdk/rust/crates/classrupted-audit/tests/vectors/audit-evidence-v1.json', import.meta.url);
const ZERO = '0'.repeat(64);
const encoder = new TextEncoder();

const sha256 = (data, encoding) => createHash('sha256').update(data).digest(encoding);

function party(fill) {
  const privateKey = new Uint8Array(32).fill(fill);
  const publicKey = ed25519GetPublicKey(privateKey);
  return { did: didFromPublicKey(publicKey), privateKey, publicKey };
}
const A = party(0x11); // relay key
const B = party(0x22); // relay key after rotation
const STRANGER = party(0x33);
const X = party(0x44); // exporter
const Y = party(0x55); // another exporter

const sign = (payload, signer) => ({ ...payload, signature: encodeBase64url(ed25519Sign(canonicalizeBytes(payload), signer.privateKey)) });
const without = (value, ...keys) => Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)));

// Strict Ed25519 negative-vector constructors (malleable S >= L, small-order A, mixed-order/torsion A).
function malleableSignature(sigB64) {
  const sig = decodeBase64url(sigB64, 64);
  let s = 0n;
  for (let i = 31; i >= 0; i -= 1) s = (s << 8n) | BigInt(sig[32 + i]);
  let sPlusL = s + ED25519_ORDER;
  const out = new Uint8Array(sig);
  for (let i = 0; i < 32; i += 1) {
    out[32 + i] = Number(sPlusL & 0xffn);
    sPlusL >>= 8n;
  }
  return encodeBase64url(out);
}

const IDENTITY_PUB = new Uint8Array(32);
IDENTITY_PUB[0] = 1;
const SMALL_ORDER = { did: didFromPublicKey(IDENTITY_PUB), publicKey: IDENTITY_PUB };
// (R = B, S = 1) satisfies [1]B == B + [k]O for any message, failing strictly on small-order A.
const SMALL_ORDER_SIG = (() => {
  const sig = new Uint8Array(64);
  sig.set(ed25519.Point.BASE.toBytes(), 0);
  sig[32] = 1;
  return encodeBase64url(sig);
})();

// Order-2 torsion point (0, p - 1) added to a prime-order public key yields a non-small-order mixed-order point.
const ORDER_2_BYTES = new Uint8Array(32).fill(0xff);
ORDER_2_BYTES[0] = 0xec;
ORDER_2_BYTES[31] = 0x7f;
const ORDER_2_POINT = ed25519.Point.fromBytes(ORDER_2_BYTES, false);

function torsionParty(base) {
  const mixedPoint = ed25519.Point.fromBytes(base.publicKey, false).add(ORDER_2_POINT);
  const publicKey = mixedPoint.toBytes();
  return { did: didFromPublicKey(publicKey), privateKey: base.privateKey, publicKey, mixedPoint };
}
const TORSION_A = torsionParty(A);
const TORSION_X = torsionParty(X);

/** Constructs an exact cofactorless equation-satisfying signature [S]B == R + [k]A_mixed (even k) that fails only torsion-free checks. */
function signTorsion(payload, signer) {
  const msg = canonicalizeBytes(payload);
  const h = sha512(signer.privateKey);
  h[0] &= 248;
  h[31] &= 127;
  h[31] |= 64;
  let aScalar = 0n;
  for (let i = 31; i >= 0; i -= 1) aScalar = (aScalar << 8n) | BigInt(h[i]);
  for (let rScalar = 1n; ; rScalar += 1n) {
    const rBytes = ed25519.Point.BASE.multiply(rScalar).toBytes();
    const buf = new Uint8Array(64 + msg.length);
    buf.set(rBytes, 0);
    buf.set(signer.publicKey, 32);
    buf.set(msg, 64);
    const kh = sha512(buf);
    let k = 0n;
    for (let i = 63; i >= 0; i -= 1) k = (k << 8n) | BigInt(kh[i]);
    k %= ED25519_ORDER;
    if ((k & 1n) !== 0n) continue;
    let s = (rScalar + k * aScalar) % ED25519_ORDER;
    const sig = new Uint8Array(64);
    sig.set(rBytes, 0);
    for (let i = 0; i < 32; i += 1) {
      sig[32 + i] = Number(s & 0xffn);
      s >>= 8n;
    }
    return { ...payload, signature: encodeBase64url(sig) };
  }
}

// --- Records and checkpoints ---

/** Section 2, computed here on its own so that the entry hash of the implementation is checked too. */
function hashEntry(entry) {
  const absent = { errorCode: null, idempotencyKeyHash: null, reason: null, resourceId: null, resourceType: null, tenantId: null };
  return sha256(jcs({ ...absent, ...without(entry, 'entryHash'), v: 1 }), 'hex');
}

const rehash = (entry) => ({ ...entry, entryHash: hashEntry(entry) });

function chain(count, edit = () => ({})) {
  const out = [];
  let prevHash = ZERO;
  for (let seq = 1; seq <= count; seq += 1) {
    const at = `2026-03-01T00:0${seq}:00.000Z`;
    const entry = rehash({
      id: `aud_vector_${seq}`,
      seq,
      occurredAt: at,
      recordedAt: at,
      actorKey: 'a1'.repeat(32),
      capability: 'security.audit.read',
      outcome: 'allow',
      coalescedCount: 1,
      prevHash,
      ...edit(seq),
    });
    out.push(entry);
    prevHash = entry.entryHash;
  }
  return out;
}

const main = chain(8);
const rewritten = chain(3, (seq) => (seq === 2 ? { outcome: 'deny' } : {}));
const forged = chain(2, () => ({ capability: 'forged.history' }));
const rich = chain(3, (seq) => [
  { resourceType: 'listing', resourceId: 'lst_1', errorCode: 'FORBIDDEN', reason: 'Prüfung für Zoë: 監査 🔍 e\u0301', tenantId: 'tenant:a', idempotencyKeyHash: 'b2'.repeat(32) },
  { outcome: 'deny', reason: 'quote " backslash \\ slash / tab \t newline \n return \r bell \u0007 nul \u0000 del \u007f', resourceId: '' },
  { outcome: 'error', reason: 'line\u2028separator\u2029paragraph <script>&amp;</script> \ufeff \uffff', coalescedCount: 9007199254740991 },
][seq - 1]);

const hashOf = (seq, records = main) => records[seq - 1].entryHash;

function anchor(seqFrom, seqTo, over = {}, signer = A, records = main) {
  const payload = {
    schema: 'classrup.security.audit_anchor/v1',
    id: `anc_vector_${seqFrom}_${seqTo}`,
    seqFrom,
    seqTo,
    rootHash: hashOf(seqTo, records),
    ...(seqFrom > 1 ? { prevAnchorHash: hashOf(seqFrom - 1, records) } : {}),
    publishedAt: `2026-03-01T0${seqTo}:00:00.000Z`,
    signerDid: signer.did,
    ...over,
  };
  return sign(Object.fromEntries(Object.entries(payload).filter(([, value]) => value !== undefined)), signer);
}

const c13 = anchor(1, 3);
const c46 = anchor(4, 6);
const c16 = anchor(1, 6);
const c78 = anchor(7, 8);
const purged = { seq: 3, entryHash: hashOf(3) };
const storedRecord = (statement, n) => ({ ...without(statement, 'schema'), id: `storage-key-${n}`, statementId: statement.id });
const range = (from, to, records = main) => records.slice(from - 1, to);

// --- Containers ---

const line = (value) => jcs(value);
const redactedLine = ({ seq, prevHash, entryHash }) => line({ kind: 'redacted', entry: { seq, prevHash, entryHash } });

/**
 * Assembles a container. `editLines` changes the body before the manifest is computed and signed, `manifest` overrides
 * manifest members before signing, `editText` changes the finished text.
 */
function container({ records = range(1, 6), checkpoints = [c13, c46], redact = [], exporter = X, chainHeadSeq, manifest = {}, editLines, editText }) {
  const body = [
    ...checkpoints.map((statement) => line({ kind: 'checkpoint', statement })),
    ...records.map((entry) => (redact.includes(entry.seq) ? redactedLine(entry) : line({ kind: 'entry', entry }))),
  ];
  const bodyText = (editLines ? editLines(body) : body).map((l) => `${l}\n`).join('');
  const redactedCount = records.filter((r) => redact.includes(r.seq)).length;
  const last = records.at(-1);
  const payload = {
    kind: 'manifest',
    schema: 'classrup.security.audit_evidence/v1',
    evidenceId: 'evd_vector_0001',
    createdAt: '2026-03-02T00:00:00.000Z',
    source: 'relay',
    authorizationRef: 'authz-decision-0001',
    seqFrom: records[0]?.seq ?? 1,
    seqTo: last?.seq ?? 1,
    chainHeadSeq: chainHeadSeq ?? last?.seq ?? 1,
    headHash: last?.entryHash ?? ZERO,
    entryCount: records.length - redactedCount,
    redactedCount,
    checkpointCount: checkpoints.length,
    bodyDigest: `sha256-${sha256(bodyText, 'base64url')}`,
    ...(exporter ? { exporterDid: exporter.did } : {}),
    ...manifest,
  };
  const text = `${line(exporter ? sign(payload, exporter) : payload)}\n${bodyText}`;
  return editText ? editText(text) : text;
}

/** Replaces text that must occur, so that a vector cannot silently lose its defect. */
function swap(from, to) {
  return (text) => {
    if (!text.includes(from)) throw new Error(`vector edit does not apply: ${from}`);
    return text.replace(from, () => to);
  };
}
const editLine = (index, edit) => (lines) => lines.map((l, i) => (i === index ? edit(l) : l));

// --- Policies ---

function policy({ signers = [{ did: A.did }], exporters = [X.did], held = [] } = {}) {
  return { schema: 'classrup.security.audit_trust/v1', checkpointSigners: signers, exporters, heldCheckpoints: held };
}
const ROTATED_AT = '2026-03-10T00:00:00.000Z';
const rotation = [{ did: A.did, retiredAt: '2026-03-10T00:00:00Z' }, { did: B.did, activeFrom: ROTATED_AT }];
const revokedThenB = [{ did: A.did, revoked: true }, { did: B.did }];

const c13Malleable = { ...c13, signature: malleableSignature(c13.signature) };
const c13SmallOrder = { ...without(c13, 'signature'), signerDid: SMALL_ORDER.did, signature: SMALL_ORDER_SIG };
const c13Torsion = signTorsion({ ...without(c13, 'signature'), signerDid: TORSION_A.did }, TORSION_A);

const policies = {
  pinned: policy(),
  open: policy({ signers: [], exporters: [] }),
  'signer-only': policy({ exporters: [] }),
  'exporter-only': policy({ signers: [] }),
  'other-exporter': policy({ exporters: [Y.did] }),
  'other-signer': policy({ signers: [{ did: B.did }] }),
  rotation: policy({ signers: rotation }),
  'rotation-without-times': policy({ signers: [{ did: A.did }, { did: B.did }] }),
  revoked: policy({ signers: revokedThenB }),
  'revoked-held-copy': policy({ signers: revokedThenB, held: [c13] }),
  'revoked-held-other-copy': policy({ signers: revokedThenB, held: [anchor(1, 3, { publishedAt: '2026-03-01T03:30:00.000Z' })] }),
  'held-3': policy({ held: [c13] }),
  'held-6': policy({ held: [c46] }),
  'held-3-and-6': policy({ held: [c46, c13] }),
  'held-8': policy({ held: [c78] }),
  'held-3-then-6': policy({ held: [c13, c46] }),
  'held-8-then-other-3': policy({ held: [c78, anchor(1, 3, { rootHash: hashOf(2) })] }),
  'active-from': policy({ signers: [{ did: A.did, activeFrom: '2026-03-01T00:00:00Z' }] }),
  'other-exporter-and-signer': policy({ signers: [{ did: B.did }], exporters: [Y.did] }),
  'held-6-exporter-unpinned': policy({ exporters: [], held: [c46] }),
  'held-3-unpinned': policy({ signers: [], exporters: [], held: [c13] }),
  'held-tampered': policy({ held: [{ ...c13, id: 'anc_vector_changed' }] }),
  'held-stranger': policy({ held: [anchor(1, 3, {}, STRANGER)] }),
  'held-stranger-above-head': policy({ held: [anchor(7, 8, {}, STRANGER)] }),
  'held-malleable': policy({ held: [c13Malleable] }),
  'small-order-exporter': policy({ exporters: [SMALL_ORDER.did] }),
  'small-order-signer': policy({ signers: [{ did: SMALL_ORDER.did }] }),
  'held-small-order': policy({ signers: [{ did: A.did }, { did: SMALL_ORDER.did }], held: [c13SmallOrder] }),
  'torsion-exporter': policy({ exporters: [TORSION_X.did] }),
  'torsion-signer': policy({ signers: [{ did: TORSION_A.did }] }),
  'held-torsion': policy({ signers: [{ did: A.did }, { did: TORSION_A.did }], held: [c13Torsion] }),
};

// --- Expected reports ---

const COUNT_NAMES = ['disclosed', 'redacted', 'checkpoints', 'boundByCheckpoint', 'boundByExporterOnly', 'unbound', 'residual'];

/** counts = [disclosed, redacted, checkpoints, boundByCheckpoint, boundByExporterOnly, unbound, residual] */
function passes(assurance, seqFrom, seqTo, counts, limitations, { head = hashOf(seqTo), through = null, signers = [A.did] } = {}) {
  return {
    schema: 'classrup.security.audit_report/v1',
    evidenceFormat: 'audit_evidence/v1',
    verdict: assurance === 'self_consistent' ? 'consistent_only' : 'verified',
    assurance,
    failure: null,
    range: { seqFrom, seqTo },
    headHash: head,
    counts: Object.fromEntries(COUNT_NAMES.map((name, i) => [name, counts[i]])),
    externallyAnchoredThrough: through,
    checkpointSigners: counts[2] === 0 ? [] : signers,
    limitations,
  };
}

function fails(code, line_, seq) {
  return {
    schema: 'classrup.security.audit_report/v1',
    evidenceFormat: 'audit_evidence/v1',
    verdict: 'failed',
    assurance: 'none',
    failure: { code, line: line_, seq },
    range: null,
    headHash: null,
    counts: null,
    externallyAnchoredThrough: null,
    checkpointSigners: [],
    limitations: [],
  };
}
const atLine = (code, n) => fails(code, n, null);
const atSeq = (code, seq) => fails(code, null, seq);

const REWRITE = 'history_rewrite_undetectable';
const HIDDEN = 'redacted_content_unverified';
const BREAKS = 'redaction_breaks_checkpoint_binding';
const RESIDUAL = 'residual_window';
const LATE = 'starts_after_genesis';
const HELD_OUT = 'held_checkpoint_out_of_range';
const BOTH_SIGNERS = [A.did, B.did].sort();

const cases = [];
const add = (name, policyName, spec, expect) => cases.push({ name, kind: 'container', evidence: container(spec), policy: policyName, expect, spec });
const addText = (name, evidence, expect) => cases.push({ name, kind: 'container', evidence, policy: 'pinned', expect });
const addLegacy = (name, policyName, entries, checkpoints, expect) =>
  cases.push({ name, kind: 'legacy', entries, checkpoints, policy: policyName, expect: { ...expect, evidenceFormat: 'legacy_entries' } });

// Clean exports and trust in the exporter.
add('clean-full-export', 'pinned', {}, passes('signed_checkpoints', 1, 6, [6, 0, 2, 6, 0, 0, 0], [REWRITE]));
add('clean-one-record', 'pinned', { records: range(1, 1), checkpoints: [anchor(1, 1)] }, passes('signed_checkpoints', 1, 1, [1, 0, 1, 1, 0, 0, 0], [REWRITE]));
add('source-vault', 'pinned', { manifest: { source: 'vault' } }, passes('signed_checkpoints', 1, 6, [6, 0, 2, 6, 0, 0, 0], [REWRITE]));
add('exporter-unpinned', 'signer-only', {}, passes('signed_checkpoints', 1, 6, [6, 0, 2, 6, 0, 0, 0], ['exporter_unpinned', REWRITE]));
add('exporter-unsigned', 'pinned', { exporter: null }, atLine('exporter_signature_missing', 1));
add('exporter-unsigned-none-pinned', 'signer-only', { exporter: null }, passes('signed_checkpoints', 1, 6, [6, 0, 2, 6, 0, 0, 0], [REWRITE, 'manifest_unsigned']));
add('exporter-untrusted', 'other-exporter', {}, atLine('exporter_untrusted', 1));
add('exporter-signature-of-another-key', 'pinned', { exporter: Y, manifest: { exporterDid: X.did } }, atLine('manifest_signature_invalid', 1));
add('manifest-changed-after-signing', 'signer-only', { editText: swap('authz-decision-0001', 'authz-decision-0002') }, atLine('manifest_signature_invalid', 1));
add('checkpoint-signer-unpinned', 'exporter-only', {}, passes('self_consistent', 1, 6, [6, 0, 2, 6, 0, 0, 0], ['checkpoint_signer_unpinned', REWRITE]));
add('nothing-pinned', 'open', {}, passes('self_consistent', 1, 6, [6, 0, 2, 6, 0, 0, 0], ['checkpoint_signer_unpinned', 'exporter_unpinned', REWRITE]));
add('no-checkpoints', 'pinned', { checkpoints: [] }, passes('self_consistent', 1, 6, [6, 0, 0, 0, 0, 0, 6], [REWRITE, 'no_checkpoints', RESIDUAL]));
add('no-checkpoints-unsigned-open', 'open', { checkpoints: [], exporter: null }, passes('self_consistent', 1, 6, [6, 0, 0, 0, 0, 0, 6], [REWRITE, 'manifest_unsigned', 'no_checkpoints', RESIDUAL]));
add('residual-window', 'pinned', { records: range(1, 8) }, passes('signed_checkpoints', 1, 8, [8, 0, 2, 6, 0, 0, 2], [REWRITE, RESIDUAL]));
add('optional-fields-and-escapes', 'pinned', { records: rich, checkpoints: [anchor(1, 3, {}, A, rich)] }, passes('signed_checkpoints', 1, 3, [3, 0, 1, 3, 0, 0, 0], [REWRITE], { head: hashOf(3, rich) }));
add('json-need-not-be-canonical', 'pinned', { editLines: editLine(2, (l) => ` ${l.replaceAll('":', '" : ').replace('security.audit', 'security\\u002eaudit')}\t`) }, passes('signed_checkpoints', 1, 6, [6, 0, 2, 6, 0, 0, 0], [REWRITE]));
add('integer-written-with-fraction', 'pinned', { editLines: editLine(2, swap('"seq":1}', '"seq":1.0}')) }, passes('signed_checkpoints', 1, 6, [6, 0, 2, 6, 0, 0, 0], [REWRITE]));

add('integer-written-with-exponent', 'pinned', { editLines: editLine(2, swap('"seq":1}', '"seq":10e-1}')) }, passes('signed_checkpoints', 1, 6, [6, 0, 2, 6, 0, 0, 0], [REWRITE]));
add('integer-written-as-negative-zero', 'pinned', { editText: swap('"redactedCount":0', '"redactedCount":-0') }, passes('signed_checkpoints', 1, 6, [6, 0, 2, 6, 0, 0, 0], [REWRITE]));
// Eight UTF-16 units in four characters, 128 units in 64.
add('text-bounds-count-utf16-units', 'pinned', { manifest: { evidenceId: '🔍'.repeat(4), authorizationRef: '🔍'.repeat(64) } }, passes('signed_checkpoints', 1, 6, [6, 0, 2, 6, 0, 0, 0], [REWRITE]));

// Partial ranges and purged prefixes.
add('partial-range', 'pinned', { chainHeadSeq: 8 }, passes('signed_checkpoints', 1, 6, [6, 0, 2, 6, 0, 0, 0], [REWRITE, 'partial_range']));
add('starts-after-genesis-with-purge-boundary', 'pinned', { records: range(4, 6), checkpoints: [anchor(4, 6, { purgeBoundary: purged })] }, passes('signed_checkpoints', 4, 6, [3, 0, 1, 3, 0, 0, 0], [REWRITE, LATE]));
add('purge-boundary-inside-the-records', 'pinned', { checkpoints: [c13, anchor(4, 6, { purgeBoundary: { seq: 5, entryHash: hashOf(5) } })] }, passes('signed_checkpoints', 1, 6, [6, 0, 2, 6, 0, 0, 0], [REWRITE]));
add('purge-boundary-below-the-records', 'pinned', { records: range(5, 6), checkpoints: [anchor(4, 6, { purgeBoundary: { seq: 2, entryHash: hashOf(1) } })] }, passes('signed_checkpoints', 5, 6, [2, 0, 1, 2, 0, 0, 0], [REWRITE, LATE]));
add('starts-inside-a-checkpoint', 'pinned', { records: range(5, 6) }, passes('signed_checkpoints', 5, 6, [2, 0, 2, 2, 0, 0, 0], [REWRITE, LATE]));
add('checkpoint-one-below-the-records', 'pinned', { records: range(4, 6) }, passes('signed_checkpoints', 4, 6, [3, 0, 2, 3, 0, 0, 0], [REWRITE, LATE]));
add('only-checkpoint-is-one-below-the-records', 'pinned', { records: range(4, 6), checkpoints: [c13] }, passes('self_consistent', 4, 6, [3, 0, 1, 0, 0, 0, 3], [REWRITE, RESIDUAL, LATE]));
add('checkpoint-one-below-with-other-root', 'pinned', { records: range(4, 6), checkpoints: [anchor(1, 3, { rootHash: hashOf(2) })] }, atSeq('anchor_root_mismatch', 3));

// Redaction. Binding is followed from the last record down.
add('redacted-middle-checkpoint-below-and-above', 'pinned', { redact: [4] }, passes('signed_checkpoints', 1, 6, [5, 1, 2, 6, 0, 0, 0], [REWRITE, HIDDEN]));
add('redacted-middle-gap-above-lower-checkpoint', 'pinned', { redact: [5] }, passes('signed_checkpoints', 1, 6, [5, 1, 2, 5, 1, 0, 0], [REWRITE, HIDDEN, BREAKS]));
add('redacted-middle-gap-unsigned', 'signer-only', { redact: [5], exporter: null }, passes('self_consistent', 1, 6, [5, 1, 2, 5, 0, 1, 0], [REWRITE, 'manifest_unsigned', HIDDEN, BREAKS]));
add('redacted-middle-gap-exporter-unpinned', 'signer-only', { redact: [5] }, passes('self_consistent', 1, 6, [5, 1, 2, 5, 0, 1, 0], ['exporter_unpinned', REWRITE, HIDDEN, BREAKS]));
add('redacted-middle-no-checkpoint-below', 'pinned', { checkpoints: [c16], redact: [3] }, passes('signed_checkpoints', 1, 6, [5, 1, 1, 4, 2, 0, 0], [REWRITE, HIDDEN, BREAKS]));
add('redacted-middle-no-checkpoint-below-unsigned', 'signer-only', { checkpoints: [c16], redact: [3], exporter: null }, passes('self_consistent', 1, 6, [5, 1, 1, 4, 0, 2, 0], [REWRITE, 'manifest_unsigned', HIDDEN, BREAKS]));
add('redacted-middle-no-checkpoint-above', 'pinned', { checkpoints: [c13], redact: [5] }, passes('signed_checkpoints', 1, 6, [5, 1, 1, 3, 0, 0, 3], [REWRITE, HIDDEN, RESIDUAL]));
add('redacted-middle-no-checkpoints', 'pinned', { checkpoints: [], redact: [3] }, passes('self_consistent', 1, 6, [5, 1, 0, 0, 0, 0, 6], [REWRITE, 'no_checkpoints', HIDDEN, RESIDUAL]));
add('redacted-last', 'pinned', { redact: [6] }, passes('signed_checkpoints', 1, 6, [5, 1, 2, 4, 2, 0, 0], [REWRITE, HIDDEN, BREAKS]));
add('redacted-first', 'pinned', { redact: [1] }, passes('signed_checkpoints', 1, 6, [5, 1, 2, 6, 0, 0, 0], [REWRITE, HIDDEN]));
add('redacted-all', 'pinned', { redact: [1, 2, 3, 4, 5, 6] }, passes('signed_checkpoints', 1, 6, [0, 6, 2, 2, 4, 0, 0], [REWRITE, HIDDEN, BREAKS]));
const forgedPrefix = [...forged, { ...main[2], prevHash: hashOf(2, forged) }, ...range(4, 6)];
add('forged-history-before-redaction-unsigned', 'signer-only', { records: forgedPrefix, checkpoints: [c16], redact: [3], exporter: null }, passes('self_consistent', 1, 6, [5, 1, 1, 4, 0, 2, 0], [REWRITE, 'manifest_unsigned', HIDDEN, BREAKS]));
add('forged-history-before-redaction-exporter-signed', 'pinned', { records: forgedPrefix, checkpoints: [c16], redact: [3] }, passes('signed_checkpoints', 1, 6, [5, 1, 1, 4, 2, 0, 0], [REWRITE, HIDDEN, BREAKS]));
add('forged-history-before-redaction-lower-checkpoint', 'pinned', { records: [...forged, { ...main[2], prevHash: hashOf(2, forged) }, ...range(4, 6)], checkpoints: [anchor(1, 2), anchor(3, 6)], redact: [3] }, atSeq('anchor_root_mismatch', 2));

// Key history (section 5).
const byA = (publishedAt) => [anchor(1, 3, { publishedAt: '2026-03-09T00:00:00.000Z' }), anchor(4, 6, { publishedAt })];
const twoKeys = (first, second) => [anchor(1, 3, { publishedAt: first }, B), anchor(4, 6, { publishedAt: second })];
add('signer-untrusted', 'other-signer', {}, atSeq('anchor_signer_untrusted', 3));
add('rotation-to-new-key', 'rotation', { checkpoints: [anchor(1, 3), anchor(4, 6, { publishedAt: ROTATED_AT }, B)] }, passes('signed_checkpoints', 1, 6, [6, 0, 2, 6, 0, 0, 0], [REWRITE], { signers: BOTH_SIGNERS }));
add('rotation-old-key-at-end-of-overlap', 'rotation', { checkpoints: byA('2026-03-17T00:00:00.000Z') }, passes('signed_checkpoints', 1, 6, [6, 0, 2, 6, 0, 0, 0], [REWRITE]));
add('rotation-old-key-after-overlap', 'rotation', { checkpoints: byA('2026-03-17T00:00:00.001Z') }, atSeq('anchor_signer_retired', 6));
add('rotation-new-key-too-early', 'rotation', { checkpoints: [anchor(1, 3), anchor(4, 6, { publishedAt: '2026-03-09T23:59:59.999Z' }, B)] }, atSeq('anchor_signer_not_active', 6));
add('rotation-signer-regressed', 'rotation', { checkpoints: twoKeys('2026-03-12T00:00:00.000Z', '2026-03-11T00:00:00.000Z') }, atSeq('anchor_signer_regressed', 6));
add('rotation-old-key-later-inside-overlap', 'rotation', { checkpoints: twoKeys('2026-03-12T00:00:00.000Z', '2026-03-13T00:00:00.000Z') }, passes('signed_checkpoints', 1, 6, [6, 0, 2, 6, 0, 0, 0], [REWRITE], { signers: BOTH_SIGNERS }));
add('rotation-time-with-offset', 'rotation', { checkpoints: [anchor(1, 3), anchor(4, 6, { publishedAt: '2026-03-11T00:00:00+00:00' }, B)] }, atSeq('anchor_time_invalid', 6));
add('rotation-time-impossible-date', 'rotation-without-times', { checkpoints: [anchor(1, 3), anchor(4, 6, { publishedAt: '2026-02-30T00:00:00.000Z' }, B)] }, atSeq('anchor_time_invalid', 6));
add('rotation-previous-time-unreadable', 'rotation-without-times', { checkpoints: twoKeys('some time in the spring', '2026-03-11T00:00:00.000Z') }, atSeq('anchor_time_invalid', 6));
add('time-not-needed-for-one-key', 'pinned', { checkpoints: [c13, anchor(4, 6, { publishedAt: 'some time in the spring' })] }, passes('signed_checkpoints', 1, 6, [6, 0, 2, 6, 0, 0, 0], [REWRITE]));
add('rotation-old-key-at-same-time', 'rotation', { checkpoints: twoKeys('2026-03-12T00:00:00.000Z', '2026-03-12T00:00:00Z') }, passes('signed_checkpoints', 1, 6, [6, 0, 2, 6, 0, 0, 0], [REWRITE], { signers: BOTH_SIGNERS }));
add('rotation-new-key-dated-before-old-key', 'rotation', { checkpoints: [anchor(1, 3, { publishedAt: '2026-03-12T00:00:00.000Z' }), anchor(4, 6, { publishedAt: '2026-03-11T00:00:00.000Z' }, B)] }, passes('signed_checkpoints', 1, 6, [6, 0, 2, 6, 0, 0, 0], [REWRITE], { signers: BOTH_SIGNERS }));
add('rotation-new-key-after-unreadable-time', 'rotation-without-times', { checkpoints: [anchor(1, 3, { publishedAt: 'some time in the spring' }), anchor(4, 6, {}, B)] }, passes('signed_checkpoints', 1, 6, [6, 0, 2, 6, 0, 0, 0], [REWRITE], { signers: BOTH_SIGNERS }));
add('time-needed-for-active-from', 'active-from', { checkpoints: [anchor(1, 3, { publishedAt: 'some time in the spring' })] }, atSeq('anchor_time_invalid', 3));
const revokedThenActive = { checkpoints: [c13, anchor(4, 6, {}, B)] };
add('revoked-signer', 'revoked', revokedThenActive, atSeq('anchor_signer_revoked', 3));
add('revoked-signer-with-held-copy', 'revoked-held-copy', revokedThenActive, passes('externally_anchored', 1, 6, [6, 0, 2, 6, 0, 0, 0], [], { through: 3, signers: BOTH_SIGNERS }));
add('revoked-signer-with-other-held-copy', 'revoked-held-other-copy', revokedThenActive, atSeq('anchor_signer_revoked', 3));

// Held checkpoints.
add('held-match-at-head', 'held-6', {}, passes('externally_anchored', 1, 6, [6, 0, 2, 6, 0, 0, 0], [], { through: 6 }));
add('held-match-below-head', 'held-3', {}, passes('externally_anchored', 1, 6, [6, 0, 2, 6, 0, 0, 0], [], { through: 3 }));
add('held-highest-match-wins', 'held-3-and-6', {}, passes('externally_anchored', 1, 6, [6, 0, 2, 6, 0, 0, 0], [], { through: 6 }));
add('held-highest-match-wins-in-any-order', 'held-3-then-6', {}, passes('externally_anchored', 1, 6, [6, 0, 2, 6, 0, 0, 0], [], { through: 6 }));
add('held-match-in-records-then-one-below', 'held-3-and-6', { records: range(4, 6) }, passes('externally_anchored', 4, 6, [3, 0, 2, 3, 0, 0, 0], [LATE], { through: 6 }));
add('held-out-of-range-does-not-end-the-checks', 'held-8-then-other-3', { chainHeadSeq: 8 }, atSeq('history_rewritten', 3));
add('held-match-without-pinned-signer', 'held-3-unpinned', {}, passes('self_consistent', 1, 6, [6, 0, 2, 6, 0, 0, 0], ['checkpoint_signer_unpinned', 'exporter_unpinned', REWRITE], { through: 3 }));
add('held-match-one-below-the-records', 'held-3', { records: range(4, 6) }, passes('signed_checkpoints', 4, 6, [3, 0, 2, 3, 0, 0, 0], [REWRITE, LATE]));
// Nothing authenticates the prevHash of a redacted first record, so agreement with it proves nothing.
add('held-one-below-a-redacted-first-record', 'held-3', { records: range(4, 6), redact: [4] }, passes('signed_checkpoints', 4, 6, [2, 1, 2, 3, 0, 0, 0], [HELD_OUT, REWRITE, HIDDEN, LATE]));
add('held-one-below-a-redacted-first-record-differs', 'held-3', { records: [{ ...main[3], prevHash: hashOf(1) }, ...range(5, 6)], checkpoints: [c46], redact: [4] }, atSeq('history_rewritten', 3));
add('held-out-of-range-above', 'held-8', { chainHeadSeq: 8 }, passes('signed_checkpoints', 1, 6, [6, 0, 2, 6, 0, 0, 0], [HELD_OUT, REWRITE, 'partial_range']));
add('held-out-of-range-below', 'held-3', { records: range(5, 8) }, passes('signed_checkpoints', 5, 8, [4, 0, 2, 2, 0, 0, 2], [HELD_OUT, REWRITE, RESIDUAL, LATE]));
add('held-rollback', 'held-6', { records: range(1, 3), checkpoints: [c13] }, atSeq('rollback_detected', 6));
// Whoever edits the file can cut the tail and overstate chainHeadSeq, unless a pinned exporter signed the number.
const hiddenRollback = { records: range(1, 3), checkpoints: [c13], chainHeadSeq: 8 };
add('held-rollback-hidden-exporter-pinned-unsigned', 'held-6', { ...hiddenRollback, exporter: null }, atLine('exporter_signature_missing', 1));
add('held-rollback-hidden-exporter-unpinned', 'held-6-exporter-unpinned', hiddenRollback, passes('self_consistent', 1, 3, [3, 0, 1, 3, 0, 0, 0], ['exporter_unpinned', HELD_OUT, REWRITE, 'partial_range', 'rollback_unresolved']));
add('held-rollback-hidden-unsigned', 'held-6-exporter-unpinned', { ...hiddenRollback, exporter: null }, passes('self_consistent', 1, 3, [3, 0, 1, 3, 0, 0, 0], [HELD_OUT, REWRITE, 'manifest_unsigned', 'partial_range', 'rollback_unresolved']));
add('held-above-pinned-exporter', 'held-6', hiddenRollback, passes('signed_checkpoints', 1, 3, [3, 0, 1, 3, 0, 0, 0], [HELD_OUT, REWRITE, 'partial_range']));
// A held checkpoint reaches down only to the nearest redaction.
add('held-match-cut-off-by-redaction', 'held-3', { redact: [2] }, passes('signed_checkpoints', 1, 6, [5, 1, 2, 5, 1, 0, 0], [REWRITE, HIDDEN, BREAKS]));
add('forged-history-behind-redaction-held-match', 'held-6', { records: forgedPrefix, checkpoints: [c16], redact: [3] }, passes('signed_checkpoints', 1, 6, [5, 1, 1, 4, 2, 0, 0], [REWRITE, HIDDEN, BREAKS]));
add('held-matches-on-both-sides-of-redaction', 'held-3-and-6', { redact: [5] }, passes('externally_anchored', 1, 6, [5, 1, 2, 5, 1, 0, 0], [HIDDEN, BREAKS], { through: 3 }));
add('held-match-with-first-record-redacted', 'held-6', { redact: [1] }, passes('externally_anchored', 1, 6, [5, 1, 2, 6, 0, 0, 0], [HIDDEN], { through: 6 }));
add('held-match-at-each-side-of-adjacent-redaction', 'held-3-and-6', { redact: [4] }, passes('externally_anchored', 1, 6, [5, 1, 2, 6, 0, 0, 0], [HIDDEN], { through: 6 }));
add('held-history-rewritten', 'held-3', { records: rewritten, checkpoints: [anchor(1, 3, {}, A, rewritten)] }, atSeq('history_rewritten', 3));
add('history-rewritten-without-held-copy', 'pinned', { records: rewritten, checkpoints: [anchor(1, 3, {}, A, rewritten)] }, passes('signed_checkpoints', 1, 3, [3, 0, 1, 3, 0, 0, 0], [REWRITE], { head: hashOf(3, rewritten) }));
add('held-signature-invalid', 'held-tampered', {}, atSeq('held_checkpoint_invalid', 3));
add('held-signer-not-listed', 'held-stranger', {}, atSeq('held_checkpoint_invalid', 3));
add('held-signer-checked-before-rollback', 'held-stranger-above-head', {}, atSeq('held_checkpoint_invalid', 8));

// Checkpoint list rules (section 3).
add('anchor-range-reversed', 'pinned', { checkpoints: [anchor(4, 3)] }, atSeq('invalid_anchor_range', 3));
add('anchor-first-with-previous-hash', 'pinned', { checkpoints: [anchor(1, 3, { prevAnchorHash: ZERO })] }, atSeq('anchor_chain_mismatch', 3));
add('anchor-first-without-previous-hash', 'pinned', { records: range(4, 6), checkpoints: [anchor(4, 6, { prevAnchorHash: undefined })] }, atSeq('anchor_chain_mismatch', 6));
add('anchor-later-other-previous-hash', 'pinned', { checkpoints: [c13, anchor(4, 6, { prevAnchorHash: hashOf(2) })] }, atSeq('anchor_chain_mismatch', 6));
add('anchor-prefix-missing', 'pinned', { checkpoints: [c46] }, atSeq('anchor_prefix_missing', 6));
add('anchor-prefix-missing-by-one', 'pinned', { checkpoints: [anchor(2, 6)] }, atSeq('anchor_prefix_missing', 6));
add('anchor-duplicate', 'pinned', { checkpoints: [c13, c13, c46] }, atSeq('anchor_duplicate', 3));
add('anchor-gap', 'pinned', { checkpoints: [anchor(1, 2), c46] }, atSeq('anchor_sequence_gap', 6));
add('anchor-overlap', 'pinned', { checkpoints: [c13, anchor(3, 6)] }, atSeq('anchor_sequence_gap', 6));
add('anchor-order-reversed', 'pinned', { records: range(4, 6), checkpoints: [c46, c13] }, atSeq('anchor_sequence_gap', 3));
add('anchor-changed-after-signing', 'pinned', { checkpoints: [{ ...c13, publishedAt: '2026-03-01T03:00:00.001Z' }] }, atSeq('anchor_signature_invalid', 3));
add('anchor-signed-by-another-key', 'pinned', { checkpoints: [anchor(1, 3, { signerDid: A.did }, STRANGER)] }, atSeq('anchor_signature_invalid', 3));
add('anchor-unsigned-placeholder', 'pinned', { checkpoints: [{ ...c13, signature: 'unsigned-local-anchor-placeholder' }] }, atSeq('anchor_signature_invalid', 3));
add('anchor-signature-checked-without-pin', 'open', { checkpoints: [{ ...c13, id: 'anc_vector_changed' }] }, atSeq('anchor_signature_invalid', 3));
add('anchor-purge-boundary-removed-after-signing', 'pinned', { records: range(4, 6), checkpoints: [without(anchor(4, 6, { purgeBoundary: purged }), 'purgeBoundary')] }, atSeq('anchor_signature_invalid', 6));
add('tail-truncated', 'pinned', { records: range(1, 5) }, atSeq('tail_truncated_before_anchor', 6));
add('anchor-root-mismatch', 'pinned', { checkpoints: [anchor(1, 3, { rootHash: hashOf(2) })] }, atSeq('anchor_root_mismatch', 3));
add('purge-boundary-at-own-end', 'pinned', { records: range(4, 6), checkpoints: [anchor(4, 6, { purgeBoundary: { seq: 6, entryHash: hashOf(6) } })] }, atSeq('purge_boundary_invalid', 6));
add('purge-boundary-other-hash-one-below', 'pinned', { records: range(4, 6), checkpoints: [anchor(4, 6, { purgeBoundary: { seq: 3, entryHash: hashOf(2) } })] }, atSeq('purge_boundary_invalid', 6));
const purge = (seq, hash = seq) => ({ purgeBoundary: { seq, entryHash: hashOf(hash) } });
add('purge-boundary-repeated', 'pinned', { records: range(4, 6), checkpoints: [anchor(1, 3, purge(2)), anchor(4, 6, purge(2))] }, passes('signed_checkpoints', 4, 6, [3, 0, 2, 3, 0, 0, 0], [REWRITE, LATE]));
add('purge-boundary-moves-back', 'pinned', { records: range(5, 6), checkpoints: [anchor(1, 3, purge(2)), anchor(4, 6, purge(1))] }, atSeq('purge_boundary_invalid', 6));
add('purge-boundary-changes-hash', 'pinned', { records: range(5, 6), checkpoints: [anchor(1, 3, purge(2)), anchor(4, 6, purge(2, 1))] }, atSeq('purge_boundary_invalid', 6));
add('purge-boundary-other-hash-in-records', 'pinned', { checkpoints: [c13, anchor(4, 6, { purgeBoundary: { seq: 2, entryHash: hashOf(3) } })] }, atSeq('purge_boundary_invalid', 6));

// Evidence with two defects: the order of the checks decides which one is reported.
const badRoot = { rootHash: hashOf(2) };
const unsealed = (statement, over) => ({ ...statement, ...over });
add('two-defects-exporter-and-signature', 'other-exporter', { editText: swap('authz-decision-0001', 'authz-decision-0002') }, atLine('exporter_untrusted', 1));
add('two-defects-exporter-and-record', 'other-exporter-and-signer', { records: [{ ...main[0], outcome: 'deny' }], checkpoints: [] }, atLine('exporter_untrusted', 1));
add('two-defects-record-and-checkpoint', 'other-signer', { records: [{ ...main[0], outcome: 'deny' }, ...range(2, 6)] }, atSeq('entry_hash_mismatch', 1));
add('two-defects-range-and-duplicate', 'pinned', { checkpoints: [c13, anchor(4, 3)] }, atSeq('invalid_anchor_range', 3));
add('two-defects-link-and-signer', 'other-signer', { checkpoints: [c46] }, atSeq('anchor_prefix_missing', 6));
add('two-defects-signer-and-signature', 'other-signer', { checkpoints: [unsealed(c13, { id: 'anc_vector_changed' })] }, atSeq('anchor_signer_untrusted', 3));
add('two-defects-signature-and-root', 'pinned', { checkpoints: [unsealed(c13, badRoot)] }, atSeq('anchor_signature_invalid', 3));
add('two-defects-root-and-purge-boundary', 'pinned', { checkpoints: [anchor(1, 3, { ...badRoot, purgeBoundary: { seq: 3, entryHash: hashOf(3) } })] }, atSeq('anchor_root_mismatch', 3));
add('two-defects-first-and-second-checkpoint', 'pinned', { checkpoints: [anchor(1, 3, badRoot), c46, c46] }, atSeq('anchor_root_mismatch', 3));
add('two-defects-checkpoint-and-held', 'held-stranger', { checkpoints: [unsealed(c13, { id: 'anc_vector_changed' })] }, atSeq('anchor_signature_invalid', 3));

// Records (step 5). Each file has a manifest that agrees with its broken records.
const three = { checkpoints: [] };
add('record-missing', 'pinned', { ...three, records: [main[0], main[1], main[3]] }, atSeq('sequence_gap', 4));
add('record-repeated', 'pinned', { ...three, records: [main[0], main[1], main[1]] }, atSeq('duplicate_or_out_of_order_seq', 2));
add('records-out-of-order', 'pinned', { ...three, records: [main[1], main[0], main[2]] }, atSeq('duplicate_or_out_of_order_seq', 1));
add('record-other-previous-hash', 'pinned', { ...three, records: [main[0], rehash({ ...main[1], prevHash: ZERO }), main[2]] }, atSeq('prev_hash_mismatch', 2));
add('record-previous-hash-changed', 'pinned', { ...three, records: [main[0], { ...main[1], prevHash: ZERO }, main[2]] }, atSeq('prev_hash_mismatch', 2));
add('record-first-not-at-genesis', 'pinned', { ...three, records: [rehash({ ...main[0], prevHash: hashOf(1) })] }, atSeq('prev_hash_mismatch', 1));
add('record-content-changed', 'pinned', { ...three, records: [main[0], { ...main[1], outcome: 'deny' }, main[2]] }, atSeq('entry_hash_mismatch', 2));
add('record-optional-field-added', 'pinned', { ...three, records: [main[0], { ...main[1], reason: '' }, main[2]] }, atSeq('entry_hash_mismatch', 2));
add('redacted-other-previous-hash', 'pinned', { ...three, records: [main[0], { ...main[1], prevHash: ZERO }, main[2]], redact: [2] }, atSeq('prev_hash_mismatch', 2));
add('redacted-other-entry-hash', 'pinned', { ...three, records: [main[0], { ...main[1], entryHash: hashOf(4) }, main[2]], redact: [2] }, atSeq('prev_hash_mismatch', 3));

// Manifest (steps 3 and 4).
add('body-changed', 'pinned', { editText: swap('aud_vector_2', 'aud_vector_9') }, atLine('body_digest_mismatch', 1));
add('body-line-removed', 'pinned', { editText: (text) => `${text.split('\n').slice(0, -2).join('\n')}\n` }, atLine('body_digest_mismatch', 1));
add('manifest-other-entry-count', 'pinned', { manifest: { entryCount: 5 } }, atLine('manifest_count_mismatch', 1));
add('manifest-other-redacted-count', 'pinned', { redact: [5], manifest: { entryCount: 6, redactedCount: 0 } }, atLine('manifest_count_mismatch', 1));
add('manifest-only-redacted-count-differs', 'pinned', { redact: [5], manifest: { redactedCount: 2 } }, atLine('manifest_count_mismatch', 1));
add('manifest-other-checkpoint-count', 'pinned', { manifest: { checkpointCount: 0 } }, atLine('manifest_count_mismatch', 1));
add('manifest-other-first-seq', 'pinned', { manifest: { seqFrom: 2 } }, atLine('manifest_count_mismatch', 1));
add('manifest-other-last-seq', 'pinned', { manifest: { seqTo: 7, chainHeadSeq: 7 } }, atLine('manifest_count_mismatch', 1));
add('manifest-other-head-hash', 'pinned', { manifest: { headHash: hashOf(5) } }, atLine('manifest_count_mismatch', 1));
add('manifest-head-below-last-seq', 'pinned', { chainHeadSeq: 5 }, atLine('manifest_count_mismatch', 1));
add('manifest-without-records', 'pinned', { records: [], checkpoints: [] }, atLine('manifest_count_mismatch', 1));

// Lines (steps 1 and 2).
const small = { records: range(1, 1), checkpoints: [] };
addText('empty', '', fails('evidence_empty', null, null));
add('framing-no-final-lf', 'pinned', { ...small, editText: (text) => text.slice(0, -1) }, atLine('line_framing_invalid', 2));
add('framing-crlf', 'pinned', { ...small, editText: (text) => text.replaceAll('\n', '\r\n') }, atLine('line_framing_invalid', 1));
add('framing-blank-line', 'pinned', { ...small, editText: swap('\n', '\n\n') }, atLine('line_framing_invalid', 2));
add('framing-blank-line-at-end', 'pinned', { ...small, editText: (text) => `${text}\n` }, atLine('line_framing_invalid', 3));
add('framing-byte-order-mark', 'pinned', { ...small, editText: (text) => `\ufeff${text}` }, atLine('line_framing_invalid', 1));
add('framing-cr-inside-line', 'pinned', { ...small, editLines: editLine(0, swap(',', ',\r')) }, atLine('line_framing_invalid', 2));
add('json-byte-order-mark-in-later-line', 'pinned', { ...small, editLines: editLine(0, (l) => `\ufeff${l}`) }, atLine('line_json_invalid', 2));
add('line-too-long', 'pinned', { ...small, editLines: () => ['x'.repeat(65_537)] }, atLine('line_too_long', 2));
add('json-duplicate-member', 'pinned', { ...small, editLines: editLine(0, swap('"seq":1}', '"seq":1,"seq":1}')) }, atLine('line_json_invalid', 2));
add('json-trailing-text', 'pinned', { ...small, editLines: editLine(0, (l) => `${l} {}`) }, atLine('line_json_invalid', 2));
add('json-lone-surrogate', 'pinned', { ...small, editLines: editLine(0, swap('aud_vector_1', '\\ud800')) }, atLine('line_json_invalid', 2));
add('version-unsupported', 'pinned', { ...small, manifest: { schema: 'classrup.security.audit_evidence/v2', extra: true } }, atLine('evidence_version_unsupported', 1));
add('version-only-for-a-manifest', 'pinned', { ...small, editText: (text) => `{"kind":"note","schema":"classrup.security.audit_evidence/v2"}\n${text}` }, atLine('line_shape_invalid', 1));
add('version-only-for-the-first-line', 'pinned', { ...small, editLines: () => ['{"kind":"manifest","schema":"classrup.security.audit_evidence/v2"}'] }, atLine('line_shape_invalid', 2));
add('shape-manifest-schema-not-text', 'pinned', { ...small, manifest: { schema: 1 } }, atLine('line_shape_invalid', 1));
add('shape-manifest-unknown-member', 'pinned', { ...small, manifest: { note: 'x' } }, atLine('line_shape_invalid', 1));
add('shape-manifest-authorization-missing', 'pinned', { ...small, manifest: { authorizationRef: '' } }, atLine('line_shape_invalid', 1));
for (const [name, over] of [
  ['authorization-too-long', { authorizationRef: 'x'.repeat(129) }],
  ['authorization-too-many-utf16-units', { authorizationRef: '🔍'.repeat(65) }],
  ['evidence-id-too-short', { evidenceId: 'evd_123' }],
  ['created-at-too-short', { createdAt: '2026-03-02T00:00:00' }],
  ['source-unknown', { source: 'other' }],
  ['count-negative', { redactedCount: -1 }],
  ['digest-malformed', { bodyDigest: `sha256-${'A'.repeat(42)}` }],
]) add(`shape-manifest-${name}`, 'pinned', { ...small, manifest: over }, atLine('line_shape_invalid', 1));
add('shape-manifest-signature-too-short', 'pinned', { ...small, editText: (text) => text.replace(/"signature":"[^"]*"/, () => `"signature":"${'A'.repeat(31)}"`) }, atLine('line_shape_invalid', 1));
add('shape-signature-without-exporter', 'pinned', { ...small, exporter: null, manifest: { signature: 'A'.repeat(86) } }, atLine('line_shape_invalid', 1));
add('shape-exporter-without-signature', 'pinned', { ...small, exporter: null, manifest: { exporterDid: X.did } }, atLine('line_shape_invalid', 1));
add('shape-line-is-array', 'pinned', { ...small, editLines: () => ['[]'] }, atLine('line_shape_invalid', 2));
add('shape-kind-unknown', 'pinned', { ...small, editLines: editLine(0, swap('"kind":"entry"', '"kind":"note"')) }, atLine('line_shape_invalid', 2));
add('shape-kind-missing', 'pinned', { ...small, editLines: editLine(0, swap(',"kind":"entry"', '')) }, atLine('line_shape_invalid', 2));
add('shape-line-unknown-member', 'pinned', { ...small, editLines: editLine(0, swap('"kind":"entry"', '"kind":"entry","note":1')) }, atLine('line_shape_invalid', 2));
add('shape-entry-unknown-member', 'pinned', { ...small, records: [{ ...main[0], note: 'x' }] }, atLine('line_shape_invalid', 2));
add('shape-entry-member-missing', 'pinned', { ...small, records: [without(main[0], 'coalescedCount')] }, atLine('line_shape_invalid', 2));
add('shape-entry-optional-null', 'pinned', { ...small, records: [{ ...main[0], reason: null }] }, atLine('line_shape_invalid', 2));
add('shape-entry-outcome-unknown', 'pinned', { ...small, records: [{ ...main[0], outcome: 'maybe' }] }, atLine('line_shape_invalid', 2));
add('shape-entry-hash-upper-case', 'pinned', { ...small, records: [{ ...main[0], actorKey: 'A1'.repeat(32) }] }, atLine('line_shape_invalid', 2));
add('shape-entry-id-empty', 'pinned', { ...small, records: [{ ...main[0], id: '' }] }, atLine('line_shape_invalid', 2));
add('shape-entry-count-zero', 'pinned', { ...small, records: [{ ...main[0], coalescedCount: 0 }] }, atLine('line_shape_invalid', 2));
add('shape-entry-seq-fraction', 'pinned', { ...small, editLines: editLine(0, swap('"seq":1}', '"seq":1.5}')) }, atLine('line_shape_invalid', 2));
add('shape-entry-seq-too-large', 'pinned', { ...small, editLines: editLine(0, swap('"seq":1}', '"seq":9007199254740992}')) }, atLine('line_shape_invalid', 2));
add('shape-redacted-with-content', 'pinned', { ...small, editLines: () => [line({ kind: 'redacted', entry: main[0] })] }, atLine('line_shape_invalid', 2));
add('shape-redacted-hash-malformed', 'pinned', { ...small, records: [{ ...main[0], prevHash: '0' }], redact: [1] }, atLine('line_shape_invalid', 2));
add('shape-checkpoint-other-schema', 'pinned', { ...small, checkpoints: [anchor(1, 1, { schema: 'classrup.security.audit_anchor/v2' })] }, atLine('line_shape_invalid', 2));
add('shape-checkpoint-signer-not-did-key', 'pinned', { ...small, checkpoints: [anchor(1, 1, { signerDid: 'did:web:relay.example' })] }, atLine('line_shape_invalid', 2));
add('shape-checkpoint-stored-record', 'pinned', { ...small, checkpoints: [storedRecord(anchor(1, 1), 1)] }, atLine('line_shape_invalid', 2));
add('order-no-manifest', 'pinned', { ...small, editText: (text) => text.slice(text.indexOf('\n') + 1) }, atLine('line_order_invalid', 1));
add('order-second-manifest', 'pinned', { ...small, editText: (text) => text.slice(0, text.indexOf('\n') + 1) + text }, atLine('line_order_invalid', 2));
add('order-checkpoint-after-record', 'pinned', { ...small, checkpoints: [anchor(1, 1)], editLines: (lines) => [...lines].reverse() }, atLine('line_order_invalid', 3));
add('order-first-bad-line-wins', 'pinned', { ...small, editText: (text) => `${text.slice(0, -1)}x\n\n` }, atLine('line_json_invalid', 2));

// Bare logs.
const array = (values) => JSON.stringify(values);
const jsonLines = (values) => values.map((value) => `${JSON.stringify(value)}\n`).join('');
const stored = array([storedRecord(c13, 1), storedRecord(c46, 2)]);
addLegacy('legacy-array-stored-checkpoints', 'pinned', array(range(1, 6)), stored, passes('signed_checkpoints', 1, 6, [6, 0, 2, 6, 0, 0, 0], [REWRITE, 'manifest_absent']));
addLegacy('legacy-json-lines-statements', 'pinned', jsonLines(range(1, 6)), array([c13, c46]), passes('signed_checkpoints', 1, 6, [6, 0, 2, 6, 0, 0, 0], [REWRITE, 'manifest_absent']));
addLegacy('legacy-json-lines-without-final-lf', 'pinned', jsonLines(range(1, 3)).slice(0, -1), array([c13]), passes('signed_checkpoints', 1, 3, [3, 0, 1, 3, 0, 0, 0], [REWRITE, 'manifest_absent']));
addLegacy('legacy-optional-fields-and-escapes', 'pinned', jsonLines(rich), array([storedRecord(anchor(1, 3, {}, A, rich), 1)]), passes('signed_checkpoints', 1, 3, [3, 0, 1, 3, 0, 0, 0], [REWRITE, 'manifest_absent'], { head: hashOf(3, rich) }));
addLegacy('legacy-no-checkpoints', 'pinned', array(range(1, 3)), null, passes('self_consistent', 1, 3, [3, 0, 0, 0, 0, 0, 3], [REWRITE, 'manifest_absent', 'no_checkpoints', RESIDUAL]));
addLegacy('legacy-empty-checkpoint-list', 'pinned', array(range(1, 3)), '[]', passes('self_consistent', 1, 3, [3, 0, 0, 0, 0, 0, 3], [REWRITE, 'manifest_absent', 'no_checkpoints', RESIDUAL]));
addLegacy('legacy-nothing-pinned', 'open', array(range(1, 3)), array([c13]), passes('self_consistent', 1, 3, [3, 0, 1, 3, 0, 0, 0], ['checkpoint_signer_unpinned', REWRITE, 'manifest_absent']));
addLegacy('legacy-held-match', 'held-3', array(range(1, 6)), stored, passes('externally_anchored', 1, 6, [6, 0, 2, 6, 0, 0, 0], ['manifest_absent'], { through: 3 }));
addLegacy('legacy-starts-after-genesis', 'pinned', array(range(4, 6)), array([storedRecord(anchor(4, 6, { purgeBoundary: purged }), 1)]), passes('signed_checkpoints', 4, 6, [3, 0, 1, 3, 0, 0, 0], [REWRITE, 'manifest_absent', LATE]));
addLegacy('legacy-rollback', 'held-6', array(range(1, 3)), array([c13]), atSeq('rollback_detected', 6));
addLegacy('legacy-content-changed', 'pinned', array([main[0], { ...main[1], outcome: 'deny' }]), null, atSeq('entry_hash_mismatch', 2));
addLegacy('legacy-record-missing', 'pinned', jsonLines([main[0], main[2]]), null, atSeq('sequence_gap', 3));
addLegacy('legacy-tail-truncated', 'pinned', array(range(1, 5)), stored, atSeq('tail_truncated_before_anchor', 6));
addLegacy('legacy-checkpoints-out-of-order', 'pinned', array(range(1, 6)), array([c46, c13]), atSeq('anchor_prefix_missing', 6));

// Custom limits, invalid raw UTF-8 bytes, JSON nesting depth, and strict Ed25519 negative vectors.
const addLimited = (name, policyName, spec, limits, expect) =>
  cases.push({ name, kind: 'container', evidence: container(spec), limits, policy: policyName, expect });
const addBytes = (name, policyName, bytes, expect, limits) =>
  cases.push({ name, kind: 'container', evidenceBase64: encodeBase64(bytes), ...(limits ? { limits } : {}), policy: policyName, expect });
const concatBytes = (...parts) => {
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};
const editManifest = (transform) => (text) => {
  const lf = text.indexOf('\n');
  const manifest = JSON.parse(text.slice(0, lf));
  return `${line(transform(manifest))}${text.slice(lf)}`;
};

addLimited('line-limit-exceeded', 'pinned', { records: range(1, 2), checkpoints: [] }, { maxLines: 2 }, atLine('line_limit_exceeded', 3));
addLimited('line-too-long-custom-limit', 'pinned', small, { maxLineBytes: 128 }, atLine('line_too_long', 1));
addLimited('line-too-long-custom-limit-body-line', 'pinned', { ...small, editLines: () => ['x'.repeat(701)] }, { maxLineBytes: 700 }, atLine('line_too_long', 2));
addLimited('line-too-long-precedes-line-limit', 'pinned', { ...small, editLines: () => ['x'.repeat(701)] }, { maxLines: 1, maxLineBytes: 700 }, atLine('line_too_long', 2));

const validManifestHeader = `${container(small).split('\n')[0]}\n`;
addBytes(
  'json-invalid-utf8-bytes',
  'pinned',
  concatBytes(encoder.encode(validManifestHeader), new Uint8Array([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0xfe, 0x22, 0x7d, 0x0a])),
  atLine('line_json_invalid', 2),
);
addBytes('json-invalid-utf8-first-line', 'pinned', new Uint8Array([0xff, 0xfe, 0x0a]), atLine('line_json_invalid', 1));
add('json-nesting-depth-exceeded', 'pinned', { ...small, editLines: () => [`${'['.repeat(33)}${']'.repeat(33)}`] }, atLine('line_json_invalid', 2));
add('json-nesting-depth-at-limit', 'pinned', { ...small, editLines: () => [`${'['.repeat(32)}${']'.repeat(32)}`] }, atLine('line_shape_invalid', 2));

add(
  'exporter-signature-malleable-s-ge-l',
  'pinned',
  { editText: editManifest((m) => ({ ...m, signature: malleableSignature(m.signature) })) },
  atLine('manifest_signature_invalid', 1),
);
add('anchor-signature-malleable-s-ge-l', 'pinned', { checkpoints: [c13Malleable, c46] }, atSeq('anchor_signature_invalid', 3));
add('held-signature-malleable-s-ge-l', 'held-malleable', {}, atSeq('held_checkpoint_invalid', 3));

add(
  'exporter-small-order-did-key',
  'small-order-exporter',
  { editText: editManifest((m) => ({ ...without(m, 'signature'), exporterDid: SMALL_ORDER.did, signature: SMALL_ORDER_SIG })) },
  atLine('manifest_signature_invalid', 1),
);
add('anchor-small-order-did-key', 'small-order-signer', { checkpoints: [c13SmallOrder] }, atSeq('anchor_signature_invalid', 3));
add('held-small-order-did-key', 'held-small-order', {}, atSeq('held_checkpoint_invalid', 3));

add(
  'exporter-torsion-did-key',
  'torsion-exporter',
  { editText: editManifest((m) => signTorsion({ ...without(m, 'signature'), exporterDid: TORSION_X.did }, TORSION_X)) },
  atLine('manifest_signature_invalid', 1),
);
add('anchor-torsion-did-key', 'torsion-signer', { checkpoints: [c13Torsion] }, atSeq('anchor_signature_invalid', 3));
add('held-torsion-did-key', 'held-torsion', {}, atSeq('held_checkpoint_invalid', 3));

// --- Check and write ---

const decoder = new TextDecoder();

function reportOf(testCase) {
  const trust = policies[testCase.policy];
  const evidence = testCase.evidenceBase64 !== undefined ? decodeBase64(testCase.evidenceBase64) : testCase.evidence;
  const res = testCase.kind === 'container'
    ? verifyAuditEvidence(evidence, trust, testCase.limits ?? {})
    : verifyLegacyAuditLog({ entries: testCase.entries, checkpoints: testCase.checkpoints }, trust);
  if (!res.ok) throw new Error(`${testCase.name}: usage error ${JSON.stringify(res.error)}`);
  return decoder.decode(canonicalAuditReport(res.value));
}

/** For evidence that an honest exporter could produce, the producer must give the same bytes as this file's assembly. */
function checkProducer({ name, evidence, expect, spec }) {
  const { records = range(1, 6), checkpoints = [c13, c46], redact = [], exporter = X, chainHeadSeq, manifest = {} } = spec;
  const res = buildAuditEvidence({
    entries: records,
    checkpoints,
    source: manifest.source ?? 'relay',
    evidenceId: manifest.evidenceId ?? 'evd_vector_0001',
    createdAt: '2026-03-02T00:00:00.000Z',
    authorizationRef: manifest.authorizationRef ?? 'authz-decision-0001',
    chainHeadSeq: chainHeadSeq ?? records.at(-1).seq,
    disclosure: { mode: 'select', seqs: records.map((r) => r.seq).filter((seq) => !redact.includes(seq)) },
    ...(exporter ? { exporter: { signerDid: exporter.did, privateKey: exporter.privateKey } } : {}),
  });
  if (!res.ok) throw new Error(`${name}: the producer refused: ${JSON.stringify(res.error)}`);
  if (decoder.decode(res.value.bytes) !== evidence) throw new Error(`${name}: the producer wrote other bytes`);
  if (expect.failure) throw new Error(`${name}: only passing evidence can be compared`);
}

function generate() {
  const names = new Set();
  const out = [];
  for (const testCase of cases) {
    if (names.has(testCase.name)) throw new Error(`duplicate case name ${testCase.name}`);
    names.add(testCase.name);
    const actual = reportOf(testCase);
    const expected = jcs(testCase.expect);
    if (actual !== expected) throw new Error(`${testCase.name}: the verifier disagrees\n  expected ${expected}\n  actual   ${actual}`);
    const { spec, ...published } = testCase;
    const honest = spec && !testCase.expect.failure && !spec.editLines && !spec.editText && !testCase.limits && !testCase.evidenceBase64 && !testCase.name.startsWith('forged-');
    if (honest) checkProducer(testCase);
    out.push(published);
  }
  // One case per line keeps the file small and its diffs reviewable.
  const head = JSON.stringify({ format: 'classrup.audit_evidence_vectors/v1', policies }, null, 1).replace(/\n}$/, '');
  return `${head},\n "cases": [\n${out.map((c) => `  ${JSON.stringify(c)}`).join(',\n')}\n ]\n}\n`;
}

const args = process.argv.slice(2);
if (args.some((arg) => arg !== '--check')) {
  console.error('Usage: node packages/security/scripts/gen-audit-evidence-vectors.mjs [--check]');
  process.exit(2);
}
const text = generate();
const target = fileURLToPath(OUT);
if (args.includes('--check')) {
  if (!existsSync(target) || readFileSync(target, 'utf8') !== text) {
    console.error('DRIFT: audit-evidence-v1.json differs from the generator output (regenerate and review).');
    process.exit(1);
  }
  console.log(`ok: audit-evidence-v1.json is up to date (${cases.length} cases)`);
} else {
  mkdirSync(fileURLToPath(new URL('.', OUT)), { recursive: true });
  writeFileSync(target, text);
  console.log(`wrote audit-evidence-v1.json: ${cases.length} cases, ${text.length} characters`);
}
