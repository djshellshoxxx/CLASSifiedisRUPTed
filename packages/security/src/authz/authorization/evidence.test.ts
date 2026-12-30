// Portable audit evidence (docs/protocol/AUDIT_EVIDENCE.md): producer, verifier, trust policy, report and vectors.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  canonicalizeBytes,
  decodeBase64,
  didFromPublicKey,
  ed25519GetPublicKey,
  ed25519Sign,
  encodeBase64url,
  jcs,
  sha256Base64url,
} from '../../cryptography/index.ts';
import {
  computeAuditAnchorSigningBytes,
  computeAuditEntryHash,
  signAuditAnchorStatement,
  UNSIGNED_LOCAL_ANCHOR_SIGNATURE,
} from './audit.ts';
import {
  AUDIT_EVIDENCE_MAX_LINE_BYTES,
  AUDIT_EVIDENCE_MAX_LINES,
  buildAuditEvidence,
  computeAuditCheckpointSigningBytes,
  parseAuditCheckpoint,
  type AuditCheckpointStatement,
  type BuildAuditEvidenceInput,
} from './evidence.ts';
import {
  canonicalAuditReport,
  importAuditSegment,
  parseAuditTrustPolicy,
  verifyAuditEvidence,
  verifyLegacyAuditLog,
  type AuditEvidenceLimits,
  type AuditReport,
} from './evidence-verify.ts';
import { AUDIT_GENESIS_PREV_HASH, type AuditAnchor, type AuditEntry } from './types.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const REPO = new URL('../../../../../', import.meta.url);
const VECTORS = new URL('sdk/rust/crates/classrupted-audit/tests/vectors/audit-evidence-v1.json', REPO);
const GENERATOR = new URL('packages/security/scripts/gen-audit-evidence-vectors.mjs', REPO);

function party(fill: number): { signerDid: string; privateKey: Uint8Array } {
  const privateKey = new Uint8Array(32).fill(fill);
  return { signerDid: didFromPublicKey(ed25519GetPublicKey(privateKey)), privateKey };
}
const RELAY = party(0x11);
const NEXT_RELAY = party(0x22);
const EXPORTER = party(0x44);
const STRANGER = party(0x66);

const SECRET_REASON = 'reason-that-must-not-leak';

function chain(count: number, edit: (seq: number) => Partial<AuditEntry> = () => ({}), from = 1, prev = AUDIT_GENESIS_PREV_HASH): AuditEntry[] {
  const out: AuditEntry[] = [];
  let prevHash = prev;
  for (let seq = from; seq < from + count; seq += 1) {
    const at = new Date(Date.UTC(2026, 2, 1, 0, seq)).toISOString();
    const body = {
      id: `aud_test_${String(seq).padStart(4, '0')}`,
      seq,
      occurredAt: at,
      recordedAt: at,
      actorKey: 'ab'.repeat(32),
      capability: 'security.audit.read',
      outcome: 'allow' as const,
      reason: SECRET_REASON,
      coalescedCount: 1,
      prevHash,
      ...edit(seq),
    };
    const entry = { ...body, entryHash: computeAuditEntryHash(body) };
    out.push(entry);
    prevHash = entry.entryHash;
  }
  return out;
}

function sealed(payload: Omit<AuditCheckpointStatement, 'signature'>, key = RELAY.privateKey): AuditCheckpointStatement {
  return { ...payload, signature: encodeBase64url(ed25519Sign(canonicalizeBytes(payload), key)) };
}

function checkpoint(
  entries: readonly AuditEntry[],
  seqFrom: number,
  seqTo: number,
  over: Partial<AuditCheckpointStatement> = {},
  signer = RELAY,
): AuditCheckpointStatement {
  const at = (seq: number): AuditEntry | undefined => entries.find((e) => e.seq === seq);
  const prevAnchorHash = at(seqFrom)?.prevHash;
  return sealed(
    {
      schema: 'classrup.security.audit_anchor/v1',
      id: `anc_${seqFrom}_${seqTo}_test`,
      seqFrom,
      seqTo,
      rootHash: at(seqTo)!.entryHash,
      ...(seqFrom > 1 ? { prevAnchorHash } : {}),
      publishedAt: '2026-03-01T01:00:00.000Z',
      signerDid: signer.signerDid,
      ...over,
    },
    signer.privateKey,
  );
}

const POLICY = {
  schema: 'classrup.security.audit_trust/v1',
  checkpointSigners: [{ did: RELAY.signerDid }],
  exporters: [EXPORTER.signerDid],
  heldCheckpoints: [] as AuditCheckpointStatement[],
};
const OPEN_POLICY = { ...POLICY, checkpointSigners: [], exporters: [] };

