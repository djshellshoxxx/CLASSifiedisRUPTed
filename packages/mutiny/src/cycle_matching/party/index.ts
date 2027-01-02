// F02.S02.M04 Matching participant eligibility (ADR-0016 local-first).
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
  type Result,
} from '@classrup/kernel';
import { classification } from '@classrup/privacy';
import { assertPublicCell, bucketBetween, discoveryGeoErrors } from '@classrup/discovery';
import {
  DAY_MS,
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
  tryParseIsoMs,
  verifyInboundEnvelope,
  type MutinyBlockPort,
  type MutinyFederationConsentPort,
  type MutinyPublishPort,
  type MutinySyncState,
} from '../../shared.ts';

export const MATCHING_PARTY_MODULE = 'F02.S02.M04' as const;
export const MATCHING_PROFILE_SCHEMA = 'classrup.mutiny.matching_profile/v1' as const;
export const CURRENT_OPTIN_DISCLOSURE_VERSION = 'mutiny.matching.optin.v1' as const;

const MAX_EXCLUSIONS = 200;
const MAX_PAUSE_DAYS = 90;

export const matchingProfileErrors = defineErrors({
  MUTINY_OPTIN_REQUIRED: { status: 422, retryable: false },
  MUTINY_PROFILE_REGION_REQUIRED: { status: 422, retryable: false },
  MUTINY_EXCLUSION_LIMIT: { status: 422, retryable: false },
  MUTINY_PROJECTION_INVALID: { status: 422, retryable: false },
});

/** Single distance ordinal representation of LocalMutiny over F06.S02.M01 bucket enum (N8). */
export const DISTANCE_BUCKET_ORDINAL = Object.freeze({
  lt5: 0,
  '5_10': 1,
  '10_25': 2,
  '25_50': 3,
  gt50: 4,
} as const);

export type DistanceBucketName = keyof typeof DISTANCE_BUCKET_ORDINAL;
export type DistanceBucketOrdinal = 0 | 1 | 2 | 3 | 4;

const ORDINAL_TO_BUCKET: readonly DistanceBucketName[] = ['lt5', '5_10', '10_25', '25_50', 'gt50'];

export function distanceBucketToOrdinal(bucket: DistanceBucketName): DistanceBucketOrdinal {
  return DISTANCE_BUCKET_ORDINAL[bucket];
}

export function ordinalToDistanceBucket(ordinal: number): DistanceBucketName {
  if (!Number.isInteger(ordinal) || ordinal < 0 || ordinal > 4) {
    throw new RangeError('Invalid distance bucket ordinal');
  }
  return ORDINAL_TO_BUCKET[ordinal]!;
}

/**
 * Computes pair distance ordinal between two public cells (at most L2 via F06.S02.M01 `assertPublicCell`).
 * An L1-only cell (length 4) counts as at least ordinal 3 (`25_50`).
 */
export function computePairDistanceOrdinal(
  giverCell: string,
  receiverCell: string,
): Result<DistanceBucketOrdinal, AppError> {
  const gCheck = assertPublicCell(giverCell);
  if (!gCheck.ok) return gCheck;
  const rCheck = assertPublicCell(receiverCell);
  if (!rCheck.ok) return rCheck;
  if (giverCell.length === 0 || receiverCell.length === 0) {
    return err(discoveryGeoErrors.make('DISCOVERY_PRECISION_FORBIDDEN'));
  }
  const bucketRes = bucketBetween(giverCell, receiverCell);
  if (!bucketRes.ok) return bucketRes;
  const rawOrdinal = DISTANCE_BUCKET_ORDINAL[bucketRes.value];
  const minForL1: DistanceBucketOrdinal = giverCell.length === 4 || receiverCell.length === 4 ? 3 : 0;
  return ok((rawOrdinal < minForL1 ? minForL1 : rawOrdinal) as DistanceBucketOrdinal);
}

export const matchingProfileProjectionPayloadSchema = z.strictObject({
  optedIn: z.boolean(),
  maxCycleLength: z.int().min(2).max(8),
  maxDistanceBucket: z.int().min(0).max(4),
  acceptsCompensation: z.boolean(),
  regionL1: z.string().min(4).max(4),
  tombstoned: z.boolean().optional(),
});
export type MatchingProfileProjectionPayload = z.output<typeof matchingProfileProjectionPayloadSchema>;

