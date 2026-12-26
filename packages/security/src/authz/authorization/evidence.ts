// Portable, redaction-aware audit evidence producer for F16.S01.M01 (PS-126).
// Shared container types, limits, record/checkpoint parsers, and signature verification live in ./evidence-format.ts.
// Normative design: docs/protocol/AUDIT_EVIDENCE.md. 100% isomorphic: zero node: imports.
import { appError, err, ok, type AppError, type Result } from '@classrup/kernel';
import {
  canonicalizeBytes,
  didFromPublicKey,
  ed25519GetPublicKey,
  ed25519Sign,
  encodeBase64url,
  sha256Base64url,
} from '../../cryptography/index.ts';
import { UNSIGNED_LOCAL_ANCHOR_SIGNATURE, type AuditSigner } from './audit.ts';
import {
  AUDIT_CHECKPOINT_SCHEMA,
  AUDIT_EVIDENCE_MAX_LINE_BYTES,
  AUDIT_EVIDENCE_MAX_LINES,
  AUDIT_EVIDENCE_SCHEMA,
  AUDIT_EVIDENCE_SOURCES,
  computeAuditCheckpointSigningBytes,
  isIntegerFrom,
  isSignerDid,
  isTextOf,
  parseAuditCheckpoint,
  parseAuditCheckpointStatement,
  parseAuditEntry,
  parseAuditEvidenceManifest,
  parseAuditTime,
  parseRedactedAuditRecord,
  readMembers,
  verifyAuditCheckpointSignature,
  verifyAuditManifestSignature,
  type AuditCheckpointStatement,
  type AuditEvidenceManifest,
  type AuditEvidenceRecord,
  type AuditEvidenceSource,
  type JsonMembers,
  type RedactedAuditRecord,
} from './evidence-format.ts';
import { findChainFailure, verifyAuditEvidence } from './evidence-verify.ts';
import type { AuditAnchor, AuditEntry } from './types.ts';

export {
  AUDIT_CHECKPOINT_SCHEMA,
  AUDIT_EVIDENCE_MAX_LINE_BYTES,
  AUDIT_EVIDENCE_MAX_LINES,
  AUDIT_EVIDENCE_SCHEMA,
  AUDIT_EVIDENCE_SOURCES,
  computeAuditCheckpointSigningBytes,
  isSignerDid,
  parseAuditCheckpoint,
  parseAuditCheckpointStatement,
  parseAuditEntry,
  parseAuditEvidenceManifest,
  parseAuditTime,
  parseRedactedAuditRecord,
  readMembers,
  verifyAuditCheckpointSignature,
  verifyAuditManifestSignature,
  type AuditCheckpointStatement,
  type AuditEvidenceManifest,
  type AuditEvidenceRecord,
  type AuditEvidenceSource,
  type JsonMembers,
  type RedactedAuditRecord,
};

export type AuditDisclosure =
  | { readonly mode: 'all' }
  /** Every record whose seq is not listed is redacted. */
  | { readonly mode: 'select'; readonly seqs: readonly number[] };

export interface BuildAuditEvidenceInput {
  /** The records to export, disclosed and redacted, by rising seq without a gap. */
  readonly entries: readonly AuditEntry[];
  /** Checkpoints to include, by rising seqTo; none may end after the last record. */
  readonly checkpoints: readonly (AuditCheckpointStatement | AuditAnchor)[];
  /** Export without any checkpoint. The only way to export a log whose checkpoints are unsigned placeholders. */
  readonly omitCheckpoints?: boolean;
  readonly source: AuditEvidenceSource;
  readonly evidenceId: string;
  readonly createdAt: string;
  /** Opaque reference to the decision that allowed this export. */
  readonly authorizationRef: string;
  /** Last seq of the source log at export time, so that a partial export says that it is one. */
  readonly chainHeadSeq: number;
  /** There is no default: the caller states what is disclosed. */
  readonly disclosure: AuditDisclosure;
  /** Without an exporter key the manifest is unsigned. */
  readonly exporter?: AuditSigner;
}

