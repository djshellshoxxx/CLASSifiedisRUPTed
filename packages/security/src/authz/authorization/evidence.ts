// Portable, redaction-aware audit evidence for F16.S01.M01 (PS-126): container types, limits, record and checkpoint
// parsing, and the producer. Normative design: docs/protocol/AUDIT_EVIDENCE.md. 100% isomorphic: zero node: imports.
// evidence-verify.ts and this file use each other's functions, only at call time, never while a module loads.
import { appError, err, ok, type AppError, type Result } from '@classrup/kernel';
import {
  canonicalizeBytes,
  decodeBase64url,
  didFromPublicKey,
  ed25519GetPublicKey,
  ed25519Sign,
  ed25519VerifyStrict,
  encodeBase64url,
  publicKeyFromDid,
  sha256Base64url,
} from '../../cryptography/index.ts';
import { UNSIGNED_LOCAL_ANCHOR_SIGNATURE, type AuditSigner } from './audit.ts';
import { findChainFailure, verifyAuditEvidence } from './evidence-verify.ts';
import { AUDIT_OUTCOMES, type AuditAnchor, type AuditEntry } from './types.ts';

export const AUDIT_CHECKPOINT_SCHEMA = 'classrup.security.audit_anchor/v1';
export const AUDIT_EVIDENCE_SCHEMA = 'classrup.security.audit_evidence/v1';
export const AUDIT_EVIDENCE_MAX_LINE_BYTES = 65_536;
export const AUDIT_EVIDENCE_MAX_LINES = 2_000_000;
export const AUDIT_EVIDENCE_SOURCES = ['relay', 'vault'] as const;
export type AuditEvidenceSource = (typeof AUDIT_EVIDENCE_SOURCES)[number];

/** The highest entry that retention removed before the checkpoint was signed. */
export interface AuditPurgeBoundary {
  readonly seq: number;
  readonly entryHash: string;
}

/** Signed checkpoint, also called audit anchor (section 3). */
export interface AuditCheckpointStatement {
  readonly schema: typeof AUDIT_CHECKPOINT_SCHEMA;
  readonly id: string;
  readonly seqFrom: number;
  readonly seqTo: number;
  readonly rootHash: string;
  readonly prevAnchorHash?: string;
  readonly purgeBoundary?: AuditPurgeBoundary;
  readonly publishedAt: string;
  readonly signerDid: string;
  readonly signature: string;
}

/** All that evidence shows of a redacted record. */
export interface RedactedAuditRecord {
  readonly seq: number;
  readonly prevHash: string;
  readonly entryHash: string;
}

export type AuditEvidenceRecord =
  | { readonly kind: 'entry'; readonly entry: AuditEntry }
  | { readonly kind: 'redacted'; readonly entry: RedactedAuditRecord };

export interface AuditEvidenceManifest {
  readonly kind: 'manifest';
  readonly schema: typeof AUDIT_EVIDENCE_SCHEMA;
  readonly evidenceId: string;
  readonly createdAt: string;
  readonly source: AuditEvidenceSource;
  readonly authorizationRef: string;
  readonly seqFrom: number;
  readonly seqTo: number;
  readonly chainHeadSeq: number;
  readonly headHash: string;
  readonly entryCount: number;
  readonly redactedCount: number;
  readonly checkpointCount: number;
  readonly bodyDigest: string;
  readonly exporterDid?: string;
  readonly signature?: string;
}

const HASH_RE = /^[0-9a-f]{64}$/;
const BODY_DIGEST_RE = /^sha256-[A-Za-z0-9_-]{43}$/;
const TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

