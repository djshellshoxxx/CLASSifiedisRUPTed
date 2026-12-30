// F07.S03.M01 Deterministic local reputation aggregation (rep-1) with Sybil dampening and anti-burial input selection.
import { jcs, sha256Base64url } from '@classrup/security';

export const REPUTATION_ALGORITHM_VERSION = 'rep-1';
export const MAX_SELECTED_REVIEWS = 500;
export const MAX_LOW_WEIGHT_PER_AUTHOR = 3;
export const HIGH_WEIGHT_THRESHOLD = 0.5;
export const VIEWER_KNOWN_WEIGHT_FLOOR = 0.8;
export const PRIOR_STRENGTH = 5;
export const DEFAULT_PRIOR_MEAN = 4.0;
export const MIN_VAULT_REVIEWS_FOR_EMPIRICAL_PRIOR = 50;
export const REPEAT_RECIP_WINDOW_MS = 180 * 86_400_000;
export const MAX_ISLAND_NODES = 6;
export const MIN_ISLAND_EDGES = 6;

export const REVIEW_CONTEXT_TYPES = ['deal', 'cycle', 'booking', 'rental'] as const;
export type ReviewContextType = (typeof REVIEW_CONTEXT_TYPES)[number];

export const REVIEW_OUTCOMES = ['completed', 'disputed', 'cancelled'] as const;
export type ReviewOutcome = (typeof REVIEW_OUTCOMES)[number];

export const REVIEW_TAGS = [
  'as_described',
  'on_time',
  'communicative',
  'safe_meetup',
  'fair_price',
  'careless',
] as const;
export type ReviewTag = (typeof REVIEW_TAGS)[number];

export type DampeningNotice = 'none' | 'many_new_authors' | 'linked_authors' | 'island';

const encoder = new TextEncoder();

/**
 * Per-pair blinded reference: base64url(SHA-256(JCS({ contextCid, authorDid, subjectDid }))).
 * Public reviews carry ONLY pairRef, never contextId, so reviews from one cycle cannot be linked into a transaction graph.
 */
export function pairRefOf(contextCid: string, authorDid: string, subjectDid: string): string {
  return sha256Base64url(encoder.encode(jcs({ contextCid, authorDid, subjectDid })));
}

export interface ScoringReviewInput {
  readonly cid: string;
  readonly contextType: ReviewContextType;
  readonly pairRef: string;
  readonly authorDid: string;
  readonly subjectDid: string;
  readonly outcome: ReviewOutcome;
  readonly rating: number;
  readonly firstSeenAt: string;
  readonly origin: 'own' | 'received';
  readonly provenance?: {
    readonly originRelay?: string;
    readonly via?: readonly string[];
    readonly notServedBy?: readonly string[];
  };
}

export interface NoShowClaimInput {
  readonly meetupRefHash: string;
  readonly reportedByDid: string;
  readonly reportStatementCid: string;
  readonly firstSeenAt: string;
  readonly contradicted: boolean;
  readonly checkinStatementCid?: string;
}

export interface ReputationComputationInput {
  readonly subjectDid: string;
  /** All posted, non-hidden reviews across the vault (used for graph island detection & empirical prior). */
  readonly allVaultReviews: readonly ScoringReviewInput[];
  /** Recorded no-show claims about subjectDid (weight 0 in rep-1). */
  readonly noShowClaims?: readonly NoShowClaimInput[];
  /** Earliest local sighting timestamp (ms) per author DID. */
  readonly authorFirstSeenMs?: ReadonlyMap<string, number>;
  /** Known completed context count per author DID. */
  readonly authorCompletedCount?: ReadonlyMap<string, number>;
  /** Reviewers the local viewer has a completed context with (floor 0.8). */
  readonly viewerCompletedWith?: ReadonlySet<string>;
  /** Reference time in ms for age & 180-day repeat/reciprocity windows. */
  readonly nowMs: number;
}

