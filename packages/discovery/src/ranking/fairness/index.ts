// F06.S03.M02 Ranking fairness: a pure re-ranking library applied after relevance scoring (F06.S03.M01).
// No commands, queries, events or stored state. Inputs are public document fields only; user identity, history,
// reputation and protected attributes cannot enter (candidate objects are strict). Deterministic: same input, same output.
import { appError, boundedString, defineErrors, err, ok, timestamp, z, type AppError, type Result } from '@classrup/kernel';

export const fairnessErrors = defineErrors({
  DISCOVERY_FAIRNESS_PROMOTION_NOT_ALLOWED: { status: 422, retryable: false },
  DISCOVERY_FAIRNESS_INPUT_UNSORTED: { status: 422, retryable: false },
});

/** Code-level constants; changing one needs a decision record and a library version bump (see the golden test). */
export const FAIRNESS_CONSTANTS = Object.freeze({
  version: 1, windowSize: 200, defaultPageSize: 20, minPageSize: 1, maxPageSize: 50, maxPerAuthorPerPage: 3,
  newAuthorWindowDays: 30, newAuthorSlotsPer20: 2, newAuthorMinScoreRatio: 0.5, promotedMaxShare: 0.2,
});
export const EXPLAIN_KEYS = Object.freeze({
  textMatch: 'discovery.explain.text_match', recent: 'discovery.explain.recent', distanceBucket: 'discovery.explain.distance_bucket', promoted: 'discovery.explain.promoted',
  newAuthorSlot: 'discovery.explain.new_author_slot', onlySeller: 'discovery.explain.only_seller', defaultRanking: 'discovery.explain.default_ranking',
});
const DAY_MS = 86_400_000;
const C = FAIRNESS_CONSTANTS;

const part = z.number().min(0);
export const fairnessCandidateSchema = z.strictObject({
  documentId: boundedString({ min: 1, max: 200 }),
  authorDid: boundedString({ min: 1, max: 200 }),
  score: part,
  promoted: z.boolean(),
  /** First time this index saw the author; a local observation, not an author claim. */
  authorFirstSeenAt: timestamp(),
  /** First time this index saw the document; used for the documented tie-break. */
  firstSeenAt: timestamp(),
  components: z.strictObject({
    text: part.nullable(), recency: part, distance: part.nullable(),
    matchField: z.enum(['title', 'body']).optional(), distanceBucket: z.enum(['lt5', '5_10', '10_25', '25_50', 'gt50']).optional(),
    ageDays: part.optional(), defaultRanking: z.boolean().optional(),
  }),
});
export type FairnessCandidate = z.output<typeof fairnessCandidateSchema>;

export interface ExplainEntry { readonly key: string; readonly params: Readonly<Record<string, string | number>>; }
export interface RerankedItem {
  readonly documentId: string; readonly authorDid: string; readonly score: number;
  /** True only for a promoted result that is shown as promoted (carries the Promoted label). */
  readonly promoted: boolean; readonly newAuthorSlot: boolean; readonly onlySeller: boolean;
  readonly explain: readonly ExplainEntry[];
}
export interface FairnessStats { readonly authorCapped: number; readonly newAuthorSlotsFilled: number; readonly promotedDemoted: number; }
export interface RerankResult { readonly items: readonly RerankedItem[]; /** Start of the next page in the re-ranked window, or null at the end. */ readonly nextWindowPosition: number | null; readonly stats: FairnessStats; }
export interface PageParams { readonly pageSize?: number; readonly windowPosition?: number; }
export interface RerankOptions {
  /** Epoch ms from the injected clock. */
  readonly now: number;
  /** True only when the index sells promotion; a promoted flag anywhere else is rejected. */
  readonly promotionEnabled: boolean;
}