function input(entries: readonly AuditEntry[], over: Partial<BuildAuditEvidenceInput> = {}): BuildAuditEvidenceInput {
  return {
    entries,
    checkpoints: over.checkpoints ?? [checkpoint(entries, 1, 3), checkpoint(entries, 4, 6)],
    source: 'relay',
    evidenceId: 'evd_test_0001',
    createdAt: '2026-03-02T00:00:00.000Z',
    authorizationRef: 'decision-42',
    chainHeadSeq: entries.at(-1)!.seq,
    disclosure: { mode: 'all' },
    exporter: EXPORTER,
    ...over,
  };
}

function built(value: BuildAuditEvidenceInput): Uint8Array {
  const res = buildAuditEvidence(value);
  if (!res.ok) throw new Error(`unexpected refusal ${JSON.stringify(res.error)}`);
  return res.value.bytes;
}

function refusal(value: unknown): string {
  const res = buildAuditEvidence(value as BuildAuditEvidenceInput);
  if (res.ok) throw new Error('expected a refusal');
  expect(JSON.stringify(res.error)).not.toContain(SECRET_REASON);
  return `${res.error.fields?.[0]?.path}:${res.error.fields?.[0]?.code}`;
}

function report(evidence: Uint8Array | string, policy: unknown = POLICY): AuditReport {
  const res = verifyAuditEvidence(evidence, policy);
  if (!res.ok) throw new Error(`unexpected usage error ${JSON.stringify(res.error)}`);
  return res.value;
}

/** Re-seals the manifest after the body was changed, so a test reaches the later steps. */
function reseal(lines: readonly string[], exporter: typeof EXPORTER | null = EXPORTER): string {
  const body = lines.slice(1).map((l) => `${l}\n`).join('');
  const { signature: _signature, exporterDid: _exporterDid, ...manifest } = JSON.parse(lines[0]!) as Record<string, unknown>;
  const next: Record<string, unknown> = { ...manifest, bodyDigest: `sha256-${sha256Base64url(encoder.encode(body))}` };
  if (exporter !== null) {
    next['exporterDid'] = exporter.signerDid;
    next['signature'] = encodeBase64url(ed25519Sign(canonicalizeBytes(next), exporter.privateKey));
  }
  return `${jcs(next)}\n${body}`;
}

const linesOf = (bytes: Uint8Array): string[] => decoder.decode(bytes).split('\n').slice(0, -1);

