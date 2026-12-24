// The SDK's statement builders against the real relay: what they build is signed, sent over HTTP and accepted, and what
// the relay would refuse is refused before it is signed. The HTTP half needs WASM_PKG_DIR.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseRelayConfig } from '../../apps/relay/src/config.ts';
import { startRelay } from '../../apps/relay/src/server.ts';
import {
  buildListing,
  buildProfile,
  buildTombstone,
  publicHour,
  type BuildResult,
  type Json,
  type ListingFields,
  type PreviousEnvelope,
  type StatementHeader,
} from '../../sdk/rust/wasm/js/builders.mjs';
import { loadNodeWasm, type SdkResult } from '../../sdk/rust/wasm/js/index.mjs';
import { sendRelayBatch } from '../../sdk/rust/wasm/js/relay.mjs';

const WASM_PKG_DIR = process.env['WASM_PKG_DIR']?.trim() || null;
const INBOX = 'https://relay.example/fed/v1/inbox';
const DAY = 24 * 3_600_000;

function ok<T>(result: SdkResult<T>): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
}

function built(result: BuildResult) {
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}

const common = {
  title: 'Road bike',
  description: 'Blue, 54cm',
  categoryId: 'bikes',
  tenantId: 'peer',
  locale: 'en',
  regionCell: 'u33d',
  mailboxHints: [{ relayId: 'peer', mailboxId: 'mb-1' }],
  federationOptIn: true as const,
};
const later = publicHour(Date.now() + 7 * DAY);
const listings: ListingFields[] = [
  {
    ...common,
    listingId: 'sell-1',
    expiresAt: later,
    kind: 'sell',
    media: [{ ref: 'blob:1', alt: 'A blue bike' }],
    variants: [{ variantId: 'v1', label: '54cm', attributes: { colour: 'blue' }, inStock: true }],
    sell: {
      askingPrice: { amount: '25000', currency: 'EUR' },
      acceptedCurrencies: ['EUR'],
      paymentMethods: ['cash'],
      negotiable: true,
      pickup: true,
      delivery: false,
    },
  },
  {
    ...common,
    listingId: 'want-1',
    expiresAt: later,
    kind: 'want',
    want: { categoryId: 'bikes', keywords: ['road'], minCondition: 'good', barterAcceptable: true, neededBy: later },
  },
  { ...common, listingId: 'give-1', expiresAt: later, kind: 'giveaway', giveaway: { selectionMode: 'first', queueLimit: 3 } },
];