const invalid = (path: string, code: string): AppError => appError('VALIDATION_FAILED', { fields: [{ path, code }] });
const promotedCap = (pageSize: number): number => Math.floor(pageSize * C.promotedMaxShare + 1e-9);
const slotCount = (pageSize: number): number => (pageSize >= 5 ? Math.max(1, Math.floor((pageSize * C.newAuthorSlotsPer20) / 20)) : 0);
/** Slot positions (0-based) inside a page: 5 and 12 for 20 results. */
export function newAuthorSlotPositions(pageSize: number): number[] {
  const n = slotCount(pageSize);
  if (n === 0) return [];
  const base = Math.floor(pageSize / 4);
  const step = Math.max(1, n > 1 ? Math.min(Math.floor((pageSize * 7) / 20), Math.floor((pageSize - 1 - base) / (n - 1))) : 1);
  return Array.from({ length: n }, (_, i) => Math.min(base + i * step, pageSize - 1));
}

function before(a: FairnessCandidate, b: FairnessCandidate): boolean {
  if (a.score !== b.score) return a.score > b.score;
  const fa = Date.parse(a.firstSeenAt); const fb = Date.parse(b.firstSeenAt);
  if (fa !== fb) return fa > fb;
  return a.documentId < b.documentId;
}

interface Entry { readonly c: FairnessCandidate; readonly index: number; }
interface Built { readonly entries: { e: Entry; slot: boolean }[]; readonly stats: FairnessStats; readonly onlySeller: boolean; }

function buildPage(pool: Entry[], pageSize: number, now: number): Built {
  const cap = promotedCap(pageSize);
  const top = (pool[0] as Entry).c.score;
  const isNewAuthor = (c: FairnessCandidate): boolean => {
    const age = now - Date.parse(c.authorFirstSeenAt);
    return age >= 0 && age < C.newAuthorWindowDays * DAY_MS;
  };
  const singleSeller = pool.every(entry => entry.c.authorDid === pool[0]?.c.authorDid);
  const perAuthor = new Map<string, number>();
  const used = (a: string): number => perAuthor.get(a) ?? 0;
  const take = (a: string): void => { perAuthor.set(a, used(a) + 1); };
  // Reserved new-author slots: qualifying, non-promoted new authors with at least half of the page's top score.
  const slots = slotCount(pageSize);
  const slotItems: Entry[] = [];
  for (const e of pool) {
    if (slotItems.length >= slots) break;
    if (e.c.promoted || !isNewAuthor(e.c) || e.c.score < C.newAuthorMinScoreRatio * top || used(e.c.authorDid) >= C.maxPerAuthorPerPage) continue;
    slotItems.push(e); take(e.c.authorDid);
  }
  const chosen = new Set(slotItems);
  const regular: Entry[] = [];
  let promos = 0;
  let authorCapped = 0;
  let promotedDemoted = 0;
  for (const e of pool) {
    if (regular.length + slotItems.length >= pageSize) break;
    if (chosen.has(e)) continue;
    if (!singleSeller && used(e.c.authorDid) >= C.maxPerAuthorPerPage) {
      authorCapped++;
      continue;
    }
    if (e.c.promoted && promos >= cap) {
      promotedDemoted++;
      continue;
    }
    if (e.c.promoted) promos++;
    take(e.c.authorDid);
    regular.push(e);
  }

  const out = regular.map(e => ({ e, slot: false }));
  const positions = newAuthorSlotPositions(pageSize);
  for (const [i, e] of slotItems.entries()) {
    // All earlier reserved items precede this one in relevance order.
    const naturalPosition = i + regular.filter(r => r.index < e.index).length;
    out.splice(Math.min(positions[i] as number, naturalPosition), 0, { e, slot: true });
  }
  return {
    entries: out, onlySeller: singleSeller && out.length > C.maxPerAuthorPerPage,
    stats: { authorCapped, newAuthorSlotsFilled: slotItems.length, promotedDemoted },
  };
}

