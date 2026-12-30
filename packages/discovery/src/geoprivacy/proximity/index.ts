// F06.S02.M03 Proximity queries: cell-to-cell radius search with bucketed distances (CTR-PRV-001:PRV-2)
// and shared relay proximity budget guards consumed by both proximity.search and search.query.
import {
  appError,
  base64urlToBytes,
  bytesToBase64url,
  canonicalJson,
  defineErrors,
  defineQuery,
  err,
  ok,
  requestHash,
  z,
  type Actor,
  type AppError,
  type ReadRepo,
  type Result,
} from '@classrup/kernel';
import {
  assertPublicCell,
  bucketBetween,
  cellsForRadius,
  discoveryGeoErrors,
  RADII_KM,
  type Bucket,
  type Cell,
  type RadiusKm,
} from '../coarse/index.ts';
import { locationSettingRepo, publicLocationCell } from '../location/index.ts';
import {
  MAX_DOCUMENT_LIFETIME_MS,
  searchDocumentKey,
  searchDocumentRepo,
  type SearchDocument,
} from '../../search/index_ops/index.ts';
import {
  filterCacheKey,
  validateFilter,
  type Filter,
  type FilterPorts,
  type ValidatedFilter,
} from '../../search/filter/index.ts';
import { retainedListingRepo } from '../../search/index.ts';
import {
  compareScored,
  DEFAULT_RANKING_CONFIG,
  explainComponents,
  type ScoringConfig,
} from '../../ranking/relevance/index.ts';
import {
  auditPage,
  rerank,
  type ExplainEntry,
  type FairnessCandidate,
} from '../../ranking/fairness/index.ts';

const MODULE = 'F06.S02.M03';
const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const CURSOR_TTL_MS = 15 * MINUTE_MS;
const MAX_DEPTH = 500;
const CELL_BASE32_RE = /^[0123456789bcdefghjkmnpqrstuvwxyz]+$/;

export type ProximityCallerClass = 'vault' | 'token' | 'anonymous';
export type ProximityLimitReason = 'center_changes' | 'per_minute' | 'per_hour' | 'pattern' | 'limiter_unavailable';

export const PROXIMITY_BUDGET_DEFAULTS = Object.freeze({
  anonymousPerMinute: 20,
  anonymousPerHour: 200,
  tokenPerMinute: 60,
  tokenPerHour: 600,
  newCentersPerHour: 2,
  newCentersPer24h: 5,
  anonymousMinRadiusKm: 25 as RadiusKm,
  anonymousCenterLength: 4,
  maxDepth: MAX_DEPTH,
  defaultLimit: 20,
  maxLimit: 50,
  patternWindowMs: HOUR_MS,
  patternMinQueries: 8,
  patternMinCenters: 4,
  patternPenaltyMs: DAY_MS,
});

export const DISTANCE_BUCKET_ORDER: Readonly<Record<Bucket, number>> = Object.freeze({
  lt5: 0,
  '5_10': 1,
  '10_25': 2,
  '25_50': 3,
  gt50: 4,
});

export const DISTANCE_BUCKET_LABELS: Readonly<Record<Bucket, string>> = Object.freeze({
  lt5: '<5 km',
  '5_10': '5-10 km',
  '10_25': '10-25 km',
  '25_50': '25-50 km',
  gt50: '>50 km',
});

export const proximityErrors = defineErrors({
  DISCOVERY_CENTER_TOO_PRECISE: { status: 422, retryable: false },
  DISCOVERY_CENTER_REQUIRED: { status: 422, retryable: false },
  DISCOVERY_RADIUS_NOT_ALLOWED: { status: 422, retryable: false },
});

/** Validates center cell precision for caller class (V01): 4 or 5 chars for vault/token, strictly 4 for anonymous. */
export function assertCenterForCaller(
  centerCell: string,
  callerClass: ProximityCallerClass,
): Result<Cell, AppError> {
  if (typeof centerCell !== 'string' || centerCell.length === 0 || !CELL_BASE32_RE.test(centerCell)) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'centerCell', code: 'INVALID_CELL' }] }));
  }
  if (centerCell.length > 5) {
    return err(proximityErrors.make('DISCOVERY_CENTER_TOO_PRECISE', { fields: [{ path: 'centerCell', code: 'DISCOVERY_CENTER_TOO_PRECISE' }] }));
  }
  if (centerCell.length < 4) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'centerCell', code: 'INVALID_CELL' }] }));
  }
  if (callerClass === 'anonymous' && centerCell.length !== 4) {
    return err(proximityErrors.make('DISCOVERY_CENTER_TOO_PRECISE', { fields: [{ path: 'centerCell', code: 'DISCOVERY_CENTER_TOO_PRECISE' }] }));
  }
  return ok(centerCell);
}

