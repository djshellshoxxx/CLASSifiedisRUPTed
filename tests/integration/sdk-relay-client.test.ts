// The SDK's JavaScript package against the real relay: a batch built by the WASM SDK goes over HTTP and comes back as a
// typed result. The HTTP half needs WASM_PKG_DIR (`wasm-bindgen --target nodejs` output); the retry half always runs.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseRelayConfig } from '../../apps/relay/src/config.ts';
import { startRelay } from '../../apps/relay/src/server.ts';
import { loadNodeWasm, type SdkResult } from '../../sdk/rust/wasm/js/index.mjs';
import { sendRelayBatch } from '../../sdk/rust/wasm/js/relay.mjs';

const WASM_PKG_DIR = process.env['WASM_PKG_DIR']?.trim() || null;
const INBOX = 'https://relay.example/fed/v1/inbox';
const HOUR = 3_600_000;

function ok<T>(result: SdkResult<T>): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
}

describe.skipIf(WASM_PKG_DIR === null)('relay client over HTTP', () => {
  it('sends an SDK-built batch to the relay and reads typed outcomes, a replay and a refusal', async () => {
    const sdk = await loadNodeWasm(WASM_PKG_DIR as string);
    const relaySeed = new Uint8Array(randomBytes(32));
    const authorSeed = new Uint8Array(randomBytes(32));
    const relayDid = ok(sdk.ed25519PublicKey(relaySeed)).did;
    const author = ok(sdk.ed25519PublicKey(authorSeed)).did;
    const now = Date.now();
    // The relay accepts public listing times only on the hour.
    const createdAt = new Date(now - (now % HOUR)).toISOString();
    const envelope = ok(
      sdk.signEnvelope(
        {
          type: 'classrup.bazaar.listing/v1',
          author,
          createdAt,
          seq: 1,
          prev: null,
          payload: {
            listingId: 'listing-1',
            title: 'Road bike',
            description: 'Blue, 54cm',
            categoryId: 'bikes',
            tenantId: 'peer',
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
            mailboxHints: [{ relayId: 'peer', mailboxId: 'mb-1' }],
            publishedAt: createdAt,
            expiresAt: new Date(now - (now % HOUR) + 24 * HOUR).toISOString(),
          },
          ext: { stream: 'pub', signerKey: author },
        },
        authorSeed,
      ),
    );
    const build = (seed: Uint8Array) =>
      ok(
        sdk.buildRelayBatch(
          { targetUri: INBOX, keyid: 'peer#k1', batchId: 'batch-1', nowMs: now, expiresInSec: 120, envelopes: [envelope.canonical] },
          seed,
        ),
      );

    const dir = mkdtempSync(join(tmpdir(), 'sdk-relay-'));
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
      // Behind a proxy the address posted to differs from the signed inbox URI, as it does here.
      const url = `http://127.0.0.1:${relay.port}/fed/v1/inbox`;
      const expected = { batchId: 'batch-1', relayId: 'peer', results: [{ index: 0, cid: envelope.cid, status: 'accepted' }] };

      const batch = build(relaySeed);
      expect(await sendRelayBatch(url, batch)).toMatchObject({ ok: true, attempts: 1, value: { ...expected, replayed: false } });
      expect(await sendRelayBatch(url, batch)).toMatchObject({ ok: true, value: { ...expected, replayed: true } });

      expect(await sendRelayBatch(url, build(authorSeed))).toMatchObject({
        ok: false,
        attempts: 1,
        error: { kind: 'problem', status: 401, code: 'FEDERATION_REQUEST_SIGNATURE_INVALID', resend: 'never' },
      });
    } finally {
      await relay.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('relay client retries', () => {
  const batch = {
    body: '{"batchId":"b","envelopes":[{}]}',
    signatureInput: 'i',
    signature: 's',
    contentDigest: 'd',
  };
  const limited = (retryAfter: string) =>
    new Response(JSON.stringify({ code: 'RATE_LIMITED', retryable: true }), {
      status: 429,
      headers: { 'content-type': 'application/problem+json', 'retry-after': retryAfter },
    });

  it('repeats a lost or rate limited send with the same bytes, and leaves long waits to the caller', async () => {
    const reply = { batchId: 'b', relayId: 'r', replayed: true, results: [{ index: 0, cid: 'c', status: 'duplicate' }] };
    const answers: Array<() => Response> = [
      () => {
        throw new TypeError('connection reset');
      },
      () => limited('0'),
      () => Response.json(reply),
    ];
    const sent: unknown[] = [];
    const fetch = async (_url: unknown, init?: RequestInit) => {
      sent.push(init?.body);
      return answers[sent.length - 1]!();
    };
    expect(await sendRelayBatch(INBOX, batch, { fetch, retryDelayMs: 0 })).toEqual({ ok: true, value: reply, attempts: 3 });
    expect(sent).toEqual([batch.body, batch.body, batch.body]);

    expect(await sendRelayBatch(INBOX, batch, { fetch: async () => limited('3600') })).toMatchObject({
      ok: false,
      attempts: 1,
      error: { code: 'RATE_LIMITED', retryAfterMs: 3_600_000, resend: 'same_batch' },
    });
  });
});