function explainFor(c: FairnessCandidate, shown: boolean, slot: boolean, onlySeller: boolean): ExplainEntry[] {
  const k = c.components; const out: ExplainEntry[] = [];
  if (k.text !== null && k.text > 0) out.push({ key: EXPLAIN_KEYS.textMatch, params: k.matchField ? { field: k.matchField } : {} });
  if (k.recency >= 0.5) out.push({ key: EXPLAIN_KEYS.recent, params: k.ageDays !== undefined ? { ageDays: Math.floor(k.ageDays) } : {} });
  if (k.distanceBucket) out.push({ key: EXPLAIN_KEYS.distanceBucket, params: { bucket: k.distanceBucket } });
  if (shown) out.push({ key: EXPLAIN_KEYS.promoted, params: {} });
  if (slot) out.push({ key: EXPLAIN_KEYS.newAuthorSlot, params: {} });
  if (onlySeller) out.push({ key: EXPLAIN_KEYS.onlySeller, params: {} });
  if (k.defaultRanking) out.push({ key: EXPLAIN_KEYS.defaultRanking, params: {} });
  return out;
}

export type FairnessAuditViolationCode =
  | 'INVALID_ITEM'
  | 'INVALID_AUDIT_OPTION'
  | 'PAGE_SIZE_EXCEEDED'
  | 'DUPLICATE_DOCUMENT'
  | 'MAX_PER_AUTHOR'
  | 'PROMOTION_NOT_ALLOWED'
  | 'PROMOTED_SHARE_EXCEEDED'
  | 'PROMOTED_UNLABELLED'
  | 'NEW_AUTHOR_SLOT_UNLABELLED'
  | 'ONLY_SELLER_UNLABELLED'
  | 'PROMOTED_IN_NEW_AUTHOR_SLOT';

export interface FairnessAuditViolation {
  readonly code: FairnessAuditViolationCode;
  readonly documentId?: string;
  readonly authorDid?: string;
  readonly count?: number;
  readonly limit?: number;
}

export interface FairnessAuditOptions {
  readonly maxPageSize?: number;
  readonly maxPerAuthorPerPage?: number;
  readonly promotedMaxShare?: number;
  readonly promotionEnabled?: boolean;
  /** Requested page size used for promoted-cap calculation when auditing a trailing short page. */
  readonly pageSize?: number;
}

export interface FairnessAuditSummary {
  readonly total: number;
  readonly uniqueAuthors: number;
  readonly maxPerAuthor: number;
  readonly promotedCount: number;
  readonly newAuthorSlots: number;
}

export interface FairnessAuditReport {
  readonly ok: boolean;
  readonly violations: readonly FairnessAuditViolation[];
  readonly summary: FairnessAuditSummary;
}

export interface WindowCarry {
  /** Next unconsumed global index in the depth-capped (<= 500) candidate snapshot. */
  readonly nextWindowStart: number;
  /** Strictly increasing global indices (< nextWindowStart) deferred from earlier windows. */
  readonly deferredIndices: readonly number[];
}

export interface WindowedPageParams {
  readonly pageSize?: number;
  /** Immutable carry state returned by the prior page; omit for the first page. */
  readonly carry?: WindowCarry;
}

export interface WindowedRerankResult {
  readonly items: readonly RerankedItem[];
  readonly nextCarry: WindowCarry | null;
  readonly windowStart: number;
  readonly stats: FairnessStats;
}

const MAX_QUERY_DEPTH = 500;
const ZERO_STATS: FairnessStats = Object.freeze({ authorCapped: 0, newAuthorSlotsFilled: 0, promotedDemoted: 0 });

