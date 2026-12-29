// F04.S01.M02 Bidding: deterministic proxy-v1 engine (PX1-PX5), hash-chained ledger, alias derivation, and state machine.
import { defineMachine, type ReadScope, type WriteScope } from '@classrup/kernel';
import { encodeBase64url, jcs, sha256, sha256Base64url } from '@classrup/security';
import { incrementForPrice, type IncrementTier } from '../reserve/index.ts';
import { BID_STATUSES, type BidKind, type BidStatus } from './constants.ts';
import { bidAliasSecretRepo, bidRepo, type BidData } from './schema.ts';

const ENCODER = new TextEncoder();
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export const bidMachine = defineMachine({
  initial: 'submitted' as BidStatus,
  terminal: ['lost', 'retracted', 'rejected', 'void', 'not_placed'] as const satisfies readonly BidStatus[],
  transitions: [
    { from: 'submitted', to: 'winning', on: 'lead' },
    { from: 'submitted', to: 'outbid', on: 'outbid' },
    { from: 'submitted', to: 'rejected', on: 'reject' },
    { from: 'submitted', to: 'not_placed', on: 'expire_unplaced' },
    { from: 'submitted', to: 'won', on: 'win' },
    { from: 'submitted', to: 'lost', on: 'lose' },
    { from: 'submitted', to: 'void', on: 'cancel' },
    { from: 'winning', to: 'outbid', on: 'outbid' },
    { from: 'winning', to: 'retracted', on: 'retract' },
    { from: 'winning', to: 'won', on: 'win' },
    { from: 'winning', to: 'lost', on: 'lose' },
    { from: 'winning', to: 'void', on: 'cancel' },
    { from: 'winning', to: 'host_silent', on: 'host_silent' },
    { from: 'outbid', to: 'winning', on: 'promote_leader' },
    { from: 'outbid', to: 'won', on: 'win' },
    { from: 'outbid', to: 'lost', on: 'lose' },
    { from: 'outbid', to: 'void', on: 'cancel' },
    { from: 'outbid', to: 'host_silent', on: 'host_silent' },
    { from: 'host_silent', to: 'won', on: 'win' },
    { from: 'host_silent', to: 'lost', on: 'lose' },
    { from: 'host_silent', to: 'void', on: 'cancel' },
    { from: 'won', to: 'void', on: 'void_result' },
  ],
});

/** Generates a 16-byte random base64url clientNonce for bid idempotency. */
export function generateClientNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return encodeBase64url(bytes);
}

/**
 * Derives a stable 6-character RFC 4648 base32 alias for a bidder within one auction using a per-auction host secret.
 * Unlinkable across different auctions without the per-auction secrets (T05, T19).
 */
export function computeBidAlias(auctionSecret: string, bidderId: string): string {
  const digest = sha256(ENCODER.encode(`${auctionSecret}\u0000${bidderId}`));
  let out = '';
  let bitBuf = 0;
  let bits = 0;
  for (let i = 0; i < digest.length && out.length < 6; i++) {
    bitBuf = (bitBuf << 8) | digest[i]!;
    bits += 8;
    while (bits >= 5 && out.length < 6) {
      bits -= 5;
      out += BASE32_ALPHABET[(bitBuf >>> bits) & 31]!;
    }
  }
  return out;
}

export function getOrCreateAuctionAliasSecret(tx: WriteScope, auctionId: string, nowIso: string): string {
  const repo = tx.repo(bidAliasSecretRepo);
  const existing = repo.get(auctionId);
  if (existing) return existing.data.secret;
  const raw = new Uint8Array(32);
  crypto.getRandomValues(raw);
  const secret = encodeBase64url(raw);
  repo.put(auctionId, { auctionId, secret, createdAt: nowIso }, { expectedRevision: 0 });
  return secret;
}

export const GENESIS_LEDGER_HASH = `sha256-${sha256Base64url(ENCODER.encode(jcs({ genesis: 'classrup.auctions.bid_ledger/v1' })))}`;

export interface LedgerHashInput {
  readonly seq: number;
  readonly auctionId: string;
  readonly bidCid: string;
  readonly alias: string;
  readonly kind: BidKind;
  readonly amount: { readonly amount: string; readonly currency: string } | null;
  readonly hostTime: string;
  readonly prevHash: string;
}

/**
 * Append-only ledger chain hash: `sha256-` over JCS of `{seq, auctionId, bidCid, alias, kind, amount, hostTime, prevHash}`.
 * Includes `bidCid` so held receipts bind the exact bidder-signed bid (PS-033-01.R04).
 */
