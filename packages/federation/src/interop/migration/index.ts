// F11.S03.M03 Account & Relay Migration (PS-090): all 7 commands/queries + promotion & redirect expiry sweeps.
import {
  appError,
  defineCommand,
  defineQuery,
  err,
  ok,
  toIso,
  z,
  type AppError,
  type CommandContext,
  type QueryContext,
  type Result,
  type WriteScope,
} from '@classrup/kernel';
import {
  didKeyDecode,
  federationSignatureErrors,
  verifyProtocolEnvelope,
  type ProtocolEnvelope,
} from '../../protocol/signatures/index.ts';
import { federatedRecordRepo, tombstoneRepo } from '../../protocol/records/index.ts';
import { isSubjectFrozen } from '../../relay_sync/conflicts/index.ts';
import { peerRepo, trustErr, validatePeerBaseUrl } from '../trust/index.ts';
import {
  FEDERATION_MIGRATION_ERRORS,
  migrationErr,
  migrationError,
  type FederationMigrationErrorCode,
} from './errors.ts';
import {
  MIGRATION_DIRECTIONS,
  MIGRATION_KINDS,
  MIGRATION_MODULE,
  MIGRATION_STATUSES,
  MIGRATION_WINDOW_SOURCES,
  MOVE_90_DAYS_MS,
  MOVE_COOLDOWN_MS,
  MOVE_COPY_MIN_RATIO,
  MOVE_DIRECT_CLOCK_SKEW_MS,
  MOVE_KEY_MIN_AGE_MS,
  MOVE_MAX_PER_90_DAYS,
  MOVE_PREPARED_IDLE_TTL_MS,
  MOVE_REDIRECT_TTL_MS,
  MOVE_VETO_WINDOW_MS,
  accountMovedEvent,
  collectAllMigrations,
  copyProgressSchema,
  migrationMachine,
  migrationRecordSchema,
  migrationRepo,
  type CopyProgress,
  type MigrationDirection,
  type MigrationKind,
  type MigrationRecord,
  type MigrationStatus,
  type MigrationWindowSource,
} from './model.ts';

export {
  FEDERATION_MIGRATION_ERRORS,
  migrationErr,
  migrationError,
  type FederationMigrationErrorCode,
  MIGRATION_DIRECTIONS,
  MIGRATION_KINDS,
  MIGRATION_MODULE,
  MIGRATION_STATUSES,
  MIGRATION_WINDOW_SOURCES,
  MOVE_90_DAYS_MS,
  MOVE_COOLDOWN_MS,
  MOVE_COPY_MIN_RATIO,
  MOVE_DIRECT_CLOCK_SKEW_MS,
  MOVE_KEY_MIN_AGE_MS,
  MOVE_MAX_PER_90_DAYS,
  MOVE_PREPARED_IDLE_TTL_MS,
  MOVE_REDIRECT_TTL_MS,
  MOVE_VETO_WINDOW_MS,
  accountMovedEvent,
  copyProgressSchema,
  migrationMachine,
  migrationRecordSchema,
  migrationRepo,
  type CopyProgress,
  type MigrationDirection,
  type MigrationKind,
  type MigrationRecord,
  type MigrationStatus,
  type MigrationWindowSource,
};

const MOVE_TYPE = 'classrup.federation.move/v1';
const MOVE_CANCEL_TYPE = 'classrup.federation.move_cancel/v1';

export interface MigrationSignerStatus {
  readonly active: boolean;
  /** Timestamp (ms) when this verifier first saw the key active in a verified portable doc (V08). */
  readonly firstSeenAtMs?: number;
}

