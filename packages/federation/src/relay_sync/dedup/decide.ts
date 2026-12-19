import {
  appError,
  err,
  ok,
  type AppError,
  type Counter,
  type Gauge,
  type Logger,
  type MetricsRegistry,
  type Result,
} from '@classrup/kernel';
import type { VerifiedEnvelope } from '../../envelope.ts';
import {
  verifyProtocolEnvelope,
  type ProtocolEnvelope,
} from '../../protocol/signatures/index.ts';
import {
  BUFFER_OCCUPANCY_ALERT_RATIO,
  FRESH_AUTHOR_AGE_MS,
  FRESH_AUTHOR_MIN_ACCEPTED,
  GAP_BUFFER_WINDOW_MS,
  MAX_BUFFERED_PER_FRESH_AUTHOR,
  MAX_BUFFERED_PER_HISTORY_AUTHOR,
  MAX_BUFFERED_PER_SOURCE,
  MAX_BUFFERED_PER_TENANT,
  MAX_FRESH_SHARE_PER_TENANT,
  MAX_GAP_AHEAD,
} from './constants.ts';
import { dedupErr } from './errors.ts';

const VERIFIED_CHAIN_BRAND = Symbol('classrup.federation.verifiedChainEnvelope');

export type VerifiedChainEnvelope = ProtocolEnvelope & {
  readonly [VERIFIED_CHAIN_BRAND]: true;
};

export type DedupVerifiedEnvelope = VerifiedEnvelope | VerifiedChainEnvelope;

export function verifyChainEnvelope(
  envelope: ProtocolEnvelope | string,
  options?: Parameters<typeof verifyProtocolEnvelope>[1],
): Result<VerifiedChainEnvelope, AppError> {
  const verified = verifyProtocolEnvelope(envelope, options);
  if (!verified.ok) return verified;

  const parsed: ProtocolEnvelope =
    typeof envelope === 'string' ? (JSON.parse(envelope) as ProtocolEnvelope) : envelope;
  return ok(
    Object.freeze({
      ...parsed,
      [VERIFIED_CHAIN_BRAND]: true as const,
    }),
  );
}

export interface ChainKey {
  readonly author: string;
  readonly signerKey: string;
  readonly stream: string;
}

export interface ChainHead {
  readonly seq: number;
  readonly cid: string;
}

export interface ContinuityStub {
  readonly cid: string;
  readonly seq: number;
  readonly prev: string | null;
}

export interface BufferedEnvelopeEntry {
  readonly id: string;
  readonly cid: string;
  readonly author: string;
  readonly signerKey: string;
  readonly stream: string;
  readonly seq: number;
  readonly prev: string | null;
  readonly source: string;
  readonly isFreshAuthor: boolean;
  readonly receivedAtMs: number;
  readonly bufferedUntilMs: number;
  readonly heldOnFork?: boolean;
  readonly envelope?: DedupVerifiedEnvelope;
}

export interface ChainView {
  readonly head: ChainHead | null;
  readonly knownCids: ReadonlySet<string> | readonly string[];
  readonly neighbours?: ReadonlyMap<number, ContinuityStub> | Readonly<Record<number, ContinuityStub>>;
  readonly openForks?: {
    readonly cids: ReadonlySet<string> | readonly string[];
    readonly conflictSeqs?: ReadonlySet<number> | readonly number[];
  };
  readonly authorAnchoredAtMs?: number;
  readonly authorAcceptedCount?: number;
  readonly bufferedEntries?: readonly BufferedEnvelopeEntry[];
}

export interface DecideContext {
  readonly source: string;
  readonly nowMs: number;
  readonly tenantId?: string;
  readonly metrics?: MetricsRegistry;
  readonly logger?: Logger;
}

export type DedupDecision =
  | { readonly kind: 'duplicate'; readonly cid: string }
  | { readonly kind: 'held_on_fork'; readonly cid: string; readonly prev: string | null; readonly seq: number }
  | {
      readonly kind: 'fork';
      readonly reason: 'seq_collision' | 'prev_mismatch';
      readonly conflictSeq: number;
      readonly existingCid: string;
      readonly incomingCid: string;
      readonly expectedPrev?: string | null;
      readonly actualPrev?: string | null;
    }
  | { readonly kind: 'anchor'; readonly cid: string; readonly seq: number; readonly head: ChainHead }
  | { readonly kind: 'next'; readonly cid: string; readonly seq: number; readonly head: ChainHead }
  | {
      readonly kind: 'backfill';
      readonly cid: string;
      readonly seq: number;
      readonly prev: string | null;
      readonly neighboursChecked: readonly number[];
    }
  | {
      readonly kind: 'reanchor';
      readonly reason: 'FEDERATION_GAP_TOO_LARGE';
      readonly cid: string;
      readonly seq: number;
      readonly missing: readonly [number, number];
    }
  | {
      readonly kind: 'buffer';
      readonly cid: string;
      readonly seq: number;
      readonly missing: readonly [number, number];
      readonly until: string;
      readonly bufferedUntilMs: number;
      readonly evictIds: readonly string[];
    };

