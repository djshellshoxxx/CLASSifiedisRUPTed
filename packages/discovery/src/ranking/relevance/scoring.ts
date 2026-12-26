// Pure relevance scoring (F06.S03.M01). No I/O, no clock reads: `now` is passed in, so the vault and a relay
// compute the same order from the same inputs. Uses only public document fields and a coarse distance bucket.
import { appError, boundedString, err, ok, timestamp, z, type AppError, type Result } from '@classrup/kernel';

export const DISTANCE_BUCKETS = ['lt5', '5_10', '10_25', '25_50', 'gt50'] as const;
export type DistanceBucket = (typeof DISTANCE_BUCKETS)[number];
export const PROMOTION_CAP_MULTIPLIER = 1.25;
export const DAY_MS = 86_400_000;

const finite = (min: number, max: number) => z.number().min(min).max(max);
export const rankingParamsShape = {
  weights: z.strictObject({ text: finite(0.05, 0.9), recency: finite(0.05, 0.9), distance: finite(0.05, 0.9) }),
  bm25: z.strictObject({ titleWeight: finite(1, 10), bodyWeight: finite(1, 10), k: finite(1, 10) }),
  recencyHalfLifeDays: z.int().min(1).max(90),
  distanceWeights: z.strictObject({ lt5: finite(0.05, 1), '5_10': finite(0.05, 1), '10_25': finite(0.05, 1), '25_50': finite(0.05, 1), gt50: finite(0.05, 1) }),
  promotionBoost: finite(0, 0.25),
};
type ParamsLike = { weights: { text: number; recency: number; distance: number }; distanceWeights: RankingParamsInner['distanceWeights'] };
type RankingParamsInner = { distanceWeights: { lt5: number; '5_10': number; '10_25': number; '25_50': number; gt50: number } };
export const weightsSumToOne = (p: ParamsLike): boolean => Math.abs(p.weights.text + p.weights.recency + p.weights.distance - 1) <= 1e-9;
export const distanceNonIncreasing = (p: ParamsLike): boolean => { const d = p.distanceWeights; return d.lt5 >= d['5_10'] && d['5_10'] >= d['10_25'] && d['10_25'] >= d['25_50'] && d['25_50'] >= d.gt50; };
export const rankingParamsSchema = z.strictObject(rankingParamsShape)
  .refine(weightsSumToOne, { message: 'weights must sum to 1.0' })
  .refine(distanceNonIncreasing, { message: 'distance weights must be non-increasing' });
export type RankingParams = z.output<typeof rankingParamsSchema>;
export const reasonNoteSchema = boundedString({ max: 280 });

/** The subset of a RankingConfig the pure functions need. */
export interface ScoringConfig extends RankingParams { readonly origin: 'bundled' | 'relay_published'; readonly version: number; }

export const DEFAULT_RANKING_PARAMS: RankingParams = Object.freeze({
  weights: Object.freeze({ text: 0.6, recency: 0.25, distance: 0.15 }),
  bm25: Object.freeze({ titleWeight: 5, bodyWeight: 1, k: 3 }), recencyHalfLifeDays: 14,
  distanceWeights: Object.freeze({ lt5: 1, '5_10': 0.85, '10_25': 0.65, '25_50': 0.4, gt50: 0.2 }), promotionBoost: 0.15,
});
export const DEFAULT_RANKING_CONFIG: ScoringConfig = Object.freeze({ ...DEFAULT_RANKING_PARAMS, origin: 'bundled' as const, version: 1 });

export const candidateSchema = z.strictObject({
  documentId: boundedString({ min: 1, max: 200 }),
  firstSeenAt: timestamp(),
  claimedPublishedAt: timestamp().optional(),
  /** Raw FTS5 bm25() value: zero or negative, more negative is a better match. Absent when the query has no text terms. */
  bm25: z.number().max(0).optional(),
  distanceBucket: z.enum(DISTANCE_BUCKETS).optional(),
  promoted: z.boolean().optional(),
  promotedUntil: timestamp().optional(),
});
export type RankCandidate = z.input<typeof candidateSchema>;

