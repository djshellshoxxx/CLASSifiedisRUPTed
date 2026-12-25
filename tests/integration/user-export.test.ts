// CTR-IOX-001 IOX-5: one call returns every module's export section, and the full export composes from them.
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createMemoryStorage, type Storage } from '../../packages/kernel/src/index.ts';
import { dataExport } from '../../packages/privacy/src/index.ts';
import { didFromPublicKey } from '../../packages/security/src/index.ts';
import { sniping } from '../../packages/auctions/src/index.ts';
import { flagSettingRepo } from '../../packages/platform/src/configuration/flags/index.ts';
// Loading a module registers its sections.
import '../../packages/bazaar/src/index.ts';
import '../../packages/blindmatch/src/index.ts';
import '../../packages/commerce/src/index.ts';
import '../../packages/comms/src/index.ts';
import '../../packages/discovery/src/index.ts';
import '../../packages/identity/src/index.ts';
import '../../packages/moderation/src/index.ts';
import '../../packages/mutiny/src/index.ts';
import '../../packages/notify/src/index.ts';

const did = () => didFromPublicKey(new Uint8Array(generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).subarray(-32)));
const me = did();
const peer = did();
const AT = '2026-01-01T00:00:00.000Z';

const put = (storage: Storage, type: string, id: string, data: unknown, idx: [string | null, string | null, string | null, string | null] = [null, null, null, null]) =>
  storage.transaction((tx) => tx.records.put({ tenant: me, type, id, data, idx, expectedRevision: 0, now: 0 }));

const auctions = (storage: Storage): dataExport.ExportSectionDefinition => ({
  name: 'auctions.extensions', moduleId: 'F04.S02.M02', recordTypes: ['auctions.extension'],
  excluded: { 'auctions.extension_meta': 'derived chain anchor', 'auctions.extension_quarantine': 'rejected inbound rows' },
  port: () => sniping.createExtensionExportSectionPort({ storage, terms: async () => undefined }),
});

const sections = async (storage: Storage) => dataExport.userExportSections({ storage, tenantId: me, additional: [auctions(storage)] });

const bundle = async (storage: Storage) => {
  const found = await sections(storage);
  if (!found.ok) throw new Error(JSON.stringify(found.error.params));
  return dataExport.buildExportBundle(found.value, { tenantId: me, accountId: 'account', signer: { principal: me, sign: async () => 'signature' }, now: () => new Date(AT) });
};