export interface MonotonicClock {
  nowMs(): number;
  advance(observedWallNowMs: number): number;
}

export function createMonotonicClock(initialMs: number): MonotonicClock {
  let highWaterMs = initialMs;
  return {
    nowMs: () => highWaterMs,
    advance: (observedWallNowMs: number) => {
      if (Number.isFinite(observedWallNowMs) && observedWallNowMs > highWaterMs) {
        highWaterMs = observedWallNowMs;
      }
      return highWaterMs;
    },
  };
}

interface MetricHandles {
  readonly decisions: Counter;
  readonly bufferSize: Gauge;
  readonly bufferAgeMs: Gauge;
  readonly evictions: Counter;
}

const REGISTRY_CACHE = new WeakMap<MetricsRegistry, MetricHandles>();

function getMetrics(registry: MetricsRegistry): MetricHandles {
  const cached = REGISTRY_CACHE.get(registry);
  if (cached) return cached;
  const handles: MetricHandles = {
    decisions: registry.counter({
      name: 'classrup_federation_dedup_decisions_total',
      help: 'Total federation deduplication and gap decisions by outcome',
      labels: ['outcome', 'tenant'],
    }),
    bufferSize: registry.gauge({
      name: 'classrup_federation_gap_buffer_size',
      help: 'Current number of buffered gap envelopes',
      labels: ['tenant'],
    }),
    bufferAgeMs: registry.gauge({
      name: 'classrup_federation_gap_buffer_age_ms',
      help: 'Maximum observed age of buffered gap entries in milliseconds',
      labels: ['tenant'],
    }),
    evictions: registry.counter({
      name: 'classrup_federation_gap_buffer_evictions_total',
      help: 'Total gap buffer evictions due to source or tenant caps',
      labels: ['outcome', 'tenant'],
    }),
  };
  REGISTRY_CACHE.set(registry, handles);
  return handles;
}

function setContains<T>(col: ReadonlySet<T> | readonly T[] | undefined, value: T): boolean {
  if (!col) return false;
  return col instanceof Set ? col.has(value) : (col as readonly T[]).includes(value);
}

function getNeighbour(
  neighbours: ChainView['neighbours'],
  seq: number,
): ContinuityStub | undefined {
  if (!neighbours) return undefined;
  if (neighbours instanceof Map) return neighbours.get(seq);
  return (neighbours as Readonly<Record<number, ContinuityStub>>)[seq];
}

function validateEnvelopeChainMeta(
  env: DedupVerifiedEnvelope,
  source: string,
  nowMs: number,
): Result<ChainKey, AppError> {
  const fields: { path: string; code: string }[] = [];
  if (typeof env.cid !== 'string' || env.cid.length === 0) {
    fields.push({ path: 'cid', code: 'required' });
  }
  if (typeof env.author !== 'string' || env.author.length === 0) {
    fields.push({ path: 'author', code: 'required' });
  }
  const signerKey = env.ext?.['signerKey'];
  if (typeof signerKey !== 'string' || signerKey.length === 0) {
    fields.push({ path: 'ext.signerKey', code: 'required' });
  }
  const stream = env.ext?.['stream'];
  if (typeof stream !== 'string' || stream.length === 0) {
    fields.push({ path: 'ext.stream', code: 'required' });
  }
  if (!Number.isSafeInteger(env.seq) || env.seq < 1) {
    fields.push({ path: 'seq', code: 'invalid_seq' });
  } else if (env.seq === 1 && env.prev !== null) {
    fields.push({ path: 'prev', code: 'seq_1_must_have_null_prev' });
  } else if (env.seq > 1 && (typeof env.prev !== 'string' || env.prev.length === 0)) {
    fields.push({ path: 'prev', code: 'prev_required_after_seq_1' });
  }
  if (typeof source !== 'string' || source.trim().length === 0) {
    fields.push({ path: 'source', code: 'required' });
  }
  if (!Number.isFinite(nowMs)) {
    fields.push({ path: 'nowMs', code: 'invalid_timestamp' });
  }
  if (fields.length > 0) {
    return err(appError('VALIDATION_FAILED', { fields }));
  }
  return ok({
    author: env.author,
    signerKey: signerKey as string,
    stream: stream as string,
  });
}

export interface EvictOptions {
  readonly targetTenantCount?: number;
  readonly targetFreshCount?: number;
  readonly maxPerSource?: number;
  readonly onlyOffending?: boolean;
}

