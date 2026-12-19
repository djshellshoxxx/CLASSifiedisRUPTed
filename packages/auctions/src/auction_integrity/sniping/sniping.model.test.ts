// F04.S02.M02 property test against an independent reference model (TEST-PS-038-09.T03): 100 000 bid sequences in <= 60 s.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { MAX_EXTENSIONS, MAX_TOTAL_EXTENSION_MS, SOFTCLOSE_V1, decideExtension, effectiveHostTimeMs, type TriggerKind } from './index.ts';

const SCHEDULED_MS = Date.parse('2026-11-12T10:00:00.000Z');
const WINDOW = 120_000;
const STEP = 120_000;
const CAP = 30;
/** Every fc.assert pins its seed (repo convention): a failing run reproduces exactly and the suite cannot flake on draws. */
const SEED_RANDOM = 20261201;
const SEED_ADAPTIVE = 20261202;
const SEED_QUALIFYING = 20261203;
const SEED_DENSE = 20261204;

interface Bid {
  /** Milliseconds the wall clock moves before this bid; negative values are NTP steps backwards. */
  readonly gap: number;
  readonly kind: TriggerKind;
  readonly visible: boolean;
  /** Host time of the newest ledger entry as seen by this bid, ahead of the clock by this much (absent: none). */
  readonly ledgerAhead?: number | undefined;
}

/** Straight-line model of the spec text, written without sharing code with the implementation. */
function model(bids: readonly Bid[]): { end: number; seqs: number[] } {
  let now = SCHEDULED_MS - 180_000;
  let last = Number.NEGATIVE_INFINITY;
  let end = SCHEDULED_MS;
  const seqs: number[] = [];
  for (const b of bids) {
    now += b.gap;
    const ledger = b.ledgerAhead === undefined ? Number.NEGATIVE_INFINITY : now + b.ledgerAhead;
    const host = Math.max(now, ledger, last);
    last = host;
    if (host >= end) continue; // the bid path refuses bids at or after the end
    const bidderSubmitted = b.kind === 'manual' || b.kind === 'proxy';
    if (bidderSubmitted && b.visible && end - host <= WINDOW && seqs.length < CAP) {
      end += STEP;
      seqs.push(seqs.length + 1);
    }
  }
  return { end, seqs };
}

function implementation(bids: readonly Bid[]): { end: number; seqs: number[]; hostTimes: number[] } {
  let now = SCHEDULED_MS - 180_000;
  let last: number | undefined;
  let end = SCHEDULED_MS;
  let count = 0;
  const seqs: number[] = [];
  const hostTimes: number[] = [];
  for (const b of bids) {
    now += b.gap;
    const host = effectiveHostTimeMs(now, b.ledgerAhead === undefined ? undefined : now + b.ledgerAhead, last);
    last = host;
    if (host >= end) continue;
    const d = decideExtension({ rules: SOFTCLOSE_V1, triggerKind: b.kind, hasVisibleAmount: b.visible, hostTimeMs: host, currentEndsAtMs: end, extensionCount: count });
    if (d.extend) {
      end = d.newEndsAtMs;
      count = d.seq;
      seqs.push(d.seq);
      hostTimes.push(host);
    }
  }
  return { end, seqs, hostTimes };
}

