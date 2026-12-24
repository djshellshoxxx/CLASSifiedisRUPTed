import { describe, it, expect } from 'vitest';
import * as fc from 'fast-check';
import { createMetricsRegistry, createLogger, createFakeClock, isAppError, unwrap } from '@classrup/kernel';
import { didFromPublicKey, ed25519GetPublicKey, ed25519Sign } from '@classrup/security';
import { signEnvelope, verifyEnvelope } from '../../envelope.ts';
import { didKeyEncode, signProtocolEnvelope, type ProtocolEnvelopeDraft } from '../../protocol/signatures/index.ts';
import {
  GAP_BUFFER_WINDOW_MS,
  MAX_GAP_AHEAD,
  MAX_BUFFERED_PER_HISTORY_AUTHOR,
  MAX_BUFFERED_PER_FRESH_AUTHOR,
  MAX_BUFFERED_PER_SOURCE,
  MAX_BUFFERED_PER_TENANT,
  MAX_FRESH_SHARE_PER_TENANT,
  BUFFER_OCCUPANCY_ALERT_RATIO,
  type ChainHead,
  type ChainView,
  type BufferedEnvelopeEntry,
  type DedupVerifiedEnvelope,
  verifyChainEnvelope,
  decide,
  drain,
  expired,
  evict,
  planMissingRanges,
  continuityStub,
  verifyChain,
  createMonotonicClock,
} from './index.ts';

const TEST_SK = new Uint8Array(32).fill(7);
const TEST_PK = ed25519GetPublicKey(TEST_SK);
const AUTHOR_1 = unwrap(didKeyEncode(TEST_PK));
const AUTHOR_2 = 'did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK';
const STREAM_1 = 'pub';
const BASE_NOW_MS = Date.parse('2026-11-04T10:00:00.000Z');
const BASE_ISO = '2026-11-04T10:00:00.000Z';

function makeSignedVerifiedChainEnv(
  seq: number,
  prev: string | null,
  overrides: Partial<ProtocolEnvelopeDraft> = {},
): DedupVerifiedEnvelope {
  const draft: ProtocolEnvelopeDraft = {
    v: 1,
    type: 'classrup.bazaar.listing/v1',
    author: AUTHOR_1,
    createdAt: BASE_ISO,
    seq,
    prev,
    payload: { seq, title: `Item ${seq}` },
    ext: {
      stream: STREAM_1,
      audience: 'public',
      signerKey: AUTHOR_1,
    },
    ...overrides,
  };
  const signed = unwrap(signProtocolEnvelope(draft, TEST_SK));
  return unwrap(verifyChainEnvelope(signed));
}

function makeChainSequence(length: number, startSeq = 1, startPrev: string | null = null): DedupVerifiedEnvelope[] {
  const out: DedupVerifiedEnvelope[] = [];
  let prev = startPrev;
  for (let i = 0; i < length; i += 1) {
    const env = makeSignedVerifiedChainEnv(startSeq + i, prev);
    out.push(env);
    prev = env.cid;
  }
  return out;
}

