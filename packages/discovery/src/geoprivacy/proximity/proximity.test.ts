import { describe, expect, it, vi } from 'vitest';
import { defineCommand, z } from '@classrup/kernel';
import { createTestKernel, testDid } from '@classrup/kernel/testing';
import { snap } from '../coarse/index.ts';
import { locationDefinitions } from '../location/index.ts';
import { upsertSearchDocument, type IndexProjectionInput } from '../../search/index_ops/index.ts';
import {
  bucketize,
  createProximityBudget,
  DISTANCE_BUCKET_LABELS,
  proximityDefinitions,
  type ProximityOptions,
  type ProximitySearchResult,
} from './index.ts';

const CAT_A = '0195aaaa-0000-7000-8000-000000000001';
const DOC_1 = '0195aaaa-0000-7000-8000-000000000401';
const DOC_2 = '0195aaaa-0000-7000-8000-000000000402';
const DOC_3 = '0195aaaa-0000-7000-8000-000000000403';
const AUTHOR_1 = testDid('proxAuthor1');
const AUTHOR_2 = testDid('proxAuthor2');
const AUTHOR_BLOCKED = testDid('proxBlocked');

function val<T>(res: { ok: boolean; value?: { value: unknown }; error?: unknown }): T {
  if (!res.ok) throw new Error(JSON.stringify(res.error));
  return res.value!.value as T;
}
const code = (res: { ok: boolean; error?: { code: string } }) => (res.ok ? 'ok' : res.error?.code);

function docProj(overrides: Partial<IndexProjectionInput> = {}): IndexProjectionInput {
  return {
    sourceId: DOC_1,
    sourceRevision: 1,
    authorDid: AUTHOR_1,
    projectionCid: 'cid-prox-1',
    origin: 'fetched',
    listingKind: 'sell',
    title: 'City Bike',
    description: 'Sturdy commuter bicycle in great condition.',
    tags: ['bike'],
    categoryId: CAT_A,
    priceMinor: 20000,
    currency: 'EUR',
    condition: 'good',
    barterAcceptable: true,
    inStock: true,
    geoCell: 'u4pru',
    claimedPublishedAt: '2026-11-04T09:00:00.000Z',
    expiresAt: '2026-12-04T10:00:00.000Z',
    ...overrides,
  };
}

function setup(opts: ProximityOptions = {}) {
  const k = createTestKernel({ start: '2026-11-04T10:00:00.000Z' });
  const principal = k.actor.kind === 'user' ? k.actor.id : '';
  const surface = opts.surface ?? 'vault';
  const tenantId = surface === 'vault' ? principal : 'relay-1';
  const resolvedOpts: ProximityOptions = {
    surface,
    ...(surface === 'vault' ? { localPrincipal: () => principal } : { relayId: 'relay.example.org' }),
    ...opts,
  };
  const seed = defineCommand({
    name: 'test.prox.seed',
    module: 'F06.S02.M03',
    capability: 'discovery.search_document.rebuild',
    idempotent: false,
    input: z.strictObject({ proj: z.unknown() }),
    handler(ctx, input) {
      return upsertSearchDocument(ctx.tx, ctx, input.proj as IndexProjectionInput, { surface });
    },
  });
  k.registry.add(
    ...locationDefinitions({ localPrincipal: () => principal }).all,
    ...proximityDefinitions(resolvedOpts).all,
    seed,
  );
  const call = { actor: k.actor, tenantId };
  const anonCall = { actor: { kind: 'anonymous' as const }, tenantId };
  return { k, principal, tenantId, call, anonCall };
}