export function evict(
  entries: readonly BufferedEnvelopeEntry[],
  options: EvictOptions = {},
): readonly BufferedEnvelopeEntry[] {
  const targetTenant = options.targetTenantCount ?? MAX_BUFFERED_PER_TENANT;
  const targetFresh = options.targetFreshCount ?? MAX_FRESH_SHARE_PER_TENANT;
  const maxPerSource = options.maxPerSource ?? MAX_BUFFERED_PER_SOURCE;
  const onlyOffending = options.onlyOffending ?? true;

  const sourceCounts = new Map<string, number>();
  let total = entries.length;
  let freshCount = 0;

  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i]!;
    sourceCounts.set(e.source, (sourceCounts.get(e.source) ?? 0) + 1);
    if (e.isFreshAuthor) freshCount += 1;
  }

  let hasOffending = false;
  for (const cnt of sourceCounts.values()) {
    if (cnt > maxPerSource) {
      hasOffending = true;
      break;
    }
  }
  if (onlyOffending && !hasOffending) {
    return Object.freeze([]);
  }

  const candidatePool = onlyOffending
    ? entries.filter((e) => (sourceCounts.get(e.source) ?? 0) > maxPerSource)
    : entries;

  const evictedIds = new Set<string>();
  const evictedList: BufferedEnvelopeEntry[] = [];

  const needsEviction = () => {
    if (total > targetTenant || freshCount > targetFresh) return true;
    for (const cnt of sourceCounts.values()) {
      if (cnt > maxPerSource) return true;
    }
    return false;
  };

  while (needsEviction() && evictedList.length < candidatePool.length) {
    let best: BufferedEnvelopeEntry | undefined;
    let bestOverCap = -1;
    let bestSourceCount = -1;

    for (let i = 0; i < candidatePool.length; i += 1) {
      const candidate = candidatePool[i]!;
      if (evictedIds.has(candidate.id)) continue;
      const sc = sourceCounts.get(candidate.source) ?? 0;
      if (onlyOffending && sc <= maxPerSource) continue;
      if (!onlyOffending && total <= targetTenant && freshCount > targetFresh && !candidate.isFreshAuthor && sc <= maxPerSource) {
        continue;
      }
      const overCap = Math.max(0, sc - maxPerSource);
      if (
        !best ||
        overCap > bestOverCap ||
        (overCap === bestOverCap && sc > bestSourceCount) ||
        (overCap === bestOverCap &&
          sc === bestSourceCount &&
          (candidate.receivedAtMs < best.receivedAtMs ||
            (candidate.receivedAtMs === best.receivedAtMs && candidate.id < best.id)))
      ) {
        best = candidate;
        bestOverCap = overCap;
        bestSourceCount = sc;
      }
    }

    if (!best) break;
    evictedIds.add(best.id);
    evictedList.push(best);
    total -= 1;
    if (best.isFreshAuthor) freshCount -= 1;
    sourceCounts.set(best.source, (sourceCounts.get(best.source) ?? 1) - 1);
  }

  return Object.freeze(evictedList);
}

function recordObservability(
  context: DecideContext,
  decision: DedupDecision,
  author: string,
  bufferCount: number,
  evictCount: number,
  evictOutcome?: 'source_cap' | 'fresh_share',
  maxBufferAgeMs?: number,
): void {
  const tenantLabel = context.tenantId ?? 'default';
  if (context.metrics) {
    const m = getMetrics(context.metrics);
    m.decisions.inc({ outcome: decision.kind, tenant: tenantLabel });
    m.bufferSize.set({ tenant: tenantLabel }, bufferCount);
    if (maxBufferAgeMs !== undefined) {
      m.bufferAgeMs.set({ tenant: tenantLabel }, maxBufferAgeMs);
    }
    if (evictCount > 0) {
      m.evictions.inc({ outcome: evictOutcome ?? 'source_cap', tenant: tenantLabel }, evictCount);
    }
  }
  if (context.logger) {
    context.logger.debug('federation.dedup.decision', {
      outcome: decision.kind,
      authorPrefix: author.slice(0, 16),
      source: context.source,
    });
    if (bufferCount >= MAX_BUFFERED_PER_TENANT * BUFFER_OCCUPANCY_ALERT_RATIO) {
      context.logger.warn('federation.gap_buffer.high_occupancy', {
        occupancy: bufferCount,
        capacity: MAX_BUFFERED_PER_TENANT,
      });
    }
  }
}

function isHeldOnOpenFork(prev: string | null, chain: ChainView): boolean {
  if (prev === null) return false;
  const openCids = chain.openForks?.cids;
  if (setContains(openCids, prev)) return true;

  const buffered = chain.bufferedEntries;
  if (!buffered || buffered.length === 0) return false;
  if (!chain.openForks && chain.head && prev === chain.head.cid) return false;

  let firstMatch: BufferedEnvelopeEntry | undefined;
  for (let i = 0; i < buffered.length; i += 1) {
    if (buffered[i]!.cid === prev) {
      firstMatch = buffered[i];
      break;
    }
  }
  if (!firstMatch) return false;
  if (firstMatch.heldOnFork === true) return true;

  let cursor = firstMatch.prev;
  if (cursor === null) return false;
  if (setContains(openCids, cursor)) return true;

  const byCid = new Map<string, BufferedEnvelopeEntry>();
  for (let i = 0; i < buffered.length; i += 1) {
    byCid.set(buffered[i]!.cid, buffered[i]!);
  }
  const visited = new Set<string>([prev]);
  while (cursor !== null && !visited.has(cursor)) {
    if (setContains(openCids, cursor)) return true;
    visited.add(cursor);
    const node = byCid.get(cursor);
    if (!node) return false;
    if (node.heldOnFork === true) return true;
    cursor = node.prev;
  }
  return false;
}

