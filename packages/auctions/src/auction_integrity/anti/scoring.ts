// F04.S02.M01 Anti-shill controls: state machine, deterministic linkage V01-V07 and shill-v1 scoring table.
import { defineMachine, parseIso, type ReadScope } from '@classrup/kernel';
import {
  ATTESTATION_MAX_HOPS,
  LINKAGE_CACHE_MAX_AGE_MS,
  NEW_KEY_WINDOW_MS,
  PROBING_WINDOW_MS,
  REVOKED_ATTESTATION_GRACE_MS,
  SHILL_FLAG_THRESHOLD,
  SHILL_MAX_HEURISTIC_SCORE,
  SHILL_STATUSES,
  SHILL_WINDOW_MAX_BIDS,
  SHILL_WINDOW_MS,
  SMALL_HOST_SELLER_THRESHOLD,
  type AllowListCoveredReason,
  type ShillDeterministicReason,
  type ShillHeuristicReason,
  type ShillStatus,
} from './constants.ts';
import type { HostRegistrationLinkPort, IdentityLinkagePort } from './ports.ts';
import {
  shillAllowListRepo,
  shillLinkageCacheRepo,
  type ShillActivityData,
  type ShillEvidenceItem,
} from './schema.ts';

export const shillCheckMachine = defineMachine({
  initial: 'evaluated' as ShillStatus,
  terminal: ['denied', 'confirmed', 'dismissed', 'expired'] as const satisfies readonly ShillStatus[],
  transitions: [
    { from: 'evaluated', to: 'denied', on: 'deny' },
    { from: 'evaluated', to: 'flagged', on: 'flag' },
    { from: 'flagged', to: 'under_review', on: 'open_review' },
    { from: 'flagged', to: 'expired', on: 'expire' },
    { from: 'under_review', to: 'confirmed', on: 'confirm' },
    { from: 'under_review', to: 'dismissed', on: 'dismiss' },
    { from: 'under_review', to: 'expired', on: 'expire' },
  ],
});

export interface LinkageEvaluationResult {
  readonly denied: boolean;
  readonly reasons: ShillDeterministicReason[];
  readonly evidence: ShillEvidenceItem[];
  readonly linkageStale: boolean;
}

function activeAllowListReasons(
  scope: ReadScope,
  auctionId: string,
  bidderId: string,
  nowMs: number,
): ReadonlySet<AllowListCoveredReason> {
  const res = scope.repo(shillAllowListRepo).query({
    where: { auctionBidder: `${auctionId}\u0001${bidderId}` },
    limit: 10,
  });
  if (!res.ok) return new Set();
  const out = new Set<AllowListCoveredReason>();
  for (const row of res.value.items) {
    if (parseIso(row.data.expiresAt) >= nowMs) {
      for (const r of row.data.coveredReasons) out.add(r);
    }
  }
  return out;
}

function isAttestationActiveForAuction(
  revokedAt: string | undefined,
  auctionScheduledAtMs: number,
  nowMs: number,
): boolean {
  if (!revokedAt) return true;
  const revokedMs = parseIso(revokedAt);
  // Permanent for auctions scheduled before the revocation, and 30-day grace for later auctions
  if (auctionScheduledAtMs <= revokedMs) return true;
  return nowMs - revokedMs < REVOKED_ATTESTATION_GRACE_MS;
}

/**
 * Evaluates deterministic linkage rules V01, V07, V02, V03, V04 without ever using IP addresses,
 * network ranges, timing proximity, or device fingerprints.
 */
