// F02.S03.M02 Cycle locks: local reservations plus signed reservation statements (ADR-0016, ADR-0007).
// No distributed lock exists: a reservation prevents conflicts inside the reserving vault only; across vaults it is signed promise evidence.
import {
  appError,
  defineCommand,
  defineErrors,
  defineEvent,
  defineQuery,
  defineRepo,
  err,
  ok,
  z,
  type AppError,
  type CommandContext,
  type Result,
} from '@classrup/kernel';
import { classification } from '@classrup/privacy';
import {
  DAY_MS,
  MAX_TOTAL_WINDOW_MS,
  compareLex,
  computeContentCid,
  formatIsoMs,
  isClaimedTimeFromFuture,
  mutinyCidSchema,
  mutinyDidSchema,
  mutinyIdSchema,
  mutinyTimestampSchema,
  paginateItems,
  provenanceSchema,
  requireUserActor,
  subjectTypeCoreSchema,
  tryParseIsoMs,
  verifyInboundEnvelope,
  type MutinyBlockPort,
  type MutinyPublishPort,
  type MutinySyncState,
  type SubjectTypeCore,
} from '../../shared.ts';
import { proposalRevisionRepo } from '../../trade_proposals/counteroffer/index.ts';

export const CYCLE_LOCK_MODULE = 'F02.S03.M02' as const;
export const CYCLE_LOCK_SCHEMA = 'classrup.mutiny.cycle_lock/v1' as const;
export const BAZAAR_RESERVATION_SCHEMA = 'classrup.bazaar.reservation/v1' as const;
export const RESERVATION_RELEASE_ALIAS_SCHEMA = 'classrup.mutiny.reservation_release/v1' as const;
export const BAZAAR_RESERVATION_RELEASE_SCHEMA = 'classrup.bazaar.reservation_release/v1' as const;

const MAX_ACTIVE_OWN_LOCK_SETS = 5;
const MAX_HOLD_TTL_MS = 14 * DAY_MS;

export const cycleLockErrors = defineErrors({
  MUTINY_LOCK_UNAVAILABLE: { status: 409, retryable: false },
  MUTINY_LOCK_CONFLICT: { status: 409, retryable: false },
  MUTINY_LOCK_LIMIT: { status: 409, retryable: false },
  MUTINY_LOCK_EXPIRY_INVALID: { status: 422, retryable: false },
  MUTINY_LOCK_REVISION_STALE: { status: 409, retryable: false },
  MUTINY_LOCK_STATEMENT_INVALID: { status: 422, retryable: false },
});

export const lockStatusSchema = z.enum([
  'active',
  'recovery_held',
  'released',
  'converted',
  'expired',
  'superseded',
  'conflicted',
]);
export type CycleLockStatus = z.output<typeof lockStatusSchema>;

export const lockReleaseReasonSchema = z.enum([
  'declined',
  'withdrawn',
  'cancelled',
  'completed',
  'recovered',
  'item_lost',
  'fork_frozen',
  'superseded',
  'subject_ended',
  'rejected',
  'expired',
]);
export type LockReleaseReason = z.output<typeof lockReleaseReasonSchema>;

export const noticeReleaseReasonSchema = z.enum([
  'released',
  'frozen',
  'owner_override',
  'listing_gone',
  'deal_cancelled',
]);
export type NoticeReleaseReason = z.output<typeof noticeReleaseReasonSchema>;

/** Maps local CycleLock release reason to the canonical `classrup.bazaar.reservation_release/v1` reason enum. */
export function mapReleaseReasonToNoticeReason(
  reason: LockReleaseReason,
  f01Reason?: 'expired' | 'owner_override' | 'listing_gone' | 'deal_cancelled',
): NoticeReleaseReason {
  if (reason === 'fork_frozen') return 'frozen';
  if (reason === 'item_lost') {
    if (f01Reason === 'owner_override' || f01Reason === 'listing_gone' || f01Reason === 'deal_cancelled') {
      return f01Reason;
    }
    return 'released';
  }
  return 'released';
}

export const lockItemLineSchema = z.strictObject({
  inventoryItemId: mutinyIdSchema,
  listingId: mutinyIdSchema,
  listingCid: mutinyCidSchema,
  variantId: mutinyIdSchema.optional(),
  quantity: z.int().min(1).max(99),
  holdId: mutinyIdSchema.optional(),
});
export type LockItemLine = z.output<typeof lockItemLineSchema>;