export function decide(
  envelope: DedupVerifiedEnvelope,
  chain: ChainView,
  context: DecideContext,
): Result<DedupDecision, AppError> {
  // Note V01: Never read or inspect `envelope.payload`!
  const metaCheck = validateEnvelopeChainMeta(envelope, context.source, context.nowMs);
  if (!metaCheck.ok) return metaCheck;

  const cid = envelope.cid;
  const seq = envelope.seq;
  const prev = envelope.prev;
  const author = envelope.author;

  // 1. duplicate
  if (setContains(chain.knownCids, cid)) {
    const decision: DedupDecision = { kind: 'duplicate', cid };
    recordObservability(context, decision, author, chain.bufferedEntries?.length ?? 0, 0);
    return ok(decision);
  }

  // 2. held_on_fork (chaining directly or transitively from an open fork candidate)
  if (isHeldOnOpenFork(prev, chain)) {
    const decision: DedupDecision = { kind: 'held_on_fork', cid, prev, seq };
    recordObservability(context, decision, author, chain.bufferedEntries?.length ?? 0, 0);
    return ok(decision);
  }

  // 3. fork (collision at same seq, open conflict seq, or prev contradiction against known head / neighbours)
  const existingAtSeq =
    getNeighbour(chain.neighbours, seq) ??
    (chain.head && chain.head.seq === seq ? { seq: chain.head.seq, cid: chain.head.cid, prev: null } : undefined);
  if (existingAtSeq && existingAtSeq.cid !== cid) {
    const decision: DedupDecision = {
      kind: 'fork',
      reason: 'seq_collision',
      conflictSeq: seq,
      existingCid: existingAtSeq.cid,
      incomingCid: cid,
    };
    recordObservability(context, decision, author, chain.bufferedEntries?.length ?? 0, 0);
    return ok(decision);
  }

  if (setContains(chain.openForks?.conflictSeqs, seq)) {
    const existingFromBuf = chain.bufferedEntries?.find((e) => e.seq === seq && e.cid !== cid)?.cid;
    let firstOpenCid: string | undefined;
    if (chain.openForks?.cids instanceof Set) {
      firstOpenCid = chain.openForks.cids.values().next().value as string | undefined;
    } else if (Array.isArray(chain.openForks?.cids)) {
      firstOpenCid = chain.openForks.cids[0];
    }
    const decision: DedupDecision = {
      kind: 'fork',
      reason: 'seq_collision',
      conflictSeq: seq,
      existingCid: existingFromBuf ?? firstOpenCid ?? 'open_fork',
      incomingCid: cid,
    };
    recordObservability(context, decision, author, chain.bufferedEntries?.length ?? 0, 0);
    return ok(decision);
  }

  const prevNeighbour =
    seq > 1
      ? (getNeighbour(chain.neighbours, seq - 1) ??
        (chain.head && chain.head.seq === seq - 1 ? { seq: chain.head.seq, cid: chain.head.cid, prev: null } : undefined))
      : undefined;
  if (prevNeighbour && prevNeighbour.cid !== prev) {
    const decision: DedupDecision = {
      kind: 'fork',
      reason: 'prev_mismatch',
      conflictSeq: seq,
      existingCid: prevNeighbour.cid,
      incomingCid: cid,
      expectedPrev: prevNeighbour.cid,
      actualPrev: prev,
    };
    recordObservability(context, decision, author, chain.bufferedEntries?.length ?? 0, 0);
    return ok(decision);
  }

  const nextNeighbour =
    getNeighbour(chain.neighbours, seq + 1) ??
    (chain.head && chain.head.seq === seq + 1 && 'prev' in chain.head
      ? (chain.head as unknown as ContinuityStub)
      : undefined);
  if (nextNeighbour && nextNeighbour.prev !== cid) {
    const decision: DedupDecision = {
      kind: 'fork',
      reason: 'prev_mismatch',
      conflictSeq: seq + 1,
      existingCid: nextNeighbour.cid,
      incomingCid: cid,
      expectedPrev: nextNeighbour.prev,
      actualPrev: cid,
    };
    recordObservability(context, decision, author, chain.bufferedEntries?.length ?? 0, 0);
    return ok(decision);
  }

  // 4. anchor (no head yet)
  if (chain.head === null) {
    const decision: DedupDecision = {
      kind: 'anchor',
      cid,
      seq,
      head: { seq, cid },
    };
    recordObservability(context, decision, author, chain.bufferedEntries?.length ?? 0, 0);
    return ok(decision);
  }

  // 5. next (contiguous head.seq + 1)
  if (seq === chain.head.seq + 1) {
    const decision: DedupDecision = {
      kind: 'next',
      cid,
      seq,
      head: { seq, cid },
    };
    recordObservability(context, decision, author, chain.bufferedEntries?.length ?? 0, 0);
    return ok(decision);
  }

  // 6. backfill (seq < head.seq)
  if (seq < chain.head.seq) {
    const neighboursChecked: number[] = [];
    if (prevNeighbour) neighboursChecked.push(seq - 1);
    if (nextNeighbour) neighboursChecked.push(seq + 1);
    const decision: DedupDecision = {
      kind: 'backfill',
      cid,
      seq,
      prev,
      neighboursChecked: Object.freeze(neighboursChecked),
    };
    recordObservability(context, decision, author, chain.bufferedEntries?.length ?? 0, 0);
    return ok(decision);
  }

  // 7. reanchor vs buffer (seq > head.seq + 1)
  const gap = seq - chain.head.seq - 1;
  const missing: readonly [number, number] = [chain.head.seq + 1, seq - 1];
  if (gap > MAX_GAP_AHEAD) {
    const decision: DedupDecision = {
      kind: 'reanchor',
      reason: 'FEDERATION_GAP_TOO_LARGE',
      cid,
      seq,
      missing,
    };
    recordObservability(context, decision, author, chain.bufferedEntries?.length ?? 0, 0);
    return ok(decision);
  }

  // 8. buffer capacity checks + offending-source-first eviction
  const pooled = chain.bufferedEntries ?? [];
  const isFreshAuthor =
    chain.authorAnchoredAtMs === undefined ||
    (context.nowMs - chain.authorAnchoredAtMs < FRESH_AUTHOR_AGE_MS &&
      (chain.authorAcceptedCount ?? 0) < FRESH_AUTHOR_MIN_ACCEPTED);
  const authorLimit = isFreshAuthor ? MAX_BUFFERED_PER_FRESH_AUTHOR : MAX_BUFFERED_PER_HISTORY_AUTHOR;

  let authorCount = 0;
  let sourceCount = 0;
  let freshCount = 0;
  for (const entry of pooled) {
    if (entry.author === author) authorCount += 1;
    if (entry.source === context.source) sourceCount += 1;
    if (entry.isFreshAuthor) freshCount += 1;
  }

  if (authorCount >= authorLimit) {
    return dedupErr('FEDERATION_BUFFER_FULL', { reason: 'author_cap', cap: authorLimit });
  }
  if (sourceCount >= MAX_BUFFERED_PER_SOURCE) {
    return dedupErr('FEDERATION_BUFFER_FULL', { reason: 'source_cap', cap: MAX_BUFFERED_PER_SOURCE });
  }

  let evictIds: string[] = [];
  let evictOutcome: 'source_cap' | 'fresh_share' | undefined;
  if (pooled.length >= MAX_BUFFERED_PER_TENANT || (isFreshAuthor && freshCount >= MAX_FRESH_SHARE_PER_TENANT)) {
    const candidateEvictions = evict(pooled, {
      targetTenantCount: MAX_BUFFERED_PER_TENANT - 1,
      targetFreshCount: isFreshAuthor ? MAX_FRESH_SHARE_PER_TENANT - 1 : MAX_FRESH_SHARE_PER_TENANT,
      maxPerSource: MAX_BUFFERED_PER_SOURCE,
      onlyOffending: true,
    });
    const surviving = pooled.length - candidateEvictions.length;
    let evictedFresh = 0;
    for (let i = 0; i < candidateEvictions.length; i += 1) {
      if (candidateEvictions[i]!.isFreshAuthor) evictedFresh += 1;
    }
    const survivingFresh = freshCount - evictedFresh;
    if (
      candidateEvictions.length === 0 ||
      surviving >= MAX_BUFFERED_PER_TENANT ||
      (isFreshAuthor && survivingFresh >= MAX_FRESH_SHARE_PER_TENANT)
    ) {
      return dedupErr('FEDERATION_BUFFER_FULL', {
        reason: isFreshAuthor && survivingFresh >= MAX_FRESH_SHARE_PER_TENANT ? 'fresh_share_cap' : 'tenant_cap',
        cap: MAX_BUFFERED_PER_TENANT,
      });
    }
    evictIds = candidateEvictions.map((e) => e.id);
    evictOutcome =
      pooled.length < MAX_BUFFERED_PER_TENANT && isFreshAuthor && freshCount >= MAX_FRESH_SHARE_PER_TENANT
        ? 'fresh_share'
        : 'source_cap';
  }

  let maxBufferAgeMs: number | undefined;
  if (context.metrics) {
    const evictedSet = evictIds.length > 0 ? new Set(evictIds) : undefined;
    let mx = 0;
    for (let i = 0; i < pooled.length; i += 1) {
      const e = pooled[i]!;
      if (evictedSet?.has(e.id)) continue;
      const age = context.nowMs - e.receivedAtMs;
      if (age > mx) mx = age;
    }
    maxBufferAgeMs = mx;
  }

  const bufferedUntilMs = context.nowMs + GAP_BUFFER_WINDOW_MS;
  const projectedCount = pooled.length - evictIds.length + 1;
  const decision: DedupDecision = {
    kind: 'buffer',
    cid,
    seq,
    missing,
    until: new Date(bufferedUntilMs).toISOString(),
    bufferedUntilMs,
    evictIds: Object.freeze(evictIds),
  };
  recordObservability(context, decision, author, projectedCount, evictIds.length, evictOutcome, maxBufferAgeMs);
  return ok(decision);
}