describe('buildAuditEvidence', () => {
  const entries = chain(6);

  it('exports a clean chain that a pinned policy verifies', () => {
    const r = report(built(input(entries)));
    expect(r).toEqual({
      schema: 'classrup.security.audit_report/v1',
      evidenceFormat: 'audit_evidence/v1',
      verdict: 'verified',
      assurance: 'signed_checkpoints',
      failure: null,
      range: { seqFrom: 1, seqTo: 6 },
      headHash: entries[5]!.entryHash,
      counts: { disclosed: 6, redacted: 0, checkpoints: 2, boundByCheckpoint: 6, boundByExporterOnly: 0, unbound: 0, residual: 0 },
      externallyAnchoredThrough: null,
      checkpointSigners: [RELAY.signerDid],
      limitations: ['history_rewrite_undetectable'],
    });
  });

  it('gives equal bytes for equal input and one LF-terminated JCS line per record', () => {
    const a = built(input(entries));
    expect(built(input(chain(6)))).toEqual(a);
    const lines = linesOf(a);
    expect(lines).toHaveLength(9);
    for (const line of lines) expect(jcs(JSON.parse(line))).toBe(line);
  });

  it('has no default disclosure and needs an explicit authorization reference', () => {
    const { disclosure: _d, ...noDisclosure } = input(entries);
    expect(refusal(noDisclosure)).toBe('disclosure:DISCLOSURE_REQUIRED');
    expect(refusal({ ...input(entries), disclosure: { mode: 'some' } })).toBe('disclosure:DISCLOSURE_REQUIRED');
    expect(refusal({ ...input(entries), disclosure: { mode: 'select' } })).toBe('disclosure.seqs:DISCLOSURE_REQUIRED');
    expect(refusal({ ...input(entries), disclosure: { mode: 'select', seqs: [7] } })).toBe('disclosure.seqs:SEQ_NOT_IN_RANGE');
    expect(refusal({ ...input(entries), disclosure: { mode: 'select', seqs: [2, 2] } })).toBe('disclosure.seqs:DUPLICATE_SEQ');
    const { authorizationRef: _a, ...noRef } = input(entries);
    expect(refusal(noRef)).toBe('authorizationRef:AUTHORIZATION_REF_REQUIRED');
    expect(refusal({ ...input(entries), authorizationRef: '' })).toBe('authorizationRef:AUTHORIZATION_REF_REQUIRED');
    expect(refusal({ ...input(entries), authorizationRef: 'x'.repeat(129) })).toBe('authorizationRef:AUTHORIZATION_REF_REQUIRED');
  });

  it('writes only seq, prevHash and entryHash for a redacted record', () => {
    const bytes = built(input(entries, { disclosure: { mode: 'select', seqs: [1, 2, 3, 4, 6] } }));
    const redacted = linesOf(bytes).map((l) => JSON.parse(l)).filter((l) => l.kind === 'redacted');
    expect(redacted).toEqual([
      { kind: 'redacted', entry: { seq: 5, prevHash: entries[4]!.prevHash, entryHash: entries[4]!.entryHash } },
    ]);
    const none = decoder.decode(built(input(entries, { disclosure: { mode: 'select', seqs: [] } })));
    expect(none).not.toContain(SECRET_REASON);
    expect(none).not.toContain('aud_test_');
  });

  it('refuses a broken chain, wherever it breaks, even when the broken record would be redacted', () => {
    const tampered = entries.map((e) => (e.seq === 4 ? { ...e, capability: 'other' } : e));
    expect(refusal(input(tampered))).toBe('entries:ENTRY_HASH_MISMATCH');
    expect(refusal(input(tampered, { disclosure: { mode: 'select', seqs: [1] } }))).toBe('entries:ENTRY_HASH_MISMATCH');
    expect(refusal(input(entries.filter((e) => e.seq !== 3), { checkpoints: [] }))).toBe('entries:SEQUENCE_GAP');
    expect(refusal({ ...input(entries), entries: [] })).toBe('entries:NO_RECORDS');
    expect(refusal({ ...input(entries), entries: [{ ...entries[0], extra: 1 }] })).toBe('entries:INVALID_ENTRY');
    const other = chain(6, () => ({ capability: 'other' }));
    expect(refusal(input(entries, { checkpoints: [checkpoint(other, 1, 3)] }))).toBe('checkpoints:ANCHOR_ROOT_MISMATCH');
    expect(refusal(input(entries.slice(0, 5), { checkpoints: [checkpoint(entries, 1, 3), checkpoint(entries, 4, 6)] }))).toBe('checkpoints:TAIL_TRUNCATED_BEFORE_ANCHOR');
    const forged = { ...checkpoint(entries, 1, 3), id: 'anc_other_id' };
    expect(refusal(input(entries, { checkpoints: [forged] }))).toBe('checkpoints:ANCHOR_SIGNATURE_INVALID');
  });

  it('refuses unsigned placeholder checkpoints unless they are omitted on purpose', () => {
    const placeholder: AuditAnchor = {
      id: 'anc_1_6_local',
      statementId: 'anc_1_6_local',
      seqFrom: 1,
      seqTo: 6,
      rootHash: entries[5]!.entryHash,
      publishedAt: '2026-03-01T01:00:00.000Z',
      signerDid: 'did:key:z6MkiY62766b1L4v9Q8L3k4x5B6c7D8e9F1g2H3j4K5m6N7',
      signature: UNSIGNED_LOCAL_ANCHOR_SIGNATURE,
    };
    expect(refusal(input(entries, { checkpoints: [placeholder] }))).toBe('checkpoints:UNSIGNED_CHECKPOINT');
    const r = report(built(input(entries, { checkpoints: [placeholder], omitCheckpoints: true })));
    expect(r.verdict).toBe('consistent_only');
    expect(r.counts).toMatchObject({ checkpoints: 0, residual: 6, unbound: 0 });
    expect(r.limitations).toEqual(['history_rewrite_undetectable', 'no_checkpoints', 'residual_window']);
  });

  it('accepts stored checkpoint records and exports them as statements', () => {
    const statement = checkpoint(entries, 1, 6);
    const { schema: _schema, ...rest } = statement;
    const stored = { ...rest, id: 'storage-key', statementId: statement.id };
    expect(built(input(entries, { checkpoints: [stored] }))).toEqual(built(input(entries, { checkpoints: [statement] })));
  });

  it('checks the head, the times, the exporter key and the line limit', () => {
    expect(refusal(input(entries, { chainHeadSeq: 5 }))).toBe('chainHeadSeq:OUT_OF_RANGE');
    expect(refusal({ ...input(entries), chainHeadSeq: undefined })).toBe('chainHeadSeq:OUT_OF_RANGE');
    expect(refusal(input(entries, { createdAt: '2026-02-30T00:00:00.000Z' }))).toBe('createdAt:INVALID_TIME');
    expect(refusal(input(entries, { evidenceId: 'short' }))).toBe('evidenceId:OUT_OF_RANGE');
    expect(refusal({ ...input(entries), source: 'other' })).toBe('source:INVALID_SOURCE');
    expect(refusal(input(entries, { exporter: { signerDid: STRANGER.signerDid, privateKey: EXPORTER.privateKey } }))).toBe('exporter:KEY_MISMATCH');
    const long = chain(1, () => ({ reason: 'x'.repeat(AUDIT_EVIDENCE_MAX_LINE_BYTES) }));
    expect(refusal(input(long, { checkpoints: [] }))).toBe('entries:LINE_TOO_LONG');
    const badId = checkpoint(entries, 1, 3);
    expect(refusal(input(entries, { checkpoints: [{ ...badId, id: 'anchor-\ud800' }] }))).toBe('checkpoints:ANCHOR_SIGNATURE_INVALID');
    const lone = chain(1, () => ({ reason: '\ud800' }));
    expect(refusal(input(lone, { checkpoints: [] }))).toBe('entries:NOT_CANONICAL');
  });

  it('round-trips arbitrary optional text', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'grapheme', maxLength: 60 }), fc.string({ unit: 'binary', maxLength: 30 }), (reason, resourceId) => {
        fc.pre(!/\p{Surrogate}/u.test(resourceId) && !/\p{Surrogate}/u.test(reason));
        const some = chain(3, () => ({ reason, resourceId, tenantId: 'tenant:a' }));
        const bytes = built(input(some, { checkpoints: [checkpoint(some, 1, 3)] }));
        const segment = importAuditSegment({ format: 'audit_evidence/v1', evidence: bytes }, POLICY);
        return segment.ok && jcs(segment.value.entries) === jcs(some);
      }),
      { numRuns: 30 },
    );
  });
});