export interface ScoreContext {
  /** Epoch milliseconds from the injected clock. */
  readonly now: number;
  /** False for a browse query with no text terms: the text term is dropped and weights renormalized. */
  readonly hasText: boolean;
  /** False when there is no reference region for the query: the distance term is dropped and weights renormalized. */
  readonly hasDistance: boolean;
  /** True only on a relay that chose to sell promotion; otherwise a promoted flag is ignored. */
  readonly promotionEnabled: boolean;
}

export interface ExplainKey { readonly key: string; readonly params: Readonly<Record<string, string | number>>; }
export interface ScoreComponents {
  readonly text: number | null; readonly recency: number; readonly distance: number | null;
  readonly weights: { readonly text: number; readonly recency: number; readonly distance: number };
  readonly ageDays: number; readonly base: number; readonly multiplier: number; readonly final: number;
  readonly promotedApplied: boolean; readonly distanceBucket: DistanceBucket | null;
}
export interface ScoreExplanation { readonly documentId: string; readonly components: ScoreComponents; readonly explain: readonly ExplainKey[]; readonly promotedLabel: boolean; }
export interface ScoredCandidate extends ScoreExplanation { readonly score: number; readonly firstSeenAt: string; }

const invalid = (path: string, code: string): AppError => appError('VALIDATION_FAILED', { fields: [{ path, code }] });
const round6 = (x: number): number => Math.round(x * 1e6) / 1e6;

export function explainComponents(candidate: unknown, config: ScoringConfig, ctx: ScoreContext): Result<ScoreExplanation, AppError> {
  if (!Number.isFinite(ctx.now)) return err(invalid('now', 'NOT_FINITE'));
  const parsed = candidateSchema.safeParse(candidate);
  if (!parsed.success) return err(appError('VALIDATION_FAILED', { fields: parsed.error.issues.map(i => ({ path: i.path.join('.'), code: i.code })) }));
  const c = parsed.data;
  if (ctx.hasText && c.bm25 === undefined) return err(invalid('bm25', 'REQUIRED'));
  if (ctx.hasDistance && c.distanceBucket === undefined) return err(invalid('distanceBucket', 'REQUIRED'));
  const first = Date.parse(c.firstSeenAt);
  // Recency is anchored on the local first-seen time; a claim can only move the anchor earlier, never later.
  const anchor = c.claimedPublishedAt === undefined ? first : Math.min(first, Date.parse(c.claimedPublishedAt));
  const ageDays = Math.max(0, ctx.now - anchor) / DAY_MS;
  const recency = Math.pow(0.5, ageDays / config.recencyHalfLifeDays);
  let text: number | null = null;
  if (ctx.hasText) { const s = -(c.bm25 as number); text = s / (s + config.bm25.k); }
  const bucket = ctx.hasDistance ? (c.distanceBucket as DistanceBucket) : null;
  const distance = bucket === null ? null : config.distanceWeights[bucket];
  const wText = ctx.hasText ? config.weights.text : 0;
  const wDist = ctx.hasDistance ? config.weights.distance : 0;
  const total = wText + config.weights.recency + wDist;
  const weights = { text: wText / total, recency: config.weights.recency / total, distance: wDist / total };
  const base = weights.text * (text ?? 0) + weights.recency * recency + weights.distance * (distance ?? 0);
  // Fail closed: promotion applies only when the relay sells it and an unexpired promotedUntil is present.
  const promotedApplied = ctx.promotionEnabled && c.promoted === true && c.promotedUntil !== undefined && Date.parse(c.promotedUntil) > ctx.now;
  const multiplier = promotedApplied ? Math.min(1 + config.promotionBoost, PROMOTION_CAP_MULTIPLIER) : 1;
  const final = round6(base * multiplier);
  const explain: ExplainKey[] = [];
  if (text !== null && text > 0) explain.push({ key: 'discovery.explain.text_match', params: {} });
  if (recency >= 0.5) explain.push({ key: 'discovery.explain.recent', params: { ageDays: Math.floor(ageDays) } });
  if (bucket !== null) explain.push({ key: 'discovery.explain.distance_bucket', params: { bucket } });
  if (promotedApplied) explain.push({ key: 'discovery.explain.promoted', params: {} });
  if (config.origin === 'bundled') explain.push({ key: 'discovery.explain.default_ranking', params: { version: config.version } });
  return ok({ documentId: c.documentId, components: { text, recency, distance, weights, ageDays, base, multiplier, final, promotedApplied, distanceBucket: bucket }, explain, promotedLabel: promotedApplied });
}