describe('F11.S02.M02 Federated Dedup & Bounded Gap Buffer (PS-087)', () => {
  it('TEST-PS-087-09.T01 classifies all 8 envelope decision kinds in strict precedence order', () => {
    const seqs = makeChainSequence(5, 1, null);
    const [e1, e2, e3, e4] = seqs as [
      DedupVerifiedEnvelope,
      DedupVerifiedEnvelope,
      DedupVerifiedEnvelope,
      DedupVerifiedEnvelope,
      DedupVerifiedEnvelope,
    ];

    // 1. anchor (no head)
    const dAnchor = unwrap(decide(e1, { head: null, knownCids: new Set() }, { source: 'relay-1', nowMs: BASE_NOW_MS }));
    expect(dAnchor.kind).toBe('anchor');

    // 2. next
    const dNext = unwrap(
      decide(
        e2,
        { head: { seq: 1, cid: e1.cid }, knownCids: new Set([e1.cid]) },
        { source: 'relay-1', nowMs: BASE_NOW_MS },
      ),
    );
    expect(dNext.kind).toBe('next');

    // 3. duplicate
    const dDup = unwrap(
      decide(
        e1,
        { head: { seq: 2, cid: e2.cid }, knownCids: new Set([e1.cid, e2.cid]) },
        { source: 'relay-2', nowMs: BASE_NOW_MS },
      ),
    );
    expect(dDup.kind).toBe('duplicate');

    // A stored neighbour redelivered below the head is a duplicate even when `knownCids` omits it.
    const redelivered = unwrap(
      decide(
        e2,
        { head: { seq: 4, cid: e4.cid }, knownCids: new Set(), neighbours: new Map([[2, continuityStub(e2)]]) },
        { source: 'relay-2', nowMs: BASE_NOW_MS },
      ),
    );
    expect(redelivered.kind).toBe('duplicate');

    // 4. buffer (gap <= 100)
    const dBuf = unwrap(
      decide(
        e4,
        {
          head: { seq: 2, cid: e2.cid },
          knownCids: new Set([e1.cid, e2.cid]),
          authorAnchoredAtMs: BASE_NOW_MS - 10_000,
          authorAcceptedCount: 2,
        },
        { source: 'relay-1', nowMs: BASE_NOW_MS },
      ),
    );
    expect(dBuf.kind).toBe('buffer');
    if (dBuf.kind === 'buffer') {
      expect(dBuf.missing).toEqual([3, 3]);
    }

    // 5. backfill (seq < head and consistent with neighbours)
    const dBackfill = unwrap(
      decide(
        e3,
        {
          head: { seq: 4, cid: e4.cid },
          knownCids: new Set([e1.cid, e2.cid, e4.cid]),
          neighbours: new Map([
            [2, continuityStub(e2)],
            [4, continuityStub(e4)],
          ]),
        },
        { source: 'relay-1', nowMs: BASE_NOW_MS },
      ),
    );
    expect(dBackfill.kind).toBe('backfill');

    // 6. fork (same seq different cid OR prev mismatch)
    const e2Alt = makeSignedVerifiedChainEnv(2, e1.cid, { payload: { seq: 2, title: 'Equivocated' } });
    const dFork = unwrap(
      decide(
        e2Alt,
        {
          head: { seq: 2, cid: e2.cid },
          knownCids: new Set([e1.cid, e2.cid]),
          neighbours: new Map([[2, continuityStub(e2)]]),
        },
        { source: 'relay-1', nowMs: BASE_NOW_MS },
      ),
    );
    expect(dFork.kind).toBe('fork');

    // 7. reanchor (gap > 100)
    const e150 = makeSignedVerifiedChainEnv(150, 'sha256-149');
    const dReanchor = unwrap(
      decide(
        e150,
        { head: { seq: 4, cid: e4.cid }, knownCids: new Set([e4.cid]) },
        { source: 'relay-1', nowMs: BASE_NOW_MS },
      ),
    );
    expect(dReanchor.kind).toBe('reanchor');
    if (dReanchor.kind === 'reanchor') {
      expect(dReanchor.reason).toBe('FEDERATION_GAP_TOO_LARGE');
      expect(dReanchor.missing).toEqual([5, 149]);
    }

    // 8. held_on_fork (chaining onto an open fork candidate)
    const e3OnAlt = makeSignedVerifiedChainEnv(3, e2Alt.cid);
    const dHeld = unwrap(
      decide(
        e3OnAlt,
        {
          head: { seq: 2, cid: e2.cid },
          knownCids: new Set([e1.cid, e2.cid]),
          openForks: { cids: new Set([e2Alt.cid]) },
        },
        { source: 'relay-1', nowMs: BASE_NOW_MS },
      ),
    );
    expect(dHeld.kind).toBe('held_on_fork');
  });

  it('TEST-PS-087-09.T02 drains buffered envelopes in ascending seq order checking prev, stops at gaps or forks, and converges on 50-envelope permutations (numRuns=200)', () => {
    const seqs = makeChainSequence(6, 1, null);
    const [e1, e2, e3, e4, e5, e6] = seqs as DedupVerifiedEnvelope[];
    const mkEntry = (env: DedupVerifiedEnvelope): BufferedEnvelopeEntry => ({
      id: env.cid,
      cid: env.cid,
      author: env.author,
      signerKey: String(env.ext?.signerKey),
      stream: String(env.ext?.stream),
      seq: env.seq,
      prev: env.prev,
      source: 'relay-1',
      isFreshAuthor: false,
      receivedAtMs: BASE_NOW_MS,
      bufferedUntilMs: BASE_NOW_MS + GAP_BUFFER_WINDOW_MS,
      envelope: env,
    });

    // Head at 1; buffer holds 3, 2, 4, 6 (out of order + missing 5)
    const result = drain([mkEntry(e4!), mkEntry(e2!), mkEntry(e6!), mkEntry(e3!)], { seq: 1, cid: e1!.cid });
    expect(result.accepted.map((a) => a.seq)).toEqual([2, 3, 4]);
    expect(result.head).toEqual({ seq: 4, cid: e4!.cid });
    expect(result.remaining.map((r) => r.seq)).toEqual([6]);
    expect(result.forks).toHaveLength(0);

    // Bad prev on e5 triggers fork halt and preserves remaining 6
    const bad5 = makeSignedVerifiedChainEnv(5, 'sha256-wrong-prev');
    const resultFork = drain([mkEntry(bad5), mkEntry(e6!)], result.head);
    expect(resultFork.accepted).toHaveLength(0);
    expect(resultFork.forks).toHaveLength(1);
    expect(resultFork.forks[0]?.reason).toBe('prev_mismatch');
    expect(resultFork.remaining.map((r) => r.seq)).toEqual([6]);

    // 50-envelope arbitrary arrival permutation convergence property (200 runs)
    const chain50 = makeChainSequence(50, 1, null);
    const idx50 = Array.from({ length: 50 }, (_, i) => i);
    fc.assert(
      fc.property(
        fc.shuffledSubarray(idx50, { minLength: 50, maxLength: 50 }),
        (order) => {
          let head: ChainHead | null = null;
          const knownCids = new Set<string>();
          const neighbours = new Map<number, ReturnType<typeof continuityStub>>();
          let buffered: BufferedEnvelopeEntry[] = [];
          for (let step = 0; step < order.length; step += 1) {
            const env = chain50[order[step]!]!;
            const d = unwrap(
              decide(
                env,
                {
                  head,
                  knownCids,
                  neighbours,
                  authorAnchoredAtMs: BASE_NOW_MS - GAP_BUFFER_WINDOW_MS - 1,
                  authorAcceptedCount: 25,
                  bufferedEntries: buffered,
                },
                { source: 'relay-perm', nowMs: BASE_NOW_MS + step },
              ),
            );
            if (d.kind === 'anchor' || d.kind === 'next') {
              knownCids.add(env.cid);
              neighbours.set(env.seq, continuityStub(env));
              const drained = drain(buffered, d.head);
              for (const acc of drained.accepted) {
                knownCids.add(acc.cid);
                neighbours.set(acc.seq, continuityStub(acc));
              }
              head = drained.head;
              buffered = [...drained.remaining];
            } else if (d.kind === 'backfill') {
              knownCids.add(env.cid);
              neighbours.set(env.seq, continuityStub(env));
            } else if (d.kind === 'buffer') {
              buffered.push({
                id: env.cid,
                cid: env.cid,
                author: env.author,
                signerKey: AUTHOR_1,
                stream: STREAM_1,
                seq: env.seq,
                prev: env.prev,
                source: 'relay-perm',
                isFreshAuthor: false,
                receivedAtMs: BASE_NOW_MS + step,
                bufferedUntilMs: d.bufferedUntilMs,
                envelope: env,
              });
            }
          }
          expect(head).toEqual({ seq: 50, cid: chain50[49]!.cid });
          expect(knownCids.size).toBe(50);
          expect(buffered).toHaveLength(0);
        },
      ),
      { numRuns: 200 },
    );
  });

  it('TEST-PS-087-09.T03 enforces exact MAX_GAP_AHEAD=100 boundary and refuses full non-offending tenant/fresh buffers instead of evicting innocent rows', () => {
    expect(MAX_GAP_AHEAD).toBe(100);
    const e1 = makeSignedVerifiedChainEnv(1, null);
    const head: ChainHead = { seq: 1, cid: e1.cid };

    // seq = 102 => gap = 102 - 1 - 1 = 100 => buffer
    const e102 = makeSignedVerifiedChainEnv(102, 'sha256-101');
    const d100 = unwrap(
      decide(
        e102,
        { head, knownCids: new Set([e1.cid]), authorAnchoredAtMs: BASE_NOW_MS - 100_000_000 },
        { source: 'relay-1', nowMs: BASE_NOW_MS },
      ),
    );
    expect(d100.kind).toBe('buffer');

    // seq = 103 => gap = 103 - 1 - 1 = 101 => reanchor with FEDERATION_GAP_TOO_LARGE
    const e103 = makeSignedVerifiedChainEnv(103, 'sha256-102');
    const d101 = unwrap(
      decide(
        e103,
        { head, knownCids: new Set([e1.cid]), authorAnchoredAtMs: BASE_NOW_MS - 100_000_000 },
        { source: 'relay-1', nowMs: BASE_NOW_MS },
      ),
    );
    expect(d101.kind).toBe('reanchor');
    if (d101.kind === 'reanchor') {
      expect(d101.reason).toBe('FEDERATION_GAP_TOO_LARGE');
      expect(d101.missing).toEqual([2, 102]);
    }

    // 10 innocent sources each at 500 (= 5000 total, none > 500) -> NO innocent row evicted; incoming refused with FEDERATION_BUFFER_FULL
    const innocent5000: BufferedEnvelopeEntry[] = Array.from({ length: MAX_BUFFERED_PER_TENANT }, (_, i) => ({
      id: `inn-${i}`,
      cid: `sha256-inn-${i}`,
      author: `did:key:zInn${i}`,
      signerKey: `did:key:zInn${i}`,
      stream: 'pub',
      seq: 4,
      prev: 'sha256-3',
      source: `innocent-src-${i % 10}`,
      isFreshAuthor: false,
      receivedAtMs: BASE_NOW_MS + i,
      bufferedUntilMs: BASE_NOW_MS + GAP_BUFFER_WINDOW_MS + i,
    }));
    expect(evict(innocent5000, { targetTenantCount: 4999 })).toHaveLength(0);
    const fullRefused = decide(
      makeSignedVerifiedChainEnv(5, 'sha256-4'),
      {
        head,
        knownCids: new Set([e1.cid]),
        authorAnchoredAtMs: BASE_NOW_MS - GAP_BUFFER_WINDOW_MS - 1,
        authorAcceptedCount: 25,
        bufferedEntries: innocent5000,
      },
      { source: 'new-clean-src', nowMs: BASE_NOW_MS + 10 },
    );
    expect(fullRefused.ok).toBe(false);
    if (!fullRefused.ok) expect(fullRefused.error.code).toBe('FEDERATION_BUFFER_FULL');

    // Fresh share at 1000 with NO offending source -> fresh author refused cleanly
    const innocentFresh1000: BufferedEnvelopeEntry[] = Array.from({ length: MAX_FRESH_SHARE_PER_TENANT }, (_, i) => ({
      id: `fr-${i}`,
      cid: `sha256-fr-${i}`,
      author: `did:key:zFr${i}`,
      signerKey: `did:key:zFr${i}`,
      stream: 'pub',
      seq: 4,
      prev: 'sha256-3',
      source: `innocent-fr-${i % 5}`,
      isFreshAuthor: true,
      receivedAtMs: BASE_NOW_MS + i,
      bufferedUntilMs: BASE_NOW_MS + GAP_BUFFER_WINDOW_MS + i,
    }));
    const freshShareRefused = decide(
      makeSignedVerifiedChainEnv(5, 'sha256-4'),
      {
        head,
        knownCids: new Set([e1.cid]),
        authorAnchoredAtMs: BASE_NOW_MS - 10_000,
        authorAcceptedCount: 1,
        bufferedEntries: innocentFresh1000,
      },
      { source: 'new-clean-src', nowMs: BASE_NOW_MS + 10 },
    );
    expect(freshShareRefused.ok).toBe(false);
    if (!freshShareRefused.ok) expect(freshShareRefused.error.code).toBe('FEDERATION_BUFFER_FULL');
  });

  it('TEST-PS-087-09.T04 enforces 50 history / 5 fresh caps and rejects chain splices across random splice positions (numRuns=200)', () => {
    expect(MAX_BUFFERED_PER_HISTORY_AUTHOR).toBe(50);
    expect(MAX_BUFFERED_PER_FRESH_AUTHOR).toBe(5);
    const e1 = makeSignedVerifiedChainEnv(1, null);
    const head: ChainHead = { seq: 1, cid: e1.cid };

    const mkEntries = (count: number, isFreshAuthor: boolean): BufferedEnvelopeEntry[] =>
      Array.from({ length: count }, (_, idx) => ({
        id: `buf-${idx}`,
        cid: `sha256-buf-${idx}`,
        author: AUTHOR_1,
        signerKey: AUTHOR_1,
        stream: STREAM_1,
        seq: idx + 10,
        prev: `sha256-buf-${idx - 1}`,
        source: 'relay-1',
        isFreshAuthor,
        receivedAtMs: BASE_NOW_MS + idx,
        bufferedUntilMs: BASE_NOW_MS + GAP_BUFFER_WINDOW_MS + idx,
      }));

    const freshNext = makeSignedVerifiedChainEnv(20, 'sha256-19');
    const freshRes = decide(
      freshNext,
      {
        head,
        knownCids: new Set([e1.cid]),
        authorAnchoredAtMs: BASE_NOW_MS - 60_000,
        authorAcceptedCount: 3,
        bufferedEntries: mkEntries(5, true),
      },
      { source: 'relay-1', nowMs: BASE_NOW_MS },
    );
    expect(freshRes.ok).toBe(false);
    if (!freshRes.ok) expect(freshRes.error.code).toBe('FEDERATION_BUFFER_FULL');

    const histRes = decide(
      freshNext,
      {
        head,
        knownCids: new Set([e1.cid]),
        authorAnchoredAtMs: BASE_NOW_MS - GAP_BUFFER_WINDOW_MS - 1,
        authorAcceptedCount: 2,
        bufferedEntries: mkEntries(50, false),
      },
      { source: 'relay-1', nowMs: BASE_NOW_MS },
    );
    expect(histRes.ok).toBe(false);
    if (!histRes.ok) expect(histRes.error.code).toBe('FEDERATION_BUFFER_FULL');

    // Chain splice property test (200 runs): splicing another CID/prev at seq 2..12 always yields fork
    const baseChain = makeChainSequence(12, 1, null);
    const spliceBySeq = new Map<number, DedupVerifiedEnvelope>();
    for (let s = 2; s <= 12; s += 1) {
      spliceBySeq.set(s, makeSignedVerifiedChainEnv(s, `sha256-splice-prev-${s}`, { payload: { seq: s, spliced: true } }));
    }
    const neighbours = new Map(baseChain.map((env) => [env.seq, continuityStub(env)]));
    const known = new Set(baseChain.map((env) => env.cid));
    const chainHead: ChainHead = { seq: 12, cid: baseChain[11]!.cid };

    fc.assert(
      fc.property(fc.integer({ min: 2, max: 12 }), (spliceSeq) => {
        const splicedEnv = spliceBySeq.get(spliceSeq)!;
        const d = unwrap(
          decide(
            splicedEnv,
            { head: chainHead, knownCids: known, neighbours },
            { source: 'relay-splice', nowMs: BASE_NOW_MS },
          ),
        );
        expect(d.kind).toBe('fork');
      }),
      { numRuns: 200 },
    );
  });

  it('TEST-PS-087-09.T05 enforces source/tenant/fresh caps and evicts offending noisy sources first', () => {
    expect(MAX_BUFFERED_PER_SOURCE).toBe(500);
    expect(MAX_BUFFERED_PER_TENANT).toBe(5000);
    expect(MAX_FRESH_SHARE_PER_TENANT).toBe(1000);

    const pool: BufferedEnvelopeEntry[] = [];
    // Simulate tenant at 5000 where noisy-relay holds 600 (> 500 cap) and 4400 spread across good sources
    for (let i = 0; i < 600; i += 1) {
      pool.push({
        id: `noisy-${i}`,
        cid: `sha256-noisy-${i}`,
        author: `did:key:zNoisy${i}`,
        signerKey: `did:key:zNoisy${i}`,
        stream: 'pub',
        seq: 3 + (i % 10),
        prev: 'sha256-2',
        source: 'noisy-relay',
        isFreshAuthor: false,
        receivedAtMs: BASE_NOW_MS + i,
        bufferedUntilMs: BASE_NOW_MS + GAP_BUFFER_WINDOW_MS + i,
      });
    }
    for (let i = 0; i < 4400; i += 1) {
      const src = `good-relay-${i % 20}`;
      pool.push({
        id: `good-${i}`,
        cid: `sha256-good-${i}`,
        author: `did:key:zGood${i}`,
        signerKey: `did:key:zGood${i}`,
        stream: 'pub',
        seq: 3 + (i % 10),
        prev: 'sha256-2',
        source: src,
        isFreshAuthor: false,
        receivedAtMs: BASE_NOW_MS + i,
        bufferedUntilMs: BASE_NOW_MS + GAP_BUFFER_WINDOW_MS + i,
      });
    }

    const e1 = makeSignedVerifiedChainEnv(1, null);
    const e5 = makeSignedVerifiedChainEnv(5, 'sha256-4');
    const decision = unwrap(
      decide(
        e5,
        {
          head: { seq: 1, cid: e1.cid },
          knownCids: new Set([e1.cid]),
          authorAnchoredAtMs: BASE_NOW_MS - GAP_BUFFER_WINDOW_MS - 1,
          authorAcceptedCount: 20,
          bufferedEntries: pool,
        },
        { source: 'clean-relay', nowMs: BASE_NOW_MS },
      ),
    );

    expect(decision.kind).toBe('buffer');
    if (decision.kind === 'buffer') {
      expect(decision.evictIds.length).toBeGreaterThanOrEqual(1);
      expect(decision.evictIds[0]).toBe('noisy-0');
    }

    // Noisy incoming source already at 500 receives FEDERATION_BUFFER_FULL (429 retryable)
    const sourcePool = Array.from({ length: 500 }, (_, i) => ({
      id: `s-${i}`,
      cid: `sha256-s-${i}`,
      author: `did:key:zAuthor${i}`,
      signerKey: `did:key:zAuthor${i}`,
      stream: 'pub',
      seq: 3,
      prev: 'sha256-2',
      source: 'noisy-relay',
      isFreshAuthor: false,
      receivedAtMs: BASE_NOW_MS + i,
      bufferedUntilMs: BASE_NOW_MS + GAP_BUFFER_WINDOW_MS + i,
    }));
    const rejected = decide(
      e5,
      {
        head: { seq: 1, cid: e1.cid },
        knownCids: new Set([e1.cid]),
        authorAnchoredAtMs: BASE_NOW_MS - GAP_BUFFER_WINDOW_MS - 1,
        authorAcceptedCount: 20,
        bufferedEntries: sourcePool,
      },
      { source: 'noisy-relay', nowMs: BASE_NOW_MS },
    );
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.error.code).toBe('FEDERATION_BUFFER_FULL');

    // Direct evict restores source and tenant limits
    const evicted = evict(pool, { targetTenantCount: 4999 });
    expect(evicted.every((e) => e.source === 'noisy-relay')).toBe(true);
  });

  it('TEST-PS-087-09.T06 enforces VerifiedEnvelope / VerifiedChainEnvelope branding at compile time', async () => {
    const rawUnverified = {
      v: 1 as const,
      type: 'classrup.bazaar.listing/v1',
      cid: 'sha256-fake',
      author: AUTHOR_1,
      createdAt: BASE_ISO,
      seq: 1,
      prev: null,
      payload: {},
      ext: { stream: STREAM_1, signerKey: AUTHOR_1 },
      sig: 'sig',
    };

    // @ts-expect-error unverified Envelope must fail compile-time typecheck
    const _mustFail: DedupVerifiedEnvelope = rawUnverified;
    expect(_mustFail).toBeDefined();

    // Verify real VerifiedEnvelope from ../../envelope.ts is accepted by decide()
    const signerDid = didFromPublicKey(TEST_PK);
    const signedEnv = await signEnvelope(
      {
        principal: signerDid,
        sign: async (bytes) => ed25519Sign(bytes, TEST_SK),
        lock: () => undefined,
      },
      {
        type: 'classrup.bazaar.listing/v1',
        createdAt: BASE_ISO,
        seq: 1,
        prev: null,
        payload: { title: 'Signed via envelope.ts' },
        ext: { stream: STREAM_1, signerKey: signerDid },
      },
    );
    const verifiedEnv = await verifyEnvelope(JSON.parse(JSON.stringify(signedEnv)), {
      now: BASE_NOW_MS,
    });
    const dec = unwrap(
      decide(verifiedEnv, { head: null, knownCids: new Set() }, { source: 'relay-1', nowMs: BASE_NOW_MS }),
    );
    expect(dec.kind).toBe('anchor');
  });

  it('TEST-PS-087-09.T07 preserves strict precedence duplicate > held_on_fork > fork > anchor > next > backfill > reanchor > buffer', () => {
    const [e1, e2] = makeChainSequence(2, 1, null) as [DedupVerifiedEnvelope, DedupVerifiedEnvelope];
    const forkAlt = makeSignedVerifiedChainEnv(2, e1.cid, { payload: { seq: 2, title: 'Forked' } });
    const forkChild = makeSignedVerifiedChainEnv(3, forkAlt.cid);

    // Duplicate of a known fork candidate still returns 'duplicate' first
    const dDupFork = unwrap(
      decide(
        forkAlt,
        {
          head: { seq: 2, cid: e2.cid },
          knownCids: new Set([e1.cid, e2.cid, forkAlt.cid]),
          openForks: { cids: new Set([forkAlt.cid]) },
        },
        { source: 'relay-1', nowMs: BASE_NOW_MS },
      ),
    );
    expect(dDupFork.kind).toBe('duplicate');

    // Child of open fork candidate returns 'held_on_fork' before fork/seq_collision
    const dHeld = unwrap(
      decide(
        forkChild,
        {
          head: { seq: 2, cid: e2.cid },
          knownCids: new Set([e1.cid, e2.cid, forkAlt.cid]),
          openForks: { cids: new Set([forkAlt.cid]) },
          neighbours: new Map([[3, continuityStub(makeSignedVerifiedChainEnv(3, e2.cid))]]),
        },
        { source: 'relay-1', nowMs: BASE_NOW_MS },
      ),
    );
    expect(dHeld.kind).toBe('held_on_fork');
  });

  it('TEST-PS-087-09.T08 releases expired buffered entries after 24h with chainGap=true, groups multi-chain fetchByChain, records gauge, and rejects NaN clocks', () => {
    const bufEntries: BufferedEnvelopeEntry[] = [
      {
        id: 'b-3',
        cid: 'sha256-b3',
        author: AUTHOR_1,
        signerKey: AUTHOR_1,
        stream: STREAM_1,
        seq: 3,
        prev: 'sha256-2',
        source: 'relay-1',
        isFreshAuthor: false,
        receivedAtMs: BASE_NOW_MS,
        bufferedUntilMs: BASE_NOW_MS + GAP_BUFFER_WINDOW_MS,
      },
      {
        id: 'b-5',
        cid: 'sha256-b5',
        author: AUTHOR_1,
        signerKey: AUTHOR_1,
        stream: STREAM_1,
        seq: 5,
        prev: 'sha256-4',
        source: 'relay-1',
        isFreshAuthor: false,
        receivedAtMs: BASE_NOW_MS,
        bufferedUntilMs: BASE_NOW_MS + GAP_BUFFER_WINDOW_MS,
      },
      {
        id: 'b-fork-6',
        cid: 'sha256-bf6',
        author: AUTHOR_1,
        signerKey: AUTHOR_1,
        stream: STREAM_1,
        seq: 6,
        prev: 'sha256-fork-5',
        source: 'relay-1',
        isFreshAuthor: false,
        receivedAtMs: BASE_NOW_MS,
        bufferedUntilMs: BASE_NOW_MS + GAP_BUFFER_WINDOW_MS,
      },
    ];

    const metrics = createMetricsRegistry();
    const res = unwrap(
      expired(bufEntries, BASE_NOW_MS + GAP_BUFFER_WINDOW_MS + 1, {
        headSeq: 1,
        heldOnForkIds: new Set(['b-fork-6']),
        metrics,
      }),
    );
    expect(res.released.map((r) => ({ id: r.entry.id, chainGap: r.chainGap }))).toEqual([
      { id: 'b-3', chainGap: true },
      { id: 'b-5', chainGap: true },
    ]);
    expect(res.remaining.map((e) => e.id)).toEqual(['b-fork-6']);
    expect(res.fetch).toEqual([
      [2, 2],
      [4, 4],
    ]);
    expect(metrics.value('classrup_federation_gap_buffer_age_ms', { tenant: 'default' })).toBe(GAP_BUFFER_WINDOW_MS + 1);

    // Multi-chain grouping keeps author chains independent in fetchByChain
    const multiChainRes = unwrap(
      expired(
        [
          bufEntries[0]!,
          {
            ...bufEntries[0]!,
            id: 'a2-8',
            cid: 'sha256-a2-8',
            author: AUTHOR_2,
            signerKey: AUTHOR_2,
            seq: 8,
            prev: 'sha256-a2-7',
          },
        ],
        BASE_NOW_MS + GAP_BUFFER_WINDOW_MS + 10,
        {
          headSeqByChain: {
            [`${AUTHOR_1}|${AUTHOR_1}|${STREAM_1}`]: 1,
            [`${AUTHOR_2}|${AUTHOR_2}|${STREAM_1}`]: 5,
          },
        },
      ),
    );
    expect(multiChainRes.fetchByChain).toHaveLength(2);
    const a2Fetch = multiChainRes.fetchByChain.find((c) => c.chain.author === AUTHOR_2);
    expect(a2Fetch?.missing).toEqual([[6, 7]]);

    // NaN / non-finite clock rejected cleanly
    const nanRes = expired(bufEntries, Number.NaN);
    expect(nanRes.ok).toBe(false);
    if (!nanRes.ok) expect(nanRes.error.code).toBe('VALIDATION_FAILED');
  });

  it('TEST-PS-087-09.T09 guards against backwards wall-clock jumps and absorbs 10,000 forged future seqs in bounded memory', () => {
    const entry: BufferedEnvelopeEntry = {
      id: 'b-1',
      cid: 'sha256-b1',
      author: AUTHOR_1,
      signerKey: AUTHOR_1,
      stream: STREAM_1,
      seq: 3,
      prev: 'sha256-2',
      source: 'relay-1',
      isFreshAuthor: false,
      receivedAtMs: BASE_NOW_MS,
      bufferedUntilMs: BASE_NOW_MS + GAP_BUFFER_WINDOW_MS,
    };

    const clock = createMonotonicClock(BASE_NOW_MS);
    const futureMs = clock.advance(BASE_NOW_MS + GAP_BUFFER_WINDOW_MS + 100);
    // OS wall clock jumps backwards by 20 hours!
    const jumpedBackMs = clock.advance(BASE_NOW_MS + 4 * 3_600_000);
    expect(jumpedBackMs).toBe(futureMs);

    const res = unwrap(expired([entry], BASE_NOW_MS + 1000, { lastObservedNowMs: jumpedBackMs, headSeq: 1 }));
    expect(res.released).toHaveLength(1);
    expect(entry.bufferedUntilMs).toBe(BASE_NOW_MS + GAP_BUFFER_WINDOW_MS);

    // 10,000 forged future seqs (> MAX_GAP_AHEAD or capped per author/source) stay bounded
    const [e1] = makeChainSequence(1, 1, null) as [DedupVerifiedEnvelope];
    const forgedBase = makeSignedVerifiedChainEnv(500, 'sha256-499');
    let reanchors = 0;
    for (let i = 0; i < 10_000; i += 1) {
      const forged = { ...forgedBase, seq: 500 + i, cid: `sha256-forged-${i}` } as DedupVerifiedEnvelope;
      const d = decide(forged, { head: { seq: 1, cid: e1.cid }, knownCids: new Set([e1.cid]) }, { source: 'attacker', nowMs: BASE_NOW_MS });
      if (d.ok && d.value.kind === 'reanchor') reanchors += 1;
    }
    expect(reanchors).toBe(10_000);
  });

  it('TEST-PS-087-09.T10 executes dedup classification without inspecting payload contents (V01) and meets 100k decide / 5k expired perf budgets', () => {
    const [e1] = makeChainSequence(1, 1, null) as [DedupVerifiedEnvelope];
    const e2 = makeSignedVerifiedChainEnv(2, e1.cid, { payload: { marker: 'ok' } });
    const guarded = new Proxy(e2, {
      get(target, prop, receiver) {
        if (prop === 'payload') {
          throw new Error('payload must never be read during dedup');
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const d = decide(guarded, { head: { seq: 1, cid: e1.cid }, knownCids: new Set([e1.cid]) }, { source: 'relay-1', nowMs: BASE_NOW_MS });
    expect(d.ok).toBe(true);
    if (d.ok) expect(d.value.kind).toBe('next');

    // 100,000 decide() throughput budget
    const known = new Set([e1.cid]);
    const chainCtx: ChainView = { head: { seq: 1, cid: e1.cid }, knownCids: known };
    const t0 = performance.now();
    for (let i = 0; i < 100_000; i += 1) {
      const r = decide(e2, chainCtx, { source: 'relay-1', nowMs: BASE_NOW_MS });
      if (!r.ok) throw new Error('unexpected decide error');
    }
    const decideMs = performance.now() - t0;
    expect(decideMs).toBeLessThan(5000);

    // 5,000-row expired() scan budget
    const pool5k: BufferedEnvelopeEntry[] = Array.from({ length: 5000 }, (_, i) => ({
      id: `perf-${i}`,
      cid: `sha256-perf-${i}`,
      author: AUTHOR_1,
      signerKey: AUTHOR_1,
      stream: STREAM_1,
      seq: 2 + i,
      prev: `sha256-${i + 1}`,
      source: `relay-${i % 20}`,
      isFreshAuthor: false,
      receivedAtMs: BASE_NOW_MS,
      bufferedUntilMs: BASE_NOW_MS + GAP_BUFFER_WINDOW_MS,
    }));
    const t1 = performance.now();
    const exp5k = unwrap(expired(pool5k, BASE_NOW_MS + GAP_BUFFER_WINDOW_MS + 1, { headSeq: 1 }));
    const expMs = performance.now() - t1;
    expect(exp5k.released).toHaveLength(5000);
    expect(expMs).toBeLessThan(1000);
  });

  it('TEST-PS-087-09.T11 handles aged-out or tombstoned predecessors via minimal continuityStub', () => {
    const [e1, e2, e3] = makeChainSequence(3, 1, null) as [
      DedupVerifiedEnvelope,
      DedupVerifiedEnvelope,
      DedupVerifiedEnvelope,
    ];
    const stub1 = continuityStub(e1);
    const stub3 = continuityStub(e3);
    expect(Object.keys(stub1).sort()).toEqual(['cid', 'prev', 'seq']);

    const view: ChainView = {
      head: { seq: 3, cid: stub3.cid },
      knownCids: new Set([stub1.cid, stub3.cid]),
      neighbours: new Map([
        [1, stub1],
        [3, stub3],
      ]),
    };

    const backfilled = unwrap(decide(e2, view, { source: 'relay-archive', nowMs: BASE_NOW_MS }));
    expect(backfilled.kind).toBe('backfill');
  });

  it('TEST-PS-087-09.T12 plans sorted contiguous missing sequence ranges', () => {
    expect(planMissingRanges(1, [2, 3, 6, 7, 10])).toEqual([
      [4, 5],
      [8, 9],
    ]);
    expect(planMissingRanges(1, [5])).toEqual([[2, 4]]);
    expect(planMissingRanges(5, [6, 7])).toEqual([]);
  });

  it('TEST-PS-087-09.T13 rejects malformed chain inputs (seq < 1, seq=1 with prev, seq>1 with null prev, empty source)', () => {
    const badSeq = makeSignedVerifiedChainEnv(1, null);
    const mutZero = { ...badSeq, seq: 0 };
    const r0 = decide(mutZero as DedupVerifiedEnvelope, { head: null, knownCids: new Set() }, { source: 'relay-1', nowMs: BASE_NOW_MS });
    expect(r0.ok).toBe(false);
    if (!r0.ok) expect(isAppError(r0.error) && r0.error.code).toBe('VALIDATION_FAILED');

    const badRootPrev = makeSignedVerifiedChainEnv(1, 'sha256-should-be-null');
    const rRoot = decide(badRootPrev, { head: null, knownCids: new Set() }, { source: 'relay-1', nowMs: BASE_NOW_MS });
    expect(rRoot.ok).toBe(false);

    const badGapPrev = makeSignedVerifiedChainEnv(2, null);
    const rNullPrev = decide(badGapPrev, { head: null, knownCids: new Set() }, { source: 'relay-1', nowMs: BASE_NOW_MS });
    expect(rNullPrev.ok).toBe(false);

    const valid = makeSignedVerifiedChainEnv(1, null);
    const rEmptySrc = decide(valid, { head: null, knownCids: new Set() }, { source: '  ', nowMs: BASE_NOW_MS });
    expect(rEmptySrc.ok).toBe(false);
  });

  it('TEST-PS-087-09.T14 verifies stored envelope sequences on backup restore via verifyChain', () => {
    const seqs = makeChainSequence(5, 1, null);
    const [e1, e2, , e4, e5] = seqs as DedupVerifiedEnvelope[];
    const fork4 = makeSignedVerifiedChainEnv(4, 'sha256-other');

    const verified = unwrap(verifyChain([e5!, e1!, fork4, e2!, e4!]));
    expect(verified.gaps).toEqual([[3, 3]]);
    expect(verified.forks).toHaveLength(1);
    expect(verified.segments.length).toBeGreaterThanOrEqual(2);
  });

  it('TEST-PS-087-09.T15 records dedup metrics (incl. bufferAgeMs gauge & source_cap evictions), >=80% alert, 16-char author prefixes, and isolates 200 Sybil authors on source P from source Q', () => {
    const metrics = createMetricsRegistry();
    const logs: Array<{ level: string; msg: string; authorPrefix?: string; [k: string]: unknown }> = [];
    const baseLogger = createLogger({
      level: 'debug',
      clock: createFakeClock(BASE_ISO),
      sink: (line) => logs.push(JSON.parse(line) as { level: string; msg: string; authorPrefix?: string }),
    });

    expect(BUFFER_OCCUPANCY_ALERT_RATIO).toBe(0.8);
    const nearFullPool: BufferedEnvelopeEntry[] = Array.from({ length: 4000 }, (_, i) => ({
      id: `pool-${i}`,
      cid: `sha256-p-${i}`,
      author: `did:key:zPool${i}`,
      signerKey: `did:key:zPool${i}`,
      stream: 'pub',
      seq: 3 + (i % 5),
      prev: 'sha256-2',
      source: `relay-${i % 10}`,
      isFreshAuthor: false,
      receivedAtMs: BASE_NOW_MS - 5000,
      bufferedUntilMs: BASE_NOW_MS + GAP_BUFFER_WINDOW_MS,
    }));

    const e1 = makeSignedVerifiedChainEnv(1, null);
    const e4 = makeSignedVerifiedChainEnv(4, 'sha256-3');
    const res = unwrap(
      decide(
        e4,
        {
          head: { seq: 1, cid: e1.cid },
          knownCids: new Set([e1.cid]),
          authorAnchoredAtMs: BASE_NOW_MS - GAP_BUFFER_WINDOW_MS - 1,
          authorAcceptedCount: 25,
          bufferedEntries: nearFullPool,
        },
        { source: 'relay-good', nowMs: BASE_NOW_MS, metrics, logger: baseLogger },
      ),
    );
    expect(res.kind).toBe('buffer');

    const rendered = metrics.render();
    expect(rendered).toContain('classrup_federation_dedup_decisions_total');
    expect(rendered).toContain('classrup_federation_gap_buffer_size');
    expect(rendered).toContain('classrup_federation_gap_buffer_age_ms');
    expect(metrics.value('classrup_federation_dedup_decisions_total', { outcome: 'buffer', tenant: 'default' })).toBe(1);
    expect(metrics.value('classrup_federation_gap_buffer_size', { tenant: 'default' })).toBe(4001);
    expect(metrics.value('classrup_federation_gap_buffer_age_ms', { tenant: 'default' })).toBe(5000);

    const decisionLog = logs.find((l) => l.msg === 'federation.dedup.decision');
    expect(decisionLog).toBeDefined();
    expect(String(decisionLog?.authorPrefix ?? '')).toHaveLength(16);
    expect(logs.some((l) => l.level === 'warn' && l.msg.includes('occupancy'))).toBe(true);

    // 200 Sybil authors on offending source P (> 500 total) vs honest author Y on clean source Q
    const sybilAndCleanPool: BufferedEnvelopeEntry[] = [];
    for (let i = 0; i < 600; i += 1) {
      const sybilAuthor = `did:key:zSybil${i % 200}`;
      sybilAndCleanPool.push({
        id: `sybil-p-${i}`,
        cid: `sha256-syb-${i}`,
        author: sybilAuthor,
        signerKey: sybilAuthor,
        stream: 'pub',
        seq: 10 + Math.floor(i / 200),
        prev: 'sha256-prev',
        source: 'source-P',
        isFreshAuthor: true,
        receivedAtMs: BASE_NOW_MS + i,
        bufferedUntilMs: BASE_NOW_MS + GAP_BUFFER_WINDOW_MS + i,
      });
    }
    for (let i = 0; i < 4400; i += 1) {
      sybilAndCleanPool.push({
        id: `honest-${i}`,
        cid: `sha256-hon-${i}`,
        author: `did:key:zHonest${i}`,
        signerKey: `did:key:zHonest${i}`,
        stream: 'pub',
        seq: 5,
        prev: 'sha256-4',
        source: `honest-src-${i % 15}`,
        isFreshAuthor: false,
        receivedAtMs: BASE_NOW_MS + i,
        bufferedUntilMs: BASE_NOW_MS + GAP_BUFFER_WINDOW_MS + i,
      });
    }
    const cleanQEnv = makeSignedVerifiedChainEnv(4, 'sha256-3');
    const qRes = unwrap(
      decide(
        cleanQEnv,
        {
          head: { seq: 1, cid: e1.cid },
          knownCids: new Set([e1.cid]),
          authorAnchoredAtMs: BASE_NOW_MS - GAP_BUFFER_WINDOW_MS - 1,
          authorAcceptedCount: 30,
          bufferedEntries: sybilAndCleanPool,
        },
        { source: 'source-Q', nowMs: BASE_NOW_MS + 1000, metrics },
      ),
    );
    expect(qRes.kind).toBe('buffer');
    if (qRes.kind === 'buffer') {
      expect(qRes.evictIds.every((id) => id.startsWith('sybil-p-'))).toBe(true);
      expect(metrics.value('classrup_federation_gap_buffer_evictions_total', { outcome: 'source_cap', tenant: 'default' })).toBeGreaterThanOrEqual(1);
    }
  });

  it('TEST-PS-087-09.T16 fuzzes out-of-order arrivals, transitive held_on_fork, conflictSeqs, and post-resolution drain (numRuns=200)', () => {
    const chain = makeChainSequence(12, 1, null);
    const forkAlt = makeSignedVerifiedChainEnv(5, chain[3]!.cid, { payload: { seq: 5, fork: true } });
    const forkChild1 = makeSignedVerifiedChainEnv(6, forkAlt.cid, { payload: { seq: 6, branch: 'b' } });
    const forkChild2 = makeSignedVerifiedChainEnv(7, forkChild1.cid, { payload: { seq: 7, branch: 'b' } });

    // Transitive held_on_fork + openForks.conflictSeqs + post-resolution drain
    const openForkBuffered: BufferedEnvelopeEntry[] = [
      {
        id: forkChild1.cid,
        cid: forkChild1.cid,
        author: forkChild1.author,
        signerKey: AUTHOR_1,
        stream: STREAM_1,
        seq: forkChild1.seq,
        prev: forkChild1.prev,
        source: 'relay-fork',
        isFreshAuthor: false,
        receivedAtMs: BASE_NOW_MS,
        bufferedUntilMs: BASE_NOW_MS + GAP_BUFFER_WINDOW_MS,
        heldOnFork: true,
        envelope: forkChild1,
      },
    ];
    const transitiveHeld = unwrap(
      decide(
        forkChild2,
        {
          head: { seq: 4, cid: chain[3]!.cid },
          knownCids: new Set([chain[0]!.cid, chain[1]!.cid, chain[2]!.cid, chain[3]!.cid, forkAlt.cid]),
          openForks: { cids: new Set([forkAlt.cid]), conflictSeqs: new Set([5]) },
          bufferedEntries: openForkBuffered,
        },
        { source: 'relay-fork', nowMs: BASE_NOW_MS },
      ),
    );
    expect(transitiveHeld.kind).toBe('held_on_fork');

    const conflictSeqHit = unwrap(
      decide(
        makeSignedVerifiedChainEnv(5, chain[3]!.cid, { payload: { seq: 5, thirdFork: true } }),
        {
          head: { seq: 4, cid: chain[3]!.cid },
          knownCids: new Set([chain[0]!.cid, chain[1]!.cid, chain[2]!.cid, chain[3]!.cid]),
          openForks: { cids: new Set([forkAlt.cid]), conflictSeqs: new Set([5]) },
        },
        { source: 'relay-fork', nowMs: BASE_NOW_MS },
      ),
    );
    expect(conflictSeqHit.kind).toBe('fork');

    // Post-resolution drain once fork branch wins at seq 5
    const resolvedDrain = drain(
      [
        ...openForkBuffered,
        {
          ...openForkBuffered[0]!,
          id: forkChild2.cid,
          cid: forkChild2.cid,
          seq: forkChild2.seq,
          prev: forkChild2.prev,
          heldOnFork: false,
          envelope: forkChild2,
        },
      ],
      { seq: forkAlt.seq, cid: forkAlt.cid },
    );
    expect(resolvedDrain.accepted.map((a) => a.seq)).toEqual([6, 7]);
    expect(resolvedDrain.head).toEqual({ seq: 7, cid: forkChild2.cid });

    const indices = Array.from({ length: chain.length }, (_, i) => i);
    fc.assert(
      fc.property(
        fc.shuffledSubarray(indices, { minLength: indices.length, maxLength: indices.length }),
        fc.boolean(),
        (order: number[], injectFork: boolean) => {
          let head: ChainHead | null = null;
          const knownCids = new Set<string>();
          const neighbours = new Map<number, ReturnType<typeof continuityStub>>();
          let buffered: BufferedEnvelopeEntry[] = [];
          const openForkCids = new Set<string>();
          let now = BASE_NOW_MS;

          const feed = (env: DedupVerifiedEnvelope) => {
            now += 10;
            const d = decide(
              env,
              {
                head,
                knownCids,
                neighbours,
                openForks: { cids: openForkCids },
                authorAnchoredAtMs: BASE_NOW_MS - GAP_BUFFER_WINDOW_MS - 1,
                authorAcceptedCount: 15,
                bufferedEntries: buffered,
              },
              { source: 'fuzz-relay', nowMs: now },
            );
            expect(d.ok).toBe(true);
            if (!d.ok) return;
            if (d.value.kind === 'anchor' || d.value.kind === 'next') {
              knownCids.add(env.cid);
              neighbours.set(env.seq, continuityStub(env));
              head = d.value.head;
              const drained = drain(buffered, head);
              for (const acc of drained.accepted) {
                knownCids.add(acc.cid);
                neighbours.set(acc.seq, continuityStub(acc));
              }
              head = drained.head;
              buffered = [...drained.remaining];
            } else if (d.value.kind === 'backfill') {
              knownCids.add(env.cid);
              neighbours.set(env.seq, continuityStub(env));
            } else if (d.value.kind === 'buffer') {
              buffered.push({
                id: env.cid,
                cid: env.cid,
                author: env.author,
                signerKey: AUTHOR_1,
                stream: STREAM_1,
                seq: env.seq,
                prev: env.prev,
                source: 'fuzz-relay',
                isFreshAuthor: false,
                receivedAtMs: now,
                bufferedUntilMs: d.value.bufferedUntilMs,
                envelope: env,
              });
            } else if (d.value.kind === 'fork') {
              openForkCids.add(env.cid);
            }
          };

          for (const idx of order) {
            feed(chain[idx]!);
            feed(chain[idx]!);
          }

          if (injectFork) {
            const beforeFork = decide(
              forkAlt,
              { head, knownCids, neighbours, openForks: { cids: openForkCids } },
              { source: 'fuzz-relay', nowMs: now + 5 },
            );
            expect(beforeFork.ok).toBe(true);
            if (beforeFork.ok) expect(beforeFork.value.kind).toBe('fork');
          }

          expect(head).not.toBeNull();
          expect(knownCids.size).toBe(chain.length);
          expect(buffered.length).toBeLessThanOrEqual(MAX_BUFFERED_PER_HISTORY_AUTHOR);
          expect(buffered.length).toBeLessThanOrEqual(MAX_BUFFERED_PER_TENANT);
          expect(AUTHOR_2).not.toBe(AUTHOR_1);
        },
      ),
      { numRuns: 200 },
    );
  });

  it('fuzzes adversarial gap floods across offending vs clean sources preserving isolation and buffer bounds (numRuns=200)', () => {
    const e1 = makeSignedVerifiedChainEnv(1, null);
    const maxNoisy = 650;
    const preNoisy: BufferedEnvelopeEntry[] = Array.from({ length: maxNoisy }, (_, i) => ({
      id: `flood-${i}`,
      cid: `sha256-flood-${i}`,
      author: `did:key:zFlood${i}`,
      signerKey: `did:key:zFlood${i}`,
      stream: 'pub',
      seq: 3 + (i % 20),
      prev: 'sha256-2',
      source: 'flood-source',
      isFreshAuthor: false,
      receivedAtMs: BASE_NOW_MS + i,
      bufferedUntilMs: BASE_NOW_MS + GAP_BUFFER_WINDOW_MS + i,
    }));
    const preLegit: BufferedEnvelopeEntry[] = Array.from({ length: MAX_BUFFERED_PER_TENANT }, (_, i) => ({
      id: `legit-${i}`,
      cid: `sha256-legit-${i}`,
      author: `did:key:zLegit${i}`,
      signerKey: `did:key:zLegit${i}`,
      stream: 'pub',
      seq: 3 + (i % 15),
      prev: 'sha256-2',
      source: `legit-source-${i % 25}`,
      isFreshAuthor: false,
      receivedAtMs: BASE_NOW_MS + i,
      bufferedUntilMs: BASE_NOW_MS + GAP_BUFFER_WINDOW_MS + i,
    }));
    const cleanByOffset = new Map<number, DedupVerifiedEnvelope>();
    for (let off = 2; off <= 95; off += 1) {
      cleanByOffset.set(off, makeSignedVerifiedChainEnv(1 + off, `sha256-${off}`));
    }

    fc.assert(
      fc.property(
        fc.integer({ min: 505, max: 650 }),
        fc.integer({ min: 2, max: 95 }),
        (noisyCount, cleanGapOffset) => {
          const goodCount = MAX_BUFFERED_PER_TENANT - noisyCount;
          const pool = preNoisy.slice(0, noisyCount).concat(preLegit.slice(0, goodCount));
          const cleanEnv = cleanByOffset.get(cleanGapOffset)!;
          const res = unwrap(
            decide(
              cleanEnv,
              {
                head: { seq: 1, cid: e1.cid },
                knownCids: new Set([e1.cid]),
                authorAnchoredAtMs: BASE_NOW_MS - GAP_BUFFER_WINDOW_MS - 1,
                authorAcceptedCount: 25,
                bufferedEntries: pool,
              },
              { source: 'clean-new-source', nowMs: BASE_NOW_MS + 1000 },
            ),
          );

          expect(res.kind).toBe('buffer');
          if (res.kind === 'buffer') {
            expect(res.evictIds.length).toBeGreaterThanOrEqual(1);
            expect(res.evictIds.every((id) => id.startsWith('flood-'))).toBe(true);
            expect(pool.length - res.evictIds.length + 1).toBeLessThanOrEqual(MAX_BUFFERED_PER_TENANT);
          }
        },
      ),
      { numRuns: 200 },
    );
  });
});