export function computeLedgerEntryHash(entry: LedgerHashInput): string {
  const canonical = jcs({
    seq: entry.seq,
    auctionId: entry.auctionId,
    bidCid: entry.bidCid,
    alias: entry.alias,
    kind: entry.kind,
    amount: entry.amount,
    hostTime: entry.hostTime,
    prevHash: entry.prevHash,
  });
  return `sha256-${sha256Base64url(ENCODER.encode(canonical))}`;
}

export interface BidderProxyState {
  readonly bidderId: string;
  readonly alias: string;
  /** Highest accepted visible bid amount placed directly by this bidder. */
  readonly floorMinor: bigint;
  /** Effective maximum: max(floorMinor, latest maxAmount) per PX1. */
  readonly effectiveMaxMinor: bigint;
  /** Lowest ledger sequence at which this bidder achieved their current effectiveMaxMinor (tie-breaker PX2). */
  readonly firstAtMaxSeq: number;
  /** Latest bid record id of this bidder. */
  readonly latestBidId: string;
  readonly latestBidCid: string;
}

export interface ProxyResolutionResult {
  readonly leader?: BidderProxyState;
  readonly visiblePriceMinor?: bigint;
  readonly reserveMet: boolean;
}

/**
 * Deterministic `proxy-v1` rules PX1–PX4 (exact BigInt integer minor-unit arithmetic).
 *
 * - PX1: effectiveMax = max(floorMinor, maxAmount)
 * - PX2: leader = highest effectiveMax; ties broken by lowest `firstAtMaxSeq`
 * - PX3: price = max(leaderFloor, min(leaderMax, challengerMax + inc(challengerMax)))
 * - PX4: if reserveMinor exists and leaderMax >= reserveMinor > PX3 price,
 *        price = challenger ? min(leaderMax, max(reserveMinor, challengerMax + inc(challengerMax))) : reserveMinor
 */
export function resolveProxyV1(opts: {
  readonly bidders: readonly BidderProxyState[];
  readonly incrementTable: readonly IncrementTier[];
  readonly reserveMinor?: bigint;
}): ProxyResolutionResult {
  const { bidders, incrementTable, reserveMinor } = opts;
  if (bidders.length === 0) {
    return { reserveMet: reserveMinor === undefined };
  }

  // PX2: sort by effectiveMax desc, then firstAtMaxSeq asc (deterministic tie-breaker)
  const ranked = [...bidders].sort((a, b) => {
    if (b.effectiveMaxMinor !== a.effectiveMaxMinor) {
      return b.effectiveMaxMinor > a.effectiveMaxMinor ? 1 : -1;
    }
    return a.firstAtMaxSeq - b.firstAtMaxSeq;
  });

  const leader = ranked[0]!;
  const challenger = ranked[1];

  // PX3
  let price: bigint;
  if (!challenger) {
    price = leader.floorMinor;
  } else {
    const step = incrementForPrice(incrementTable, challenger.effectiveMaxMinor);
    const needed = challenger.effectiveMaxMinor + step;
    const capped = needed < leader.effectiveMaxMinor ? needed : leader.effectiveMaxMinor;
    price = capped > leader.floorMinor ? capped : leader.floorMinor;
  }

  // PX4 (reserve rule)
  if (reserveMinor !== undefined && leader.effectiveMaxMinor >= reserveMinor && reserveMinor > price) {
    if (!challenger) {
      price = reserveMinor;
    } else {
      const step = incrementForPrice(incrementTable, challenger.effectiveMaxMinor);
      const needed = challenger.effectiveMaxMinor + step;
      const lifted = reserveMinor > needed ? reserveMinor : needed;
      price = lifted < leader.effectiveMaxMinor ? lifted : leader.effectiveMaxMinor;
    }
  }

  const reserveMet = reserveMinor === undefined || price >= reserveMinor;
  return { leader, visiblePriceMinor: price, reserveMet };
}