export function evaluateDeterministicLinkage(opts: {
  readonly scope: ReadScope;
  readonly auctionId: string;
  readonly sellerId: string;
  readonly bidderId: string;
  readonly auctionScheduledAtIso: string;
  readonly nowIso: string;
  readonly linkagePort?: IdentityLinkagePort;
  readonly hostRegistrationPort?: HostRegistrationLinkPort;
  readonly applyAllowList: boolean;
}): LinkageEvaluationResult {
  const { scope, auctionId, sellerId, bidderId, auctionScheduledAtIso, nowIso, linkagePort, hostRegistrationPort } = opts;
  const nowMs = parseIso(nowIso);
  const scheduledMs = parseIso(auctionScheduledAtIso);
  const reasons: ShillDeterministicReason[] = [];
  const evidence: ShillEvidenceItem[] = [];

  // V01: seller_self (never overridable)
  if (bidderId === sellerId) {
    reasons.push('seller_self');
    evidence.push({ type: 'seller_self', ref: auctionId, ageSeconds: 0 });
  }

  // V07: revoked_key (always runs on host-local / F07 key_status; never overridable)
  const cachedBidder = scope.repo(shillLinkageCacheRepo).get(bidderId)?.data;
  const portKeyStatus = linkagePort?.keyStatus(bidderId, bidderId, nowIso);
  const cachedRevoked = cachedBidder?.revokedKeys.includes(bidderId) ?? false;
  if (portKeyStatus === 'revoked' || cachedRevoked) {
    reasons.push('revoked_key');
    evidence.push({ type: 'revoked_key', ref: 'keyrevocation', ageSeconds: 0 });
  }

  // Check cache freshness for V02-V04 (24h threshold)
  const cachedSeller = scope.repo(shillLinkageCacheRepo).get(sellerId)?.data;
  const portUpdatedAt = linkagePort?.cacheUpdatedAt?.();
  const sellerKeySet = linkagePort?.keySet(sellerId);
  const freshnessIso = sellerKeySet?.cachedAt ?? portUpdatedAt ?? cachedSeller?.refreshedAt;
  let linkageStale = false;
  if (freshnessIso !== undefined) {
    const ageMs = nowMs - parseIso(freshnessIso);
    if (ageMs > LINKAGE_CACHE_MAX_AGE_MS) {
      linkageStale = true;
    }
  } else if (linkagePort && linkagePort.cacheUpdatedAt !== undefined && portUpdatedAt === undefined && !cachedSeller) {
    linkageStale = true;
  }

  if (!linkageStale) {
    const allowReasons = opts.applyAllowList
      ? activeAllowListReasons(scope, auctionId, bidderId, nowMs)
      : new Set<AllowListCoveredReason>();

    // V02: linked_identity_doc (shared device key across seller and bidder, active/revoked/removed; never overridable)
    const sellerKeys = new Set<string>([
      ...(sellerKeySet?.activeKeys ?? []),
      ...(sellerKeySet?.revokedKeys ?? []),
      ...(sellerKeySet?.removedKeys ?? []),
      ...(cachedSeller?.activeKeys ?? []),
      ...(cachedSeller?.revokedKeys ?? []),
      ...(cachedSeller?.removedKeys ?? []),
    ]);
    const bidderKeySet = linkagePort?.keySet(bidderId);
    const bidderKeys = new Set<string>([
      bidderId,
      ...(bidderKeySet?.activeKeys ?? []),
      ...(bidderKeySet?.revokedKeys ?? []),
      ...(bidderKeySet?.removedKeys ?? []),
      ...(cachedBidder?.activeKeys ?? []),
      ...(cachedBidder?.revokedKeys ?? []),
      ...(cachedBidder?.removedKeys ?? []),
    ]);
    let sharedDocKey: string | undefined;
    for (const k of bidderKeys) {
      if (sellerKeys.has(k)) {
        sharedDocKey = k;
        break;
      }
      const owners = linkagePort?.findByKey(k) ?? [];
      if (owners.includes(sellerId)) {
        sharedDocKey = k;
        break;
      }
    }
    if (sharedDocKey && bidderId !== sellerId) {
      reasons.push('linked_identity_doc');
      evidence.push({ type: 'linked_identity_doc', ref: `doc:${auctionId}`, ageSeconds: 0 });
    }

    // V03: linked_attestation (dual-signed same_owner BFS up to 3 hops)
    if (!allowReasons.has('linked_attestation')) {
      const attRef = findAttestationPathRef(scope, linkagePort, bidderId, sellerId, scheduledMs, nowMs);
      if (attRef) {
        reasons.push('linked_attestation');
        evidence.push({ type: 'linked_attestation', ref: attRef, ageSeconds: 0 });
      }
    }

    // V04: linked_host_registration (co-registered in signed request or shared relay access-token session)
    if (!allowReasons.has('linked_host_registration')) {
      const regMatch = hostRegistrationPort?.coRegisteredWith(bidderId, sellerId);
      const sessionLinks = linkagePort?.sessionLinkedKeys(bidderId) ?? [];
      const sessionMatch = sessionLinks.find((s) => s.peerDid === sellerId);
      const cacheRegMatch =
        cachedBidder?.hostRegisteredWith.find((e) => e.peerDid === sellerId) ??
        cachedSeller?.hostRegisteredWith.find((e) => e.peerDid === bidderId);

      if (regMatch?.linked) {
        reasons.push('linked_host_registration');
        evidence.push({ type: 'linked_host_registration', ref: regMatch.ref ?? 'host_registration', ageSeconds: 0 });
      } else if (sessionMatch) {
        reasons.push('linked_host_registration');
        evidence.push({ type: 'linked_host_registration', ref: sessionMatch.sessionRef, ageSeconds: 0 });
      } else if (cacheRegMatch) {
        reasons.push('linked_host_registration');
        evidence.push({ type: 'linked_host_registration', ref: cacheRegMatch.ref, ageSeconds: 0 });
      }
    }
  }

  return {
    denied: reasons.length > 0,
    reasons,
    evidence,
    linkageStale: reasons.length === 0 && linkageStale,
  };
}