describe('checkpoint statement', () => {
  const entries = chain(3);

  it('signs the same bytes as before when purgeBoundary is absent, and covers it when present', () => {
    const { signature: _s, ...payload } = checkpoint(entries, 1, 3);
    expect(computeAuditCheckpointSigningBytes(payload)).toEqual(computeAuditAnchorSigningBytes(payload));
    expect(signAuditAnchorStatement(payload, RELAY.privateKey)).toEqual(checkpoint(entries, 1, 3));
    const withBoundary = { ...payload, purgeBoundary: { seq: 1, entryHash: entries[0]!.entryHash } };
    expect(decoder.decode(computeAuditCheckpointSigningBytes(withBoundary))).toContain('"purgeBoundary":{"entryHash":');
  });

  it('rejects unknown members and out-of-bounds values', () => {
    const good = checkpoint(entries, 1, 3);
    expect(parseAuditCheckpoint(good)).toEqual(good);
    const bad: Record<string, unknown>[] = [
      { extra: 1 },
      { id: 'short' },
      { id: 'x'.repeat(129) },
      { seqFrom: 0 },
      { seqTo: 2 ** 53 },
      { seqTo: 1.5 },
      { rootHash: 'AB'.repeat(32) },
      { prevAnchorHash: null },
      { purgeBoundary: { seq: 1 } },
      { purgeBoundary: { seq: 1, entryHash: 'ab'.repeat(32), by: 'x' } },
      { publishedAt: '2026' },
      { signerDid: 'did:web:example.org' },
      { signature: 'x'.repeat(31) },
      { signature: 'x'.repeat(257) },
      { schema: 'classrup.security.audit_anchor/v2' },
      { statementId: 'anc_stored_1' },
    ];
    for (const over of bad) expect(parseAuditCheckpoint({ ...good, ...over }), JSON.stringify(over)).toBeUndefined();
  });
});

describe('verifyAuditEvidence: redaction and binding', () => {
  const entries = chain(6);
  const show = (...seqs: number[]) => ({ disclosure: { mode: 'select' as const, seqs } });

  it('does not extend a checkpoint through a redacted record', () => {
    // 6 ends a checkpoint, 5 is redacted but bound itself, 4 is cut off, 3 ends the lower checkpoint.
    const r = report(built(input(entries, show(1, 2, 3, 4, 6))));
    expect(r.counts).toEqual({ disclosed: 5, redacted: 1, checkpoints: 2, boundByCheckpoint: 5, boundByExporterOnly: 1, unbound: 0, residual: 0 });
    expect(r.verdict).toBe('verified');
    expect(r.limitations).toEqual(['history_rewrite_undetectable', 'redacted_content_unverified', 'redaction_breaks_checkpoint_binding']);
  });

  it('keeps every record bound when a checkpoint ends right below the redaction', () => {
    const r = report(built(input(entries, show(1, 2, 3, 5, 6))));
    expect(r.counts).toMatchObject({ redacted: 1, boundByCheckpoint: 6, boundByExporterOnly: 0, unbound: 0 });
    expect(r.limitations).toEqual(['history_rewrite_undetectable', 'redacted_content_unverified']);
  });

  it('never reports a history forged behind a redaction as bound by a checkpoint', () => {
    const forged = chain(2, () => ({ capability: 'forged.capability' }));
    const evidence = built(input(entries, { checkpoints: [checkpoint(entries, 1, 6)], ...show(1, 2, 4, 5, 6) }));
    const lines = linesOf(evidence);
    lines[2] = jcs({ kind: 'entry', entry: forged[0] });
    lines[3] = jcs({ kind: 'entry', entry: forged[1] });
    lines[4] = jcs({ kind: 'redacted', entry: { seq: 3, prevHash: forged[1]!.entryHash, entryHash: entries[2]!.entryHash } });
    expect(report(reseal(lines, null)).failure).toEqual({ code: 'exporter_signature_missing', line: 1, seq: null });
    const anonymous = report(reseal(lines, null), { ...POLICY, exporters: [] });
    expect(anonymous.verdict).toBe('consistent_only');
    expect(anonymous.assurance).toBe('self_consistent');
    expect(anonymous.counts).toMatchObject({ boundByCheckpoint: 4, unbound: 2, boundByExporterOnly: 0 });
    const vouched = report(reseal(lines));
    expect(vouched.verdict).toBe('verified');
    expect(vouched.counts).toMatchObject({ boundByCheckpoint: 4, unbound: 0, boundByExporterOnly: 2 });
  });
});