function validateAndParseInput(
  candidates: readonly unknown[],
  pageSizeRaw: number | undefined,
  options: RerankOptions,
): Result<{ readonly list: FairnessCandidate[]; readonly pageSize: number }, AppError> {
  if (!Array.isArray(candidates)) return err(invalid('candidates', 'INVALID_TYPE'));
  if (!options || typeof options.promotionEnabled !== 'boolean') return err(invalid('promotionEnabled', 'INVALID_TYPE'));
  if (!Number.isFinite(options.now)) return err(invalid('now', 'NOT_FINITE'));
  const pageSize = pageSizeRaw ?? C.defaultPageSize;
  if (!Number.isInteger(pageSize) || pageSize < C.minPageSize || pageSize > C.maxPageSize) return err(invalid('pageSize', 'OUT_OF_RANGE'));
  const list: FairnessCandidate[] = [];
  const seen = new Set<string>();
  for (const [i, raw] of candidates.entries()) {
    const p = fairnessCandidateSchema.safeParse(raw);
    if (!p.success) return err(appError('VALIDATION_FAILED', { fields: p.error.issues.map(x => ({ path: ['candidates', i, ...x.path].join('.'), code: x.code })) }));
    if (seen.has(p.data.documentId)) return err(invalid(`candidates.${i}.documentId`, 'DUPLICATE'));
    seen.add(p.data.documentId);
    list.push(p.data);
  }
  if (!options.promotionEnabled && list.some(c => c.promoted)) return err(fairnessErrors.make('DISCOVERY_FAIRNESS_PROMOTION_NOT_ALLOWED'));
  for (let i = 1; i < list.length; i++) if (!before(list[i - 1] as FairnessCandidate, list[i] as FairnessCandidate)) return err(fairnessErrors.make('DISCOVERY_FAIRNESS_INPUT_UNSORTED', { params: { index: i } }));
  return ok({ list, pageSize });
}

function toRerankedItems(built: Built): RerankedItem[] {
  return built.entries.map(({ e, slot }) => {
    const onlySeller = built.onlySeller;
    return {
      documentId: e.c.documentId, authorDid: e.c.authorDid, score: e.c.score,
      promoted: e.c.promoted, newAuthorSlot: slot, onlySeller,
      explain: explainFor(e.c, e.c.promoted, slot, onlySeller),
    };
  });
}

function hasExplainKey(item: RerankedItem, key: string): boolean {
  return item.explain.some(entry => entry.key === key);
}

function isValidAuditItem(raw: unknown): raw is RerankedItem {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const x = raw as Record<string, unknown>;
  if (typeof x.documentId !== 'string' || x.documentId.length === 0) return false;
  if (typeof x.authorDid !== 'string' || x.authorDid.length === 0) return false;
  if (typeof x.score !== 'number' || !Number.isFinite(x.score) || x.score < 0) return false;
  if (typeof x.promoted !== 'boolean' || typeof x.newAuthorSlot !== 'boolean' || typeof x.onlySeller !== 'boolean') return false;
  if (!Array.isArray(x.explain)) return false;
  return x.explain.every(e => !!e && typeof e === 'object' && !Array.isArray(e)
    && typeof (e as Record<string, unknown>).key === 'string'
    && !!(e as Record<string, unknown>).params
    && typeof (e as Record<string, unknown>).params === 'object'
    && !Array.isArray((e as Record<string, unknown>).params));
}

/**
 * Pure, deterministic verifier for any rendered or relay-returned page against FAIRNESS_CONSTANTS.
 * Never reorders or mutates the page; reports every rule violation with item/author attribution.
 */