function findAttestationPathRef(
  scope: ReadScope,
  port: IdentityLinkagePort | undefined,
  startDid: string,
  targetDid: string,
  scheduledMs: number,
  nowMs: number,
): string | undefined {
  if (startDid === targetDid) return undefined;
  const visited = new Set<string>([startDid]);
  let frontier: { readonly did: string; readonly firstRef?: string }[] = [{ did: startDid }];

  for (let hop = 0; hop < ATTESTATION_MAX_HOPS && frontier.length > 0; hop++) {
    const next: { readonly did: string; readonly firstRef?: string }[] = [];
    for (const node of frontier) {
      const edges: { readonly peerDid: string; readonly ref: string }[] = [];
      if (port) {
        for (const link of port.listSameOwnerLinkage(node.did)) {
          if (!link.dualSigned) continue;
          if (!isAttestationActiveForAuction(link.revokedAt, scheduledMs, nowMs)) continue;
          const peer = link.didA === node.did ? link.didB : link.didB === node.did ? link.didA : undefined;
          if (peer) edges.push({ peerDid: peer, ref: link.attestationId });
        }
      }
      const cached = scope.repo(shillLinkageCacheRepo).get(node.did)?.data;
      if (cached) {
        for (const link of cached.attestations) {
          if (!link.dualSigned) continue;
          if (!isAttestationActiveForAuction(link.revokedAt, scheduledMs, nowMs)) continue;
          edges.push({ peerDid: link.peerDid, ref: link.attestationId });
        }
      }
      for (const e of edges) {
        const ref = node.firstRef ?? e.ref;
        if (e.peerDid === targetDid) return ref;
        if (!visited.has(e.peerDid)) {
          visited.add(e.peerDid);
          next.push({ did: e.peerDid, firstRef: ref });
        }
      }
    }
    frontier = next;
  }
  return undefined;
}

export interface ShillScoreInputData {
  readonly auctionId: string;
  readonly sellerId: string;
  readonly subjectId: string;
  readonly nowMs: number;
  readonly subjectWindowActivities: readonly ShillActivityData[];
  readonly auctionActivities: readonly ShillActivityData[];
  readonly distinctHostSellersLast30d: number;
  readonly subjectFirstBidAtMs?: number;
  readonly subjectDistinctSellersAllTime: number;
}

export interface ShillScoreBreakdown {
  readonly score: number;
  readonly flagged: boolean;
  readonly highPriority: boolean;
  readonly reasons: ShillHeuristicReason[];
  readonly featurePoints: Readonly<Record<ShillHeuristicReason, number>>;
}

/**
 * Pure deterministic scoring table `shill-v1` (PS-036-02, T05).
 * Reads only host-local auction bid/result activity events — zero PII/IP/device fingerprinting.
 */