export const matchingProfileSchema = z.strictObject({
  id: mutinyIdSchema,
  tenantId: mutinyIdSchema,
  actorId: mutinyDidSchema,
  origin: z.enum(['local', 'peer_projection']),
  optedIn: z.boolean(),
  optInVersion: z.string().min(1).max(128).optional(),
  optInAt: mutinyTimestampSchema.optional(),
  maxCycleLength: z.int().min(2).max(8),
  maxDistanceBucket: z.int().min(0).max(4),
  acceptsCompensation: z.boolean(),
  pausedUntil: mutinyTimestampSchema.optional(),
  excludedActorIds: z.array(mutinyDidSchema).max(MAX_EXCLUSIONS),
  includeUnknownIdentities: z.boolean(),
  regionL1: z.string().max(4),
  seq: z.int().min(0),
  prev: mutinyCidSchema.optional(),
  projectionCid: mutinyCidSchema.optional(),
  projectionSig: z.string().min(1).max(512).optional(),
  tombstoned: z.boolean(),
  provenance: provenanceSchema.optional(),
  syncState: z.enum(['local_committed', 'prepared', 'transport_acknowledged', 'peer_accepted']).optional(),
  lastPublishedAt: mutinyTimestampSchema.optional(),
  revision: z.int().min(1),
  createdAt: mutinyTimestampSchema,
  updatedAt: mutinyTimestampSchema,
});
export type MatchingProfile = z.output<typeof matchingProfileSchema>;

export const matchingProfileRepo = defineRepo({
  type: 'mutiny.matching_profile',
  schema: matchingProfileSchema,
  indexes: {
    actor: (d) => d.actorId,
    origin: (d) => d.origin,
    actorOrigin: (d) => `${d.actorId}\u0000${d.origin}`,
  },
});

export const MATCHING_PROFILE_CLASSIFICATION_MAP: classification.ClassificationMap = Object.freeze({
  schema: MATCHING_PROFILE_SCHEMA,
  fields: Object.fromEntries(
    classification.fieldPathsOfZod(matchingProfileSchema).map((path) => [
      path,
      {
        class: /^(excludedActorIds|includeUnknownIdentities|pausedUntil)$/.test(path)
          ? ('P3' as const)
          : /^(optedIn|maxCycleLength|maxDistanceBucket|acceptsCompensation|regionL1|seq|prev|projectionCid|projectionSig|tombstoned)$/.test(path)
            ? ('P0' as const)
            : ('P2' as const),
      },
    ]),
  ),
});
try {
  classification.registerClassification(MATCHING_PROFILE_CLASSIFICATION_MAP);
} catch {
  // Idempotent across repeated module loads.
}

export const matchingProfileUpdatedEvent = defineEvent(
  'mutiny.matching_profile.updated',
  1,
  'P2',
  z.strictObject({
    actorId: mutinyDidSchema,
    optedIn: z.boolean(),
    paused: z.boolean(),
    maxCycleLength: z.int().min(2).max(8),
    maxDistanceBucket: z.int().min(0).max(4),
    acceptsCompensation: z.boolean(),
    seq: z.int().min(0),
    origin: z.enum(['local', 'peer_projection']),
  }),
);

export function isProfilePaused(profile: Pick<MatchingProfile, 'pausedUntil'>, nowMs: number): boolean {
  if (!profile.pausedUntil) return false;
  const until = tryParseIsoMs(profile.pausedUntil);
  return until !== null && until > nowMs;
}

/** Pure eligibility predicate used by F02.S02.M03 and F02.S02.M05. */
export function evaluateParticipantEligibility(input: {
  readonly profile: MatchingProfile | undefined;
  readonly localProfile?: MatchingProfile;
  readonly actorId: string;
  readonly cycleLength: number;
  readonly nowMs: number;
  readonly isBlockedLocally?: boolean;
}): { readonly eligible: boolean; readonly reason?: string } {
  const { profile, localProfile, actorId, cycleLength, nowMs, isBlockedLocally } = input;
  if (isBlockedLocally) return { eligible: false, reason: 'BLOCKED_PARTY' };
  if (localProfile?.excludedActorIds.includes(actorId)) return { eligible: false, reason: 'BLOCKED_PARTY' };
  if (!profile || profile.tombstoned || !profile.optedIn) {
    return { eligible: false, reason: 'MUTINY_PARTICIPANT_INELIGIBLE' };
  }
  if (isProfilePaused(profile, nowMs)) {
    return { eligible: false, reason: 'MUTINY_PARTICIPANT_INELIGIBLE' };
  }
  if (!profile.regionL1 || profile.regionL1.length !== 4) {
    return { eligible: false, reason: 'MUTINY_PROFILE_REGION_REQUIRED' };
  }
  if (cycleLength > profile.maxCycleLength) {
    return { eligible: false, reason: 'MUTINY_CYCLE_TOO_LONG' };
  }
  return { eligible: true };
}