describe('verifyAuditEvidence: trust policy', () => {
  const entries = chain(6);
  const evidence = built(input(entries));

  it('is only self-consistent when no signer is pinned', () => {
    const r = report(evidence, OPEN_POLICY);
    expect([r.verdict, r.assurance]).toEqual(['consistent_only', 'self_consistent']);
    expect(r.limitations).toEqual(['checkpoint_signer_unpinned', 'exporter_unpinned', 'history_rewrite_undetectable']);
  });

  it('detects a fully re-signed history only through a held checkpoint', () => {
    const rewritten = chain(6, (seq) => (seq === 2 ? { capability: 'rewritten' } : {}));
    const forged = built(input(rewritten));
    expect(report(forged).verdict).toBe('verified');
    const held = { ...POLICY, heldCheckpoints: [checkpoint(entries, 1, 3)] };
    expect(report(forged, held)).toMatchObject({ verdict: 'failed', assurance: 'none', failure: { code: 'history_rewritten', line: null, seq: 3 } });
    const honest = report(evidence, held);
    expect(honest).toMatchObject({ verdict: 'verified', assurance: 'externally_anchored', externallyAnchoredThrough: 3, limitations: [] });
  });

  it('applies the 7-day overlap to a retired signer, end included', () => {
    const rotated = (publishedAt: string): AuditReport => {
      const cps = [checkpoint(entries, 1, 3), checkpoint(entries, 4, 6, { publishedAt })];
      return report(built(input(entries, { checkpoints: cps })), {
        ...POLICY,
        checkpointSigners: [{ did: RELAY.signerDid, retiredAt: '2026-03-01T00:00:00Z' }, { did: NEXT_RELAY.signerDid }],
      });
    };
    expect(rotated('2026-03-08T00:00:00.000Z').verdict).toBe('verified');
    expect(rotated('2026-03-08T00:00:00.001Z').failure).toEqual({ code: 'anchor_signer_retired', line: null, seq: 6 });
    expect(rotated('2026-02-30T00:00:00.000Z').failure).toEqual({ code: 'anchor_time_invalid', line: null, seq: 6 });
  });

  it('fails closed when a regression cannot be judged because the earlier time is unreadable', () => {
    const cps = [
      checkpoint(entries, 1, 3, { publishedAt: 'some time in the spring' }, NEXT_RELAY),
      checkpoint(entries, 4, 6),
    ];
    const r = report(built(input(entries, { checkpoints: cps })), {
      ...POLICY,
      checkpointSigners: [{ did: RELAY.signerDid }, { did: NEXT_RELAY.signerDid }],
    });
    expect(r.failure).toEqual({ code: 'anchor_time_invalid', line: null, seq: 6 });
  });

  it('refuses an invalid policy as a usage error, not a verdict', () => {
    const did = RELAY.signerDid;
    const bad: unknown[] = [
      null, [], '', '{', '{"schema":1,"schema":2}', {},
      { ...POLICY, extra: 1 },
      { ...POLICY, schema: 'classrup.security.audit_trust/v2' },
      { ...POLICY, exporters: undefined },
      { ...POLICY, exporters: ['did:web:example.org'] },
      { ...POLICY, checkpointSigners: [did] },
      { ...POLICY, checkpointSigners: [{ did }, { did }] },
      { ...POLICY, checkpointSigners: [{ did, revoked: false }] },
      { ...POLICY, checkpointSigners: [{ did, note: 'x' }] },
      ...['2026-03-01', '2026-02-29T00:00:00Z', '2026-03-01T24:00:00Z', '2026-03-01T23:59:60Z', '2026-03-01T00:00:00.1Z', '2026-03-01T00:00:00+00:00', '2026-03-01T00:00:00Z\n']
        .map((activeFrom) => ({ ...POLICY, checkpointSigners: [{ did, activeFrom }] })),
      { ...POLICY, heldCheckpoints: [{ ...checkpoint(entries, 1, 3), extra: 1 }] },
    ];
    for (const policy of bad) {
      const res = verifyAuditEvidence(evidence, policy);
      expect(res.ok, JSON.stringify(policy)).toBe(false);
      if (!res.ok) expect(res.error.fields).toEqual([{ path: 'policy', code: 'POLICY_INVALID' }]);
    }
    const time = (activeFrom: string) => parseAuditTrustPolicy({ ...POLICY, checkpointSigners: [{ did, activeFrom }] }).ok;
    expect(['2024-02-29T00:00:00Z', '0001-01-01T00:00:00.000Z'].map(time)).toEqual([true, true]);
    expect(verifyAuditEvidence(evidence, JSON.stringify(POLICY))).toEqual(verifyAuditEvidence(evidence, POLICY));
  });
});