export interface MigrationOptions {
  /** Local principal DID (account moves) or local relay ID (relay moves). */
  readonly localSubject: string;
  /** Current home relay ID (account moves) or current base URL (relay moves). */
  readonly currentRelay: string;
  /** Signing key DID used when announcing own moves. */
  readonly localSignerKey?: string;
  /** Optional feature flag F11 check. Defaults to true. */
  readonly isFederationEnabled?: () => boolean | Promise<boolean>;
  /** Optional check whether an account deletion request is pending in grace period (N6a). */
  readonly isDeletionPending?: () => boolean | Promise<boolean>;
  /** Checks whether `signerKey` is currently active in `subject`'s portable doc at `nowMs` (V01, V08). */
  readonly checkSignerKey?: (subject: string, signerKey: string, nowMs: number) => Promise<MigrationSignerStatus> | MigrationSignerStatus;
  /** Checks whether `toRelay` is an active confirmed relay/peer (V03). Falls back to `peerRepo` lookup. */
  readonly isConfirmedTargetRelay?: (toRelay: string, kind: MigrationKind) => Promise<boolean> | boolean;
  /** Optional publisher callback used to sign `classrup.federation.move/v1` and `move_cancel/v1` via F11.S01.M02. */
  readonly publishStatement?: (input: {
    readonly type: typeof MOVE_TYPE | typeof MOVE_CANCEL_TYPE;
    readonly payload: Record<string, unknown>;
  }) => Promise<Result<{ readonly cid: string; readonly envelope?: ProtocolEnvelope }, AppError>>;
  /** Optional copy driver that routes records/tombstones to `toRelay` and returns copy progress. */
  readonly copyToRelay?: (input: {
    readonly migrationId: string;
    readonly toRelay: string;
    readonly recordsCount: number;
    readonly tombstonesCount: number;
  }) => Promise<Result<CopyProgress, AppError>>;
  /** Optional commitment conflict opener when two observed moves for one subject have different targets. */
  readonly onConflictingMove?: (input: {
    readonly subject: string;
    readonly subjectRef: string;
    readonly candidates: readonly ProtocolEnvelope[];
  }) => Promise<{ readonly conflictId: string }> | { readonly conflictId: string };
}

/**
 * Sweep: promotes announced migrations whose `effectiveAt <= nowMs` after re-checking V01 signer key status
 * and absence of open conflicts; cancels if signer key was revoked before effectiveAt.
 */
export async function promoteDueMigrations(
  tx: WriteScope,
  nowMs: number,
  options: Pick<MigrationOptions, 'checkSignerKey'> = {},
  emitMoved?: (payload: {
    subject: string;
    kind: MigrationKind;
    fromRelay: string;
    toRelay: string;
    moveCid: string;
    effectiveAt: string;
    redirectUntil: string;
  }) => void,
): Promise<Result<{ readonly promoted: readonly string[]; readonly cancelled: readonly string[] }, AppError>> {
  const repo = tx.repo(migrationRepo);
  const now = toIso(nowMs);
  const promoted: string[] = [];
  const cancelled: string[] = [];

  for (const row of collectAllMigrations(repo)) {
    const m = row.data;
    if (m.status !== 'announced' || !m.effectiveAt || Date.parse(m.effectiveAt) > nowMs) continue;
    if (m.conflictId) continue;

    const frozen = isSubjectFrozen(tx, `move:${m.subject}`);
    if (!frozen.ok || frozen.value.frozen) continue;

    // V01: re-check signer key status at promotion time.
    if (options.checkSignerKey && m.signerKey) {
      const status = await options.checkSignerKey(m.subject, m.signerKey, nowMs);
      if (!status.active) {
        const saved = repo.put(row.id, { ...m, status: 'cancelled', updatedAt: now }, { expectedRevision: row.revision });
        if (!saved.ok) return saved;
        cancelled.push(row.id);
        continue;
      }
    }

    const nextStatus = migrationMachine.next(m.status, 'promote');
    if (!nextStatus.ok) return nextStatus;
    const effectiveAt = m.effectiveAt;
    const redirectUntil = toIso(Date.parse(effectiveAt) + MOVE_REDIRECT_TTL_MS);
    const saved = repo.put(
      row.id,
      { ...m, status: nextStatus.value, redirectUntil, updatedAt: now },
      { expectedRevision: row.revision },
    );
    if (!saved.ok) return saved;
    promoted.push(row.id);
    emitMoved?.({
      subject: m.subject,
      kind: m.kind,
      fromRelay: m.fromRelay,
      toRelay: m.toRelay,
      moveCid: m.moveCid ?? '',
      effectiveAt,
      redirectUntil,
    });
  }
  return ok({ promoted, cancelled });
}