export const cycleLockSchema = z.strictObject({
  id: mutinyIdSchema,
  tenantId: mutinyIdSchema,
  subjectType: subjectTypeCoreSchema,
  subjectId: mutinyIdSchema,
  giverId: mutinyDidSchema,
  kind: z.enum(['reserve', 'release']),
  direction: z.enum(['own', 'peer']),
  revisionHash: mutinyCidSchema,
  items: z.array(lockItemLineSchema).min(1).max(5),
  expiresAt: mutinyTimestampSchema,
  holdRenewedUntil: mutinyTimestampSchema.optional(),
  issuedAtClaim: mutinyTimestampSchema,
  status: lockStatusSchema,
  releaseReason: lockReleaseReasonSchema.optional(),
  reservationCid: mutinyCidSchema,
  supersedesCid: mutinyCidSchema.optional(),
  releasesCid: mutinyCidSchema.optional(),
  sig: z.string().min(1).max(512),
  provenance: provenanceSchema.optional(),
  revision: z.int().min(1),
  createdAt: mutinyTimestampSchema,
  updatedAt: mutinyTimestampSchema,
});
export type CycleLock = z.output<typeof cycleLockSchema>;

export const cycleLockRepo = defineRepo({
  type: 'mutiny.cycle_lock',
  schema: cycleLockSchema,
  indexes: {
    subject: (d) => d.subjectId,
    reservationCid: (d) => d.reservationCid,
    activeOwn: (d) => (d.direction === 'own' && d.status === 'active' ? d.giverId : null),
    activeKey: (d) => (d.status === 'active' ? `${d.subjectId}\u0000${d.giverId}\u0000${d.direction}` : null),
  },
});

export const CYCLE_LOCK_CLASSIFICATION_MAP: classification.ClassificationMap = Object.freeze({
  schema: CYCLE_LOCK_SCHEMA,
  fields: Object.fromEntries(
    classification.fieldPathsOfZod(cycleLockSchema).map((path) => [path, { class: 'P2' as const }]),
  ),
});
try {
  classification.registerClassification(CYCLE_LOCK_CLASSIFICATION_MAP);
} catch {
  // Idempotent across repeated module loads.
}

export const cycleLockedEvent = defineEvent(
  'mutiny.cycle.locked',
  1,
  'P2',
  z.strictObject({
    lockId: mutinyIdSchema,
    reservationCid: mutinyCidSchema,
    subjectType: subjectTypeCoreSchema,
    subjectId: mutinyIdSchema,
    giverId: mutinyDidSchema,
    direction: z.enum(['own', 'peer']),
    revisionHash: mutinyCidSchema,
    itemCount: z.int().min(1).max(5),
    inventoryItemIds: z.array(mutinyIdSchema).min(1).max(5),
    expiresAt: mutinyTimestampSchema,
  }),
);

export const cycleUnlockedEvent = defineEvent(
  'mutiny.cycle.unlocked',
  1,
  'P2',
  z.strictObject({
    lockId: mutinyIdSchema,
    subjectType: subjectTypeCoreSchema,
    subjectId: mutinyIdSchema,
    giverId: mutinyDidSchema,
    direction: z.enum(['own', 'peer']),
    revisionHash: mutinyCidSchema,
    inventoryItemIds: z.array(mutinyIdSchema).min(1).max(5),
    holdIds: z.array(mutinyIdSchema).max(5).optional(),
    reason: z.enum(['released', 'converted', 'superseded', 'expired', 'item_lost', 'conflict', 'subject_ended']),
  }),
);

export const lockConflictDetectedEvent = defineEvent(
  'mutiny.lock.conflict_detected',
  1,
  'P2',
  z.strictObject({
    giverId: mutinyDidSchema,
    inventoryItemId: mutinyIdSchema,
    subjectIds: z.tuple([mutinyIdSchema, mutinyIdSchema]),
    lockIds: z.tuple([mutinyIdSchema, mutinyIdSchema]),
    detectedAt: mutinyTimestampSchema,
  }),
);

export interface CycleLockInventoryPort {
  hold(input: {
    readonly holder: { readonly type: 'cycle'; readonly id: string };
    readonly ttlMs: number;
    readonly lines: readonly { readonly inventoryItemId: string; readonly quantity: number }[];
  }): Result<{ readonly holdIds: readonly string[]; readonly expiresAt: string }, AppError>;
  issueReservation(input: {
    readonly holdIds: readonly string[];
    readonly audience: readonly { readonly did: string; readonly mailboxId: string }[];
    readonly expiresAt: string;
    readonly ext: Readonly<Record<string, unknown>>;
  }): Promise<Result<{ readonly reservationCid: string; readonly sig: string; readonly syncState: MutinySyncState }, AppError>>
    | Result<{ readonly reservationCid: string; readonly sig: string; readonly syncState: MutinySyncState }, AppError>;
  release(input: { readonly holdIds: readonly string[]; readonly reason: string }): Result<void, AppError>;
  recordPeerReservation?(envelope: unknown): Result<void, AppError>;
}

