// Offline verification of audit evidence for F16.S01.M01 (PS-126): container and bare-log reading, trust policy,
// verdict and report. Normative design: docs/protocol/AUDIT_EVIDENCE.md. 100% isomorphic: zero node: imports.
// Nothing in a report or an error repeats record content.
import { appError, err, ok, type AppError, type Result } from '@classrup/kernel';
import { canonicalizeBytes, jcs, parseStrictJson, sha256Base64url } from '../../cryptography/index.ts';
import { computeAuditEntryHash } from './audit.ts';
import {
  AUDIT_EVIDENCE_MAX_LINE_BYTES,
  AUDIT_EVIDENCE_MAX_LINES,
  AUDIT_EVIDENCE_SCHEMA,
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
  type RedactedAuditRecord,
} from './evidence-format.ts';
import { AUDIT_GENESIS_PREV_HASH, type AuditEntry, type AuditPurgeBoundary } from './types.ts';

export const AUDIT_TRUST_SCHEMA = 'classrup.security.audit_trust/v1';
export const AUDIT_REPORT_SCHEMA = 'classrup.security.audit_report/v1';
/** How long a retired signer may still publish checkpoints. */
export const AUDIT_SIGNER_OVERLAP_MS = 7 * 24 * 60 * 60 * 1000;
/** Bare logs are read as one text, so they have a size limit of their own. */
export const AUDIT_LEGACY_MAX_BYTES = 256 * 1024 * 1024;

export interface AuditCheckpointSigner {
  readonly did: string;
  readonly activeFrom?: string;
  readonly retiredAt?: string;
  readonly revoked?: true;
}

export interface AuditTrustPolicy {
  readonly schema: typeof AUDIT_TRUST_SCHEMA;
  /** Pinned key history, oldest first. */
  readonly checkpointSigners: readonly AuditCheckpointSigner[];
  readonly exporters: readonly string[];
  /** Checkpoints obtained earlier through another channel. */
  readonly heldCheckpoints: readonly AuditCheckpointStatement[];
}

export type AuditEvidenceFailureCode =
  | 'evidence_empty'
  | 'line_framing_invalid'
  | 'line_too_long'
  | 'line_limit_exceeded'
  | 'line_json_invalid'
  | 'evidence_version_unsupported'
  | 'line_shape_invalid'
  | 'line_order_invalid'
  | 'body_digest_mismatch'
  | 'manifest_count_mismatch'
  | 'exporter_signature_missing'
  | 'exporter_untrusted'
  | 'manifest_signature_invalid'
  | 'sequence_gap'
  | 'duplicate_or_out_of_order_seq'
  | 'prev_hash_mismatch'
  | 'entry_hash_mismatch'
  | 'invalid_anchor_range'
  | 'anchor_chain_mismatch'
  | 'anchor_prefix_missing'
  | 'anchor_duplicate'
  | 'anchor_sequence_gap'
  | 'anchor_signer_untrusted'
  | 'anchor_signer_revoked'
  | 'anchor_time_invalid'
  | 'anchor_signer_not_active'
  | 'anchor_signer_retired'
  | 'anchor_signer_regressed'
  | 'anchor_signature_invalid'
  | 'tail_truncated_before_anchor'
  | 'anchor_root_mismatch'
  | 'purge_boundary_invalid'
  | 'held_checkpoint_invalid'
  | 'rollback_detected'
  | 'history_rewritten';

export type AuditLimitation =
  | 'checkpoint_signer_unpinned'
  | 'exporter_unpinned'
  | 'held_checkpoint_out_of_range'
  | 'history_rewrite_undetectable'
  | 'manifest_absent'
  | 'manifest_unsigned'
  | 'no_checkpoints'
  | 'partial_range'
  | 'redacted_content_unverified'
  | 'redaction_breaks_checkpoint_binding'
  | 'residual_window'
  | 'rollback_unresolved'
  | 'starts_after_genesis';

export interface AuditEvidenceFailure {
  readonly code: AuditEvidenceFailureCode;
  readonly line: number | null;
  readonly seq: number | null;
}

export interface AuditReportCounts {
  readonly disclosed: number;
  readonly redacted: number;
  readonly checkpoints: number;
  readonly boundByCheckpoint: number;
  readonly boundByExporterOnly: number;
  readonly unbound: number;
  readonly residual: number;
}

export type AuditEvidenceFormat = 'audit_evidence/v1' | 'legacy_entries';