describe('F06.S02.M03 Proximity queries (CTR-PRV-001:PRV-2)', () => {
  it('buckets distances cell-to-cell only, rejects coordinates & >5-char cells, and preserves same-cell invariance', async () => {
    const f = setup({ isBlocked: (did) => did === AUTHOR_BLOCKED });
    await f.k.cmd('test.prox.seed', { proj: docProj({ sourceId: DOC_1, projectionCid: 'cid-1', geoCell: 'u4pru' }) }, f.call);
    await f.k.cmd('test.prox.seed', { proj: docProj({ sourceId: DOC_2, projectionCid: 'cid-2', authorDid: AUTHOR_2, geoCell: 'u4pr', title: 'Region L1 Listing' }) }, f.call);
    await f.k.cmd('test.prox.seed', { proj: docProj({ sourceId: DOC_3, projectionCid: 'cid-3', authorDid: AUTHOR_BLOCKED, geoCell: 'u4pru', title: 'Blocked Seller Item' }) }, f.call);

    // Rejects raw coordinates, 6-char center, radius < 5, and non-allowed radii (7, 200).
    expect(code(await f.k.ask('discovery.proximity.search', { centerCell: 'u4pru', radiusKm: 10, lat: 57.64911, lon: 10.40744 }, f.call))).toBe('VALIDATION_FAILED');
    expect(code(await f.k.ask('discovery.proximity.search', { centerCell: 'u4pruy', radiusKm: 10 }, f.call))).toBe('DISCOVERY_CENTER_TOO_PRECISE');
    expect(code(await f.k.ask('discovery.proximity.search', { centerCell: 'u4pru', radiusKm: 1 }, f.call))).toBe('DISCOVERY_RADIUS_TOO_SMALL');
    expect(code(await f.k.ask('discovery.proximity.search', { centerCell: 'u4pru', radiusKm: 7 }, f.call))).toBe('DISCOVERY_RADIUS_NOT_ALLOWED');
    expect(code(await f.k.ask('discovery.proximity.search', { centerCell: 'u4pru', radiusKm: 200 }, f.call))).toBe('DISCOVERY_RADIUS_NOT_ALLOWED');

    // L1 document excluded at 10 km, included at 25 km; blocked author never returned.
    const r10 = val<ProximitySearchResult>(await f.k.ask('discovery.proximity.search', { centerCell: 'u4pru', radiusKm: 10 }, f.call));
    expect(r10.items.map((i) => i.sourceId)).toEqual([DOC_1]);
    expect(r10.items[0]!.distanceBucket).toBe('lt5');
    expect(DISTANCE_BUCKET_LABELS[r10.items[0]!.distanceBucket]).toBe('<5 km');
    expect(JSON.stringify(r10)).not.toContain('lat');
    expect(JSON.stringify(r10)).not.toContain('lon');
    expect(r10.items[0]).not.toHaveProperty('distanceKm');

    const r25 = val<ProximitySearchResult>(await f.k.ask('discovery.proximity.search', { centerCell: 'u4pru', radiusKm: 25 }, f.call));
    expect(r25.items.map((i) => i.sourceId).sort()).toEqual([DOC_1, DOC_2]);

    // Same-cell invariance: two different points inside u4pru snap to u4pru and give identical items.
    const cA = snap(57.64911, 10.40744, 'L2');
    const cB = snap(57.64100, 10.40100, 'L2');
    expect(cA.ok && cB.ok && cA.value === cB.value).toBe(true);
    const resA = val<ProximitySearchResult>(await f.k.ask('discovery.proximity.search', { centerCell: cA.ok ? cA.value : '', radiusKm: 25 }, f.call));
    const resB = val<ProximitySearchResult>(await f.k.ask('discovery.proximity.search', { centerCell: cB.ok ? cB.value : '', radiusKm: 25 }, f.call));
    expect(resA.items).toEqual(resB.items);

    // bucketize rejects 6-char cells.
    expect(code(bucketize('u4pruy', 'u4pru'))).toBe('DISCOVERY_PRECISION_FORBIDDEN');
  });

  it('derives default center from vault publicLevel (L1 -> 4-char, L0 -> DISCOVERY_CENTER_REQUIRED) and guards finer centers', async () => {
    const f = setup({ enforcePublicLevelConfirmation: true });
    await f.k.cmd('test.prox.seed', { proj: docProj({ sourceId: DOC_1, geoCell: 'u4pru' }) }, f.call);

    // No home set -> DISCOVERY_CENTER_REQUIRED.
    expect(code(await f.k.ask('discovery.proximity.search', { radiusKm: 25 }, f.call))).toBe('DISCOVERY_CENTER_REQUIRED');

    // Set home at L1: default center is 4-char 'u4pr', works at 25 km; explicit 5-char center requires confirmation.
    expect(code(await f.k.cmd('discovery.location_setting.set_home', { cell5: 'u4pru', publicLevel: 'L1', entryMode: 'map_tile' }, f.call))).toBe('ok');
    const defaultRes = val<ProximitySearchResult>(await f.k.ask('discovery.proximity.search', { radiusKm: 25 }, f.call));
    expect(defaultRes.items).toHaveLength(1);
    expect(code(await f.k.ask('discovery.proximity.search', { centerCell: 'u4pru', radiusKm: 10 }, f.call))).toBe('PRECONDITION_FAILED');
    const confirmed = val<ProximitySearchResult>(await f.k.ask('discovery.proximity.search', { centerCell: 'u4pru', radiusKm: 10, confirmFinerCenter: true }, f.call));
    expect(confirmed.items).toHaveLength(1);
  });

  it('enforces anonymous L1/25km rules, distinct-center budget (2/h), per-minute caps, and pattern detection on relays', async () => {
    const onPatternSignal = vi.fn();
    const budget = createProximityBudget({ newCentersPerHour: 2, newCentersPer24h: 5, anonymousPerMinute: 3, onPatternSignal });
    const f = setup({ surface: 'relay', budget });
    await f.k.cmd('test.prox.seed', { proj: docProj({ origin: 'relay_published', geoCell: 'u4pru' }) }, f.call);

    // Anonymous caller rejected on L2 5-char center or radius < 25 km.
    expect(code(await f.k.ask('discovery.proximity.search', { centerCell: 'u4pru', radiusKm: 25 }, f.anonCall))).toBe('DISCOVERY_CENTER_TOO_PRECISE');
    expect(code(await f.k.ask('discovery.proximity.search', { centerCell: 'u4pr', radiusKm: 10 }, f.anonCall))).toBe('DISCOVERY_RADIUS_TOO_SMALL');

    // Anonymous caller allowed on L1 4-char center and radius >= 25 km; 3rd distinct center in 1h is rate limited.
    expect(code(await f.k.ask('discovery.proximity.search', { centerCell: 'u4pr', radiusKm: 25 }, f.anonCall))).toBe('ok');
    expect(code(await f.k.ask('discovery.proximity.search', { centerCell: 'u4px', radiusKm: 25 }, f.anonCall))).toBe('ok');
    const thirdCenter = await f.k.ask('discovery.proximity.search', { centerCell: 'c2b2', radiusKm: 25 }, f.anonCall);
    expect(code(thirdCenter)).toBe('RATE_LIMITED');
    expect(!thirdCenter.ok && thirdCenter.error.params['reason']).toBe('center_changes');

    // Same known center counts toward per-minute limit (3/min): 3rd ok, 4th RATE_LIMITED per_minute.
    expect(code(await f.k.ask('discovery.proximity.search', { centerCell: 'u4pr', radiusKm: 25 }, f.anonCall))).toBe('ok');
    const fourthMin = await f.k.ask('discovery.proximity.search', { centerCell: 'u4pr', radiusKm: 25 }, f.anonCall);
    expect(code(fourthMin)).toBe('RATE_LIMITED');
    expect(!fourthMin.ok && fourthMin.error.params['reason']).toBe('per_minute');

    // Advance 1 hour: center budget recovers.
    f.k.clock.advance(3_600_001);
    expect(code(await f.k.ask('discovery.proximity.search', { centerCell: 'c2b2', radiusKm: 25 }, f.anonCall))).toBe('ok');

    // Pattern detector (>8 queries over >=4 distinct nearby centers within 1 hour triggers signal).
    const patternBudget = createProximityBudget({ newCentersPerHour: 10, newCentersPer24h: 20, onPatternSignal });
    const nearbyCenters = ['u4pru', 'u4prv', 'u4prs', 'u4prt'];
    let lastPattern = false;
    for (let i = 0; i < 9; i++) {
      const r = patternBudget.consume({
        callerKey: 'probe-1',
        callerClass: 'token',
        centerCell: nearbyCenters[i % nearbyCenters.length]!,
        now: 1_700_000_000_000 + i * 1000,
      });
      if (r.ok && r.value.patternDetected) lastPattern = true;
    }
    expect(lastPattern).toBe(true);
    expect(onPatternSignal).toHaveBeenCalledTimes(1);
  });
});