export function score(candidate: unknown, config: ScoringConfig, ctx: ScoreContext): Result<number, AppError> {
  const e = explainComponents(candidate, config, ctx);
  return e.ok ? ok(e.value.components.final) : e;
}

/** Fixed order: higher score first; equal scores (already rounded to six decimals) prefer the newer firstSeenAt, then the smaller documentId. */
export function compareScored(a: { score: number; firstSeenAt: string; documentId: string }, b: { score: number; firstSeenAt: string; documentId: string }): number {
  if (a.score !== b.score) return b.score - a.score;
  const fa = Date.parse(a.firstSeenAt); const fb = Date.parse(b.firstSeenAt);
  if (fa !== fb) return fb - fa;
  return a.documentId < b.documentId ? -1 : a.documentId > b.documentId ? 1 : 0;
}

export function rankCandidates(candidates: readonly unknown[], config: ScoringConfig, ctx: ScoreContext): Result<ScoredCandidate[], AppError> {
  const out: ScoredCandidate[] = [];
  const seen = new Set<string>();
  for (const [i, raw] of candidates.entries()) {
    const e = explainComponents(raw, config, ctx);
    if (!e.ok) return e;
    if (seen.has(e.value.documentId)) return err(invalid(`candidates.${i}.documentId`, 'DUPLICATE'));
    seen.add(e.value.documentId);
    out.push({ ...e.value, score: e.value.components.final, firstSeenAt: (raw as { firstSeenAt: string }).firstSeenAt });
  }
  return ok(out.sort(compareScored));
}

/** Region functions are supplied by the geoprivacy module through the composition root; only coarse cells cross this port. */
export interface RegionPort { cellDistanceKm(fromCell: string, toCell: string): number; }
export function distanceBucketForKm(km: number): DistanceBucket | undefined {
  if (!Number.isFinite(km) || km < 0) return undefined;
  return km < 5 ? 'lt5' : km < 10 ? '5_10' : km < 25 ? '10_25' : km < 50 ? '25_50' : 'gt50';
}
const CELL_RE = /^[0123456789bcdefghjkmnpqrstuvwxyz]{1,5}$/;
export function distanceBucketBetweenCells(region: RegionPort, documentCell: string, queryCell: string): Result<DistanceBucket, AppError> {
  if (!CELL_RE.test(documentCell) || !CELL_RE.test(queryCell)) return err(invalid('regionCell', 'INVALID_CELL'));
  const bucket = distanceBucketForKm(region.cellDistanceKm(documentCell, queryCell));
  return bucket === undefined ? err(invalid('regionCell', 'INVALID_DISTANCE')) : ok(bucket);
}

export type TextFieldName = 'title' | 'tags' | 'description';
export type TextMatchKind = 'exact' | 'prefix' | 'approximate';

export interface TextDocument {
  readonly title: string;
  readonly tags?: readonly string[];
  readonly description?: string;
}

export interface TextBm25Config {
  readonly titleWeight: number;
  readonly bodyWeight: number;
  readonly k: number;
  readonly tagWeight?: number;
  readonly k1?: number;
  readonly b?: number;
  readonly avgFieldLengths?: { readonly title?: number; readonly tags?: number; readonly description?: number };
  /** Minimum fraction of active query terms that must match (defaults to 0.6). */
  readonly minTermCoverage?: number;
}