export function auditPage(items: readonly RerankedItem[], options: FairnessAuditOptions = {}): FairnessAuditReport {
  const violations: FairnessAuditViolation[] = [];
  const optionsValid = options !== null && typeof options === 'object' && !Array.isArray(options);
  const safeOptions: FairnessAuditOptions = optionsValid ? options : {};
  if (!optionsValid) {
    violations.push({ code: 'INVALID_AUDIT_OPTION' });
  }
  const rawMaxPageSize = safeOptions.maxPageSize === undefined ? C.maxPageSize : safeOptions.maxPageSize;
  const validMaxPageSize = optionsValid && typeof rawMaxPageSize === 'number' && Number.isSafeInteger(rawMaxPageSize) && rawMaxPageSize >= 1;
  if (optionsValid && !validMaxPageSize) violations.push({ code: 'INVALID_AUDIT_OPTION' });
  const maxPageSize = validMaxPageSize ? rawMaxPageSize : 0;

  const rawMaxPerAuthor = safeOptions.maxPerAuthorPerPage === undefined ? C.maxPerAuthorPerPage : safeOptions.maxPerAuthorPerPage;
  const validMaxPerAuthor = optionsValid && typeof rawMaxPerAuthor === 'number' && Number.isSafeInteger(rawMaxPerAuthor) && rawMaxPerAuthor >= 0;
  if (optionsValid && !validMaxPerAuthor) violations.push({ code: 'INVALID_AUDIT_OPTION' });
  const maxPerAuthorPerPage = validMaxPerAuthor ? rawMaxPerAuthor : 0;

  const rawPromotedMaxShare = safeOptions.promotedMaxShare === undefined ? C.promotedMaxShare : safeOptions.promotedMaxShare;
  const validPromotedMaxShare = optionsValid && typeof rawPromotedMaxShare === 'number' && Number.isFinite(rawPromotedMaxShare) && rawPromotedMaxShare >= 0 && rawPromotedMaxShare <= 1;
  if (optionsValid && !validPromotedMaxShare) violations.push({ code: 'INVALID_AUDIT_OPTION' });
  const promotedMaxShare = validPromotedMaxShare ? rawPromotedMaxShare : 0;

  const validPromotionEnabled = !optionsValid || safeOptions.promotionEnabled === undefined || typeof safeOptions.promotionEnabled === 'boolean';
  if (optionsValid && !validPromotionEnabled) violations.push({ code: 'INVALID_AUDIT_OPTION' });
  const promotionDisabled = !optionsValid || !validPromotionEnabled || safeOptions.promotionEnabled === false;

  const hasExplicitPageSize = optionsValid && safeOptions.pageSize !== undefined;
  const validPageSize = !hasExplicitPageSize || (
    validMaxPageSize
    && typeof safeOptions.pageSize === 'number'
    && Number.isSafeInteger(safeOptions.pageSize)
    && safeOptions.pageSize >= C.minPageSize
    && safeOptions.pageSize <= maxPageSize
  );
  if (hasExplicitPageSize && !validPageSize) {
    violations.push({ code: 'INVALID_AUDIT_OPTION' });
  }

  if (!Array.isArray(items)) {
    violations.push({ code: 'INVALID_ITEM' });
    return {
      ok: false,
      violations,
      summary: { total: 0, uniqueAuthors: 0, maxPerAuthor: 0, promotedCount: 0, newAuthorSlots: 0 },
    };
  }
  const effectiveMaxSize = hasExplicitPageSize && validPageSize ? Math.min(maxPageSize, safeOptions.pageSize as number) : maxPageSize;
  if (items.length > effectiveMaxSize) {
    violations.push({ code: 'PAGE_SIZE_EXCEEDED', count: items.length, limit: effectiveMaxSize });
  }

  const seenDocs = new Set<string>();
  const authorCounts = new Map<string, number>();
  const authorOnlySellerAll = new Map<string, boolean>();
  let promotedCount = 0;
  let newAuthorSlots = 0;

  for (const raw of items) {
    if (!isValidAuditItem(raw)) {
      violations.push({ code: 'INVALID_ITEM' });
      continue;
    }
    if (seenDocs.has(raw.documentId)) {
      violations.push({ code: 'DUPLICATE_DOCUMENT', documentId: raw.documentId });
    } else {
      seenDocs.add(raw.documentId);
    }
    authorCounts.set(raw.authorDid, (authorCounts.get(raw.authorDid) ?? 0) + 1);
    authorOnlySellerAll.set(raw.authorDid, (authorOnlySellerAll.get(raw.authorDid) ?? true) && raw.onlySeller);
    if (raw.promoted) {
      promotedCount++;
      if (promotionDisabled) {
        violations.push({ code: 'PROMOTION_NOT_ALLOWED', documentId: raw.documentId });
      }
      if (!hasExplainKey(raw, EXPLAIN_KEYS.promoted)) {
        violations.push({ code: 'PROMOTED_UNLABELLED', documentId: raw.documentId });
      }
      if (raw.newAuthorSlot) {
        violations.push({ code: 'PROMOTED_IN_NEW_AUTHOR_SLOT', documentId: raw.documentId });
      }
    }
    if (raw.newAuthorSlot) {
      newAuthorSlots++;
      if (!hasExplainKey(raw, EXPLAIN_KEYS.newAuthorSlot)) {
        violations.push({ code: 'NEW_AUTHOR_SLOT_UNLABELLED', documentId: raw.documentId });
      }
    }
    if (raw.onlySeller && !hasExplainKey(raw, EXPLAIN_KEYS.onlySeller)) {
      violations.push({ code: 'ONLY_SELLER_UNLABELLED', documentId: raw.documentId });
    }
  }

  const uniqueAuthors = authorCounts.size;
  let maxPerAuthor = 0;
  const singleSellerPage = uniqueAuthors === 1;
  for (const [authorDid, count] of authorCounts) {
    if (count > maxPerAuthor) maxPerAuthor = count;
    if (count > maxPerAuthorPerPage && !(singleSellerPage && authorOnlySellerAll.get(authorDid) === true)) {
      violations.push({ code: 'MAX_PER_AUTHOR', authorDid, count, limit: maxPerAuthorPerPage });
    }
  }

  const promoBase = hasExplicitPageSize && validPageSize ? (safeOptions.pageSize as number) : items.length;
  const promoLimit = hasExplicitPageSize && !validPageSize ? 0 : Math.floor(promoBase * promotedMaxShare + 1e-9);
  if (promotedCount > promoLimit) {
    violations.push({ code: 'PROMOTED_SHARE_EXCEEDED', count: promotedCount, limit: promoLimit });
  }

  return {
    ok: violations.length === 0,
    violations,
    summary: { total: items.length, uniqueAuthors, maxPerAuthor, promotedCount, newAuthorSlots },
  };
}