export function computeShillScoreV1(input: ShillScoreInputData): ShillScoreBreakdown {
  const cutoffMs = input.nowMs - SHILL_WINDOW_MS;
  const damp = input.distinctHostSellersLast30d < SMALL_HOST_SELLER_THRESHOLD;
  const maybeDamp = (pts: number): number => (damp ? Math.floor(pts / 2) : pts);

  // Window W: subject's last 20 bids (including retractions) on this host within the last 30 days
  const subjectBidsIn30d = input.subjectWindowActivities
    .filter((a) => a.subjectId === input.subjectId && (a.kind === 'bid' || a.kind === 'retraction') && parseIso(a.at) >= cutoffMs)
    .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : b.seq - a.seq))
    .slice(0, SHILL_WINDOW_MAX_BIDS);

  // 1. concentration (cap 35, damped)
  let concentration = 0;
  if (subjectBidsIn30d.length >= 5) {
    const onSeller = subjectBidsIn30d.filter((a) => a.sellerId === input.sellerId).length;
    const share = onSeller / subjectBidsIn30d.length;
    if (share >= 0.9) concentration = maybeDamp(35);
    else if (share >= 0.6) concentration = maybeDamp(25);
  }

  // 2. alternation (cap 25): in auction A, S and one other bidder alternate as consecutive leader-changing entries >= 6 times in a row
  let alternation = 0;
  const leaderChanges = input.auctionActivities
    .filter((a) => a.auctionId === input.auctionId && a.kind === 'bid' && a.leaderChanged === true)
    .sort((a, b) => a.seq - b.seq);
  if (leaderChanges.length >= 6) {
    let run = 1;
    let partner: string | undefined;
    for (let i = 1; i < leaderChanges.length; i++) {
      const prev = leaderChanges[i - 1]!.subjectId;
      const curr = leaderChanges[i]!.subjectId;
      const involvesS = prev === input.subjectId || curr === input.subjectId;
      if (involvesS && prev !== curr) {
        const other = prev === input.subjectId ? curr : prev;
        if (partner === undefined || partner === other) {
          partner = other;
          run++;
          if (run >= 6) {
            alternation = 25;
            break;
          }
        } else {
          partner = other;
          run = 2;
        }
      } else {
        partner = undefined;
        run = 1;
      }
    }
  }

  // 3. probing (cap 30): in A within any 10 min window, S placed bids at exact minNextBid each followed by an auto entry for the leader
  let probing = 0;
  const auctionOrdered = [...input.auctionActivities]
    .filter((a) => a.auctionId === input.auctionId)
    .sort((a, b) => a.seq - b.seq);
  const probeTimes: number[] = [];
  for (let i = 0; i < auctionOrdered.length; i++) {
    const cur = auctionOrdered[i]!;
    if (cur.subjectId !== input.subjectId || cur.kind !== 'bid' || !cur.atMinNextBid) continue;
    const next = auctionOrdered[i + 1];
    const followedByAuto = cur.followedByAuto === true || (next !== undefined && next.kind === 'auto' && next.subjectId !== input.subjectId);
    if (followedByAuto) probeTimes.push(parseIso(cur.at));
  }
  let maxProbesIn10m = 0;
  for (let i = 0; i < probeTimes.length; i++) {
    let count = 0;
    for (let j = i; j < probeTimes.length; j++) {
      if (probeTimes[j]! - probeTimes[i]! <= PROBING_WINDOW_MS) count++;
      else break;
    }
    if (count > maxProbesIn10m) maxProbesIn10m = count;
  }
  if (maxProbesIn10m >= 5) probing = 30;
  else if (maxProbesIn10m >= 3) probing = 20;

  // 4. price_pump (cap 25, damped): on >= 3 of X's auctions closed in last 30d, S was the last bidder outbid before close and did not win
  let pricePump = 0;
  const closedBySeller = new Set(
    input.subjectWindowActivities
      .filter((a) => a.kind === 'closed' && a.sellerId === input.sellerId && parseIso(a.at) >= cutoffMs)
      .map((a) => a.auctionId),
  );
  const winnersByAuction = new Map<string, string>();
  for (const a of input.subjectWindowActivities) {
    if (a.kind === 'won' && a.winnerId) winnersByAuction.set(a.auctionId, a.winnerId);
  }
  let pumpCount = 0;
  for (const aId of closedBySeller) {
    if (winnersByAuction.get(aId) === input.subjectId) continue;
    const outbids = input.subjectWindowActivities
      .filter((a) => a.auctionId === aId && a.kind === 'outbid')
      .sort((a, b) => b.seq - a.seq);
    if (outbids[0]?.subjectId === input.subjectId) pumpCount++;
  }
  if (pumpCount >= 3) pricePump = maybeDamp(25);

  // 5. new_key (cap 10): S's first bid on this host is < 7d old and S bid on no seller other than X
  let newKey = 0;
  if (
    input.subjectFirstBidAtMs !== undefined &&
    input.nowMs - input.subjectFirstBidAtMs < NEW_KEY_WINDOW_MS &&
    input.subjectDistinctSellersAllTime <= 1 &&
    subjectBidsIn30d.some((b) => b.sellerId === input.sellerId)
  ) {
    newKey = 10;
  }

  // 6. never_wins (cap 10): S bid on >= 5 auctions closed in last 30d on this host and won none
  let neverWins = 0;
  const closedAll = new Set(
    input.subjectWindowActivities
      .filter((a) => a.kind === 'closed' && parseIso(a.at) >= cutoffMs)
      .map((a) => a.auctionId),
  );
  const subjectBidAuctionsClosed = new Set<string>();
  let subjectWins = 0;
  for (const b of subjectBidsIn30d) {
    if (closedAll.has(b.auctionId)) subjectBidAuctionsClosed.add(b.auctionId);
  }
  for (const aId of subjectBidAuctionsClosed) {
    if (winnersByAuction.get(aId) === input.subjectId) subjectWins++;
  }
  if (subjectBidAuctionsClosed.size >= 5 && subjectWins === 0) neverWins = 10;

  const featurePoints: Record<ShillHeuristicReason, number> = {
    concentration,
    alternation,
    probing,
    price_pump: pricePump,
    new_key: newKey,
    never_wins: neverWins,
  };
  const reasons = (Object.keys(featurePoints) as ShillHeuristicReason[]).filter((k) => featurePoints[k] > 0);
  const rawTotal = concentration + alternation + probing + pricePump + newKey + neverWins;
  const score = Math.min(SHILL_MAX_HEURISTIC_SCORE, rawTotal);

  return {
    score,
    flagged: score >= SHILL_FLAG_THRESHOLD,
    highPriority: score >= 85,
    reasons,
    featurePoints,
  };
}