export interface DrainForkNotice {
  readonly seq: number;
  readonly cid: string;
  readonly existingCid?: string;
  readonly expectedPrev?: string | null;
  readonly actualPrev?: string | null;
  readonly reason: 'seq_collision' | 'prev_mismatch';
}

export interface DrainResult {
  readonly accepted: readonly BufferedEnvelopeEntry[];
  readonly skippedDuplicates: readonly BufferedEnvelopeEntry[];
  readonly forks: readonly DrainForkNotice[];
  readonly remaining: readonly BufferedEnvelopeEntry[];
  readonly head: ChainHead;
}

export function drain(
  buffered: readonly BufferedEnvelopeEntry[],
  initialHead: ChainHead,
): DrainResult {
  const sorted = [...buffered].sort((a, b) => (a.seq !== b.seq ? a.seq - b.seq : a.cid.localeCompare(b.cid)));

  // Group by seq to detect duplicate-seq collisions within the buffer itself
  const bySeq = new Map<number, BufferedEnvelopeEntry[]>();
  for (const item of sorted) {
    const list = bySeq.get(item.seq);
    if (list) list.push(item);
    else bySeq.set(item.seq, [item]);
  }

  let head: ChainHead = { ...initialHead };
  const accepted: BufferedEnvelopeEntry[] = [];
  const skippedDuplicates: BufferedEnvelopeEntry[] = [];
  const forks: DrainForkNotice[] = [];
  const remaining: BufferedEnvelopeEntry[] = [];
  const consumedIds = new Set<string>();

  const seqKeys = [...bySeq.keys()].sort((a, b) => a - b);
  for (const seq of seqKeys) {
    const group = bySeq.get(seq)!;
    if (seq <= head.seq) {
      for (const entry of group) {
        if (seq === head.seq && entry.cid === head.cid) {
          skippedDuplicates.push(entry);
        } else if (seq === head.seq) {
          forks.push({
            seq,
            cid: entry.cid,
            existingCid: head.cid,
            reason: 'seq_collision',
          });
        } else {
          // Lower seq entries below head belong to backfill paths, skip if duplicate else keep in remaining
          remaining.push(entry);
        }
        consumedIds.add(entry.id);
      }
      continue;
    }

    if (seq !== head.seq + 1) {
      // Gap encountered; keep this and all higher seq entries remaining in ascending order
      break;
    }

    if (group.length > 1) {
      const uniqueCids = new Set(group.map((g) => g.cid));
      if (uniqueCids.size > 1) {
        const first = group[0]!;
        const second = group.find((g) => g.cid !== first.cid)!;
        forks.push({
          seq,
          cid: second.cid,
          existingCid: first.cid,
          reason: 'seq_collision',
        });
        break;
      }
      // Identical CID duplicated in buffer: accept first, skip remaining duplicates
      const [first, ...dups] = group;
      if (first!.prev !== head.cid) {
        forks.push({
          seq,
          cid: first!.cid,
          expectedPrev: head.cid,
          actualPrev: first!.prev,
          reason: 'prev_mismatch',
        });
        break;
      }
      accepted.push(first!);
      head = { seq: first!.seq, cid: first!.cid };
      consumedIds.add(first!.id);
      for (const d of dups) {
        skippedDuplicates.push(d);
        consumedIds.add(d.id);
      }
      continue;
    }

    const candidate = group[0]!;
    if (candidate.prev !== head.cid) {
      forks.push({
        seq,
        cid: candidate.cid,
        expectedPrev: head.cid,
        actualPrev: candidate.prev,
        reason: 'prev_mismatch',
      });
      // Do not consume candidate or subsequent entries after fork; leave remaining untouched except this fork stopped drain
      consumedIds.add(candidate.id);
      break;
    }

    accepted.push(candidate);
    head = { seq: candidate.seq, cid: candidate.cid };
    consumedIds.add(candidate.id);
  }

  for (const item of sorted) {
    if (!consumedIds.has(item.id) && !remaining.some((r) => r.id === item.id)) {
      remaining.push(item);
    }
  }

  return {
    accepted: Object.freeze(accepted),
    skippedDuplicates: Object.freeze(skippedDuplicates),
    forks: Object.freeze(forks),
    remaining: Object.freeze(remaining),
    head,
  };
}

