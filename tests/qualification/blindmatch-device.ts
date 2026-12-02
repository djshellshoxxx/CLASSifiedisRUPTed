import { productionBackupCodecs } from '../../apps/pwa/src/backup-codecs.ts';
import { createLocalCandidateLoader } from '../../apps/pwa/src/blindmatch-candidates.ts';
import { createLocalIntentStore, createLocalMatchSession, type LocalMatchSuggestion } from '../../packages/blindmatch/src/index.ts';
import { discoveryDefinitions } from '../../packages/discovery/src/index.ts';
import { signEnvelope, verifyEnvelope } from '../../packages/federation/src/index.ts';
import { createIdentity } from '../../packages/identity/src/index.ts';
import { allowAllAuthz, createBus, createDeterministicIds, createFakeClock, createRegistry, unwrap } from '../../packages/kernel/src/index.ts';
import { TABLES, VAULT_DB_VERSION } from '../../packages/kernel/src/browser.ts';
import { openVault, type UnlockedVault, type Vault } from '../../packages/vault/src/index.ts';

interface Sample {
  readonly adapterMs: number;
  readonly sessionMs: number;
}

export interface BlindMatchDeviceResult {
  readonly listingCount: number;
  readonly first: Sample;
  readonly warm: readonly Sample[];
  readonly cancellation: { readonly settleMs: number; readonly adapterDrainMs: number; readonly verifiedCount: number };
  readonly reopen: { readonly openMs: number; readonly unlockMs: number };
  readonly retry: Sample;
}

const listingCount = 128;
const expiresAt = '2026-11-29T12:00:00.000Z';
let running = false;

async function retainListings(session: UnlockedVault, clock: ReturnType<typeof createFakeClock>, passphrase: string) {
  const peer = await createIdentity(passphrase);
  try {
    const ids = createDeterministicIds({ seed: 149, now: () => clock.now() });
    const definitions = discoveryDefinitions({ verifyEnvelope: input => verifyEnvelope(input, { now: clock.now() }) });
    const bus = createBus({ registry: createRegistry().add(...definitions.all), storage: session.storage, clock, ids, authz: allowAllAuthz });
    const context = { actor: { kind: 'user' as const, id: session.principal, roles: ['member'] }, tenantId: session.principal };
    const refs: LocalMatchSuggestion[] = [];
    const categoryId = ids.next();
    for (let i = 0; i < listingCount; i++) {
      const projection = { ownerId: peer.identity.principal, listingId: ids.next(), revision: 1, kind: 'sell',
        title: 'Bicycle', description: 'Synthetic public evidence', categoryId, condition: 'good', tags: ['bicycle'],
        locale: 'en', regionCell: 'c2b2', barterOptIn: false, availability: 'available', value: { currency: 'CAD', amount: '100' }, expiresAt };
      const envelope = await signEnvelope(peer.identity, { type: 'classrup.bazaar.listing/v1',
        payload: projection, createdAt: clock.iso(), seq: 1, prev: null });
      unwrap(await bus.dispatch(context, definitions.retain.name, { envelope }, { idempotencyKey: ids.next() }));
      refs.push({ ownerId: projection.ownerId, listingId: projection.listingId, revision: 1, cid: envelope.cid });
    }
    if (new Set(refs.map(ref => ref.listingId)).size !== listingCount) throw new Error('Fixture ID collision');
    return refs.sort((a, b) => a.listingId < b.listingId ? -1 : 1);
  } finally { peer.identity.lock(); }
}