export interface AuditReport {
  readonly schema: typeof AUDIT_REPORT_SCHEMA;
  readonly evidenceFormat: AuditEvidenceFormat;
  readonly verdict: 'verified' | 'consistent_only' | 'failed';
  readonly assurance: 'none' | 'self_consistent' | 'signed_checkpoints' | 'externally_anchored';
  readonly failure: AuditEvidenceFailure | null;
  readonly range: { readonly seqFrom: number; readonly seqTo: number } | null;
  readonly headHash: string | null;
  readonly counts: AuditReportCounts | null;
  readonly externallyAnchoredThrough: number | null;
  readonly checkpointSigners: readonly string[];
  readonly limitations: readonly AuditLimitation[];
}

/** Callers may lower the container limits, never raise them. */
export interface AuditEvidenceLimits {
  readonly maxLines?: number;
  readonly maxLineBytes?: number;
}

const LF = 0x0a;
const CR = 0x0d;

function usageError(path: string, code: string): Result<never, AppError> {
  return err(appError('VALIDATION_FAILED', { fields: [{ path, code }] }));
}

function atLine(code: AuditEvidenceFailureCode, line: number | null): AuditEvidenceFailure {
  return { code, line, seq: null };
}

function atSeq(code: AuditEvidenceFailureCode, seq: number): AuditEvidenceFailure {
  return { code, line: null, seq };
}

// --- Trust policy (section 5) ---

function parseSigner(value: unknown): AuditCheckpointSigner | undefined {
  const m = readMembers(value, ['did'], ['activeFrom', 'retiredAt', 'revoked']);
  if (!m || !isSignerDid(m['did'])) return undefined;
  for (const key of ['activeFrom', 'retiredAt']) {
    if (Object.hasOwn(m, key) && parseAuditTime(m[key]) === undefined) return undefined;
  }
  if (Object.hasOwn(m, 'revoked') && m['revoked'] !== true) return undefined;
  return m as unknown as AuditCheckpointSigner;
}

function readPolicy(value: unknown): AuditTrustPolicy | undefined {
  const m = readMembers(value, ['schema', 'checkpointSigners', 'exporters', 'heldCheckpoints']);
  if (!m || m['schema'] !== AUDIT_TRUST_SCHEMA) return undefined;
  const { checkpointSigners: signers, exporters, heldCheckpoints: held } = m;
  if (!Array.isArray(signers) || !Array.isArray(exporters) || !Array.isArray(held)) return undefined;
  const dids = new Set<string>();
  for (const raw of signers) {
    const signer = parseSigner(raw);
    if (!signer || dids.has(signer.did)) return undefined;
    dids.add(signer.did);
  }
  if (!exporters.every(isSignerDid)) return undefined;
  if (!held.every((statement) => parseAuditCheckpointStatement(statement) !== undefined)) return undefined;
  return m as unknown as AuditTrustPolicy;
}

/** Reads a trust policy from JSON text or a parsed object. An invalid policy is a usage error, not a verdict. */
export function parseAuditTrustPolicy(input: unknown): Result<AuditTrustPolicy, AppError> {
  try {
    const policy = readPolicy(parseStrictJson(typeof input === 'string' ? input : jcs(input)));
    if (policy) return ok(policy);
  } catch {
    // The parser message can quote the input: only the code below leaves this function.
  }
  return usageError('policy', 'POLICY_INVALID');
}

interface Trust {
  readonly policy: AuditTrustPolicy;
  readonly rankByDid: ReadonlyMap<string, number>;
  readonly heldJcs: ReadonlySet<string>;
}

function prepareTrust(policy: AuditTrustPolicy): Trust {
  return {
    policy,
    rankByDid: new Map(policy.checkpointSigners.map((signer, rank) => [signer.did, rank])),
    heldJcs: new Set(policy.heldCheckpoints.map((statement) => jcs(statement))),
  };
}

interface SignerStep {
  readonly rank: number;
  readonly time: number | undefined;
}