export function planMissingRanges(headSeq: number, knownOrPresentSeqs: readonly number[]): readonly (readonly [number, number])[] {
  const present = new Set<number>(knownOrPresentSeqs);
  let maxSeq = headSeq;
  for (const s of present) {
    if (s > maxSeq) maxSeq = s;
  }
  const ranges: Array<readonly [number, number]> = [];
  let gapStart: number | null = null;
  for (let s = headSeq + 1; s <= maxSeq; s += 1) {
    if (!present.has(s)) {
      if (gapStart === null) gapStart = s;
    } else if (gapStart !== null) {
      ranges.push([gapStart, s - 1]);
      gapStart = null;
    }
  }
  return Object.freeze(ranges);
}

export interface ExpiredChainFetch {
  readonly chain: ChainKey;
  readonly headSeq: number;
  readonly missing: readonly (readonly [number, number])[];
}

export interface ExpiredOptions {
  readonly headSeq?: number;
  readonly headSeqByChain?: ReadonlyMap<string, number> | Readonly<Record<string, number>>;
  readonly lastObservedNowMs?: number;
  readonly heldOnForkIds?: ReadonlySet<string> | readonly string[];
  readonly metrics?: MetricsRegistry;
  readonly tenantId?: string;
}

export interface ExpiredResult {
  readonly released: readonly { readonly entry: BufferedEnvelopeEntry; readonly chainGap: true }[];
  readonly remaining: readonly BufferedEnvelopeEntry[];
  readonly fetch: readonly (readonly [number, number])[];
  readonly fetchByChain: readonly ExpiredChainFetch[];
  readonly nextObservedNowMs: number;
}