const ENTRY_REQUIRED = [
  'id', 'seq', 'occurredAt', 'recordedAt', 'actorKey', 'capability', 'outcome', 'coalescedCount', 'prevHash', 'entryHash',
] as const;
const ENTRY_OPTIONAL = ['resourceType', 'resourceId', 'errorCode', 'reason', 'tenantId', 'idempotencyKeyHash'] as const;
const REDACTED_REQUIRED = ['seq', 'prevHash', 'entryHash'] as const;
const CHECKPOINT_REQUIRED = ['schema', 'id', 'seqFrom', 'seqTo', 'rootHash', 'publishedAt', 'signerDid', 'signature'] as const;
const CHECKPOINT_OPTIONAL = ['prevAnchorHash', 'purgeBoundary'] as const;
const MANIFEST_REQUIRED = [
  'kind', 'schema', 'evidenceId', 'createdAt', 'source', 'authorizationRef', 'seqFrom', 'seqTo', 'chainHeadSeq', 'headHash',
  'entryCount', 'redactedCount', 'checkpointCount', 'bodyDigest',
] as const;
const MANIFEST_OPTIONAL = ['exporterDid', 'signature'] as const;

export type JsonMembers = Readonly<Record<string, unknown>>;

/** The value as a JSON object with every required member and no unknown one, else undefined. */
export function readMembers(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): JsonMembers | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  if (!required.every((key) => Object.hasOwn(value, key))) return undefined;
  if (!Object.keys(value).every((key) => required.includes(key) || optional.includes(key))) return undefined;
  return value as JsonMembers;
}

function isIntegerFrom(min: number, value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= min;
}

function isTextOf(min: number, max: number, value: unknown): value is string {
  return typeof value === 'string' && value.length >= min && value.length <= max;
}

function isHash(value: unknown): value is string {
  return typeof value === 'string' && HASH_RE.test(value);
}

/** Whether the value is a did:key that the shared codec reads as an Ed25519 key. */
export function isSignerDid(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    publicKeyFromDid(value);
    return true;
  } catch {
    return false;
  }
}

/** Milliseconds of a `YYYY-MM-DDTHH:MM:SS[.mmm]Z` time with real calendar values, else undefined. */
export function parseAuditTime(value: unknown): number | undefined {
  if (typeof value !== 'string' || !TIME_RE.test(value)) return undefined;
  const full = value.length === 20 ? `${value.slice(0, 19)}.000Z` : value;
  const ms = Date.parse(full);
  // The round trip rejects values the engine normalizes, such as 30 February or hour 24.
  return Number.isFinite(ms) && new Date(ms).toISOString() === full ? ms : undefined;
}

export function parseAuditEntry(value: unknown): AuditEntry | undefined {
  const m = readMembers(value, ENTRY_REQUIRED, ENTRY_OPTIONAL);
  if (!m) return undefined;
  const valid =
    isIntegerFrom(1, m['seq']) &&
    isIntegerFrom(1, m['coalescedCount']) &&
    isHash(m['actorKey']) &&
    isHash(m['prevHash']) &&
    isHash(m['entryHash']) &&
    (AUDIT_OUTCOMES as readonly unknown[]).includes(m['outcome']) &&
    (['id', 'occurredAt', 'recordedAt', 'capability'] as const).every((key) => typeof m[key] === 'string' && m[key] !== '') &&
    ENTRY_OPTIONAL.every((key) => !Object.hasOwn(m, key) || typeof m[key] === 'string');
  return valid ? (m as unknown as AuditEntry) : undefined;
}

export function parseRedactedAuditRecord(value: unknown): RedactedAuditRecord | undefined {
  const m = readMembers(value, REDACTED_REQUIRED);
  return m && isIntegerFrom(1, m['seq']) && isHash(m['prevHash']) && isHash(m['entryHash'])
    ? (m as unknown as RedactedAuditRecord)
    : undefined;
}

function isPurgeBoundary(value: unknown): value is AuditPurgeBoundary {
  const m = readMembers(value, ['seq', 'entryHash']);
  return m !== undefined && isIntegerFrom(1, m['seq']) && isHash(m['entryHash']);
}

