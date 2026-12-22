// F15.S03.M02 restore-drill verifier (CTR-IOX-001 IOX-3 "quarterly restore drill with checksum verification").
// The restore itself (decrypt into RELAY_DATA_DIR/tmp-verify-<id>, open with node:sqlite, run the pragmas) belongs to a runtime
// adapter behind RestoreDrillPort. This module decides, from the adapter's observations and the authenticated record facts,
// whether the drill passed, maps every failure to its stable code and record transition, and computes when the next drill is
// due. It fails closed: an observation it cannot validate, a missing digest or a throwing port is a failed verification.
import { err, ok, strictObject, z, isUuidV7, type AppError, type Clock, type Result } from '@classrup/kernel';
import { DRILL_ALERT_AGE_MS, DRILL_CADENCE_MS, RTO_MS, backupErrors } from './schema.ts';

const HEX16 = /^[0-9a-f]{16}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const DAY_MS = 86_400_000;

/** Facts of the snapshot under test, taken from the authenticated BackupRecord and manifest. */
export interface RestoreDrillExpectation {
  readonly backupId: string;
  readonly kind: 'full';
  readonly keyFingerprint: string;
  /** SHA-256 of the encrypted artifact (record.sha256). */
  readonly sha256: string;
  /** SHA-256 of the plaintext database snapshot (record.plainSha256). */
  readonly plainSha256: string;
  /** Row counts the manifest recorded (platform_backup_record, outbox, relay identity tables; V06). */
  readonly rowCounts: Readonly<Record<string, number>>;
  readonly excludedBlobs?: number | undefined;
}
/** What a restore into a temporary directory observed. The adapter holds the operator key; this module never sees it. */
export interface RestoreObservation {
  /** Fingerprint of the key the adapter used; undefined when no key was available. */
  readonly keyFingerprint?: string | undefined;
  readonly manifestMacValid: boolean;
  readonly chainLinked: boolean;
  /** Every chunk authenticated under the per-artifact key (V09). */
  readonly chunksAuthentic: boolean;
  readonly artifactSha256: string;
  /** Absent when the artifact could not be decrypted. */
  readonly plainSha256?: string | undefined;
  /** Result of PRAGMA integrity_check; 'ok' is the only passing value (V05). */
  readonly integrityCheck: string;
  readonly foreignKeyViolations: number;
  readonly rowCounts: Readonly<Record<string, number>>;
  /** main.blobs rows with encrypted = 1 that hold bytes (V13). */
  readonly encryptedBlobRowsWithBytes: number;
  /** A blobs_enc schema is present in the restored copy (V13). */
  readonly blobsEncSchemaPresent: boolean;
}
export interface RestoreDrillPort {
  /** Restores backupId into a fresh temporary directory and reports what it observed. */
  restore(backupId: string): Promise<RestoreObservation>;
  /** Deletes the temporary directory. Always called once a restore was started. */
  dispose(backupId: string): Promise<void>;
}

export type CheckState = 'pass' | 'fail' | 'skipped';
export const DRILL_CHECKS = ['keyFingerprint', 'manifest', 'checksum', 'decrypt', 'integrity', 'foreignKeys', 'rowCounts', 'noEncryptedBlobs'] as const;
export type DrillCheck = (typeof DRILL_CHECKS)[number];
export type DrillChecks = Readonly<Record<DrillCheck, CheckState>>;

export interface DrillReport {
  readonly backupId: string;
  readonly status: 'verified';
  readonly checks: DrillChecks;
  readonly excludedBlobs?: number;
  readonly startedAt: string;
  /** Wall time at the end of the drill: the value to record as BackupRecord.drillAt when countsAsDrill. */
  readonly drillAt: string;
  readonly durationMs: number;
  /** Restore finished inside the 4 h RTO. */
  readonly withinRto: boolean;
  /** All checks passed and the RTO held: only then does the drill reset the quarterly due date. */
  readonly countsAsDrill: boolean;
  /** Whether the temporary restore directory was deleted. */
  readonly cleanup: 'ok' | 'failed';
}

const expectationSchema = strictObject({
  backupId: z.string().refine((v): boolean => isUuidV7(v)),
  kind: z.literal('full'),
  keyFingerprint: z.string().regex(HEX16),
  sha256: z.string().regex(HEX64),
  plainSha256: z.string().regex(HEX64),
  rowCounts: z.record(z.string().min(1).max(128), z.int().min(0)).refine((r) => Object.keys(r).length > 0),
  excludedBlobs: z.int().min(0).optional(),
});
const observationSchema = strictObject({
  keyFingerprint: z.string().regex(HEX16).optional(),
  manifestMacValid: z.boolean(),
  chainLinked: z.boolean(),
  chunksAuthentic: z.boolean(),
  artifactSha256: z.string().regex(HEX64),
  plainSha256: z.string().regex(HEX64).optional(),
  integrityCheck: z.string().max(4096),
  foreignKeyViolations: z.int().min(0),
  rowCounts: z.record(z.string().max(128), z.int().min(0)),
  encryptedBlobRowsWithBytes: z.int().min(0),
  blobsEncSchemaPresent: z.boolean(),
});

const allChecks = (state: CheckState): Record<DrillCheck, CheckState> => Object.fromEntries(DRILL_CHECKS.map((c) => [c, state])) as Record<DrillCheck, CheckState>;
const verifyFailed = (params: Record<string, unknown>) => err(backupErrors.make('PLATFORM_BACKUP_VERIFY_FAILED', { params }));

