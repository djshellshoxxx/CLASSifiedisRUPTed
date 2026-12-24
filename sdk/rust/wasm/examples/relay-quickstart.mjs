// Relay quickstart for an app that has installed `classrupted-wasm` (see ../../README.md):
//   node relay-quickstart.mjs config   prints a development config for apps/relay
//   node relay-quickstart.mjs send     signs a listing, sends it and prints the typed result
// The request signing key comes from QUICKSTART_RELAY_SEED (64 hex characters) and is never printed.
import { randomBytes } from 'node:crypto';
import { loadNodeWasm } from 'classrupted-wasm';
import { sendRelayBatch } from 'classrupted-wasm/relay';

const port = Number(process.env.RELAY_PORT ?? 8787);
const inboxUri = `http://127.0.0.1:${port}/fed/v1/inbox`;
const relayId = 'dev.example';
const keyId = `${relayId}#key-1`;

const [mode] = process.argv.slice(2);
const hex = process.env.QUICKSTART_RELAY_SEED ?? '';
if (!['config', 'send'].includes(mode) || !/^[0-9a-f]{64}$/i.test(hex)) {
  console.error('usage: QUICKSTART_RELAY_SEED=<64 hex characters> node relay-quickstart.mjs config|send');
  process.exit(2);
}
const relaySeed = Uint8Array.from(Buffer.from(hex, 'hex'));

/** SDK calls return { ok, value } or { ok, error }; they do not throw. */
const unwrap = (result) => {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
};
const sdk = await loadNodeWasm();

if (mode === 'config') {
  const relayDid = unwrap(sdk.ed25519PublicKey(relaySeed)).did;
  const config = {
    listen: { host: '127.0.0.1', port },
    inboxUri,
    tenantScope: 'tenant:localhost',
    databasePath: 'relay.sqlite',
    peers: [
      {
        keyId,
        relayId,
        requestPublicKey: relayDid,
        statementKeys: [relayDid],
        quota: { windowSeconds: 3600, maxBatches: 100, maxEnvelopes: 1000 },
      },
    ],
  };
  console.log(JSON.stringify(config, null, 2));
} else {
  // A new author per run, so that running this twice does not fork one author's chain.
  const authorSeed = Uint8Array.from(randomBytes(32));
  const author = unwrap(sdk.ed25519PublicKey(authorSeed)).did;
  const now = Date.now();
  // The relay accepts public listing times only on the hour.
  const hour = now - (now % 3_600_000);
  const createdAt = new Date(hour).toISOString();

  const envelope = unwrap(
    sdk.signEnvelope(
      {
        type: 'classrup.bazaar.listing/v1',
        author,
        createdAt,
        seq: 1,
        prev: null,
        ext: { stream: 'pub', signerKey: author },
        payload: {
          listingId: 'listing-1',
          title: 'Road bike',
          description: 'Blue, 54cm',
          categoryId: 'bikes',
          tenantId: relayId,
          locale: 'en',
          regionCell: 'u33d',
          listingRevision: 1,
          inStock: true,
          barterAcceptable: true,
          federationOptIn: true,
          tags: [],
          media: [],
          kind: 'sell',
          sell: {
            askingPrice: { amount: '25000', currency: 'EUR' },
            acceptedCurrencies: ['EUR'],
            paymentMethods: ['cash'],
            negotiable: true,
            pickup: true,
            delivery: false,
          },
          mailboxHints: [{ relayId, mailboxId: 'mb-1' }],
          publishedAt: createdAt,
          expiresAt: new Date(hour + 24 * 3_600_000).toISOString(),
        },
      },
      authorSeed,
    ),
  );

  const batch = unwrap(
    sdk.buildRelayBatch(
      {
        targetUri: inboxUri,
        keyid: keyId,
        batchId: `batch-${randomBytes(16).toString('hex')}`,
        nowMs: now,
        expiresInSec: 300,
        envelopes: [envelope.canonical],
      },
      relaySeed,
    ),
  );

  const sent = await sendRelayBatch(inboxUri, batch);
  console.log(JSON.stringify(sent, null, 2));
  if (!sent.ok) process.exit(1);

  // The same batch again is answered from the relay's ledger.
  const again = await sendRelayBatch(inboxUri, batch);
  console.log(`sent again: ok=${again.ok} replayed=${again.ok && again.value.replayed}`);
}