export function parseAuditCheckpointStatement(value: unknown): AuditCheckpointStatement | undefined {
  const m = readMembers(value, CHECKPOINT_REQUIRED, CHECKPOINT_OPTIONAL);
  if (!m) return undefined;
  const valid =
    m['schema'] === AUDIT_CHECKPOINT_SCHEMA &&
    isTextOf(8, 128, m['id']) &&
    isIntegerFrom(1, m['seqFrom']) &&
    isIntegerFrom(1, m['seqTo']) &&
    isHash(m['rootHash']) &&
    (!Object.hasOwn(m, 'prevAnchorHash') || isHash(m['prevAnchorHash'])) &&
    (!Object.hasOwn(m, 'purgeBoundary') || isPurgeBoundary(m['purgeBoundary'])) &&
    isTextOf(20, 40, m['publishedAt']) &&
    isSignerDid(m['signerDid']) &&
    isTextOf(32, 256, m['signature']);
  return valid ? (m as unknown as AuditCheckpointStatement) : undefined;
}

/** Reads a statement, or a stored record (`statementId` instead of `schema`) as the statement that was signed. */
export function parseAuditCheckpoint(value: unknown): AuditCheckpointStatement | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  if (Object.hasOwn(value, 'schema') || !Object.hasOwn(value, 'statementId')) return parseAuditCheckpointStatement(value);
  const { statementId, id: _storageId, ...rest } = value as JsonMembers;
  return parseAuditCheckpointStatement({ ...rest, schema: AUDIT_CHECKPOINT_SCHEMA, id: statementId });
}

export function parseAuditEvidenceManifest(value: unknown): AuditEvidenceManifest | undefined {
  const m = readMembers(value, MANIFEST_REQUIRED, MANIFEST_OPTIONAL);
  if (!m) return undefined;
  const signed = Object.hasOwn(m, 'signature');
  const valid =
    m['kind'] === 'manifest' &&
    m['schema'] === AUDIT_EVIDENCE_SCHEMA &&
    isTextOf(8, 128, m['evidenceId']) &&
    isTextOf(20, 40, m['createdAt']) &&
    (AUDIT_EVIDENCE_SOURCES as readonly unknown[]).includes(m['source']) &&
    isTextOf(1, 128, m['authorizationRef']) &&
    isIntegerFrom(1, m['seqFrom']) &&
    isIntegerFrom(1, m['seqTo']) &&
    isIntegerFrom(1, m['chainHeadSeq']) &&
    isHash(m['headHash']) &&
    isIntegerFrom(0, m['entryCount']) &&
    isIntegerFrom(0, m['redactedCount']) &&
    isIntegerFrom(0, m['checkpointCount']) &&
    typeof m['bodyDigest'] === 'string' &&
    BODY_DIGEST_RE.test(m['bodyDigest']) &&
    signed === Object.hasOwn(m, 'exporterDid') &&
    (!signed || (isSignerDid(m['exporterDid']) && isTextOf(32, 256, m['signature'])));
  return valid ? (m as unknown as AuditEvidenceManifest) : undefined;
}

function omitSignature(value: object): object {
  const { signature: _signature, ...payload } = value as JsonMembers;
  return payload;
}

function verifySignature(did: string, signature: string, payload: object): boolean {
  try {
    return ed25519VerifyStrict(decodeBase64url(signature, 64), canonicalizeBytes(payload), publicKeyFromDid(did));
  } catch {
    return false;
  }
}

/** JCS of every member but `signature`: without `purgeBoundary` these are the bytes signed before that member existed. */
export function computeAuditCheckpointSigningBytes(statement: Omit<AuditCheckpointStatement, 'signature'>): Uint8Array {
  return canonicalizeBytes(omitSignature(statement));
}

export function verifyAuditCheckpointSignature(statement: AuditCheckpointStatement): boolean {
  return verifySignature(statement.signerDid, statement.signature, omitSignature(statement));
}

export function verifyAuditManifestSignature(manifest: AuditEvidenceManifest): boolean {
  const { signature, exporterDid } = manifest;
  if (signature === undefined || exporterDid === undefined) return false;
  return verifySignature(exporterDid, signature, omitSignature(manifest));
}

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