/** Every record type a package declares, read from source so a new table cannot be forgotten. */
function declaredRecordTypes(): string[] {
  const root = fileURLToPath(new URL('../../packages/', import.meta.url));
  const types: string[] = [];
  for (const name of readdirSync(root).filter((pkg) => existsSync(`${root}${pkg}/src`))) {
    for (const file of readdirSync(`${root}${name}/src`, { recursive: true, encoding: 'utf8' })) {
      if (!file.endsWith('.ts') || /\.test\.ts$|(^|\/)testing\/|contract-suite\.ts$|^storage\/repo\.ts$/.test(file)) continue;
      const source = readFileSync(`${root}${name}/src/${file}`, 'utf8');
      const found = [...source.matchAll(/\bdefineRepo\(\{\s*type:\s*'([^']+)'/g)].map((match) => match[1]!);
      expect(found.length, `${name}/${file}: a defineRepo without a literal type`).toBe(source.match(/\bdefineRepo\(\{/g)?.length ?? 0);
      types.push(...found);
    }
  }
  return types;
}

describe('CTR-IOX-001:IOX-5 complete user export', () => {
  it('CTR-IOX-001:IOX-5 covers or excludes every declared record type and fails closed on any other', async () => {
    const storage = createMemoryStorage();
    const types = declaredRecordTypes();
    expect(types.length).toBeGreaterThan(80);
    for (const type of types) await put(storage, type, 'row', {});
    const covered = await sections(storage);
    expect(covered.ok ? undefined : covered.error.params).toBeUndefined();
    await put(storage, 'future.table', 'row', {});
    const refused = await sections(storage);
    expect(refused.ok ? undefined : refused.error.params).toEqual({ reason: 'uncovered_record_type', recordType: 'future.table' });
  });

  it('CTR-IOX-001:IOX-5 composes every section with the owner data and no secret, P4 or unclassified field', async () => {
    const storage = createMemoryStorage();
    const listing = { kind: 'sell', status: 'draft', onHand: 1, title: 'Lamp', description: '', categoryId: 'c', tags: ['a'], locale: 'en', barterOptIn: false };
    await put(storage, 'bazaar.listing', 'mine', { ...listing, ownerId: me, privateNotes: 'my-private-note' });
    await put(storage, 'bazaar.listing', 'theirs', { ...listing, ownerId: peer, privateNotes: 'peer-private-note' });
    await put(storage, 'bazaar.offer', 'offer', { buyerId: me, sellerId: peer, amount: { amount: '5', currency: 'CAD' } });
    await put(storage, 'commerce.deal', 'deal', { id: 'deal', parties: [{ did: me, role: 'payer' }], peerSync: { [peer]: 'peer_accepted' } });
    await put(storage, 'commerce.receipt', 'receipt', { id: 'receipt', signerId: me });
    await put(storage, 'commerce.dispute_case', 'case', { id: 'case', openerId: me });
    await put(storage, 'comms.consent', 'consent', { status: 'valid' });
    await put(storage, 'comms.safe_spot_trust', 'trust', { pinnedCurators: [peer], hiddenStarterEntries: [], acknowledgedListVersion: 0, lastSeenListVersion: 0 });
    await put(storage, 'discovery.location_setting', me, { ownerDid: me, homeCell5: 'c2b2m', publicLevel: 'L0' });
    await put(storage, 'discovery.retained_listing', 'kept', { ownerId: peer, projection: null, envelopes: [{ payload: { title: 'Peer lamp' } }] });
    await put(storage, 'blindmatch.private_intent', 'intent', { ownerId: me, state: 'active' });
    await put(storage, 'mutiny.coordination', 'barter', { ownerId: me, state: { status: 'proposed', consentCids: { [peer]: 'cid-consent' }, commitFeasibility: null } });
    await put(storage, 'notify.notification', 'note', { userDid: me, category: 'offers' });
    await put(storage, 'notify.channel_consent', 'channel', { userDid: me, channel: 'push', unsubscribeTokenHash: 'canary-token-hash' });
    await put(storage, 'notify.channel_identifier', 'channel', { userDid: me, issuedAt: AT, sealed: 'canary-sealed-address' });
    await put(storage, 'moderation.signal', 'signal', { subjectKey: me, authorKey: peer, reason: 'peer-words-about-me', weight: 1 });
    await put(storage, 'governance.profile_selection', 'vault_selection', { entries: [], updatedAt: AT });
    const rows: [type: string, id: string, data: unknown][] = [
      ['bazaar.listing_revision', 'r', { listingId: 'mine', ownerId: me, changedFields: ['title'], snapshot: { ownerId: me, title: 'Lamp' } }],
      ['bazaar.publication', 'p', { listingId: 'mine', envelope: { author: me } }],
      ['bazaar.archive_record', 'a', { listingId: 'mine', ownerId: me, status: 'closed' }],
      ['bazaar.inventory_hold', 'h', { listingId: 'mine', ownerId: me, state: 'active' }],
      ['bazaar.negotiation', 'chain', { buyerId: me, sellerId: peer, status: 'open' }],
      ['bazaar.negotiation_round', 'round', { negotiationId: 'chain', proposerId: peer, amount: { amount: '4', currency: 'CAD' } }],
      ['commerce.crypto_request', 'request', { payerId: me, payeeId: peer, status: 'open' }],
      ['commerce.currency', 'TOK', { code: 'TOK', kind: 'crypto' }],
      ['commerce.fx_quote', 'quote', { base: 'CAD', quote: 'TOK' }],
      ['mutiny.want', 'want', { ownerId: me, envelope: { author: me, ext: {} } }],
      ['notify.preference', 'offers', { userDid: me, category: 'offers', push: false }],
      ['governance.taxonomy_trust', 'trust', { publisherId: peer, trustedAt: AT }],
      ['moderation.risk_assessment', 'risk', { subjectRef: me, score: 1 }],
      ['moderation.spam_folded', 'folded', { ownerKey: me, score: 1 }],
      ['moderation.account_limit', 'limit', { subjectKey: me, effectiveValue: 1 }],
    ];
    for (const [type, id, data] of rows) await put(storage, type, id, data);
    const scope: [string | null, string | null, string | null, string | null] = [null, null, null, null];
    scope[flagSettingRepo.slots.scope - 1] = 'vault';
    await put(storage, flagSettingRepo.type, 'flag', { id: '0195aaaa-0000-7000-8000-000000000001', scope: 'vault', tenantId: me, key: 'core.example', value: 'on', changedBy: me, revision: 1, createdAt: AT, updatedAt: AT }, scope);

    const result = await bundle(storage);
    if (!result.ok) throw new Error(JSON.stringify(result.error.params));
    const { text, manifest } = result.value;
    const empty = Object.entries(manifest.counts).filter(([, count]) => count === 0).map(([name]) => name);
    expect(empty).toEqual(['auctions.extensions']);
    expect(text).toContain('core.example');
    expect(Object.keys(manifest.counts)).toEqual(expect.arrayContaining([...dataExport.REQUIRED_EXPORT_SECTIONS]));
    for (const secret of ['canary-token-hash', 'canary-sealed-address', 'unsubscribeTokenHash', '"sealed"', 'peer-private-note', 'peer-words-about-me']) expect(text).not.toContain(secret);
    // P2 and P3 data of the owner is there, including DID-keyed maps.
    for (const kept of ['my-private-note', 'c2b2m', 'peer_accepted', 'cid-consent', 'Peer lamp', '"amount":"5"']) expect(text).toContain(kept);

    await put(storage, 'bazaar.listing', 'odd', { ...listing, ownerId: me, undeclared: 'x' });
    const refused = await bundle(storage);
    expect(refused.ok ? undefined : refused.error.params).toMatchObject({ section: 'bazaar.listings' });
  });
});
