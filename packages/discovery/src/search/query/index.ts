// F06.S01.M02 Search query & saved searches: sanitized full-text queries, vault-local P3 SavedSearch lifecycle,
// L1-only pull scope, separate local/relay sections with signature verification & fairness auditing.
import {
  appError,
  base64urlToBytes,
  bytesToBase64url,
  canonicalJson,
  codePointLength,
  decodableDid,
  defineCommand,
  defineErrors,
  defineEvent,
  defineQuery,
  defineRepo,
  err,
  ok,
  requestHash,
  timestamp,
  uuidv7String,
  z,
  type Actor,
  type AppError,
  type CommandContext,
  type HandlerContext,
  type ReadRepo,
  type Result,
  type StoredRecord,
  type WriteScope,
} from '@classrup/kernel';
import {
  assertPublicCell,
  cellsForRadius,
  discoveryGeoErrors,
  type Bucket,
  type Cell,
  type RadiusKm,
} from '../../geoprivacy/coarse/index.ts';
import { locationSettingRepo } from '../../geoprivacy/location/index.ts';
import {
  assertCenterForCaller,
  assertRadius,
  bucketize,
  cellMatchesCoverage,
  consumeProximityBudget,
  createProximityBudget,
  DISTANCE_BUCKET_ORDER,
  filterDocumentMatches,
  PROXIMITY_BUDGET_DEFAULTS,
  type ProximityBudget,
  type ProximityCallerClass,
} from '../../geoprivacy/proximity/index.ts';
import {
  MAX_DOCUMENT_LIFETIME_MS,
  searchDocumentKey,
  searchDocumentRepo,
  type SearchDocument,
} from '../index_ops/index.ts';
import {
  filterCacheKey,
  validateFilter,
  type Filter,
  type FilterPorts,
  type ValidatedFilter,
} from '../filter/index.ts';
import {
  publicListingSchema,
  retainedListingRepo,
  type VerifiedStatement,
} from '../index.ts';
import {
  compareScored,
  DEFAULT_RANKING_CONFIG,
  explainComponents,
  scoreTextRelevance,
  type ScoringConfig,
} from '../../ranking/relevance/index.ts';
import {
  auditPage,
  rerank,
  type ExplainEntry,
  type FairnessCandidate,
  type RerankedItem,
} from '../../ranking/fairness/index.ts';

const MODULE = 'F06.S01.M02';
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const CURSOR_TTL_MS = 15 * MINUTE_MS;
const MAX_DEPTH = 500;
const MAX_QUERY_CHARS = 200;
const MAX_QUERY_TERMS = 12;
const MAX_TERM_CHARS = 64;
const MAX_SAVED_SEARCHES = 25;
const MAX_SAVED_SEARCH_NAME = 60;
const MAX_MATCHED_DOC_IDS = 200;
const MAX_PULL_CELLS = 32;
const MAX_INSTANT_ALERTS_PER_DAY = 20;
const PULL_INTERVAL_MINUTES = 30;
const CONTROL_OR_BIDI_RE = /[\p{Cc}\p{Cf}]/gu;
const CELL45_RE = /^[0123456789bcdefghjkmnpqrstuvwxyz]{4,5}$/;
const USABLE_TOKEN_RE = /[\p{L}\p{N}]+/gu;

export const SAVED_SEARCH_SCHEMA = 'classrup.discovery.saved_search/v1';

export const searchQueryErrors = defineErrors({
  DISCOVERY_QUERY_INVALID: { status: 422, retryable: false },
  DISCOVERY_SAVED_SEARCH_LIMIT: { status: 409, retryable: false },
  DISCOVERY_RELAY_ITEM_UNVERIFIED: { status: 502, retryable: false },
});

export interface SanitizedQuery {
  readonly normalized: string;
  readonly terms: readonly string[];
  /** FTS5-safe expression: every term is quoted so operators (NEAR, OR, NOT, *, :) never execute. */
  readonly ftsExpression: string;
  readonly hasTerms: boolean;
}

/**
 * Sanitizes and parses user query text (V01):
 * - NFC normalized, control/bidi characters stripped
 * - <= 200 code points, <= 12 terms, each term 1..64 code points
 * - Every term is double-quoted for FTS5 safety so operators never execute.
 */
export function sanitizeQueryText(raw: string | undefined): Result<SanitizedQuery, AppError> {
  if (raw === undefined || raw === '') {
    return ok({ normalized: '', terms: [], ftsExpression: '', hasTerms: false });
  }
  if (typeof raw !== 'string') {
    return err(searchQueryErrors.make('DISCOVERY_QUERY_INVALID', { fields: [{ path: 'q', code: 'INVALID_TYPE' }] }));
  }
  const cleaned = raw.normalize('NFC').replace(CONTROL_OR_BIDI_RE, '').trim();
  if (cleaned.length === 0) {
    // Pure whitespace is treated as an empty browse query; control-only non-whitespace input is rejected.
    if (/^\s*$/.test(raw)) {
      return ok({ normalized: '', terms: [], ftsExpression: '', hasTerms: false });
    }
    return err(searchQueryErrors.make('DISCOVERY_QUERY_INVALID', { fields: [{ path: 'q', code: 'NO_USABLE_TERMS' }] }));
  }
  if (codePointLength(cleaned) > MAX_QUERY_CHARS) {
    return err(searchQueryErrors.make('DISCOVERY_QUERY_INVALID', { fields: [{ path: 'q', code: 'TOO_LONG' }] }));
  }

  // Extract quoted phrases and bare tokens, ignoring unmatched quotes and punctuation-only fragments.
  const rawChunks: string[] = [];
  let i = 0;
  while (i < cleaned.length) {
    while (i < cleaned.length && /\s/.test(cleaned[i]!)) i++;
    if (i >= cleaned.length) break;
    if (cleaned[i] === '"') {
      const close = cleaned.indexOf('"', i + 1);
      if (close !== -1) {
        const inner = cleaned.slice(i + 1, close).trim();
        if (inner.length > 0) rawChunks.push(inner);
        i = close + 1;
        continue;
      }
      // Unbalanced quote: skip the quote character and continue parsing literals safely.
      i++;
      continue;
    }
    let j = i;
    while (j < cleaned.length && !/\s/.test(cleaned[j]!) && cleaned[j] !== '"') j++;
    const chunk = cleaned.slice(i, j).trim();
    if (chunk.length > 0) rawChunks.push(chunk);
    i = j;
  }

  const terms: string[] = [];
  for (const chunk of rawChunks) {
    const words = chunk.match(USABLE_TOKEN_RE);
    if (!words || words.length === 0) continue;
    const term = words.join(' ');
    const len = codePointLength(term);
    if (len < 1 || len > MAX_TERM_CHARS) {
      return err(searchQueryErrors.make('DISCOVERY_QUERY_INVALID', { fields: [{ path: 'q', code: 'TERM_TOO_LONG' }] }));
    }
    terms.push(term);
    if (terms.length > MAX_QUERY_TERMS) {
      return err(searchQueryErrors.make('DISCOVERY_QUERY_INVALID', { fields: [{ path: 'q', code: 'TOO_MANY_TERMS' }] }));
    }
  }

  if (terms.length === 0) {
    return err(searchQueryErrors.make('DISCOVERY_QUERY_INVALID', { fields: [{ path: 'q', code: 'NO_USABLE_TERMS' }] }));
  }

  const ftsExpression = terms.map((t) => `"${t.replace(/"/g, '""')}"`).join(' ');
  return ok({ normalized: terms.join(' '), terms, ftsExpression, hasTerms: true });
}