export interface BuiltAuditEvidence {
  readonly bytes: Uint8Array;
  readonly manifest: AuditEvidenceManifest;
}

function refuse(path: string, code: string, seq?: number | null): Result<never, AppError> {
  return err(
    appError('VALIDATION_FAILED', {
      fields: [{ path, code }],
      ...(typeof seq === 'number' ? { params: { seq } } : {}),
    }),
  );
}

function presentMembers(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).filter(([, member]) => member !== undefined));
}

function encodeLine(value: unknown): Uint8Array | undefined {
  try {
    return canonicalizeBytes(value);
  } catch {
    return undefined;
  }
}

function joinLines(lines: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(lines.reduce((size, line) => size + line.length + 1, 0));
  let at = 0;
  for (const line of lines) {
    out.set(line, at);
    at += line.length;
    out[at] = 0x0a;
    at += 1;
  }
  return out;
}

function readDisclosure(
  disclosure: AuditDisclosure | undefined,
  first: number,
  last: number,
): Result<ReadonlySet<number> | 'all', AppError> {
  if (disclosure?.mode === 'all') return ok('all');
  if (disclosure?.mode !== 'select') return refuse('disclosure', 'DISCLOSURE_REQUIRED');
  if (!Array.isArray(disclosure.seqs)) return refuse('disclosure.seqs', 'DISCLOSURE_REQUIRED');
  const seqs = new Set<number>();
  for (const seq of disclosure.seqs as readonly number[]) {
    if (!isIntegerFrom(first, seq) || seq > last) return refuse('disclosure.seqs', 'SEQ_NOT_IN_RANGE');
    if (seqs.has(seq)) return refuse('disclosure.seqs', 'DUPLICATE_SEQ');
    seqs.add(seq);
  }
  return ok(seqs);
}

function readCheckpoints(input: BuildAuditEvidenceInput): Result<readonly AuditCheckpointStatement[], AppError> {
  if (input.omitCheckpoints === true) return ok([]);
  if (!Array.isArray(input.checkpoints)) return refuse('checkpoints', 'INVALID_CHECKPOINT');
  const out: AuditCheckpointStatement[] = [];
  for (const raw of input.checkpoints as readonly unknown[]) {
    const value = presentMembers(raw);
    if ((value as JsonMembers | null | undefined)?.['signature'] === UNSIGNED_LOCAL_ANCHOR_SIGNATURE) {
      return refuse('checkpoints', 'UNSIGNED_CHECKPOINT');
    }
    const statement = parseAuditCheckpoint(value);
    if (!statement) return refuse('checkpoints', 'INVALID_CHECKPOINT');
    out.push(statement);
  }
  return ok(out);
}

function readExporterDid(exporter: AuditSigner | undefined): Result<string | undefined, AppError> {
  if (exporter === undefined) return ok(undefined);
  try {
    const did = didFromPublicKey(ed25519GetPublicKey(exporter.privateKey));
    return did === exporter.signerDid ? ok(did) : refuse('exporter', 'KEY_MISMATCH');
  } catch {
    return refuse('exporter', 'INVALID_KEY');
  }
}

/**
 * Builds an evidence container (section 4). The whole chain and every checkpoint signature are verified before anything
 * is redacted, and the finished container must verify. Equal input gives equal bytes.
 */