describe('verifyAuditEvidence: framing and shape', () => {
  const entries = chain(3);
  const bytes = built(input(entries, { checkpoints: [checkpoint(entries, 1, 3)] }));
  const text = decoder.decode(bytes);
  const failure = (evidence: Uint8Array | string) => report(evidence).failure;

  it('reports a failure without any other finding', () => {
    expect(report('')).toEqual({
      schema: 'classrup.security.audit_report/v1',
      evidenceFormat: 'audit_evidence/v1',
      verdict: 'failed',
      assurance: 'none',
      failure: { code: 'evidence_empty', line: null, seq: null },
      range: null,
      headHash: null,
      counts: null,
      externallyAnchoredThrough: null,
      checkpointSigners: [],
      limitations: [],
    });
  });

  it('enforces the framing', () => {
    expect(failure(text.slice(0, -1))).toEqual({ code: 'line_framing_invalid', line: 5, seq: null });
    expect(failure(`\ufeff${text}`)).toEqual({ code: 'line_framing_invalid', line: 1, seq: null });
    expect(failure(`${text}\n`)).toEqual({ code: 'line_framing_invalid', line: 6, seq: null });
    expect(failure(text.replaceAll('\n', '\r\n'))).toEqual({ code: 'line_framing_invalid', line: 1, seq: null });
  });

  it('rejects invalid UTF-8 as invalid JSON and never alters text that is not Unicode', () => {
    const broken = bytes.slice();
    broken[text.indexOf(SECRET_REASON)] = 0xff;
    expect(failure(broken)).toEqual({ code: 'line_json_invalid', line: 3, seq: null });
    const res = verifyAuditEvidence(`${text}\ud800`, POLICY);
    expect(res.ok).toBe(false);
  });

  it('accepts a line of exactly the maximum size and no longer one', () => {
    const lines = linesOf(bytes);
    const pad = AUDIT_EVIDENCE_MAX_LINE_BYTES - encoder.encode(lines[4]!).length;
    const at = (n: number) => reseal([...lines.slice(0, 4), `${lines[4]}${' '.repeat(n)}`]);
    expect(report(at(pad)).verdict).toBe('verified');
    expect(failure(at(pad + 1))).toEqual({ code: 'line_too_long', line: 5, seq: null });
  });

  it('stops at the line limit, which a caller can lower but not raise', () => {
    expect(AUDIT_EVIDENCE_MAX_LINES).toBe(2_000_000);
    const limited = verifyAuditEvidence(bytes, POLICY, { maxLines: 4 });
    expect(limited.ok && limited.value.failure).toEqual({ code: 'line_limit_exceeded', line: 5, seq: null });
    const exact = verifyAuditEvidence(bytes, POLICY, { maxLines: 5 });
    expect(exact.ok && exact.value.verdict).toBe('verified');
    for (const maxLines of [0, 1.5, Number.NaN, AUDIT_EVIDENCE_MAX_LINES + 1]) {
      expect(verifyAuditEvidence(bytes, POLICY, { maxLines }).ok).toBe(false);
    }
  });

  it('allows lowering maxLineBytes but never raising it', () => {
    const lines = linesOf(bytes);
    const maxLen = Math.max(...lines.map((l) => encoder.encode(l).length));
    const exact = verifyAuditEvidence(bytes, POLICY, { maxLineBytes: maxLen });
    expect(exact.ok && exact.value.verdict).toBe('verified');
    const manifestLen = encoder.encode(lines[0]!).length;
    const tooSmall = verifyAuditEvidence(bytes, POLICY, { maxLineBytes: manifestLen - 1 });
    expect(tooSmall.ok && tooSmall.value.failure).toEqual({ code: 'line_too_long', line: 1, seq: null });
    for (const maxLineBytes of [0, -1, 1.5, Number.NaN, AUDIT_EVIDENCE_MAX_LINE_BYTES + 1]) {
      const res = verifyAuditEvidence(bytes, POLICY, { maxLineBytes });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.fields).toEqual([{ path: 'limits.maxLineBytes', code: 'OUT_OF_RANGE' }]);
    }
  });

  it('checks the framing of a line before its length, and its length before the line limit', () => {
    const [manifest] = linesOf(bytes);
    const long = 'x'.repeat(AUDIT_EVIDENCE_MAX_LINE_BYTES + 1);
    expect(failure(`${manifest}\n${long}\r\n`)).toEqual({ code: 'line_framing_invalid', line: 2, seq: null });
    expect(failure(`${manifest}\n${long}`)).toEqual({ code: 'line_framing_invalid', line: 2, seq: null });
    const limited = verifyAuditEvidence(`${manifest}\n${long}\n`, POLICY, { maxLines: 1 });
    expect(limited.ok && limited.value.failure).toEqual({ code: 'line_too_long', line: 2, seq: null });
    const custom = verifyAuditEvidence(`${manifest}\n${'x'.repeat(601)}\n`, POLICY, { maxLines: 1, maxLineBytes: 600 });
    expect(custom.ok && custom.value.failure).toEqual({ code: 'line_too_long', line: 2, seq: null });
  });

  it('never throws and never repeats input content for mutated evidence', () => {
    fc.assert(
      fc.property(fc.nat(bytes.length - 1), fc.integer({ min: 0, max: 255 }), (at, value) => {
        const mutated = bytes.slice();
        if (mutated[at] === value) return true;
        mutated[at] = value;
        const res = verifyAuditEvidence(mutated, POLICY);
        return res.ok && res.value.verdict === 'failed' && !decoder.decode(canonicalAuditReport(res.value)).includes('reason-that');
      }),
      { numRuns: 300 },
    );
  });

  it('handles a long log without recursion', () => {
    const many = chain(20_000);
    const evidence = built(input(many, { checkpoints: [checkpoint(many, 1, 20_000)] }));
    expect(report(evidence).counts).toMatchObject({ disclosed: 20_000, boundByCheckpoint: 20_000 });
  });
});