export interface TermMatch {
  readonly queryTerm: string;
  readonly matchedToken: string;
  readonly field: TextFieldName;
  readonly kind: TextMatchKind;
  readonly editDistance: number;
}

export interface TextRelevanceResult {
  /** Negative BM25-style score compatible with explainComponents (0 means no match; more negative is better). */
  readonly bm25: number;
  readonly matchField: TextFieldName | null;
  readonly coverage: number;
  readonly matchedTerms: readonly string[];
  readonly exactMatches: readonly TermMatch[];
  readonly prefixMatches: readonly TermMatch[];
  readonly approximateMatches: readonly TermMatch[];
  readonly suppressedNoiseTokens: readonly string[];
}

export interface ApproximateRankCandidate extends Omit<RankCandidate, 'bm25'> {
  readonly title: string;
  readonly tags?: readonly string[];
  readonly description?: string;
  readonly dedupKey?: string;
}

export interface ApproximateScoredCandidate extends ScoredCandidate {
  readonly textMatch: TextRelevanceResult;
  readonly dedupKey?: string;
}

const STOP_NOISE_TOKENS = new Set([
  'a', 'an', 'the', 'and', 'or', 'of', 'to', 'in', 'on', 'for', 'with',
  'is', 'it', 'by', 'at', 'as', 'be', 'from', 'that', 'this',
]);
const TOKEN_RE = /[\p{L}\p{N}]+/gu;
const MIN_FUZZY_TOKEN_LEN = 5;
const MIN_PREFIX_QUERY_LEN = 3;
const DEFAULT_MIN_TERM_COVERAGE = 0.6;
const MATCH_MULT_EXACT = 1;
const MATCH_MULT_PREFIX = 0.75;
const MATCH_MULT_APPROX = 0.45;
const TAG_EXACT_BOOST = 1.25;
const TAG_PREFIX_BOOST = 1.1;

function tokenizeNormalized(text: string): string[] {
  return text.normalize('NFC').toLowerCase().match(TOKEN_RE) ?? [];
}

/** True iff Levenshtein edit distance between `a` and `b` is at most 1 (single insert, delete, or substitution). */
function levenshteinAtMostOne(a: string, b: string): 0 | 1 | 2 {
  if (a === b) return 0;
  const ac = [...a];
  const bc = [...b];
  const la = ac.length;
  const lb = bc.length;
  if (Math.abs(la - lb) > 1) return 2;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < la && j < lb) {
    if (ac[i] === bc[j]) {
      i++;
      j++;
      continue;
    }
    edits++;
    if (edits > 1) return 2;
    if (la > lb) i++;
    else if (lb > la) j++;
    else { i++; j++; }
  }
  if (i < la || j < lb) edits++;
  return edits <= 1 ? 1 : 2;
}

function classifyTokenMatch(queryTerm: string, docToken: string): { readonly kind: TextMatchKind; readonly editDistance: number; readonly weight: number } | null {
  if (docToken === queryTerm) return { kind: 'exact', editDistance: 0, weight: MATCH_MULT_EXACT };
  const qLen = [...queryTerm].length;
  const dLen = [...docToken].length;
  if (qLen >= MIN_PREFIX_QUERY_LEN && docToken.startsWith(queryTerm) && dLen <= qLen * 2 + 2) {
    return { kind: 'prefix', editDistance: 0, weight: MATCH_MULT_PREFIX };
  }
  if (qLen >= MIN_FUZZY_TOKEN_LEN && dLen >= MIN_FUZZY_TOKEN_LEN && Math.abs(qLen - dLen) <= 1) {
    const dist = levenshteinAtMostOne(queryTerm, docToken);
    if (dist === 1) return { kind: 'approximate', editDistance: 1, weight: MATCH_MULT_APPROX };
  }
  return null;
}

