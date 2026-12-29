// F10.S01.M03 Export Bundle Importer (CTR-IOX-001:IOX-2):
// Strict JSONL line-by-line parser & validator, manifest signature verification callback,
// per-section digest verification, multi-part set linkage verification, duplicate/conflict
// dry-run preview (privacy.import.preview), and atomic all-or-nothing commit (privacy.import.commit).
import {
  appError,
  canonicalJson,
  err,
  isTimestamp,
  ok,
  sha256Hex,
  type AppError,
  type Result,
} from '@classrup/kernel';
import { exportErrors } from './registry.ts';

export const IMPORT_PREVIEW_TTL_MS = 30 * 60_000;
export const IMPORT_MAX_PARTS = 8;

const HEX_64_RE = /^[0-9a-f]{64}$/;
const SCHEMA_MAJOR_RE = /^(.+)\/v([1-9]\d*)$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface ExportBundlePartInfo {
  readonly setId: string;
  readonly index: number;
  readonly total: number;
  readonly mediaFrom?: string;
  readonly mediaTo?: string;
  readonly part1ManifestSha256?: string;
}

export interface ParsedExportManifest {
  readonly format: 'classrup-export/v1';
  readonly exportedAt: string;
  readonly accountId: string;
  readonly did: string;
  readonly modules: readonly string[];
  readonly counts: Readonly<Record<string, number>>;
  readonly sha256: Readonly<Record<string, string>>;
  readonly sectionExportedAt: Readonly<Record<string, string>>;
  readonly part?: ExportBundlePartInfo;
}

export interface BundleRecordLine {
  readonly schema: string;
  readonly record: unknown;
  readonly rawLine: string;
}

export interface BundleDeviceKey {
  readonly did: string;
  readonly publicKey: string;
}

export interface ParsedExportBundle {
  readonly manifest: ParsedExportManifest;
  readonly signature: string;
  readonly manifestRawLine: string;
  readonly manifestDigest: string;
  readonly sections: ReadonlyMap<string, readonly BundleRecordLine[]>;
  readonly deviceKeys: readonly BundleDeviceKey[];
}

export type BundleHandleInput =
  | string
  | {
      readonly id?: string;
      text(): string | Promise<string>;
    };

export interface ManifestSignatureVerifier {
  /**
   * Verifies the manifest signature over canonical JSON bytes of the manifest (without signature/sig)
   * against the bundle's `did` and any `identity.device_keys` records contained in the bundle.
   */
  verify(input: {
    readonly manifestBytes: Uint8Array;
    readonly signature: string;
    readonly did: string;
    readonly deviceKeys: readonly BundleDeviceKey[];
  }): boolean | Promise<boolean>;
}

export interface ImportConflict {
  readonly key?: string;
  readonly id?: string;
  readonly schema?: string;
  readonly reason: string;
}

export interface ImportSkippedInvalid {
  readonly key?: string;
  readonly reason: string;
}

export interface ImportSectionResult {
  readonly imported: number;
  readonly skippedIdentical: number;
  readonly conflicts: readonly ImportConflict[];
  readonly skippedInvalid?: readonly ImportSkippedInvalid[];
}

export interface ImportSectionContext {
  readonly dryRun: boolean;
  readonly ownerDid: string;
  readonly tenantId: string;
}

export interface ImportSectionPort {
  readonly name: string;
  readonly moduleId: string;
  /** Supported schema IDs (current major; previous major v(N-1) also accepted per IOX-2). */
  readonly schemas: readonly string[];
  /** Optional custom detector for foreign P2+ records (counted as rejectedForeign and never written). */
  readonly isForeignRecord?: (schema: string, record: Record<string, unknown>, ownerDid: string) => boolean;
  importLines(
    lines: AsyncIterable<{ readonly schema: string; readonly record: unknown }>,
    ctx: ImportSectionContext,
  ): Promise<ImportSectionResult>;
  /** Optional rollback hook called in reverse order if a later section fails during atomic commit. */
  rollback?(ctx: ImportSectionContext): void | Promise<void>;
}

/** Inverted-registration guard implemented by F10.S01.M04 over privacy.deletion.ledger_check. */
export interface ImportGuardPort {
  check(did: string):
    | { readonly deleted: boolean; readonly ledgerUntil?: string }
    | Promise<{ readonly deleted: boolean; readonly ledgerUntil?: string }>;
}