function checkSigner(
  checkpoint: AuditCheckpointStatement,
  trust: Trust,
  previous: SignerStep | undefined,
): AuditEvidenceFailureCode | SignerStep {
  const rank = trust.rankByDid.get(checkpoint.signerDid);
  const signer = rank === undefined ? undefined : trust.policy.checkpointSigners[rank];
  if (rank === undefined || !signer) return 'anchor_signer_untrusted';
  if (signer.revoked && !trust.heldJcs.has(jcs(checkpoint))) return 'anchor_signer_revoked';

  const time = parseAuditTime(checkpoint.publishedAt);
  const activeFrom = parseAuditTime(signer.activeFrom);
  const retiredAt = parseAuditTime(signer.retiredAt);
  const changed = previous !== undefined && previous.rank !== rank;
  if (activeFrom !== undefined || retiredAt !== undefined || changed) {
    if (time === undefined) return 'anchor_time_invalid';
    if (activeFrom !== undefined && time < activeFrom) return 'anchor_signer_not_active';
    if (retiredAt !== undefined && time > retiredAt + AUDIT_SIGNER_OVERLAP_MS) return 'anchor_signer_retired';
    if (changed && rank < previous.rank) {
      // Without the earlier time a return to an older key cannot be ruled out.
      if (previous.time === undefined) return 'anchor_time_invalid';
      if (time < previous.time) return 'anchor_signer_regressed';
    }
  }
  return { rank, time };
}

// --- Hash chain and checkpoints (sections 2, 3 and 6) ---

type Records = readonly [AuditEvidenceRecord, ...AuditEvidenceRecord[]];

function isNonEmpty(records: readonly AuditEvidenceRecord[]): records is Records {
  return records.length > 0;
}

function lastOf(records: Records): AuditEvidenceRecord {
  return records.at(-1) ?? records[0];
}

/** Hash at `seq` in verified records: a record's own, or the first record's link to the one below it. */
function hashAt(records: Records, seq: number): string | undefined {
  const first = records[0].entry;
  return seq === first.seq - 1 ? first.prevHash : records[seq - first.seq]?.entry.entryHash;
}

function checkRecords(records: Records): AuditEvidenceFailure | undefined {
  const first = records[0].entry;
  let expectedSeq = first.seq;
  let prevHash = first.seq === 1 ? AUDIT_GENESIS_PREV_HASH : first.prevHash;
  for (const record of records) {
    const { seq, entryHash } = record.entry;
    if (seq !== expectedSeq) return atSeq(seq > expectedSeq ? 'sequence_gap' : 'duplicate_or_out_of_order_seq', seq);
    if (record.entry.prevHash !== prevHash) return atSeq('prev_hash_mismatch', seq);
    if (record.kind === 'entry' && computeAuditEntryHash(record.entry) !== entryHash) return atSeq('entry_hash_mismatch', seq);
    prevHash = entryHash;
    expectedSeq += 1;
  }
  return undefined;
}

function checkCheckpointLink(
  checkpoint: AuditCheckpointStatement,
  previous: AuditCheckpointStatement | undefined,
  records: Records,
): AuditEvidenceFailureCode | undefined {
  if (checkpoint.seqFrom > checkpoint.seqTo) return 'invalid_anchor_range';
  if (!previous) {
    if ((checkpoint.seqFrom === 1) !== (checkpoint.prevAnchorHash === undefined)) return 'anchor_chain_mismatch';
    return checkpoint.seqFrom > records[0].entry.seq ? 'anchor_prefix_missing' : undefined;
  }
  if (checkpoint.seqTo === previous.seqTo) return 'anchor_duplicate';
  if (checkpoint.seqFrom !== previous.seqTo + 1) return 'anchor_sequence_gap';
  return checkpoint.prevAnchorHash !== previous.rootHash ? 'anchor_chain_mismatch' : undefined;
}

function checkCheckpointRoot(checkpoint: AuditCheckpointStatement, records: Records): AuditEvidenceFailureCode | undefined {
  if (checkpoint.seqTo > lastOf(records).entry.seq) return 'tail_truncated_before_anchor';
  const root = hashAt(records, checkpoint.seqTo);
  if (root !== undefined && root !== checkpoint.rootHash) return 'anchor_root_mismatch';
  const boundary = checkpoint.purgeBoundary;
  if (!boundary) return undefined;
  if (boundary.seq >= checkpoint.seqTo) return 'purge_boundary_invalid';
  const purged = hashAt(records, boundary.seq);
  return purged !== undefined && purged !== boundary.entryHash ? 'purge_boundary_invalid' : undefined;
}