describe('verifyLegacyAuditLog', () => {
  const entries = chain(4);
  const cps = JSON.stringify([checkpoint(entries, 1, 3)]);

  it('accepts a JSON array and JSON Lines with the same report', () => {
    const array = verifyLegacyAuditLog({ entries: JSON.stringify(entries), checkpoints: cps }, POLICY);
    const jsonl = verifyLegacyAuditLog({ entries: entries.map((e) => JSON.stringify(e)).join('\n'), checkpoints: encoder.encode(cps) }, POLICY);
    expect(jsonl).toEqual(array);
    expect(array.ok && array.value).toMatchObject({
      evidenceFormat: 'legacy_entries',
      verdict: 'verified',
      counts: { disclosed: 4, redacted: 0, checkpoints: 1, boundByCheckpoint: 3, boundByExporterOnly: 0, unbound: 0, residual: 1 },
      limitations: ['history_rewrite_undetectable', 'manifest_absent', 'residual_window'],
    });
  });

  it('reads an entry longer than an evidence line, in JSON Lines as in an array', () => {
    const long = chain(2, () => ({ reason: 'x'.repeat(AUDIT_EVIDENCE_MAX_LINE_BYTES) }));
    const checkpoints = JSON.stringify([checkpoint(long, 1, 2)]);
    const array = verifyLegacyAuditLog({ entries: JSON.stringify(long), checkpoints }, POLICY);
    const jsonl = verifyLegacyAuditLog({ entries: long.map((e) => JSON.stringify(e)).join('\n'), checkpoints }, POLICY);
    expect(array.ok && array.value.verdict).toBe('verified');
    expect(jsonl).toEqual(array);
  });

  it('treats unreadable input as a usage error', () => {
    const code = (value: { entries: string; checkpoints?: string }): string | undefined => {
      const res = verifyLegacyAuditLog(value, POLICY);
      if (res.ok) throw new Error('expected a usage error');
      expect(JSON.stringify(res.error)).not.toContain(SECRET_REASON);
      return `${res.error.fields?.[0]?.path}:${res.error.fields?.[0]?.code}`;
    };
    const line = JSON.stringify(entries[0]);
    for (const bad of ['', ' ', '[]', '[', '{}', `${line}\n\n${line}`, `[${line},]`, `[${line}]x`, line.replace('"seq":1', '"seq":1,"seq":1'), line.replace('"seq":1', '"seq":1,"extra":1'), line.replace(SECRET_REASON, '\ud800')]) {
      expect(code({ entries: bad }), bad.slice(0, 20)).toMatch(/^entries:/);
    }
    for (const bad of ['', '{}', '[1]', '[', cps.replace('"id"', '"statementId"'), cps.replace('2026', '20\ud800')]) {
      expect(code({ entries: line, checkpoints: bad }), bad.slice(0, 20)).toBe('checkpoints:INVALID_CHECKPOINTS');
    }
  });

  it('caps bare log string parts by UTF-8 byte length, not UTF-16 length', () => {
    // 89,478,486 '€' chars = 89,478,486 UTF-16 code units (< 256 MiB), but 268,435,458 UTF-8 bytes (> 256 MiB).
    const hugeEntry = JSON.stringify({ ...entries[0], reason: '€'.repeat(89_478_486) });
    expect(hugeEntry.length).toBeLessThan(256 * 1024 * 1024);
    const res = verifyLegacyAuditLog({ entries: hugeEntry }, POLICY);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.fields).toEqual([{ path: 'entries', code: 'INVALID_ENTRIES' }]);
  });
});