export interface ImportPreviewSectionReport {
  readonly name: string;
  readonly moduleId: string;
  readonly records: number;
  readonly identical: number;
  readonly conflicts: number;
  readonly rejectedForeign: number;
  readonly unknownSchema: number;
}

export interface ImportPreviewReport {
  readonly previewId: string;
  readonly did: string;
  readonly manifestVerified: boolean;
  readonly parts: number;
  readonly sections: readonly ImportPreviewSectionReport[];
}

export interface ImportCommitSectionReport {
  readonly name: string;
  readonly imported: number;
  readonly skippedIdentical: number;
  readonly conflicts: number;
}

export interface ImportCommitReport {
  readonly previewId: string;
  readonly imported: number;
  readonly skippedIdentical: number;
  readonly conflicts: number;
  readonly sections: readonly ImportCommitSectionReport[];
}

const validation = (path: string, code: string): AppError =>
  appError('VALIDATION_FAILED', { fields: [{ path, code }] });

const sigInvalid = (reason: string): AppError =>
  exportErrors.make('PRIVACY_IMPORT_SIGNATURE_INVALID', { params: { reason } });

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasForbiddenKeys(obj: Record<string, unknown>): boolean {
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_KEYS.has(key)) return true;
  }
  return false;
}

function parseSchemaMajor(schema: string): { readonly prefix: string; readonly major: number } | undefined {
  const m = SCHEMA_MAJOR_RE.exec(schema);
  if (!m) return undefined;
  return { prefix: m[1]!, major: Number(m[2]!) };
}

function parsePartObject(raw: unknown): Result<ExportBundlePartInfo, AppError> {
  if (!isPlainRecord(raw) || hasForbiddenKeys(raw)) {
    return err(validation('manifest.part', 'INVALID_PART'));
  }
  const setId = raw['setId'];
  const index = raw['index'];
  const total = raw['total'];
  const mediaFrom = raw['mediaFrom'];
  const mediaTo = raw['mediaTo'];
  const part1Hash = raw['part1ManifestSha256'];
  if (typeof setId !== 'string' || setId.length === 0 || setId.length > 128) {
    return err(validation('manifest.part.setId', 'INVALID_SET_ID'));
  }
  if (typeof total !== 'number' || !Number.isInteger(total) || total < 1 || total > IMPORT_MAX_PARTS) {
    return err(validation('manifest.part.total', 'INVALID_PART_TOTAL'));
  }
  if (typeof index !== 'number' || !Number.isInteger(index) || index < 1 || index > total) {
    return err(validation('manifest.part.index', 'INVALID_PART_INDEX'));
  }
  if (mediaFrom !== undefined && (typeof mediaFrom !== 'string' || mediaFrom.length > 32)) {
    return err(validation('manifest.part.mediaFrom', 'INVALID_DATE'));
  }
  if (mediaTo !== undefined && (typeof mediaTo !== 'string' || mediaTo.length > 32)) {
    return err(validation('manifest.part.mediaTo', 'INVALID_DATE'));
  }
  if (part1Hash !== undefined && (typeof part1Hash !== 'string' || !HEX_64_RE.test(part1Hash))) {
    return err(sigInvalid('invalid_part1_manifest_hash'));
  }
  return ok({
    setId,
    index,
    total,
    ...(mediaFrom !== undefined ? { mediaFrom } : {}),
    ...(mediaTo !== undefined ? { mediaTo } : {}),
    ...(part1Hash !== undefined ? { part1ManifestSha256: part1Hash } : {}),
  });
}