const alertModeSchema = z.enum(['off', 'instant', 'daily']);
const savedSearchStatusSchema = z.enum(['active', 'paused', 'deleted']);

export const savedSearchSchema = z.strictObject({
  id: uuidv7String(),
  tenantId: z.string().min(1).max(512),
  ownerDid: decodableDid(),
  name: z.string().min(1).max(240),
  queryText: z.string().max(800).optional(),
  filters: z.record(z.string().max(128), z.unknown()),
  centerCell: z.string().regex(CELL45_RE).optional(),
  radiusKm: z.union([z.literal(5), z.literal(10), z.literal(25), z.literal(50), z.literal(100)]).optional(),
  alertMode: alertModeSchema,
  status: savedSearchStatusSchema,
  watermarkAt: timestamp(),
  matchedDocIds: z.array(z.string().min(1).max(200)).max(MAX_MATCHED_DOC_IDS),
  instantAlertTimes24h: z.array(timestamp()).max(MAX_INSTANT_ALERTS_PER_DAY).default([]),
  lastEvaluatedAt: timestamp().optional(),
  lastMatchedAt: timestamp().optional(),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type SavedSearch = z.output<typeof savedSearchSchema>;

export const savedSearchMatchSchema = z.strictObject({
  savedSearchId: uuidv7String(),
  documentId: z.string().min(1).max(200),
  matchedAt: timestamp(),
});
export type SavedSearchMatch = z.output<typeof savedSearchMatchSchema>;

export const pullStateSchema = z.strictObject({
  lastPullAt: timestamp().optional(),
});
export type PullState = z.output<typeof pullStateSchema>;

export const savedSearchRepo = defineRepo({
  type: 'discovery.saved_search',
  schema: savedSearchSchema,
  indexes: {
    owner: (d) => d.ownerDid,
    status: (d) => d.status,
    alertMode: (d) => d.alertMode,
  },
});

export const savedSearchMatchRepo = defineRepo({
  type: 'discovery.saved_search_match',
  schema: savedSearchMatchSchema,
  indexes: {
    search: (d) => d.savedSearchId,
    doc: (d) => d.documentId,
  },
});

export const savedSearchPullStateRepo = defineRepo({
  type: 'discovery.pull_state',
  schema: pullStateSchema,
  indexes: {},
});

export const savedSearchMatchedEvent = defineEvent(
  'discovery.saved_search.matched',
  1,
  'P3',
  z.strictObject({
    savedSearchId: uuidv7String(),
    mode: z.enum(['instant', 'daily']),
    documentIds: z.array(z.string().min(1).max(200)).min(1).max(20),
    matchedAt: timestamp(),
  }),
);

export interface SearchResultItem {
  readonly documentId: string;
  readonly sourceKind: 'listing';
  readonly sourceId: string;
  readonly sourceRevision: number;
  readonly projectionCid: string;
  readonly authorDid: string;
  readonly title: string;
  readonly snippet: string;
  readonly priceMinor?: number;
  readonly currency?: string;
  readonly geoCell?: Cell;
  readonly distanceBucket?: Bucket;
  readonly promoted?: boolean;
  readonly promotedBy?: string;
  readonly explain: readonly ExplainEntry[];
  readonly provenance: readonly string[];
  readonly verified: true;
  readonly envelope?: unknown;
}

export interface SearchSection {
  readonly source: 'local' | 'relay';
  readonly relayId?: string;
  readonly status: 'ok' | 'error';
  readonly code?: string;
  readonly droppedUnverified?: number;
  readonly rankingPolicyFollowed?: boolean;
  readonly items: readonly SearchResultItem[];
}

export interface SearchQueryResult {
  readonly sections: readonly SearchSection[];
  readonly nextCursor?: { readonly local?: string; readonly relay?: string };
}

export interface RawRelaySearchItem {
  readonly documentId: string;
  readonly sourceId: string;
  readonly sourceRevision: number;
  readonly projectionCid: string;
  readonly authorDid: string;
  readonly title?: string;
  readonly snippet?: string;
  readonly priceMinor?: number;
  readonly currency?: string;
  readonly geoCell?: string;
  readonly promoted?: boolean;
  readonly explain?: readonly ExplainEntry[];
  readonly envelope?: unknown;
}

export interface RelayQueryResponse {
  readonly relayId: string;
  readonly items: readonly RawRelaySearchItem[];
  readonly nextCursor?: string;
}

export interface SearchQueryOptions {
  /** 'vault' (default) or 'relay'. Saved-search commands and pull scope run only in 'vault'. */
  readonly surface?: 'vault' | 'relay';
  /** Vault mode: unlocked local principal DID. */
  readonly localPrincipal?: () => string;
  /** Relay mode: id of the hosting relay. */
  readonly relayId?: string;
  /** Relay mode: whether anonymous callers are allowed (default true). */
  readonly anonymousAllowed?: boolean;
  /** Relay mode: minimum radius for anonymous callers with a center (default 25 km). */
  readonly anonymousMinRadiusKm?: number;
  /** Relay mode: whether promotion is active (always false for vault local ranking). */
  readonly promotionEnabled?: boolean;
  /** Relay mode: active ScoringConfig (vault always uses DEFAULT_RANKING_CONFIG). */
  readonly scoringConfig?: () => ScoringConfig;
  /** Shared F06.S02.M03 proximity budget instance for relay queries with near / filters.distanceKm. */
  readonly proximityBudget?: ProximityBudget;
  /** Relay caller key resolver for proximity budget. */
  readonly callerKey?: (actorId: string, kind: Actor['kind']) => string;
  /** Optional F06.S01.M03 filter validation ports. */
  readonly filterPorts?: FilterPorts;
  /** Vault display-time blocked-author filter (F07.S02.M02). */
  readonly isBlocked?: (authorDid: string) => boolean;
  /** Vault display-time local-hide filter (F12.S01.M01). */
  readonly isHidden?: (documentId: string) => boolean;
  /** Vault mode: optional relay search adapter for source 'relay' | 'both'. */
  readonly queryRelay?: (req: {
    readonly q?: string;
    readonly filters?: Filter;
    readonly near?: { readonly centerCell: Cell; readonly radiusKm: RadiusKm };
    readonly sort?: string;
    readonly cursor?: string;
    readonly limit: number;
  }) => Promise<RelayQueryResponse>;
  /** Vault mode: verifies signed projection envelopes returned by relays (V11). */
  readonly verifyEnvelope?: (input: unknown) => Promise<VerifiedStatement>;
  /** Vault mode: optional callback when a verified relay copy has a higher sourceRevision than local. */
  readonly onHigherRelayRevision?: (envelope: unknown, relayId: string) => void | Promise<void>;
  /** Vault mode: list of selected relay ids for saved-search L1 pulls. */
  readonly pullRelays?: () => readonly string[];
  /** Secret for MAC-binding local/relay query cursors. */
  readonly cursorSecret?: string;
  /** Include active retainedListingRepo records alongside searchDocumentRepo (default true). */
  readonly includeRetainedListings?: boolean;
}

const defaultFilterPorts: FilterPorts = {
  categories: { expand: (id) => ok([id]) },
  currencies: { isRegistered: () => ok(true) },
};

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

interface QueryCursorPayload {
  readonly h: string;
  readonly o: number;
  readonly t: number;
  readonly m: string;
}

async function encodeQueryCursor(secret: string, queryHash: string, offset: number, nowMs: number): Promise<string> {
  const m = await requestHash({ secret, queryHash, offset, nowMs });
  return bytesToBase64url(textEncoder.encode(canonicalJson({ h: queryHash, o: offset, t: nowMs, m })));
}

async function decodeQueryCursor(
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
  const c = raw as QueryCursorPayload;
  const expectedMac = await requestHash({ secret, queryHash: c.h, offset: c.o, nowMs: c.t });
  if (c.h !== expectedHash || c.m !== expectedMac || !Number.isInteger(c.o) || c.o < 0) {
    return err(appError('EXPIRED'));
  }
  if (nowMs - c.t > CURSOR_TTL_MS || c.t > nowMs + MINUTE_MS) {
    return err(appError('EXPIRED'));
  }
  return ok(c.o);
}

function listAllRows<T, K extends string>(repo: ReadRepo<T, K>, maxRows = 10_000): StoredRecord<T>[] {
  const out: StoredRecord<T>[] = [];
  let cursor: string | undefined;
  do {
    const page = repo.query({ limit: 500, ...(cursor ? { cursor } : {}) });
    if (!page.ok) break;
    out.push(...page.value.items);
    cursor = page.value.nextCursor;
  } while (cursor && out.length < maxRows);
  return out;
}

function makeSnippet(title: string, body: string | null | undefined): string {
  const source = (body && body.trim().length > 0 ? body : title).trim();
  const points = [...source];
  return points.length <= 200 ? source : points.slice(0, 200).join('');
}

function provenanceOf(doc: SearchDocument, relayId: string | undefined, surface: 'vault' | 'relay'): string[] {
  if (surface === 'relay') return [relayId ? `relay:${relayId}` : 'relay'];
  if (doc.origin === 'own') return ['device'];
  if (doc.origin === 'imported') return ['imported'];
  if (doc.origin === 'fetched' && doc.provenanceRelays.length > 0) {
    return doc.provenanceRelays.map((r) => `relay:${r}`);
  }
  return ['device'];
}

function validateSavedSearchName(raw: string): Result<string, AppError> {
  const cleaned = raw.normalize('NFC').replace(CONTROL_OR_BIDI_RE, '').trim();
  const len = codePointLength(cleaned);
  if (len < 1 || len > MAX_SAVED_SEARCH_NAME) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'name', code: 'OUT_OF_RANGE' }] }));
  }
  return ok(cleaned);
}