/**
 * Re-ranks the top 200 scored candidates into pages and returns the page that starts at windowPosition (0 for the first page; then the
 * previous result's nextWindowPosition). The whole window is laid out deterministically on every call, so paging the same snapshot never
 * repeats or drops a result. Candidates beyond the 200 window are not part of the result.
 */
export function rerank(candidates: readonly unknown[], pageParams: PageParams, options: RerankOptions): Result<RerankResult, AppError> {
  if (!pageParams || typeof pageParams !== 'object' || Array.isArray(pageParams)) return err(invalid('pageParams', 'INVALID_TYPE'));
  const validated = validateAndParseInput(candidates, pageParams.pageSize, options);
  if (!validated.ok) return validated;
  const { list, pageSize } = validated.value;
  const position = pageParams.windowPosition ?? 0;
  if (!Number.isInteger(position) || position < 0) return err(invalid('windowPosition', 'OUT_OF_RANGE'));
  const window = list.slice(0, C.windowSize);
  if (window.length === 0) return position === 0 ? ok({ items: [], nextWindowPosition: null, stats: { ...ZERO_STATS } }) : err(invalid('windowPosition', 'OUT_OF_WINDOW'));
  // Paid scores cannot be made organic by clearing their labels. The caller can rescore
  // with promotion disabled before requesting a page that has no promoted slots.
  if (promotedCap(pageSize) === 0 && window.some(c => c.promoted)) return err(invalid('pageSize', 'PROMOTED_QUOTA_ZERO'));
  let pool: Entry[] = window.map((c, index) => ({ c, index }));
  let start = 0;
  while (pool.length > 0) {
    const built = buildPage(pool, pageSize, options.now);
    if (start === position) {
      const items = toRerankedItems(built);
      const used = new Set(built.entries.map(x => x.e));
      const next = start + built.entries.length;
      return ok({ items, nextWindowPosition: pool.length - used.size > 0 ? next : null, stats: built.stats });
    }
    const used = new Set(built.entries.map(x => x.e));
    start += built.entries.length;
    pool = pool.filter(e => !used.has(e));
  }
  return err(invalid('windowPosition', 'NOT_A_PAGE_START'));
}