function checkCheckpoints(
  records: Records,
  checkpoints: readonly AuditCheckpointStatement[],
  trust: Trust | undefined,
): AuditEvidenceFailure | undefined {
  let previous: AuditCheckpointStatement | undefined;
  let signerStep: SignerStep | undefined;
  let boundary: AuditPurgeBoundary | undefined;
  for (const checkpoint of checkpoints) {
    const link = checkCheckpointLink(checkpoint, previous, records);
    if (link) return atSeq(link, checkpoint.seqTo);
    if (trust && trust.policy.checkpointSigners.length > 0) {
      const step = checkSigner(checkpoint, trust, signerStep);
      if (typeof step === 'string') return atSeq(step, checkpoint.seqTo);
      signerStep = step;
    }
    if (!verifyAuditCheckpointSignature(checkpoint)) return atSeq('anchor_signature_invalid', checkpoint.seqTo);
    const root = checkCheckpointRoot(checkpoint, records);
    if (root) return atSeq(root, checkpoint.seqTo);
    const stated = checkpoint.purgeBoundary;
    if (stated) {
      // Retention only ever removes more, so a later statement cannot take a boundary back or change it.
      if (boundary && (stated.seq < boundary.seq || (stated.seq === boundary.seq && stated.entryHash !== boundary.entryHash))) {
        return atSeq('purge_boundary_invalid', checkpoint.seqTo);
      }
      boundary = stated;
    }
    previous = checkpoint;
  }
  return undefined;
}

/** First chain or checkpoint failure of a log, judged without a trust policy. Used by the producer. */
export function findChainFailure(
  records: readonly AuditEvidenceRecord[],
  checkpoints: readonly AuditCheckpointStatement[],
): { readonly part: 'entries' | 'checkpoints'; readonly failure: AuditEvidenceFailure } | undefined {
  if (!isNonEmpty(records)) return undefined;
  const broken = checkRecords(records);
  if (broken) return { part: 'entries', failure: broken };
  const mismatch = checkCheckpoints(records, checkpoints, undefined);
  return mismatch ? { part: 'checkpoints', failure: mismatch } : undefined;
}

interface HeldResult {
  readonly anchoredThrough: number | null;
  readonly outOfRange: boolean;
  readonly aboveRange: boolean;
}

/**
 * Highest seq N for which every record up to N is fixed by a held checkpoint: directly, or through the content of the
 * record above it. A redaction hides that link, so records below one need a held checkpoint of their own.
 */
function anchoredPrefix(records: Records, matches: ReadonlySet<number>): number | null {
  let through: number | null = null;
  let linked = false;
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const record = records[i];
    if (!record) continue;
    linked ||= matches.has(record.entry.seq);
    through = linked ? (through ?? record.entry.seq) : null;
    if (record.kind === 'redacted') linked = false;
  }
  return through;
}

function checkHeld(records: Records, chainHeadSeq: number, trust: Trust): AuditEvidenceFailure | HeldResult {
  const lastSeq = lastOf(records).entry.seq;
  const matches = new Set<number>();
  let outOfRange = false;
  let aboveRange = false;
  for (const held of trust.policy.heldCheckpoints) {
    const listed = trust.rankByDid.size === 0 || trust.rankByDid.has(held.signerDid);
    if (!listed || !verifyAuditCheckpointSignature(held)) return atSeq('held_checkpoint_invalid', held.seqTo);
    if (held.seqTo > chainHeadSeq) return atSeq('rollback_detected', held.seqTo);
    const root = hashAt(records, held.seqTo);
    if (root === undefined) {
      outOfRange = true;
      aboveRange ||= held.seqTo > lastSeq;
      continue;
    }
    if (root !== held.rootHash) return atSeq('history_rewritten', held.seqTo);
    if (held.seqTo < records[0].entry.seq && records[0].kind === 'redacted') {
      // Anyone can write the prevHash of a redacted first record, so only disagreement means something.
      outOfRange = true;
      continue;
    }
    matches.add(held.seqTo);
  }
  return { anchoredThrough: anchoredPrefix(records, matches), outOfRange, aboveRange };
}

// --- Report (sections 4 and 7) ---

function failedReport(evidenceFormat: AuditEvidenceFormat, failure: AuditEvidenceFailure): AuditReport {
  return {
    schema: AUDIT_REPORT_SCHEMA,
    evidenceFormat,
    verdict: 'failed',
    assurance: 'none',
    failure,
    range: null,
    headHash: null,
    counts: null,
    externallyAnchoredThrough: null,
    checkpointSigners: [],
    limitations: [],
  };
}