function parseManifestLine(rawLine: string): Result<{
  readonly manifest: ParsedExportManifest;
  readonly signature: string;
}, AppError> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawLine);
  } catch {
    return err(validation('manifest', 'INVALID_JSON'));
  }
  if (!isPlainRecord(parsed) || hasForbiddenKeys(parsed)) {
    return err(validation('manifest', 'INVALID_OBJECT'));
  }
  if (parsed['format'] !== 'classrup-export/v1') {
    return err(validation('manifest.format', 'UNSUPPORTED_EXPORT_FORMAT'));
  }

  const sigVal = typeof parsed['signature'] === 'string'
    ? parsed['signature']
    : typeof parsed['sig'] === 'string'
      ? parsed['sig']
      : undefined;
  if (!sigVal || sigVal.length === 0) {
    return err(sigInvalid('missing_signature'));
  }

  const exportedAt = parsed['exportedAt'];
  const accountId = parsed['accountId'];
  const did = parsed['did'];
  const modules = parsed['modules'];
  const countsRaw = parsed['counts'];
  const hashesRaw = parsed['sha256'];
  const sectionExportedAtRaw = parsed['sectionExportedAt'];

  if (typeof exportedAt !== 'string' || !isTimestamp(exportedAt)) {
    return err(validation('manifest.exportedAt', 'INVALID_TIMESTAMP'));
  }
  if (typeof accountId !== 'string' || accountId.length === 0 || accountId.length > 256) {
    return err(validation('manifest.accountId', 'INVALID_ACCOUNT_ID'));
  }
  if (typeof did !== 'string' || !did.startsWith('did:') || did.length > 256) {
    return err(validation('manifest.did', 'INVALID_DID'));
  }
  if (!Array.isArray(modules) || !modules.every((m) => typeof m === 'string' && m.length > 0 && m.length <= 64)) {
    return err(validation('manifest.modules', 'INVALID_MODULES'));
  }
  if (!isPlainRecord(countsRaw) || hasForbiddenKeys(countsRaw)) {
    return err(validation('manifest.counts', 'INVALID_COUNTS'));
  }
  if (!isPlainRecord(hashesRaw) || hasForbiddenKeys(hashesRaw)) {
    return err(validation('manifest.sha256', 'INVALID_SECTION_HASHES'));
  }
  if (!isPlainRecord(sectionExportedAtRaw) || hasForbiddenKeys(sectionExportedAtRaw)) {
    return err(validation('manifest.sectionExportedAt', 'INVALID_SECTION_TIMESTAMPS'));
  }

  const counts: Record<string, number> = {};
  const hashes: Record<string, string> = {};
  const sectionExportedAt: Record<string, string> = {};

  const countKeys = Object.keys(countsRaw).sort();
  const hashKeys = Object.keys(hashesRaw).sort();
  if (countKeys.length !== hashKeys.length || countKeys.some((k, i) => k !== hashKeys[i])) {
    return err(validation('manifest.sha256', 'SECTION_KEY_MISMATCH'));
  }

  for (const key of countKeys) {
    const c = countsRaw[key];
    if (typeof c !== 'number' || !Number.isInteger(c) || c < 0) {
      return err(validation(`manifest.counts.${key}`, 'INVALID_COUNT'));
    }
    const h = hashesRaw[key];
    if (typeof h !== 'string' || !HEX_64_RE.test(h)) {
      return err(sigInvalid(`invalid_section_hash:${key}`));
    }
    const ts = sectionExportedAtRaw[key];
    if (typeof ts !== 'string' || !isTimestamp(ts)) {
      return err(validation(`manifest.sectionExportedAt.${key}`, 'INVALID_TIMESTAMP'));
    }
    counts[key] = c;
    hashes[key] = h;
    sectionExportedAt[key] = ts;
  }

  let part: ExportBundlePartInfo | undefined;
  if (parsed['part'] !== undefined) {
    const partRes = parsePartObject(parsed['part']);
    if (!partRes.ok) return partRes;
    part = partRes.value;
  }

  const manifest: ParsedExportManifest = {
    format: 'classrup-export/v1',
    exportedAt,
    accountId,
    did,
    modules: [...modules],
    counts,
    sha256: hashes,
    sectionExportedAt,
    ...(part !== undefined ? { part } : {}),
  };

  return ok({ manifest, signature: sigVal });
}

function extractDeviceKeys(sections: ReadonlyMap<string, readonly BundleRecordLine[]>): BundleDeviceKey[] {
  const lines = sections.get('identity.device_keys');
  if (!lines) return [];
  const keys: BundleDeviceKey[] = [];
  for (const line of lines) {
    if (isPlainRecord(line.record)) {
      const did = line.record['did'];
      const publicKey = line.record['publicKey'];
      if (typeof did === 'string' && did.length > 0 && typeof publicKey === 'string' && publicKey.length > 0) {
        keys.push({ did, publicKey });
      }
    }
  }
  return keys;
}

/**
 * Strictly parses a single classrup-export/v1 JSONL bundle line-by-line and verifies
 * per-section SHA-256 digests and (optionally) manifest Ed25519 signature.
 */