describe.skipIf(WASM_PKG_DIR === null)('built statements on a real relay', () => {
  it('has a profile, every listing kind and a tombstone accepted over HTTP', async () => {
    const sdk = await loadNodeWasm(WASM_PKG_DIR as string);
    const relaySeed = new Uint8Array(randomBytes(32));
    const authorSeed = new Uint8Array(randomBytes(32));
    const relayDid = ok(sdk.ed25519PublicKey(relaySeed)).did;
    const author = ok(sdk.ed25519PublicKey(authorSeed)).did;

    // One author, one chain: each statement names the one signed before it.
    let previous: PreviousEnvelope | null = null;
    const envelopes: string[] = [];
    const cids: string[] = [];
    const sign = (make: (header: StatementHeader) => BuildResult): void => {
      const draft = built(make({ author, previous }));
      const signed = ok(sdk.signEnvelope(draft, authorSeed));
      previous = { seq: draft.seq, cid: signed.cid };
      envelopes.push(signed.canonical);
      cids.push(signed.cid);
    };
    sign((h) => buildProfile({ ...h, profile: { displayPseudonym: 'Sam', regionCell: 'u33db', federationOptIn: true } }));
    for (const listing of listings) sign((h) => buildListing({ ...h, listing }));
    sign((h) => buildTombstone({ ...h, target: 'sell-1', reason: 'sold' }));

    const dir = mkdtempSync(join(tmpdir(), 'sdk-builders-'));
    process.env['RELAY_SECRET_AUDIT_PEPPER'] = randomBytes(32).toString('hex');
    const relay = await startRelay({
      config: parseRelayConfig(
        {
          listen: { port: 0 },
          inboxUri: INBOX,
          tenantScope: 'tenant:relay.example',
          databasePath: 'relay.sqlite',
          peers: [
            {
              keyId: 'peer#k1',
              relayId: 'peer',
              requestPublicKey: relayDid,
              statementKeys: [relayDid],
              quota: { windowSeconds: 3600, maxBatches: 10, maxEnvelopes: 100 },
            },
          ],
        },
        dir,
      ),
    });
    try {
      const batch = ok(
        sdk.buildRelayBatch(
          { targetUri: INBOX, keyid: 'peer#k1', batchId: 'batch-1', nowMs: Date.now(), expiresInSec: 120, envelopes },
          relaySeed,
        ),
      );
      const sent = await sendRelayBatch(`http://127.0.0.1:${relay.port}/fed/v1/inbox`, batch);
      if (!sent.ok) throw new Error(sent.error.message);
      expect(sent.value.results).toEqual([
        ...cids.slice(0, -1).map((cid, index) => ({ index, cid, status: 'accepted' })),
        expect.objectContaining({ status: 'accepted', deletion: expect.objectContaining({ cids: [cids[1]], pendingTarget: false }) }),
      ]);
    } finally {
      await relay.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('statement builders', () => {
  const author = `did:key:z6Mk${'a'.repeat(44)}`;
  const listing = listings[0]!;

  it('name every reason the relay would refuse, and change nothing to make it pass', () => {
    const refused = buildListing({
      author,
      previous: null,
      listing: {
        ...listing,
        regionCell: 'u33dbcd',
        expiresAt: '2026-12-31T10:30:00Z',
        federationOptIn: false as unknown as true,
        ...({ lat: 52.5 } as object),
      },
    });
    if (refused.ok) throw new Error('expected a refusal');
    expect(refused.error.code).toBe('FEDERATION_NOT_OPTED_IN');
    expect(refused.error.issues.map((i) => [i.path, i.reason])).toEqual([
      ['listing.federationOptIn', 'not_opted_in'],
      ['listing.lat', 'coordinate_forbidden'],
      ['listing.regionCell', 'location_finer_than_l2'],
      ['listing.expiresAt', 'fine_grained_timestamp'],
    ]);
    expect(buildTombstone({ author, target: 't', reason: 'r' } as never)).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION_FAILED', issues: [{ path: 'previous', reason: 'required' }] },
    });
  });

  it('refuses what would be moved to another day, or be too deep for the relay', () => {
    let attributes: Record<string, Json> = {};
    for (let level = 0; level < 14; level++) attributes = { a: attributes };
    const variants = [{ variantId: 'v1', label: 'l', attributes, inStock: true }];
    const refused = buildListing({ author, previous: null, listing: { ...listing, expiresAt: '2027-02-30T10:00:00Z', variants } });
    expect(refused.ok ? [] : refused.error.issues.map((i) => i.reason)).toEqual(['invalid_time', 'nesting_too_deep']);
  });

  it('keeps a want budget private unless it is marked visible', () => {
    const want = { ...(listings[1] as ListingFields & { kind: 'want' }) };
    const maxBudget = { amount: '100', currency: 'EUR' };
    const make = (budgetVisible?: boolean) =>
      buildListing({
        author,
        previous: null,
        listing: { ...want, want: { ...want.want, maxBudget, ...(budgetVisible === undefined ? {} : { budgetVisible }) } },
      });
    expect(make()).toMatchObject({ ok: false, error: { reason: 'budget_not_visible' } });
    expect(built(make(true)).payload['want']).toMatchObject({ maxBudget, quantityWanted: 1 });
    expect(built(make(true)).payload['want']).not.toHaveProperty('budgetVisible');
  });
});
