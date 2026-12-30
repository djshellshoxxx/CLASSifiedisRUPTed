// Integration coverage for P3 PWA workflows: persistent encrypted block list & block propagation,
// bounded multi-part exchange chunking, holdActive projection, disputed claim acknowledgement,
// signed deal completion export, buffered payment diagnostics, and passphrase rotation error mapping.
import { readFileSync } from 'node:fs';
import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import {
  createFakeClock, createOutboxDispatcher, createUuidV7Generator,
} from '../../packages/kernel/src/index.ts';
import { createHourlyPublicUuidV7 } from '../../packages/identity/src/accounts/recovery/index.ts';
import { signEnvelope, verifyEnvelope } from '../../packages/federation/src/index.ts';
import { bazaarDefinitions, type Negotiation, type Offer } from '../../packages/bazaar/src/index.ts';
import { DEAL_COMPLETION_EXPORT_FORMAT, type Deal, type PaymentClaim, type StoredStatementEnvelope } from '../../packages/commerce/src/index.ts';
import { discoveryDefinitions, locationDefinitions } from '../../packages/discovery/src/index.ts';
import { localNotificationDefinitions } from '../../packages/notify/src/index.ts';
import { openVault } from '../../packages/vault/src/index.ts';
import { actorFor, createAppBus } from '../../apps/pwa/src/app-bus.ts';
import { productionBackupCodecs } from '../../apps/pwa/src/backup-codecs.ts';
import { createBarterRuntime } from '../../apps/pwa/src/barter-runtime.ts';
import { buildUserExport } from '../../apps/pwa/src/data-export.ts';
import { listingListDefinitions } from '../../apps/pwa/src/listing-list.ts';
import { maintenanceDefinitions } from '../../apps/pwa/src/maintenance.ts';
import { createMarketRuntime } from '../../apps/pwa/src/market-runtime.ts';
import { chunkExchangeStatements, EXCHANGE_FORMAT, exportStatementsForOffer } from '../../apps/pwa/src/market.ts';
import { drainNotificationDelivery } from '../../apps/pwa/src/notification-delivery.ts';
import { describeError, UiError } from '../../apps/pwa/src/ui-error.ts';

const CATEGORY = '0195aaaa-0000-7000-8000-000000000001';
const PASS = 'p3 integration passphrase 2026';

async function openComposedVault(
  name: string,
  indexedDB: IDBFactory,
  mode: 'create' | 'unlock' | 'restore',
  backup?: unknown,
  nowIso = new Date().toISOString(),
) {
  const vault = await openVault({ name, indexedDB, codecs: productionBackupCodecs });
  const session = mode === 'create'
    ? await vault.create(PASS)
    : mode === 'unlock'
      ? await vault.unlock(PASS)
      : await vault.restoreBackup(backup, PASS);
  const clock = createFakeClock(nowIso);
  const ids = createUuidV7Generator({ now: () => clock.now() });
  const barter = createBarterRuntime(session);
  const market = await createMarketRuntime(session, barter.isBlocked);
  const { bus, registry } = await createAppBus({
    principal: session.principal,
    storage: session.storage,
    clock,
    ids,
    isActive: () => true,
    definitions: [
      ...bazaarDefinitions({
        categoryAllowed: id => id === CATEGORY,
        signProjection: async (type, payload, seq, prev) => ({ ...await signEnvelope(session.identity, { type, payload, seq, prev, createdAt: clock.iso() }) }),
        verifyProjection: input => verifyEnvelope(input, { now: clock.now() }),
      }).all,
      ...discoveryDefinitions({ verifyEnvelope: input => verifyEnvelope(input, { now: clock.now() }) }).all,
      ...locationDefinitions({ localPrincipal: () => session.principal }).all,
      ...barter.definitions,
      ...localNotificationDefinitions({ localPrincipal: () => session.principal, isBlocked: barter.isBlocked, isThreadMuted: () => false }).all,
      ...market.definitions,
      ...maintenanceDefinitions(),
      ...listingListDefinitions(),
    ],
  });
  const outbox = createOutboxDispatcher({ registry, storage: session.storage, clock, ids, origin: `vault:${session.principal}` });
  const user = { kind: 'user' as const, id: session.principal, roles: ['member'] };
  const context = { actor: user, tenantId: session.principal };
  const dispatchRaw = async (operation: string, input: unknown) => {
    const result = await bus.dispatch({ ...context, actor: actorFor(operation, user) }, operation, input, { idempotencyKey: ids.next() });
    if (!result.ok) throw new Error(`${operation}: ${result.error.code}`);
    return result.value.value;
  };
  const command = async (operation: string, input: unknown) => {
    const value = await dispatchRaw(operation, input);
    await drainNotificationDelivery(outbox, session.storage, registry);
    return value;
  };
  const query = async <T = unknown>(operation: string, input: unknown): Promise<T> => {
    const result = await bus.query(context, operation, input);
    if (!result.ok) throw new Error(`${operation}: ${result.error.code}`);
    return result.value.value as T;
  };
  const savedBlocks = await query<{ blockedOwners: string[] }>('pwa.blocklist.get', {});
  barter.setMatchingPolicy({ enabled: false, blockedOwners: savedBlocks.blockedOwners });
  await command('market.pwa.prepare', {});
  return { session, clock, barter, command, dispatchRaw, query, drain: () => drainNotificationDelivery(outbox, session.storage, registry) };
}