/**
 * Multi-window sliding-carry re-ranker across windows 0, 200, and 400 up to query depth 500.
 * Preserves `rerank` unchanged while letting callers page across window boundaries without repeating
 * or dropping any candidate using immutable deterministic `WindowCarry` state.
 */
export function rerankWindowed(
  candidates: readonly unknown[],
  pageParams: WindowedPageParams,
  options: RerankOptions,
): Result<WindowedRerankResult, AppError> {
  if (!pageParams || typeof pageParams !== 'object' || Array.isArray(pageParams)) return err(invalid('pageParams', 'INVALID_TYPE'));
  const validated = validateAndParseInput(candidates, pageParams.pageSize, options);
  if (!validated.ok) return validated;
  const { list, pageSize } = validated.value;
  const depth = Math.min(list.length, MAX_QUERY_DEPTH);
  const carry = pageParams.carry;
  if (depth === 0) {
    if (carry !== undefined) return err(invalid('carry', 'OUT_OF_WINDOW'));
    return ok({ items: [], nextCarry: null, windowStart: 0, stats: { ...ZERO_STATS } });
  }
  if (promotedCap(pageSize) === 0 && list.slice(0, depth).some(c => c.promoted)) {
    return err(invalid('pageSize', 'PROMOTED_QUOTA_ZERO'));
  }

  let loadedEnd = 0;
  let deferredIndices: number[] = [];
  if (carry !== undefined) {
    if (!carry || typeof carry !== 'object' || Array.isArray(carry)) return err(invalid('carry', 'INVALID_TYPE'));
    if (!Number.isSafeInteger(carry.nextWindowStart) || carry.nextWindowStart < 0 || carry.nextWindowStart > depth) {
      return err(invalid('carry.nextWindowStart', 'OUT_OF_RANGE'));
    }
    if (!Array.isArray(carry.deferredIndices) || carry.deferredIndices.length > depth) {
      return err(invalid('carry.deferredIndices', 'INVALID_TYPE'));
    }
    let prev = -1;
    for (const [i, idx] of carry.deferredIndices.entries()) {
      if (!Number.isSafeInteger(idx) || idx < 0 || idx >= carry.nextWindowStart || idx <= prev) {
        return err(invalid(`carry.deferredIndices.${i}`, 'INVALID_CARRY_INDEX'));
      }
      prev = idx;
    }
    loadedEnd = carry.nextWindowStart;
    deferredIndices = [...carry.deferredIndices];
  }

  let pool: Entry[] = deferredIndices.map(index => ({ c: list[index] as FairnessCandidate, index }));
  let windowStart = loadedEnd > 0 ? Math.floor((loadedEnd - 1) / C.windowSize) * C.windowSize : 0;

  const shouldOpenNextWindow = (): boolean => {
    if (loadedEnd >= depth) return false;
    if (pool.length === 0 || pool.length < pageSize) return true;
    const firstAuthor = pool[0]?.c.authorDid;
    if (pool.every(e => e.c.authorDid === firstAuthor)) return true;
    const preview = buildPage(pool, pageSize, options.now);
    return preview.entries.length < pageSize;
  };

  while (shouldOpenNextWindow()) {
    windowStart = loadedEnd;
    const nextEnd = Math.min(loadedEnd + C.windowSize, depth);
    for (let i = loadedEnd; i < nextEnd; i++) {
      pool.push({ c: list[i] as FairnessCandidate, index: i });
    }
    loadedEnd = nextEnd;
  }

  if (pool.length === 0) {
    return ok({ items: [], nextCarry: null, windowStart, stats: { ...ZERO_STATS } });
  }

  const built = buildPage(pool, pageSize, options.now);
  const items = toRerankedItems(built);
  const used = new Set(built.entries.map(x => x.e));
  const remaining = pool.filter(e => !used.has(e)).map(e => e.index);
  const nextCarry: WindowCarry | null = remaining.length === 0 && loadedEnd >= depth
    ? null
    : { nextWindowStart: loadedEnd, deferredIndices: remaining };
  return ok({ items, nextCarry, windowStart, stats: built.stats });
}