export interface CycleLockOptions {
  readonly inventoryPort?: CycleLockInventoryPort;
  readonly blockPort?: MutinyBlockPort;
  readonly publishPort?: MutinyPublishPort;
  readonly isSubjectTerminal?: (subjectId: string) => boolean;
}

const inboundReservationPayloadSchema = z.strictObject({
  holder: z.strictObject({ type: z.literal('cycle'), id: mutinyIdSchema }),
  items: z
    .array(
      z.strictObject({
        inventoryItemId: mutinyIdSchema.optional(),
        listingId: mutinyIdSchema,
        listingCid: mutinyCidSchema,
        variantId: mutinyIdSchema.optional(),
        quantity: z.int().min(1).max(99),
      }),
    )
    .min(1)
    .max(5),
  expiresAt: mutinyTimestampSchema,
  ext: z
    .strictObject({
      subjectType: subjectTypeCoreSchema.optional(),
      revisionHash: mutinyCidSchema,
      supersedesCid: mutinyCidSchema.optional(),
    })
    .optional(),
});

const inboundReleaseNoticePayloadSchema = z.strictObject({
  releasesCid: mutinyCidSchema,
  holder: z.strictObject({ type: z.literal('cycle'), id: mutinyIdSchema }),
  reason: noticeReleaseReasonSchema,
});