describe('F04.S02.M02 reference model', () => {
  it('TEST-PS-038-09.T03 matches the reference model for 100000 random bid sequences within 60 s', () => {
    const bid = fc.record({
      gap: fc.oneof(
        { weight: 3, arbitrary: fc.integer({ min: 0, max: 600 }) },
        { weight: 1, arbitrary: fc.integer({ min: 0, max: 140_000 }) },
        { weight: 1, arbitrary: fc.integer({ min: -90_000, max: -1 }) }, // clock steps backwards
      ),
      kind: fc.constantFrom<TriggerKind>('manual', 'manual', 'manual', 'proxy', 'auto', 'retraction'),
      visible: fc.boolean(),
      ledgerAhead: fc.option(fc.integer({ min: 0, max: 130_000 }), { nil: undefined, freq: 4 }),
    });
    const started = Date.now();
    fc.assert(
      fc.property(fc.array(bid, { maxLength: 40 }), (bids) => {
        const m = model(bids);
        const i = implementation(bids);
        expect(i.end).toBe(m.end);
        expect(i.seqs).toEqual(m.seqs);
        expect(i.seqs).toEqual(Array.from({ length: i.seqs.length }, (_, k) => k + 1));
        expect(i.end - SCHEDULED_MS).toBeLessThanOrEqual(MAX_TOTAL_EXTENSION_MS);
        expect(i.end - SCHEDULED_MS).toBe(i.seqs.length * STEP);
        expect(i.seqs.length).toBeLessThanOrEqual(MAX_EXTENSIONS);
        for (let k = 1; k < i.hostTimes.length; k++) expect(i.hostTimes[k]!).toBeGreaterThanOrEqual(i.hostTimes[k - 1]!);
      }),
      { numRuns: 100_000, seed: SEED_RANDOM },
    );
    expect(Date.now() - started).toBeLessThan(60_000);
  }, 90_000);

  it('TEST-PS-038-09.T03 an always-qualifying bidder reaches the cap deterministically and nothing extends after it', () => {
    // 30 manual visible bids, each exactly at the opening of the current window, use every extension; the 31st and later
    // qualifying bids (window start, 1 ms before the end) are accepted without moving the end
    const bids: Bid[] = [];
    let now = SCHEDULED_MS - 180_000;
    let end = SCHEDULED_MS;
    for (let k = 0; k < CAP; k++) {
      const target = Math.max(now, end - WINDOW);
      bids.push({ gap: target - now, kind: 'manual', visible: true });
      now = target;
      end += STEP;
    }
    const atCap = implementation(bids);
    expect(atCap.seqs).toEqual(Array.from({ length: CAP }, (_, k) => k + 1));
    expect(atCap.end).toBe(SCHEDULED_MS + MAX_TOTAL_EXTENSION_MS);
    expect(model(bids)).toEqual({ end: atCap.end, seqs: atCap.seqs });
    for (const lateOffset of [WINDOW, 60_000, 1_000, 1]) {
      const more: Bid[] = [...bids, { gap: end - lateOffset - now, kind: 'manual', visible: true }];
      const after = implementation(more);
      expect(after.end, `offset ${lateOffset}`).toBe(atCap.end);
      expect(after.seqs).toHaveLength(CAP);
      expect(model(more).end).toBe(atCap.end);
    }
  });

  it('TEST-PS-038-09.T03 a qualifying adversary of any length ends at exactly min(bids, 30) extensions (property)', () => {
    // every step lands 0..1000 ms after the window opened, so each bidder-submitted visible bid qualifies until the cap
    const step = fc.record({ jitter: fc.integer({ min: 0, max: 1_000 }), kind: fc.constantFrom<TriggerKind>('manual', 'proxy') });
    fc.assert(
      fc.property(fc.array(step, { minLength: 1, maxLength: 70 }), (steps) => {
        const bids: Bid[] = [];
        let now = SCHEDULED_MS - 180_000;
        let end = SCHEDULED_MS;
        for (const s of steps) {
          const target = Math.max(now, end - WINDOW + s.jitter);
          bids.push({ gap: target - now, kind: s.kind, visible: true });
          now = target;
          if (bids.length <= CAP) end += STEP; // qualifying by construction until the cap
        }
        const i = implementation(bids);
        const expectedCount = Math.min(steps.length, CAP);
        expect(i.seqs).toEqual(Array.from({ length: expectedCount }, (_, k) => k + 1));
        expect(i.end).toBe(SCHEDULED_MS + expectedCount * STEP);
        expect(model(bids)).toEqual({ end: i.end, seqs: i.seqs });
      }),
      { numRuns: 400, seed: SEED_QUALIFYING },
    );
  });

  it('TEST-PS-038-09.T03 matches the reference model for adaptive adversaries with mixed trigger kinds, clock steps and ledger times', () => {
    // each step aims at the opening of the current window (end - 120000) with a jitter around it
    const step = fc.record({
      jitter: fc.integer({ min: -400, max: 400 }),
      kind: fc.constantFrom<TriggerKind>('manual', 'manual', 'manual', 'manual', 'manual', 'proxy', 'auto', 'retraction'),
      visible: fc.boolean(),
      clockBack: fc.option(fc.integer({ min: 1, max: 30_000 }), { nil: undefined, freq: 6 }),
      ledgerAhead: fc.option(fc.integer({ min: 0, max: 5_000 }), { nil: undefined, freq: 4 }),
    });
    fc.assert(
      fc.property(fc.array(step, { minLength: 25, maxLength: 60 }), (steps) => {
        const bids: Bid[] = [];
        let now = SCHEDULED_MS - 180_000;
        let end = SCHEDULED_MS;
        for (const s of steps) {
          const target = Math.max(now, end - WINDOW + s.jitter) - (s.clockBack ?? 0);
          bids.push({ gap: target - now, kind: s.kind, visible: s.visible || s.kind === 'manual', ledgerAhead: s.ledgerAhead });
          now = target;
          end = model(bids).end;
        }
        const m = model(bids);
        const i = implementation(bids);
        expect(i.end).toBe(m.end);
        expect(i.seqs).toEqual(m.seqs);
        expect(i.end - SCHEDULED_MS).toBeLessThanOrEqual(MAX_TOTAL_EXTENSION_MS);
        for (let k = 1; k < i.hostTimes.length; k++) expect(i.hostTimes[k]!).toBeGreaterThanOrEqual(i.hostTimes[k - 1]!);
      }),
      { numRuns: 400, seed: SEED_ADAPTIVE },
    );
  }, 90_000);

  it('TEST-PS-038-09.T03 never ends later than scheduled end plus 60 minutes for dense adversarial sequences', () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: -2_000, max: 5_000 }), { minLength: 1, maxLength: 5_000 }), (gaps) => {
        const bids: Bid[] = gaps.map((gap) => ({ gap, kind: 'manual', visible: true }));
        const i = implementation(bids);
        expect(i.end).toBeLessThanOrEqual(SCHEDULED_MS + MAX_TOTAL_EXTENSION_MS);
        expect(i.seqs.length).toBeLessThanOrEqual(CAP);
      }),
      { numRuns: 300, seed: SEED_DENSE },
    );
  });
});
