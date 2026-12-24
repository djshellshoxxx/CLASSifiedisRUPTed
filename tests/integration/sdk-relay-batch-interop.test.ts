// A batch built through the port is accepted by the TypeScript relay inbox, and the port's chain operations answer the
// shared chain-order vectors. The Rust SDK half runs when WASM_PKG_DIR points at `wasm-bindgen --target nodejs` output.
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { unwrap } from '../../packages/kernel/src/index.ts';
import { ed25519GetPublicKey } from '../../packages/security/src/index.ts';
import {
  createInMemoryBlocklist,
  createInMemoryInboxStore,
  createInMemoryNonceStore,
  createInMemoryPeerQuotas,
  createInMemoryPeerRegistry,
  createStatementAuthzPort,
  ingestRelayBatch,
  type RelayInboxDeps,
} from '../../packages/federation/src/index.ts';
import {
  createLegacyTsPort,
  createRustSdkPort,
  type ExtendedProtocolPort,
  type RustSdkWasmBindings,
  type SignedEnvelope,
} from '../../packages/protocol-port/src/index.ts';

const REPO_ROOT = resolve(import.meta.dirname, '../..');
const HOUR = 3_600_000;
const NOW = Date.parse('2026-12-24T10:00:00.000Z');
const INBOX = 'https://relay-a.example/fed/v1/inbox';

const WASM_PKG_DIR = process.env['WASM_PKG_DIR']?.trim() || null;
if (WASM_PKG_DIR !== null && !existsSync(resolve(WASM_PKG_DIR, 'classrupted_wasm.js'))) {
  throw new Error(`WASM_PKG_DIR is set to "${WASM_PKG_DIR}" but holds no classrupted_wasm.js`);
}

async function rustSdkPort(): Promise<ExtendedProtocolPort> {
  const wrapper = (await import(pathToFileURL(resolve(REPO_ROOT, 'sdk/rust/wasm/js/index.mjs')).href)) as {
    loadNodeWasm(dir: string): Promise<RustSdkWasmBindings>;
  };
  return createRustSdkPort(await wrapper.loadNodeWasm(WASM_PKG_DIR as string));
}