/** Validates radius against allowed radii {5, 10, 25, 50, 100} and caller minimum (V02, V07). */
export function assertRadius(
  radiusKm: number,
  callerClass: ProximityCallerClass,
  anonymousMinRadiusKm: number = PROXIMITY_BUDGET_DEFAULTS.anonymousMinRadiusKm,
): Result<RadiusKm, AppError> {
  if (typeof radiusKm !== 'number' || !Number.isFinite(radiusKm) || radiusKm < 5) {
    return err(discoveryGeoErrors.make('DISCOVERY_RADIUS_TOO_SMALL', { fields: [{ path: 'radiusKm', code: 'DISCOVERY_RADIUS_TOO_SMALL' }] }));
  }
  if (!RADII_KM.includes(radiusKm as RadiusKm)) {
    return err(proximityErrors.make('DISCOVERY_RADIUS_NOT_ALLOWED', { fields: [{ path: 'radiusKm', code: 'DISCOVERY_RADIUS_NOT_ALLOWED' }] }));
  }
  if (callerClass === 'anonymous' && radiusKm < anonymousMinRadiusKm) {
    return err(discoveryGeoErrors.make('DISCOVERY_RADIUS_TOO_SMALL', { fields: [{ path: 'radiusKm', code: 'DISCOVERY_RADIUS_TOO_SMALL' }] }));
  }
  return ok(radiusKm as RadiusKm);
}

/**
 * Cell-to-cell distance bucketing (CTR-PRV-001:PRV-2): accepts only public cells (4 or 5 chars)
 * and returns a coarse bucket label ('lt5' | '5_10' | '10_25' | '25_50' | 'gt50'), never a number or coordinate.
 */
export function bucketize(centerCell: Cell, documentCell: Cell): Result<Bucket, AppError> {
  if (centerCell.length === 0 || documentCell.length === 0) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'cell', code: 'EMPTY_CELL' }] }));
  }
  const c1 = assertPublicCell(centerCell);
  if (!c1.ok) return c1;
  const c2 = assertPublicCell(documentCell);
  if (!c2.ok) return c2;
  return bucketBetween(c1.value, c2.value);
}

/** Mixed-precision cell coverage predicate matching F06.S01.M03 and F06.S02.M01 rules. */
export function cellMatchesCoverage(
  documentCell: string,
  coveringCells: readonly Cell[],
  radiusKm: RadiusKm,
): boolean {
  if (documentCell.length !== 4 && documentCell.length !== 5) return false;
  if (coveringCells.length === 0) return false;
  if (radiusKm === 5 || radiusKm === 10) {
    // L1 (4-char) documents are coarser than 5-10 km and only match from 25 km upward.
    return documentCell.length === 5 && coveringCells.includes(documentCell);
  }
  if (radiusKm === 25) {
    if (documentCell.length === 5) return coveringCells.includes(documentCell);
    return coveringCells.some((c) => c.slice(0, 4) === documentCell);
  }
  // 50 km and 100 km covering cells are precision 4; match on the document's 4-char prefix.
  const prefix4 = documentCell.slice(0, 4);
  return coveringCells.includes(prefix4);
}

export interface ProximityBudgetConfig {
  readonly anonymousPerMinute?: number;
  readonly anonymousPerHour?: number;
  readonly tokenPerMinute?: number;
  readonly tokenPerHour?: number;
  readonly newCentersPerHour?: number;
  readonly newCentersPer24h?: number;
  readonly onPatternSignal?: (signal: {
    readonly callerKey: string;
    readonly distinctCenters: number;
    readonly queryCount: number;
  }) => void;
}

export interface ProximityBudgetRequest {
  readonly callerKey: string;
  readonly callerClass: Exclude<ProximityCallerClass, 'vault'>;
  readonly centerCell: Cell;
  readonly now: number;
}

export interface ProximityBudgetOutcome {
  readonly areaChangesRemaining: number;
  readonly patternDetected: boolean;
}

export interface ProximityBudget {
  consume(req: ProximityBudgetRequest): Result<ProximityBudgetOutcome, AppError>;
}

interface CallerWindowState {
  readonly queryTimes: number[];
  readonly centerFirstSeen: Map<string, number>;
  readonly newCenterTimes: number[];
  readonly recentCenterEvents: { readonly center: string; readonly at: number }[];
  penaltyUntil: number;
}

function areCellsWithin25Km(a: Cell, b: Cell): boolean {
  const bucket = bucketBetween(a, b);
  return bucket.ok && (bucket.value === 'lt5' || bucket.value === '5_10' || bucket.value === '10_25');
}

/**
 * Shared relay proximity budget (F06.S02.M03) consumed by every relay request carrying a center
 * (both discovery.proximity.search and discovery.search.query with near / filters.distanceKm).
 */
