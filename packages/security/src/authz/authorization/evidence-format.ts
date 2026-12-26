// Shared portable audit evidence container types, limits, parsers, and signature verification helpers
// for F16.S01.M01 (PS-126). Normative design: docs/protocol/AUDIT_EVIDENCE.md. 100% isomorphic: zero node: imports.
import {
  canonicalizeBytes,
  decodeBase64url,
  ed25519VerifyStrict,
  publicKeyFromDid,
} from '../../cryptography/index.ts';
import { AUDIT_OUTCOMES, type AuditEntry, type AuditPurgeBoundary } from './types.ts';

export const AUDIT_CHECKPOINT_SCHEMA = 'classrup.security.audit_anchor/v1';
export const AUDIT_EVIDENCE_SCHEMA = 'classrup.security.audit_evidence/v1';
export const AUDIT_EVIDENCE_MAX_LINE_BYTES = 65_536;
export const AUDIT_EVIDENCE_MAX_LINES = 2_000_000;
export const AUDIT_EVIDENCE_SOURCES = ['relay', 'vault'] as const;
export type AuditEvidenceSource = (typeof AUDIT_EVIDENCE_SOURCES)[number];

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

export function isIntegerFrom(min: number, value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= min;
}

export function isTextOf(min: number, max: number, value: unknown): value is string {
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