function validateSavedSearchCell(cell: string): Result<Cell, AppError> {
  const res = assertPublicCell(cell);
  if (!res.ok) return res;
  if (res.value.length !== 4 && res.value.length !== 5) {
    return err(discoveryGeoErrors.make('DISCOVERY_PRECISION_FORBIDDEN', { fields: [{ path: 'centerCell', code: 'DISCOVERY_PRECISION_FORBIDDEN' }] }));
  }
  return ok(res.value);
}

/**
 * Evaluates active saved searches against a newly indexed document (op: upsert),
 * enforcing the watermark rule, compiled filter + sanitized text confirmation, block/hide exclusion,
 * and 20-per-day instant alert throttling.
 */
export function evaluateSavedSearchesForDocument(
  tx: WriteScope,
  ctx: Pick<CommandContext, 'clock' | 'emit'>,
  doc: SearchDocument,
  options: Pick<SearchQueryOptions, 'filterPorts' | 'isBlocked' | 'isHidden'> = {},
): Result<{ readonly matchedSearchIds: readonly string[] }, AppError> {
  if (doc.status !== 'active' || doc.title === null) return ok({ matchedSearchIds: [] });
  if (options.isBlocked?.(doc.authorDid) || options.isHidden?.(doc.id)) return ok({ matchedSearchIds: [] });

  const nowMs = ctx.clock.now();
  const nowIso = new Date(nowMs).toISOString();
  const docFirstSeenMs = Date.parse(doc.firstSeenAt);
  const searchRepo = tx.repo(savedSearchRepo);
  const matchRepo = tx.repo(savedSearchMatchRepo);
  const ports = options.filterPorts ?? defaultFilterPorts;

  const activeSearches = listAllRows(searchRepo)
    .filter((r) => r.data.status === 'active' && r.data.alertMode !== 'off');

  const matchedSearchIds: string[] = [];

  for (const row of activeSearches) {
    const s = row.data;
    // Watermark rule: only documents first seen STRICTLY after watermarkAt can alert.
    if (docFirstSeenMs <= Date.parse(s.watermarkAt)) continue;

    // Dedupe by (savedSearchId, documentId).
    const mKey = `${s.id}/${doc.id}`;
    if (matchRepo.get(mKey) || s.matchedDocIds.includes(doc.id)) continue;

    // Confirm area if configured on saved search.
    if (s.centerCell && s.radiusKm !== undefined) {
      const covered = cellsForRadius(s.centerCell, s.radiusKm);
      if (!covered.ok || !cellMatchesCoverage(doc.geoCell, covered.value, s.radiusKm)) continue;
    }

    // Confirm compiled F06.S01.M03 filter.
    const filterPorts: FilterPorts = {
      ...ports,
      ...(s.centerCell && s.centerCell.length === 5 ? { homeCell: () => s.centerCell } : {}),
    };
    const vf = validateFilter(s.filters, filterPorts);
    if (!vf.ok || !filterDocumentMatches(doc, vf.value, nowMs)) continue;

    // Confirm sanitized text query if present.
    if (s.queryText && s.queryText.length > 0) {
      const sanitized = sanitizeQueryText(s.queryText);
      if (!sanitized.ok) continue;
      if (sanitized.value.hasTerms) {
        const textRel = scoreTextRelevance(
          sanitized.value.normalized,
          { title: doc.title, tags: doc.tags, description: doc.body ?? '' },
          DEFAULT_RANKING_CONFIG.bm25,
        );
        if (textRel.bm25 === 0) continue;
      }
    }

    // Record match bookkeeping and trim matchedDocIds to 200 oldest-first.
    const mSaved = matchRepo.put(mKey, { savedSearchId: s.id, documentId: doc.id, matchedAt: nowIso }, { expectedRevision: 0 });
    if (!mSaved.ok) return mSaved;

    const nextMatched = [...s.matchedDocIds, doc.id].slice(-MAX_MATCHED_DOC_IDS);
    const recentInstant = (s.instantAlertTimes24h ?? []).filter((t) => Date.parse(t) > nowMs - DAY_MS);
    const emitInstant = s.alertMode === 'instant' && recentInstant.length < MAX_INSTANT_ALERTS_PER_DAY;
    const nextInstant = emitInstant ? [...recentInstant, nowIso] : recentInstant;

    const updated: SavedSearch = {
      ...s,
      matchedDocIds: nextMatched,
      instantAlertTimes24h: nextInstant,
      lastEvaluatedAt: nowIso,
      lastMatchedAt: nowIso,
      updatedAt: nowIso,
    };
    const saved = searchRepo.put(row.id, updated, { expectedRevision: row.revision });
    if (!saved.ok) return saved;

    if (emitInstant) {
      ctx.emit(savedSearchMatchedEvent, {
        aggregate: { type: 'saved_search', id: s.id },
        revision: saved.value.revision,
        payload: {
          savedSearchId: s.id,
          mode: 'instant',
          documentIds: [doc.id],
          matchedAt: nowIso,
        },
      });
    }
    matchedSearchIds.push(s.id);
  }

  return ok({ matchedSearchIds });
}