function ok<T>(r: { ok: true; value: T } | { ok: false; error: { code: string; message: string } }): T {
  if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`);
  return r.value;
}

const aliceKey = new Uint8Array(32).fill(0x11);
const relayKey = new Uint8Array(32).fill(0x33);

function inbox(): RelayInboxDeps {
  return {
    inboxUri: INBOX,
    tenantScope: 'tenant:relay-a',
    store: createInMemoryInboxStore(),
    clock: { now: () => NOW },
    nonces: createInMemoryNonceStore(),
    peers: createInMemoryPeerRegistry({
      'relay:b#k1': {
        relayId: 'relay-b',
        requestPublicKey: ed25519GetPublicKey(relayKey),
        statementKeys: [],
        quota: { windowMs: HOUR, maxBatches: 10, maxEnvelopes: 100 },
      },
    }),
    quotas: createInMemoryPeerQuotas(),
    blocklist: createInMemoryBlocklist({ dids: [] }),
    authz: createStatementAuthzPort({
      roleResolverPort: { roleFor: async () => 'member' as const },
      statementRoleResolverPort: { roleFor: async () => 'member' as const },
      keyStatusPort: { keyStatus: async () => 'active' as const, ownerDidForKey: async (keyId: string) => keyId },
    }),
  };
}

async function listing(port: ExtendedProtocolPort, seq: number, prev: string | null): Promise<SignedEnvelope> {
  const did = ok(await port.didKeyEncode(ed25519GetPublicKey(aliceKey)));
  const createdAt = new Date(NOW).toISOString();
  return ok(
    await port.signEnvelope(
      {
        v: 1,
        type: 'classrup.bazaar.listing/v1',
        author: did,
        createdAt,
        seq,
        prev,
        payload: {
          listingId: 'listing-1',
          title: `Road bike r${seq} \u00e9\u{1F6B2}`,
          description: 'Blue, 54cm',
          categoryId: 'bikes',
          tenantId: 'relay-b',
          locale: 'en',
          regionCell: 'u33d',
          listingRevision: seq,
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
          mailboxHints: [{ relayId: 'relay-b', mailboxId: 'mb-1' }],
          publishedAt: createdAt,
          expiresAt: new Date(NOW + 24 * HOUR).toISOString(),
        },
        ext: { stream: 'pub', signerKey: did },
      },
      aliceKey,
    ),
  );
}

async function buildAndDeliver(port: ExtendedProtocolPort) {
  const first = await listing(port, 1, null);
  const second = await listing(port, 2, first.cid);
  const batch = ok(
    await port.buildRelayBatch(
      { targetUri: INBOX, keyid: 'relay:b#k1', batchId: 'batch-"1"', envelopes: [first, second], nowMs: NOW },
      relayKey,
    ),
  );
  const delivered = unwrap(await ingestRelayBatch(batch, inbox()));
  expect(delivered).toMatchObject({
    relayId: 'relay-b',
    replayed: false,
    results: [
      { index: 0, cid: first.cid, status: 'accepted' },
      { index: 1, cid: second.cid, status: 'accepted' },
    ],
  });
  return batch;
}

interface VectorCase {
  readonly id: string;
  readonly op: 'decide' | 'drain' | 'expired' | 'verify_chain';
  readonly envelope?: unknown;
  readonly input: Record<string, unknown>;
  readonly expect: Record<string, unknown>;
  readonly rust?: Record<string, unknown>;
}

interface Fill {
  readonly prefix: string;
  readonly count: number;
  readonly author: string;
  readonly source: string;
  readonly isFreshAuthor: boolean;
  readonly receivedAtMs: number;
}

/** The vectors describe bulk buffer rows as `view.fill`. */
function expandFill(input: Record<string, unknown>): Record<string, unknown> {
  const view = input['view'] as { fill?: Fill[]; bufferedEntries?: unknown[] } | undefined;
  if (view === undefined) return input;
  const { fill = [], bufferedEntries = [], ...rest } = view;
  const bulk = fill.flatMap((f) =>
    Array.from({ length: f.count }, (_, i) => ({
      id: `${f.prefix}-${i}`,
      cid: `sha256-${f.prefix}-${i}`,
      author: f.author,
      signerKey: f.author,
      stream: 'fill',
      seq: 2 + i,
      prev: `sha256-${f.prefix}-p${i}`,
      source: f.source,
      isFreshAuthor: f.isFreshAuthor,
      receivedAtMs: f.receivedAtMs + i,
      bufferedUntilMs: f.receivedAtMs + i + 86_400_000,
    })),
  );
  return { ...input, view: { ...rest, bufferedEntries: [...bufferedEntries, ...bulk] } };
}

async function runChainVectors(port: ExtendedProtocolPort, wanted: (c: VectorCase) => Record<string, unknown>): Promise<void> {
  const { cases } = JSON.parse(
    readFileSync(resolve(REPO_ROOT, 'protocol/test-vectors/federation/chain-order.json'), 'utf8'),
  ) as { cases: VectorCase[] };
  expect(cases.length).toBeGreaterThanOrEqual(46);
  for (const c of cases) {
    const input = expandFill(c.input) as never;
    const got =
      c.op === 'decide'
        ? await port.chainDecide(JSON.stringify(c.envelope), input)
        : c.op === 'drain'
          ? await port.chainDrain(input)
          : c.op === 'expired'
            ? await port.chainExpired(input)
            : await port.chainVerify(input);
    const want = wanted(c);
    if (want['error'] !== undefined) {
      expect(got.ok, c.id).toBe(false);
      if (!got.ok) expect(got.error.code, c.id).not.toBe('PORT_INTERNAL');
    } else {
      expect(got, c.id).toEqual({ ok: true, value: want });
    }
  }
}

describe('relay batch and chain rules through the legacy-ts port', () => {
  it('builds a batch the TypeScript inbox accepts', async () => {
    await buildAndDeliver(createLegacyTsPort());
  });

  it('answers the chain-order vectors, and says so when it has no implementation', async () => {
    const port = createLegacyTsPort();
    // The one TypeScript difference the adapter closes itself; see the protocol-port README.
    await runChainVectors(port, (c) => (c.id === 'diverge-neighbour-redelivered' && c.rust ? c.rust : c.expect));
    // An optional member set to `undefined` is the same as one left out, at any depth.
    expect(await port.chainVerify({ links: [{ cid: 'sha256-a', author: 'did:a', signerKey: 'did:d', stream: 'pub', seq: 1, prev: undefined as unknown as null }] })).toMatchObject({ ok: true });
    expect(await port.checkRecordTime({ createdAtMs: 0, nowMs: 0 })).toMatchObject({ ok: false, error: { code: 'PORT_UNSUPPORTED' } });
  });
});

describe.runIf(WASM_PKG_DIR !== null)('relay batch and chain rules through the Rust SDK port', () => {
  it('builds a batch the TypeScript inbox accepts, byte for byte the legacy one', async () => {
    const sdk = await buildAndDeliver(await rustSdkPort());
    const legacy = await buildAndDeliver(createLegacyTsPort());
    expect(sdk).toEqual(legacy);
  });

  it('answers the chain-order vectors and the record rules', async () => {
    const port = await rustSdkPort();
    await runChainVectors(port, (c) => c.rust ?? c.expect);
    const statement = {
      type: 'classrup.federation.tombstone/v1',
      author: 'did:a',
      signerKey: 'did:device',
      targetAuthor: 'did:a',
      receiver: 'vault',
    } as const;
    expect(ok(await port.tombstoneEffect(statement))).toEqual({ effect: 'refused_unauthorized' });
    // An unseen target is held only under the V17 cap, and the counts cannot be left out.
    const { targetAuthor: _seen, ...unseen } = { ...statement, signerKey: 'did:a' };
    expect(await port.tombstoneEffect(unseen)).toMatchObject({ ok: false, error: { code: 'PORT_INVALID_INPUT' } });
    expect(ok(await port.tombstoneEffect({ ...unseen, issuerPending: 49, tenantPending: 999 }))).toEqual({ effect: 'pending_target' });
    expect(ok(await port.tombstoneEffect({ ...unseen, issuerPending: 50, tenantPending: 0 }))).toEqual({ effect: 'refused_pending_limit' });
    expect(ok(await port.checkRecordTime({ createdAtMs: 600_001, nowMs: 0 }))).toEqual({ valid: false, reason: 'in_future' });
    const version = { author: 'did:a', signerKey: 'did:device', stream: 'pub', seq: 1 };
    expect(ok(await port.recordSupersedes({ newer: { ...version, seq: 2 }, older: version }))).toEqual({ supersedes: true });
  });
});