function countRecords(
  records: Records,
  checkpoints: readonly AuditCheckpointStatement[],
  exporterPinned: boolean,
): AuditReportCounts {
  const ends = new Set(checkpoints.map((c) => c.seqTo));
  const lastEnd = checkpoints.at(-1)?.seqTo ?? 0;
  let redacted = 0;
  let boundByCheckpoint = 0;
  let residual = 0;
  let linked = false;
  // From the last record down: a checkpoint vouches for what is below it until a redaction hides the link.
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const record = records[i];
    if (!record) continue;
    if (ends.has(record.entry.seq)) linked = true;
    if (linked) boundByCheckpoint += 1;
    else if (record.entry.seq > lastEnd) residual += 1;
    if (record.kind === 'redacted') {
      redacted += 1;
      linked = false;
    }
  }
  const rest = records.length - boundByCheckpoint - residual;
  return {
    disclosed: records.length - redacted,
    redacted,
    checkpoints: checkpoints.length,
    boundByCheckpoint,
    boundByExporterOnly: exporterPinned ? rest : 0,
    unbound: exporterPinned ? 0 : rest,
    residual,
  };
}

interface Segment {
  readonly manifest: AuditEvidenceManifest | undefined;
  readonly checkpoints: readonly AuditCheckpointStatement[];
  readonly records: Records;
}

/** Steps 5 to 7 of section 6, then the report. */
function assess(segment: Segment, trust: Trust): AuditReport {
  const { manifest, checkpoints, records } = segment;
  const evidenceFormat: AuditEvidenceFormat = manifest ? 'audit_evidence/v1' : 'legacy_entries';
  const firstSeq = records[0].entry.seq;
  const last = lastOf(records).entry;
  const chainHeadSeq = manifest?.chainHeadSeq ?? last.seq;

  const broken = checkRecords(records) ?? checkCheckpoints(records, checkpoints, trust);
  if (broken) return failedReport(evidenceFormat, broken);
  const held = checkHeld(records, chainHeadSeq, trust);
  if ('code' in held) return failedReport(evidenceFormat, held);

  const { checkpointSigners, exporters } = trust.policy;
  const signed = manifest?.exporterDid !== undefined;
  const exporterPinned = signed && exporters.includes(manifest.exporterDid);
  const counts = countRecords(records, checkpoints, exporterPinned);
  const comparedInRange = checkpoints.some((c) => c.seqTo >= firstSeq);
  // Only the manifest says that the log went on after the last record, so without a pinned exporter behind it a held
  // checkpoint above that record may just as well be the trace of a cut-off tail.
  const rollbackUnresolved = held.aboveRange && !exporterPinned;
  const verified = checkpointSigners.length > 0 && comparedInRange && counts.unbound === 0 && !rollbackUnresolved;
  const anchored = verified && held.anchoredThrough !== null;

  const limitations: AuditLimitation[] = [];
  const note = (when: boolean, limitation: AuditLimitation): void => {
    if (when) limitations.push(limitation);
  };
  note(checkpoints.length > 0 && checkpointSigners.length === 0, 'checkpoint_signer_unpinned');
  note(signed && exporters.length === 0, 'exporter_unpinned');
  note(held.outOfRange, 'held_checkpoint_out_of_range');
  note(!anchored, 'history_rewrite_undetectable');
  note(!manifest, 'manifest_absent');
  note(manifest !== undefined && !signed, 'manifest_unsigned');
  note(checkpoints.length === 0, 'no_checkpoints');
  note(chainHeadSeq > last.seq, 'partial_range');
  note(counts.redacted > 0, 'redacted_content_unverified');
  note(checkpoints.length > 0 && counts.boundByExporterOnly + counts.unbound > 0, 'redaction_breaks_checkpoint_binding');
  note(counts.residual > 0, 'residual_window');
  note(rollbackUnresolved, 'rollback_unresolved');
  note(firstSeq > 1, 'starts_after_genesis');

  return {
    schema: AUDIT_REPORT_SCHEMA,
    evidenceFormat,
    verdict: verified ? 'verified' : 'consistent_only',
    assurance: anchored ? 'externally_anchored' : verified ? 'signed_checkpoints' : 'self_consistent',
    failure: null,
    range: { seqFrom: firstSeq, seqTo: last.seq },
    headHash: last.entryHash,
    counts,
    externallyAnchoredThrough: held.anchoredThrough,
    checkpointSigners: [...new Set(checkpoints.map((c) => c.signerDid))].sort(),
    limitations: limitations.sort(),
  };
}