export function createProximityBudget(config: ProximityBudgetConfig = {}): ProximityBudget {
  const anonMin = config.anonymousPerMinute ?? PROXIMITY_BUDGET_DEFAULTS.anonymousPerMinute;
  const anonHr = config.anonymousPerHour ?? PROXIMITY_BUDGET_DEFAULTS.anonymousPerHour;
  const tokenMin = config.tokenPerMinute ?? PROXIMITY_BUDGET_DEFAULTS.tokenPerMinute;
  const tokenHr = config.tokenPerHour ?? PROXIMITY_BUDGET_DEFAULTS.tokenPerHour;
  const newPerHr = config.newCentersPerHour ?? PROXIMITY_BUDGET_DEFAULTS.newCentersPerHour;
  const newPerDay = config.newCentersPer24h ?? PROXIMITY_BUDGET_DEFAULTS.newCentersPer24h;

  const states = new Map<string, CallerWindowState>();

  function getState(callerKey: string): CallerWindowState {
    let st = states.get(callerKey);
    if (!st) {
      st = { queryTimes: [], centerFirstSeen: new Map(), newCenterTimes: [], recentCenterEvents: [], penaltyUntil: 0 };
      states.set(callerKey, st);
    }
    return st;
  }

  return {
    consume(req: ProximityBudgetRequest): Result<ProximityBudgetOutcome, AppError> {
      const { callerKey, callerClass, centerCell, now } = req;
      const st = getState(callerKey);

      // Prune expired entries across sliding windows.
      while (st.queryTimes.length > 0 && st.queryTimes[0]! <= now - HOUR_MS) st.queryTimes.shift();
      while (st.newCenterTimes.length > 0 && st.newCenterTimes[0]! <= now - DAY_MS) st.newCenterTimes.shift();
      while (st.recentCenterEvents.length > 0 && st.recentCenterEvents[0]!.at <= now - HOUR_MS) {
        st.recentCenterEvents.shift();
      }
      for (const [cell, seenAt] of st.centerFirstSeen) {
        if (seenAt <= now - DAY_MS) st.centerFirstSeen.delete(cell);
      }

      const penaltyFactor = st.penaltyUntil > now ? 0.5 : 1;
      const perMinuteCap = Math.max(1, Math.floor((callerClass === 'anonymous' ? anonMin : tokenMin) * penaltyFactor));
      const perHourCap = Math.max(1, Math.floor((callerClass === 'anonymous' ? anonHr : tokenHr) * penaltyFactor));

      // Check per-minute and per-hour query limits first.
      const lastMinute = st.queryTimes.filter((t) => t > now - MINUTE_MS);
      if (lastMinute.length >= perMinuteCap) {
        const retryAfterMs = Math.max(1, lastMinute[0]! + MINUTE_MS - now);
        return err(appError('RATE_LIMITED', { params: { reason: 'per_minute' }, retryAfterMs }));
      }
      if (st.queryTimes.length >= perHourCap) {
        const retryAfterMs = Math.max(1, st.queryTimes[0]! + HOUR_MS - now);
        return err(appError('RATE_LIMITED', { params: { reason: 'per_hour' }, retryAfterMs }));
      }

      // Check distinct-center limits (read.proximity.center_new: 2/h and 5/24h).
      const isNewCenter = !st.centerFirstSeen.has(centerCell);
      if (isNewCenter) {
        const newLastHour = st.newCenterTimes.filter((t) => t > now - HOUR_MS);
        if (newLastHour.length >= newPerHr) {
          const retryAfterMs = Math.max(1, newLastHour[0]! + HOUR_MS - now);
          return err(appError('RATE_LIMITED', { params: { reason: 'center_changes' }, retryAfterMs }));
        }
        if (st.newCenterTimes.length >= newPerDay) {
          const retryAfterMs = Math.max(1, st.newCenterTimes[0]! + DAY_MS - now);
          return err(appError('RATE_LIMITED', { params: { reason: 'center_changes' }, retryAfterMs }));
        }
      }

      // Record accepted consumption.
      st.queryTimes.push(now);
      st.recentCenterEvents.push({ center: centerCell, at: now });
      if (isNewCenter) {
        st.centerFirstSeen.set(centerCell, now);
        st.newCenterTimes.push(now);
      }

      // Pattern detector: > 8 queries in 1 hour touching >= 4 distinct centers within 25 km of each other.
      let patternDetected = false;
      if (st.recentCenterEvents.length > PROXIMITY_BUDGET_DEFAULTS.patternMinQueries) {
        const distinct = [...new Set(st.recentCenterEvents.map((e) => e.center))];
        if (distinct.length >= PROXIMITY_BUDGET_DEFAULTS.patternMinCenters) {
          const clustered = distinct.some(
            (anchor) => distinct.filter((other) => areCellsWithin25Km(anchor, other)).length >= PROXIMITY_BUDGET_DEFAULTS.patternMinCenters,
          );
          if (clustered) {
            patternDetected = true;
            st.penaltyUntil = Math.max(st.penaltyUntil, now + PROXIMITY_BUDGET_DEFAULTS.patternPenaltyMs);
            config.onPatternSignal?.({
              callerKey,
              distinctCenters: distinct.length,
              queryCount: st.recentCenterEvents.length,
            });
          }
        }
      }

      const usedInDay = st.newCenterTimes.length;
      const usedInHour = st.newCenterTimes.filter((t) => t > now - HOUR_MS).length;
      const areaChangesRemaining = Math.max(0, Math.min(newPerDay - usedInDay, newPerHr - usedInHour));
      return ok({ areaChangesRemaining, patternDetected });
    },
  };
}