/** Loads all bid records for an auction sorted by ledger sequence ascending (unsequenced rows last). */
export function loadAuctionBidRecords(scope: ReadScope, auctionId: string) {
  const out: { id: string; revision: number; data: BidData }[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = scope.repo(bidRepo).query({
      where: { auction: auctionId },
      limit: 500,
      ...(cursor ? { cursor } : {}),
    });
    if (!page.ok) break;
    for (const item of page.value.items) out.push(item);
    if (!page.value.nextCursor) break;
    cursor = page.value.nextCursor;
  }
  out.sort((a, b) => {
    const sa = a.data.seq ?? Number.MAX_SAFE_INTEGER;
    const sb = b.data.seq ?? Number.MAX_SAFE_INTEGER;
    if (sa !== sb) return sa - sb;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return out;
}

/** Extracts sequenced ledger entries (seq >= 1) in strict sequence order. */
export function loadLedgerEntries(scope: ReadScope, auctionId: string): readonly BidData[] {
  return loadAuctionBidRecords(scope, auctionId)
    .map((r) => r.data)
    .filter((b) => b.seq !== undefined);
}

/**
 * Reconstructs active bidder proxy states from all stored bid records of an auction,
 * excluding any bidder who has retracted (PX5 retraction excludes all amounts and max of the retracting bidder).
 */
export function buildActiveBidderStates(
  records: readonly { readonly data: BidData }[],
  excludedBidders: ReadonlySet<string> = new Set(),
): Map<string, BidderProxyState> {
  const retracted = new Set<string>(excludedBidders);
  for (const r of records) {
    if (r.data.kind === 'retraction' || r.data.status === 'retracted') {
      retracted.add(r.data.bidderId);
    }
  }

  const states = new Map<string, BidderProxyState>();
  let orderCounter = 0;
  for (const r of records) {
    const d = r.data;
    if (d.kind === 'auto' || d.kind === 'retraction') continue;
    if (d.status === 'rejected' || d.status === 'not_placed' || d.status === 'retracted') continue;
    if (retracted.has(d.bidderId)) continue;
    orderCounter++;
    const seqOrder = d.seq ?? orderCounter * 1_000_000;
    const visMinor = d.amount ? BigInt(d.amount.amount) : 0n;
    const maxMinor = d.maxAmount ? BigInt(d.maxAmount.amount) : visMinor;
    const eff = maxMinor > visMinor ? maxMinor : visMinor;

    const prev = states.get(d.bidderId);
    if (!prev) {
      states.set(d.bidderId, {
        bidderId: d.bidderId,
        alias: d.alias,
        floorMinor: visMinor,
        effectiveMaxMinor: eff,
        firstAtMaxSeq: seqOrder,
        latestBidId: d.id,
        latestBidCid: d.bidCid,
      });
    } else {
      const nextFloor = visMinor > prev.floorMinor ? visMinor : prev.floorMinor;
      const nextMax = eff > prev.effectiveMaxMinor ? eff : prev.effectiveMaxMinor;
      const nextFirstAtMax = eff > prev.effectiveMaxMinor ? seqOrder : prev.firstAtMaxSeq;
      states.set(d.bidderId, {
        bidderId: d.bidderId,
        alias: d.alias,
        floorMinor: nextFloor,
        effectiveMaxMinor: nextMax,
        firstAtMaxSeq: nextFirstAtMax,
        latestBidId: d.id,
        latestBidCid: d.bidCid,
      });
    }
  }
  return states;
}

/**
 * Verifies an append-only hash-chained bid ledger against its consecutive sequences, chain hashes,
 * and a caller's own held receipts (`scope: 'own_receipts_only'`).
 */
export function verifyBidLedgerChain(
  ledger: readonly BidData[],
  ownReceipts: readonly BidData[],
): { readonly consistentWithReceipts: boolean; readonly firstBrokenSeq?: number; readonly receiptsChecked: number } {
  const sorted = [...ledger].filter((e) => e.seq !== undefined).sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  const bySeq = new Map<number, BidData>();
  let expectedPrev = GENESIS_LEDGER_HASH;

  for (let i = 0; i < sorted.length; i++) {
    const entry = sorted[i]!;
    const expectedSeq = i + 1;
    if (entry.seq !== expectedSeq) {
      return { consistentWithReceipts: false, firstBrokenSeq: expectedSeq, receiptsChecked: ownReceipts.length };
    }
    if (!entry.hostTime || !entry.hash || !entry.prevHash || entry.prevHash !== expectedPrev) {
      return { consistentWithReceipts: false, firstBrokenSeq: expectedSeq, receiptsChecked: ownReceipts.length };
    }
    const recomputed = computeLedgerEntryHash({
      seq: entry.seq,
      auctionId: entry.auctionId,
      bidCid: entry.bidCid,
      alias: entry.alias,
      kind: entry.kind,
      amount: entry.amount ?? null,
      hostTime: entry.hostTime,
      prevHash: entry.prevHash,
    });
    if (recomputed !== entry.hash) {
      return { consistentWithReceipts: false, firstBrokenSeq: expectedSeq, receiptsChecked: ownReceipts.length };
    }
    expectedPrev = entry.hash;
    bySeq.set(entry.seq, entry);
  }

  let checked = 0;
  for (const r of ownReceipts) {
    if (r.seq === undefined) continue;
    checked++;
    const match = bySeq.get(r.seq);
    if (!match || match.bidCid !== r.bidCid || match.hash !== r.hash || match.amount?.amount !== r.amount?.amount) {
      return { consistentWithReceipts: false, firstBrokenSeq: r.seq, receiptsChecked: checked };
    }
  }

  return { consistentWithReceipts: true, receiptsChecked: checked };
}
