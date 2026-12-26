// The PWA composition end to end on a real vault: due-only sweeps, audit retention, full data export, the currency
// registry and its upgrade, the search rate limit, backup age and hourly public ids.
import { generateKeyPairSync, sign } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import { createFakeClock, createUuidV7Generator, defineCommand, ok, z, type CommandContext } from '../../packages/kernel/src/index.ts';
import { didFromPublicKey } from '../../packages/identity/src/index.ts';
import { createHourlyPublicUuidV7, isHourlyPublicUuidV7 } from '../../packages/identity/src/accounts/recovery/index.ts';
import { signEnvelope, verifyEnvelope } from '../../packages/federation/src/index.ts';
import { bazaarDefinitions } from '../../packages/bazaar/src/index.ts';
import { currencyDefinitions, currencySnapshotSigningBytes, dealRepo, releaseCurrencySnapshotPayload, verifyCurrencySnapshot, type PaymentClaim } from '../../packages/commerce/src/index.ts';
import { matchEdgeSchema } from '../../packages/mutiny/src/index.ts';
import { discoveryDefinitions, locationDefinitions } from '../../packages/discovery/src/index.ts';
import { localNotificationDefinitions } from '../../packages/notify/src/index.ts';
import { auditEntryRepo } from '../../packages/security/src/index.ts';
import { openVault } from '../../packages/vault/src/index.ts';
import { actorFor, AUDIT_RETENTION_DAYS, createAppBus } from '../../apps/pwa/src/app-bus.ts';
import { readBackupAge, recordBackup } from '../../apps/pwa/src/backup-age.ts';
import { productionBackupCodecs } from '../../apps/pwa/src/backup-codecs.ts';
import { createBarterRuntime } from '../../apps/pwa/src/barter-runtime.ts';
import { buildUserExport } from '../../apps/pwa/src/data-export.ts';
import { maintenanceDefinitions, type MaintenanceDue } from '../../apps/pwa/src/maintenance.ts';
import { CURRENCY_CODES, CURRENCY_SNAPSHOT, decimalsOf } from '../../apps/pwa/src/market-currency.ts';
import { createMarketRuntime } from '../../apps/pwa/src/market-runtime.ts';
import { createStatementSigning } from '../../apps/pwa/src/market-statements.ts';
import { claimState, describeListingTermChanges, exportStatementsForOffer, type ReconfirmContext } from '../../apps/pwa/src/market.ts';
import { listingListDefinitions } from '../../apps/pwa/src/listing-list.ts';
import { refusedError } from '../../apps/pwa/src/ui-error.ts';

const CATEGORY = '0195aaaa-0000-7000-8000-000000000001';
const DAY = 86_400_000;
const VAULT_ID = '0195bbbb-0000-7000-8000-000000000002';

/** An earlier release's five-currency snapshot, signed with a throwaway key. */
async function earlierSnapshot() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const signerDid = didFromPublicKey(new Uint8Array(publicKey.export({ format: 'der', type: 'spki' }).subarray(-32)));
  const full = releaseCurrencySnapshotPayload('2026-12-01');
  const payload = { ...full, assets: full.assets.filter(a => ['CAD', 'CHF', 'EUR', 'GBP', 'USD', 'BTC'].includes(a.code)) };
  const signature = sign(null, currencySnapshotSigningBytes(payload), privateKey).toString('base64url');
  const verified = await verifyCurrencySnapshot({ payload, signerDid, signature }, signerDid);
  if (!verified.ok) throw new Error('test snapshot');
  return verified.value;
}