const EMPTY_TEXT_RESULT = (suppressedNoiseTokens: readonly string[]): TextRelevanceResult => ({
  bm25: 0,
  matchField: null,
  coverage: 0,
  matchedTerms: [],
  exactMatches: [],
  prefixMatches: [],
  approximateMatches: [],
  suppressedNoiseTokens,
});

function splitQueryTerms(query: string): { readonly activeTerms: string[]; readonly suppressedNoiseTokens: string[] } {
  const seen = new Set<string>();
  const activeTerms: string[] = [];
  const suppressedNoiseTokens: string[] = [];
  for (const token of tokenizeNormalized(query)) {
    if ([...token].length < 2 || STOP_NOISE_TOKENS.has(token)) {
      suppressedNoiseTokens.push(token);
      continue;
    }
    if (!seen.has(token)) {
      seen.add(token);
      activeTerms.push(token);
    }
  }
  return { activeTerms, suppressedNoiseTokens };
}

/**
 * Pure, deterministic multi-attribute BM25-style text relevance with Unicode-NFC token normalization,
 * exact + bounded prefix + Levenshtein-<=1 approximate matching (>= 5 chars), and false-positive
 * suppression (stop-noise guard, length guard, and minimum query-term coverage).
 */
export function scoreTextRelevance(query: string, doc: TextDocument, bm25Config: TextBm25Config): TextRelevanceResult {
  if (
    typeof query !== 'string'
    || !doc || typeof doc !== 'object' || Array.isArray(doc)
    || !bm25Config || typeof bm25Config !== 'object' || Array.isArray(bm25Config)
  ) {
    return EMPTY_TEXT_RESULT([]);
  }
  const { activeTerms, suppressedNoiseTokens } = splitQueryTerms(query);
  if (activeTerms.length === 0) return EMPTY_TEXT_RESULT(suppressedNoiseTokens);

  const titleWeight = bm25Config.titleWeight;
  const bodyWeight = bm25Config.bodyWeight;
  const k1 = bm25Config.k1 === undefined ? 1.2 : bm25Config.k1;
  const b = bm25Config.b === undefined ? 0.75 : bm25Config.b;
  const tagWeight = bm25Config.tagWeight === undefined ? (titleWeight + bodyWeight) / 2 : bm25Config.tagWeight;
  const minCoverage = bm25Config.minTermCoverage === undefined ? DEFAULT_MIN_TERM_COVERAGE : bm25Config.minTermCoverage;
  const avgLengths = bm25Config.avgFieldLengths;
  const avgLengthsValid = avgLengths === undefined || (avgLengths !== null && typeof avgLengths === 'object' && !Array.isArray(avgLengths));
  const avgTitle = avgLengthsValid && avgLengths?.title !== undefined ? avgLengths.title : 5;
  const avgTags = avgLengthsValid && avgLengths?.tags !== undefined ? avgLengths.tags : 4;
  const avgDescription = avgLengthsValid && avgLengths?.description !== undefined ? avgLengths.description : 25;
  const isNonNegFinite = (n: number): boolean => typeof n === 'number' && Number.isFinite(n) && n >= 0;
  const isPosFinite = (n: number): boolean => typeof n === 'number' && Number.isFinite(n) && n > 0;
  if (
    typeof doc.title !== 'string'
    || (doc.tags !== undefined && (!Array.isArray(doc.tags) || !doc.tags.every(t => typeof t === 'string')))
    || (doc.description !== undefined && typeof doc.description !== 'string')
    || !avgLengthsValid
    || !isPosFinite(avgTitle)
    || !isPosFinite(avgTags)
    || !isPosFinite(avgDescription)
    || !isNonNegFinite(titleWeight)
    || !isNonNegFinite(bodyWeight)
    || !isNonNegFinite(tagWeight)
    || !isNonNegFinite(k1)
    || typeof b !== 'number' || !Number.isFinite(b) || b < 0 || b > 1
    || typeof minCoverage !== 'number' || !Number.isFinite(minCoverage) || minCoverage < 0 || minCoverage > 1
  ) {
    return EMPTY_TEXT_RESULT(suppressedNoiseTokens);
  }

  const fields: readonly { readonly name: TextFieldName; readonly tokens: string[]; readonly weight: number; readonly avgLen: number }[] = [
    { name: 'title', tokens: tokenizeNormalized(doc.title), weight: titleWeight, avgLen: avgTitle },
    { name: 'tags', tokens: (doc.tags ?? []).flatMap(tokenizeNormalized), weight: tagWeight, avgLen: avgTags },
    { name: 'description', tokens: tokenizeNormalized(doc.description ?? ''), weight: bodyWeight, avgLen: avgDescription },
  ];

  const matchedTermSet = new Set<string>();
  const exactMatches: TermMatch[] = [];
  const prefixMatches: TermMatch[] = [];
  const approximateMatches: TermMatch[] = [];
  const fieldTotals: Record<TextFieldName, number> = { title: 0, tags: 0, description: 0 };

  for (const field of fields) {
    if (field.tokens.length === 0) continue;
    const normFactor = k1 * (1 - b + b * (field.tokens.length / Math.max(1, field.avgLen)));
    for (const qTerm of activeTerms) {
      let tf = 0;
      let best: { readonly kind: TextMatchKind; readonly editDistance: number; readonly matchedToken: string; readonly weight: number } | null = null;
      for (const tok of field.tokens) {
        const hit = classifyTokenMatch(qTerm, tok);
        if (!hit) continue;
        const boost = field.name === 'tags' ? (hit.kind === 'exact' ? TAG_EXACT_BOOST : hit.kind === 'prefix' ? TAG_PREFIX_BOOST : 1) : 1;
        tf += hit.weight * boost;
        if (!best || hit.weight > best.weight) {
          best = { kind: hit.kind, editDistance: hit.editDistance, matchedToken: tok, weight: hit.weight };
        }
      }
      if (best && tf > 0) {
        matchedTermSet.add(qTerm);
        const entry: TermMatch = { queryTerm: qTerm, matchedToken: best.matchedToken, field: field.name, kind: best.kind, editDistance: best.editDistance };
        if (best.kind === 'exact') exactMatches.push(entry);
        else if (best.kind === 'prefix') prefixMatches.push(entry);
        else approximateMatches.push(entry);
        fieldTotals[field.name] += field.weight * ((tf * (k1 + 1)) / (tf + normFactor));
      }
    }
  }

  const matchedTerms = activeTerms.filter(t => matchedTermSet.has(t));
  const coverage = matchedTerms.length / activeTerms.length;
  if (matchedTerms.length === 0 || coverage + 1e-12 < minCoverage) {
    return EMPTY_TEXT_RESULT(suppressedNoiseTokens);
  }

  const rawPositive = (fieldTotals.title + fieldTotals.tags + fieldTotals.description) * (0.5 + 0.5 * coverage);
  const rounded = Math.round(rawPositive * 1e6) / 1e6;
  const bm25 = rounded === 0 ? 0 : -rounded;
  const matchField: TextFieldName | null = fieldTotals.title >= fieldTotals.tags && fieldTotals.title >= fieldTotals.description && fieldTotals.title > 0
    ? 'title'
    : fieldTotals.tags >= fieldTotals.description && fieldTotals.tags > 0
      ? 'tags'
      : fieldTotals.description > 0
        ? 'description'
        : null;

  return { bm25, matchField, coverage, matchedTerms, exactMatches, prefixMatches, approximateMatches, suppressedNoiseTokens };
}