export interface ComputedReviewWeight {
  readonly cid: string;
  readonly authorDid: string;
  readonly rating: number;
  readonly wAge: number;
  readonly wExp: number;
  readonly wRepeat: number;
  readonly wRecip: number;
  readonly wIsland: number;
  readonly wOutcome: number;
  readonly weight: number;
}

export interface ComputedReputationSummary {
  readonly subjectDid: string;
  readonly reviewCount: number;
  readonly selectedReviewCount: number;
  readonly authorDiversity: number;
  readonly positiveCount: number;
  readonly negativeCount: number;
  readonly outcomeCounts: {
    readonly completed: number;
    readonly disputed: number;
    readonly cancelled: number;
  };
  readonly effectiveWeight: number;
  readonly bayesianAvg: number;
  readonly priorMean: number;
  readonly completedByType: {
    readonly deal: number;
    readonly cycle: number;
    readonly booking: number;
    readonly rental: number;
  };
  readonly noShowClaims: number;
  readonly contradictedNoShowClaims: number;
  readonly noShowClaimRefs: readonly NoShowClaimInput[];
  readonly sourceCount: number;
  readonly dampeningNotice: DampeningNotice;
  readonly algorithmVersion: string;
  readonly computedAt: string;
  readonly weights: readonly ComputedReviewWeight[];
}

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

function outcomeWeight(outcome: ReviewOutcome): number {
  if (outcome === 'completed') return 1.0;
  if (outcome === 'disputed') return 0.75;
  return 0.5;
}