export function expired(
  buffered: readonly BufferedEnvelopeEntry[],
  nowMs: number,
  options: ExpiredOptions = {},
): Result<ExpiredResult, AppError> {
  if (!Number.isFinite(nowMs)) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'nowMs', code: 'invalid_timestamp' }] }));
  }
  if (options.lastObservedNowMs !== undefined && !Number.isFinite(options.lastObservedNowMs)) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'lastObservedNowMs', code: 'invalid_timestamp' }] }));
  }

  const effectiveNowMs = Math.max(nowMs, options.lastObservedNowMs ?? -Infinity);
  const released: Array<{ readonly entry: BufferedEnvelopeEntry; readonly chainGap: true }> = [];
  const remaining: BufferedEnvelopeEntry[] = [];
  let maxRemainingAgeMs = 0;

  for (let i = 0; i < buffered.length; i += 1) {
    const entry = buffered[i]!;
    const isHeldFork = entry.heldOnFork === true || setContains(options.heldOnForkIds, entry.id);
    if (!isHeldFork && entry.bufferedUntilMs <= effectiveNowMs) {
      released.push({ entry, chainGap: true });
    } else {
      remaining.push(entry);
      const age = effectiveNowMs - entry.receivedAtMs;
      if (age > maxRemainingAgeMs) maxRemainingAgeMs = age;
    }
  }

  released.sort((a, b) =>
    a.entry.seq !== b.entry.seq
      ? a.entry.seq - b.entry.seq
      : a.entry.cid < b.entry.cid
        ? -1
        : a.entry.cid > b.entry.cid
          ? 1
          : 0,
  );

  if (options.metrics) {
    const m = getMetrics(options.metrics);
    const tenant = options.tenantId ?? 'default';
    m.bufferSize.set({ tenant }, remaining.length);
    m.bufferAgeMs.set({ tenant }, maxRemainingAgeMs);
  }

  const byChain = new Map<string, { chain: ChainKey; seqs: number[] }>();
  for (let i = 0; i < released.length; i += 1) {
    const e = released[i]!.entry;
    const key = `${e.author}|${e.signerKey}|${e.stream}`;
    let group = byChain.get(key);
    if (!group) {
      group = {
        chain: { author: e.author, signerKey: e.signerKey, stream: e.stream },
        seqs: [],
      };
      byChain.set(key, group);
    }
    group.seqs.push(e.seq);
  }

  const sortedChainKeys = [...byChain.keys()].sort();
  const fetchByChain: ExpiredChainFetch[] = [];
  const mergedFetch: Array<readonly [number, number]> = [];
  const defaultHeadSeq = options.headSeq ?? 0;

  for (let i = 0; i < sortedChainKeys.length; i += 1) {
    const k = sortedChainKeys[i]!;
    const group = byChain.get(k)!;
    let chainHeadSeq = defaultHeadSeq;
    if (options.headSeqByChain instanceof Map) {
      chainHeadSeq = options.headSeqByChain.get(k) ?? defaultHeadSeq;
    } else if (options.headSeqByChain) {
      chainHeadSeq = (options.headSeqByChain as Readonly<Record<string, number>>)[k] ?? defaultHeadSeq;
    }
    const missing = planMissingRanges(chainHeadSeq, group.seqs);
    fetchByChain.push({
      chain: group.chain,
      headSeq: chainHeadSeq,
      missing,
    });
    for (let j = 0; j < missing.length; j += 1) {
      mergedFetch.push(missing[j]!);
    }
  }

  const fetch =
    fetchByChain.length <= 1
      ? (fetchByChain[0]?.missing ?? Object.freeze([]))
      : Object.freeze(mergedFetch.sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1])));

  return ok({
    released: Object.freeze(released),
    remaining: Object.freeze(remaining),
    fetch,
    fetchByChain: Object.freeze(fetchByChain),
    nextObservedNowMs: effectiveNowMs,
  });
}