async function app(name: string) {
  const vault = await openVault({ name, indexedDB: new IDBFactory(), codecs: productionBackupCodecs });
  const session = await vault.create('app features acceptance passphrase');
  const clock = createFakeClock(new Date().toISOString());
  const ids = createUuidV7Generator({ now: () => clock.now() });
  const barter = createBarterRuntime(session);
  const old = currencyDefinitions({ localPrincipal: () => session.principal, vaultId: VAULT_ID, snapshot: await earlierSnapshot(),
    configuredChains: ['bitcoin-mainnet'], allowedCurrencies: ['CAD'], cryptoEnabled: () => false });
  const seedOld = defineCommand({ name: 'test.currency.seed_old', module: 'F09.S03.M01', capability: 'market.pwa.prepare', idempotent: false,
    input: z.strictObject({}), handler: (ctx: CommandContext) => old.seed({ ...ctx, tenantId: VAULT_ID }) });
  const market = await createMarketRuntime(session, barter.isBlocked);
  const signing = createStatementSigning(session.identity, scope => scope);
  const stated = defineCommand({ name: 'test.statement.publish', module: 'F09.S03.M01', capability: 'market.pwa.prepare', idempotent: false,
    input: z.strictObject({}), handler: (ctx: CommandContext) => signing.signed(ctx.tx, async tx => signing.publisher.publish(tx,
      { stream: 'test-stream', type: 'classrup.test.statement', body: { amount: '1000', parties: { [session.principal]: true } } } as never)) });
  // Stands in for a dispute case, which the app does not compose.
  const disputed = defineCommand({ name: 'test.deal.dispute', module: 'F09.S01.M01', capability: 'market.pwa.prepare', idempotent: false,
    input: z.strictObject({ dealId: z.string() }), handler: (ctx: CommandContext, { dealId }: { dealId: string }) => {
      const row = ctx.tx.repo(dealRepo).get(dealId)!;
      return ctx.tx.repo(dealRepo).put(dealId, { ...row.data, status: 'disputed', revision: row.revision + 1 }, { expectedRevision: row.revision });
    } });
  const { bus, pruneAuditLog } = await createAppBus({ principal: session.principal, storage: session.storage, clock, ids, isActive: () => true,
    definitions: [
      ...bazaarDefinitions({ categoryAllowed: id => id === CATEGORY,
        signProjection: async (type, payload, seq, prev) => ({ ...await signEnvelope(session.identity, { type, payload, seq, prev, createdAt: clock.iso() }) }),
        verifyProjection: input => verifyEnvelope(input, { now: clock.now() }) }).all,
      ...discoveryDefinitions({ verifyEnvelope: input => verifyEnvelope(input, { now: clock.now() }) }).all,
      ...locationDefinitions({ localPrincipal: () => session.principal }).all,
      ...barter.definitions,
      ...localNotificationDefinitions({ localPrincipal: () => session.principal, isBlocked: barter.isBlocked, isThreadMuted: () => false }).all,
      ...market.definitions, ...maintenanceDefinitions(), ...listingListDefinitions(), seedOld, stated, disputed,
    ] });
  const user = { kind: 'user' as const, id: session.principal, roles: ['member'] };
  const context = { actor: user, tenantId: session.principal };
  const command = async (operation: string, input: unknown) => {
    const result = await bus.dispatch({ ...context, actor: actorFor(operation, user) }, operation, input, { idempotencyKey: ids.next() });
    if (!result.ok) throw new Error(`${operation}: ${result.error.code}`);
    return result.value.value;
  };
  const query = (operation: string, input: unknown) => bus.query(context, operation, input);
  const due = async (): Promise<MaintenanceDue> => {
    const result = await query('pwa.maintenance.due', {});
    if (!result.ok) throw new Error(result.error.code);
    return result.value.value as MaintenanceDue;
  };
  const auditCount = () => session.storage.read(tx => tx.records.listTypes(`audit:${session.principal}`, 100)
    .find(entry => entry.type === auditEntryRepo.type)?.count ?? 0);
  return { session, clock, command, query, due, auditCount, pruneAuditLog };
}

const listing = (id: string) => ({ listingId: id, title: 'Bicycle', description: 'A working bicycle for local pickup.', kind: 'sell',
  condition: 'good', categoryId: CATEGORY, regionCell: 'c2b2', value: { amount: '1000', currency: 'CAD' }, barterOptIn: false });