/** Consumes the shared proximity budget on a relay, failing closed on limiter error. */
export function consumeProximityBudget(
  budget: ProximityBudget | undefined,
  req: ProximityBudgetRequest,
): Result<ProximityBudgetOutcome, AppError> {
  if (!budget) return ok({ areaChangesRemaining: PROXIMITY_BUDGET_DEFAULTS.newCentersPer24h, patternDetected: false });
  try {
    return budget.consume(req);
  } catch {
    return err(appError('RATE_LIMITED', { params: { reason: 'limiter_unavailable' }, retryAfterMs: 30_000 }));
  }
}

const POSTED_WITHIN_MS: Readonly<Record<'24h' | '7d' | '30d', number>> = Object.freeze({
  '24h': DAY_MS,
  '7d': 7 * DAY_MS,
  '30d': 30 * DAY_MS,
});

/** Pure evaluator applying a validated F06.S01.M03 filter to a SearchDocument. */
export function filterDocumentMatches(
  doc: SearchDocument,
  validated: ValidatedFilter,
  nowMs: number,
): boolean {
  const f: Filter = validated.filter;
  if (f.categoryIds && !validated.categoryIds.includes(doc.categoryId)) return false;
  if (f.listingKinds && !f.listingKinds.includes(doc.listingKind)) return false;
  if (f.conditions) {
    if (!doc.condition || !(f.conditions as readonly string[]).includes(doc.condition)) return false;
  }
  if (f.price) {
    if (doc.priceMinor === undefined || doc.currency !== f.price.currency) return false;
    const price = BigInt(doc.priceMinor);
    if (f.price.min !== undefined && price < BigInt(f.price.min)) return false;
    if (f.price.max !== undefined && price > BigInt(f.price.max)) return false;
  }
  if (f.barterAcceptable !== undefined && doc.barterAcceptable !== f.barterAcceptable) return false;
  if (f.postedWithin) {
    const cutoff = nowMs - POSTED_WITHIN_MS[f.postedWithin];
    if (Date.parse(doc.firstSeenAt) < cutoff) return false;
  }
  if (f.distanceKm !== undefined) {
    if (!cellMatchesCoverage(doc.geoCell, validated.cells, f.distanceKm)) return false;
  }
  return true;
}

const defaultFilterPorts: FilterPorts = {
  categories: { expand: (id) => ok([id]) },
  currencies: { isRegistered: () => ok(true) },
};

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

interface ProximityCursorPayload {
  readonly h: string;
  readonly o: number;
  readonly t: number;
  readonly m: string;
}

async function encodeProximityCursor(
  secret: string,
  queryHash: string,
  offset: number,
  nowMs: number,
): Promise<string> {
  const m = await requestHash({ secret, queryHash, offset, nowMs });
  return bytesToBase64url(textEncoder.encode(canonicalJson({ h: queryHash, o: offset, t: nowMs, m })));
}

async function decodeProximityCursor(
  secret: string,
  cursor: string,
  expectedHash: string,
  nowMs: number,
): Promise<Result<number, AppError>> {
  let raw: unknown;
  try {
    const bytes = base64urlToBytes(cursor);
    if (!bytes) return err(appError('EXPIRED'));
    raw = JSON.parse(textDecoder.decode(bytes));
  } catch {
    return err(appError('EXPIRED'));
  }
  if (
    !raw || typeof raw !== 'object' || Array.isArray(raw)
    || typeof (raw as Record<string, unknown>)['h'] !== 'string'
    || typeof (raw as Record<string, unknown>)['o'] !== 'number'
    || typeof (raw as Record<string, unknown>)['t'] !== 'number'
    || typeof (raw as Record<string, unknown>)['m'] !== 'string'
  ) {
    return err(appError('EXPIRED'));
  }
  const c = raw as ProximityCursorPayload;
  const expectedMac = await requestHash({ secret, queryHash: c.h, offset: c.o, nowMs: c.t });
  if (c.h !== expectedHash || c.m !== expectedMac || !Number.isInteger(c.o) || c.o < 0) {
    return err(appError('EXPIRED'));
  }
  if (nowMs - c.t > CURSOR_TTL_MS || c.t > nowMs + MINUTE_MS) {
    return err(appError('EXPIRED'));
  }
  return ok(c.o);
}

function listAllRows<T, K extends string>(repo: ReadRepo<T, K>, maxRows = 10_000): T[] {
  const out: T[] = [];
  let cursor: string | undefined;
  do {
    const page = repo.query({ limit: 500, ...(cursor ? { cursor } : {}) });
    if (!page.ok) break;
    for (const item of page.value.items) out.push(item.data);
    cursor = page.value.nextCursor;
  } while (cursor && out.length < maxRows);
  return out;
}