export function continuityStub(env: { readonly cid: string; readonly seq: number; readonly prev: string | null }): ContinuityStub {
  return Object.freeze({
    cid: env.cid,
    seq: env.seq,
    prev: env.prev,
  });
}

export interface VerifiedChainSegment {
  readonly startSeq: number;
  readonly endSeq: number;
  readonly headCid: string;
  readonly length: number;
}

export interface VerifyChainResult {
  readonly segments: readonly VerifiedChainSegment[];
  readonly gaps: readonly (readonly [number, number])[];
  readonly forks: readonly DrainForkNotice[];
}

export function verifyChain(
  envelopes: readonly DedupVerifiedEnvelope[],
): Result<VerifyChainResult, AppError> {
  if (envelopes.length === 0) {
    return ok({ segments: [], gaps: [], forks: [] });
  }

  const bySeq = new Map<number, DedupVerifiedEnvelope[]>();
  const allSeqs: number[] = [];
  for (const env of envelopes) {
    if (!Number.isSafeInteger(env.seq) || env.seq < 1) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'seq', code: 'invalid_seq' }] }));
    }
    const list = bySeq.get(env.seq);
    if (list) list.push(env);
    else {
      bySeq.set(env.seq, [env]);
      allSeqs.push(env.seq);
    }
  }

  allSeqs.sort((a, b) => a - b);
  const minSeq = allSeqs[0]!;
  const maxSeq = allSeqs[allSeqs.length - 1]!;
  const forks: DrainForkNotice[] = [];
  const chosenBySeq = new Map<number, DedupVerifiedEnvelope>();

  for (const seq of allSeqs) {
    const group = bySeq.get(seq)!;
    const uniqueByCid = new Map<string, DedupVerifiedEnvelope>();
    for (const g of group) uniqueByCid.set(g.cid, g);
    const distinct = [...uniqueByCid.values()];
    const prevEnv = chosenBySeq.get(seq - 1);
    const nextGroup = bySeq.get(seq + 1);
    if (distinct.length > 1) {
      const scored = [...distinct].sort((a, b) => {
        const score = (c: DedupVerifiedEnvelope): number =>
          (prevEnv && c.prev === prevEnv.cid ? 2 : 0) +
          (nextGroup && nextGroup.some((n) => n.prev === c.cid) ? 1 : 0);
        const diff = score(b) - score(a);
        return diff !== 0 ? diff : a.cid.localeCompare(b.cid);
      });
      const primary = scored[0]!;
      chosenBySeq.set(seq, primary);
      if (prevEnv && primary.prev !== prevEnv.cid) {
        forks.push({
          seq,
          cid: primary.cid,
          expectedPrev: prevEnv.cid,
          actualPrev: primary.prev,
          reason: 'prev_mismatch',
        });
      }
      for (let i = 1; i < scored.length; i += 1) {
        forks.push({
          seq,
          cid: scored[i]!.cid,
          existingCid: primary.cid,
          reason: 'seq_collision',
        });
      }
    } else {
      const single = distinct[0]!;
      if (prevEnv && single.prev !== prevEnv.cid) {
        forks.push({
          seq,
          cid: single.cid,
          expectedPrev: prevEnv.cid,
          actualPrev: single.prev,
          reason: 'prev_mismatch',
        });
      }
      chosenBySeq.set(seq, single);
    }
  }

  const segments: VerifiedChainSegment[] = [];
  const gaps: Array<readonly [number, number]> = [];
  let segStart: number | null = null;
  let segEnd: number | null = null;
  let segHeadCid = '';
  let gapStart: number | null = null;

  for (let s = minSeq; s <= maxSeq; s += 1) {
    const env = chosenBySeq.get(s);
    if (env) {
      if (gapStart !== null) {
        gaps.push([gapStart, s - 1]);
        gapStart = null;
      }
      if (segStart === null) {
        segStart = s;
        segEnd = s;
        segHeadCid = env.cid;
      } else {
        const prevEnv = chosenBySeq.get(s - 1);
        if (prevEnv && env.prev === prevEnv.cid) {
          segEnd = s;
          segHeadCid = env.cid;
        } else {
          segments.push({
            startSeq: segStart,
            endSeq: segEnd!,
            headCid: segHeadCid,
            length: segEnd! - segStart + 1,
          });
          segStart = s;
          segEnd = s;
          segHeadCid = env.cid;
        }
      }
    } else {
      if (segStart !== null) {
        segments.push({
          startSeq: segStart,
          endSeq: segEnd!,
          headCid: segHeadCid,
          length: segEnd! - segStart + 1,
        });
        segStart = null;
        segEnd = null;
      }
      if (gapStart === null) gapStart = s;
    }
  }

  if (segStart !== null && segEnd !== null) {
    segments.push({
      startSeq: segStart,
      endSeq: segEnd,
      headCid: segHeadCid,
      length: segEnd - segStart + 1,
    });
  }

  return ok({
    segments: Object.freeze(segments),
    gaps: Object.freeze(gaps),
    forks: Object.freeze(forks),
  });
}
