// F15.S03.M02 WAL archive marker and continuity (V07, CTR-IOX-001 IOX-3 "WAL archiving"). Pure model: no SQLite, no files.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { checkWalContinuity, planWalSegment, type WalArchiveMarker } from './index.ts';

const marker = (over: Partial<WalArchiveMarker> = {}): WalArchiveMarker => ({ salt1: 11, salt2: 22, fromFrame: 1, toFrame: 100, checkpointedAfter: false, ...over });
const plan = (prev: WalArchiveMarker | undefined, observed: { salt1: number; salt2: number; mxFrame: number }) => {
  const r = planWalSegment(prev, observed);
  if (!r.ok) throw new Error(`unexpected ${r.error.code}`);
  return r.value;
};

describe('IOX-3 WAL archive marker planning', () => {
  it('IOX-3 first archive run copies frames 1..mxFrame and records no gap', () => {
    expect(plan(undefined, { salt1: 11, salt2: 22, mxFrame: 40 })).toEqual({ gap: false, segment: { salt1: 11, salt2: 22, fromFrame: 1, toFrame: 40, checkpointedAfter: false } });
    expect(plan(undefined, { salt1: 11, salt2: 22, mxFrame: 0 })).toEqual({ gap: false });
  });

  it('IOX-3 TEST-PS-120-09.T04 an archive run resumes from the last recorded toFrame and an unchanged WAL archives nothing (idempotent)', () => {
    const prev = marker({ toFrame: 100 });
    expect(plan(prev, { salt1: 11, salt2: 22, mxFrame: 130 })).toEqual({ gap: false, segment: { salt1: 11, salt2: 22, fromFrame: 101, toFrame: 130, checkpointedAfter: false } });
    expect(plan(prev, { salt1: 11, salt2: 22, mxFrame: 100 })).toEqual({ gap: false });
  });

  it('IOX-3 new salts after a checkpoint the previous segment recorded start at frame 1 without a gap', () => {
    const prev = marker({ toFrame: 900, checkpointedAfter: true });
    expect(plan(prev, { salt1: 12, salt2: 23, mxFrame: 5 })).toEqual({ gap: false, segment: { salt1: 12, salt2: 23, fromFrame: 1, toFrame: 5, checkpointedAfter: false } });
    expect(plan(prev, { salt1: 12, salt2: 23, mxFrame: 0 })).toEqual({ gap: false });
  });

  it('IOX-3 TEST-PS-120-09.T25 new salts without a recorded checkpoint are a gap (external checkpoint) and re-baseline at frame 1', () => {
    const prev = marker({ toFrame: 900, checkpointedAfter: false });
    expect(plan(prev, { salt1: 12, salt2: 23, mxFrame: 3 })).toEqual({ gap: true, segment: { salt1: 12, salt2: 23, fromFrame: 1, toFrame: 3, checkpointedAfter: false } });
    expect(plan(prev, { salt1: 12, salt2: 23, mxFrame: 0 })).toEqual({ gap: true });
  });

  it('IOX-3 a WAL that shrinks under unchanged salts is treated as a gap, never as silent progress', () => {
    const prev = marker({ toFrame: 900 });
    expect(plan(prev, { salt1: 11, salt2: 22, mxFrame: 10 }).gap).toBe(true);
  });

  it('IOX-3 refuses invalid observations without planning anything', () => {
    for (const bad of [{ salt1: -1, salt2: 0, mxFrame: 1 }, { salt1: 0, salt2: 0.5, mxFrame: 1 }, { salt1: 0, salt2: 0, mxFrame: Number.NaN }, { salt1: 0, salt2: 0, mxFrame: -3 }]) {
      const r = planWalSegment(undefined, bad);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('VALIDATION_FAILED');
    }
  });
});

describe('IOX-3 V07 WAL continuity', () => {
  it('IOX-3 TEST-PS-120-09.T25 V07 same salts require fromFrame = previous toFrame + 1', () => {
    const prev = marker({ toFrame: 100 });
    expect(checkWalContinuity(prev, marker({ fromFrame: 101, toFrame: 150 })).ok).toBe(true);
    for (const from of [100, 102, 1]) {
      const r = checkWalContinuity(prev, marker({ fromFrame: from, toFrame: 150 }));
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error.code).toBe('PLATFORM_BACKUP_WAL_GAP');
        expect(r.error.status).toBe(409);
      }
    }
  });

  it('IOX-3 V07 new salts need frame 1 and a checkpoint recorded by the previous segment; the first segment must start at frame 1', () => {
    const afterCheckpoint = marker({ toFrame: 100, checkpointedAfter: true });
    expect(checkWalContinuity(afterCheckpoint, marker({ salt1: 12, salt2: 23, fromFrame: 1, toFrame: 4 })).ok).toBe(true);
    expect(checkWalContinuity(afterCheckpoint, marker({ salt1: 12, salt2: 23, fromFrame: 2, toFrame: 4 })).ok).toBe(false);
    expect(checkWalContinuity(marker({ checkpointedAfter: false }), marker({ salt1: 12, salt2: 23, fromFrame: 1, toFrame: 4 })).ok).toBe(false);
    expect(checkWalContinuity(undefined, marker({ fromFrame: 1, toFrame: 7 })).ok).toBe(true);
    expect(checkWalContinuity(undefined, marker({ fromFrame: 2, toFrame: 7 })).ok).toBe(false);
    expect(checkWalContinuity(marker(), marker({ fromFrame: 101, toFrame: 100 })).ok).toBe(false);
  });

  it('IOX-3 TEST-PS-120-09.T03 property: every segment planned from observations continues the previous marker unless a gap is flagged', () => {
    fc.assert(
      fc.property(
        fc.array(fc.record({ newSalts: fc.boolean(), growth: fc.integer({ min: 0, max: 50 }), checkpoint: fc.boolean() }), { minLength: 1, maxLength: 40 }),
        (steps) => {
          let prev: WalArchiveMarker | undefined;
          let salts = { salt1: 1, salt2: 1 };
          let mx = 0;
          for (const s of steps) {
            if (s.newSalts) { salts = { salt1: salts.salt1 + 1, salt2: salts.salt2 + 3 }; mx = s.growth; } else { mx += s.growth; }
            const r = planWalSegment(prev, { ...salts, mxFrame: mx });
            if (!r.ok) return false;
            const seg = r.value.segment;
            if (seg) {
              const continuity = checkWalContinuity(prev, seg);
              // a segment is either contiguous per V07, or the plan said gap
              if (!continuity.ok && !r.value.gap) return false;
              prev = { ...seg, checkpointedAfter: s.checkpoint };
            }
          }
          return true;
        },
      ),
      { numRuns: 200 },
    );
  });
});