export async function parseAndVerifyExportBundle(
  text: string,
  options: { readonly verifier?: ManifestSignatureVerifier } = {},
): Promise<Result<ParsedExportBundle, AppError>> {
  if (typeof text !== 'string' || text.length === 0) {
    return err(validation('bundle', 'EMPTY_BUNDLE'));
  }

  // Strip exactly one optional trailing newline; disallow embedded blank lines.
  const normalized = text.endsWith('\n') ? text.slice(0, -1) : text;
  if (normalized.length === 0) {
    return err(validation('bundle', 'EMPTY_BUNDLE'));
  }

  const rawLines = normalized.split('\n');
  const manifestRawLine = rawLines[0];
  if (!manifestRawLine) {
    return err(validation('manifest', 'MISSING_MANIFEST'));
  }

  const manifestRes = parseManifestLine(manifestRawLine);
  if (!manifestRes.ok) return manifestRes;
  const { manifest, signature } = manifestRes.value;

  const bodyLines = rawLines.slice(1);
  const orderedSections = Object.keys(manifest.counts).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const expectedTotal = orderedSections.reduce((sum, name) => sum + (manifest.counts[name] ?? 0), 0);
  if (bodyLines.length !== expectedTotal) {
    return err(validation('bundle', 'LINE_COUNT_MISMATCH'));
  }

  const sections = new Map<string, BundleRecordLine[]>();
  let offset = 0;

  for (const name of orderedSections) {
    const count = manifest.counts[name] ?? 0;
    const slice = bodyLines.slice(offset, offset + count);
    offset += count;

    // Verify per-section SHA-256 over exact JSONL lines before accepting any record (IOX-2 / T25).
    const serializedSection = slice.length > 0 ? `${slice.join('\n')}\n` : '';
    const computedDigest = await sha256Hex(serializedSection);
    if (computedDigest !== manifest.sha256[name]) {
      return err(sigInvalid(`section_digest_mismatch:${name}`));
    }

    const parsedSection: BundleRecordLine[] = [];
    for (let i = 0; i < slice.length; i++) {
      const raw = slice[i]!;
      if (raw.length === 0) {
        return err(validation(`sections.${name}[${i}]`, 'EMPTY_LINE'));
      }
      let obj: unknown;
      try {
        obj = JSON.parse(raw);
      } catch {
        return err(validation(`sections.${name}[${i}]`, 'INVALID_JSON'));
      }
      if (!isPlainRecord(obj) || hasForbiddenKeys(obj)) {
        return err(validation(`sections.${name}[${i}]`, 'INVALID_RECORD_LINE'));
      }
      const keys = Object.keys(obj);
      if (keys.length !== 2 || typeof obj['schema'] !== 'string' || obj['schema'].length === 0 || !Object.hasOwn(obj, 'record')) {
        return err(validation(`sections.${name}[${i}]`, 'INVALID_RECORD_ENVELOPE'));
      }
      parsedSection.push({
        schema: obj['schema'],
        record: obj['record'],
        rawLine: raw,
      });
    }
    sections.set(name, parsedSection);
  }

  const deviceKeys = extractDeviceKeys(sections);
  const hasDeviceKeySection = sections.has('identity.device_keys') && (manifest.counts['identity.device_keys'] ?? 0) > 0;
  if (hasDeviceKeySection && !deviceKeys.some((k) => k.did === manifest.did)) {
    return err(sigInvalid('manifest_key_not_in_device_keys'));
  }

  const manifestDigest = await sha256Hex(manifestRawLine);

  if (options.verifier) {
    const manifestBytes = new TextEncoder().encode(canonicalJson(manifest));
    let verified = false;
    try {
      verified = (await options.verifier.verify({
        manifestBytes,
        signature,
        did: manifest.did,
        deviceKeys,
      })) === true;
    } catch {
      verified = false;
    }
    if (!verified) {
      return err(sigInvalid('manifest_signature_invalid'));
    }
  }

  return ok({
    manifest,
    signature,
    manifestRawLine,
    manifestDigest,
    sections,
    deviceKeys,
  });
}

async function readBundleText(handle: BundleHandleInput): Promise<Result<string, AppError>> {
  if (typeof handle === 'string') return ok(handle);
  try {
    const text = await handle.text();
    if (typeof text !== 'string') return err(validation('bundles', 'INVALID_BUNDLE_HANDLE'));
    return ok(text);
  } catch {
    return err(validation('bundles', 'UNREADABLE_BUNDLE_HANDLE'));
  }
}