/**
 * Runs the verification of one full snapshot (platform.backup.verify with drill) through the port and judges it.
 * Failure dispositions follow the workflow: a wrong or missing key leaves the record completed with an alert and no extra
 * snapshot; any other failure with the correct key marks it failed and schedules an extra snapshot.
 */
export async function runRestoreDrill(args: { readonly clock: Clock; readonly port: RestoreDrillPort; readonly expectation: unknown }): Promise<Result<DrillReport, AppError>> {
  const parsedExpectation = expectationSchema.safeParse(args.expectation);
  if (!parsedExpectation.success) return verifyFailed({ reason: 'expectation_invalid' });
  const exp = parsedExpectation.data as RestoreDrillExpectation;
  const startedMs = args.clock.now();
  const startedAt = args.clock.iso();

  let raw: unknown;
  let restoreFailed = false;
  try {
    raw = await args.port.restore(exp.backupId);
  } catch {
    restoreFailed = true; // adapter errors can carry paths; only the fact is reported
  }
  let cleanup: 'ok' | 'failed' = 'ok';
  try {
    await args.port.dispose(exp.backupId);
  } catch {
    cleanup = 'failed';
  }
  const durationMs = args.clock.now() - startedMs;
  const drillAt = args.clock.iso();
  const failedParams = (reason: string, checks: Record<DrillCheck, CheckState>) => ({ reason, checks, disposition: 'mark_failed', extraSnapshot: true, alert: false, cleanup });

  if (restoreFailed) return verifyFailed(failedParams('restore_failed', allChecks('fail')));
  const parsed = observationSchema.safeParse(raw);
  if (!parsed.success) return verifyFailed(failedParams('observation_invalid', allChecks('fail')));
  const obs = parsed.data as RestoreObservation;

  if (obs.keyFingerprint !== exp.keyFingerprint) {
    const checks = { ...allChecks('skipped'), keyFingerprint: 'fail' as const };
    return err(backupErrors.make('PLATFORM_BACKUP_DECRYPT_FAILED', { params: { reason: 'key_fingerprint_mismatch', checks, disposition: 'stay_completed', extraSnapshot: false, alert: true, cleanup } }));
  }
  const pass = (b: boolean): CheckState => (b ? 'pass' : 'fail');
  const checks: Record<DrillCheck, CheckState> = {
    keyFingerprint: 'pass',
    manifest: pass(obs.manifestMacValid && obs.chainLinked),
    checksum: pass(obs.artifactSha256 === exp.sha256 && obs.plainSha256 !== undefined && obs.plainSha256 === exp.plainSha256),
    decrypt: pass(obs.chunksAuthentic),
    integrity: pass(obs.integrityCheck === 'ok'),
    foreignKeys: pass(obs.foreignKeyViolations === 0),
    rowCounts: pass(Object.entries(exp.rowCounts).every(([table, n]) => Object.hasOwn(obs.rowCounts, table) && obs.rowCounts[table] === n)),
    noEncryptedBlobs: pass(obs.encryptedBlobRowsWithBytes === 0 && !obs.blobsEncSchemaPresent),
  };
  const firstFailure = DRILL_CHECKS.find((c) => checks[c] === 'fail');
  if (firstFailure === 'manifest') {
    return err(backupErrors.make('PLATFORM_BACKUP_MANIFEST_INVALID', { params: failedParams('manifest_invalid', checks) }));
  }
  if (firstFailure) return verifyFailed(failedParams(`${firstFailure}_failed`, checks));

  const withinRto = durationMs <= RTO_MS;
  return ok({
    backupId: exp.backupId,
    status: 'verified',
    checks,
    ...(exp.excludedBlobs === undefined ? {} : { excludedBlobs: exp.excludedBlobs }),
    startedAt,
    drillAt,
    durationMs,
    withinRto,
    countsAsDrill: withinRto,
    cleanup,
  });
}

export type DrillStatus = 'ok' | 'due' | 'overdue';
export interface DrillSchedule {
  readonly status: DrillStatus;
  /** classrup_platform_backup_last_restore_drill_age_days alerts at 100 days. */
  readonly alert: boolean;
  readonly reference: 'last_drill' | 'first_backup' | 'none';
  readonly ageDays?: number;
  readonly dueAtMs?: number;
}

function parseOk(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const t = Date.parse(value);
  return Number.isNaN(t) ? undefined : t;
}

/**
 * Quarterly drill due date: 13 weeks (91 d) after the last counted drill, overdue (alert) after 100 d. Without a drill the age
 * runs from the first backup. A missing, unparseable or future reference counts as unknown, never as fine.
 */
export function planDrillSchedule(input: { readonly nowMs: number; readonly lastDrillAt?: string | undefined; readonly firstBackupAt?: string | undefined }): DrillSchedule {
  const none: DrillSchedule = { status: 'overdue', alert: true, reference: 'none' };
  if (!Number.isFinite(input.nowMs)) return none;
  const usable = (t: number | undefined): t is number => t !== undefined && t <= input.nowMs;
  const last = parseOk(input.lastDrillAt);
  const first = parseOk(input.firstBackupAt);
  const reference: 'last_drill' | 'first_backup' | undefined = usable(last) ? 'last_drill' : usable(first) ? 'first_backup' : undefined;
  if (reference === undefined) return none;
  const refMs = reference === 'last_drill' ? (last as number) : (first as number);
  const ageMs = input.nowMs - refMs;
  const status: DrillStatus = ageMs < DRILL_CADENCE_MS ? 'ok' : ageMs <= DRILL_ALERT_AGE_MS ? 'due' : 'overdue';
  return { status, alert: status === 'overdue', reference, ageDays: Math.floor(ageMs / DAY_MS), dueAtMs: refMs + DRILL_CADENCE_MS };
}
