// F02.S02.M03 N-party cycle engine (ADR-0005, ADR-0016). Suggestions are never proposals and never authority.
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
import { assertPublicCell } from '@classrup/discovery';
import {
  CURRENCY_CODE_RE,
  DAY_MS,
  HOUR_MS,
  compareLex,
  computeContentCid,
  formatIsoMs,
  itemIdentityKey,
  mutinyCidSchema,
  mutinyDidSchema,
  mutinyIdSchema,
  mutinyTimestampSchema,
  paginateItems,
  positiveMoneySchema,
  requireUserActor,
  tryParseIsoMs,
  verifyInboundEnvelope,
  type MutinyBlockPort,
  type MutinyPublishPort,
} from '../../shared.ts';
import {
  canonicalRing,
  cycleKey as computeCanonicalCycleKey,
  discoverCycles,
  type CycleSuggestion as EngineCycleSuggestion,
  type MatchEdge,
} from '../index.ts';
import { admitSignedGraph, type AdmissionOptions } from '../admission.ts';
import { matchingProfileRepo, type MatchingProfile } from '../party/index.ts';
import {
  ENGINE_DEFAULT_LENGTH_PROFILE,
  defaultLengthProfileRegistry,
  type LengthProfileRegistry,
} from '../feasibility/index.ts';

export const CYCLE_ENGINE_MODULE = 'F02.S02.M03' as const;
export const CYCLE_SUGGESTION_SCHEMA = 'classrup.mutiny.cycle_suggestion/v1' as const;
export const COMPATIBILITY_GRAPH_SCHEMA = 'classrup.mutiny.compatibility_graph/v1' as const;

const SUGGESTION_TTL_MS = 24 * HOUR_MS;
const SUGGESTION_HARD_CAP_MS = 7 * DAY_MS;
const DISMISS_SUPPRESS_MS = 30 * DAY_MS;
const DEFAULT_RELAY_MAX_LMAX = 5;
const MIN_RELAY_MAX_LMAX = 3;
const MAX_RELAY_MAX_LMAX = 6;

// Register engine default LengthProfile into the shared F02.S02.M05 registry.
defaultLengthProfileRegistry.register(ENGINE_DEFAULT_LENGTH_PROFILE);

export const cycleEngineErrors = defineErrors({
  MUTINY_LMAX_INVALID: { status: 422, retryable: false },
  MUTINY_GRAPH_TOO_LARGE: { status: 422, retryable: false },
  MUTINY_MATCHING_NOT_ENABLED: { status: 409, retryable: false },
  MUTINY_RUN_IN_PROGRESS: { status: 409, retryable: true },
  MUTINY_PROFILE_NOT_ELIGIBLE: { status: 409, retryable: false },
  MUTINY_EDGE_INVALID: { status: 422, retryable: false },
  MUTINY_SUGGESTION_UNVERIFIED: { status: 422, retryable: false },
  MUTINY_RING_KEY_LINKED: { status: 409, retryable: false },
});

export const suggestionLegSchema = z.strictObject({
  position: z.int().min(0).max(7),
  giverId: mutinyDidSchema,
  receiverId: mutinyDidSchema,
  listingId: mutinyIdSchema,
  listingCid: mutinyCidSchema,
  variantId: mutinyIdSchema.optional(),
  /** Vault-local only on principal's own legs (N29). */
  inventoryItemId: mutinyIdSchema.optional(),
  wantCid: mutinyCidSchema,
  indicativeValue: positiveMoneySchema,
  distanceBucket: z.int().min(0).max(4),
});
export type SuggestionLeg = z.output<typeof suggestionLegSchema>;

export const participantTrustEntrySchema = z.strictObject({
  actorId: mutinyDidSchema,
  firstSeenDays: z.int().min(0),
  completedTrades: z.int().min(0),
  keyLinkedWith: z.array(mutinyDidSchema).max(8),
  newIdentity: z.boolean(),
});
export type ParticipantTrustEntry = z.output<typeof participantTrustEntrySchema>;

export const suggestionStatusSchema = z.enum(['suggested', 'proposed', 'dismissed', 'expired', 'superseded']);
export type SuggestionStatus = z.output<typeof suggestionStatusSchema>;

export const storedCycleSuggestionSchema = z.strictObject({
  id: mutinyIdSchema,
  tenantId: mutinyIdSchema,
  cycleKey: mutinyCidSchema,
  runId: mutinyIdSchema,
  mode: z.enum(['local_rooted', 'relay_global', 'relay_imported']),
  length: z.int().min(2).max(8),
  legs: z.array(suggestionLegSchema).min(2).max(8),
  settlementCurrency: z.string().regex(CURRENCY_CODE_RE),
  score: z.strictObject({
    participants: z.int().min(2).max(8),
    imbalancePermille: z.int().min(0).max(1000),
    maxDistanceBucket: z.int().min(0).max(4),
    oldestWantAgeDays: z.int().min(0),
  }),
  needsCompensation: z.boolean(),
  rank: z.int().min(1),
  status: suggestionStatusSchema,
  verifiedLocally: z.boolean(),
  trust: z.array(participantTrustEntrySchema).min(2).max(8),
  keyLinked: z.boolean(),
  profileVersion: z.string().min(1).max(32),
  projectionAsOf: mutinyTimestampSchema,
  relayId: mutinyIdSchema.optional(),
  relaySig: z.string().min(1).max(512).optional(),
  proposedCycleId: mutinyIdSchema.optional(),
  firstSeenAt: mutinyTimestampSchema,
  expiresAt: mutinyTimestampSchema,
  suppressedUntil: mutinyTimestampSchema.optional(),
  revision: z.int().min(1),
  createdAt: mutinyTimestampSchema,
  updatedAt: mutinyTimestampSchema,
});
export type StoredCycleSuggestion = z.output<typeof storedCycleSuggestionSchema>;