/** The report bytes that every implementation must agree on. */
export function canonicalAuditReport(report: AuditReport): Uint8Array {
  return canonicalizeBytes(report);
}

// --- Container (sections 4 and 6, steps 1 to 4) ---

type ContainerLine =
  | AuditEvidenceManifest
  | { readonly kind: 'checkpoint'; readonly statement: AuditCheckpointStatement }
  | AuditEvidenceRecord;

function isJsonObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readLine(value: unknown): ContainerLine | undefined {
  if (!isJsonObject(value)) return undefined;
  switch (value['kind']) {
    case 'manifest':
      return parseAuditEvidenceManifest(value);
    case 'checkpoint': {
      const statement = parseAuditCheckpointStatement(readMembers(value, ['kind', 'statement'])?.['statement']);
      return statement && { kind: 'checkpoint', statement };
    }
    case 'entry': {
      const entry = parseAuditEntry(readMembers(value, ['kind', 'entry'])?.['entry']);
      return entry && { kind: 'entry', entry };
    }
    case 'redacted': {
      const entry = parseRedactedAuditRecord(readMembers(value, ['kind', 'entry'])?.['entry']);
      return entry && { kind: 'redacted', entry };
    }
    default:
      return undefined;
  }
}

function hasOtherVersion(value: unknown): boolean {
  if (!isJsonObject(value) || value['kind'] !== 'manifest') return false;
  return typeof value['schema'] === 'string' && value['schema'] !== AUDIT_EVIDENCE_SCHEMA;
}

function readContainer(bytes: Uint8Array, maxLines: number, maxLineBytes: number): AuditEvidenceFailure | Segment {
  if (bytes.length === 0) return atLine('evidence_empty', null);
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let manifest: AuditEvidenceManifest | undefined;
  const checkpoints: AuditCheckpointStatement[] = [];
  const records: AuditEvidenceRecord[] = [];
  let bodyStart = bytes.length;

  for (let start = 0, line = 1; start < bytes.length; line += 1) {
    const end = bytes.indexOf(LF, start);
    if (end < 0 || end === start) return atLine('line_framing_invalid', line);
    const raw = bytes.subarray(start, end);
    const hasBom = line === 1 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf;
    if (hasBom || raw.includes(CR)) return atLine('line_framing_invalid', line);
    if (raw.length > maxLineBytes) return atLine('line_too_long', line);
    if (line > maxLines) return atLine('line_limit_exceeded', line);
    start = end + 1;

    let value: unknown;
    try {
      value = parseStrictJson(decoder.decode(raw));
    } catch {
      return atLine('line_json_invalid', line);
    }
    if (line === 1 && hasOtherVersion(value)) return atLine('evidence_version_unsupported', line);
    const parsed = readLine(value);
    if (!parsed) return atLine('line_shape_invalid', line);

    if ((line === 1) !== (parsed.kind === 'manifest')) return atLine('line_order_invalid', line);
    if (parsed.kind === 'manifest') {
      manifest = parsed;
      bodyStart = start;
    } else if (parsed.kind === 'checkpoint') {
      if (records.length > 0) return atLine('line_order_invalid', line);
      checkpoints.push(parsed.statement);
    } else {
      records.push(parsed);
    }
  }

  if (!manifest) return atLine('line_order_invalid', 1);
  if (manifest.bodyDigest !== `sha256-${sha256Base64url(bytes.subarray(bodyStart))}`) return atLine('body_digest_mismatch', 1);
  if (!isNonEmpty(records) || !matchesManifest(manifest, checkpoints, records)) return atLine('manifest_count_mismatch', 1);
  return { manifest, checkpoints, records };
}

function matchesManifest(
  manifest: AuditEvidenceManifest,
  checkpoints: readonly AuditCheckpointStatement[],
  records: Records,
): boolean {
  const redacted = records.reduce((count, record) => count + (record.kind === 'redacted' ? 1 : 0), 0);
  const last = lastOf(records).entry;
  return (
    manifest.entryCount === records.length - redacted &&
    manifest.redactedCount === redacted &&
    manifest.checkpointCount === checkpoints.length &&
    manifest.seqFrom === records[0].entry.seq &&
    manifest.seqTo === last.seq &&
    manifest.headHash === last.entryHash &&
    manifest.chainHeadSeq >= manifest.seqTo
  );
}