/**
 * Verifies a 1..8 part export bundle set (V10, V11), including cross-part setId,
 * part index completeness, and part-1 manifest digest linkage.
 */
export async function parseAndVerifyExportBundleSet(
  handles: readonly BundleHandleInput[],
  options: { readonly verifier?: ManifestSignatureVerifier } = {},
): Promise<Result<readonly ParsedExportBundle[], AppError>> {
  if (handles.length === 0 || handles.length > IMPORT_MAX_PARTS) {
    return err(validation('bundles', 'INVALID_BUNDLE_COUNT'));
  }

  const parsedParts: ParsedExportBundle[] = [];
  for (const handle of handles) {
    const textRes = await readBundleText(handle);
    if (!textRes.ok) return textRes;
    // Defer signature verification until we have part-1 deviceKeys available for multi-part sets
    const parsed = await parseAndVerifyExportBundle(textRes.value);
    if (!parsed.ok) return parsed;
    parsedParts.push(parsed.value);
  }

  if (parsedParts.length === 1 && !parsedParts[0]!.manifest.part) {
    const only = parsedParts[0]!;
    if (options.verifier) {
      const manifestBytes = new TextEncoder().encode(canonicalJson(only.manifest));
      let verified = false;
      try {
        verified = (await options.verifier.verify({
          manifestBytes,
          signature: only.signature,
          did: only.manifest.did,
          deviceKeys: only.deviceKeys,
        })) === true;
      } catch {
        verified = false;
      }
      if (!verified) return err(sigInvalid('manifest_signature_invalid'));
    }
    return ok(parsedParts);
  }

  // Multi-part linkage checks (V11)
  const expectedTotal = parsedParts.length;
  const seenIndices = new Set<number>();
  let sharedSetId: string | undefined;
  let sharedDid: string | undefined;

  for (const bundle of parsedParts) {
    const part = bundle.manifest.part;
    if (!part) return err(sigInvalid('missing_multipart_metadata'));
    if (part.total !== expectedTotal) return err(sigInvalid('incomplete_multipart_set'));
    if (seenIndices.has(part.index)) return err(sigInvalid('duplicate_part_index'));
    seenIndices.add(part.index);
    if (sharedSetId === undefined) sharedSetId = part.setId;
    else if (sharedSetId !== part.setId) return err(sigInvalid('mixed_multipart_set_id'));
    if (sharedDid === undefined) sharedDid = bundle.manifest.did;
    else if (sharedDid !== bundle.manifest.did) return err(sigInvalid('mixed_multipart_did'));
  }

  for (let i = 1; i <= expectedTotal; i++) {
    if (!seenIndices.has(i)) return err(sigInvalid('missing_part_index'));
  }

  const ordered = [...parsedParts].sort((a, b) => (a.manifest.part?.index ?? 0) - (b.manifest.part?.index ?? 0));
  const part1 = ordered[0]!;
  const part1CanonicalDigest = await sha256Hex(canonicalJson(part1.manifest));

  for (let i = 1; i < ordered.length; i++) {
    const partHash = ordered[i]!.manifest.part?.part1ManifestSha256;
    if (!partHash || (partHash !== part1.manifestDigest && partHash !== part1CanonicalDigest)) {
      return err(sigInvalid('part1_manifest_hash_mismatch'));
    }
  }

  // Verify signatures across all parts using part 1's device keys
  if (options.verifier) {
    for (const bundle of ordered) {
      const manifestBytes = new TextEncoder().encode(canonicalJson(bundle.manifest));
      const keys = bundle.deviceKeys.length > 0 ? bundle.deviceKeys : part1.deviceKeys;
      let verified = false;
      try {
        verified = (await options.verifier.verify({
          manifestBytes,
          signature: bundle.signature,
          did: bundle.manifest.did,
          deviceKeys: keys,
        })) === true;
      } catch {
        verified = false;
      }
      if (!verified) return err(sigInvalid('manifest_signature_invalid'));
    }
  }

  return ok(ordered);
}

/**
 * Default foreign-record detector (IOX-2): rejects another user's private P2+ records while allowing
 * shared counterparty records where the owner is a participant (e.g. deals, offers, negotiations).
 */