describe('PWA composition', () => {
  it('CTR-CAP-001:CAP-7 CTR-PRV-001 RET-AUDIT: sweeps are due only when a record is, queries are not audited, and old audit entries are removed', async () => {
    const h = await app('due');
    await h.command('market.pwa.prepare', {});
    const before = await h.auditCount();
    expect(await h.due()).toEqual({ listings: false, offers: false, negotiations: false, payments: false, coordinations: false, notifications: false });
    expect(await h.auditCount()).toBe(before);

    const id = createHourlyPublicUuidV7(h.clock.now());
    await h.command('bazaar.listing.create', listing(id));
    await h.command('bazaar.listing.publish', { listingId: id, expectedRevision: 1 });
    expect((await h.due()).listings).toBe(false);
    const published = await h.query('bazaar.listing.list', {});
    const expiresAt = published.ok ? (published.value.value as { items: { data: { expiresAt: string } }[] }).items[0]!.data.expiresAt : '';
    h.clock.advance(Date.parse(expiresAt) - h.clock.now() + DAY);
    expect((await h.due()).listings).toBe(true);
    await h.command('bazaar.listing.sweep', { limit: 100 });
    expect((await h.due()).listings).toBe(false);
    h.clock.advance(31 * DAY);
    expect((await h.due()).listings).toBe(true);
    await h.command('bazaar.listing.sweep', { limit: 100 });
    expect((await h.due()).listings).toBe(false);

    const kept = await h.auditCount();
    await h.pruneAuditLog();
    expect(await h.auditCount()).toBe(kept);
    h.clock.advance((AUDIT_RETENTION_DAYS + 1) * DAY);
    await h.pruneAuditLog();
    // Only the retention run's own entry remains.
    expect(await h.auditCount()).toBe(1);
  }, 60_000);

  it('PS-008-03.R05 money-6: an expired payment request and a lapsing sale hold are due, swept once, then idle', async () => {
    const seller = await app('seller');
    const buyer = await app('buyer');
    await seller.command('market.pwa.prepare', {});
    await buyer.command('market.pwa.prepare', {});
    const listingId = createHourlyPublicUuidV7(seller.clock.now());
    await seller.command('bazaar.listing.create', listing(listingId));
    const published = await seller.command('bazaar.listing.publish', { listingId, expectedRevision: 1 }) as { envelope: { cid: string } };
    await buyer.command('discovery.listing.retain', { envelope: published.envelope });
    await buyer.command('bazaar.offer.make', { listingId, listingCid: published.envelope.cid, amount: { amount: '125000', currency: 'BTC' } });
    type Overview = { statements: { envelope: { type: string } }[]; offers: { id: string }[];
      deals: { id: string; data: { obligations: { obligationId: string }[] } }[]; requests: { data: { status: string } }[] };
    const overview = async (h: typeof seller) => {
      const result = await h.query('market.pwa.overview', {});
      if (!result.ok) throw new Error(result.error.code);
      return result.value.value as Overview;
    };
    const sent = (await overview(buyer)).statements.find(item => item.envelope.type === 'classrup.bazaar.offer/v1')!;
    await seller.command('bazaar.offer.receive', { envelope: sent.envelope });
    const offerId = (await overview(seller)).offers[0]!.id;
    const accepted = await seller.command('bazaar.offer.accept', { offerId, expectedRevision: 1, readConfirmed: true }) as { dealId: string; holdId: string };
    const deal = (await overview(seller)).deals[0]!;
    await seller.command('commerce.crypto_request.create', { dealId: accepted.dealId, obligationId: deal.data.obligations[0]!.obligationId,
      chainId: 'bitcoin-mainnet', asset: 'BTC', address: 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq',
      amount: { amount: '125000', currency: 'BTC' }, validForMs: DAY });

    expect(await seller.due()).toMatchObject({ offers: false, payments: false });
    seller.clock.advance(2 * DAY);
    expect(await seller.due()).toMatchObject({ offers: false, payments: true });
    await seller.command('market.pwa.sweep_payments', {});
    expect((await overview(seller)).requests[0]!.data.status).toBe('expired');
    expect((await seller.due()).payments).toBe(false);

    await seller.command('test.deal.dispute', { dealId: accepted.dealId });
    seller.clock.advance(4.5 * DAY);
    expect((await seller.due()).offers).toBe(true);
    await seller.command('bazaar.offer.sweep', {});
    const hold = await seller.session.storage.read(tx => tx.records.get<{ state: string; expiresAt: string }>(seller.session.principal, 'bazaar.inventory_hold', accepted.holdId));
    expect(hold!.data).toMatchObject({ state: 'active', expiresAt: new Date(seller.clock.now() + 7 * DAY).toISOString() });
    expect((await seller.due()).offers).toBe(false);
  }, 60_000);

  it('CTR-MNY-001:MNY-2 the full ISO 4217 registry is signed, and a vault seeded by an earlier release gains it', async () => {
    const verified = await verifyCurrencySnapshot(CURRENCY_SNAPSHOT, CURRENCY_SNAPSHOT.signerDid);
    expect(verified.ok).toBe(true);
    expect([decimalsOf('JPY'), decimalsOf('SEK'), decimalsOf('KWD'), decimalsOf('BTC'), decimalsOf('ETH'), decimalsOf('USDC')]).toEqual([0, 2, 3, 8, 18, 6]);
    expect(CURRENCY_CODES[0]).toBe('CAD');
    expect(new Set(CURRENCY_CODES).size).toBe(CURRENCY_CODES.length);

    const h = await app('upgrade');
    await h.command('test.currency.seed_old', {});
    await h.command('market.pwa.prepare', {});
    for (const code of ['CAD', 'JPY', 'SEK']) {
      const found = await h.query('commerce.currency.get', { code });
      expect(found.ok && (found.value.value as { snapshotVersion: string }).snapshotVersion).toBe(CURRENCY_SNAPSHOT.payload.version);
    }
  }, 60_000);

  it('CTR-IOX-001:IOX-1 the full export is one signed bundle covering every record type of the vault', async () => {
    const h = await app('export');
    await h.command('market.pwa.prepare', {});
    const id = createHourlyPublicUuidV7(h.clock.now());
    expect(isHourlyPublicUuidV7(id)).toBe(true);
    await h.command('bazaar.listing.create', listing(id));
    await h.command('test.statement.publish', {});
    await recordBackup(h.session.storage, h.session.principal);
    const [manifest, ...lines] = (await buildUserExport(h.session)).trimEnd().split('\n').map(line => JSON.parse(line) as Record<string, any>);
    expect(manifest!['format']).toBe('classrup-export/v1');
    expect(manifest!['did']).toBe(h.session.principal);
    expect(Object.keys(manifest!['counts'])).toContain('pwa.statements');
    expect(manifest!['counts']['bazaar.listings']).toBe(1);
    // The sent statement and its chain head are the app's own records.
    expect(manifest!['counts']['pwa.statements']).toBe(2);
    expect(lines.some(line => line['schema'] === 'classrup.identity.device_key/v1')).toBe(true);
  }, 60_000);

  it('CTR-IOX-001:IOX-1 every record type defined by a module the app composes has an export decision', async () => {
    const roots = ['bazaar', 'blindmatch', 'commerce', 'comms', 'discovery', 'identity', 'moderation', 'mutiny', 'notify', 'security'].map(name => `packages/${name}/src`).concat('apps/pwa/src');
    const types = roots.flatMap(root => readdirSync(root, { recursive: true, encoding: 'utf8' })
      .filter(file => file.endsWith('.ts') && !file.endsWith('.test.ts') && !file.includes('testkit'))
      .flatMap(file => [...readFileSync(`${root}/${file}`, 'utf8').matchAll(/defineRepo\(\{\s*type:\s*'([a-z_]+\.[a-z_]+)'/g)].map(match => match[1]!)));
    expect(types).toEqual(expect.arrayContaining(['commerce.payment_claim', 'pwa.outbound_statement']));
    const h = await app('coverage');
    // The export's coverage check is its first storage read: answer that one with every type, then use the real vault.
    const exportWith = (present: readonly string[]) => {
      let first = true;
      const read = (async (work: never) => first ? (first = false, present.map(type => ({ type, count: 1 }))) : h.session.storage.read(work)) as typeof h.session.storage.read;
      return buildUserExport({ principal: h.session.principal, identity: h.session.identity, storage: { ...h.session.storage, read } });
    };
    await expect(exportWith(types)).resolves.toContain('classrup-export/v1');
    await expect(exportWith([...types, 'pwa.undecided'])).rejects.toThrow();
  }, 60_000);

  it('CTR-CAP-001:CAP-8 every intake quarantine record has a backup codec', () => {
    expect(productionBackupCodecs.map(codec => codec.type)).toEqual(
      expect.arrayContaining(['bazaar.intake_quarantine', 'discovery.intake_quarantine', 'mutiny.intake_quarantine']));
  });

  it('CTR-PRV-001:PRV-2 proximity search is rate limited, and IOX-6 the backup age warns after 30 days', async () => {
    const h = await app('limits');
    const search = () => h.query('discovery.listing.search', {});
    for (let n = 0; n < 60; n++) expect((await search()).ok).toBe(true);
    const refused = await search();
    expect(!refused.ok && refused.error.code).toBe('RATE_LIMITED');

    const now = Date.parse('2026-06-01T00:00:00.000Z');
    expect(await readBackupAge(h.session.storage, h.session.principal, now)).toEqual({ overdue: true });
    await recordBackup(h.session.storage, h.session.principal, now);
    expect(await readBackupAge(h.session.storage, h.session.principal, now + 29 * DAY)).toMatchObject({ days: 29, overdue: false });
    expect(await readBackupAge(h.session.storage, h.session.principal, now + 30 * DAY)).toMatchObject({ days: 30, overdue: true });
  }, 60_000);
});

describe('PWA labels and local schemas', () => {
  it('CTR-ID-001:ID-8 ids published within one hour still list newest first', async () => {
    const h = await app('listing-order');
    for (const title of ['first', 'second', 'third']) {
      h.clock.advance(1);
      await h.command('bazaar.listing.create', { ...listing(createHourlyPublicUuidV7(h.clock.now())), title });
    }
    const listed = await h.query('pwa.listing.list', {});
    expect(listed.ok && (listed.value.value as { items: { data: { title: string } }[] }).items.map(item => item.data.title))
      .toEqual(['third', 'second', 'first']);
  }, 60_000);

  it('CTR-COM-001:COM-4 COM-8 chain states name whose verifier saw them', () => {
    const claim = (status: string, extra: object = {}) => ({ status, payeeId: 'payee', verification: { source: 'chain', confirmations: 2, requiredConfirmations: 6 }, ...extra }) as unknown as PaymentClaim;
    expect(claimState(claim('confirmed'), 'payer')).toBe('confirmed 2 of 6 per your verifier, not final');
    expect(claimState(claim('confirmed', { ackCid: 'ack' }), 'payer')).toBe("confirmed 2 of 6 per the payee's verifier, not final");
    expect(claimState(claim('final', { ackCid: 'ack' }), 'payee')).toBe('final per your verifier');
    expect(claimState(claim('final', { ackCid: 'ack' }), 'payer')).toBe("confirmed as final by the payee's verifier");
  });

  it('CTR-ERR-001:ERR-2 a domain code has its own translated message, and an unknown one names the code', () => {
    expect(refusedError({ code: 'BAZAAR_OFFER_SELF', retryable: false }, 'error.command_rejected').messageKey).toBe('error.bazaar_offer_self');
    const unknown = refusedError({ code: 'BAZAAR_UNHEARD_OF', retryable: false }, 'error.command_rejected');
    expect([unknown.messageKey, unknown.params?.['code']]).toEqual(['error.command_rejected', 'BAZAAR_UNHEARD_OF']);
  });

  it('DIV-11 the matching edge has one schema, owned by mutiny', () => {
    const edge = { giverId: 'a', receiverId: 'b', inventoryItemId: 'i', listingCid: 'l', wantCid: 'w', valueMinor: '10', currency: 'CAD', distanceBucket: 0, wantCreatedAt: 0 };
    expect(matchEdgeSchema.safeParse(edge).success).toBe(true);
    expect(matchEdgeSchema.safeParse({ ...edge, valueMinor: '1'.repeat(31) }).success).toBe(false);
  });

  it('PS-011-04.R03 buyer material-change offer reconfirmation detects term diffs, orders withdrawal before replacement, and lets the seller accept', async () => {
    const seller = await app('reconfirm-seller');
    const buyer = await app('reconfirm-buyer');
    await seller.command('market.pwa.prepare', {});
    await buyer.command('market.pwa.prepare', {});

    const listingId = createHourlyPublicUuidV7(seller.clock.now());
    await seller.command('bazaar.listing.create', { ...listing(listingId), value: { amount: '12500', currency: 'CAD' } });
    const pub1 = await seller.command('bazaar.listing.publish', { listingId, expectedRevision: 1 }) as { envelope: { cid: string } };
    await buyer.command('discovery.listing.retain', { envelope: pub1.envelope });

    const first = await buyer.command('bazaar.offer.make', {
      listingId, listingCid: pub1.envelope.cid, amount: { amount: '11000', currency: 'CAD' },
    }) as { offerId: string };
    type ReconfirmOverview = {
      offers: {
        id: string; revision: number;
        data: { localRole: 'buyer' | 'seller'; listingId: string; sellerId: string; status: string; streamId: string; expiresAt: string; withdrawalCid?: string; listingTerms: { categoryId: string; condition?: string; value?: { amount: string; currency: string } }; amount: { amount: string; currency: string } };
        reconfirm?: ReconfirmContext;
        sellerTermsChanged?: boolean;
      }[];
      deals: { id: string; revision: number; data: { contextRef: { id: string } } }[];
      statements: { stream: string; envelope: { cid: string; type: string; seq: number; createdAt: string } }[];
    };
    const readOverview = async (h: typeof seller): Promise<ReconfirmOverview> => {
      const result = await h.query('market.pwa.overview', {});
      if (!result.ok) throw new Error(result.error.code);
      return result.value.value as ReconfirmOverview;
    };

    const initialStatements = exportStatementsForOffer(await readOverview(buyer) as never, first.offerId, undefined, buyer.clock.now());
    expect(initialStatements.map(s => s.type)).toEqual(['classrup.bazaar.offer/v1']);
    await seller.command('bazaar.offer.receive', { envelope: initialStatements[0] });

    const listingRev = async () => {
      const got = await seller.query('bazaar.listing.get', { listingId });
      if (!got.ok) throw new Error(got.error.code);
      return (got.value.value as { revision: number }).revision;
    };

    // Non-material edit (title/description only) must not trigger reconfirmation or block seller acceptance.
    await seller.command('bazaar.listing.edit', {
      listingId, expectedRevision: await listingRev(), title: 'Updated bicycle title', description: 'A working bicycle for local pickup, cleaned.',
      categoryId: CATEGORY, condition: 'good', regionCell: 'c2b2', value: { amount: '12500', currency: 'CAD' }, barterOptIn: false,
    });
    const pubNonMaterial = await seller.command('bazaar.listing.publish', { listingId, expectedRevision: await listingRev() }) as { envelope: { cid: string } };
    await buyer.command('discovery.listing.retain', { envelope: pubNonMaterial.envelope });
    expect((await readOverview(seller)).offers[0]!.sellerTermsChanged).toBeUndefined();
    expect((await readOverview(buyer)).offers[0]!.reconfirm).toBeUndefined();

    // Material edit (condition + declared value) blocks seller acceptance and surfaces buyer reconfirmation once republished.
    await seller.command('bazaar.listing.edit', {
      listingId, expectedRevision: await listingRev(), title: 'Updated bicycle title', description: 'A working bicycle for local pickup, cleaned.',
      categoryId: CATEGORY, condition: 'fair', regionCell: 'c2b2', value: { amount: '15000', currency: 'CAD' }, barterOptIn: false,
    });
    const sellerAfterMaterial = (await readOverview(seller)).offers[0]!;
    expect(sellerAfterMaterial.sellerTermsChanged).toBe(true);
    await expect(seller.command('bazaar.offer.accept', {
      offerId: first.offerId, expectedRevision: sellerAfterMaterial.revision, readConfirmed: true,
    })).rejects.toThrow('CONFLICT_STATE');

    const pub2 = await seller.command('bazaar.listing.publish', { listingId, expectedRevision: await listingRev() }) as { envelope: { cid: string; payload: { revision: number } } };
    await buyer.command('discovery.listing.retain', { envelope: pub2.envelope });

    const buyerBeforeReconfirm = (await readOverview(buyer)).offers[0]!;
    expect(buyerBeforeReconfirm.reconfirm).toEqual({
      listingCid: pub2.envelope.cid,
      listingRevision: pub2.envelope.payload.revision,
      currentTerms: { categoryId: CATEGORY, condition: 'fair', value: { amount: '15000', currency: 'CAD' } },
      available: true,
    });
    const diff = describeListingTermChanges(buyerBeforeReconfirm.data.listingTerms, buyerBeforeReconfirm.reconfirm!.currentTerms);
    expect(diff).toHaveLength(2);
    expect(diff[0]).toBe('Condition: Good → Fair');
    expect(diff[1]!.replace(/\s/g, ' ')).toContain('125.00');
    expect(diff[1]!.replace(/\s/g, ' ')).toContain('150.00');
    expect(diff[1]).toContain('CAD');

    // Buyer reconfirms with an adjusted amount; both withdrawal and new offer share the same fake-clock timestamp.
    const reconfirmed = await buyer.command('bazaar.offer.reconfirm', {
      offerId: first.offerId,
      expectedRevision: buyerBeforeReconfirm.revision,
      listingCid: pub2.envelope.cid,
      amount: { amount: '10500', currency: 'CAD' },
    }) as { offerId: string };
    expect(reconfirmed.offerId).not.toBe(first.offerId);

    const buyerAfter = await readOverview(buyer);
    const ordered = exportStatementsForOffer(buyerAfter as never, reconfirmed.offerId, first.offerId, buyer.clock.now());
    expect(ordered.map(s => s.type)).toEqual([
      'classrup.bazaar.offer/v1',
      'classrup.bazaar.offer_withdrawal/v1',
      'classrup.bazaar.offer/v1',
    ]);
    // Withdrawal of the old offer must strictly precede the replacement offer regardless of createdAt ties.
    for (const envelope of ordered) {
      await seller.command('bazaar.offer.receive', { envelope });
    }

    const sellerAfterImport = await readOverview(seller);
    const oldOnSeller = sellerAfterImport.offers.find(row => row.id === first.offerId)!;
    const newOnSeller = sellerAfterImport.offers.find(row => row.id === reconfirmed.offerId)!;
    expect(oldOnSeller.data.status).toBe('withdrawn');
    expect(newOnSeller.data.status).toBe('made');
    expect(newOnSeller.data.amount).toEqual({ amount: '10500', currency: 'CAD' });
    expect(newOnSeller.sellerTermsChanged).toBeUndefined();

    const accepted = await seller.command('bazaar.offer.accept', {
      offerId: newOnSeller.id, expectedRevision: newOnSeller.revision, readConfirmed: true,
    }) as { dealId: string };
    expect(accepted.dealId).toBeTruthy();
  }, 60_000);
});