/** Identifies DIDs that belong to a closed review island (connected component with <= 6 DIDs and >= 6 review edges). */
function detectIslandMembers(allReviews: readonly ScoringReviewInput[]): ReadonlySet<string> {
  const adjacency = new Map<string, Set<string>>();
  const edgeCountByNode = new Map<string, number>();

  const addNode = (did: string) => {
    if (!adjacency.has(did)) adjacency.set(did, new Set());
  };

  for (const r of allReviews) {
    addNode(r.authorDid);
    addNode(r.subjectDid);
    adjacency.get(r.authorDid)!.add(r.subjectDid);
    adjacency.get(r.subjectDid)!.add(r.authorDid);
    edgeCountByNode.set(r.authorDid, (edgeCountByNode.get(r.authorDid) ?? 0) + 1);
  }

  const visited = new Set<string>();
  const islandNodes = new Set<string>();

  for (const start of adjacency.keys()) {
    if (visited.has(start)) continue;
    const component: string[] = [];
    const queue = [start];
    visited.add(start);
    while (queue.length > 0) {
      const curr = queue.shift()!;
      component.push(curr);
      for (const next of adjacency.get(curr) ?? []) {
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }
    let totalEdges = 0;
    for (const node of component) {
      totalEdges += edgeCountByNode.get(node) ?? 0;
    }
    if (component.length <= MAX_ISLAND_NODES && totalEdges >= MIN_ISLAND_EDGES) {
      for (const node of component) islandNodes.add(node);
    }
  }
  return islandNodes;
}

/** Pure, deterministic rep-1 local reputation aggregation. */
export function computeReputationSummary(input: ReputationComputationInput): ComputedReputationSummary {
  const { subjectDid, allVaultReviews, nowMs } = input;
  const subjectReviews = allVaultReviews
    .filter(r => r.subjectDid === subjectDid)
    .sort((a, b) => {
      const diff = Date.parse(a.firstSeenAt) - Date.parse(b.firstSeenAt);
      return diff !== 0 ? diff : a.cid < b.cid ? -1 : a.cid > b.cid ? 1 : 0;
    });

  // Compute empirical prior if vault holds >= 50 posted reviews
  let priorMean = DEFAULT_PRIOR_MEAN;
  if (allVaultReviews.length >= MIN_VAULT_REVIEWS_FOR_EMPIRICAL_PRIOR) {
    const sum = allVaultReviews.reduce((acc, r) => acc + r.rating, 0);
    priorMean = clamp(sum / allVaultReviews.length, 3.5, 4.5);
  }

  const islandMembers = detectIslandMembers(allVaultReviews);

  // Reciprocity counts within 180 days: count reviews in both directions between pairs
  const cutoff180 = nowMs - REPEAT_RECIP_WINDOW_MS;
  const recentDirCounts = new Map<string, number>();
  for (const r of allVaultReviews) {
    const seenMs = Date.parse(r.firstSeenAt);
    if (Number.isFinite(seenMs) && seenMs >= cutoff180) {
      const key = `${r.authorDid}|${r.subjectDid}`;
      recentDirCounts.set(key, (recentDirCounts.get(key) ?? 0) + 1);
    }
  }

  // Raw stats across ALL posted subject reviews
  let positiveCount = 0;
  let negativeCount = 0;
  const outcomeCounts = { completed: 0, disputed: 0, cancelled: 0 };
  const completedPairSets: Record<ReviewContextType, Set<string>> = {
    deal: new Set(),
    cycle: new Set(),
    booking: new Set(),
    rental: new Set(),
  };
  const sources = new Set<string>();

  const repeatOrderByAuthor = new Map<string, number>();
  const weighted: ComputedReviewWeight[] = [];

  for (const r of subjectReviews) {
    if (r.rating >= 4) positiveCount++;
    if (r.rating <= 2) negativeCount++;
    outcomeCounts[r.outcome]++;
    if (r.outcome === 'completed') {
      completedPairSets[r.contextType].add(r.pairRef);
    }

    // Source tracking (notServedBy drops a relay from provenance count)
    const notServed = new Set(r.provenance?.notServedBy ?? []);
    if (r.origin === 'own') {
      sources.add('local');
    } else {
      let addedSource = false;
      if (r.provenance?.originRelay && !notServed.has(r.provenance.originRelay)) {
        sources.add(r.provenance.originRelay);
        addedSource = true;
      }
      for (const via of r.provenance?.via ?? []) {
        if (!notServed.has(via)) {
          sources.add(via);
          addedSource = true;
        }
      }
      if (!addedSource && notServed.size === 0) {
        sources.add('direct');
      }
    }

    const firstSeenMs = input.authorFirstSeenMs?.get(r.authorDid) ?? Date.parse(r.firstSeenAt);
    const authorAgeDays = Number.isFinite(firstSeenMs) ? Math.max(0, (nowMs - firstSeenMs) / 86_400_000) : 0;
    const wAge = clamp(authorAgeDays / 30, 0.1, 1.0);

    const completedKnown = input.authorCompletedCount?.get(r.authorDid) ?? 0;
    const wExp = Math.max(0.5, Math.min(1.0, 0.25 + 0.25 * completedKnown));

    const seenMs = Date.parse(r.firstSeenAt);
    let wRepeat = 1.0;
    if (Number.isFinite(seenMs) && seenMs >= cutoff180) {
      const nth = (repeatOrderByAuthor.get(r.authorDid) ?? 0) + 1;
      repeatOrderByAuthor.set(r.authorDid, nth);
      wRepeat = Math.max(0.1, 1 / nth);
    }

    const forward = recentDirCounts.get(`${r.authorDid}|${subjectDid}`) ?? 0;
    const backward = recentDirCounts.get(`${subjectDid}|${r.authorDid}`) ?? 0;
    const wRecip = forward >= 2 && backward >= 2 ? 0.5 : 1.0;

    const wIsland = islandMembers.has(r.authorDid) && islandMembers.has(subjectDid) ? 0.25 : 1.0;
    const wOutcome = outcomeWeight(r.outcome);

    let weight = wAge * wExp * wRepeat * wRecip * wIsland * wOutcome;
    if (input.viewerCompletedWith?.has(r.authorDid)) {
      weight = Math.max(VIEWER_KNOWN_WEIGHT_FLOOR, weight);
    }

    weighted.push({
      cid: r.cid,
      authorDid: r.authorDid,
      rating: r.rating,
      wAge,
      wExp,
      wRepeat,
      wRecip,
      wIsland,
      wOutcome,
      weight,
    });
  }

  // Anti-burial input selection:
  // 1. Keep EVERY review with weight >= 0.5
  // 2. Take remaining by descending weight with at most 3 total per author, up to 500 selected
  const sortDesc = (a: ComputedReviewWeight, b: ComputedReviewWeight) =>
    b.weight !== a.weight ? b.weight - a.weight : a.cid < b.cid ? -1 : a.cid > b.cid ? 1 : 0;

  const high = weighted.filter(w => w.weight >= HIGH_WEIGHT_THRESHOLD).sort(sortDesc);
  const low = weighted.filter(w => w.weight < HIGH_WEIGHT_THRESHOLD).sort(sortDesc);

  const selected: ComputedReviewWeight[] = [];
  const countPerAuthor = new Map<string, number>();

  for (const w of high) {
    if (selected.length >= MAX_SELECTED_REVIEWS) break;
    selected.push(w);
    countPerAuthor.set(w.authorDid, (countPerAuthor.get(w.authorDid) ?? 0) + 1);
  }
  for (const w of low) {
    if (selected.length >= MAX_SELECTED_REVIEWS) break;
    const prev = countPerAuthor.get(w.authorDid) ?? 0;
    if (prev >= MAX_LOW_WEIGHT_PER_AUTHOR) continue;
    selected.push(w);
    countPerAuthor.set(w.authorDid, prev + 1);
  }

  let effectiveWeight = 0;
  let weightedRatingSum = 0;
  const distinctSelectedAuthors = new Set<string>();
  for (const s of selected) {
    effectiveWeight += s.weight;
    weightedRatingSum += s.weight * s.rating;
    distinctSelectedAuthors.add(s.authorDid);
  }

  const bayesianAvg = clamp(
    (PRIOR_STRENGTH * priorMean + weightedRatingSum) / (PRIOR_STRENGTH + effectiveWeight),
    1.0,
    5.0,
  );

  // Dampening honesty notice
  let dampeningNotice: DampeningNotice = 'none';
  if (weighted.length > 0) {
    const islandCount = weighted.filter(w => w.wIsland < 1.0).length;
    const linkedCount = weighted.filter(w => w.wRepeat < 1.0 || w.wRecip < 1.0).length;
    const newAuthorCount = weighted.filter(w => w.wAge < 0.5).length;
    if (islandCount * 2 >= weighted.length) dampeningNotice = 'island';
    else if (linkedCount * 2 >= weighted.length) dampeningNotice = 'linked_authors';
    else if (newAuthorCount * 2 >= weighted.length) dampeningNotice = 'many_new_authors';
  }

  const claims = (input.noShowClaims ?? []).slice(0, 100);
  const contradictedCount = claims.filter(c => c.contradicted).length;

  return {
    subjectDid,
    reviewCount: subjectReviews.length,
    selectedReviewCount: selected.length,
    authorDiversity: distinctSelectedAuthors.size,
    positiveCount,
    negativeCount,
    outcomeCounts,
    effectiveWeight,
    bayesianAvg,
    priorMean,
    completedByType: {
      deal: completedPairSets.deal.size,
      cycle: completedPairSets.cycle.size,
      booking: completedPairSets.booking.size,
      rental: completedPairSets.rental.size,
    },
    noShowClaims: claims.length,
    contradictedNoShowClaims: contradictedCount,
    noShowClaimRefs: claims,
    sourceCount: sources.size,
    dampeningNotice,
    algorithmVersion: REPUTATION_ALGORITHM_VERSION,
    computedAt: new Date(nowMs).toISOString(),
    weights: weighted,
  };
}