/**
 * Defines all 6 canonical F06.S01.M02 Search Query & Saved Search operations:
 * - discovery.saved_search.create
 * - discovery.saved_search.update
 * - discovery.saved_search.delete
 * - discovery.search.query
 * - discovery.saved_search.list
 * - discovery.saved_search.get_pull_scope
 */
export function searchQueryDefinitions(options: SearchQueryOptions = {}) {
  const surface = options.surface ?? 'vault';
  const cursorSecret = options.cursorSecret ?? `search-query:${options.relayId ?? 'local'}`;
  const proximityBudget = options.proximityBudget ?? (surface === 'relay' ? createProximityBudget() : undefined);

  const checkVaultOwner = (ctx: HandlerContext): Result<string, AppError> => {
    if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
    if (surface !== 'vault') return err(appError('FORBIDDEN'));
    const principal = options.localPrincipal?.() ?? ctx.actor.id;
    if (ctx.actor.kind !== 'user' || ctx.actor.id !== principal || ctx.tenantId !== principal) {
      return err(appError('FORBIDDEN'));
    }
    return ok(principal);
  };

  const createSavedSearch = defineCommand({
    name: 'discovery.saved_search.create',
    module: MODULE,
    capability: 'discovery.saved_search.write_own',
    surface: 'vault',
    idempotent: true,
    input: z.strictObject({
      name: z.string().max(128),
      queryText: z.string().max(512).optional(),
      filters: z.unknown().optional(),
      centerCell: z.string().max(32).optional(),
      radiusKm: z.number().optional(),
      alertMode: alertModeSchema,
    }),
    handler(ctx, input) {
      const ownerRes = checkVaultOwner(ctx);
      if (!ownerRes.ok) return ownerRes;
      const principal = ownerRes.value;

      const validName = validateSavedSearchName(input.name);
      if (!validName.ok) return validName;

      const sanitized = sanitizeQueryText(input.queryText);
      if (!sanitized.ok) return sanitized;

      let centerCell: Cell | undefined;
      if (input.centerCell !== undefined) {
        const validCell = validateSavedSearchCell(input.centerCell);
        if (!validCell.ok) return validCell;
        centerCell = validCell.value;
      }

      let radiusKm: RadiusKm | undefined;
      if (input.radiusKm !== undefined) {
        const validRadius = assertRadius(input.radiusKm, 'vault');
        if (!validRadius.ok) return validRadius;
        radiusKm = validRadius.value;
        if (centerCell === undefined) {
          const home = ctx.tx.repo(locationSettingRepo).get(principal)?.data.homeCell5;
          if (!home) {
            return err(appError('VALIDATION_FAILED', { fields: [{ path: 'centerCell', code: 'REQUIRED' }] }));
          }
          centerCell = home;
        }
      }

      let canonicalFilter: Filter = {};
      if (input.filters !== undefined) {
        const home = ctx.tx.repo(locationSettingRepo).get(principal)?.data.homeCell5;
        const ports: FilterPorts = {
          ...(options.filterPorts ?? defaultFilterPorts),
          ...(centerCell?.length === 5 ? { homeCell: () => centerCell } : home ? { homeCell: () => home } : {}),
        };
        const vf = validateFilter(input.filters, ports);
        if (!vf.ok) return vf;
        canonicalFilter = vf.value.filter;
      }

      const repo = ctx.tx.repo(savedSearchRepo);
      const nonDeletedCount = listAllRows(repo).filter(
        (r) => r.data.ownerDid === principal && r.data.status !== 'deleted',
      ).length;
      if (nonDeletedCount >= MAX_SAVED_SEARCHES) {
        return err(searchQueryErrors.make('DISCOVERY_SAVED_SEARCH_LIMIT', { params: { limit: MAX_SAVED_SEARCHES } }));
      }

      const nowIso = new Date(ctx.clock.now()).toISOString();
      const savedSearchId = ctx.ids.next();
      const record: SavedSearch = {
        id: savedSearchId,
        tenantId: ctx.tenantId,
        ownerDid: principal,
        name: validName.value,
        ...(sanitized.value.hasTerms ? { queryText: sanitized.value.normalized } : {}),
        filters: canonicalFilter as Record<string, unknown>,
        ...(centerCell !== undefined ? { centerCell } : {}),
        ...(radiusKm !== undefined ? { radiusKm } : {}),
        alertMode: input.alertMode,
        status: 'active',
        watermarkAt: nowIso,
        matchedDocIds: [],
        instantAlertTimes24h: [],
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const saved = repo.put(savedSearchId, record, { expectedRevision: 0 });
      if (!saved.ok) return saved;

      return ok({
        savedSearchId,
        revision: saved.value.revision,
        watermarkAt: nowIso,
      });
    },
  });

  const updateSavedSearch = defineCommand({
    name: 'discovery.saved_search.update',
    module: MODULE,
    capability: 'discovery.saved_search.write_own',
    surface: 'vault',
    idempotent: true,
    input: z.strictObject({
      savedSearchId: uuidv7String(),
      expectedRevision: z.int().positive(),
      name: z.string().max(128).optional(),
      queryText: z.string().max(512).nullable().optional(),
      filters: z.unknown().optional(),
      centerCell: z.string().max(32).nullable().optional(),
      radiusKm: z.number().nullable().optional(),
      alertMode: alertModeSchema.optional(),
      status: z.enum(['active', 'paused']).optional(),
    }),
    handler(ctx, input) {
      const ownerRes = checkVaultOwner(ctx);
      if (!ownerRes.ok) return ownerRes;
      const principal = ownerRes.value;

      const repo = ctx.tx.repo(savedSearchRepo);
      const existing = repo.get(input.savedSearchId);
      if (!existing || existing.data.ownerDid !== principal) return err(appError('NOT_FOUND'));
      if (existing.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: existing.revision } }));
      }
      if (existing.data.status === 'deleted') {
        return err(appError('CONFLICT_STATE'));
      }

      let name = existing.data.name;
      if (input.name !== undefined) {
        const validName = validateSavedSearchName(input.name);
        if (!validName.ok) return validName;
        name = validName.value;
      }

      let queryText = existing.data.queryText;
      if (input.queryText === null || input.queryText === '') {
        queryText = undefined;
      } else if (input.queryText !== undefined) {
        const sanitized = sanitizeQueryText(input.queryText);
        if (!sanitized.ok) return sanitized;
        queryText = sanitized.value.hasTerms ? sanitized.value.normalized : undefined;
      }

      let centerCell = existing.data.centerCell;
      if (input.centerCell === null) {
        centerCell = undefined;
      } else if (input.centerCell !== undefined) {
        const validCell = validateSavedSearchCell(input.centerCell);
        if (!validCell.ok) return validCell;
        centerCell = validCell.value;
      }

      let radiusKm = existing.data.radiusKm;
      if (input.radiusKm === null) {
        radiusKm = undefined;
      } else if (input.radiusKm !== undefined) {
        const validRadius = assertRadius(input.radiusKm, 'vault');
        if (!validRadius.ok) return validRadius;
        radiusKm = validRadius.value;
        if (centerCell === undefined) {
          return err(appError('VALIDATION_FAILED', { fields: [{ path: 'centerCell', code: 'REQUIRED' }] }));
        }
      }

      let filters = existing.data.filters;
      if (input.filters !== undefined) {
        const home = ctx.tx.repo(locationSettingRepo).get(principal)?.data.homeCell5;
        const ports: FilterPorts = {
          ...(options.filterPorts ?? defaultFilterPorts),
          ...(centerCell?.length === 5 ? { homeCell: () => centerCell } : home ? { homeCell: () => home } : {}),
        };
        const vf = validateFilter(input.filters, ports);
        if (!vf.ok) return vf;
        filters = vf.value.filter as Record<string, unknown>;
      }

      const nowIso = new Date(ctx.clock.now()).toISOString();
      const nextStatus = input.status ?? existing.data.status;
      // Transitioning paused -> active advances watermarkAt to now so no backlog alerts fire.
      const watermarkAt =
        existing.data.status === 'paused' && nextStatus === 'active' ? nowIso : existing.data.watermarkAt;

      const {
        queryText: _qt,
        centerCell: _cc,
        radiusKm: _rk,
        ...rest
      } = existing.data;
      const updated: SavedSearch = {
        ...rest,
        name,
        ...(queryText !== undefined ? { queryText } : {}),
        filters,
        ...(centerCell !== undefined ? { centerCell } : {}),
        ...(radiusKm !== undefined ? { radiusKm } : {}),
        alertMode: input.alertMode ?? existing.data.alertMode,
        status: nextStatus,
        watermarkAt,
        updatedAt: nowIso,
      };
      const saved = repo.put(existing.id, updated, { expectedRevision: existing.revision });
      if (!saved.ok) return saved;

      return ok({
        savedSearchId: existing.id,
        revision: saved.value.revision,
        watermarkAt,
      });
    },
  });

  const deleteSavedSearch = defineCommand({
    name: 'discovery.saved_search.delete',
    module: MODULE,
    capability: 'discovery.saved_search.write_own',
    surface: 'vault',
    idempotent: true,
    input: z.strictObject({
      savedSearchId: uuidv7String(),
      expectedRevision: z.int().positive(),
    }),
    handler(ctx, input) {
      const ownerRes = checkVaultOwner(ctx);
      if (!ownerRes.ok) return ownerRes;
      const principal = ownerRes.value;

      const repo = ctx.tx.repo(savedSearchRepo);
      const existing = repo.get(input.savedSearchId);
      if (!existing || existing.data.ownerDid !== principal) return err(appError('NOT_FOUND'));
      if (existing.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: existing.revision } }));
      }
      if (existing.data.status === 'deleted') {
        return ok({ savedSearchId: existing.id, deleted: true as const });
      }

      // Immediately remove match bookkeeping rows.
      const mRepo = ctx.tx.repo(savedSearchMatchRepo);
      const matches = mRepo.query({ where: { search: existing.id }, limit: 500 });
      if (matches.ok) {
        for (const m of matches.value.items) {
          const rm = mRepo.remove(m.id, { expectedRevision: m.revision });
          if (!rm.ok) return rm;
        }
      }

      const nowIso = new Date(ctx.clock.now()).toISOString();
      const {
        queryText: _qt,
        centerCell: _cc,
        radiusKm: _rk,
        ...rest
      } = existing.data;
      const deleted: SavedSearch = {
        ...rest,
        filters: {},
        status: 'deleted',
        alertMode: 'off',
        matchedDocIds: [],
        instantAlertTimes24h: [],
        updatedAt: nowIso,
      };
      const saved = repo.put(existing.id, deleted, { expectedRevision: existing.revision });
      if (!saved.ok) return saved;

      return ok({ savedSearchId: existing.id, deleted: true as const });
    },
  });

  const searchQuery = defineQuery({
    name: 'discovery.search.query',
    module: MODULE,
    capability: 'discovery.search_document.read_public',
    surface: 'both',
    auth: surface === 'relay' ? 'public' : 'required',
    input: z.strictObject({
      q: z.string().max(512).optional(),
      filters: z.unknown().optional(),
      near: z.strictObject({
        centerCell: z.string().max(32),
        radiusKm: z.number(),
      }).optional(),
      sort: z.enum(['relevance', 'newest', 'price_asc', 'price_desc', 'distance']).optional(),
      source: z.enum(['local', 'relay', 'both']).default('local'),
      cursor: z.strictObject({
        local: z.string().max(1024).optional(),
        relay: z.string().max(1024).optional(),
      }).optional(),
      limit: z.int().min(1).max(PROXIMITY_BUDGET_DEFAULTS.maxLimit).default(PROXIMITY_BUDGET_DEFAULTS.defaultLimit),
    }),
    async handler(ctx, input): Promise<Result<SearchQueryResult, AppError>> {
      const nowMs = ctx.clock.now();

      // Surface auth and caller class resolution.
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

      // V01: sanitize full-text query before any DB/index access.
      const sanitized = sanitizeQueryText(input.q);
      if (!sanitized.ok) return sanitized;

      // V04: validate typed filters with F06.S01.M03.
      let validatedFilter: ValidatedFilter | undefined;
      const homeCell = surface === 'vault' && principal
        ? ctx.tx.repo(locationSettingRepo).get(principal)?.data.homeCell5
        : undefined;
      if (input.filters !== undefined) {
        // When anonymous relay caller supplies distanceKm in filters, enforce proximity center/radius rules too!
        const rawFilter = input.filters as Record<string, unknown> | null;
        if (rawFilter && typeof rawFilter === 'object' && !Array.isArray(rawFilter) && rawFilter['distanceKm'] !== undefined) {
          const rCheck = assertRadius(rawFilter['distanceKm'] as number, callerClass, options.anonymousMinRadiusKm);
          if (!rCheck.ok) return rCheck;
          if (typeof rawFilter['centerCell'] === 'string') {
            const cCheck = assertCenterForCaller(rawFilter['centerCell'], callerClass);
            if (!cCheck.ok) return cCheck;
          }
        }
        const ports: FilterPorts = {
          ...(options.filterPorts ?? defaultFilterPorts),
          ...(input.near?.centerCell.length === 5
            ? { homeCell: () => input.near!.centerCell }
            : homeCell
              ? { homeCell: () => homeCell }
              : {}),
        };
        const vf = validateFilter(input.filters, ports);
        if (!vf.ok) return vf;
        validatedFilter = vf.value;
      }

      // V05, V08, V09, V10: enforce F06.S02.M03 center, radius & shared proximity budget whenever near or filters.distanceKm is present.
      let nearCenter: Cell | undefined;
      let nearRadius: RadiusKm | undefined;
      let nearCoveringCells: readonly Cell[] | undefined;

      if (input.near !== undefined) {
        const cCheck = assertCenterForCaller(input.near.centerCell, callerClass);
        if (!cCheck.ok) return cCheck;
        const rCheck = assertRadius(input.near.radiusKm, callerClass, options.anonymousMinRadiusKm);
        if (!rCheck.ok) return rCheck;
        nearCenter = cCheck.value;
        nearRadius = rCheck.value;
      } else if (validatedFilter?.filter.distanceKm !== undefined && validatedFilter.filter.centerCell !== undefined) {
        const cCheck = assertCenterForCaller(validatedFilter.filter.centerCell, callerClass);
        if (!cCheck.ok) return cCheck;
        const rCheck = assertRadius(validatedFilter.filter.distanceKm, callerClass, options.anonymousMinRadiusKm);
        if (!rCheck.ok) return rCheck;
        nearCenter = cCheck.value;
        nearRadius = rCheck.value;
      }

      if (surface === 'relay' && nearCenter !== undefined) {
        const actorId = ctx.actor.kind === 'anonymous' ? 'anonymous' : ctx.actor.id;
        const callerKey =
          options.callerKey?.(actorId, ctx.actor.kind)
          ?? (ctx.actor.kind === 'anonymous' ? `anon:${ctx.tenantId}` : `token:${actorId}`);
        const consumed = consumeProximityBudget(proximityBudget, {
          callerKey,
          callerClass: callerClass === 'anonymous' ? 'anonymous' : 'token',
          centerCell: nearCenter,
          now: nowMs,
        });
        if (!consumed.ok) return consumed;
      }

      if (nearCenter !== undefined && nearRadius !== undefined) {
        const covered = cellsForRadius(nearCenter, nearRadius);
        if (!covered.ok) return covered;
        nearCoveringCells = covered.value;
      }

      const effectiveSort = input.sort ?? (sanitized.value.hasTerms ? 'relevance' : 'newest');
      const filterKey = validatedFilter ? filterCacheKey(validatedFilter.filter) : '{}';
      const queryHash = await requestHash({
        q: sanitized.value.normalized,
        filterKey,
        nearCenter: nearCenter ?? null,
        nearRadius: nearRadius ?? null,
        sort: effectiveSort,
      });

      const sections: SearchSection[] = [];
      let localNextCursor: string | undefined;
      let relayNextCursor: string | undefined;

      const runLocal = surface === 'relay' || input.source === 'local' || input.source === 'both';
      const localItemsBySource = new Map<string, { readonly idx: number; readonly item: SearchResultItem }>();
      let localItems: SearchResultItem[] = [];

      if (runLocal) {
        let localOffset = 0;
        const cursorStr = surface === 'relay' ? (input.cursor?.relay ?? input.cursor?.local) : input.cursor?.local;
        if (cursorStr !== undefined) {
          const decoded = await decodeQueryCursor(cursorSecret, cursorStr, queryHash, nowMs);
          if (!decoded.ok) return decoded;
          localOffset = decoded.value;
        }
        if (localOffset + input.limit > MAX_DEPTH) {
          return err(appError('VALIDATION_FAILED', { fields: [{ path: 'limit', code: 'DEPTH_EXCEEDED' }] }));
        }

        // Load active SearchDocuments (+ optional retainedListingRepo fallback).
        const docsByKey = new Map<string, SearchDocument>();
        for (const row of listAllRows(ctx.tx.repo(searchDocumentRepo))) {
          const doc = row.data;
          if (doc.status !== 'active' || doc.title === null) continue;
          const effectiveExpiry = Math.min(Date.parse(doc.expiresAt), Date.parse(doc.firstSeenAt) + MAX_DOCUMENT_LIFETIME_MS);
          if (effectiveExpiry <= nowMs) continue;
          docsByKey.set(searchDocumentKey(doc.authorDid, doc.sourceId), doc);
        }

        if (options.includeRetainedListings !== false) {
          for (const row of listAllRows(ctx.tx.repo(retainedListingRepo))) {
            const ret = row.data;
            const p = ret.projection;
            if (!p || ret.conflicted) continue;
            if (Date.parse(p.expiresAt) <= nowMs) continue;
            const key = searchDocumentKey(ret.ownerId, ret.listingId);
            if (docsByKey.has(key)) continue;
            const cellOk = assertPublicCell(p.regionCell);
            if (!cellOk.ok) continue;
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
              geoCell4: cellOk.value.length >= 4 ? cellOk.value.slice(0, 4) : '',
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

        // Scoring config: vault ALWAYS uses bundled default with promotionEnabled false (ADR-0016).
        const promotionEnabled = surface === 'relay' && options.promotionEnabled === true;
        const scoringConfig: ScoringConfig =
          surface === 'relay' && options.scoringConfig ? options.scoringConfig() : DEFAULT_RANKING_CONFIG;

        const candidates: {
          readonly doc: SearchDocument;
          readonly distanceBucket?: Bucket;
          readonly score: number;
          readonly promotedApplied: boolean;
          readonly textComponent: number | null;
          readonly recencyComponent: number;
          readonly distanceComponent: number | null;
          readonly ageDays: number;
          readonly matchField?: 'title' | 'body';
          readonly explain: readonly ExplainEntry[];
        }[] = [];

        for (const doc of docsByKey.values()) {
          if (surface === 'vault') {
            if (options.isBlocked?.(doc.authorDid)) continue;
            if (options.isHidden?.(doc.id)) continue;
          }
          if (validatedFilter && !filterDocumentMatches(doc, validatedFilter, nowMs)) continue;
          if (nearCoveringCells && nearRadius !== undefined) {
            if (!cellMatchesCoverage(doc.geoCell, nearCoveringCells, nearRadius)) continue;
          }

          let bm25: number | undefined;
          let matchField: 'title' | 'body' | undefined;
          if (sanitized.value.hasTerms) {
            const textRes = scoreTextRelevance(
              sanitized.value.normalized,
              { title: doc.title!, tags: doc.tags, description: doc.body ?? '' },
              scoringConfig.bm25,
            );
            if (textRes.bm25 === 0) continue;
            bm25 = textRes.bm25;
            matchField = textRes.matchField === 'title' ? 'title' : 'body';
          }

          let distanceBucket: Bucket | undefined;
          if (nearCenter !== undefined && doc.geoCell.length >= 4) {
            const b = bucketize(nearCenter, doc.geoCell);
            if (b.ok) distanceBucket = b.value;
          }

          const exp = explainComponents(
            {
              documentId: doc.id,
              firstSeenAt: doc.firstSeenAt,
              claimedPublishedAt: doc.claimedPublishedAt,
              ...(bm25 !== undefined ? { bm25 } : {}),
              ...(distanceBucket !== undefined ? { distanceBucket } : {}),
              ...(promotionEnabled && doc.promotedUntil ? { promoted: true, promotedUntil: doc.promotedUntil } : {}),
            },
            scoringConfig,
            {
              now: nowMs,
              hasText: sanitized.value.hasTerms,
              hasDistance: distanceBucket !== undefined,
              promotionEnabled,
            },
          );
          if (!exp.ok) continue;
          const c = exp.value.components;
          candidates.push({
            doc,
            ...(distanceBucket !== undefined ? { distanceBucket } : {}),
            score: c.final,
            promotedApplied: c.promotedApplied,
            textComponent: c.text,
            recencyComponent: c.recency,
            distanceComponent: c.distance,
            ageDays: c.ageDays,
            ...(matchField ? { matchField } : {}),
            explain: exp.value.explain,
          });
        }

        const byId = new Map(candidates.map((c) => [c.doc.id, c]));
        let hasMore = false;

        if (effectiveSort === 'relevance') {
          const sorted = [...candidates].sort((a, b) =>
            compareScored(
              { score: a.score, firstSeenAt: a.doc.firstSeenAt, documentId: a.doc.id },
              { score: b.score, firstSeenAt: b.doc.firstSeenAt, documentId: b.doc.id },
            ),
          );
          const fairnessInputs: FairnessCandidate[] = sorted.slice(0, MAX_DEPTH).map((c) => ({
            documentId: c.doc.id,
            authorDid: c.doc.authorDid,
            score: c.score,
            promoted: c.promotedApplied,
            authorFirstSeenAt: c.doc.authorFirstSeenAt,
            firstSeenAt: c.doc.firstSeenAt,
            components: {
              text: c.textComponent,
              recency: c.recencyComponent,
              distance: c.distanceComponent,
              ...(c.matchField ? { matchField: c.matchField } : {}),
              ...(c.distanceBucket ? { distanceBucket: c.distanceBucket } : {}),
              ageDays: c.ageDays,
              ...(scoringConfig.origin === 'bundled' ? { defaultRanking: true } : {}),
            },
          }));
          const reranked = rerank(
            fairnessInputs,
            { pageSize: input.limit, windowPosition: localOffset },
            { now: nowMs, promotionEnabled },
          );
          const finalPage = reranked.ok
            ? reranked
            : rerank(
                fairnessInputs.map((f) => ({ ...f, promoted: false })),
                { pageSize: input.limit, windowPosition: localOffset },
                { now: nowMs, promotionEnabled: false },
              );
          if (!finalPage.ok) return finalPage;
          hasMore = finalPage.value.nextWindowPosition !== null;
          localItems = finalPage.value.items.map((item) => {
            const c = byId.get(item.documentId)!;
            return {
              documentId: c.doc.id,
              sourceKind: 'listing',
              sourceId: c.doc.sourceId,
              sourceRevision: c.doc.sourceRevision,
              projectionCid: c.doc.projectionCid,
              authorDid: c.doc.authorDid,
              title: c.doc.title!,
              snippet: makeSnippet(c.doc.title!, c.doc.body),
              ...(c.doc.priceMinor !== undefined ? { priceMinor: c.doc.priceMinor, currency: c.doc.currency! } : {}),
              ...(c.doc.geoCell ? { geoCell: c.doc.geoCell } : {}),
              ...(c.distanceBucket ? { distanceBucket: c.distanceBucket } : {}),
              promoted: item.promoted,
              ...(item.promoted && options.relayId ? { promotedBy: options.relayId } : {}),
              explain: item.explain,
              provenance: provenanceOf(c.doc, options.relayId, surface),
              verified: true as const,
              ...(surface === 'relay' && c.doc.envelope !== undefined ? { envelope: c.doc.envelope } : {}),
            };
          });
        } else {
          const sorted = [...candidates].sort((a, b) => {
            if (effectiveSort === 'newest') {
              const anchorA = Math.min(Date.parse(a.doc.claimedPublishedAt), Date.parse(a.doc.firstSeenAt));
              const anchorB = Math.min(Date.parse(b.doc.claimedPublishedAt), Date.parse(b.doc.firstSeenAt));
              if (anchorA !== anchorB) return anchorB - anchorA;
            } else if (effectiveSort === 'price_asc' || effectiveSort === 'price_desc') {
              const pa = a.doc.priceMinor ?? Number.MAX_SAFE_INTEGER;
              const pb = b.doc.priceMinor ?? Number.MAX_SAFE_INTEGER;
              if (pa !== pb) return effectiveSort === 'price_asc' ? pa - pb : pb - pa;
            } else if (effectiveSort === 'distance') {
              const ba = a.distanceBucket ? DISTANCE_BUCKET_ORDER[a.distanceBucket] : 99;
              const bb = b.distanceBucket ? DISTANCE_BUCKET_ORDER[b.distanceBucket] : 99;
              if (ba !== bb) return ba - bb;
              if (a.score !== b.score) return b.score - a.score;
            }
            return a.doc.projectionCid < b.doc.projectionCid ? -1 : a.doc.projectionCid > b.doc.projectionCid ? 1 : 0;
          });
          const capped = sorted.slice(0, MAX_DEPTH);
          const slice = capped.slice(localOffset, localOffset + input.limit);
          hasMore = localOffset + slice.length < capped.length;
          localItems = slice.map((c) => ({
            documentId: c.doc.id,
            sourceKind: 'listing',
            sourceId: c.doc.sourceId,
            sourceRevision: c.doc.sourceRevision,
            projectionCid: c.doc.projectionCid,
            authorDid: c.doc.authorDid,
            title: c.doc.title!,
            snippet: makeSnippet(c.doc.title!, c.doc.body),
            ...(c.doc.priceMinor !== undefined ? { priceMinor: c.doc.priceMinor, currency: c.doc.currency! } : {}),
            ...(c.doc.geoCell ? { geoCell: c.doc.geoCell } : {}),
            ...(c.distanceBucket ? { distanceBucket: c.distanceBucket } : {}),
            promoted: c.promotedApplied,
            ...(c.promotedApplied && options.relayId ? { promotedBy: options.relayId } : {}),
            explain: c.explain,
            provenance: provenanceOf(c.doc, options.relayId, surface),
            verified: true as const,
            ...(surface === 'relay' && c.doc.envelope !== undefined ? { envelope: c.doc.envelope } : {}),
          }));
        }

        const nextOff = localOffset + localItems.length;
        if (hasMore && nextOff < MAX_DEPTH) {
          const enc = await encodeQueryCursor(cursorSecret, queryHash, nextOff, nowMs);
          if (surface === 'relay') relayNextCursor = enc;
          else localNextCursor = enc;
        }

        localItems.forEach((item, idx) => {
          localItemsBySource.set(searchDocumentKey(item.authorDid, item.sourceId), { idx, item });
        });

        sections.push({
          source: surface === 'relay' ? 'relay' : 'local',
          ...(surface === 'relay' && options.relayId ? { relayId: options.relayId } : {}),
          status: 'ok',
          items: localItems,
        });
      }

      // Vault relay section (source === 'relay' || source === 'both'): verify every signed projection (V11)
      // and audit every relay page with F06.S03.M02 auditPage without letting relay failure block local results.
      if (surface === 'vault' && (input.source === 'relay' || input.source === 'both')) {
        if (!options.queryRelay) {
          sections.push({
            source: 'relay',
            status: 'error',
            code: 'DEPENDENCY_UNAVAILABLE',
            items: [],
          });
        } else {
          try {
            const relayResp = await options.queryRelay({
              ...(sanitized.value.hasTerms ? { q: sanitized.value.normalized } : {}),
              ...(validatedFilter ? { filters: validatedFilter.filter } : {}),
              ...(nearCenter && nearRadius ? { near: { centerCell: nearCenter, radiusKm: nearRadius } } : {}),
              sort: effectiveSort,
              ...(input.cursor?.relay ? { cursor: input.cursor.relay } : {}),
              limit: input.limit,
            });
            relayNextCursor = relayResp.nextCursor;

            let droppedUnverified = 0;
            const verifiedRelayItems: SearchResultItem[] = [];
            const auditItems: RerankedItem[] = [];

            for (const raw of relayResp.items) {
              if (!raw.envelope || !options.verifyEnvelope) {
                droppedUnverified++;
                continue;
              }
              let verified: VerifiedStatement;
              try {
                verified = await options.verifyEnvelope(structuredClone(raw.envelope));
              } catch {
                droppedUnverified++;
                continue;
              }
              if (verified.author !== raw.authorDid || verified.cid !== raw.projectionCid) {
                droppedUnverified++;
                continue;
              }
              const parsedListing = publicListingSchema.safeParse(verified.payload);
              if (!parsedListing.success || parsedListing.data.ownerId !== verified.author || parsedListing.data.listingId !== raw.sourceId) {
                droppedUnverified++;
                continue;
              }
              const p = parsedListing.data;
              const cellCheck = assertPublicCell(p.regionCell);
              if (!cellCheck.ok) {
                droppedUnverified++;
                continue;
              }

              // Device-side block & local hide filtering (relay never learns the user's block/hide list).
              if (options.isBlocked?.(verified.author) || options.isHidden?.(raw.documentId)) {
                continue;
              }

              let distanceBucket: Bucket | undefined;
              if (nearCenter && cellCheck.value.length >= 4) {
                const b = bucketize(nearCenter, cellCheck.value);
                if (b.ok) distanceBucket = b.value;
              }

              const explain: readonly ExplainEntry[] = raw.explain ?? [];
              const relayProv = `relay:${relayResp.relayId}`;
              // Render exclusively from the verified signed projection, never untrusted relay summary fields.
              const verifiedItem: SearchResultItem = {
                documentId: raw.documentId,
                sourceKind: 'listing',
                sourceId: p.listingId,
                sourceRevision: p.revision,
                projectionCid: verified.cid,
                authorDid: verified.author,
                title: p.title,
                snippet: makeSnippet(p.title, p.description),
                ...(p.value ? { priceMinor: Number(p.value.amount), currency: p.value.currency } : {}),
                ...(cellCheck.value ? { geoCell: cellCheck.value } : {}),
                ...(distanceBucket ? { distanceBucket } : {}),
                promoted: raw.promoted === true,
                ...(raw.promoted === true ? { promotedBy: relayResp.relayId } : {}),
                explain,
                provenance: [relayProv],
                verified: true,
                envelope: raw.envelope,
              };

              auditItems.push({
                documentId: verifiedItem.documentId,
                authorDid: verifiedItem.authorDid,
                score: 1,
                promoted: verifiedItem.promoted === true,
                newAuthorSlot: false,
                onlySeller: false,
                explain: verifiedItem.explain,
              });

              // Deduplicate against local section by (authorDid, sourceId): higher verified sourceRevision wins.
              const key = searchDocumentKey(verifiedItem.authorDid, verifiedItem.sourceId);
              const existingLocal = localItemsBySource.get(key);
              if (existingLocal && sections[0]?.source === 'local') {
                const mergedProv = [...new Set([...existingLocal.item.provenance, relayProv])];
                if (verifiedItem.sourceRevision > existingLocal.item.sourceRevision) {
                  localItems[existingLocal.idx] = {
                    ...verifiedItem,
                    provenance: mergedProv,
                  };
                  await options.onHigherRelayRevision?.(raw.envelope, relayResp.relayId);
                } else {
                  localItems[existingLocal.idx] = {
                    ...existingLocal.item,
                    provenance: mergedProv,
                  };
                }
                continue;
              }

              verifiedRelayItems.push(verifiedItem);
            }

            const auditReport = auditPage(auditItems, {
              promotionEnabled: true,
              pageSize: input.limit,
            });

            sections.push({
              source: 'relay',
              relayId: relayResp.relayId,
              status: 'ok',
              droppedUnverified,
              rankingPolicyFollowed: auditReport.ok,
              items: verifiedRelayItems,
            });
          } catch {
            sections.push({
              source: 'relay',
              status: 'error',
              code: 'DEPENDENCY_UNAVAILABLE',
              items: [],
            });
          }
        }
      }

      const nextCursor =
        localNextCursor !== undefined || relayNextCursor !== undefined
          ? {
              ...(localNextCursor !== undefined ? { local: localNextCursor } : {}),
              ...(relayNextCursor !== undefined ? { relay: relayNextCursor } : {}),
            }
          : undefined;

      return ok({
        sections,
        ...(nextCursor !== undefined ? { nextCursor } : {}),
      });
    },
  });

  const listSavedSearches = defineQuery({
    name: 'discovery.saved_search.list',
    module: MODULE,
    capability: 'discovery.saved_search.read_own',
    surface: 'vault',
    input: z.strictObject({
      status: z.enum(['active', 'paused']).optional(),
      cursor: z.string().max(1024).optional(),
      limit: z.int().min(1).max(MAX_SAVED_SEARCHES).default(MAX_SAVED_SEARCHES),
    }),
    handler(ctx, input) {
      const ownerRes = checkVaultOwner(ctx);
      if (!ownerRes.ok) return ownerRes;
      const principal = ownerRes.value;

      const all = listAllRows(ctx.tx.repo(savedSearchRepo))
        .filter((r) => r.data.ownerDid === principal && r.data.status !== 'deleted')
        .filter((r) => input.status === undefined || r.data.status === input.status)
        .sort((a, b) => (a.data.createdAt !== b.data.createdAt ? (a.data.createdAt > b.data.createdAt ? -1 : 1) : (a.id < b.id ? -1 : 1)));

      let startIdx = 0;
      if (input.cursor !== undefined) {
        const idx = all.findIndex((r) => r.id === input.cursor);
        startIdx = idx === -1 ? all.length : idx + 1;
      }
      const slice = all.slice(startIdx, startIdx + input.limit);
      const hasMore = startIdx + slice.length < all.length;
      const last = slice[slice.length - 1];

      return ok({
        items: slice.map((r) => ({ ...r.data, revision: r.revision })),
        ...(hasMore && last ? { nextCursor: last.id } : {}),
      });
    },
  });

  const getPullScope = defineQuery({
    name: 'discovery.saved_search.get_pull_scope',
    module: MODULE,
    capability: 'discovery.saved_search.read_own',
    surface: 'vault',
    input: z.strictObject({}),
    handler(ctx) {
      const ownerRes = checkVaultOwner(ctx);
      if (!ownerRes.ok) return ownerRes;
      const principal = ownerRes.value;

      const cells4Set = new Set<string>();
      const addL1 = (cell: string) => {
        if (cell.length >= 4) cells4Set.add(cell.slice(0, 4));
      };

      // Home L1 cell from LocationSetting (never leaks L2 or private coordinates).
      const setting = ctx.tx.repo(locationSettingRepo).get(principal)?.data;
      if (setting?.homeCell5) {
        addL1(setting.homeCell5);
      }

      // Active saved-search areas converted strictly to L1 4-character cells (no text, filters, or IDs).
      const active = listAllRows(ctx.tx.repo(savedSearchRepo))
        .map((r) => r.data)
        .filter((s) => s.ownerDid === principal && s.status === 'active');

      for (const s of active) {
        if (s.centerCell) {
          addL1(s.centerCell);
          if (s.radiusKm !== undefined) {
            const covered = cellsForRadius(s.centerCell, s.radiusKm);
            if (covered.ok) {
              for (const c of covered.value) addL1(c);
            }
          }
        }
        const fCenter = typeof s.filters['centerCell'] === 'string' ? (s.filters['centerCell'] as string) : undefined;
        if (fCenter) addL1(fCenter);
      }

      const cells4 = [...cells4Set].sort().slice(0, MAX_PULL_CELLS);
      const relays = [...new Set(options.pullRelays?.() ?? [])].sort();
      const pullState = ctx.tx.repo(savedSearchPullStateRepo).get('state')?.data;

      return ok({
        relays,
        cells4,
        intervalMinutes: PULL_INTERVAL_MINUTES,
        ...(pullState?.lastPullAt ? { lastPullAt: pullState.lastPullAt } : {}),
      });
    },
  });

  return {
    createSavedSearch,
    updateSavedSearch,
    deleteSavedSearch,
    searchQuery,
    listSavedSearches,
    getPullScope,
    all: [
      createSavedSearch,
      updateSavedSearch,
      deleteSavedSearch,
      searchQuery,
      listSavedSearches,
      getPullScope,
    ] as const,
  };
}
