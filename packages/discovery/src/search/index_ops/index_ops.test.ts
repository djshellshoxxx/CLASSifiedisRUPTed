import { describe, expect, it } from 'vitest';
import { defineCommand, ok, z, type SignedEnvelope } from '@classrup/kernel';
import { createTestKernel, testDid } from '@classrup/kernel/testing';
import { discoveryDefinitions, publicListingSchema, type PublicListingProjection, type VerifiedStatement } from '../index.ts';
import {
  DEAL_STATEMENT_TYPE,
  PAYMENT_ACK_STATEMENT_TYPE,
  PROMOTION_STATEMENT_TYPE,
  removeSearchDocument,
  searchDocumentKey,
  searchDocumentRepo,
  searchIndexDefinitions,
  searchRebuildStateRepo,
  upsertSearchDocument,
  type IndexProjectionInput,
  type PromotionConfig,
  type SearchIndexOptions,
} from './index.ts';

const CAT_A = '0195aaaa-0000-7000-8000-000000000001';
const LISTING_1 = '0195aaaa-0000-7000-8000-000000000011';
const LISTING_2 = '0195aaaa-0000-7000-8000-000000000012';
const LISTING_3 = '0195aaaa-0000-7000-8000-000000000013';
const PUB_1 = '0195aaaa-0000-7000-8000-000000000099';
const DEAL_1 = '0195aaaa-0000-7000-8000-000000000101';
const AUTHOR_A = testDid('authorA');
const OPERATOR_DID = testDid('relayOperator');
const RELAY_DID = testDid('relayKey');
const OTHER_DID = testDid('otherUser');

function val<T>(res: { ok: boolean; value?: { value: unknown }; error?: unknown }): T {
  if (!res.ok) throw new Error(JSON.stringify(res.error));
  return res.value!.value as T;
}
const code = (res: { ok: boolean; error?: { code: string } }) => (res.ok ? 'ok' : res.error?.code);

function sampleProjection(overrides: Partial<IndexProjectionInput> = {}): IndexProjectionInput {
  return {
    sourceId: LISTING_1,
    sourceRevision: 1,
    authorDid: AUTHOR_A,
    projectionCid: 'cid-listing-1',
    origin: 'relay_published',
    listingKind: 'sell',
    title: 'Vintage Road Bike',
    description: 'Clean steel road bike ready to ride.',
    tags: ['bike', 'road'],
    categoryId: CAT_A,
    priceMinor: 25000,
    currency: 'EUR',
    condition: 'good',
    barterAcceptable: true,
    inStock: true,
    geoCell: 'u4pru',
    claimedPublishedAt: '2026-11-04T09:00:00.000Z',
    expiresAt: '2026-12-04T10:00:00.000Z',
    envelope: { v: 1, type: 'classrup.bazaar.listing/v1', author: AUTHOR_A, cid: 'cid-listing-1' },
    relayReceipt: { receiptId: 'rcpt-1' },
    ...overrides,
  };
}

