import { describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import { defineCommand, z } from '@classrup/kernel';
import { createTestKernel, testDid } from '@classrup/kernel/testing';
import { locationDefinitions } from '../../geoprivacy/location/index.ts';
import { createProximityBudget, proximityDefinitions } from '../../geoprivacy/proximity/index.ts';
import { upsertSearchDocument, type IndexProjectionInput, type SearchDocument } from '../index_ops/index.ts';
import { publicListingSchema, type PublicListingProjection, type VerifiedStatement } from '../index.ts';
import {
  evaluateSavedSearchesForDocument,
  sanitizeQueryText,
  savedSearchMatchRepo,
  searchQueryDefinitions,
  type SearchQueryOptions,
  type SearchQueryResult,
} from './index.ts';

const CAT_A = '0195aaaa-0000-7000-8000-000000000001';
const DOC_1 = '0195aaaa-0000-7000-8000-000000000501';
const DOC_2 = '0195aaaa-0000-7000-8000-000000000502';
const DOC_3 = '0195aaaa-0000-7000-8000-000000000503';
const AUTHOR_1 = testDid('qAuthor1');
const AUTHOR_2 = testDid('qAuthor2');
const AUTHOR_BLOCKED = testDid('qBlocked');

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
    projectionCid: 'cid-q-1',
    origin: 'own',
    listingKind: 'sell',
    title: 'Trek Road Bike 56cm',
    description: 'Lightweight carbon road bike, well maintained.',
    tags: ['road', 'bike'],
    categoryId: CAT_A,
    priceMinor: 25000,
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

function vaultFixture(extra: Partial<SearchQueryOptions> = {}) {
  const k = createTestKernel({ start: '2026-11-04T10:00:00.000Z' });
  const principal = k.actor.kind === 'user' ? k.actor.id : '';
  const opts: SearchQueryOptions = {
    surface: 'vault',
    localPrincipal: () => principal,
    isBlocked: (did) => did === AUTHOR_BLOCKED,
    pullRelays: () => ['relay.example.org'],
    ...extra,
  };
  const seed = defineCommand({
    name: 'test.query.seed',
    module: 'F06.S01.M02',
    capability: 'discovery.search_document.rebuild',
    idempotent: false,
    input: z.strictObject({ proj: z.unknown() }),
    handler(ctx, input) {
      return upsertSearchDocument(ctx.tx, ctx, input.proj as IndexProjectionInput, { surface: 'vault' });
    },
  });
  const evalCmd = defineCommand({
    name: 'test.query.eval_saved',
    module: 'F06.S01.M02',
    capability: 'discovery.saved_search.write_own',
    idempotent: false,
    input: z.strictObject({ doc: z.unknown() }),
    handler(ctx, input) {
      return evaluateSavedSearchesForDocument(ctx.tx, ctx, input.doc as SearchDocument, opts);
    },
  });
  k.registry.add(
    ...locationDefinitions({ localPrincipal: () => principal }).all,
    ...searchQueryDefinitions(opts).all,
    seed,
    evalCmd,
  );
  const call = { actor: k.actor, tenantId: principal };
  return { k, principal, call };
}

describe('F06.S01.M02 Search query & saved searches', () => {
  it('sanitizes FTS5 operators, quotes every term, enforces limits, and survives adversarial fuzzing', () => {
    const q = sanitizeQueryText('road bike "56 cm" OR NEAR title:hack "unbalanced');
    expect(q.ok).toBe(true);
    if (q.ok) {
      expect(q.value.ftsExpression).toBe('"road" "bike" "56 cm" "OR" "NEAR" "title hack" "unbalanced"');
    }
    expect(code(sanitizeQueryText('a'.repeat(201)))).toBe('DISCOVERY_QUERY_INVALID');
    expect(code(sanitizeQueryText('t1 t2 t3 t4 t5 t6 t7 t8 t9 t10 t11 t12 t13'))).toBe('DISCOVERY_QUERY_INVALID');
    expect(code(sanitizeQueryText('a'.repeat(65)))).toBe('DISCOVERY_QUERY_INVALID');
    expect(code(sanitizeQueryText('"""'))).toBe('DISCOVERY_QUERY_INVALID');
    expect(sanitizeQueryText('')).toMatchObject({ ok: true, value: { hasTerms: false, terms: [] } });

    fc.assert(fc.property(fc.string({ maxLength: 260 }), (raw) => {
      const res = sanitizeQueryText(raw);
      if (res.ok && res.value.hasTerms) {
        expect(res.value.terms.length).toBeLessThanOrEqual(12);
        // Every term in ftsExpression is enclosed in double quotes.
        expect(res.value.ftsExpression.startsWith('"') && res.value.ftsExpression.endsWith('"')).toBe(true);
      }
    }), { numRuns: 300, seed: 46 });
  });

  it('manages SavedSearch CRUD, 25-search cap, pause/resume watermark, delete cleanup, and L1-only pull scope', async () => {
    const f = vaultFixture();
    await f.k.cmd('discovery.location_setting.set_home', { cell5: 'c2b2q', publicLevel: 'L1', entryMode: 'map_tile' }, f.call);

    // Rejects 6-char centerCell and invalid radiusKm.
    expect(code(await f.k.cmd('discovery.saved_search.create', {
      name: 'Too Fine',
      centerCell: 'u4pruy',
      radiusKm: 10,
      alertMode: 'instant',
    }, f.call))).toBe('DISCOVERY_PRECISION_FORBIDDEN');
    expect(code(await f.k.cmd('discovery.saved_search.create', {
      name: 'Too Small',
      centerCell: 'u4pru',
      radiusKm: 3,
      alertMode: 'instant',
    }, f.call))).toBe('DISCOVERY_RADIUS_TOO_SMALL');

    const created = val<{ savedSearchId: string; revision: number; watermarkAt: string }>(
      await f.k.cmd('discovery.saved_search.create', {
        name: 'Road bikes',
        queryText: 'road bike',
        filters: { price: { currency: 'EUR', max: '30000' } },
        centerCell: 'u4pru',
        radiusKm: 10,
        alertMode: 'instant',
      }, f.call),
    );
    expect(created.revision).toBe(1);

    // Pull scope reveals ONLY L1 4-character cells (u4pr, c2b2) and never text, filters, or search IDs!
    const scope = val<{ relays: string[]; cells4: string[]; intervalMinutes: number }>(
      await f.k.ask('discovery.saved_search.get_pull_scope', {}, f.call),
    );
    expect(scope.relays).toEqual(['relay.example.org']);
    expect(scope.intervalMinutes).toBe(30);
    expect(scope.cells4.every((c) => c.length === 4)).toBe(true);
    expect(scope.cells4).toContain('u4pr');
    expect(scope.cells4).toContain('c2b2');
    expect(JSON.stringify(scope)).not.toContain('road bike');
    expect(JSON.stringify(scope)).not.toContain(created.savedSearchId);

    // Pause then advance clock then resume: watermarkAt moves to resume time.
    const paused = val<{ revision: number; watermarkAt: string }>(
      await f.k.cmd('discovery.saved_search.update', { savedSearchId: created.savedSearchId, expectedRevision: 1, status: 'paused' }, f.call),
    );
    expect(paused.watermarkAt).toBe(created.watermarkAt);
    f.k.clock.advance(60_000);
    const resumed = val<{ revision: number; watermarkAt: string }>(
      await f.k.cmd('discovery.saved_search.update', { savedSearchId: created.savedSearchId, expectedRevision: 2, status: 'active' }, f.call),
    );
    expect(resumed.watermarkAt).toBe('2026-11-04T10:01:00.000Z');

    // Evaluate post-watermark matching doc -> emits 1 matched event; non-matching price & pre-watermark doc do NOT alert.
    f.k.clock.advance(1000);
    const seedRes = val<{ document: SearchDocument }>(await f.k.cmd('test.query.seed', { proj: docProj() }, f.call));
    const eval1 = val<{ matchedSearchIds: string[] }>(await f.k.cmd('test.query.eval_saved', { doc: seedRes.document }, f.call));
    expect(eval1.matchedSearchIds).toEqual([created.savedSearchId]);
    // Replay of same doc is a no-op.
    const evalDup = val<{ matchedSearchIds: string[] }>(await f.k.cmd('test.query.eval_saved', { doc: seedRes.document }, f.call));
    expect(evalDup.matchedSearchIds).toEqual([]);
    // Over-priced doc rejected by confirmation check.
    const expensive = val<{ document: SearchDocument }>(
      await f.k.cmd('test.query.seed', { proj: docProj({ sourceId: DOC_2, projectionCid: 'cid-2', priceMinor: 50000 }) }, f.call),
    );
    expect(val<{ matchedSearchIds: string[] }>(await f.k.cmd('test.query.eval_saved', { doc: expensive.document }, f.call)).matchedSearchIds).toEqual([]);

    // Evaluation bumped revision to 4; stale revision 3 returns CONFLICT_REVISION, delete at 4 removes match bookkeeping and transitions to terminal deleted state.
    expect(code(await f.k.cmd('discovery.saved_search.delete', { savedSearchId: created.savedSearchId, expectedRevision: 3 }, f.call))).toBe('CONFLICT_REVISION');
    expect(val<{ deleted: boolean }>(
      await f.k.cmd('discovery.saved_search.delete', { savedSearchId: created.savedSearchId, expectedRevision: 4 }, f.call),
    ).deleted).toBe(true);
    expect(await f.k.storage.read((tx) => tx.records.get(f.principal, savedSearchMatchRepo.type, `${created.savedSearchId}/${seedRes.document.id}`))).toBeUndefined();
    expect(code(await f.k.cmd('discovery.saved_search.update', { savedSearchId: created.savedSearchId, expectedRevision: 5, name: 'Resurrect' }, f.call))).toBe('CONFLICT_STATE');

    // Enforce 25 non-deleted saved search cap (26th -> DISCOVERY_SAVED_SEARCH_LIMIT).
    for (let i = 0; i < 25; i++) {
      expect(code(await f.k.cmd('discovery.saved_search.create', { name: `Search ${i}`, alertMode: 'off' }, f.call))).toBe('ok');
    }
    expect(code(await f.k.cmd('discovery.saved_search.create', { name: 'Search 26', alertMode: 'off' }, f.call))).toBe('DISCOVERY_SAVED_SEARCH_LIMIT');

    const listed = val<{ items: unknown[] }>(await f.k.ask('discovery.saved_search.list', { limit: 25 }, f.call));
    expect(listed.items).toHaveLength(25);
  });

  it('runs local + relay search sections, verifies relay projections, drops forgeries, deduplicates higher revision, and enforces shared relay proximity budget', async () => {
    const onHigherRelayRevision = vi.fn();
    const validListingV2: PublicListingProjection = publicListingSchema.parse({
      listingId: DOC_1,
      ownerId: AUTHOR_1,
      revision: 2,
      kind: 'sell',
      title: 'Trek Road Bike 56cm Updated',
      description: 'Updated description verified from signed projection.',
      categoryId: CAT_A,
      condition: 'like_new',
      tags: ['road', 'bike'],
      locale: 'en',
      regionCell: 'u4pru',
      barterOptIn: true,
      availability: 'available',
      value: { amount: '24000', currency: 'EUR' },
      expiresAt: '2026-12-04T10:00:00.000Z',
    });
    const relayOnlyListing: PublicListingProjection = publicListingSchema.parse({
      listingId: DOC_2,
      ownerId: AUTHOR_2,
      revision: 1,
      kind: 'sell',
      title: 'Verified Relay Bike',
      description: 'Genuine signed relay listing description.',
      categoryId: CAT_A,
      condition: 'good',
      tags: ['bike'],
      locale: 'en',
      regionCell: 'u4prv',
      barterOptIn: false,
      availability: 'available',
      value: { amount: '18000', currency: 'EUR' },
      expiresAt: '2026-12-04T10:00:00.000Z',
    });

    const f = vaultFixture({
      onHigherRelayRevision,
      verifyEnvelope: async (e) => {
        const env = e as VerifiedStatement & { valid?: boolean };
        if (env.valid === false) throw new Error('invalid signature');
        return env;
      },
      queryRelay: async () => ({
        relayId: 'relay.example.org',
        nextCursor: 'relay-cur-2',
        items: [
          // Overlapping higher revision (v2) -> merged into local section with both provenances.
          {
            documentId: 'relay-doc-1',
            sourceId: DOC_1,
            sourceRevision: 2,
            projectionCid: 'cid-v2',
            authorDid: AUTHOR_1,
            title: 'UNTRUSTED RELAY TITLE',
            envelope: { valid: true, author: AUTHOR_1, type: 'classrup.bazaar.listing/v1', cid: 'cid-v2', seq: 2, payload: validListingV2 },
          },
          // Verified relay-only item -> rendered from verified projection, NOT untrusted summary title.
          {
            documentId: 'relay-doc-2',
            sourceId: DOC_2,
            sourceRevision: 1,
            projectionCid: 'cid-r2',
            authorDid: AUTHOR_2,
            title: 'FORGED SUMMARY TITLE',
            promoted: true,
            explain: [{ key: 'discovery.explain.promoted', params: {} }],
            envelope: { valid: true, author: AUTHOR_2, type: 'classrup.bazaar.listing/v1', cid: 'cid-r2', seq: 1, payload: relayOnlyListing },
          },
          // Missing envelope -> droppedUnverified +1.
          {
            documentId: 'relay-doc-missing',
            sourceId: DOC_3,
            sourceRevision: 1,
            projectionCid: 'cid-missing',
            authorDid: AUTHOR_2,
          },
          // Bad signature -> droppedUnverified +1.
          {
            documentId: 'relay-doc-bad',
            sourceId: DOC_3,
            sourceRevision: 1,
            projectionCid: 'cid-bad',
            authorDid: AUTHOR_2,
            envelope: { valid: false, author: AUTHOR_2, type: 'classrup.bazaar.listing/v1', cid: 'cid-bad', seq: 1, payload: relayOnlyListing },
          },
        ],
      }),
    });

    await f.k.cmd('test.query.seed', { proj: docProj() }, f.call);

    const res = val<SearchQueryResult>(await f.k.ask('discovery.search.query', {
      q: 'road bike',
      near: { centerCell: 'u4pru', radiusKm: 10 },
      source: 'both',
    }, f.call));

    expect(res.sections).toHaveLength(2);
    const localSec = res.sections[0]!;
    const relaySec = res.sections[1]!;
    expect(localSec.source).toBe('local');
    expect(localSec.items).toHaveLength(1);
    expect(localSec.items[0]!.title).toBe('Trek Road Bike 56cm Updated');
    expect(localSec.items[0]!.provenance).toEqual(['device', 'relay:relay.example.org']);
    expect(onHigherRelayRevision).toHaveBeenCalledTimes(1);

    expect(relaySec.source).toBe('relay');
    expect(relaySec.droppedUnverified).toBe(2);
    expect(relaySec.items).toHaveLength(1);
    expect(relaySec.items[0]!.title).toBe('Verified Relay Bike');
    expect(relaySec.items[0]!.promotedBy).toBe('relay.example.org');
    expect(res.nextCursor?.relay).toBe('relay-cur-2');

    // Relay timeout/error never blocks local results.
    const offline = vaultFixture({
      queryRelay: async () => { throw new Error('network down'); },
    });
    await offline.k.cmd('test.query.seed', { proj: docProj() }, offline.call);
    const offlineRes = val<SearchQueryResult>(await offline.k.ask('discovery.search.query', { q: 'bike', source: 'both' }, offline.call));
    expect(offlineRes.sections[0]!.status).toBe('ok');
    expect(offlineRes.sections[0]!.items).toHaveLength(1);
    expect(offlineRes.sections[1]!).toMatchObject({ source: 'relay', status: 'error', code: 'DEPENDENCY_UNAVAILABLE', items: [] });

    // Shared relay proximity budget (T20): alternating proximity.search and search.query near shares the 2/h center limit!
    const sharedBudget = createProximityBudget({ newCentersPerHour: 2, newCentersPer24h: 5 });
    const relayK = createTestKernel({ start: '2026-11-04T10:00:00.000Z' });
    relayK.registry.add(
      ...proximityDefinitions({ surface: 'relay', relayId: 'relay.example.org', budget: sharedBudget }).all,
      ...searchQueryDefinitions({ surface: 'relay', relayId: 'relay.example.org', proximityBudget: sharedBudget }).all,
    );
    const tokenCall = { actor: relayK.actor, tenantId: 'relay-1' };
    const anonCall = { actor: { kind: 'anonymous' as const }, tenantId: 'relay-1' };

    // Anonymous near with 5-char center -> DISCOVERY_CENTER_TOO_PRECISE.
    expect(code(await relayK.ask('discovery.search.query', { near: { centerCell: 'u4pru', radiusKm: 25 } }, anonCall))).toBe('DISCOVERY_CENTER_TOO_PRECISE');

    // 2 centers across proximity.search, then 3rd center on search.query near -> RATE_LIMITED (center_changes).
    expect(code(await relayK.ask('discovery.proximity.search', { centerCell: 'u4pru', radiusKm: 10 }, tokenCall))).toBe('ok');
    expect(code(await relayK.ask('discovery.proximity.search', { centerCell: 'c2b2q', radiusKm: 10 }, tokenCall))).toBe('ok');
    const limited = await relayK.ask('discovery.search.query', { near: { centerCell: 'dr5ru', radiusKm: 10 } }, tokenCall);
    expect(code(limited)).toBe('RATE_LIMITED');
    expect(!limited.ok && limited.error.params['reason']).toBe('center_changes');
  });
});