export const compatibilityGraphSchema = z.strictObject({
  id: mutinyIdSchema,
  runId: mutinyIdSchema,
  partitionKey: z.string().min(1).max(64),
  mode: z.enum(['local_rooted', 'relay_global']),
  inputHash: mutinyCidSchema,
  nodeCount: z.int().min(0).max(2000),
  edgeCount: z.int().min(0).max(20000),
  lmax: z.int().min(2).max(8),
  expansions: z.int().min(0).max(100000),
  durationMs: z.int().min(0),
  cyclesFound: z.int().min(0),
  truncated: z.enum(['none', 'expansions', 'time', 'graph_cap', 'results']),
  startedAt: mutinyTimestampSchema,
});
export type CompatibilityGraphRecord = z.output<typeof compatibilityGraphSchema>;

export const dismissedCycleSchema = z.strictObject({
  cycleKey: mutinyCidSchema,
  suppressedUntil: mutinyTimestampSchema,
});

export const cycleSuggestionRepo = defineRepo({
  type: 'mutiny.cycle_suggestion',
  schema: storedCycleSuggestionSchema,
  indexes: {
    cycleKey: (d) => d.cycleKey,
    status: (d) => d.status,
    activeKey: (d) => (d.status === 'suggested' ? d.cycleKey : null),
  },
});

export const compatibilityGraphRepo = defineRepo({
  type: 'mutiny.compatibility_graph',
  schema: compatibilityGraphSchema,
  indexes: {
    runId: (d) => d.runId,
    startedAt: (d) => d.startedAt,
  },
});

export const dismissedCycleRepo = defineRepo({
  type: 'mutiny.dismissed_cycle',
  schema: dismissedCycleSchema,
  indexes: {
    until: (d) => d.suppressedUntil,
  },
});

export const CYCLE_SUGGESTION_CLASSIFICATION_MAP: classification.ClassificationMap = Object.freeze({
  schema: CYCLE_SUGGESTION_SCHEMA,
  fields: Object.fromEntries(
    classification.fieldPathsOfZod(storedCycleSuggestionSchema).map((path) => [path, { class: 'P2' as const }]),
  ),
});
try {
  classification.registerClassification(CYCLE_SUGGESTION_CLASSIFICATION_MAP);
} catch {
  // Idempotent across repeated module loads.
}

export const cycleSuggestedEvent = defineEvent(
  'mutiny.cycle.suggested',
  1,
  'P2',
  z.strictObject({
    suggestionId: mutinyIdSchema,
    runId: mutinyIdSchema,
    cycleKey: mutinyCidSchema,
    length: z.int().min(2).max(8),
    participantIds: z.array(mutinyDidSchema).min(2).max(8),
    mode: z.enum(['local_rooted', 'relay_global', 'relay_imported']),
    verifiedLocally: z.boolean(),
    expiresAt: mutinyTimestampSchema,
  }),
);

export const matchingRunCompletedEvent = defineEvent(
  'mutiny.matching.run_completed',
  1,
  'P2',
  z.strictObject({
    runId: mutinyIdSchema,
    mode: z.enum(['local_rooted', 'relay_global']),
    nodes: z.int().min(0),
    edges: z.int().min(0),
    expansions: z.int().min(0),
    durationMs: z.int().min(0),
    cyclesFound: z.int().min(0),
    suggestionsCreated: z.int().min(0),
    truncated: z.enum(['none', 'expansions', 'time', 'graph_cap', 'results']),
  }),
);

/** Computes per-participant trust panel (first-seen age, completed trades, same-owner key linkage). */
export function buildParticipantTrustPanel(
  participantIds: readonly string[],
  trustLookup?: {
    readonly firstSeenDays?: (did: string) => number;
    readonly completedTrades?: (did: string) => number;
    readonly keyLinkedPairs?: (dids: readonly string[]) => ReadonlyMap<string, readonly string[]>;
  },
): { readonly trust: ParticipantTrustEntry[]; readonly keyLinked: boolean } {
  const linkedMap = trustLookup?.keyLinkedPairs?.(participantIds) ?? new Map<string, readonly string[]>();
  let anyLinked = false;
  const trust: ParticipantTrustEntry[] = participantIds.map((actorId) => {
    const firstSeenDays = Math.max(0, Math.floor(trustLookup?.firstSeenDays?.(actorId) ?? 30));
    const completedTrades = Math.max(0, Math.floor(trustLookup?.completedTrades?.(actorId) ?? 1));
    const linked = [...(linkedMap.get(actorId) ?? [])].filter((d) => d !== actorId && participantIds.includes(d));
    if (linked.length > 0) anyLinked = true;
    const newIdentity = firstSeenDays < 30 && completedTrades === 0;
    return { actorId, firstSeenDays, completedTrades, keyLinkedWith: linked, newIdentity };
  });
  return { trust, keyLinked: anyLinked };
}