export interface MatchingProfileOptions {
  readonly blockPort?: MutinyBlockPort;
  readonly consentPort?: MutinyFederationConsentPort;
  readonly publishPort?: MutinyPublishPort;
  readonly currentOptInVersion?: string;
}

export function matchingProfileDefinitions(options: MatchingProfileOptions = {}) {
  const expectedOptInVersion = options.currentOptInVersion ?? CURRENT_OPTIN_DISCLOSURE_VERSION;

  const update = defineCommand({
    name: 'mutiny.matching_profile.update',
    module: MATCHING_PARTY_MODULE,
    capability: 'mutiny.matching_profile.update',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      optedIn: z.boolean().optional(),
      confirmDisclosure: z.boolean().optional(),
      optInVersion: z.string().min(1).max(128).optional(),
      maxCycleLength: z.int().min(2).max(8).optional(),
      maxDistanceBucket: z.int().min(0).max(4).optional(),
      acceptsCompensation: z.boolean().optional(),
      pausedUntil: mutinyTimestampSchema.nullable().optional(),
      excludedActorIds: z.array(mutinyDidSchema).max(200).optional(),
      includeUnknownIdentities: z.boolean().optional(),
      regionL1: z.string().max(16).optional(),
      expectedRevision: z.int().min(0).optional(),
    }),
    async handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const actorId = actor.value;
      const nowMs = ctx.clock.now();
      const nowIso = formatIsoMs(nowMs);

      const repo = ctx.tx.repo(matchingProfileRepo);
      const foundQuery = repo.query({ where: { actorOrigin: `${actorId}\u0000local` }, limit: 2 });
      if (!foundQuery.ok) return foundQuery;
      const existing = foundQuery.value.items[0];
      const currentRev = existing?.revision ?? 0;

      if (input.expectedRevision !== undefined && input.expectedRevision !== currentRev) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: currentRev } }));
      }

      // V05: excludedActorIds ≤ 200 unique and must not contain self.
      let excludedActorIds = existing?.data.excludedActorIds ?? [];
      if (input.excludedActorIds !== undefined) {
        const unique = [...new Set(input.excludedActorIds)];
        if (unique.length > MAX_EXCLUSIONS || unique.includes(actorId)) {
          return err(matchingProfileErrors.make('MUTINY_EXCLUSION_LIMIT'));
        }
        excludedActorIds = unique;
      }

      // V06: pausedUntil must be in future and ≤ now + 90 d.
      let pausedUntil = existing?.data.pausedUntil;
      if (input.pausedUntil === null) {
        pausedUntil = undefined;
      } else if (input.pausedUntil !== undefined) {
        const ms = tryParseIsoMs(input.pausedUntil);
        if (ms === null || ms <= nowMs || ms > nowMs + MAX_PAUSE_DAYS * DAY_MS) {
          return err(appError('VALIDATION_FAILED', { params: { field: 'pausedUntil' } }));
        }
        pausedUntil = input.pausedUntil;
      }

      // V09: regionL1 must pass assertPublicCell and be exactly 4 characters when supplied or opting in.
      const regionL1 = input.regionL1 ?? existing?.data.regionL1 ?? '';
      if (input.regionL1 !== undefined) {
        const cellCheck = assertPublicCell(input.regionL1);
        if (!cellCheck.ok) return cellCheck;
        if (input.regionL1.length !== 4) {
          return err(discoveryGeoErrors.make('DISCOVERY_PRECISION_FORBIDDEN', { fields: [{ path: 'regionL1', code: 'DISCOVERY_PRECISION_FORBIDDEN' }] }));
        }
      }

      const optedIn = input.optedIn ?? existing?.data.optedIn ?? false;
      const optInVersion = input.optInVersion ?? existing?.data.optInVersion;

      // V03: opting in requires current disclosure version and explicit confirmation.
      if (optedIn && (!existing?.data.optedIn || input.optedIn === true)) {
        if (input.optedIn === true && (input.confirmDisclosure !== true || optInVersion !== expectedOptInVersion)) {
          return err(matchingProfileErrors.make('MUTINY_OPTIN_REQUIRED'));
        }
      }

      // V04: opting in requires 4-char L1 region.
      if (optedIn && regionL1.length !== 4) {
        return err(matchingProfileErrors.make('MUTINY_PROFILE_REGION_REQUIRED'));
      }

      const maxCycleLength = input.maxCycleLength ?? existing?.data.maxCycleLength ?? 4;
      const maxDistanceBucket = input.maxDistanceBucket ?? existing?.data.maxDistanceBucket ?? 2;
      const acceptsCompensation = input.acceptsCompensation ?? existing?.data.acceptsCompensation ?? false;
      const includeUnknownIdentities = input.includeUnknownIdentities ?? existing?.data.includeUnknownIdentities ?? false;

      const publicChanged =
        !existing ||
        existing.data.optedIn !== optedIn ||
        existing.data.maxCycleLength !== maxCycleLength ||
        existing.data.maxDistanceBucket !== maxDistanceBucket ||
        existing.data.acceptsCompensation !== acceptsCompensation ||
        existing.data.regionL1 !== regionL1;

      const isOptOutTombstone = Boolean(existing?.data.optedIn) && optedIn === false;
      let seq = existing?.data.seq ?? 0;
      let prev = existing?.data.prev;
      let projectionCid = existing?.data.projectionCid;
      let projectionSig = existing?.data.projectionSig;
      let syncState: MutinySyncState = existing?.data.syncState ?? 'local_committed';
      let lastPublishedAt = existing?.data.lastPublishedAt;
      let tombstoned = existing?.data.tombstoned ?? false;

      if (publicChanged && (optedIn || isOptOutTombstone)) {
        // V10: check federation_publish consent per relay (tombstones are always sent).
        let targetRelays: readonly string[] | undefined;
        if (options.consentPort) {
          const selected = options.consentPort.selectedRelays?.() ?? [];
          targetRelays = isOptOutTombstone
            ? selected
            : selected.filter((r) => options.consentPort!.isFederationPublishGranted(r));
          if (!isOptOutTombstone && selected.length > 0 && targetRelays.length === 0) {
            return err(appError('PRECONDITION_FAILED', { params: { reason: 'federation_publish_not_granted' } }));
          }
        }

        seq += 1;
        prev = existing?.data.projectionCid;
        tombstoned = isOptOutTombstone;
        const projectionPayload: MatchingProfileProjectionPayload = {
          optedIn,
          maxCycleLength,
          maxDistanceBucket,
          acceptsCompensation,
          regionL1: regionL1.length === 4 ? regionL1 : existing?.data.regionL1 ?? '0000',
          ...(isOptOutTombstone ? { tombstoned: true } : {}),
        };
        projectionCid = computeContentCid({ author: actorId, seq, prev: prev ?? null, payload: projectionPayload });
        projectionSig = `local:${projectionCid}`;
        syncState = 'local_committed';
        lastPublishedAt = nowIso;

        if (options.publishPort) {
          const pub = await options.publishPort.publish({
            type: MATCHING_PROFILE_SCHEMA,
            audience: 'public',
            payload: projectionPayload,
            relays: targetRelays,
          });
          if (!pub.ok) return pub;
          projectionCid = pub.value.cid;
          projectionSig = pub.value.sig;
          syncState = pub.value.syncState;
        }
      }

      const profileId = existing?.id ?? ctx.ids.next();
      const record: MatchingProfile = {
        id: profileId,
        tenantId: ctx.tenantId,
        actorId,
        origin: 'local',
        optedIn,
        ...(optInVersion !== undefined ? { optInVersion } : {}),
        ...(optedIn ? { optInAt: existing?.data.optInAt ?? nowIso } : {}),
        maxCycleLength,
        maxDistanceBucket,
        acceptsCompensation,
        ...(pausedUntil !== undefined ? { pausedUntil } : {}),
        excludedActorIds,
        includeUnknownIdentities,
        regionL1,
        seq,
        ...(prev !== undefined ? { prev } : {}),
        ...(projectionCid !== undefined ? { projectionCid } : {}),
        ...(projectionSig !== undefined ? { projectionSig } : {}),
        tombstoned,
        syncState,
        ...(lastPublishedAt !== undefined ? { lastPublishedAt } : {}),
        revision: currentRev + 1,
        createdAt: existing?.data.createdAt ?? nowIso,
        updatedAt: nowIso,
      };

      const saved = repo.put(profileId, record, { expectedRevision: currentRev });
      if (!saved.ok) return saved;

      ctx.emit(matchingProfileUpdatedEvent, {
        aggregate: { type: 'matching_profile', id: profileId },
        revision: saved.value.revision,
        payload: {
          actorId,
          optedIn,
          paused: isProfilePaused(record, nowMs),
          maxCycleLength,
          maxDistanceBucket,
          acceptsCompensation,
          seq,
          origin: 'local',
        },
      });

      return ok({ profileId, revision: saved.value.revision, seq, syncState });
    },
  });

  const ingest = defineCommand({
    name: 'mutiny.matching_profile.ingest',
    module: MATCHING_PARTY_MODULE,
    capability: 'mutiny.matching_profile.ingest',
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

      const verified = await verifyInboundEnvelope(input.envelope, {
        expectedType: MATCHING_PROFILE_SCHEMA,
        now: nowMs,
      });
      if (!verified.ok) {
        return err(matchingProfileErrors.make('MUTINY_PROJECTION_INVALID'));
      }
      const env = verified.value;
      if (isClaimedTimeFromFuture(env.createdAt, nowMs)) {
        return err(matchingProfileErrors.make('MUTINY_PROJECTION_INVALID'));
      }
      // N7: silently drop projections of blocked DIDs.
      if (options.blockPort?.isBlocked(localPrincipal, env.author)) {
        return ok({ actorId: env.author, seq: env.seq, accepted: false });
      }

      const parsed = matchingProfileProjectionPayloadSchema.safeParse(env.payload);
      if (!parsed.success) {
        return err(matchingProfileErrors.make('MUTINY_PROJECTION_INVALID'));
      }
      const payload = parsed.data;
      const cellCheck = assertPublicCell(payload.regionL1);
      if (!cellCheck.ok || payload.regionL1.length !== 4) {
        return err(matchingProfileErrors.make('MUTINY_PROJECTION_INVALID'));
      }

      const repo = ctx.tx.repo(matchingProfileRepo);
      const foundQuery = repo.query({ where: { actorOrigin: `${env.author}\u0000peer_projection` }, limit: 2 });
      if (!foundQuery.ok) return foundQuery;
      const existing = foundQuery.value.items[0];

      if (existing) {
        if (existing.data.projectionCid === env.cid) {
          return ok({ actorId: env.author, seq: env.seq, accepted: true });
        }
        if (env.seq <= existing.data.seq || (existing.data.projectionCid && env.prev !== existing.data.projectionCid)) {
          return ok({ actorId: env.author, seq: env.seq, accepted: false, quarantineReason: 'MUTINY_PROJECTION_INVALID' });
        }
      }

      const isTombstoned = payload.tombstoned === true || payload.optedIn === false;
      const profileId = existing?.id ?? ctx.ids.next();
      const currentRev = existing?.revision ?? 0;
      const record: MatchingProfile = {
        id: profileId,
        tenantId: ctx.tenantId,
        actorId: env.author,
        origin: 'peer_projection',
        optedIn: isTombstoned ? false : payload.optedIn,
        maxCycleLength: payload.maxCycleLength,
        maxDistanceBucket: payload.maxDistanceBucket,
        acceptsCompensation: payload.acceptsCompensation,
        excludedActorIds: [],
        includeUnknownIdentities: false,
        regionL1: payload.regionL1,
        seq: env.seq,
        ...(env.prev ? { prev: env.prev } : {}),
        projectionCid: env.cid,
        projectionSig: env.sig,
        tombstoned: isTombstoned,
        provenance: {
          ...input.provenance,
          receivedAt: nowIso,
          verifiedAt: nowIso,
        },
        revision: currentRev + 1,
        createdAt: existing?.data.createdAt ?? nowIso,
        updatedAt: nowIso,
      };

      const saved = repo.put(profileId, record, { expectedRevision: currentRev });
      if (!saved.ok) return saved;

      ctx.emit(matchingProfileUpdatedEvent, {
        aggregate: { type: 'matching_profile', id: profileId },
        revision: saved.value.revision,
        payload: {
          actorId: env.author,
          optedIn: record.optedIn,
          paused: false,
          maxCycleLength: record.maxCycleLength,
          maxDistanceBucket: record.maxDistanceBucket,
          acceptsCompensation: record.acceptsCompensation,
          seq: record.seq,
          origin: 'peer_projection',
        },
      });

      return ok({ actorId: env.author, seq: env.seq, accepted: true });
    },
  });

  const getMine = defineQuery({
    name: 'mutiny.matching_profile.get_mine',
    module: MATCHING_PARTY_MODULE,
    capability: 'mutiny.matching_profile.read_own',
    input: z.strictObject({}),
    handler(ctx) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const found = ctx.tx.repo(matchingProfileRepo).query({ where: { actorOrigin: `${actor.value}\u0000local` }, limit: 2 });
      if (!found.ok) return found;
      const rec = found.value.items[0];
      if (!rec) return err(appError('NOT_FOUND'));
      return ok({
        profile: rec.data,
        syncState: rec.data.syncState ?? 'local_committed',
        lastPublishedAt: rec.data.lastPublishedAt,
      });
    },
  });

  const listKnown = defineQuery({
    name: 'mutiny.matching_profile.list_known',
    module: MATCHING_PARTY_MODULE,
    capability: 'mutiny.matching_profile.read_projections',
    input: z.strictObject({
      actorIds: z.array(mutinyDidSchema).max(200).optional(),
      optedInOnly: z.boolean().optional(),
      cursor: z.string().max(64).optional(),
      limit: z.int().min(1).max(200).optional(),
    }),
    handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const optedInOnly = input.optedInOnly ?? true;
      const queried = ctx.tx.repo(matchingProfileRepo).query({ limit: 500 });
      if (!queried.ok) return queried;
      const filterSet = input.actorIds ? new Set(input.actorIds) : null;
      const rows = queried.value.items
        .map((r) => r.data)
        .filter((p) => {
          if (filterSet && !filterSet.has(p.actorId)) return false;
          if (optedInOnly && (!p.optedIn || p.tombstoned)) return false;
          return true;
        })
        .map((p) => ({
          actorId: p.actorId,
          maxCycleLength: p.maxCycleLength,
          maxDistanceBucket: p.maxDistanceBucket,
          acceptsCompensation: p.acceptsCompensation,
          regionL1: p.regionL1,
          seq: p.seq,
          projectionAsOf: p.provenance?.receivedAt ?? p.updatedAt,
        }));
      return ok(paginateItems(rows, input.cursor, input.limit ?? 200));
    },
  });

  const checkEligible = defineQuery({
    name: 'mutiny.matching_profile.check_eligible',
    module: MATCHING_PARTY_MODULE,
    capability: 'mutiny.matching_profile.read_projections',
    input: z.strictObject({
      actorIds: z.array(mutinyDidSchema).min(1).max(8),
      cycleLength: z.int().min(2).max(8),
    }),
    handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const localPrincipal = actor.value;
      const nowMs = ctx.clock.now();
      const repo = ctx.tx.repo(matchingProfileRepo);
      const localRes = repo.query({ where: { actorOrigin: `${localPrincipal}\u0000local` }, limit: 2 });
      if (!localRes.ok) return localRes;
      const localProfile = localRes.value.items[0]?.data;

      const results = input.actorIds.map((targetDid) => {
        const origin = targetDid === localPrincipal ? 'local' : 'peer_projection';
        const res = repo.query({ where: { actorOrigin: `${targetDid}\u0000${origin}` }, limit: 2 });
        const profile = res.ok ? res.value.items[0]?.data : undefined;
        const isBlocked = targetDid !== localPrincipal && Boolean(options.blockPort?.isBlocked(localPrincipal, targetDid));
        const verdict = evaluateParticipantEligibility({
          profile,
          localProfile,
          actorId: targetDid,
          cycleLength: input.cycleLength,
          nowMs,
          isBlockedLocally: isBlocked,
        });
        return {
          actorId: targetDid,
          eligible: verdict.eligible,
          ...(verdict.reason !== undefined ? { reason: verdict.reason } : {}),
        };
      });
      return ok({ results });
    },
  });

  return {
    update,
    ingest,
    getMine,
    listKnown,
    checkEligible,
    all: [update, ingest, getMine, listKnown, checkEligible] as const,
  };
}