function checkExporter(manifest: AuditEvidenceManifest, trust: Trust): AuditEvidenceFailure | undefined {
  const { exporters } = trust.policy;
  if (manifest.exporterDid === undefined) return exporters.length > 0 ? atLine('exporter_signature_missing', 1) : undefined;
  if (exporters.length > 0 && !exporters.includes(manifest.exporterDid)) return atLine('exporter_untrusted', 1);
  return verifyAuditManifestSignature(manifest) ? undefined : atLine('manifest_signature_invalid', 1);
}

interface Outcome {
  readonly report: AuditReport;
  readonly segment?: Segment;
}

function judgeEvidence(
  evidence: Uint8Array | string,
  policyInput: unknown,
  limits: AuditEvidenceLimits,
): Result<Outcome, AppError> {
  const maxLines = limits.maxLines ?? AUDIT_EVIDENCE_MAX_LINES;
  if (!Number.isSafeInteger(maxLines) || maxLines < 1 || maxLines > AUDIT_EVIDENCE_MAX_LINES) {
    return usageError('limits.maxLines', 'OUT_OF_RANGE');
  }
  const maxLineBytes = limits.maxLineBytes ?? AUDIT_EVIDENCE_MAX_LINE_BYTES;
  if (!Number.isSafeInteger(maxLineBytes) || maxLineBytes < 1 || maxLineBytes > AUDIT_EVIDENCE_MAX_LINE_BYTES) {
    return usageError('limits.maxLineBytes', 'OUT_OF_RANGE');
  }
  const policy = parseAuditTrustPolicy(policyInput);
  if (!policy.ok) return policy;
  // Encoding would silently replace a lone surrogate, and then other bytes than the caller's would be judged.
  if (typeof evidence === 'string' && /\p{Surrogate}/u.test(evidence)) return usageError('evidence', 'INVALID_TEXT');
  const bytes = typeof evidence === 'string' ? new TextEncoder().encode(evidence) : evidence;
  if (!(bytes instanceof Uint8Array)) return usageError('evidence', 'INVALID_TEXT');

  const trust = prepareTrust(policy.value);
  const read = readContainer(bytes, maxLines, maxLineBytes);
  if ('code' in read) return ok({ report: failedReport('audit_evidence/v1', read) });
  const untrusted = read.manifest && checkExporter(read.manifest, trust);
  if (untrusted) return ok({ report: failedReport('audit_evidence/v1', untrusted) });
  return ok({ report: assess(read, trust), segment: read });
}

/** Verifies an evidence container. `policy` is JSON text or a parsed trust policy. Errors are usage errors only. */
export function verifyAuditEvidence(
  evidence: Uint8Array | string,
  policy: unknown,
  limits: AuditEvidenceLimits = {},
): Result<AuditReport, AppError> {
  const outcome = judgeEvidence(evidence, policy, limits);
  return outcome.ok ? ok(outcome.value.report) : outcome;
}

// --- Bare logs without a container (section 6) ---

export interface LegacyAuditLog {
  /** JSON Lines, or one JSON array of entries. */
  readonly entries: Uint8Array | string;
  /** JSON array of checkpoint statements or stored checkpoint records, by rising seqTo. */
  readonly checkpoints?: Uint8Array | string | null;
}

/** Checks UTF-8 byte length of a string without allocating a full encoded copy. */
function exceedsUtf8Limit(text: string, maxBytes: number): boolean {
  if (text.length > maxBytes) return true;
  if (text.length * 3 <= maxBytes) return false;
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        return true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    } else bytes += 3;
    if (bytes > maxBytes) return true;
  }
  return false;
}

/** Text of a bare log part. Throws on anything that is not bounded, valid UTF-8. */
function readText(part: Uint8Array | string): string {
  if (typeof part === 'string') {
    if (exceedsUtf8Limit(part, AUDIT_LEGACY_MAX_BYTES)) throw new Error('Legacy audit log exceeds the size limit');
    if (/\p{Surrogate}/u.test(part)) throw new Error('Legacy audit log contains invalid Unicode');
    return part;
  }
  if (!(part instanceof Uint8Array)) throw new Error('Legacy audit log must be UTF-8 bytes or a string');
  if (part.byteLength > AUDIT_LEGACY_MAX_BYTES) throw new Error('Legacy audit log exceeds the size limit');
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(part);
}

function parseLegacyJson(text: string): unknown {
  return parseStrictJson(text, { maxRawBytes: AUDIT_LEGACY_MAX_BYTES });
}