/** Daily sweep: closes effective migrations whose 180-day redirectUntil has passed and cancels idle prepared ones (14 d). */
export function closeExpiredMigrations(
  tx: WriteScope,
  nowMs: number,
): Result<{ readonly closed: number; readonly expiredPrepared: number }, AppError> {
  const repo = tx.repo(migrationRepo);
  const now = toIso(nowMs);
  let closed = 0;
  let expiredPrepared = 0;

  for (const row of collectAllMigrations(repo)) {
    const m = row.data;
    if (m.status === 'effective' && m.redirectUntil !== undefined && Date.parse(m.redirectUntil) <= nowMs) {
      const saved = repo.put(row.id, { ...m, status: 'closed', updatedAt: now }, { expectedRevision: row.revision });
      if (!saved.ok) return saved;
      closed += 1;
    } else if (m.status === 'prepared' && Date.parse(m.createdAt) + MOVE_PREPARED_IDLE_TTL_MS <= nowMs) {
      const saved = repo.put(row.id, { ...m, status: 'cancelled', updatedAt: now }, { expectedRevision: row.revision });
      if (!saved.ok) return saved;
      expiredPrepared += 1;
    }
  }
  return ok({ closed, expiredPrepared });
}

/** Builds all 7 F11.S03.M03 commands and queries for registration on the kernel Bus. */
export function migrationDefinitions(options: MigrationOptions) {
  async function verifyTargetRelay(ctx: CommandContext, toRelay: string, kind: MigrationKind): Promise<Result<void, AppError>> {
    if (toRelay === options.currentRelay) {
      return migrationErr('FEDERATION_MOVE_TARGET_INVALID', { reason: 'same_relay' });
    }
    if (kind === 'relay') {
      const validUrl = await validatePeerBaseUrl(toRelay);
      if (!validUrl.ok) return migrationErr('FEDERATION_MOVE_TARGET_INVALID', { reason: 'invalid_url' });
      return ok(undefined);
    }
    if (options.isConfirmedTargetRelay) {
      const valid = await options.isConfirmedTargetRelay(toRelay, kind);
      return valid ? ok(undefined) : migrationErr('FEDERATION_MOVE_TARGET_INVALID');
    }
    const pPage = ctx.tx.repo(peerRepo).query({ where: { relayId: toRelay }, limit: 10 });
    const confirmed =
      pPage.ok &&
      pPage.value.items.some((p) => p.data.status === 'active' && p.data.fingerprintConfirmedAt !== undefined);
    return confirmed ? ok(undefined) : migrationErr('FEDERATION_MOVE_TARGET_INVALID');
  }

  function checkCooldownAndRate(all: readonly { data: MigrationRecord }[], subject: string, nowMs: number): Result<void, AppError> {
    // V02: last effective move >= 30 days old.
    const recentEffective = all.find(
      (r) =>
        r.data.subject === subject &&
        (r.data.status === 'effective' || r.data.status === 'closed') &&
        r.data.effectiveAt !== undefined &&
        nowMs - Date.parse(r.data.effectiveAt) < MOVE_COOLDOWN_MS,
    );
    if (recentEffective) {
      return migrationErr('FEDERATION_MOVE_COOLDOWN');
    }
    // Abuse control: max 3 move statements per 90 days even when cancelled.
    const movesIn90d = all.filter(
      (r) =>
        r.data.subject === subject &&
        r.data.moveCid !== undefined &&
        r.data.announcedAt !== undefined &&
        nowMs - Date.parse(r.data.announcedAt) < MOVE_90_DAYS_MS,
    ).length;
    if (movesIn90d >= MOVE_MAX_PER_90_DAYS) {
      return err(appError('RATE_LIMITED', { params: { maxPer90Days: MOVE_MAX_PER_90_DAYS } }));
    }
    return ok(undefined);
  }

  const prepare = defineCommand({
    name: 'federation.migration.prepare',
    module: MIGRATION_MODULE,
    capability: 'federation.migration.prepare',
    idempotent: true,
    input: z.strictObject({
      kind: z.enum(MIGRATION_KINDS),
      toRelay: z.string().min(1).max(200),
    }),
    async handler(ctx: CommandContext, input) {
      if (options.isFederationEnabled && !(await options.isFederationEnabled())) {
        return err(appError('FEATURE_DISABLED', { params: { flag: 'F11' } }));
      }
      const targetOk = await verifyTargetRelay(ctx, input.toRelay, input.kind);
      if (!targetOk.ok) return targetOk;

      const nowMs = ctx.clock.now();
      const now = toIso(nowMs);
      const repo = ctx.tx.repo(migrationRepo);
      const all = collectAllMigrations(repo);

      // Unique invariant: at most one open own migration per subject.
      const existingOpen = all.find(
        (r) => r.data.direction === 'own' && r.data.subject === options.localSubject && (r.data.status === 'prepared' || r.data.status === 'announced'),
      );
      if (existingOpen) {
        if (existingOpen.data.status === 'prepared' && existingOpen.data.toRelay === input.toRelay && existingOpen.data.kind === input.kind) {
          return ok({
            migrationId: existingOpen.id,
            status: 'prepared' as const,
            publicRecords: existingOpen.data.copyProgress.records,
            tombstones: existingOpen.data.copyProgress.tombstones,
          });
        }
        return err(appError('CONFLICT_STATE', { params: { reason: 'migration_already_open' } }));
      }

      const cooldown = checkCooldownAndRate(all, options.localSubject, nowMs);
      if (!cooldown.ok) return cooldown;

      // Count own public records and tombstones to copy.
      const rPage = ctx.tx.repo(federatedRecordRepo).query({ where: { author: options.localSubject, status: 'accepted' }, limit: 500 });
      const publicRecords = rPage.ok ? rPage.value.items.filter((r) => r.data.audience === 'public').length : 0;
      const tPage = ctx.tx.repo(tombstoneRepo).query({ where: { author: options.localSubject }, limit: 500 });
      const tombstones = tPage.ok ? tPage.value.items.filter((t) => t.data.kind === 'tombstone' && t.data.status === 'applied').length : 0;

      const migrationId = ctx.ids.next();
      const record: MigrationRecord = {
        id: migrationId,
        tenantId: ctx.tenantId,
        kind: input.kind,
        direction: 'own',
        subject: options.localSubject,
        fromRelay: options.currentRelay,
        toRelay: input.toRelay,
        windowSource: 'own_clock',
        copyProgress: { records: publicRecords, tombstones, delivered: 0, failed: 0 },
        status: 'prepared',
        createdAt: now,
        updatedAt: now,
      };
      const saved = repo.put(migrationId, record, { expectedRevision: 0 });
      if (!saved.ok) return saved;
      return ok({ migrationId, status: 'prepared' as const, publicRecords, tombstones });
    },
  });

  const copy = defineCommand({
    name: 'federation.migration.copy',
    module: MIGRATION_MODULE,
    capability: 'federation.migration.copy',
    idempotent: true,
    input: z.strictObject({
      migrationId: z.string().min(1).max(128),
      expectedRevision: z.int().min(1),
    }),
    async handler(ctx: CommandContext, input) {
      if (options.isDeletionPending && (await options.isDeletionPending())) {
        return migrationErr('PRIVACY_DELETION_PENDING');
      }
      const repo = ctx.tx.repo(migrationRepo);
      const row = repo.get(input.migrationId);
      if (!row) return err(appError('NOT_FOUND'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      if (row.data.status !== 'prepared') return err(appError('CONFLICT_STATE'));

      let copyProgress: CopyProgress;
      if (options.copyToRelay) {
        const res = await options.copyToRelay({
          migrationId: row.id,
          toRelay: row.data.toRelay,
          recordsCount: row.data.copyProgress.records,
          tombstonesCount: row.data.copyProgress.tombstones,
        });
        if (!res.ok) return res;
        copyProgress = res.value;
      } else {
        const total = row.data.copyProgress.records + row.data.copyProgress.tombstones;
        copyProgress = {
          records: row.data.copyProgress.records,
          tombstones: row.data.copyProgress.tombstones,
          delivered: total,
          failed: 0,
        };
      }

      const saved = repo.put(
        row.id,
        { ...row.data, copyProgress, updatedAt: toIso(ctx.clock.now()) },
        { expectedRevision: input.expectedRevision },
      );
      if (!saved.ok) return saved;
      return ok({ migrationId: row.id, revision: saved.value.revision, copyProgress });
    },
  });

  const announce = defineCommand({
    name: 'federation.migration.announce',
    module: MIGRATION_MODULE,
    capability: 'federation.migration.announce',
    idempotent: true,
    input: z.strictObject({
      migrationId: z.string().min(1).max(128),
      expectedRevision: z.int().min(1),
      acceptPartialCopy: z.boolean().optional(),
    }),
    async handler(ctx: CommandContext, input) {
      if (options.isDeletionPending && (await options.isDeletionPending())) {
        return migrationErr('PRIVACY_DELETION_PENDING');
      }
      const repo = ctx.tx.repo(migrationRepo);
      const row = repo.get(input.migrationId);
      if (!row) return err(appError('NOT_FOUND'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      const nextStatus = migrationMachine.next(row.data.status, 'announce');
      if (!nextStatus.ok) return nextStatus;

      const nowMs = ctx.clock.now();
      const all = collectAllMigrations(repo);
      const cooldown = checkCooldownAndRate(all, row.data.subject, nowMs);
      if (!cooldown.ok) return cooldown;

      // V07: copy step completed for >= 99% of public records before announce unless explicitly accepted.
      const total = row.data.copyProgress.records + row.data.copyProgress.tombstones;
      if (total > 0 && !input.acceptPartialCopy) {
        const ratio = row.data.copyProgress.delivered / total;
        if (ratio < MOVE_COPY_MIN_RATIO) {
          return err(appError('PRECONDITION_FAILED', { params: { delivered: row.data.copyProgress.delivered, total } }));
        }
      }

      const signerKey = options.localSignerKey ?? options.localSubject;
      // V01 + V08: signing key must be active in portable doc for >= 24 h.
      if (options.checkSignerKey) {
        const status = await options.checkSignerKey(row.data.subject, signerKey, nowMs);
        if (!status.active) return migrationErr('FEDERATION_MOVE_SIGNER_INVALID', { reason: 'key_inactive' });
        if (status.firstSeenAtMs !== undefined && nowMs - status.firstSeenAtMs < MOVE_KEY_MIN_AGE_MS) {
          return migrationErr('FEDERATION_MOVE_SIGNER_INVALID', { reason: 'key_too_young' });
        }
      }

      const now = toIso(nowMs);
      const effectiveAt = toIso(nowMs + MOVE_VETO_WINDOW_MS);
      let moveCid: string;
      if (options.publishStatement) {
        const pub = await options.publishStatement({
          type: MOVE_TYPE,
          payload: {
            kind: row.data.kind,
            subject: row.data.subject,
            fromRelay: row.data.fromRelay,
            toRelay: row.data.toRelay,
            announcedAt: now,
          },
        });
        if (!pub.ok) return pub;
        moveCid = pub.value.cid;
      } else {
        moveCid = `sha256-${ctx.ids.next().replace(/-/g, '').padEnd(43, 'A').slice(0, 43)}`;
      }

      const updated: MigrationRecord = {
        ...row.data,
        moveCid,
        signerKey,
        announcedAt: now,
        firstReceivedAt: now,
        windowSource: 'own_clock',
        effectiveAt,
        status: nextStatus.value,
        updatedAt: now,
      };
      const saved = repo.put(row.id, updated, { expectedRevision: input.expectedRevision });
      if (!saved.ok) return saved;
      return ok({ migrationId: row.id, revision: saved.value.revision, moveCid, effectiveAt });
    },
  });

  const cancel = defineCommand({
    name: 'federation.migration.cancel',
    module: MIGRATION_MODULE,
    capability: 'federation.migration.cancel',
    idempotent: true,
    input: z.strictObject({
      migrationId: z.string().min(1).max(128),
      expectedRevision: z.int().min(1),
      vetoSignerKey: z.string().min(8).max(200).optional(),
    }),
    async handler(ctx: CommandContext, input) {
      const repo = ctx.tx.repo(migrationRepo);
      const row = repo.get(input.migrationId);
      if (!row) return err(appError('NOT_FOUND'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      const nextStatus = migrationMachine.next(row.data.status, 'cancel');
      if (!nextStatus.ok) return nextStatus;

      const nowMs = ctx.clock.now();
      // Ties go to the veto (nowMs <= effectiveAt).
      if (row.data.status === 'announced' && row.data.effectiveAt !== undefined && nowMs > Date.parse(row.data.effectiveAt)) {
        return migrationErr('FEDERATION_MOVE_VETO_INVALID', { reason: 'window_elapsed' });
      }

      if (row.data.status === 'announced' && row.data.direction === 'own' && options.publishStatement) {
        const pub = await options.publishStatement({
          type: MOVE_CANCEL_TYPE,
          payload: {
            subject: row.data.subject,
            moveCid: row.data.moveCid ?? '',
            cancelledAt: toIso(nowMs),
          },
        });
        if (!pub.ok) return pub;
      }

      const saved = repo.put(
        row.id,
        {
          ...row.data,
          ...(input.vetoSignerKey ? { vetoedBy: input.vetoSignerKey } : {}),
          status: nextStatus.value,
          updatedAt: toIso(nowMs),
        },
        { expectedRevision: input.expectedRevision },
      );
      if (!saved.ok) return saved;
      return ok({ migrationId: row.id, revision: saved.value.revision, status: 'cancelled' as const });
    },
  });

  const receiveMove = defineCommand({
    name: 'federation.migration.receive_move',
    module: MIGRATION_MODULE,
    capability: 'federation.migration.receive',
    idempotent: true,
    input: z.strictObject({
      statement: z.unknown(),
      firstReceivedAt: z.string().optional(),
      source: z.enum(['direct', 'hosted_device', 'peer_relay', 'mailbox', 'import']).default('peer_relay'),
      oldRelayReceipt: z.strictObject({ receivedAt: z.string() }).optional(),
    }),
    async handler(ctx: CommandContext, input) {
      if (input.statement === null || typeof input.statement !== 'object' || Array.isArray(input.statement)) {
        return err(federationSignatureErrors.make('FED_SIGNATURE_INVALID'));
      }
      const verified = verifyProtocolEnvelope(JSON.stringify(input.statement));
      if (!verified.ok) return err(federationSignatureErrors.make('FED_SIGNATURE_INVALID'));
      const env = input.statement as ProtocolEnvelope;
      const { cid, author, signerKey } = verified.value;
      const payload = (env.payload ?? {}) as Record<string, unknown>;
      const nowMs = ctx.clock.now();
      const firstReceiptMs = input.firstReceivedAt ? Date.parse(input.firstReceivedAt) : nowMs;
      const now = toIso(nowMs);
      const repo = ctx.tx.repo(migrationRepo);
      const all = collectAllMigrations(repo);

      // Handle move_cancel/v1 veto.
      if (env.type === MOVE_CANCEL_TYPE) {
        const subject = typeof payload['subject'] === 'string' ? payload['subject'] : author;
        const targetMoveCid = typeof payload['moveCid'] === 'string' ? payload['moveCid'] : undefined;
        const target = all.find(
          (r) =>
            r.data.subject === subject &&
            r.data.status === 'announced' &&
            (targetMoveCid === undefined || r.data.moveCid === targetMoveCid),
        );
        if (!target) return migrationErr('FEDERATION_MOVE_VETO_INVALID', { reason: 'no_announced_move' });
        if (options.checkSignerKey) {
          const status = await options.checkSignerKey(subject, signerKey, nowMs);
          if (!status.active) return migrationErr('FEDERATION_MOVE_VETO_INVALID', { reason: 'signer_inactive' });
        }
        // V06: veto must be signed by another device key of the subject and received <= effectiveAt.
        if (author !== subject || (target.data.signerKey !== undefined && signerKey === target.data.signerKey)) {
          return migrationErr('FEDERATION_MOVE_VETO_INVALID', { reason: 'must_be_other_device_key' });
        }
        if (target.data.effectiveAt !== undefined && firstReceiptMs > Date.parse(target.data.effectiveAt)) {
          return migrationErr('FEDERATION_MOVE_VETO_INVALID', { reason: 'window_elapsed' });
        }
        const saved = repo.put(
          target.id,
          { ...target.data, status: 'cancelled', vetoedBy: signerKey, updatedAt: now },
          { expectedRevision: target.revision },
        );
        if (!saved.ok) return saved;
        return ok({
          migrationId: target.id,
          status: 'cancelled' as const,
          effectiveAt: target.data.effectiveAt ?? now,
        });
      }

      if (env.type !== MOVE_TYPE) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'statement.type', code: 'wrong_type' }] }));
      }

      // Idempotent by moveCid: keeps original firstReceivedAt and effectiveAt.
      const dup = all.find((r) => r.data.moveCid === cid);
      if (dup) {
        return ok({
          migrationId: dup.id,
          status: dup.data.status,
          effectiveAt: dup.data.effectiveAt ?? now,
          ...(dup.data.conflictId ? { conflictId: dup.data.conflictId } : {}),
        });
      }

      const kind: MigrationKind = payload['kind'] === 'relay' ? 'relay' : 'account';
      const subject = typeof payload['subject'] === 'string' ? payload['subject'] : author;
      const fromRelay = typeof payload['fromRelay'] === 'string' ? payload['fromRelay'] : '';
      const toRelay = typeof payload['toRelay'] === 'string' ? payload['toRelay'] : '';
      const announcedAt = typeof payload['announcedAt'] === 'string' ? payload['announcedAt'] : env.createdAt;
      const announcedMs = Date.parse(announcedAt);
      if (!subject || !fromRelay || !toRelay || fromRelay === toRelay || Number.isNaN(announcedMs)) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'statement.payload', code: 'invalid_move_payload' }] }));
      }

      // V04: never accept announcedAt > now + 10 min; direct/hosted_device receivers require |announcedAt - now| <= 10 min.
      if (announcedMs > nowMs + MOVE_DIRECT_CLOCK_SKEW_MS) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'announcedAt', code: 'future_timestamp' }] }));
      }
      if ((input.source === 'direct' || input.source === 'hosted_device') && Math.abs(announcedMs - nowMs) > MOVE_DIRECT_CLOCK_SKEW_MS) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'announcedAt', code: 'direct_skew_exceeded' }] }));
      }

      // V05: relay move signed by pinned relay key and new base URL passes V01.
      if (kind === 'relay') {
        const pPage = ctx.tx.repo(peerRepo).query({ where: { relayId: subject }, limit: 10 });
        const peer = pPage.ok ? pPage.value.items[0] : undefined;
        if (peer && peer.data.relayKey !== signerKey) {
          return trustErr('FEDERATION_KEY_MISMATCH');
        }
        const validUrl = await validatePeerBaseUrl(toRelay);
        if (!validUrl.ok) return validUrl;
      } else if (author !== subject) {
        return migrationErr('FEDERATION_MOVE_SIGNER_INVALID', { reason: 'author_subject_mismatch' });
      }

      // V01 + V08: check signer active in subject's portable doc at receiver time and key first-seen age.
      let keyFirstSeenAtMs: number | undefined;
      if (kind === 'account' && options.checkSignerKey) {
        const status = await options.checkSignerKey(subject, signerKey, nowMs);
        if (!status.active) return migrationErr('FEDERATION_MOVE_SIGNER_INVALID', { reason: 'key_inactive' });
        keyFirstSeenAtMs = status.firstSeenAtMs;
      }

      // V04 + V08: veto window starts at oldRelayReceipt or firstReceivedAt (NEVER announcedAt!).
      const windowSource: MigrationWindowSource = input.oldRelayReceipt ? 'old_relay_receipt' : 'first_receipt';
      const windowStartMs = input.oldRelayReceipt ? Date.parse(input.oldRelayReceipt.receivedAt) : firstReceiptMs;
      const effectiveMs = Math.max(
        windowStartMs + MOVE_VETO_WINDOW_MS,
        keyFirstSeenAtMs !== undefined ? keyFirstSeenAtMs + MOVE_KEY_MIN_AGE_MS : 0,
      );
      const effectiveAt = toIso(effectiveMs);

      // Conflicting announced moves for same subject with different targets -> commitment conflict!
      const conflicting = all.find(
        (r) => r.data.subject === subject && r.data.status === 'announced' && r.data.toRelay !== toRelay,
      );
      let conflictId: string | undefined;
      if (conflicting) {
        if (options.onConflictingMove) {
          const res = await options.onConflictingMove({
            subject,
            subjectRef: `move:${subject}`,
            candidates: [env],
          });
          conflictId = res.conflictId;
        } else {
          conflictId = ctx.ids.next();
        }
        repo.put(
          conflicting.id,
          { ...conflicting.data, conflictId, updatedAt: now },
          { expectedRevision: conflicting.revision },
        );
      }

      const migrationId = ctx.ids.next();
      const record: MigrationRecord = {
        id: migrationId,
        tenantId: ctx.tenantId,
        kind,
        direction: 'observed',
        subject,
        fromRelay,
        toRelay,
        moveCid: cid,
        signerKey,
        announcedAt,
        firstReceivedAt: toIso(firstReceiptMs),
        windowSource,
        effectiveAt,
        copyProgress: { records: 0, tombstones: 0, delivered: 0, failed: 0 },
        ...(conflictId ? { conflictId } : {}),
        status: 'announced',
        createdAt: now,
        updatedAt: now,
      };
      const saved = repo.put(migrationId, record, { expectedRevision: 0 });
      if (!saved.ok) return saved;

      return ok({
        migrationId,
        status: 'announced' as const,
        effectiveAt,
        ...(conflictId ? { conflictId } : {}),
      });
    },
  });

  const get = defineQuery({
    name: 'federation.migration.get',
    module: MIGRATION_MODULE,
    capability: 'federation.migration.read',
    input: z.strictObject({
      migrationId: z.string().min(1).max(128).optional(),
    }),
    handler(ctx: QueryContext, input) {
      const repo = ctx.tx.repo(migrationRepo);
      if (input.migrationId !== undefined) {
        const row = repo.get(input.migrationId);
        if (!row) return err(appError('NOT_FOUND'));
        return ok({ migration: { ...row.data, revision: row.revision } });
      }
      const all = collectAllMigrations(repo);
      const current =
        all.find((r) => r.data.direction === 'own' && r.data.subject === options.localSubject && (r.data.status === 'prepared' || r.data.status === 'announced')) ??
        all
          .filter((r) => r.data.direction === 'own' && r.data.subject === options.localSubject)
          .sort((a, b) => Date.parse(b.data.createdAt) - Date.parse(a.data.createdAt))[0];
      if (!current) return err(appError('NOT_FOUND'));
      return ok({ migration: { ...current.data, revision: current.revision } });
    },
  });

  const redirect = defineQuery({
    name: 'federation.migration.redirect',
    module: MIGRATION_MODULE,
    capability: 'federation.migration.read_public',
    input: z.strictObject({
      author: z.string().min(8).max(200),
    }),
    handler(
      ctx: QueryContext,
      input,
    ): Result<{ readonly moved: boolean; readonly toRelay?: string; readonly moveCid?: string; readonly until?: string }, AppError> {
      if (!didKeyDecode(input.author).ok) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'author', code: 'invalid_did' }] }));
      }
      const nowMs = ctx.clock.now();
      const repo = ctx.tx.repo(migrationRepo);
      const active = collectAllMigrations(repo)
        .filter(
          (r) =>
            r.data.subject === input.author &&
            r.data.status === 'effective' &&
            r.data.redirectUntil !== undefined &&
            Date.parse(r.data.redirectUntil) > nowMs,
        )
        .sort((a, b) => Date.parse(b.data.effectiveAt ?? '') - Date.parse(a.data.effectiveAt ?? ''))[0];
      if (!active) return ok({ moved: false });
      return ok({
        moved: true,
        toRelay: active.data.toRelay,
        ...(active.data.moveCid ? { moveCid: active.data.moveCid } : {}),
        ...(active.data.redirectUntil ? { until: active.data.redirectUntil } : {}),
      });
    },
  });

  return {
    prepare,
    copy,
    announce,
    cancel,
    receiveMove,
    get,
    redirect,
    all: [prepare, copy, announce, cancel, receiveMove, get, redirect] as const,
  };
}