async function measure(session: UnlockedVault, clock: ReturnType<typeof createFakeClock>, refs: readonly LocalMatchSuggestion[], warmIterations: number) {
  const config = { storage: session.storage, principal: session.principal, clock, isCurrent: () => true, enabled: true };
  const intents = createLocalIntentStore(config);
  const draft = unwrap(await intents.create({ criteria: { query: 'bicycle' }, expiresAt }));
  const active = unwrap(await intents.setState({ id: draft.id, expectedRevision: draft.revision, state: 'active' }));
  const request = { id: active.id, expectedRevision: active.revision };
  const load = createLocalCandidateLoader(config);
  let adapterMs = 0;
  let adapterSettledAt: number | undefined;
  let adapterSettlement: Promise<void> = Promise.resolve();
  const matcher = createLocalMatchSession({ ...config, intents, loadCandidates(input) {
    const start = performance.now();
    adapterSettledAt = undefined;
    const pending = load(input).finally(() => {
      adapterSettledAt = performance.now();
      adapterMs = adapterSettledAt - start;
    });
    adapterSettlement = pending.then(() => {}, () => {});
    return pending;
  } });
  async function sample(): Promise<Sample> {
    const start = performance.now();
    const result = unwrap(await matcher.match(request));
    const sessionMs = performance.now() - start;
    if (result.items.length !== refs.length || result.items.some((item, index) => {
      const ref = refs[index]!;
      return item.listingId !== ref.listingId || item.ownerId !== ref.ownerId || item.revision !== ref.revision || item.cid !== ref.cid;
    })) throw new Error('Fixture reference mismatch');
    return { adapterMs, sessionMs };
  }

  const first = await sample();
  const warm: Sample[] = [];
  for (let i = 0; i < warmIterations; i++) warm.push(await sample());

  // Run on the dedicated qualification page. Only this call instruments signature
  // verification; baseline and retry timings use the untouched browser method.
  const subtle = crypto.subtle;
  const original = subtle.verify;
  const previous = Object.getOwnPropertyDescriptor(subtle, 'verify');
  let verifiedCount = 0, cancelledAt: number | undefined, settleMs: number, adapterDrainMs: number;
  try {
    const verify: SubtleCrypto['verify'] = async (...args) => {
      const valid = await original.call(subtle, ...args);
      if (valid && ++verifiedCount === listingCount / 2) {
        cancelledAt = performance.now();
        matcher.cancel();
      }
      return valid;
    };
    Object.defineProperty(subtle, 'verify', { configurable: true, value: verify });
    const cancelled = await matcher.match(request);
    const settledAt = performance.now();
    await adapterSettlement;
    if (cancelledAt === undefined || adapterSettledAt === undefined || adapterSettledAt < cancelledAt || cancelled.ok || cancelled.error.code !== 'PRECONDITION_FAILED' || 'value' in cancelled
      || verifiedCount !== listingCount / 2) throw new Error('Fixture cancellation failed');
    settleMs = settledAt - cancelledAt;
    adapterDrainMs = adapterSettledAt - cancelledAt;
  } finally {
    if (previous) Object.defineProperty(subtle, 'verify', previous);
    else Reflect.deleteProperty(subtle, 'verify');
  }
  return { listingCount, first, warm, cancellation: { settleMs, adapterDrainMs, verifiedCount }, retry: await sample() };
}

// Ownership and the initial schema commit together. A second fixture using the
// same name sees an existing database and never acquires cleanup authority.
function createFixtureDatabase(name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, VAULT_DB_VERSION);
    let created = false, abandoned = false;
    request.onblocked = () => {
      abandoned = true;
      reject(new Error('Fixture name unavailable'));
    };
    request.onupgradeneeded = event => {
      if (abandoned || event.oldVersion !== 0) { request.transaction!.abort(); return; }
      for (const table of TABLES) request.result.createObjectStore(table);
      created = true;
    };
    request.onerror = () => reject(new Error('Fixture storage unavailable'));
    request.onsuccess = () => {
      request.result.close();
      if (created) resolve();
      else reject(new Error('Fixture name collision'));
    };
  });
}

/** Run in an isolated browser page on a secure origin, with a fresh synthetic vault per invocation. */
export async function runBlindMatchDeviceQualification(warmIterations = 5): Promise<BlindMatchDeviceResult> {
  if (!Number.isInteger(warmIterations) || warmIterations < 1 || warmIterations > 20) throw new RangeError('Expected 1–20 warm runs');
  if (running) throw new Error('A fixture run is already active');
  const options = { name: 'blindmatch-qualification-' + crypto.randomUUID(), codecs: productionBackupCodecs };
  const dbName = 'classrup-vault:' + options.name;
  const passphrase = 'Synthetic qualification ' + crypto.randomUUID();
  const clock = createFakeClock('2026-11-27T12:00:00.000Z');
  running = true;
  let vault: Vault | undefined, ownsDatabase = false;
  try {
    await createFixtureDatabase(dbName);
    ownsDatabase = true;
    vault = await openVault(options);
    const session = await vault.create(passphrase);
    const refs = await retainListings(session, clock, passphrase);
    await session.lock();
    await vault.close();
    const openStart = performance.now();
    vault = await openVault(options);
    const openMs = performance.now() - openStart;
    const unlockStart = performance.now();
    const reopened = await vault.unlock(passphrase);
    const unlockMs = performance.now() - unlockStart;
    const metrics = await measure(reopened, clock, refs, warmIterations);
    return { ...metrics, reopen: { openMs, unlockMs } };
  } finally {
    try {
      try { await vault?.close(); }
      finally {
        if (ownsDatabase) await new Promise<void>((resolve, reject) => {
          const deletion = indexedDB.deleteDatabase(dbName);
          deletion.onsuccess = () => resolve();
          deletion.onerror = deletion.onblocked = () => reject(new Error('Fixture cleanup failed'));
        });
      }
    } finally { running = false; }
  }
}