export function cycleLockDefinitions(options: CycleLockOptions = {}) {
  function releaseOwnAndPeerForSubject(
    ctx: CommandContext,
    subjectType: SubjectTypeCore,
    subjectId: string,
    reason: LockReleaseReason,
  ): Result<{ readonly releasedOwn: number; readonly closedPeer: number }, AppError> {
    const nowIso = formatIsoMs(ctx.clock.now());
    const repo = ctx.tx.repo(cycleLockRepo);
    const res = repo.query({ where: { subject: subjectId }, limit: 32 });
    if (!res.ok) return res;
    let releasedOwn = 0;
    let closedPeer = 0;

    for (const row of res.value.items) {
      const lock = row.data;
      if (lock.status !== 'active' && lock.status !== 'recovery_held') continue;
      if (lock.direction === 'own') {
        const holdIds = lock.items.map((it) => it.holdId).filter((h): h is string => h !== undefined);
        if (options.inventoryPort && holdIds.length > 0) {
          const rel = options.inventoryPort.release({ holdIds, reason });
          if (!rel.ok) return rel;
        }
        const updated: CycleLock = {
          ...lock,
          status: 'released',
          releaseReason: reason,
          revision: row.revision + 1,
          updatedAt: nowIso,
        };
        const saved = repo.put(row.id, updated, { expectedRevision: row.revision });
        if (!saved.ok) return saved;
        releasedOwn += 1;

        ctx.emit(cycleUnlockedEvent, {
          aggregate: { type: 'cycle_lock', id: row.id },
          revision: saved.value.revision,
          payload: {
            lockId: row.id,
            subjectType,
            subjectId,
            giverId: lock.giverId,
            direction: 'own',
            revisionHash: lock.revisionHash,
            inventoryItemIds: lock.items.map((it) => it.inventoryItemId),
            holdIds,
            reason: reason === 'fork_frozen' ? 'conflict' : 'released',
          },
        });
      } else {
        const updated: CycleLock = {
          ...lock,
          status: 'expired',
          releaseReason: 'subject_ended',
          revision: row.revision + 1,
          updatedAt: nowIso,
        };
        const saved = repo.put(row.id, updated, { expectedRevision: row.revision });
        if (!saved.ok) return saved;
        closedPeer += 1;

        ctx.emit(cycleUnlockedEvent, {
          aggregate: { type: 'cycle_lock', id: row.id },
          revision: saved.value.revision,
          payload: {
            lockId: row.id,
            subjectType,
            subjectId,
            giverId: lock.giverId,
            direction: 'peer',
            revisionHash: lock.revisionHash,
            inventoryItemIds: lock.items.map((it) => it.inventoryItemId),
            reason: 'subject_ended',
          },
        });
      }
    }
    return ok({ releasedOwn, closedPeer });
  }

  const reserve = defineCommand({
    name: 'mutiny.lock.reserve',
    module: CYCLE_LOCK_MODULE,
    capability: 'mutiny.lock.reserve',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      subjectType: subjectTypeCoreSchema,
      subjectId: mutinyIdSchema,
      revisionHash: mutinyCidSchema,
      items: z
        .array(
          z.strictObject({
            inventoryItemId: mutinyIdSchema,
            listingId: mutinyIdSchema.optional(),
            listingCid: mutinyCidSchema.optional(),
            variantId: mutinyIdSchema.optional(),
            quantity: z.int().min(1).max(99),
          }),
        )
        .min(1)
        .max(5),
      consentDeadline: mutinyTimestampSchema,
      executionWindowMs: z.int().min(DAY_MS).max(23 * DAY_MS),
      audience: z
        .array(z.strictObject({ did: mutinyDidSchema, mailboxId: mutinyIdSchema }))
        .min(1)
        .max(10),
    }),
    async handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const giverId = actor.value;
      const nowMs = ctx.clock.now();
      const nowIso = formatIsoMs(nowMs);

      // V02: expiry validation.
      const consentDeadlineMs = tryParseIsoMs(input.consentDeadline);
      if (consentDeadlineMs === null || consentDeadlineMs <= nowMs) {
        return err(cycleLockErrors.make('MUTINY_LOCK_EXPIRY_INVALID'));
      }
      const targetExpiryMs = Math.min(consentDeadlineMs + input.executionWindowMs, nowMs + MAX_TOTAL_WINDOW_MS);
      if (targetExpiryMs <= nowMs || targetExpiryMs - nowMs > MAX_TOTAL_WINDOW_MS) {
        return err(cycleLockErrors.make('MUTINY_LOCK_EXPIRY_INVALID'));
      }
      const expiresAt = formatIsoMs(targetExpiryMs);

      // V04: check revisionHash against stored head revision when revisions exist.
      const revQ = ctx.tx.repo(proposalRevisionRepo).query({ where: { subject: input.subjectId }, limit: 32 });
      if (revQ.ok && revQ.value.items.length > 0) {
        const nonForked = revQ.value.items
          .map((r) => r.data)
          .filter((r) => !r.forked)
          .sort((a, b) => a.revisionNo - b.revisionNo);
        const head = nonForked[nonForked.length - 1];
        if (head && head.contentHash !== input.revisionHash) {
          return err(cycleLockErrors.make('MUTINY_LOCK_REVISION_STALE'));
        }
      }

      const repo = ctx.tx.repo(cycleLockRepo);
      const activeOwnQ = repo.query({ where: { activeOwn: giverId }, limit: 20 });
      if (!activeOwnQ.ok) return activeOwnQ;
      const activeOwnLocks = activeOwnQ.value.items.filter((r) => {
        const exp = tryParseIsoMs(r.data.expiresAt);
        return exp !== null && exp > nowMs;
      });

      // Idempotent repeat for same (subjectId, revisionHash).
      const existingSameSubject = activeOwnLocks.find((r) => r.data.subjectId === input.subjectId);
      if (existingSameSubject && existingSameSubject.data.revisionHash === input.revisionHash) {
        return ok({
          lockId: existingSameSubject.id as string,
          reservationCid: existingSameSubject.data.reservationCid,
          expiresAt: existingSameSubject.data.expiresAt,
          holdIds: existingSameSubject.data.items.map((it) => it.holdId).filter((h): h is string => h !== undefined),
          syncState: 'local_committed' as MutinySyncState,
        });
      }

      // V03: cap 5 active own reservation sets.
      if (!existingSameSubject && activeOwnLocks.length >= MAX_ACTIVE_OWN_LOCK_SETS) {
        return err(cycleLockErrors.make('MUTINY_LOCK_LIMIT'));
      }

      // Check local item conflicts against other active own locks (without revealing the other subjectId).
      const requestedItemIds = new Set(input.items.map((it) => it.inventoryItemId));
      for (const other of activeOwnLocks) {
        if (other.data.subjectId === input.subjectId) continue;
        if (other.data.items.some((it) => requestedItemIds.has(it.inventoryItemId))) {
          return err(cycleLockErrors.make('MUTINY_LOCK_CONFLICT'));
        }
      }

      // Process items in ascending inventoryItemId order for deterministic all-or-nothing hold acquisition.
      const sortedItems = [...input.items].sort((a, b) => compareLex(a.inventoryItemId, b.inventoryItemId));
      const ttlMs = Math.min(targetExpiryMs - nowMs, MAX_HOLD_TTL_MS);
      const supersedesCid = existingSameSubject?.data.reservationCid;

      let holdIds: string[];
      let holdRenewedUntil = formatIsoMs(nowMs + ttlMs);
      let reservationCid: string;
      let sig: string;
      let syncState: MutinySyncState = 'local_committed';

      if (options.inventoryPort) {
        const held = options.inventoryPort.hold({
          holder: { type: 'cycle', id: input.subjectId },
          ttlMs,
          lines: sortedItems.map((it) => ({ inventoryItemId: it.inventoryItemId, quantity: it.quantity })),
        });
        if (!held.ok) {
          return err(cycleLockErrors.make('MUTINY_LOCK_UNAVAILABLE'));
        }
        holdIds = [...held.value.holdIds];
        holdRenewedUntil = held.value.expiresAt;
        const issued = await options.inventoryPort.issueReservation({
          holdIds,
          audience: input.audience,
          expiresAt,
          ext: {
            subjectType: input.subjectType,
            revisionHash: input.revisionHash,
            ...(supersedesCid !== undefined ? { supersedesCid } : {}),
          },
        });
        if (!issued.ok) return issued;
        reservationCid = issued.value.reservationCid;
        sig = issued.value.sig;
        syncState = issued.value.syncState;
      } else {
        holdIds = sortedItems.map(() => ctx.ids.next());
        reservationCid = computeContentCid({
          type: BAZAAR_RESERVATION_SCHEMA,
          holder: { type: 'cycle', id: input.subjectId },
          giverId,
          revisionHash: input.revisionHash,
          items: sortedItems,
          expiresAt,
        });
        sig = `local:${reservationCid}`;
      }

      // Supersede prior own active lock for the same subject if present.
      if (existingSameSubject) {
        const oldHoldIds = existingSameSubject.data.items
          .map((it) => it.holdId)
          .filter((h): h is string => h !== undefined);
        if (options.inventoryPort && oldHoldIds.length > 0) {
          options.inventoryPort.release({ holdIds: oldHoldIds, reason: 'superseded' });
        }
        const supSave = repo.put(
          existingSameSubject.id,
          {
            ...existingSameSubject.data,
            status: 'superseded',
            releaseReason: 'superseded',
            revision: existingSameSubject.revision + 1,
            updatedAt: nowIso,
          },
          { expectedRevision: existingSameSubject.revision },
        );
        if (!supSave.ok) return supSave;
        ctx.emit(cycleUnlockedEvent, {
          aggregate: { type: 'cycle_lock', id: existingSameSubject.id },
          revision: supSave.value.revision,
          payload: {
            lockId: existingSameSubject.id,
            subjectType: input.subjectType,
            subjectId: input.subjectId,
            giverId,
            direction: 'own',
            revisionHash: existingSameSubject.data.revisionHash,
            inventoryItemIds: existingSameSubject.data.items.map((it) => it.inventoryItemId),
            holdIds: oldHoldIds,
            reason: 'superseded',
          },
        });
      }

      const lockId = ctx.ids.next();
      const lines: LockItemLine[] = sortedItems.map((it, idx) => ({
        inventoryItemId: it.inventoryItemId,
        listingId: it.listingId ?? it.inventoryItemId,
        listingCid: it.listingCid ?? computeContentCid({ listingId: it.listingId ?? it.inventoryItemId }),
        ...(it.variantId !== undefined ? { variantId: it.variantId } : {}),
        quantity: it.quantity,
        holdId: holdIds[idx],
      }));

      const record: CycleLock = {
        id: lockId,
        tenantId: ctx.tenantId,
        subjectType: input.subjectType,
        subjectId: input.subjectId,
        giverId,
        kind: 'reserve',
        direction: 'own',
        revisionHash: input.revisionHash,
        items: lines,
        expiresAt,
        holdRenewedUntil,
        issuedAtClaim: nowIso,
        status: 'active',
        reservationCid,
        ...(supersedesCid !== undefined ? { supersedesCid } : {}),
        sig,
        revision: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const saved = repo.put(lockId, record, { expectedRevision: 0 });
      if (!saved.ok) return saved;

      ctx.emit(cycleLockedEvent, {
        aggregate: { type: 'cycle_lock', id: lockId },
        revision: saved.value.revision,
        payload: {
          lockId,
          reservationCid,
          subjectType: input.subjectType,
          subjectId: input.subjectId,
          giverId,
          direction: 'own',
          revisionHash: input.revisionHash,
          itemCount: lines.length,
          inventoryItemIds: lines.map((l) => l.inventoryItemId),
          expiresAt,
        },
      });

      return ok({ lockId, reservationCid, expiresAt, holdIds, syncState });
    },
  });

  const release = defineCommand({
    name: 'mutiny.lock.release',
    module: CYCLE_LOCK_MODULE,
    capability: 'mutiny.lock.release',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      lockId: mutinyIdSchema,
      expectedRevision: z.int().min(1),
      reason: lockReleaseReasonSchema,
    }),
    async handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const principal = actor.value;
      const nowIso = formatIsoMs(ctx.clock.now());

      const repo = ctx.tx.repo(cycleLockRepo);
      const found = repo.get(input.lockId);
      if (!found) return err(appError('NOT_FOUND'));
      if (found.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: found.revision } }));
      }
      const lock = found.data;
      if (lock.direction !== 'own' || lock.giverId !== principal) {
        return err(appError('FORBIDDEN'));
      }
      if (lock.status !== 'active' && lock.status !== 'recovery_held') {
        return err(appError('CONFLICT_STATE', { params: { status: lock.status } }));
      }

      const holdIds = lock.items.map((it) => it.holdId).filter((h): h is string => h !== undefined);
      if (options.inventoryPort && holdIds.length > 0) {
        const rel = options.inventoryPort.release({ holdIds, reason: input.reason });
        if (!rel.ok) return rel;
      }

      let syncState: MutinySyncState = 'local_committed';
      if (options.publishPort) {
        const noticeReason = mapReleaseReasonToNoticeReason(input.reason);
        const pub = await options.publishPort.publish({
          type: RESERVATION_RELEASE_ALIAS_SCHEMA,
          audience: 'participants',
          stream: `thr:${lock.subjectId}`,
          payload: {
            releasesCid: lock.reservationCid,
            holder: { type: 'cycle', id: lock.subjectId },
            reason: noticeReason,
          },
        });
        if (!pub.ok) return pub;
        syncState = pub.value.syncState;
      }

      const updated: CycleLock = {
        ...lock,
        status: 'released',
        releaseReason: input.reason,
        revision: found.revision + 1,
        updatedAt: nowIso,
      };
      const saved = repo.put(found.id, updated, { expectedRevision: found.revision });
      if (!saved.ok) return saved;

      ctx.emit(cycleUnlockedEvent, {
        aggregate: { type: 'cycle_lock', id: found.id },
        revision: saved.value.revision,
        payload: {
          lockId: found.id,
          subjectType: lock.subjectType,
          subjectId: lock.subjectId,
          giverId: lock.giverId,
          direction: 'own',
          revisionHash: lock.revisionHash,
          inventoryItemIds: lock.items.map((it) => it.inventoryItemId),
          holdIds,
          reason: input.reason === 'fork_frozen' ? 'conflict' : 'released',
        },
      });

      return ok({ lockId: found.id, revision: saved.value.revision, status: 'released' as const, syncState });
    },
  });

  const ingest = defineCommand({
    name: 'mutiny.lock.ingest',
    module: CYCLE_LOCK_MODULE,
    capability: 'mutiny.lock.ingest',
    idempotent: true,
    input: z.strictObject({
      envelope: z.unknown(),
      provenance: provenanceSchema.optional(),
    }),
    async handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const localPrincipal = actor.value;
      const nowMs = ctx.clock.now();
      const nowIso = formatIsoMs(nowMs);

      const verified = await verifyInboundEnvelope(input.envelope, { now: nowMs });
      if (!verified.ok) {
        return err(cycleLockErrors.make('MUTINY_LOCK_STATEMENT_INVALID'));
      }
      const env = verified.value;
      if (isClaimedTimeFromFuture(env.createdAt, nowMs)) {
        return err(cycleLockErrors.make('MUTINY_LOCK_STATEMENT_INVALID'));
      }
      if (options.blockPort?.isBlocked(localPrincipal, env.author)) {
        return ok({ accepted: false, status: 'ignored' });
      }

      const repo = ctx.tx.repo(cycleLockRepo);

      // Handle release notices (alias or canonical bazaar release with holder.type === 'cycle').
      if (env.type === RESERVATION_RELEASE_ALIAS_SCHEMA || env.type === BAZAAR_RESERVATION_RELEASE_SCHEMA) {
        const parsed = inboundReleaseNoticePayloadSchema.safeParse(env.payload);
        if (!parsed.success) {
          return err(cycleLockErrors.make('MUTINY_LOCK_STATEMENT_INVALID'));
        }
        const payload = parsed.data;
        const targetQ = repo.query({ where: { reservationCid: payload.releasesCid }, limit: 2 });
        if (!targetQ.ok) return targetQ;
        const target = targetQ.value.items[0];
        // V08: ignore release notice if target reservation is missing, wrong signer/subject, or not active.
        if (
          !target ||
          target.data.giverId !== env.author ||
          target.data.subjectId !== payload.holder.id ||
          target.data.status !== 'active'
        ) {
          return ok({ accepted: false, status: 'ignored' });
        }
        options.inventoryPort?.recordPeerReservation?.(input.envelope);
        const updated: CycleLock = {
          ...target.data,
          status: 'released',
          releaseReason: payload.reason === 'frozen' ? 'fork_frozen' : 'withdrawn',
          releasesCid: payload.releasesCid,
          revision: target.revision + 1,
          updatedAt: nowIso,
        };
        const saved = repo.put(target.id, updated, { expectedRevision: target.revision });
        if (!saved.ok) return saved;

        ctx.emit(cycleUnlockedEvent, {
          aggregate: { type: 'cycle_lock', id: target.id },
          revision: saved.value.revision,
          payload: {
            lockId: target.id,
            subjectType: target.data.subjectType,
            subjectId: target.data.subjectId,
            giverId: target.data.giverId,
            direction: 'peer',
            revisionHash: target.data.revisionHash,
            inventoryItemIds: target.data.items.map((it) => it.inventoryItemId),
            reason: 'released',
          },
        });
        return ok({ lockId: target.id, accepted: true, status: 'released' });
      }

      if (env.type !== BAZAAR_RESERVATION_SCHEMA) {
        return err(appError('UNSUPPORTED_SCHEMA_VERSION', { params: { type: env.type } }));
      }

      const parsed = inboundReservationPayloadSchema.safeParse(env.payload);
      if (!parsed.success || !parsed.data.ext?.revisionHash) {
        return err(cycleLockErrors.make('MUTINY_LOCK_STATEMENT_INVALID'));
      }
      const payload = parsed.data;
      const ext = payload.ext!;
      const subjectId = payload.holder.id;
      const subjectType: SubjectTypeCore = ext.subjectType ?? 'cycle';
      const expMs = tryParseIsoMs(payload.expiresAt);
      if (expMs === null || expMs <= nowMs) {
        return err(cycleLockErrors.make('MUTINY_LOCK_STATEMENT_INVALID'));
      }

      // Dedupe by reservationCid.
      const dupQ = repo.query({ where: { reservationCid: env.cid }, limit: 2 });
      if (!dupQ.ok) return dupQ;
      if (dupQ.value.items[0]) {
        return ok({ lockId: dupQ.value.items[0].id, accepted: true, status: dupQ.value.items[0].data.status });
      }

      options.inventoryPort?.recordPeerReservation?.(input.envelope);

      const lockId = ctx.ids.next();
      const lines: LockItemLine[] = payload.items.map((it) => ({
        inventoryItemId: it.inventoryItemId ?? it.listingId,
        listingId: it.listingId,
        listingCid: it.listingCid,
        ...(it.variantId !== undefined ? { variantId: it.variantId } : {}),
        quantity: it.quantity,
      }));

      // V07: Check for conflicting active unexpired reservations by the same giver on another non-terminal subject.
      const allLocksQ = repo.query({ limit: 500 });
      if (!allLocksQ.ok) return allLocksQ;
      let conflictOther: { readonly id: string; readonly revision: number; readonly data: CycleLock; readonly itemId: string } | undefined;
      for (const other of allLocksQ.value.items) {
        const od = other.data;
        if (od.giverId !== env.author || od.subjectId === subjectId || od.status !== 'active') continue;
        const otherExp = tryParseIsoMs(od.expiresAt);
        if (otherExp === null || otherExp <= nowMs) continue;
        if (options.isSubjectTerminal?.(od.subjectId)) continue;
        const colliding = lines.find((ln) => od.items.some((oi) => oi.listingId === ln.listingId && oi.variantId === ln.variantId));
        if (colliding) {
          conflictOther = { id: other.id, revision: other.revision, data: od, itemId: colliding.inventoryItemId };
          break;
        }
      }

      const status: CycleLockStatus = conflictOther ? 'conflicted' : 'active';
      const record: CycleLock = {
        id: lockId,
        tenantId: ctx.tenantId,
        subjectType,
        subjectId,
        giverId: env.author,
        kind: 'reserve',
        direction: 'peer',
        revisionHash: ext.revisionHash,
        items: lines,
        expiresAt: payload.expiresAt,
        issuedAtClaim: env.createdAt,
        status,
        reservationCid: env.cid,
        ...(ext.supersedesCid !== undefined ? { supersedesCid: ext.supersedesCid } : {}),
        sig: env.sig,
        provenance: { ...input.provenance, receivedAt: nowIso, verifiedAt: nowIso },
        revision: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const saved = repo.put(lockId, record, { expectedRevision: 0 });
      if (!saved.ok) return saved;

      if (conflictOther) {
        const markOther = repo.put(
          conflictOther.id,
          { ...conflictOther.data, status: 'conflicted', revision: conflictOther.revision + 1, updatedAt: nowIso },
          { expectedRevision: conflictOther.revision },
        );
        if (!markOther.ok) return markOther;
        // Release own locks of both conflicting subjects with fork_frozen in the same transaction.
        const r1 = releaseOwnAndPeerForSubject(ctx, subjectType, subjectId, 'fork_frozen');
        if (!r1.ok) return r1;
        const r2 = releaseOwnAndPeerForSubject(ctx, conflictOther.data.subjectType, conflictOther.data.subjectId, 'fork_frozen');
        if (!r2.ok) return r2;

        ctx.emit(lockConflictDetectedEvent, {
          aggregate: { type: 'cycle_lock', id: lockId },
          revision: 1,
          payload: {
            giverId: env.author,
            inventoryItemId: conflictOther.itemId,
            subjectIds: [conflictOther.data.subjectId, subjectId],
            lockIds: [conflictOther.id, lockId],
            detectedAt: nowIso,
          },
        });
        return ok({ lockId, accepted: true, status: 'conflicted' });
      }

      ctx.emit(cycleLockedEvent, {
        aggregate: { type: 'cycle_lock', id: lockId },
        revision: saved.value.revision,
        payload: {
          lockId,
          reservationCid: env.cid,
          subjectType,
          subjectId,
          giverId: env.author,
          direction: 'peer',
          revisionHash: ext.revisionHash,
          itemCount: lines.length,
          inventoryItemIds: lines.map((l) => l.inventoryItemId),
          expiresAt: payload.expiresAt,
        },
      });
      return ok({ lockId, accepted: true, status: 'active' });
    },
  });

  const releaseForSubject = defineCommand({
    name: 'mutiny.lock.release_for_subject',
    module: CYCLE_LOCK_MODULE,
    capability: 'mutiny.lock.release_for_subject',
    idempotent: true,
    input: z.strictObject({
      subjectType: subjectTypeCoreSchema,
      subjectId: mutinyIdSchema,
      reason: z.enum(['declined', 'withdrawn', 'cancelled', 'rejected', 'expired', 'fork_frozen', 'subject_ended']),
    }),
    handler(ctx, input) {
      return releaseOwnAndPeerForSubject(ctx, input.subjectType, input.subjectId, input.reason);
    },
  });

  const getForSubject = defineQuery({
    name: 'mutiny.lock.get_for_subject',
    module: CYCLE_LOCK_MODULE,
    capability: 'mutiny.lock.read',
    input: z.strictObject({
      subjectType: subjectTypeCoreSchema,
      subjectId: mutinyIdSchema,
      expectedGivers: z.array(mutinyDidSchema).max(8).optional(),
    }),
    handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const nowMs = ctx.clock.now();
      const res = ctx.tx.repo(cycleLockRepo).query({ where: { subject: input.subjectId }, limit: 32 });
      if (!res.ok) return res;
      const locks = res.value.items.map((r) => r.data).filter((l) => l.subjectType === input.subjectType);
      if (locks.length === 0) return err(appError('NOT_FOUND'));

      const activeUnexpired = locks.filter((l) => {
        if (l.status !== 'active') return false;
        const exp = tryParseIsoMs(l.expiresAt);
        return exp !== null && exp > nowMs;
      });
      const activeGivers = new Set(activeUnexpired.map((l) => l.giverId));
      const allGiversReserved = input.expectedGivers
        ? input.expectedGivers.every((g) => activeGivers.has(g))
        : activeUnexpired.length > 0;
      const sortedExpiries = activeUnexpired.map((l) => l.expiresAt).sort(compareLex);
      const ownActive = activeUnexpired.find((l) => l.direction === 'own');

      return ok({
        locks,
        allGiversReserved,
        ...(sortedExpiries[0] !== undefined ? { earliestExpiry: sortedExpiries[0] } : {}),
        ...(ownActive?.holdRenewedUntil !== undefined ? { holdRenewedUntil: ownActive.holdRenewedUntil } : {}),
      });
    },
  });

  const listActiveOwn = defineQuery({
    name: 'mutiny.lock.list_active_own',
    module: CYCLE_LOCK_MODULE,
    capability: 'mutiny.lock.read',
    input: z.strictObject({
      cursor: z.string().max(64).optional(),
      limit: z.int().min(1).max(50).optional(),
    }),
    handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const nowMs = ctx.clock.now();
      const res = ctx.tx.repo(cycleLockRepo).query({ where: { activeOwn: actor.value }, limit: 100 });
      if (!res.ok) return res;
      const items = res.value.items
        .map((r) => r.data)
        .filter((l) => {
          const exp = tryParseIsoMs(l.expiresAt);
          return exp !== null && exp > nowMs;
        });
      return ok(paginateItems(items, input.cursor, input.limit ?? 50));
    },
  });

  return {
    reserve,
    release,
    ingest,
    releaseForSubject,
    getForSubject,
    listActiveOwn,
    all: [reserve, release, ingest, releaseForSubject, getForSubject, listActiveOwn] as const,
  };
}