export function buildAuditEvidence(input: BuildAuditEvidenceInput): Result<BuiltAuditEvidence, AppError> {
  if (!isTextOf(1, 128, input.authorizationRef)) return refuse('authorizationRef', 'AUTHORIZATION_REF_REQUIRED');
  if (!isTextOf(8, 128, input.evidenceId)) return refuse('evidenceId', 'OUT_OF_RANGE');
  if (parseAuditTime(input.createdAt) === undefined) return refuse('createdAt', 'INVALID_TIME');
  if (!AUDIT_EVIDENCE_SOURCES.includes(input.source)) return refuse('source', 'INVALID_SOURCE');

  if (!Array.isArray(input.entries)) return refuse('entries', 'INVALID_ENTRY');
  const entries: AuditEntry[] = [];
  for (const raw of input.entries as readonly unknown[]) {
    const entry = parseAuditEntry(presentMembers(raw));
    if (!entry) return refuse('entries', 'INVALID_ENTRY');
    entries.push(entry);
  }
  const first = entries[0];
  const last = entries.at(-1);
  if (!first || !last) return refuse('entries', 'NO_RECORDS');

  const checkpoints = readCheckpoints(input);
  if (!checkpoints.ok) return checkpoints;
  if (1 + checkpoints.value.length + entries.length > AUDIT_EVIDENCE_MAX_LINES) return refuse('entries', 'LINE_LIMIT_EXCEEDED');

  const broken = findChainFailure(entries.map((entry) => ({ kind: 'entry', entry })), checkpoints.value);
  if (broken) return refuse(broken.part, broken.failure.code.toUpperCase(), broken.failure.seq);
  if (!isIntegerFrom(last.seq, input.chainHeadSeq)) return refuse('chainHeadSeq', 'OUT_OF_RANGE');

  const disclosed = readDisclosure(input.disclosure, first.seq, last.seq);
  if (!disclosed.ok) return disclosed;
  const exporterDid = readExporterDid(input.exporter);
  if (!exporterDid.ok) return exporterDid;

  const bodyLines: Uint8Array[] = [];
  for (const statement of checkpoints.value) {
    const line = encodeLine({ kind: 'checkpoint', statement });
    if (!line) return refuse('checkpoints', 'NOT_CANONICAL', statement.seqTo);
    bodyLines.push(line);
  }
  let redactedCount = 0;
  for (const entry of entries) {
    const show = disclosed.value === 'all' || disclosed.value.has(entry.seq);
    if (!show) redactedCount += 1;
    const { seq, prevHash, entryHash } = entry;
    const line = encodeLine(show ? { kind: 'entry', entry } : { kind: 'redacted', entry: { seq, prevHash, entryHash } });
    if (!line) return refuse('entries', 'NOT_CANONICAL', seq);
    if (line.length > AUDIT_EVIDENCE_MAX_LINE_BYTES) return refuse('entries', 'LINE_TOO_LONG', seq);
    bodyLines.push(line);
  }

  const body = joinLines(bodyLines);
  const unsigned = {
    kind: 'manifest' as const,
    schema: AUDIT_EVIDENCE_SCHEMA,
    evidenceId: input.evidenceId,
    createdAt: input.createdAt,
    source: input.source,
    authorizationRef: input.authorizationRef,
    seqFrom: first.seq,
    seqTo: last.seq,
    chainHeadSeq: input.chainHeadSeq,
    headHash: last.entryHash,
    entryCount: entries.length - redactedCount,
    redactedCount,
    checkpointCount: checkpoints.value.length,
    bodyDigest: `sha256-${sha256Base64url(body)}`,
    ...(exporterDid.value !== undefined ? { exporterDid: exporterDid.value } : {}),
  } satisfies AuditEvidenceManifest;
  const signingBytes = encodeLine(unsigned);
  if (!signingBytes) return refuse('manifest', 'NOT_CANONICAL');
  const manifest: AuditEvidenceManifest = input.exporter
    ? { ...unsigned, signature: encodeBase64url(ed25519Sign(signingBytes, input.exporter.privateKey)) }
    : unsigned;

  const head = joinLines([canonicalizeBytes(manifest)]);
  const bytes = new Uint8Array(head.length + body.length);
  bytes.set(head, 0);
  bytes.set(body, head.length);

  const check = verifyAuditEvidence(bytes, {
    schema: 'classrup.security.audit_trust/v1',
    checkpointSigners: [],
    exporters: exporterDid.value !== undefined ? [exporterDid.value] : [],
    heldCheckpoints: [],
  });
  if (!check.ok) return check;
  if (check.value.failure) return refuse('evidence', check.value.failure.code.toUpperCase(), check.value.failure.seq);
  return ok({ bytes, manifest });
}