export interface ProximityResultItem {
  readonly documentId: string;
  readonly sourceKind: 'listing';
  readonly sourceId: string;
  readonly sourceRevision: number;
  readonly projectionCid: string;
  readonly authorDid: string;
  readonly title: string;
  readonly priceMinor?: number;
  readonly currency?: string;
  readonly geoCell: Cell;
  readonly distanceBucket: Bucket;
  readonly promoted: boolean;
  readonly promotedBy?: string;
  readonly explain: readonly ExplainEntry[];
  readonly provenance: readonly string[];
  readonly envelope?: unknown;
}

export interface ProximitySearchResult {
  readonly items: readonly ProximityResultItem[];
  readonly nextCursor?: string;
  readonly areaChangesRemaining?: number;
  readonly rankingPolicyFollowed?: boolean;
}

export interface ProximityOptions {
  /** 'vault' (default) or 'relay'. */
  readonly surface?: 'vault' | 'relay';
  /** Vault mode: returns unlocked local principal DID. */
  readonly localPrincipal?: () => string;
  /** Relay mode: relay identifier used for provenance and promotedBy labels. */
  readonly relayId?: string;
  /** Relay mode: whether anonymous callers are permitted (default true). */
  readonly anonymousAllowed?: boolean;
  /** Relay mode: minimum radius for anonymous callers (default 25 km). */
  readonly anonymousMinRadiusKm?: number;
  /** Relay mode: whether relay-sold promotion is active (always false in vault). */
  readonly promotionEnabled?: boolean;
  /** Relay mode: active scoring config (vault always uses DEFAULT_RANKING_CONFIG). */
  readonly scoringConfig?: () => ScoringConfig;
  /** Shared proximity budget tracker (pass the same instance to searchQueryDefinitions on a relay). */
  readonly budget?: ProximityBudget;
  /** Caller key resolver for relay proximity budget (access-token id or truncated IP prefix). */
  readonly callerKey?: (actorId: string, kind: Actor['kind']) => string;
  /** Optional F06.S01.M03 filter validation ports. */
  readonly filterPorts?: FilterPorts;
  /** Vault display-time blocked-author filter (F07.S02.M02). */
  readonly isBlocked?: (authorDid: string) => boolean;
  /** Vault display-time local-hide filter (F12.S01.M01). */
  readonly isHidden?: (documentId: string) => boolean;
  /** When true in vault mode, sending a center finer than the user's publicLevel requires confirmFinerCenter: true (V09). */
  readonly enforcePublicLevelConfirmation?: boolean;
  /** Secret for MAC-binding cursors. */
  readonly cursorSecret?: string;
  /** Include active retainedListingRepo records alongside searchDocumentRepo (default true). */
  readonly includeRetainedListings?: boolean;
}

function provenanceOf(doc: SearchDocument, relayId: string | undefined, surface: 'vault' | 'relay'): string[] {
  if (surface === 'relay') return [relayId ? `relay:${relayId}` : 'relay'];
  const out: string[] = [];
  if (doc.origin === 'own') out.push('device');
  else if (doc.origin === 'imported') out.push('imported');
  else if (doc.origin === 'fetched') {
    if (doc.provenanceRelays.length > 0) {
      for (const r of doc.provenanceRelays) out.push(`relay:${r}`);
    } else {
      out.push('device');
    }
  } else {
    out.push('device');
  }
  return out;
}

/**
 * Defines F06.S02.M03 Proximity Queries (1/1 op):
 * - discovery.proximity.search
 */