function defaultIsForeignRecord(record: unknown, ownerDid: string): boolean {
  if (!isPlainRecord(record)) return false;

  const isParticipant = (): boolean => {
    for (const field of ['buyerId', 'sellerId', 'payerId', 'payeeId', 'proposerId', 'openerId', 'signerId', 'subjectKey', 'subjectRef', 'recipientDid']) {
      if (record[field] === ownerDid) return true;
    }
    const parties = record['parties'];
    if (Array.isArray(parties)) {
      for (const p of parties) {
        if (p === ownerDid || (isPlainRecord(p) && (p['did'] === ownerDid || p['id'] === ownerDid))) {
          return true;
        }
      }
    }
    return false;
  };

  for (const ownerField of ['ownerId', 'ownerDid', 'userDid', 'principalKey']) {
    const val = record[ownerField];
    if (typeof val === 'string' && val.length > 0 && val !== ownerDid) {
      return !isParticipant();
    }
  }
  return false;
}

async function* yieldLines(
  lines: readonly { readonly schema: string; readonly record: unknown }[],
): AsyncIterable<{ readonly schema: string; readonly record: unknown }> {
  for (const line of lines) {
    yield line;
  }
}

interface FilteredSectionLines {
  readonly port: ImportSectionPort;
  readonly accepted: readonly { readonly schema: string; readonly record: unknown }[];
  readonly totalRecords: number;
  readonly rejectedForeign: number;
  readonly unknownSchema: number;
}

function filterSectionLines(
  port: ImportSectionPort,
  lines: readonly BundleRecordLine[],
  ownerDid: string,
): Result<FilteredSectionLines, AppError> {
  const supportedMajors = new Map<string, number>();
  for (const schema of port.schemas) {
    const parsed = parseSchemaMajor(schema);
    if (parsed) {
      const prev = supportedMajors.get(parsed.prefix) ?? 0;
      if (parsed.major > prev) supportedMajors.set(parsed.prefix, parsed.major);
    } else {
      supportedMajors.set(schema, 0);
    }
  }

  const accepted: { readonly schema: string; readonly record: unknown }[] = [];
  let rejectedForeign = 0;
  let unknownSchema = 0;

  for (const line of lines) {
    const parsed = parseSchemaMajor(line.schema);
    if (parsed) {
      const maxMajor = supportedMajors.get(parsed.prefix);
      if (maxMajor === undefined) {
        unknownSchema += 1;
        continue;
      }
      // IOX-2 / V10: current or previous major version only
      if (parsed.major !== maxMajor && parsed.major !== maxMajor - 1) {
        return err(validation(`sections.${port.name}`, 'UNSUPPORTED_SCHEMA_MAJOR'));
      }
    } else if (!supportedMajors.has(line.schema)) {
      unknownSchema += 1;
      continue;
    }

    const foreign =
      port.isForeignRecord && isPlainRecord(line.record)
        ? port.isForeignRecord(line.schema, line.record, ownerDid)
        : defaultIsForeignRecord(line.record, ownerDid);

    if (foreign) {
      rejectedForeign += 1;
      continue;
    }

    accepted.push({ schema: line.schema, record: line.record });
  }

  return ok({
    port,
    accepted,
    totalRecords: lines.length,
    rejectedForeign,
    unknownSchema,
  });
}

export interface StoredImportPreview {
  readonly previewId: string;
  readonly tenantId: string;
  readonly did: string;
  readonly parts: readonly ParsedExportBundle[];
  readonly createdAtMs: number;
  committed: boolean;
}

export interface ImportCoordinatorOptions {
  /** Injected manifest signature verifier (fail-closed when omitted unless allowUnverifiedForTests is true). */
  readonly verifier?: ManifestSignatureVerifier;
  /** Injected per-section import ports. */
  readonly sectionPorts?: readonly ImportSectionPort[];
  /** Deletion ledger guard (F10.S01.M04 ImportGuardPort). */
  readonly importGuard?: ImportGuardPort;
  /** Returns true when the target vault currently holds no user records (V12 empty-vault restore). */
  readonly isVaultEmpty?: (tenantId: string) => boolean | Promise<boolean>;
  /** Creates a fresh principal identity when newIdentityOverride is requested after a deletion ledger hit. */
  readonly createNewIdentity?: () => string | Promise<string>;
  /** Optional atomic wrapper around multi-section commit (e.g. outer storage transaction). */
  readonly runAtomicCommit?: <T>(fn: () => Promise<Result<T, AppError>>) => Promise<Result<T, AppError>>;
}