function readLegacyValues(text: string): readonly unknown[] {
  if (/^[ \t\r\n]*\[/.test(text)) {
    const values = parseLegacyJson(text);
    if (!Array.isArray(values)) throw new Error('Expected a JSON array');
    return values;
  }
  // The line length limit belongs to the container. Entries written before it existed can be longer.
  const values: unknown[] = [];
  for (let start = 0; start < text.length;) {
    const lf = text.indexOf('\n', start);
    const end = lf < 0 ? text.length : lf;
    if (values.length >= AUDIT_EVIDENCE_MAX_LINES) throw new Error('Too many lines');
    values.push(parseLegacyJson(text.slice(start, end)));
    start = end + 1;
  }
  return values;
}

function readLegacyEntries(part: Uint8Array | string): Records | undefined {
  try {
    const values = readLegacyValues(readText(part));
    if (values.length > AUDIT_EVIDENCE_MAX_LINES) return undefined;
    const records: AuditEvidenceRecord[] = [];
    for (const value of values) {
      const entry = parseAuditEntry(value);
      if (!entry) return undefined;
      records.push({ kind: 'entry', entry });
    }
    return isNonEmpty(records) ? records : undefined;
  } catch {
    return undefined;
  }
}

function readLegacyCheckpoints(part: Uint8Array | string): readonly AuditCheckpointStatement[] | undefined {
  try {
    const values = parseLegacyJson(readText(part));
    if (!Array.isArray(values) || values.length > AUDIT_EVIDENCE_MAX_LINES) return undefined;
    const statements: AuditCheckpointStatement[] = [];
    for (const value of values) {
      const statement = parseAuditCheckpoint(value);
      if (!statement) return undefined;
      statements.push(statement);
    }
    return statements;
  } catch {
    return undefined;
  }
}

function judgeLegacyLog(log: LegacyAuditLog, policyInput: unknown): Result<Outcome, AppError> {
  const policy = parseAuditTrustPolicy(policyInput);
  if (!policy.ok) return policy;
  const records = readLegacyEntries(log.entries);
  if (!records) return usageError('entries', 'INVALID_ENTRIES');
  const checkpoints = log.checkpoints === undefined || log.checkpoints === null ? [] : readLegacyCheckpoints(log.checkpoints);
  if (!checkpoints) return usageError('checkpoints', 'INVALID_CHECKPOINTS');
  const segment: Segment = { manifest: undefined, checkpoints, records };
  return ok({ report: assess(segment, prepareTrust(policy.value)), segment });
}

/** Verifies entries exported before the evidence container existed. Unreadable input is a usage error. */
export function verifyLegacyAuditLog(log: LegacyAuditLog, policy: unknown): Result<AuditReport, AppError> {
  const outcome = judgeLegacyLog(log, policy);
  return outcome.ok ? ok(outcome.value.report) : outcome;
}

export type AuditSegmentSource =
  | { readonly format: 'audit_evidence/v1'; readonly evidence: Uint8Array | string }
  | ({ readonly format: 'legacy_entries' } & LegacyAuditLog);

export interface ImportedAuditSegment {
  readonly report: AuditReport;
  readonly manifest: AuditEvidenceManifest | null;
  readonly entries: readonly AuditEntry[];
  readonly redacted: readonly RedactedAuditRecord[];
  readonly checkpoints: readonly AuditCheckpointStatement[];
}

/**
 * Verifies evidence and returns its content as a segment of its own. It stores nothing: imported records are never
 * merged into the live chain. Read `report.verdict` before relying on the content; only `failed` is refused.
 */
export function importAuditSegment(source: AuditSegmentSource, policy: unknown): Result<ImportedAuditSegment, AppError> {
  const outcome = source.format === 'audit_evidence/v1' ? judgeEvidence(source.evidence, policy, {}) : judgeLegacyLog(source, policy);
  if (!outcome.ok) return outcome;
  const { report, segment } = outcome.value;
  if (report.failure || !segment) return usageError('evidence', (report.failure?.code ?? 'NO_SEGMENT').toUpperCase());
  const entries: AuditEntry[] = [];
  const redacted: RedactedAuditRecord[] = [];
  for (const record of segment.records) {
    if (record.kind === 'entry') entries.push(record.entry);
    else redacted.push(record.entry);
  }
  return ok({ report, manifest: segment.manifest ?? null, entries, redacted, checkpoints: segment.checkpoints });
}