export function proximityDefinitions(options: ProximityOptions = {}) {
  const surface = options.surface ?? 'vault';
  const cursorSecret = options.cursorSecret ?? `proximity:${options.relayId ?? 'local'}`;
  const budget = options.budget ?? (surface === 'relay' ? createProximityBudget() : undefined);

  const search = defineQuery({
    name: 'discovery.proximity.search',
    module: MODULE,
    capability: 'discovery.proximity_area.search',
    surface: 'both',
    auth: surface === 'relay' ? 'public' : 'required',
    input: z.strictObject({
      centerCell: z.string().max(32).optional(),
      radiusKm: z.number(),
      filters: z.unknown().optional(),
      sort: z.enum(['bucket_then_relevance', 'newest']).default('bucket_then_relevance'),
      cursor: z.string().max(1024).optional(),
      limit: z.int().min(1).max(PROXIMITY_BUDGET_DEFAULTS.maxLimit).default(PROXIMITY_BUDGET_DEFAULTS.defaultLimit),
      confirmFinerCenter: z.boolean().optional(),
    }),
    async handler(ctx, input): Promise<Result<ProximitySearchResult, AppError>> {
      const nowMs = ctx.clock.now();

      // Determine caller class and check surface authorization.
      let callerClass: ProximityCallerClass;
      let principal: string | undefined;
      if (surface === 'vault') {
        if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
        principal = options.localPrincipal?.() ?? ctx.actor.id;
        if (ctx.actor.kind === 'user' && (ctx.actor.id !== principal || ctx.tenantId !== principal)) {
          return err(appError('FORBIDDEN'));
        }
        callerClass = 'vault';
      } else {
        if (ctx.actor.kind === 'anonymous') {
          if (options.anonymousAllowed === false) return err(appError('FORBIDDEN'));
          callerClass = 'anonymous';
        } else {
          callerClass = 'token';
        }
      }

      // V03 & V09: resolve center cell from input or vault public location setting.
      let centerCell = input.centerCell;
      if (surface === 'vault' && principal) {
        const settingRow = ctx.tx.repo(locationSettingRepo).get(principal);
        if (centerCell === undefined) {
          centerCell = settingRow ? publicLocationCell(settingRow.data) : undefined;
        } else if (
          options.enforcePublicLevelConfirmation
          && settingRow
          && settingRow.data.publicLevel === 'L1'
          && centerCell.length === 5
          && input.confirmFinerCenter !== true
        ) {
          return err(appError('PRECONDITION_FAILED', { params: { reason: 'confirm_finer_center' } }));
        }
      }
      if (centerCell === undefined) {
        return err(proximityErrors.make('DISCOVERY_CENTER_REQUIRED'));
      }

      // V01 & V02 & V07: check center precision and radius before any index work.
      const validCenter = assertCenterForCaller(centerCell, callerClass);
      if (!validCenter.ok) return validCenter;
      const validRadius = assertRadius(input.radiusKm, callerClass, options.anonymousMinRadiusKm);
      if (!validRadius.ok) return validRadius;

      // V08: validate optional F06.S01.M03 filter object.
      let validatedFilter: ValidatedFilter | undefined;
      if (input.filters !== undefined) {
        const ports: FilterPorts = {
          ...(options.filterPorts ?? defaultFilterPorts),
          ...(centerCell.length === 5 ? { homeCell: () => centerCell } : {}),
        };
        const vf = validateFilter(input.filters, ports);
        if (!vf.ok) return vf;
        validatedFilter = vf.value;
      }

      // V04 & V05: relay shared proximity budget check BEFORE touching the index.
      let areaChangesRemaining: number | undefined;
      if (surface === 'relay') {
        const actorId = ctx.actor.kind === 'anonymous' ? 'anonymous' : ctx.actor.id;
        const callerKey =
          options.callerKey?.(actorId, ctx.actor.kind)
          ?? (ctx.actor.kind === 'anonymous' ? `anon:${ctx.tenantId}` : `token:${actorId}`);
        const consumed = consumeProximityBudget(budget, {
          callerKey,
          callerClass: callerClass === 'anonymous' ? 'anonymous' : 'token',
          centerCell: validCenter.value,
          now: nowMs,
        });
        if (!consumed.ok) return consumed;
        areaChangesRemaining = consumed.value.areaChangesRemaining;
      }

      // Compute cell coverage set (max 512 cells, never numeric distance filtering).
      const covered = cellsForRadius(validCenter.value, validRadius.value);
      if (!covered.ok) return covered;
      const coveringCells = covered.value;

      // V06 & cursor verification.
      const filterKey = validatedFilter ? filterCacheKey(validatedFilter.filter) : '{}';
      const queryHash = await requestHash({
        centerCell: validCenter.value,
        radiusKm: validRadius.value,
        filterKey,
        sort: input.sort,
      });

      let offset = 0;
      if (input.cursor !== undefined) {
        const decodedOffset = await decodeProximityCursor(cursorSecret, input.cursor, queryHash, nowMs);
        if (!decodedOffset.ok) return decodedOffset;
        offset = decodedOffset.value;
      }
      if (offset + input.limit > MAX_DEPTH) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'limit', code: 'DEPTH_EXCEEDED' }] }));
      }

      // Gather active documents from searchDocumentRepo (+ optional retainedListingRepo fallback).
      const docsByKey = new Map<string, SearchDocument>();
      for (const doc of listAllRows(ctx.tx.repo(searchDocumentRepo))) {
        if (doc.status !== 'active' || doc.title === null) continue;
        const effectiveExpiry = Math.min(Date.parse(doc.expiresAt), Date.parse(doc.firstSeenAt) + MAX_DOCUMENT_LIFETIME_MS);
        if (effectiveExpiry <= nowMs) continue;
        docsByKey.set(searchDocumentKey(doc.authorDid, doc.sourceId), doc);
      }

      if (options.includeRetainedListings !== false) {
        for (const ret of listAllRows(ctx.tx.repo(retainedListingRepo))) {
          const p = ret.projection;
          if (!p || ret.conflicted) continue;
          if (Date.parse(p.expiresAt) <= nowMs) continue;
          const key = searchDocumentKey(ret.ownerId, ret.listingId);
          if (docsByKey.has(key)) continue;
          const cellOk = assertPublicCell(p.regionCell);
          if (!cellOk.ok || cellOk.value.length < 4) continue;
          docsByKey.set(key, {
            id: p.listingId,
            tenantId: ctx.tenantId,
            sourceKind: 'listing',
            sourceId: p.listingId,
            sourceRevision: ret.remoteRevision,
            authorDid: ret.ownerId,
            projectionCid: ret.cid,
            origin: surface === 'relay' ? 'relay_published' : 'fetched',
            provenanceRelays: [],
            listingKind: p.kind,
            title: p.title,
            body: p.description,
            tags: [...p.tags],
            categoryId: p.categoryId,
            ...(p.value ? { priceMinor: Number(p.value.amount), currency: p.value.currency } : {}),
            ...(p.condition ? { condition: p.condition } : {}),
            barterAcceptable: p.barterOptIn,
            inStock: p.availability === 'available',
            geoCell: cellOk.value,
            geoCell4: cellOk.value.slice(0, 4),
            claimedPublishedAt: ret.observedAt,
            firstSeenAt: ret.observedAt,
            authorFirstSeenAt: ret.observedAt,
            expiresAt: p.expiresAt,
            envelope: ret.envelopes[0],
            status: 'active',
            createdAt: ret.observedAt,
            updatedAt: ret.observedAt,
          });
        }
      }

      // Filter by cell set, validated filters, and display-time blocks/hides.
      const matched: { readonly doc: SearchDocument; readonly bucket: Bucket }[] = [];
      for (const doc of docsByKey.values()) {
        if (!doc.geoCell || !cellMatchesCoverage(doc.geoCell, coveringCells, validRadius.value)) continue;
        if (validatedFilter && !filterDocumentMatches(doc, validatedFilter, nowMs)) continue;
        if (surface === 'vault') {
          if (options.isBlocked?.(doc.authorDid)) continue;
          if (options.isHidden?.(doc.id)) continue;
        }
        const bucketRes = bucketize(validCenter.value, doc.geoCell);
        if (!bucketRes.ok) continue;
        matched.push({ doc, bucket: bucketRes.value });
      }

      // Score using F06.S03.M01 (vault always uses bundled default with promotion disabled).
      const promotionEnabled = surface === 'relay' && options.promotionEnabled === true;
      const scoringConfig: ScoringConfig =
        surface === 'relay' && options.scoringConfig ? options.scoringConfig() : DEFAULT_RANKING_CONFIG;

      const scoredEntries: {
        readonly doc: SearchDocument;
        readonly bucket: Bucket;
        readonly relevanceScore: number;
        readonly compositeScore: number;
        readonly promotedApplied: boolean;
        readonly ageDays: number;
        readonly recencyComponent: number;
        readonly distanceComponent: number;
        readonly explain: readonly ExplainEntry[];
      }[] = [];

      for (const { doc, bucket } of matched) {
        const exp = explainComponents(
          {
            documentId: doc.id,
            firstSeenAt: doc.firstSeenAt,
            claimedPublishedAt: doc.claimedPublishedAt,
            distanceBucket: bucket,
            ...(promotionEnabled && doc.promotedUntil ? { promoted: true, promotedUntil: doc.promotedUntil } : {}),
          },
          scoringConfig,
          { now: nowMs, hasText: false, hasDistance: true, promotionEnabled },
        );
        if (!exp.ok) continue;
        const c = exp.value.components;
        // Disjoint bucket tier intervals preserve exact bucket-first, then relevance ordering without using numeric distance.
        const bucketTierScore = (4 - DISTANCE_BUCKET_ORDER[bucket]) * 2 + c.final;
        scoredEntries.push({
          doc,
          bucket,
          relevanceScore: c.final,
          compositeScore: Math.round(bucketTierScore * 1e6) / 1e6,
          promotedApplied: c.promotedApplied,
          ageDays: c.ageDays,
          recencyComponent: c.recency,
          distanceComponent: c.distance ?? 0,
          explain: exp.value.explain,
        });
      }

      const byDocId = new Map(scoredEntries.map((e) => [e.doc.id, e]));
      let items: ProximityResultItem[];
      let hasMore: boolean;
      let rankingPolicyFollowed: boolean | undefined;

      if (input.sort === 'newest') {
        const sorted = [...scoredEntries].sort((a, b) => {
          const anchorA = Math.min(Date.parse(a.doc.claimedPublishedAt), Date.parse(a.doc.firstSeenAt));
          const anchorB = Math.min(Date.parse(b.doc.claimedPublishedAt), Date.parse(b.doc.firstSeenAt));
          if (anchorA !== anchorB) return anchorB - anchorA;
          return a.doc.projectionCid < b.doc.projectionCid ? -1 : a.doc.projectionCid > b.doc.projectionCid ? 1 : 0;
        });
        const capped = sorted.slice(0, MAX_DEPTH);
        const pageSlice = capped.slice(offset, offset + input.limit);
        hasMore = offset + pageSlice.length < capped.length;
        items = pageSlice.map((entry) => ({
          documentId: entry.doc.id,
          sourceKind: 'listing',
          sourceId: entry.doc.sourceId,
          sourceRevision: entry.doc.sourceRevision,
          projectionCid: entry.doc.projectionCid,
          authorDid: entry.doc.authorDid,
          title: entry.doc.title!,
          ...(entry.doc.priceMinor !== undefined ? { priceMinor: entry.doc.priceMinor, currency: entry.doc.currency! } : {}),
          geoCell: entry.doc.geoCell,
          distanceBucket: entry.bucket,
          promoted: entry.promotedApplied,
          ...(entry.promotedApplied && options.relayId ? { promotedBy: options.relayId } : {}),
          explain: entry.explain,
          provenance: provenanceOf(entry.doc, options.relayId, surface),
          ...(surface === 'relay' && entry.doc.envelope !== undefined ? { envelope: entry.doc.envelope } : {}),
        }));
        rankingPolicyFollowed = true;
      } else {
        // bucket_then_relevance: sort by composite score desc, newer firstSeenAt, smaller documentId, then rerank with F06.S03.M02.
        const sorted = [...scoredEntries].sort((a, b) =>
          compareScored(
            { score: a.compositeScore, firstSeenAt: a.doc.firstSeenAt, documentId: a.doc.id },
            { score: b.compositeScore, firstSeenAt: b.doc.firstSeenAt, documentId: b.doc.id },
          ),
        );
        const candidates: FairnessCandidate[] = sorted.slice(0, MAX_DEPTH).map((e) => ({
          documentId: e.doc.id,
          authorDid: e.doc.authorDid,
          score: e.compositeScore,
          promoted: e.promotedApplied,
          authorFirstSeenAt: e.doc.authorFirstSeenAt,
          firstSeenAt: e.doc.firstSeenAt,
          components: {
            text: null,
            recency: e.recencyComponent,
            distance: e.distanceComponent,
            distanceBucket: e.bucket,
            ageDays: e.ageDays,
            ...(scoringConfig.origin === 'bundled' ? { defaultRanking: true } : {}),
          },
        }));

        const reranked = rerank(
          candidates,
          { pageSize: input.limit, windowPosition: offset },
          { now: nowMs, promotionEnabled },
        );
        if (!reranked.ok) {
          // If pageSize < 5 has promoted candidates, fall back to non-promoted organic ordering safely.
          const organic = candidates.map((c) => ({ ...c, promoted: false }));
          const retry = rerank(
            organic,
            { pageSize: input.limit, windowPosition: offset },
            { now: nowMs, promotionEnabled: false },
          );
          if (!retry.ok) return retry;
          hasMore = retry.value.nextWindowPosition !== null;
          const audited = auditPage(retry.value.items, { promotionEnabled: false, pageSize: input.limit });
          rankingPolicyFollowed = audited.ok;
          items = retry.value.items.map((r) => {
            const entry = byDocId.get(r.documentId)!;
            return {
              documentId: entry.doc.id,
              sourceKind: 'listing',
              sourceId: entry.doc.sourceId,
              sourceRevision: entry.doc.sourceRevision,
              projectionCid: entry.doc.projectionCid,
              authorDid: entry.doc.authorDid,
              title: entry.doc.title!,
              ...(entry.doc.priceMinor !== undefined ? { priceMinor: entry.doc.priceMinor, currency: entry.doc.currency! } : {}),
              geoCell: entry.doc.geoCell,
              distanceBucket: entry.bucket,
              promoted: r.promoted,
              explain: r.explain,
              provenance: provenanceOf(entry.doc, options.relayId, surface),
              ...(surface === 'relay' && entry.doc.envelope !== undefined ? { envelope: entry.doc.envelope } : {}),
            };
          });
        } else {
          hasMore = reranked.value.nextWindowPosition !== null;
          const audited = auditPage(reranked.value.items, { promotionEnabled, pageSize: input.limit });
          rankingPolicyFollowed = audited.ok;
          items = reranked.value.items.map((r) => {
            const entry = byDocId.get(r.documentId)!;
            return {
              documentId: entry.doc.id,
              sourceKind: 'listing',
              sourceId: entry.doc.sourceId,
              sourceRevision: entry.doc.sourceRevision,
              projectionCid: entry.doc.projectionCid,
              authorDid: entry.doc.authorDid,
              title: entry.doc.title!,
              ...(entry.doc.priceMinor !== undefined ? { priceMinor: entry.doc.priceMinor, currency: entry.doc.currency! } : {}),
              geoCell: entry.doc.geoCell,
              distanceBucket: entry.bucket,
              promoted: r.promoted,
              ...(r.promoted && options.relayId ? { promotedBy: options.relayId } : {}),
              explain: r.explain,
              provenance: provenanceOf(entry.doc, options.relayId, surface),
              ...(surface === 'relay' && entry.doc.envelope !== undefined ? { envelope: entry.doc.envelope } : {}),
            };
          });
        }
      }

      const nextOffset = offset + items.length;
      const nextCursor =
        hasMore && nextOffset < MAX_DEPTH
          ? await encodeProximityCursor(cursorSecret, queryHash, nextOffset, nowMs)
          : undefined;

      return ok({
        items,
        ...(nextCursor !== undefined ? { nextCursor } : {}),
        ...(areaChangesRemaining !== undefined ? { areaChangesRemaining } : {}),
        ...(surface === 'vault' && rankingPolicyFollowed !== undefined ? { rankingPolicyFollowed } : {}),
      });
    },
  });

  return {
    search,
    all: [search] as const,
  };
}