export interface ImportCoordinator {
  preview(input: {
    readonly previewId: string;
    readonly tenantId: string;
    readonly principalDid: string;
    readonly bundles: readonly BundleHandleInput[];
    readonly nowMs: number;
  }): Promise<Result<ImportPreviewReport, AppError>>;

  commit(input: {
    readonly previewId: string;
    readonly tenantId: string;
    readonly principalDid: string;
    readonly newIdentityOverride?: boolean;
    readonly nowMs: number;
  }): Promise<Result<ImportCommitReport, AppError>>;
}

/** Creates an in-memory IOX-2 import coordinator handling preview (dry-run) and atomic all-or-nothing commit. */
export function createImportCoordinator(options: ImportCoordinatorOptions = {}): ImportCoordinator {
  const previews = new Map<string, StoredImportPreview>();
  const portsByName = new Map((options.sectionPorts ?? []).map((p) => [p.name, p]));

  const purgeStalePreviews = (nowMs: number): void => {
    for (const [id, entry] of previews) {
      if (nowMs - entry.createdAtMs > IMPORT_PREVIEW_TTL_MS) {
        previews.delete(id);
      }
    }
  };

  const checkPrincipalMatch = async (
    bundleDid: string,
    principalDid: string,
    tenantId: string,
  ): Promise<Result<void, AppError>> => {
    if (bundleDid === principalDid) return ok(undefined);
    const empty = options.isVaultEmpty ? await options.isVaultEmpty(tenantId) : false;
    if (empty) return ok(undefined);
    return err(
      exportErrors.make('PRIVACY_IMPORT_PRINCIPAL_MISMATCH', {
        params: { bundleDid, principalDid },
      }),
    );
  };

  const mergeSections = (parts: readonly ParsedExportBundle[]): Map<string, BundleRecordLine[]> => {
    const merged = new Map<string, BundleRecordLine[]>();
    for (const part of parts) {
      for (const [name, lines] of part.sections) {
        const list = merged.get(name) ?? [];
        list.push(...lines);
        merged.set(name, list);
      }
    }
    return merged;
  };

  return {
    async preview(input) {
      purgeStalePreviews(input.nowMs);

      if (!options.verifier) {
        return err(sigInvalid('verifier_unconfigured'));
      }

      const verified = await parseAndVerifyExportBundleSet(input.bundles, { verifier: options.verifier });
      if (!verified.ok) return verified;

      const parts = verified.value;
      const bundleDid = parts[0]!.manifest.did;

      // V12: manifest.did must equal unlocked principal or vault must be empty
      const principalOk = await checkPrincipalMatch(bundleDid, input.principalDid, input.tenantId);
      if (!principalOk.ok) return principalOk;

      const merged = mergeSections(parts);
      const sectionReports: ImportPreviewSectionReport[] = [];

      for (const [sectionName, lines] of [...merged.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
        const port = portsByName.get(sectionName);
        if (!port) {
          sectionReports.push({
            name: sectionName,
            moduleId: 'unknown',
            records: lines.length,
            identical: 0,
            conflicts: 0,
            rejectedForeign: 0,
            unknownSchema: lines.length,
          });
          continue;
        }

        const filtered = filterSectionLines(port, lines, bundleDid);
        if (!filtered.ok) return filtered;

        let dryRes: ImportSectionResult;
        try {
          dryRes = await port.importLines(yieldLines(filtered.value.accepted), {
            dryRun: true,
            ownerDid: bundleDid,
            tenantId: input.tenantId,
          });
        } catch {
          return err(exportErrors.make('PRIVACY_EXPORT_SECTION_FAILED', { params: { section: sectionName, moduleId: port.moduleId } }));
        }

        sectionReports.push({
          name: sectionName,
          moduleId: port.moduleId,
          records: filtered.value.totalRecords,
          identical: dryRes.skippedIdentical,
          conflicts: dryRes.conflicts.length,
          rejectedForeign: filtered.value.rejectedForeign,
          unknownSchema: filtered.value.unknownSchema,
        });
      }

      previews.set(input.previewId, {
        previewId: input.previewId,
        tenantId: input.tenantId,
        did: bundleDid,
        parts,
        createdAtMs: input.nowMs,
        committed: false,
      });

      return ok({
        previewId: input.previewId,
        did: bundleDid,
        manifestVerified: true,
        parts: parts.length,
        sections: sectionReports,
      });
    },

    async commit(input) {
      const stored = previews.get(input.previewId);
      if (!stored || stored.tenantId !== input.tenantId) {
        return err(appError('NOT_FOUND', { params: { previewId: input.previewId } }));
      }
      if (stored.committed) {
        return err(appError('CONFLICT_STATE', { params: { reason: 'preview_already_committed' } }));
      }
      // V13: preview must not be older than 30 minutes
      if (input.nowMs - stored.createdAtMs > IMPORT_PREVIEW_TTL_MS) {
        previews.delete(input.previewId);
        return err(appError('PRECONDITION_FAILED', { params: { reason: 'preview_expired' } }));
      }

      // Re-verify manifest signatures before committing
      if (!options.verifier) {
        return err(sigInvalid('verifier_unconfigured'));
      }
      const part1 = stored.parts[0]!;
      for (const part of stored.parts) {
        const manifestBytes = new TextEncoder().encode(canonicalJson(part.manifest));
        const keys = part.deviceKeys.length > 0 ? part.deviceKeys : part1.deviceKeys;
        let okSig = false;
        try {
          okSig = (await options.verifier.verify({
            manifestBytes,
            signature: part.signature,
            did: part.manifest.did,
            deviceKeys: keys,
          })) === true;
        } catch {
          okSig = false;
        }
        if (!okSig) return err(sigInvalid('manifest_signature_invalid'));
      }

      const principalOk = await checkPrincipalMatch(stored.did, input.principalDid, input.tenantId);
      if (!principalOk.ok) return principalOk;

      // V13: ImportGuardPort deletion ledger check
      let targetOwnerDid = stored.did;
      if (options.importGuard) {
        let ledger: { readonly deleted: boolean; readonly ledgerUntil?: string };
        try {
          ledger = await options.importGuard.check(stored.did);
        } catch {
          return err(appError('DEPENDENCY_UNAVAILABLE', { params: { reason: 'deletion_ledger_unavailable' } }));
        }
        if (ledger.deleted) {
          if (!input.newIdentityOverride) {
            return err(
              appError('PRECONDITION_FAILED', {
                params: {
                  reason: 'deletion_ledger',
                  ...(ledger.ledgerUntil !== undefined ? { ledgerUntil: ledger.ledgerUntil } : {}),
                },
              }),
            );
          }
          if (!options.createNewIdentity) {
            return err(appError('PRECONDITION_FAILED', { params: { reason: 'new_identity_provider_missing' } }));
          }
          targetOwnerDid = await options.createNewIdentity();
        }
      }

      const merged = mergeSections(stored.parts);
      const prepared: FilteredSectionLines[] = [];

      for (const [sectionName, lines] of [...merged.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
        const port = portsByName.get(sectionName);
        if (!port) continue;
        const filtered = filterSectionLines(port, lines, stored.did);
        if (!filtered.ok) return filtered;
        prepared.push(filtered.value);
      }

      const runCommit = async (): Promise<Result<ImportCommitReport, AppError>> => {
        const committedPorts: ImportSectionPort[] = [];
        const sectionReports: ImportCommitSectionReport[] = [];
        let totalImported = 0;
        let totalIdentical = 0;
        let totalConflicts = 0;
        const ctx: ImportSectionContext = {
          dryRun: false,
          ownerDid: targetOwnerDid,
          tenantId: input.tenantId,
        };

        try {
          for (const item of prepared) {
            const res = await item.port.importLines(yieldLines(item.accepted), ctx);
            committedPorts.push(item.port);
            totalImported += res.imported;
            totalIdentical += res.skippedIdentical;
            totalConflicts += res.conflicts.length;
            sectionReports.push({
              name: item.port.name,
              imported: res.imported,
              skippedIdentical: res.skippedIdentical,
              conflicts: res.conflicts.length,
            });
          }
        } catch {
          // Atomic all-or-nothing rollback of every section committed so far
          for (let i = committedPorts.length - 1; i >= 0; i--) {
            try {
              await committedPorts[i]!.rollback?.(ctx);
            } catch {
              // Best-effort rollback for remaining sections
            }
          }
          return err(appError('INTERNAL', { params: { reason: 'import_commit_rolled_back' } }));
        }

        stored.committed = true;
        return ok({
          previewId: input.previewId,
          imported: totalImported,
          skippedIdentical: totalIdentical,
          conflicts: totalConflicts,
          sections: sectionReports,
        });
      };

      return options.runAtomicCommit ? options.runAtomicCommit(runCommit) : runCommit();
    },
  };
}