/**
 * Scores candidates via multi-attribute approximate text matching, filters out non-matching false
 * positives when `ctx.hasText` is true, and delegates final scoring and ordering to `explainComponents`
 * and `compareScored`.
 */
export function rankWithApproximateMatch(
  query: string,
  candidates: readonly ApproximateRankCandidate[],
  config: ScoringConfig,
  ctx: ScoreContext,
): Result<ApproximateScoredCandidate[], AppError> {
  if (!ctx || typeof ctx !== 'object' || Array.isArray(ctx) || !Number.isFinite(ctx.now)) return err(invalid('now', 'NOT_FINITE'));
  if (!Array.isArray(candidates)) return err(invalid('candidates', 'INVALID_TYPE'));
  if (ctx.hasText && typeof query !== 'string') return err(invalid('query', 'INVALID_TYPE'));
  const seen = new Set<string>();
  const out: ApproximateScoredCandidate[] = [];
  for (const [i, candidate] of candidates.entries()) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
      return err(invalid(`candidates.${i}`, 'INVALID_TYPE'));
    }
    const core: Record<string, unknown> = {};
    for (const key of Object.keys(candidate)) {
      if (key === 'title' || key === 'tags' || key === 'description' || key === 'dedupKey') continue;
      core[key] = (candidate as unknown as Record<string, unknown>)[key];
    }
    const parsed = candidateSchema.safeParse(core);
    if (!parsed.success) {
      return err(appError('VALIDATION_FAILED', { fields: parsed.error.issues.map(issue => ({ path: ['candidates', i, ...issue.path].join('.'), code: issue.code })) }));
    }
    if (ctx.hasDistance && parsed.data.distanceBucket === undefined) {
      return err(invalid(`candidates.${i}.distanceBucket`, 'REQUIRED'));
    }
    if (seen.has(parsed.data.documentId)) return err(invalid(`candidates.${i}.documentId`, 'DUPLICATE'));
    seen.add(parsed.data.documentId);
    let textMatch: TextRelevanceResult;
    if (ctx.hasText) {
      const title = candidate.title;
      const tags = candidate.tags;
      const description = candidate.description;
      if (typeof title !== 'string') return err(invalid(`candidates.${i}.title`, 'INVALID_TYPE'));
      if (tags !== undefined && (!Array.isArray(tags) || !tags.every(t => typeof t === 'string'))) {
        return err(invalid(`candidates.${i}.tags`, 'INVALID_TYPE'));
      }
      if (description !== undefined && typeof description !== 'string') {
        return err(invalid(`candidates.${i}.description`, 'INVALID_TYPE'));
      }
      textMatch = scoreTextRelevance(query, {
        title,
        ...(tags !== undefined ? { tags } : {}),
        ...(description !== undefined ? { description } : {}),
      }, config.bm25);
    } else {
      textMatch = EMPTY_TEXT_RESULT([]);
    }
    if (ctx.hasText && textMatch.bm25 === 0) continue;
    const scoreInput = ctx.hasText ? { ...parsed.data, bm25: textMatch.bm25 } : parsed.data;
    const e = explainComponents(scoreInput, config, ctx);
    if (!e.ok) return e;
    const dedupKey = candidate.dedupKey;
    if (dedupKey !== undefined && typeof dedupKey !== 'string') {
      return err(invalid(`candidates.${i}.dedupKey`, 'INVALID_TYPE'));
    }
    out.push({
      ...e.value,
      score: e.value.components.final,
      firstSeenAt: parsed.data.firstSeenAt,
      textMatch,
      ...(dedupKey !== undefined ? { dedupKey } : {}),
    });
  }
  return ok(out.sort(compareScored));
}

/**
 * Deterministic duplicate-candidate suppression: retains the single highest-ranked representative
 * (using `compareScored`) per NFC-normalized dedup key, independent of input order.
 */
export function deduplicateRankedCandidates<T extends { readonly score: number; readonly firstSeenAt: string; readonly documentId: string; readonly dedupKey?: string }>(
  candidates: readonly T[],
  keyOf?: (candidate: T) => string,
): T[] {
  const winners = new Map<string, T>();
  for (const candidate of candidates) {
    const key = (keyOf ? keyOf(candidate) : (candidate.dedupKey ?? candidate.documentId)).normalize('NFC');
    const prev = winners.get(key);
    if (!prev || compareScored(candidate, prev) < 0) winners.set(key, candidate);
  }
  return [...winners.values()].sort(compareScored);
}