function relayFixture(extra: Partial<SearchIndexOptions> = {}) {
  const k = createTestKernel({ start: '2026-11-04T10:00:00.000Z' });
  const tenantId = 'relay-main';
  let seq = 1;
  const promoConfig: PromotionConfig = {
    relayId: 'relay.example.org',
    operatorDid: OPERATOR_DID,
    operatorKeys: [OPERATOR_DID],
    tiers: {
      boost_7d: { amount: '500', currency: 'EUR' },
      boost_14d: { amount: '900', currency: 'EUR' },
    },
  };
  const opts: SearchIndexOptions = {
    surface: 'relay',
    relayId: 'relay.example.org',
    relayAuthor: RELAY_DID,
    isOperator: (actorId, relayId) => actorId === OPERATOR_DID && relayId === 'relay.example.org',
    promotionConfig: () => promoConfig,
    verifyEnvelope: async (input) => input as VerifiedStatement,
    signPromotionStatement: async (payload): Promise<SignedEnvelope> => ({
      v: 1,
      type: PROMOTION_STATEMENT_TYPE,
      author: RELAY_DID,
      ts: new Date(k.clock.now()).toISOString(),
      seq: seq++,
      prev: null,
      payload,
      sig: 'sig-relay',
      cid: `cid-promo-${seq}`,
    }),
    ...extra,
  };
  const defs = searchIndexDefinitions(opts);
  const seed = defineCommand({
    name: 'test.index.upsert',
    module: 'F06.S01.M01',
    capability: 'discovery.search_document.rebuild',
    idempotent: false,
    input: z.strictObject({ proj: z.unknown() }),
    async handler(ctx, input) {
      return upsertSearchDocument(ctx.tx, ctx, input.proj as IndexProjectionInput, opts);
    },
  });
  const remove = defineCommand({
    name: 'test.index.remove',
    module: 'F06.S01.M01',
    capability: 'discovery.search_document.rebuild',
    idempotent: false,
    input: z.strictObject({ authorDid: z.string(), sourceId: z.string(), reason: z.string() }),
    handler(ctx, input) {
      return removeSearchDocument(ctx.tx, ctx, { authorDid: input.authorDid, sourceId: input.sourceId }, input.reason as never);
    },
  });
  k.registry.add(...defs.all, seed, remove);
  const opCall = { actor: { kind: 'user' as const, id: OPERATOR_DID, roles: ['operator'] }, tenantId };
  const anonCall = { actor: { kind: 'anonymous' as const }, tenantId };
  const otherCall = { actor: { kind: 'user' as const, id: OTHER_DID, roles: ['member'] }, tenantId };
  return { k, opts, opCall, anonCall, otherCall, tenantId };
}