describe('importAuditSegment', () => {
  const entries = chain(6);

  it('returns the verified records as a separate segment', () => {
    const evidence = built(input(entries, { disclosure: { mode: 'select', seqs: [1, 2, 3, 5, 6] } }));
    const res = importAuditSegment({ format: 'audit_evidence/v1', evidence }, POLICY);
    if (!res.ok) throw new Error('expected a segment');
    expect(res.value.entries.map((e) => e.seq)).toEqual([1, 2, 3, 5, 6]);
    expect(res.value.redacted).toEqual([{ seq: 4, prevHash: entries[3]!.prevHash, entryHash: entries[3]!.entryHash }]);
    expect(res.value.checkpoints).toHaveLength(2);
    expect(res.value.manifest?.authorizationRef).toBe('decision-42');
    expect(res.value.report).toEqual(report(evidence));
  });

  it('refuses failed evidence and names only the failure', () => {
    const evidence = decoder.decode(built(input(entries))).replace(SECRET_REASON, 'changed');
    const res = importAuditSegment({ format: 'audit_evidence/v1', evidence }, POLICY);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.fields).toEqual([{ path: 'evidence', code: 'BODY_DIGEST_MISMATCH' }]);
    const broken = JSON.stringify(entries.slice(1).concat(entries[0]!));
    const legacy = importAuditSegment({ format: 'legacy_entries', entries: broken }, POLICY);
    expect(!legacy.ok && legacy.error.fields).toEqual([{ path: 'evidence', code: 'DUPLICATE_OR_OUT_OF_ORDER_SEQ' }]);
  });
});

describe('conformance vectors', () => {
  interface VectorCase {
    readonly name: string;
    readonly kind: 'container' | 'legacy';
    readonly evidence?: string;
    readonly evidenceBase64?: string;
    readonly limits?: AuditEvidenceLimits;
    readonly entries?: string;
    readonly checkpoints?: string | null;
    readonly policy: string;
    readonly expect: AuditReport;
  }
  const doc = JSON.parse(readFileSync(VECTORS, 'utf8')) as { format: string; policies: Record<string, unknown>; cases: VectorCase[] };

  it.each(doc.cases.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    const policy = doc.policies[c.policy];
    const evidence = c.evidenceBase64 !== undefined ? decodeBase64(c.evidenceBase64) : c.evidence!;
    const res = c.kind === 'container'
      ? verifyAuditEvidence(evidence, policy, c.limits ?? {})
      : verifyLegacyAuditLog({ entries: c.entries!, checkpoints: c.checkpoints ?? null }, policy);
    if (!res.ok) throw new Error(`usage error ${JSON.stringify(res.error)}`);
    expect(decoder.decode(canonicalAuditReport(res.value))).toBe(jcs(c.expect));
  });

  it('covers every failure code (35/35)', () => {
    const codes = new Set(doc.cases.map((c) => c.expect.failure?.code).filter((code) => code !== undefined));
    expect([...codes].sort()).toEqual([
      'anchor_chain_mismatch', 'anchor_duplicate', 'anchor_prefix_missing', 'anchor_root_mismatch', 'anchor_sequence_gap',
      'anchor_signature_invalid', 'anchor_signer_not_active', 'anchor_signer_regressed', 'anchor_signer_retired',
      'anchor_signer_revoked', 'anchor_signer_untrusted', 'anchor_time_invalid', 'body_digest_mismatch',
      'duplicate_or_out_of_order_seq', 'entry_hash_mismatch', 'evidence_empty', 'evidence_version_unsupported',
      'exporter_signature_missing', 'exporter_untrusted', 'held_checkpoint_invalid', 'history_rewritten', 'invalid_anchor_range', 'line_framing_invalid',
      'line_json_invalid', 'line_limit_exceeded', 'line_order_invalid', 'line_shape_invalid', 'line_too_long', 'manifest_count_mismatch',
      'manifest_signature_invalid', 'prev_hash_mismatch', 'purge_boundary_invalid', 'rollback_detected', 'sequence_gap',
      'tail_truncated_before_anchor',
    ]);
  });

  it('is what the generator writes', () => {
    execFileSync(process.execPath, [fileURLToPath(GENERATOR), '--check'], { stdio: 'pipe' });
  });
});