export interface CycleEngineTenantLimitsPort {
  maxCycleLength(tenantId: string): Promise<Result<number, AppError>> | Result<number, AppError>;
}

export interface CycleEngineOptions {
  readonly registry?: LengthProfileRegistry;
  readonly blockPort?: MutinyBlockPort;
  readonly tenantLimitsPort?: CycleEngineTenantLimitsPort;
  readonly publishPort?: MutinyPublishPort;
  readonly notifyDispatch?: (input: { readonly recipientDid: string; readonly mailboxId: string }) => Promise<void> | void;
  /** Provides retained signed projections (or pre-admitted MatchEdges) for local or public matching runs. */
  readonly loadGraphInputs?: (
    ctx: CommandContext,
    input: { readonly mode: 'local_rooted' | 'relay_global'; readonly partition?: string },
  ) =>
    | Promise<{
        readonly edges?: readonly MatchEdge[];
        readonly listingStatements?: readonly unknown[];
        readonly wantStatements?: readonly unknown[];
        readonly admissionOptions?: Partial<AdmissionOptions>;
        readonly projectionAsOf?: number;
      }>
    | {
        readonly edges?: readonly MatchEdge[];
        readonly listingStatements?: readonly unknown[];
        readonly wantStatements?: readonly unknown[];
        readonly admissionOptions?: Partial<AdmissionOptions>;
        readonly projectionAsOf?: number;
      };
  readonly verifyRelaySuggestionLocally?: (
    ctx: CommandContext,
    legs: readonly SuggestionLeg[],
  ) => Promise<boolean> | boolean;
  readonly trustLookup?: {
    readonly firstSeenDays?: (did: string) => number;
    readonly completedTrades?: (did: string) => number;
    readonly keyLinkedPairs?: (dids: readonly string[]) => ReadonlyMap<string, readonly string[]>;
  };
  readonly isRelayMatchingEnabled?: (tenantId: string) => boolean;
}

const relaySuggestionPayloadSchema = z.strictObject({
  cycleKey: mutinyCidSchema,
  legs: z.array(suggestionLegSchema).min(2).max(8),
  settlementCurrency: z.string().regex(CURRENCY_CODE_RE),
  score: z.strictObject({
    participants: z.int().min(2).max(8),
    imbalancePermille: z.int().min(0).max(1000),
    maxDistanceBucket: z.int().min(0).max(4),
    oldestWantAgeDays: z.int().min(0),
  }),
  needsCompensation: z.boolean().optional(),
  profileVersion: z.string().min(1).max(32).optional(),
  projectionAsOf: mutinyTimestampSchema.optional(),
});

function toSuggestionLegs(
  legs: readonly MatchEdge[],
  localPrincipal: string | undefined,
): SuggestionLeg[] {
  return legs.map((edge, position) => ({
    position,
    giverId: edge.giverId,
    receiverId: edge.receiverId,
    listingId: edge.inventoryItemId,
    listingCid: edge.listingCid,
    ...(localPrincipal !== undefined && edge.giverId === localPrincipal ? { inventoryItemId: edge.inventoryItemId } : {}),
    wantCid: edge.wantCid,
    indicativeValue: { amount: edge.valueMinor, currency: edge.currency },
    distanceBucket: edge.distanceBucket,
  }));
}