describe('F06.S01.M01 Search index operations', () => {
  it('enforces coarse geohash-5 ceiling, NFC/bidi sanitization, body truncation, and sticky removals', async () => {
    const f = relayFixture({
      tenantLimits: () => ({ maxIndexedListingsPerPublisher: 2, allowedCurrencies: ['EUR'] }),
      evaluateProhibitedRule: ({ title }) => ({
        verdict: title.toLowerCase().includes('counterfeit') ? 'block' : 'allow',
        packsDigest: 'pack-1',
      }),
    });

    // Reject 6-char and 11-char geohash cells (N8).
    expect(code(await f.k.cmd('test.index.upsert', { proj: sampleProjection({ geoCell: 'u4pruy' }) }, f.opCall))).toBe('DISCOVERY_PRECISION_FORBIDDEN');
    expect(code(await f.k.cmd('test.index.upsert', { proj: sampleProjection({ geoCell: 'u4pruydqqvj' }) }, f.opCall))).toBe('DISCOVERY_PRECISION_FORBIDDEN');

    // Reject disallowed currency (V12) and blocked policy rule (V16).
    expect(code(await f.k.cmd('test.index.upsert', { proj: sampleProjection({ currency: 'CHF' }) }, f.opCall))).toBe('FEDERATION_CURRENCY_NOT_ALLOWED');
    expect(code(await f.k.cmd('test.index.upsert', { proj: sampleProjection({ title: 'Counterfeit watch' }) }, f.opCall))).toBe('DISCOVERY_POLICY_BLOCKED');

    // Accept valid L1 (4-char) projection with 5000-char body (truncated to 2000) and control/bidi chars stripped.
    const longDesc = 'a'.repeat(5000);
    const up = await f.k.cmd('test.index.upsert', {
      proj: sampleProjection({
        geoCell: 'u4pr',
        title: 'Cafe\u0301\u202E Road Bike\u0007',
        description: longDesc,
      }),
    }, f.opCall);
    expect(code(up)).toBe('ok');
    const row = await f.k.storage.read((tx) => tx.records.get(f.tenantId, searchDocumentRepo.type, searchDocumentKey(AUTHOR_A, LISTING_1)));
    const doc = row?.data as { title: string; body: string; geoCell: string; geoCell4: string };
    expect(doc.title).toBe('Café Road Bike');
    expect([...doc.body].length).toBe(2000);
    expect(doc.geoCell).toBe('u4pr');
    expect(doc.geoCell4).toBe('u4pr');

    // Stale revision rejected (V04).
    expect(code(await f.k.cmd('test.index.upsert', { proj: sampleProjection({ sourceRevision: 1 }) }, f.opCall))).toBe('DISCOVERY_SOURCE_STALE');

    // Per-author active cap of 2 enforced (V07): 2nd succeeds, 3rd refused with DISCOVERY_INDEX_CAP.
    expect(code(await f.k.cmd('test.index.upsert', { proj: sampleProjection({ sourceId: LISTING_2, projectionCid: 'cid-2' }) }, f.opCall))).toBe('ok');
    expect(code(await f.k.cmd('test.index.upsert', { proj: sampleProjection({ sourceId: LISTING_3, projectionCid: 'cid-3' }) }, f.opCall))).toBe('DISCOVERY_INDEX_CAP');

    // Tombstone removal clears title & body and stays sticky against newer revisions (V08).
    expect(code(await f.k.cmd('test.index.remove', { authorDid: AUTHOR_A, sourceId: LISTING_1, reason: 'tombstoned' }, f.opCall))).toBe('ok');
    const removedRow = await f.k.storage.read((tx) => tx.records.get(f.tenantId, searchDocumentRepo.type, searchDocumentKey(AUTHOR_A, LISTING_1)));
    expect((removedRow?.data as { title: unknown; body: unknown; status: string })).toMatchObject({ title: null, body: null, status: 'removed' });
    expect(code(await f.k.cmd('test.index.upsert', { proj: sampleProjection({ sourceRevision: 5 }) }, f.opCall))).toBe('DISCOVERY_SOURCE_REMOVED');
  });

  it('enforces deterministic promotion windows, V09 Deal+ack verification, clear_promotion, and public list_promotions', async () => {
    const f = relayFixture();
    await f.k.cmd('test.index.upsert', { proj: sampleProjection() }, f.opCall);

    const goodDeal: VerifiedStatement = {
      author: AUTHOR_A,
      type: DEAL_STATEMENT_TYPE,
      cid: 'cid-deal-1',
      seq: 1,
      payload: {
        dealId: DEAL_1,
        contextRef: { type: 'listing_fee', id: PUB_1 },
        contextCid: 'cid-listing-1',
        payeeDid: OPERATOR_DID,
        obligation: { amount: '500', currency: 'EUR' },
      },
    };
    const goodAck: VerifiedStatement = {
      author: OPERATOR_DID,
      type: PAYMENT_ACK_STATEMENT_TYPE,
      cid: 'cid-ack-1',
      seq: 1,
      payload: { dealId: DEAL_1, verificationSource: 'counterparty' },
    };

    // Non-operator and anonymous cannot set promotion.
    expect(code(await f.k.cmd('discovery.search_document.set_promotion', {
      sourceKey: { authorDid: AUTHOR_A, sourceId: LISTING_1 },
      until: '2026-11-11T10:00:00.000Z',
      tier: 'boost_7d',
      dealEnvelope: goodDeal,
      ackEnvelope: goodAck,
    }, f.otherCall))).toBe('FORBIDDEN');

    // Deterministic promotion window bounds: past or > tier max days rejected.
    expect(code(await f.k.cmd('discovery.search_document.set_promotion', {
      sourceKey: { authorDid: AUTHOR_A, sourceId: LISTING_1 },
      until: '2026-11-04T09:59:59.000Z',
      tier: 'boost_7d',
      dealEnvelope: goodDeal,
      ackEnvelope: goodAck,
    }, f.opCall))).toBe('VALIDATION_FAILED');
    expect(code(await f.k.cmd('discovery.search_document.set_promotion', {
      sourceKey: { authorDid: AUTHOR_A, sourceId: LISTING_1 },
      until: '2026-11-11T10:00:01.000Z', // 7 days + 1s exceeds boost_7d!
      tier: 'boost_7d',
      dealEnvelope: goodDeal,
      ackEnvelope: goodAck,
    }, f.opCall))).toBe('VALIDATION_FAILED');

    // V09 failures: wrong contextCid, self ack, wrong signer, insufficient amount.
    expect(code(await f.k.cmd('discovery.search_document.set_promotion', {
      sourceKey: { authorDid: AUTHOR_A, sourceId: LISTING_1 },
      until: '2026-11-11T10:00:00.000Z',
      tier: 'boost_7d',
      dealEnvelope: { ...goodDeal, payload: { ...(goodDeal.payload as object), contextCid: 'cid-wrong' } },
      ackEnvelope: goodAck,
    }, f.opCall))).toBe('DISCOVERY_PROMOTION_CLAIM_NOT_FINAL');
    expect(code(await f.k.cmd('discovery.search_document.set_promotion', {
      sourceKey: { authorDid: AUTHOR_A, sourceId: LISTING_1 },
      until: '2026-11-11T10:00:00.000Z',
      tier: 'boost_7d',
      dealEnvelope: goodDeal,
      ackEnvelope: { ...goodAck, payload: { dealId: DEAL_1, verificationSource: 'self' } },
    }, f.opCall))).toBe('DISCOVERY_PROMOTION_CLAIM_NOT_FINAL');
    expect(code(await f.k.cmd('discovery.search_document.set_promotion', {
      sourceKey: { authorDid: AUTHOR_A, sourceId: LISTING_1 },
      until: '2026-11-11T10:00:00.000Z',
      tier: 'boost_7d',
      dealEnvelope: goodDeal,
      ackEnvelope: { ...goodAck, author: OTHER_DID },
    }, f.opCall))).toBe('DISCOVERY_PROMOTION_CLAIM_NOT_FINAL');
    expect(code(await f.k.cmd('discovery.search_document.set_promotion', {
      sourceKey: { authorDid: AUTHOR_A, sourceId: LISTING_1 },
      until: '2026-11-18T10:00:00.000Z',
      tier: 'boost_14d', // requires 900 EUR, deal is 500 EUR
      dealEnvelope: goodDeal,
      ackEnvelope: goodAck,
    }, f.opCall))).toBe('DISCOVERY_PROMOTION_CLAIM_NOT_FINAL');

    // Valid promotion succeeds and is served via public list_promotions.
    const setRes = val<{ documentId: string; promotedUntil: string; promotionStatementCid: string }>(
      await f.k.cmd('discovery.search_document.set_promotion', {
        sourceKey: { authorDid: AUTHOR_A, sourceId: LISTING_1 },
        until: '2026-11-11T10:00:00.000Z',
        tier: 'boost_7d',
        dealEnvelope: goodDeal,
        ackEnvelope: goodAck,
      }, f.opCall),
    );
    expect(setRes.promotedUntil).toBe('2026-11-11T10:00:00.000Z');
    const promos1 = val<{ items: { state: string }[] }>(
      await f.k.ask('discovery.search_document.list_promotions', { authorDid: AUTHOR_A, sourceId: LISTING_1 }, f.anonCall),
    );
    expect(promos1.items).toHaveLength(1);
    expect(promos1.items[0]!.state).toBe('active');

    // Clear promotion withdraws statement; public list_promotions serves withdrawn statement for 30 days.
    const cleared = val<{ promotionStatementCid: string }>(
      await f.k.cmd('discovery.search_document.clear_promotion', {
        sourceKey: { authorDid: AUTHOR_A, sourceId: LISTING_1 },
        reason: 'claim_disputed',
      }, f.opCall),
    );
    expect(cleared.promotionStatementCid).not.toBe(setRes.promotionStatementCid);
    const promos2 = val<{ items: { state: string; reason?: string }[] }>(
      await f.k.ask('discovery.search_document.list_promotions', { authorDid: AUTHOR_A, sourceId: LISTING_1 }, f.anonCall),
    );
    expect(promos2.items.map((i) => i.state)).toEqual(['active', 'withdrawn']);
    expect(promos2.items[1]!.reason).toBe('claim_disputed');

    // After 30 days withdrawn statement expires out of list_promotions.
    f.k.clock.advance(30 * 86_400_000 + 1);
    const promos3 = val<{ items: { state: string }[] }>(
      await f.k.ask('discovery.search_document.list_promotions', { authorDid: AUTHOR_A, sourceId: LISTING_1 }, f.anonCall),
    );
    expect(promos3.items.map((i) => i.state)).toEqual(['active']);
  });

  it('rebuilds from retained listings while preserving firstSeenAt, reports stats, and serves paginated list_by_cell', async () => {
    const k = createTestKernel({ start: '2026-11-04T10:00:00.000Z' });
    const principal = k.actor.kind === 'user' ? k.actor.id : '';
    const projection: PublicListingProjection = publicListingSchema.parse({
      listingId: LISTING_1,
      ownerId: AUTHOR_A,
      revision: 1,
      kind: 'sell',
      title: 'Retained Bike',
      description: 'Great bicycle kept in local vault.',
      categoryId: CAT_A,
      condition: 'good',
      tags: ['bike'],
      locale: 'en',
      regionCell: 'u4pru',
      barterOptIn: true,
      availability: 'available',
      value: { amount: '12000', currency: 'EUR' },
      expiresAt: '2026-12-04T10:00:00.000Z',
    });
    k.registry.add(
      ...discoveryDefinitions({ verifyEnvelope: async (e) => e as VerifiedStatement }).all,
      ...searchIndexDefinitions({ surface: 'vault', localPrincipal: () => principal }).all,
    );
    const call = { actor: k.actor, tenantId: principal };

    // Retain a peer listing then rebuild vault index.
    expect(code(await k.cmd('discovery.listing.retain', {
      envelope: { author: AUTHOR_A, type: 'classrup.bazaar.listing/v1', cid: 'cid-ret-1', seq: 1, payload: projection },
    }, call))).toBe('ok');

    const rebuilt = val<{ rebuildId: string; status: string }>(await k.cmd('discovery.search_document.rebuild', { scope: 'all' }, call));
    expect(rebuilt.status).toBe('started');
    const firstRow = await k.storage.read((tx) => tx.records.get(principal, searchDocumentRepo.type, searchDocumentKey(AUTHOR_A, LISTING_1)));
    const firstSeenBefore = (firstRow?.data as { firstSeenAt: string }).firstSeenAt;

    // Advance 40 days and rebuild again: firstSeenAt is preserved!
    k.clock.advance(10 * 86_400_000);
    expect(code(await k.cmd('discovery.search_document.rebuild', { scope: 'all' }, call))).toBe('ok');
    const afterRow = await k.storage.read((tx) => tx.records.get(principal, searchDocumentRepo.type, searchDocumentKey(AUTHOR_A, LISTING_1)));
    expect((afterRow?.data as { firstSeenAt: string }).firstSeenAt).toBe(firstSeenBefore);

    // Stats report counts by kind and origin.
    const st = val<{ activeCount: number; lastRebuildAt?: string; byListingKind: Record<string, number>; byOrigin: Record<string, number> }>(
      await k.ask('discovery.search_document.stats', {}, call),
    );
    expect(st.activeCount).toBe(1);
    expect(st.byListingKind.sell).toBe(1);
    expect(st.byOrigin.fetched).toBe(1);
    expect(st.lastRebuildAt).toBeDefined();

    // Concurrent rebuild guard (V06).
    k.registry.add(defineCommand({
      name: 'test.lock.rebuild',
      module: 'F06.S01.M01',
      capability: 'discovery.search_document.rebuild',
      idempotent: false,
      input: z.strictObject({}),
      handler(ctx) {
        const prev = ctx.tx.repo(searchRebuildStateRepo).get('state');
        const put = ctx.tx.repo(searchRebuildStateRepo).put('state', { inProgress: true }, { expectedRevision: prev?.revision ?? 0 });
        return put.ok ? ok(null) : put;
      },
    }));
    expect(code(await k.cmd('test.lock.rebuild', {}, call))).toBe('ok');
    expect(code(await k.cmd('discovery.search_document.rebuild', { scope: 'all' }, call))).toBe('DISCOVERY_REBUILD_IN_PROGRESS');

    // Relay list_by_cell feed pagination, 4-char validation, and MAC/expiry verification.
    const relay = relayFixture();
    await relay.k.cmd('test.index.upsert', { proj: sampleProjection({ sourceId: LISTING_1, projectionCid: 'cid-1', geoCell: 'u4pru' }) }, relay.opCall);
    relay.k.clock.advance(1000);
    await relay.k.cmd('test.index.upsert', { proj: sampleProjection({ sourceId: LISTING_2, projectionCid: 'cid-2', geoCell: 'u4prv' }) }, relay.opCall);
    relay.k.clock.advance(1000);
    await relay.k.cmd('test.index.upsert', { proj: sampleProjection({ sourceId: LISTING_3, projectionCid: 'cid-3', geoCell: 'c2b2q' }) }, relay.opCall);

    // Reject 5-char cell and >8 cells (V10).
    expect(code(await relay.k.ask('discovery.search_document.list_by_cell', { cells4: ['u4pru'] }, relay.anonCall))).toBe('VALIDATION_FAILED');
    expect(code(await relay.k.ask('discovery.search_document.list_by_cell', { cells4: ['u4pr', 'u4px', 'u4py', 'u4pz', 'c2b2', 'c2b3', 'dr5r', 's000', 'ezs4'] }, relay.anonCall))).toBe('VALIDATION_FAILED');

    const page1 = val<{ items: { projectionCid: string; relayReceipt: unknown }[]; nextCursor?: string }>(
      await relay.k.ask('discovery.search_document.list_by_cell', { cells4: ['u4pr'], limit: 1 }, relay.anonCall),
    );
    expect(page1.items).toHaveLength(1);
    expect(page1.items[0]!.projectionCid).toBe('cid-1');
    expect(page1.items[0]!.relayReceipt).toEqual({ receiptId: 'rcpt-1' });
    expect(page1.nextCursor).toBeDefined();

    // Tampered or mismatched cells4 cursor rejected.
    expect(code(await relay.k.ask('discovery.search_document.list_by_cell', { cells4: ['c2b2'], sinceCursor: page1.nextCursor }, relay.anonCall))).toBe('VALIDATION_FAILED');
    expect(code(await relay.k.ask('discovery.search_document.list_by_cell', { cells4: ['u4pr'], sinceCursor: 'tampered' }, relay.anonCall))).toBe('VALIDATION_FAILED');

    const page2 = val<{ items: { projectionCid: string }[]; nextCursor?: string }>(
      await relay.k.ask('discovery.search_document.list_by_cell', { cells4: ['u4pr'], sinceCursor: page1.nextCursor, limit: 1 }, relay.anonCall),
    );
    expect(page2.items.map((i) => i.projectionCid)).toEqual(['cid-2']);
    expect(page2.nextCursor).toBeUndefined();

    // Expired cursor (>24h) returns EXPIRED.
    relay.k.clock.advance(86_400_001);
    expect(code(await relay.k.ask('discovery.search_document.list_by_cell', { cells4: ['u4pr'], sinceCursor: page1.nextCursor }, relay.anonCall))).toBe('EXPIRED');
  });
});