interface MarketOverview {
  offers: { id: string; revision: number; title: string; data: Offer }[];
  negotiations: { id: string; revision: number; holdActive?: boolean; data: Negotiation }[];
  deals: { id: string; revision: number; data: Deal }[];
  claims: { id: string; revision: number; data: PaymentClaim }[];
  statements: { stream: string; envelope: StoredStatementEnvelope }[];
}

const listingInput = (id: string, title = 'Vintage Amplifier') => ({
  listingId: id,
  title,
  description: 'Clean local item ready for pickup or direct signed exchange.',
  kind: 'sell',
  condition: 'good',
  categoryId: CATEGORY,
  regionCell: 'c2b2',
  value: { amount: '12500', currency: 'CAD' },
  barterOptIn: true,
});

describe('P3 PWA feature workflows', () => {
  it('persists encrypted block lists across lock/reopen and backup/restore, filters peer search, and closes open offers and negotiations on block', async () => {
    const sellerIdb = new IDBFactory();
    const buyerIdb = new IDBFactory();
    const now = new Date().toISOString();
    const seller = await openComposedVault('p3-block-seller', sellerIdb, 'create', undefined, now);
    const buyer = await openComposedVault('p3-block-buyer', buyerIdb, 'create', undefined, now);

    const listingA = createHourlyPublicUuidV7(seller.clock.now());
    const listingB = createHourlyPublicUuidV7(seller.clock.now());
    await seller.command('bazaar.listing.create', listingInput(listingA, 'Amplifier A'));
    await seller.command('bazaar.listing.create', listingInput(listingB, 'Amplifier B'));
    const pubA = await seller.command('bazaar.listing.publish', { listingId: listingA, expectedRevision: 1 }) as { envelope: { cid: string } };
    const pubB = await seller.command('bazaar.listing.publish', { listingId: listingB, expectedRevision: 1 }) as { envelope: { cid: string } };
    await buyer.command('discovery.listing.retain', { envelope: pubA.envelope });
    await buyer.command('discovery.listing.retain', { envelope: pubB.envelope });

    // Buyer creates an open offer on A and a countered open negotiation on B.
    const offerA = await buyer.command('bazaar.offer.make', { listingId: listingA, listingCid: pubA.envelope.cid, amount: { amount: '10000', currency: 'CAD' } }) as { offerId: string };
    const offerB = await buyer.command('bazaar.offer.make', { listingId: listingB, listingCid: pubB.envelope.cid, amount: { amount: '10000', currency: 'CAD' } }) as { offerId: string };
    for (const id of [offerA.offerId, offerB.offerId]) {
      for (const env of exportStatementsForOffer(await buyer.query<MarketOverview>('market.pwa.overview', {}), id, undefined, buyer.clock.now())) {
        await seller.command('bazaar.offer.receive', { envelope: env });
      }
    }
    const sellerOfferB = (await seller.query<MarketOverview>('market.pwa.overview', {})).offers.find(o => o.id === offerB.offerId)!;
    await seller.command('bazaar.negotiation.counter', {
      offerId: sellerOfferB.id, expectedRevision: sellerOfferB.revision, amount: { amount: '11500', currency: 'CAD' },
    });

    // Seller blocks buyer: identity.block.added closes both open offer A and open negotiation on B.
    const saved = await seller.command('pwa.blocklist.set', { blockedOwners: [buyer.session.principal, buyer.session.principal] }) as { blockedOwners: string[]; added: string[] };
    expect(saved.blockedOwners).toEqual([buyer.session.principal]);
    expect(saved.added).toEqual([buyer.session.principal]);
    expect(seller.barter.isBlocked(buyer.session.principal)).toBe(true);

    const sellerAfterBlock = await seller.query<MarketOverview>('market.pwa.overview', {});
    expect(sellerAfterBlock.offers.find(o => o.id === offerA.offerId)!.data.status).toBe('rejected');
    expect(sellerAfterBlock.negotiations[0]!.data.status).toBe('rejected');

    // Buyer blocks seller: peer search filters out seller's listings, and block list survives export, lock/reopen, and backup/restore.
    await buyer.command('pwa.blocklist.set', { blockedOwners: [seller.session.principal] });
    const search = await buyer.query<{ items: unknown[] }>('discovery.listing.search', { blockedOwners: [...buyer.barter.blockedOwners()] });
    expect(search.items).toHaveLength(0);

    const exportedLines = (await buildUserExport(buyer.session)).trimEnd().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);
    expect(exportedLines.some(line => line['schema'] === 'classrup.pwa.blocked_owners/v1')).toBe(true);

    const backup = await buyer.session.exportBackup(PASS);
    await buyer.session.lock();

    const reopened = await openComposedVault('p3-block-buyer', buyerIdb, 'unlock', undefined, now);
    expect(await reopened.query<{ blockedOwners: string[] }>('pwa.blocklist.get', {})).toEqual({ blockedOwners: [seller.session.principal] });
    expect(reopened.barter.isBlocked(seller.session.principal)).toBe(true);
    await reopened.session.lock();

    const restored = await openComposedVault('p3-block-buyer-restored', new IDBFactory(), 'restore', backup, now);
    expect(await restored.query<{ blockedOwners: string[] }>('pwa.blocklist.get', {})).toEqual({ blockedOwners: [seller.session.principal] });
    await restored.session.lock();
    await seller.session.lock();
  }, 60_000);

  it('chunks ordered exchange statements within count and UTF-8 byte limits and rejects single oversized statements', () => {
    const makeEnvelope = (seq: number, bodyPad = ''): StoredStatementEnvelope => ({
      v: 1,
      cid: `sha256-${seq.toString(16).padStart(64, '0')}`,
      type: 'classrup.bazaar.offer/v1',
      author: 'did:key:z6MkiTBz1ymuepAQ4HEHYSF1H8quG5GLVVQR3djdX3mDooWp',
      seq,
      prev: null,
      createdAt: '2026-12-28T00:00:00.000Z',
      payload: { seq, pad: bodyPad },
      sig: 'sig',
    } as unknown as StoredStatementEnvelope);

    const countHeavy = Array.from({ length: 505 }, (_, i) => makeEnvelope(i + 1));
    const byCount = chunkExchangeStatements(countHeavy);
    expect(byCount.map(batch => batch.length)).toEqual([500, 5]);
    expect(byCount.flat().map(env => env.seq)).toEqual(countHeavy.map(env => env.seq));

    const byteHeavy = [makeEnvelope(1, 'a'.repeat(400)), makeEnvelope(2, 'b'.repeat(400)), makeEnvelope(3, 'c'.repeat(400))];
    const byBytes = chunkExchangeStatements(byteHeavy, 500, 1200);
    expect(byBytes.length).toBeGreaterThan(1);
    for (const batch of byBytes) {
      expect(new TextEncoder().encode(JSON.stringify({ format: EXCHANGE_FORMAT, statements: batch }, null, 2)).byteLength).toBeLessThanOrEqual(1200);
    }
    expect(byBytes.flat().map(env => env.seq)).toEqual([1, 2, 3]);

    expect(() => chunkExchangeStatements([makeEnvelope(1, 'x'.repeat(2000))], 500, 1000)).toThrow(UiError);
  });

  it('lets a payee confirm a disputed non-crypto claim, exports signed completion proof, tracks buffered statements, and projects holdActive', async () => {
    const now = new Date().toISOString();
    const seller = await openComposedVault('p3-market-seller', new IDBFactory(), 'create', undefined, now);
    const buyer = await openComposedVault('p3-market-buyer', new IDBFactory(), 'create', undefined, now);

    const listingId = createHourlyPublicUuidV7(seller.clock.now());
    await seller.command('bazaar.listing.create', listingInput(listingId, 'Studio Monitor'));
    const pub = await seller.command('bazaar.listing.publish', { listingId, expectedRevision: 1 }) as { envelope: { cid: string } };
    await buyer.command('discovery.listing.retain', { envelope: pub.envelope });

    // Buyer makes offer, seller accepts -> buyer records payment -> seller disputes -> seller later confirms receipt.
    const made = await buyer.command('bazaar.offer.make', { listingId, listingCid: pub.envelope.cid, amount: { amount: '12500', currency: 'CAD' } }) as { offerId: string };
    const buyerOfferEnvs = exportStatementsForOffer(await buyer.query<MarketOverview>('market.pwa.overview', {}), made.offerId, undefined, buyer.clock.now());
    for (const env of buyerOfferEnvs) await seller.command('bazaar.offer.receive', { envelope: env });

    const sellerOffer = (await seller.query<MarketOverview>('market.pwa.overview', {})).offers[0]!;
    await seller.command('bazaar.offer.accept', { offerId: sellerOffer.id, expectedRevision: sellerOffer.revision, readConfirmed: true });
    const acceptEnvs = exportStatementsForOffer(await seller.query<MarketOverview>('market.pwa.overview', {}), sellerOffer.id, undefined, seller.clock.now());
    for (const env of acceptEnvs) {
      if (/^classrup\.bazaar\.offer(_withdrawal|_decision)?\/v1$/.test(env.type)) await buyer.command('bazaar.offer.receive', { envelope: env });
      else if (env.type === 'classrup.comms.consent/v1') await buyer.command('comms.consent.accept', { statement: env.payload, provenance: {} });
      else if (env.type.startsWith('classrup.commerce.')) await buyer.command('commerce.statement.ingest', { envelope: env });
    }

    const buyerDeal = (await buyer.query<MarketOverview>('market.pwa.overview', {})).deals[0]!;
    await buyer.command('commerce.payment.claim', {
      dealId: buyerDeal.id,
      obligationId: buyerDeal.data.obligations[0]!.obligationId,
      method: 'cash',
      amount: { amount: '12500', currency: 'CAD' },
    });
    const claimEnv = (await buyer.query<MarketOverview>('market.pwa.overview', {})).statements.find(s => s.envelope.type === 'classrup.commerce.payment_claim/v1')!.envelope;

    // Out-of-order diagnostics check on a third vault with no deal: claim buffers and increments diagnostics.buffered.
    const observer = await openComposedVault('p3-market-observer', new IDBFactory(), 'create', undefined, now);
    const beforeDiag = await observer.query<{ buffered: number }>('commerce.statement.diagnostics', {});
    const ingested = await observer.command('commerce.statement.ingest', { envelope: claimEnv }) as { outcome?: string };
    const afterDiag = await observer.query<{ buffered: number }>('commerce.statement.diagnostics', {});
    expect(ingested.outcome).toBe('buffered');
    expect(afterDiag.buffered).toBe(beforeDiag.buffered + 1);
    await observer.session.lock();

    // Seller receives claim, disputes it, then resolves the dispute by confirming receipt.
    await seller.command('commerce.statement.ingest', { envelope: claimEnv });
    const sellerClaim = (await seller.query<MarketOverview>('market.pwa.overview', {})).claims[0]!;
    await seller.command('commerce.payment.dispute', { claimId: sellerClaim.id, expectedRevision: sellerClaim.revision, reason: 'not_received' });
    const disputedClaim = (await seller.query<MarketOverview>('market.pwa.overview', {})).claims[0]!;
    expect(disputedClaim.data.status).toBe('disputed');

    await seller.command('commerce.payment.acknowledge', { claimId: disputedClaim.id, expectedRevision: disputedClaim.revision });
    const ackEnvs = exportStatementsForOffer(await seller.query<MarketOverview>('market.pwa.overview', {}), sellerOffer.id, undefined, seller.clock.now())
      .filter(env => env.type.startsWith('classrup.commerce.'));
    for (const env of ackEnvs) await buyer.command('commerce.statement.ingest', { envelope: env });
    const buyerCompletionEnvs = exportStatementsForOffer(await buyer.query<MarketOverview>('market.pwa.overview', {}), made.offerId, undefined, buyer.clock.now())
      .filter(env => env.type === 'classrup.commerce.deal_completion/v1');
    for (const env of buyerCompletionEnvs) await seller.command('commerce.statement.ingest', { envelope: env });

    const completedDeal = (await seller.query<MarketOverview>('market.pwa.overview', {})).deals[0]!;
    expect(completedDeal.data.status).toBe('completed');
    const proof = await seller.query<{ format: string; signatures: unknown[] }>('commerce.deal.export_completion', {
      dealId: completedDeal.id,
      previewConfirmed: true,
    });
    expect(proof.format).toBe(DEAL_COMPLETION_EXPORT_FORMAT);
    expect(proof.signatures).toHaveLength(2);

    // Negotiation overview projects holdActive boolean accurately.
    const listing2 = createHourlyPublicUuidV7(seller.clock.now());
    await seller.command('bazaar.listing.create', listingInput(listing2, 'Desk Lamp'));
    const pub2 = await seller.command('bazaar.listing.publish', { listingId: listing2, expectedRevision: 1 }) as { envelope: { cid: string } };
    await buyer.command('discovery.listing.retain', { envelope: pub2.envelope });
    const made2 = await buyer.command('bazaar.offer.make', { listingId: listing2, listingCid: pub2.envelope.cid, amount: { amount: '9000', currency: 'CAD' } }) as { offerId: string };
    for (const env of exportStatementsForOffer(await buyer.query<MarketOverview>('market.pwa.overview', {}), made2.offerId, undefined, buyer.clock.now())) {
      await seller.command('bazaar.offer.receive', { envelope: env });
    }
    const sellerOffer2 = (await seller.query<MarketOverview>('market.pwa.overview', {})).offers.find(o => o.id === made2.offerId)!;
    await seller.command('bazaar.negotiation.counter', { offerId: sellerOffer2.id, expectedRevision: sellerOffer2.revision, amount: { amount: '11000', currency: 'CAD' } });
    const negOverview = (await seller.query<MarketOverview>('market.pwa.overview', {})).negotiations[0]!;
    expect(typeof negOverview.holdActive).toBe('boolean');
    expect(negOverview.holdActive).toBe(false);

    await seller.session.lock();
    await buyer.session.lock();
  }, 60_000);

  it('restores persisted block policy before startup commands drain pending outbox notifications', async () => {
    const mainSource = readFileSync(new URL('../../apps/pwa/src/main.ts', import.meta.url), 'utf8');
    const blockGetIndex = mainSource.indexOf("query('pwa.blocklist.get'");
    const setBlockedIndex = mainSource.indexOf('barterView.setBlockedOwners(savedBlocks.blockedOwners)');
    const prepareIndex = mainSource.indexOf("command('market.pwa.prepare'");
    expect(blockGetIndex).toBeGreaterThan(-1);
    expect(setBlockedIndex).toBeGreaterThan(blockGetIndex);
    expect(prepareIndex).toBeGreaterThan(setBlockedIndex);

    const sellerIdb = new IDBFactory();
    const now = new Date().toISOString();
    const seller = await openComposedVault('p3-startup-seller', sellerIdb, 'create', undefined, now);
    const blockedBuyer = await openComposedVault('p3-startup-blocked-buyer', new IDBFactory(), 'create', undefined, now);
    const allowedBuyer = await openComposedVault('p3-startup-allowed-buyer', new IDBFactory(), 'create', undefined, now);

    const listingId = createHourlyPublicUuidV7(seller.clock.now());
    await seller.command('bazaar.listing.create', listingInput(listingId, 'Field Recorder'));
    const pub = await seller.command('bazaar.listing.publish', { listingId, expectedRevision: 1 }) as { envelope: { cid: string } };
    await blockedBuyer.command('discovery.listing.retain', { envelope: pub.envelope });
    await allowedBuyer.command('discovery.listing.retain', { envelope: pub.envelope });

    const blockedOffer = await blockedBuyer.command('bazaar.offer.make', {
      listingId, listingCid: pub.envelope.cid, amount: { amount: '10000', currency: 'CAD' },
    }) as { offerId: string };
    const allowedOffer = await allowedBuyer.command('bazaar.offer.make', {
      listingId, listingCid: pub.envelope.cid, amount: { amount: '11000', currency: 'CAD' },
    }) as { offerId: string };

    const blockedEnvs = exportStatementsForOffer(await blockedBuyer.query<MarketOverview>('market.pwa.overview', {}), blockedOffer.offerId, undefined, blockedBuyer.clock.now());
    const allowedEnvs = exportStatementsForOffer(await allowedBuyer.query<MarketOverview>('market.pwa.overview', {}), allowedOffer.offerId, undefined, allowedBuyer.clock.now());

    // Leave both bazaar.offer.made outbox events undelivered when the persisted block list is saved and the vault locks.
    for (const env of blockedEnvs) await seller.dispatchRaw('bazaar.offer.receive', { envelope: env });
    for (const env of allowedEnvs) await seller.dispatchRaw('bazaar.offer.receive', { envelope: env });
    await seller.dispatchRaw('pwa.blocklist.set', { blockedOwners: [blockedBuyer.session.principal] });
    await seller.session.lock();

    // Reopening restores persisted blocks before market.pwa.prepare drains the outbox.
    const reopened = await openComposedVault('p3-startup-seller', sellerIdb, 'unlock', undefined, now);
    const inbox = await reopened.query<{ items: { templateKey: string; ref?: { type: string; id: string } }[] }>('notify.notification.list_mine', { limit: 20 });
    expect(inbox.items).toHaveLength(1);
    expect(inbox.items[0]).toMatchObject({ templateKey: 'notify.tpl.offers.made', ref: { type: 'offer', id: allowedOffer.offerId } });

    await reopened.session.lock();
    await blockedBuyer.session.lock();
    await allowedBuyer.session.lock();
  }, 60_000);

  it('maps passphrase rotation errors to localized shell messages', () => {
    expect(describeError(new Error('Vault storage rotating')).text).toMatch(/storage changed/i);
    expect(describeError(new Error('Vault passphrase rotation conflict')).text).toMatch(/storage changed/i);
    expect(describeError(new UiError('error.passphrase_mismatch')).text).toMatch(/do not match/i);
    expect(describeError(new Error('Invalid passphrase')).text).toMatch(/12–1024 UTF-8 bytes/i);
  });
});