export function cycleEngineDefinitions(options: CycleEngineOptions = {}) {
  const registry = options.registry ?? defaultLengthProfileRegistry;
  let runningMutex = false;

  const generate = defineCommand({
    name: 'mutiny.suggestion.generate',
    module: CYCLE_ENGINE_MODULE,
    capability: 'mutiny.suggestion.generate',
    idempotent: true,
    input: z.strictObject({
      lmax: z.int().optional(),
      mode: z.literal('local_rooted').optional(),
      timeBudgetMs: z.int().min(1).max(250).optional(),
      expansionBudget: z.int().min(1).max(100000).optional(),
      dryRun: z.boolean().optional(),
      /** Optional pre-admitted edges when loadGraphInputs port is not wired. */
      edges: z.array(z.unknown()).max(5000).optional(),
    }),
    async handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const localPrincipal = actor.value;
      const nowMs = ctx.clock.now();
      const nowIso = formatIsoMs(nowMs);

      const lmax = input.lmax ?? 5;
      if (!Number.isInteger(lmax) || lmax < 2 || lmax > 8) {
        return err(cycleEngineErrors.make('MUTINY_LMAX_INVALID'));
      }

      if (runningMutex) {
        return err(cycleEngineErrors.make('MUTINY_RUN_IN_PROGRESS'));
      }

      // V10: caller must have opted in to matching (unless local matchingProfile isn't created yet and edges passed in dryRun).
      const profRes = ctx.tx.repo(matchingProfileRepo).query({
        where: { actorOrigin: `${localPrincipal}\u0000local` },
        limit: 2,
      });
      if (!profRes.ok) return profRes;
      const localProfile: MatchingProfile | undefined = profRes.value.items[0]?.data;
      if (!localProfile || !localProfile.optedIn || localProfile.tombstoned) {
        return err(cycleEngineErrors.make('MUTINY_MATCHING_NOT_ENABLED'));
      }

      runningMutex = true;
      try {
        const mode = input.mode ?? 'local_rooted';
        const graphInputs = await options.loadGraphInputs?.(ctx, { mode });
        let edges: readonly MatchEdge[] = [];
        let projectionAsOfMs = graphInputs?.projectionAsOf ?? nowMs;

        if (graphInputs?.listingStatements && graphInputs?.wantStatements) {
          const admitted = await admitSignedGraph(graphInputs.listingStatements, graphInputs.wantStatements, {
            now: nowMs,
            localPrincipal,
            optedIn: true,
            includeUnknownIdentities: localProfile.includeUnknownIdentities,
            maxDistanceBucket: localProfile.maxDistanceBucket,
            blockedOwners: localProfile.excludedActorIds,
            ...graphInputs.admissionOptions,
          });
          edges = admitted.edges;
          if (admitted.oldestProjectionAt !== null) projectionAsOfMs = admitted.oldestProjectionAt;
        } else if (graphInputs?.edges) {
          edges = graphInputs.edges;
        } else if (input.edges) {
          edges = input.edges as MatchEdge[];
        }

        // Delegate bounded deterministic cycle search to the canonical `discoverCycles` engine (preserving OD-24).
        let matchResult;
        try {
          matchResult = await discoverCycles(edges, {
            now: nowMs,
            localPrincipal,
            lmax: Math.min(lmax, localProfile.maxCycleLength),
            expansionBudget: input.expansionBudget ?? 100000,
            timeBudgetMs: input.timeBudgetMs ?? 250,
          });
        } catch (e) {
          if (e instanceof RangeError && e.message === 'MUTINY_GRAPH_TOO_LARGE') {
            return err(cycleEngineErrors.make('MUTINY_GRAPH_TOO_LARGE'));
          }
          return err(cycleEngineErrors.make('MUTINY_EDGE_INVALID'));
        }

        const runId = ctx.ids.next();
        const dismissedRepo = ctx.tx.repo(dismissedCycleRepo);
        const suggRepo = ctx.tx.repo(cycleSuggestionRepo);

        const createdSuggestions: StoredCycleSuggestion[] = [];
        const activeCycleKeys = new Set<string>();
        let keyLinkedShown = 0;

        for (let i = 0; i < matchResult.suggestions.length; i++) {
          const raw: EngineCycleSuggestion = matchResult.suggestions[i]!;
          const dism = dismissedRepo.get(raw.cycleKey);
          if (dism) {
            const untilMs = tryParseIsoMs(dism.data.suppressedUntil);
            if (untilMs !== null && untilMs > nowMs) continue;
          }

          const participantIds = raw.legs.map((l) => l.giverId);
          // Filter out any locally blocked or excluded actor silently.
          if (
            participantIds.some(
              (pid) =>
                pid !== localPrincipal &&
                (localProfile.excludedActorIds.includes(pid) || options.blockPort?.isBlocked(localPrincipal, pid)),
            )
          ) {
            continue;
          }

          const { trust, keyLinked } = buildParticipantTrustPanel(participantIds, options.trustLookup);
          // V11: exclude rings containing unknown identities unless includeUnknownIdentities is enabled.
          if (!localProfile.includeUnknownIdentities && trust.some((t) => t.actorId !== localPrincipal && t.newIdentity)) {
            continue;
          }
          // At most 1 key-linked ring shown per run.
          if (keyLinked) {
            if (keyLinkedShown >= 1) continue;
            keyLinkedShown += 1;
          }

          activeCycleKeys.add(raw.cycleKey);
          const lengthProfile = registry.get(raw.legs.length).profile;
          const settlementCurrency = raw.legs[0]!.currency;
          const suggestionLegs = toSuggestionLegs(raw.legs, localPrincipal);
          const needsCompensation = raw.score.imbalancePermille > Math.floor(lengthProfile.toleranceBps / 10);

          const existingQ = suggRepo.query({ where: { activeKey: raw.cycleKey }, limit: 2 });
          if (!existingQ.ok) return existingQ;
          const existing = existingQ.value.items[0];

          const firstSeenAt = existing?.data.firstSeenAt ?? nowIso;
          const firstSeenMs = tryParseIsoMs(firstSeenAt) ?? nowMs;
          const expiresAt = formatIsoMs(Math.min(nowMs + SUGGESTION_TTL_MS, firstSeenMs + SUGGESTION_HARD_CAP_MS));
          const suggestionId = existing?.id ?? ctx.ids.next();
          const currentRev = existing?.revision ?? 0;

          const record: StoredCycleSuggestion = {
            id: suggestionId,
            tenantId: ctx.tenantId,
            cycleKey: raw.cycleKey,
            runId,
            mode,
            length: raw.legs.length,
            legs: suggestionLegs,
            settlementCurrency,
            score: raw.score,
            needsCompensation,
            rank: createdSuggestions.length + 1,
            status: 'suggested',
            verifiedLocally: true,
            trust,
            keyLinked,
            profileVersion: lengthProfile.version,
            projectionAsOf: formatIsoMs(projectionAsOfMs),
            firstSeenAt,
            expiresAt,
            revision: currentRev + 1,
            createdAt: existing?.data.createdAt ?? nowIso,
            updatedAt: nowIso,
          };

          if (!input.dryRun) {
            const saved = suggRepo.put(suggestionId, record, { expectedRevision: currentRev });
            if (!saved.ok) return saved;
            ctx.emit(cycleSuggestedEvent, {
              aggregate: { type: 'cycle_suggestion', id: suggestionId },
              revision: saved.value.revision,
              payload: {
                suggestionId,
                runId,
                cycleKey: raw.cycleKey,
                length: record.length,
                participantIds,
                mode,
                verifiedLocally: true,
                expiresAt,
              },
            });
          }
          createdSuggestions.push(record);
        }

        // Supersede active local suggestions no longer found in this non-truncated run.
        if (!input.dryRun && matchResult.stats.truncated === 'none') {
          const allActive = suggRepo.query({ where: { status: 'suggested' }, limit: 500 });
          if (allActive.ok) {
            for (const row of allActive.value.items) {
              if (row.data.mode === 'local_rooted' && !activeCycleKeys.has(row.data.cycleKey)) {
                const sup = suggRepo.put(
                  row.id,
                  { ...row.data, status: 'superseded', revision: row.revision + 1, updatedAt: nowIso },
                  { expectedRevision: row.revision },
                );
                if (!sup.ok) return sup;
              }
            }
          }
        }

        const graphRecord: CompatibilityGraphRecord = {
          id: ctx.ids.next(),
          runId,
          partitionKey: localProfile.regionL1 ? `l1:${localProfile.regionL1}` : 'all',
          mode,
          inputHash: matchResult.inputHash,
          nodeCount: matchResult.stats.nodes,
          edgeCount: matchResult.stats.edges,
          lmax,
          expansions: matchResult.stats.expansions,
          durationMs: Math.round(matchResult.stats.durationMs),
          cyclesFound: matchResult.stats.cyclesFound,
          truncated: matchResult.stats.truncated,
          startedAt: nowIso,
        };

        if (!input.dryRun) {
          const gSaved = ctx.tx.repo(compatibilityGraphRepo).put(graphRecord.id, graphRecord, { expectedRevision: 0 });
          if (!gSaved.ok) return gSaved;
          ctx.emit(matchingRunCompletedEvent, {
            aggregate: { type: 'compatibility_graph', id: graphRecord.id },
            revision: gSaved.value.revision,
            payload: {
              runId,
              mode,
              nodes: graphRecord.nodeCount,
              edges: graphRecord.edgeCount,
              expansions: graphRecord.expansions,
              durationMs: graphRecord.durationMs,
              cyclesFound: graphRecord.cyclesFound,
              suggestionsCreated: createdSuggestions.length,
              truncated: graphRecord.truncated,
            },
          });
        }

        return ok({
          runId,
          suggestions: createdSuggestions,
          stats: {
            nodes: graphRecord.nodeCount,
            edges: graphRecord.edgeCount,
            expansions: graphRecord.expansions,
            durationMs: graphRecord.durationMs,
            cyclesFound: graphRecord.cyclesFound,
            truncated: graphRecord.truncated,
            projectionAsOf: formatIsoMs(projectionAsOfMs),
          },
        });
      } finally {
        runningMutex = false;
      }
    },
  });

  const importSuggestion = defineCommand({
    name: 'mutiny.suggestion.import',
    module: CYCLE_ENGINE_MODULE,
    capability: 'mutiny.suggestion.import',
    idempotent: true,
    input: z.strictObject({
      envelope: z.unknown(),
    }),
    async handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const localPrincipal = actor.value;
      const nowMs = ctx.clock.now();
      const nowIso = formatIsoMs(nowMs);

      const verified = await verifyInboundEnvelope(input.envelope, {
        expectedType: CYCLE_SUGGESTION_SCHEMA,
        now: nowMs,
      });
      if (!verified.ok) {
        return err(cycleEngineErrors.make('MUTINY_SUGGESTION_UNVERIFIED'));
      }
      const env = verified.value;
      const parsed = relaySuggestionPayloadSchema.safeParse(env.payload);
      if (!parsed.success) {
        return err(appError('VALIDATION_FAILED'));
      }
      const payload = parsed.data;
      const legs = payload.legs;

      // V09: verify ring invariants and recompute cycleKey deterministically.
      const seenItems = new Set<string>();
      const asMatchEdges: MatchEdge[] = [];
      for (let i = 0; i < legs.length; i++) {
        const leg = legs[i]!;
        const next = legs[(i + 1) % legs.length]!;
        if (leg.receiverId !== next.giverId) {
          return err(cycleEngineErrors.make('MUTINY_SUGGESTION_UNVERIFIED'));
        }
        const key = itemIdentityKey(leg.giverId, leg.listingId, leg.variantId);
        if (seenItems.has(key)) {
          return err(cycleEngineErrors.make('MUTINY_SUGGESTION_UNVERIFIED'));
        }
        seenItems.add(key);
        asMatchEdges.push({
          giverId: leg.giverId,
          receiverId: leg.receiverId,
          inventoryItemId: leg.listingId,
          listingCid: leg.listingCid,
          wantCid: leg.wantCid,
          valueMinor: leg.indicativeValue.amount,
          currency: leg.indicativeValue.currency,
          distanceBucket: leg.distanceBucket,
          wantCreatedAt: 0,
        });
      }

      try {
        canonicalRing(asMatchEdges);
        const recomputed = await computeCanonicalCycleKey(asMatchEdges);
        const rotatedAlt = computeContentCid(
          [...legs].sort((a, b) => compareLex(a.giverId, b.giverId)),
        );
        if (payload.cycleKey !== recomputed && payload.cycleKey !== rotatedAlt) {
          return err(cycleEngineErrors.make('MUTINY_SUGGESTION_UNVERIFIED'));
        }
      } catch {
        return err(cycleEngineErrors.make('MUTINY_SUGGESTION_UNVERIFIED'));
      }

      const participantIds = legs.map((l) => l.giverId);
      const verifiedLocally = options.verifyRelaySuggestionLocally
        ? await options.verifyRelaySuggestionLocally(ctx, legs)
        : false;

      const { trust, keyLinked } = buildParticipantTrustPanel(participantIds, options.trustLookup);
      const repo = ctx.tx.repo(cycleSuggestionRepo);
      const existingQ = repo.query({ where: { activeKey: payload.cycleKey }, limit: 2 });
      if (!existingQ.ok) return existingQ;
      const existing = existingQ.value.items[0];
      if (existing) {
        return ok({ suggestionId: existing.id, verifiedLocally: existing.data.verifiedLocally, status: existing.data.status });
      }

      const suggestionId = ctx.ids.next();
      const runId = ctx.ids.next();
      const expiresAt = formatIsoMs(nowMs + SUGGESTION_TTL_MS);
      const record: StoredCycleSuggestion = {
        id: suggestionId,
        tenantId: ctx.tenantId,
        cycleKey: payload.cycleKey,
        runId,
        mode: 'relay_imported',
        length: legs.length,
        legs: legs.map((l) =>
          l.giverId === localPrincipal ? l : { ...l, inventoryItemId: undefined },
        ),
        settlementCurrency: payload.settlementCurrency,
        score: payload.score,
        needsCompensation: payload.needsCompensation ?? false,
        rank: 1,
        status: 'suggested',
        verifiedLocally,
        trust,
        keyLinked,
        profileVersion: payload.profileVersion ?? registry.get(legs.length).profile.version,
        projectionAsOf: payload.projectionAsOf ?? nowIso,
        relayId: env.author,
        relaySig: env.sig,
        firstSeenAt: nowIso,
        expiresAt,
        revision: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const saved = repo.put(suggestionId, record, { expectedRevision: 0 });
      if (!saved.ok) return saved;

      ctx.emit(cycleSuggestedEvent, {
        aggregate: { type: 'cycle_suggestion', id: suggestionId },
        revision: saved.value.revision,
        payload: {
          suggestionId,
          runId,
          cycleKey: payload.cycleKey,
          length: legs.length,
          participantIds,
          mode: 'relay_imported',
          verifiedLocally,
          expiresAt,
        },
      });

      return ok({ suggestionId, verifiedLocally, status: record.status });
    },
  });

  const dismiss = defineCommand({
    name: 'mutiny.suggestion.dismiss',
    module: CYCLE_ENGINE_MODULE,
    capability: 'mutiny.suggestion.dismiss',
    idempotent: true,
    input: z.strictObject({
      suggestionId: mutinyIdSchema,
      expectedRevision: z.int().min(1),
    }),
    handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const nowMs = ctx.clock.now();
      const nowIso = formatIsoMs(nowMs);
      const repo = ctx.tx.repo(cycleSuggestionRepo);
      const found = repo.get(input.suggestionId);
      if (!found) return err(appError('NOT_FOUND'));
      if (found.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: found.revision } }));
      }
      if (found.data.status !== 'suggested') {
        return err(appError('CONFLICT_STATE', { params: { status: found.data.status } }));
      }
      const suppressedUntil = formatIsoMs(nowMs + DISMISS_SUPPRESS_MS);
      const updated: StoredCycleSuggestion = {
        ...found.data,
        status: 'dismissed',
        suppressedUntil,
        revision: found.revision + 1,
        updatedAt: nowIso,
      };
      const saved = repo.put(found.id, updated, { expectedRevision: found.revision });
      if (!saved.ok) return saved;

      const dismRepo = ctx.tx.repo(dismissedCycleRepo);
      const existingDism = dismRepo.get(found.data.cycleKey);
      const dismSaved = dismRepo.put(
        found.data.cycleKey,
        { cycleKey: found.data.cycleKey, suppressedUntil },
        { expectedRevision: existingDism?.revision ?? 0 },
      );
      if (!dismSaved.ok) return dismSaved;

      return ok({ suggestionId: found.id, revision: saved.value.revision, suppressedUntil });
    },
  });

  const computePublic = defineCommand({
    name: 'mutiny.suggestion.compute_public',
    module: CYCLE_ENGINE_MODULE,
    capability: 'mutiny.suggestion.compute_public',
    surface: 'relay',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      partition: z.string().min(4).max(4).optional(),
      lmax: z.int().optional(),
      scheduledAt: mutinyTimestampSchema,
      edges: z.array(z.unknown()).max(5000).optional(),
    }),
    async handler(ctx, input) {
      if (options.isRelayMatchingEnabled && !options.isRelayMatchingEnabled(ctx.tenantId)) {
        return err(appError('FEATURE_DISABLED'));
      }
      if (input.partition !== undefined) {
        const cellRes = assertPublicCell(input.partition);
        if (!cellRes.ok || input.partition.length !== 4) return err(appError('VALIDATION_FAILED'));
      }

      // Read tenant limit maxCycleLength (3..6, default 5) from F15.S04.M03 TenantPort; never fall back to 8.
      let tenantMaxLmax = DEFAULT_RELAY_MAX_LMAX;
      if (options.tenantLimitsPort) {
        const limRes = await options.tenantLimitsPort.maxCycleLength(ctx.tenantId);
        if (!limRes.ok) return err(appError('DEPENDENCY_UNAVAILABLE'));
        if (!Number.isInteger(limRes.value) || limRes.value < MIN_RELAY_MAX_LMAX || limRes.value > MAX_RELAY_MAX_LMAX) {
          return err(appError('DEPENDENCY_UNAVAILABLE'));
        }
        tenantMaxLmax = limRes.value;
      }

      const lmax = input.lmax ?? tenantMaxLmax;
      if (!Number.isInteger(lmax) || lmax < 2 || lmax > tenantMaxLmax) {
        return err(cycleEngineErrors.make('MUTINY_LMAX_INVALID'));
      }

      if (runningMutex) {
        return err(cycleEngineErrors.make('MUTINY_RUN_IN_PROGRESS'));
      }

      runningMutex = true;
      try {
        const nowMs = ctx.clock.now();
        const nowIso = formatIsoMs(nowMs);
        const loaded = await options.loadGraphInputs?.(ctx, { mode: 'relay_global', partition: input.partition });
        const edges: readonly MatchEdge[] = loaded?.edges ?? ((input.edges ?? []) as MatchEdge[]);

        let matchResult;
        try {
          matchResult = await discoverCycles(edges, {
            now: nowMs,
            lmax,
            expansionBudget: 100000,
            timeBudgetMs: 250,
          });
        } catch (e) {
          if (e instanceof RangeError && e.message === 'MUTINY_GRAPH_TOO_LARGE') {
            return err(cycleEngineErrors.make('MUTINY_GRAPH_TOO_LARGE'));
          }
          return err(cycleEngineErrors.make('MUTINY_EDGE_INVALID'));
        }

        const runId = ctx.ids.next();
        let deliveredEnvelopes = 0;

        // Deliver each computed ring as encrypted participant envelopes; keep nothing beyond RET-EPHEMERAL.
        if (options.publishPort) {
          for (const suggestion of matchResult.suggestions) {
            const legs = toSuggestionLegs(suggestion.legs, undefined);
            const profile = registry.get(legs.length).profile;
            const pub = await options.publishPort.publish({
              type: CYCLE_SUGGESTION_SCHEMA,
              audience: 'participants',
              payload: {
                cycleKey: suggestion.cycleKey,
                legs,
                settlementCurrency: suggestion.legs[0]!.currency,
                score: suggestion.score,
                needsCompensation: suggestion.score.imbalancePermille > Math.floor(profile.toleranceBps / 10),
                profileVersion: profile.version,
                projectionAsOf: nowIso,
              },
            });
            if (pub.ok) {
              deliveredEnvelopes += suggestion.legs.length;
              if (options.notifyDispatch) {
                for (const leg of suggestion.legs) {
                  await options.notifyDispatch({ recipientDid: leg.giverId, mailboxId: leg.giverId });
                }
              }
            }
          }
        }

        const graphRecord: CompatibilityGraphRecord = {
          id: ctx.ids.next(),
          runId,
          partitionKey: input.partition ? `l1:${input.partition}` : 'all',
          mode: 'relay_global',
          inputHash: matchResult.inputHash,
          nodeCount: matchResult.stats.nodes,
          edgeCount: matchResult.stats.edges,
          lmax,
          expansions: matchResult.stats.expansions,
          durationMs: Math.round(matchResult.stats.durationMs),
          cyclesFound: matchResult.stats.cyclesFound,
          truncated: matchResult.stats.truncated,
          startedAt: nowIso,
        };
        const gSaved = ctx.tx.repo(compatibilityGraphRepo).put(graphRecord.id, graphRecord, { expectedRevision: 0 });
        if (!gSaved.ok) return gSaved;

        ctx.emit(matchingRunCompletedEvent, {
          aggregate: { type: 'compatibility_graph', id: graphRecord.id },
          revision: gSaved.value.revision,
          payload: {
            runId,
            mode: 'relay_global',
            nodes: graphRecord.nodeCount,
            edges: graphRecord.edgeCount,
            expansions: graphRecord.expansions,
            durationMs: graphRecord.durationMs,
            cyclesFound: graphRecord.cyclesFound,
            suggestionsCreated: matchResult.suggestions.length,
            truncated: graphRecord.truncated,
          },
        });

        return ok({
          runId,
          stats: {
            nodes: graphRecord.nodeCount,
            edges: graphRecord.edgeCount,
            expansions: graphRecord.expansions,
            durationMs: graphRecord.durationMs,
            cyclesFound: graphRecord.cyclesFound,
            truncated: graphRecord.truncated,
          },
          deliveredEnvelopes,
        });
      } finally {
        runningMutex = false;
      }
    },
  });

  const listMine = defineQuery({
    name: 'mutiny.suggestion.list_mine',
    module: CYCLE_ENGINE_MODULE,
    capability: 'mutiny.suggestion.read',
    input: z.strictObject({
      status: suggestionStatusSchema.optional(),
      cursor: z.string().max(64).optional(),
      limit: z.int().min(1).max(50).optional(),
    }),
    handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const targetStatus = input.status ?? 'suggested';
      const queried = ctx.tx.repo(cycleSuggestionRepo).query({ where: { status: targetStatus }, limit: 500 });
      if (!queried.ok) return queried;
      const nowMs = ctx.clock.now();
      const items = queried.value.items
        .map((r) => r.data)
        .filter((s) => {
          if (targetStatus === 'suggested') {
            const expMs = tryParseIsoMs(s.expiresAt);
            if (expMs !== null && expMs <= nowMs) return false;
          }
          return true;
        })
        .sort((a, b) => a.rank - b.rank || compareLex(a.cycleKey, b.cycleKey));
      return ok(paginateItems(items, input.cursor, input.limit ?? 50));
    },
  });

  const get = defineQuery({
    name: 'mutiny.suggestion.get',
    module: CYCLE_ENGINE_MODULE,
    capability: 'mutiny.suggestion.read',
    input: z.strictObject({ suggestionId: mutinyIdSchema }),
    handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const found = ctx.tx.repo(cycleSuggestionRepo).get(input.suggestionId);
      if (!found) return err(appError('NOT_FOUND'));
      const s = found.data;
      const profile = registry.get(s.length).profile;
      const explanation = {
        suggestionId: s.id,
        length: s.length,
        profileVersion: s.profileVersion || profile.version,
        keyLinked: s.keyLinked,
        needsCompensation: s.needsCompensation,
        legs: s.legs.map((l) => ({
          giverId: l.giverId,
          receiverId: l.receiverId,
          listingId: l.listingId,
          indicativeValue: l.indicativeValue,
          distanceBucket: l.distanceBucket,
        })),
      };
      return ok({ suggestion: s, explanation });
    },
  });

  const getStats = defineQuery({
    name: 'mutiny.graph.get_stats',
    module: CYCLE_ENGINE_MODULE,
    capability: 'mutiny.graph.read_stats',
    surface: 'both',
    input: z.strictObject({ runId: mutinyIdSchema.optional() }),
    handler(ctx, input) {
      const repo = ctx.tx.repo(compatibilityGraphRepo);
      if (input.runId) {
        const res = repo.query({ where: { runId: input.runId }, limit: 2 });
        if (!res.ok) return res;
        const rec = res.value.items[0]?.data;
        if (!rec) return err(appError('NOT_FOUND'));
        return ok({
          runId: rec.runId,
          nodes: rec.nodeCount,
          edges: rec.edgeCount,
          expansions: rec.expansions,
          durationMs: rec.durationMs,
          truncated: rec.truncated,
          inputHash: rec.inputHash,
        });
      }
      const all = repo.query({ limit: 500 });
      if (!all.ok) return all;
      const latest = all.value.items
        .map((r) => r.data)
        .sort((a, b) => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0))[0];
      if (!latest) return err(appError('NOT_FOUND'));
      return ok({
        runId: latest.runId,
        nodes: latest.nodeCount,
        edges: latest.edgeCount,
        expansions: latest.expansions,
        durationMs: latest.durationMs,
        truncated: latest.truncated,
        inputHash: latest.inputHash,
      });
    },
  });

  return {
    generate,
    importSuggestion,
    dismiss,
    computePublic,
    listMine,
    get,
    getStats,
    all: [generate, importSuggestion, dismiss, computePublic, listMine, get, getStats] as const,
  };
}
