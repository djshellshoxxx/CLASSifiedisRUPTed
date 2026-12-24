// Compliance-matrix evidence for CTR-CAP-001:CAP-8 (federated statement ingest gate: vault policy accepts incoming
// statements only if signed by a role-authorized key, else quarantine) and CTR-PRV-001:PRV-6 (relay-side honouring of
// author-signed tombstones). Scope: pure ingest logic in packages/federation/src/relay_sync over injected ports. No
// live relay server exists in this repository, so these tests prove the decision logic, not a deployed relay.
// Every test title names the exact matrix requirement ID it verifies (IR-017).
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CAPABILITY_ENTRIES,
  createCapabilityRegistry,
  type CapabilityDefinitionEntry,
  type StatementAuthzDeps,
} from '../../packages/security/src/authz/authorization/index.ts';
import {
  didFromPublicKey,
  ed25519GetPublicKey,
  ed25519Sign,
  type StatementSigner,
} from '../../packages/security/src/index.ts';
import { unwrap } from '../../packages/kernel/src/index.ts';
import { createTestKernel } from '../../packages/kernel/src/testing/index.ts';
import { signEnvelope, verifyEnvelope, type VerifiedEnvelope } from '../../packages/federation/src/envelope.ts';
import { didKeyEncode, signProtocolEnvelope } from '../../packages/federation/src/protocol/signatures/index.ts';
import { verifyChainEnvelope, type ChainView } from '../../packages/federation/src/relay_sync/dedup/index.ts';
import {
  authorizeIngest,
  createStatementAuthzPort,
  decideWithAuthz,
  type StatementAuthzPort,
} from '../../packages/federation/src/relay_sync/ingest_gate/index.ts';
import {
  RELAY_TOMBSTONE_RETENTION_MS,
  checkRelayResurrection,
  ingestRelayTombstone,
  listingRefFromEnvelope,
  pruneExpiredTombstones,
  type RelayContentPort,
  type RelayTombstoneRecord,
  type RelayTombstoneStorePort,
  type RelayTombstoneTarget,
} from '../../packages/federation/src/relay_sync/tombstone/index.ts';
import { bazaarDefinitions } from '../../packages/bazaar/src/listings/index.ts';
import { createIdentity } from '../../packages/identity/src/index.ts';
import { TOMBSTONE_RETENTION_DAYS } from '../../packages/privacy/src/data_controls/retention/index.ts';

const NOW_ISO = '2026-12-21T10:00:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);
const DAY_MS = 86_400_000;
const SCOPE = 'tenant:relay-a';

describe('CTR-CAP-001:CAP-8 federated statement ingest gate quarantines unauthorized signers', () => {
  const aliceSk = new Uint8Array(32).fill(0x21);
  const bobSk = new Uint8Array(32).fill(0x42);
  const alice = unwrap(didKeyEncode(ed25519GetPublicKey(aliceSk)));
  const bob = unwrap(didKeyEncode(ed25519GetPublicKey(bobSk)));

  const publishCap: CapabilityDefinitionEntry = {
    name: 'bazaar.listing.relay_publish',
    module: 'F01.S01.M01',
    surface: 'relay',
    minRole: 'member',
    auditCategory: 'audit_required_write',
  };
  const registry = createCapabilityRegistry([...DEFAULT_CAPABILITY_ENTRIES, publishCap]);

  function statement(sk: Uint8Array, author: string, seq = 1, prev: string | null = null) {
    return unwrap(
      verifyChainEnvelope(
        unwrap(
          signProtocolEnvelope(
            {
              v: 1,
              type: 'classrup.bazaar.listing/v1',
              author,
              createdAt: NOW_ISO,
              seq,
              prev,
              payload: { title: 'Road bike', role: 'admin' },
              ext: { stream: 'pub', audience: 'public', signerKey: author },
            },
            sk,
          ),
        ),
      ),
    );
  }

  function deps(overrides: Partial<{
    role: 'member' | 'moderator' | null;
    keyStatus: 'active' | 'revoked';
    keyOwner: string;
    requiredRole: 'member' | 'moderator' | 'author';
  }> = {}): StatementAuthzDeps {
    return {
      registry,
      roleResolverPort: { roleFor: async () => (overrides.role === undefined ? 'member' : overrides.role) },
      statementRoleResolverPort: { roleFor: async () => overrides.requiredRole ?? 'member' },
      keyStatusPort: {
        keyStatus: async () => overrides.keyStatus ?? 'active',
        ownerDidForKey: async (keyId: string) => overrides.keyOwner ?? keyId,
      },
    };
  }

  const chain: ChainView = { head: null, knownCids: [] };
  const ctx = { source: 'relay-b', nowMs: NOW_MS };

  it('CTR-CAP-001:CAP-8 accepts a statement from an active role-authorized key and hands it to dedup', async () => {
    const env = statement(aliceSk, alice);
    const gate = { authz: createStatementAuthzPort(deps()), tenantScope: SCOPE, capability: 'bazaar.listing.relay_publish' };
    expect(await authorizeIngest(env, gate)).toEqual({ kind: 'accept', cid: env.cid, author: alice });
    const decided = await decideWithAuthz(env, chain, ctx, gate);
    expect(decided.ok && decided.value).toMatchObject({ kind: 'decided', decision: { kind: 'anchor', cid: env.cid } });
  });

  it('CTR-CAP-001:CAP-8 quarantines a forged signer, a revoked key and a wrong-role signer with the contract reasons', async () => {
    const env = statement(aliceSk, alice);
    const gate = (d: StatementAuthzDeps) => ({ authz: createStatementAuthzPort(d), tenantScope: SCOPE, capability: 'bazaar.listing.relay_publish' });

    // forged signer: the key id resolves to a different owner than the claimed issuer
    expect(await authorizeIngest(env, gate(deps({ keyOwner: bob })))).toMatchObject({
      kind: 'quarantine',
      statusReason: 'signer_role_invalid',
    });
    // revoked key
    expect(await authorizeIngest(env, gate(deps({ keyStatus: 'revoked' })))).toMatchObject({
      kind: 'quarantine',
      statusReason: 'signer_key_revoked',
    });
    // wrong role: payload and context both claim admin, resolver says the signer is only a member
    const wrongRole = await authorizeIngest(env, {
      ...gate(deps({ role: 'member', requiredRole: 'moderator' })),
      context: { role: 'admin', roles: ['admin'] },
    });
    expect(wrongRole).toMatchObject({ kind: 'quarantine', statusReason: 'signer_role_invalid' });
    // signer with no role at all
    expect(await authorizeIngest(env, gate(deps({ role: null })))).toMatchObject({ kind: 'quarantine' });
  });

  it('CTR-CAP-001:CAP-8 fails closed when the authz port throws, rejects or answers garbage, and never reaches dedup', async () => {
    const env = statement(aliceSk, alice);
    const ports: StatementAuthzPort[] = [
      { authorize: async () => Promise.reject(new Error('role store unreachable')) },
      {
        authorize: () => {
          throw new Error('boom');
        },
      },
      { authorize: async () => ({ outcome: 'accept' }) as never },
      { authorize: async () => undefined as never },
    ];
    for (const authz of ports) {
      const decided = await decideWithAuthz(env, chain, ctx, { authz, tenantScope: SCOPE });
      expect(decided.ok && decided.value.kind).toBe('quarantine');
    }
  });

  it('CTR-CAP-001:CAP-8 replays: a known cid replays as duplicate while the key is active and is quarantined once the key is revoked', async () => {
    const env = statement(aliceSk, alice);
    const known: ChainView = { head: { seq: 1, cid: env.cid }, knownCids: [env.cid] };
    const active = await decideWithAuthz(env, known, ctx, { authz: createStatementAuthzPort(deps()), tenantScope: SCOPE });
    expect(active.ok && active.value).toMatchObject({ kind: 'decided', decision: { kind: 'duplicate' } });
    const revoked = createStatementAuthzPort(deps({ keyStatus: 'revoked' }));
    for (let i = 0; i < 2; i += 1) {
      const replay = await decideWithAuthz(env, known, ctx, { authz: revoked, tenantScope: SCOPE });
      expect(replay.ok && replay.value).toMatchObject({ kind: 'quarantine', statusReason: 'signer_key_revoked' });
    }
  });
});

describe('CTR-PRV-001:PRV-6 relays honour author-signed tombstones', () => {
  interface Relay {
    readonly store: RelayTombstoneStorePort;
    readonly content: RelayContentPort;
    readonly records: Map<string, RelayTombstoneRecord>;
    readonly held: Map<string, RelayTombstoneTarget>;
    readonly purged: string[];
    nowMs: number;
  }

  function newRelay(): Relay & { readonly clock: { now(): number } } {
    const records = new Map<string, RelayTombstoneRecord>();
    const held = new Map<string, RelayTombstoneTarget>();
    const purged: string[] = [];
    const relay = {
      records,
      held,
      purged,
      nowMs: NOW_MS,
      clock: { now: () => relay.nowMs },
      store: {
        insertIfAbsent: async (record: RelayTombstoneRecord) => {
          const existing = records.get(record.tombstoneCid);
          if (existing) return { inserted: false, record: existing };
          records.set(record.tombstoneCid, record);
          return { inserted: true, record };
        },
        find: async ({ targetCid, listingId }: { targetCid?: string; listingId?: string }) =>
          [...records.values()].filter((r) => r.targetCid === targetCid || (listingId !== undefined && r.listingId === listingId)),
        listExpired: async (atMs: number, limit: number) => [...records.values()].filter((r) => r.retainUntilMs <= atMs).slice(0, limit),
        delete: async (cid: string) => {
          records.delete(cid);
        },
      } satisfies RelayTombstoneStorePort,
      content: {
        findTargets: async ({ targetCid, listingId }: { targetCid: string; listingId: string }) =>
          [...held.values()].filter((t) => t.cid === targetCid || t.listingId === listingId),
        purge: async (cids: readonly string[]) => {
          for (const cid of cids) {
            held.delete(cid);
            purged.push(cid);
          }
        },
      } satisfies RelayContentPort,
    };
    return relay;
  }

  const relayDeps = (r: ReturnType<typeof newRelay>) => ({ store: r.store, content: r.content, clock: r.clock });

  function holdListing(relay: ReturnType<typeof newRelay>, env: VerifiedEnvelope): void {
    const ref = listingRefFromEnvelope(env);
    relay.held.set(env.cid, { cid: env.cid, author: env.author, listingId: ref.listingId as string });
  }

  /** Real Bazaar output: listing publish then author close, exactly what a vault would federate. */
  async function bazaarListingAndTombstone() {
    const identity = (await createIdentity('correct horse battery staple')).identity;
    const k = createTestKernel({ start: NOW_ISO, seed: 91 });
    const actor = { kind: 'user' as const, id: identity.principal, roles: ['member'] };
    k.registry.add(
      ...bazaarDefinitions({
        categoryAllowed: () => true,
        signProjection: async (type, payload, seq, prev) => ({
          ...(await signEnvelope(identity, { type, payload, seq, prev, createdAt: new Date(k.clock.now()).toISOString() })),
        }),
        verifyProjection: (envelope) => verifyEnvelope(envelope, { now: k.clock.now() }),
      }).all,
    );
    const listingId = k.ids.next();
    expect(
      (
        await k.cmd(
          'bazaar.listing.create',
          {
            listingId,
            kind: 'sell',
            title: 'Road bike',
            description: 'Well kept steel road bike',
            categoryId: k.ids.next(),
            condition: 'good',
            regionCell: 'c2b2',
            barterOptIn: true,
            value: { amount: '12000', currency: 'CAD' },
          },
          { actor },
        )
      ).ok,
    ).toBe(true);
    const published = unwrap(await k.cmd('bazaar.listing.publish', { listingId, expectedRevision: 1, expiryDays: 7 }, { actor }));
    const listingEnvelope = await verifyEnvelope((published.value as { envelope: unknown }).envelope, { now: k.clock.now() });
    const closed = unwrap(await k.cmd('bazaar.listing.close', { listingId, expectedRevision: 2, closeReason: 'sold' }, { actor }));
    const tombstoneEnvelope = (closed.value as { envelope: unknown }).envelope;
    return { identity, listingId, listingEnvelope, tombstoneEnvelope };
  }

  it('CTR-PRV-001:PRV-6 honours a real Bazaar author tombstone: purges the copy, retains 180 days, is idempotent and refuses resurrection', async () => {
    const { identity, listingEnvelope, tombstoneEnvelope } = await bazaarListingAndTombstone();
    const relay = newRelay();
    holdListing(relay, listingEnvelope);

    expect(TOMBSTONE_RETENTION_DAYS).toBe(180);
    expect(RELAY_TOMBSTONE_RETENTION_MS).toBe(180 * DAY_MS);

    const applied = await ingestRelayTombstone(tombstoneEnvelope, relayDeps(relay));
    expect(applied).toMatchObject({ kind: 'applied', targetCid: listingEnvelope.cid, purged: true, retainUntilMs: NOW_MS + 180 * DAY_MS });
    expect(relay.purged).toEqual([listingEnvelope.cid]);
    expect(relay.held.size).toBe(0);
    const stored = [...relay.records.values()][0]!;
    expect(stored.author).toBe(identity.principal);

    // idempotent replay days later does not extend retention
    relay.nowMs = NOW_MS + 30 * DAY_MS;
    expect(await ingestRelayTombstone(tombstoneEnvelope, relayDeps(relay))).toMatchObject({
      kind: 'duplicate',
      retainUntilMs: NOW_MS + 180 * DAY_MS,
    });
    expect(relay.records.size).toBe(1);

    // resurrection: replay of the original listing is refused while the tombstone is retained
    expect(await checkRelayResurrection(listingRefFromEnvelope(listingEnvelope), relayDeps(relay))).toMatchObject({
      kind: 'refuse',
      reason: 'tombstoned',
    });

    // after retention the block lapses and the tombstone is prunable
    relay.nowMs = NOW_MS + 180 * DAY_MS;
    expect(await checkRelayResurrection(listingRefFromEnvelope(listingEnvelope), relayDeps(relay))).toEqual({ kind: 'allow' });
    expect(await pruneExpiredTombstones(relayDeps(relay))).toEqual({ pruned: 1, failed: 0 });
    expect(relay.records.size).toBe(0);
  });

  it('CTR-PRV-001:PRV-6 refuses a tombstone for the real listing signed by a different author and a tampered signature', async () => {
    const { listingEnvelope, listingId, tombstoneEnvelope } = await bazaarListingAndTombstone();
    const relay = newRelay();
    holdListing(relay, listingEnvelope);

    const mallorySeed = new Uint8Array(32).fill(0x66);
    const mallory: StatementSigner & { did: string } = {
      did: didFromPublicKey(ed25519GetPublicKey(mallorySeed)),
      principal: didFromPublicKey(ed25519GetPublicKey(mallorySeed)),
      sign: async (bytes) => ed25519Sign(bytes, mallorySeed),
      lock: () => undefined,
    };
    const forged = await signEnvelope(mallory, {
      type: 'classrup.alpha.tombstone/v1',
      createdAt: NOW_ISO,
      seq: 2,
      prev: listingEnvelope.cid,
      payload: { target: listingEnvelope.cid, reason: 'owner', listingId, ownerId: mallory.did, revision: 2 },
    });
    expect(await ingestRelayTombstone(forged, relayDeps(relay))).toMatchObject({ kind: 'refused', reason: 'target_author_mismatch' });

    const real = tombstoneEnvelope as { sig: string };
    const tampered = { ...real, sig: `${real.sig.slice(0, 10)}${real.sig[10] === 'A' ? 'B' : 'A'}${real.sig.slice(11)}` };
    expect(await ingestRelayTombstone(tampered, relayDeps(relay))).toMatchObject({ kind: 'refused', reason: 'invalid_signature' });

    expect(relay.records.size).toBe(0);
    expect(relay.purged).toEqual([]);
    expect(relay.held.has(listingEnvelope.cid)).toBe(true);
  });

  it('CTR-PRV-001:PRV-6 holds an early tombstone as pending_target and refuses the late copy, failing closed when the store is down', async () => {
    const { listingEnvelope, tombstoneEnvelope } = await bazaarListingAndTombstone();
    const relay = newRelay(); // listing not yet received
    expect(await ingestRelayTombstone(tombstoneEnvelope, relayDeps(relay))).toMatchObject({ kind: 'pending_target', purged: false });
    expect(await checkRelayResurrection(listingRefFromEnvelope(listingEnvelope), relayDeps(relay))).toMatchObject({
      kind: 'refuse',
      reason: 'tombstoned',
    });
    const broken: RelayTombstoneStorePort = { ...relay.store, find: async () => Promise.reject(new Error('db down')) };
    expect(await checkRelayResurrection(listingRefFromEnvelope(listingEnvelope), { store: broken, clock: relay.clock })).toEqual({
      kind: 'refuse',
      reason: 'tombstone_check_failed',
    });
  });

  it('CTR-CAP-001:CAP-8 and CTR-PRV-001:PRV-6 gate a tombstone by signer authority before it can purge anything', async () => {
    const { listingEnvelope, tombstoneEnvelope } = await bazaarListingAndTombstone();
    const verified = await verifyEnvelope(tombstoneEnvelope, { now: NOW_MS });
    const relay = newRelay();
    holdListing(relay, listingEnvelope);
    const statementDeps = (keyStatus: 'active' | 'revoked'): StatementAuthzDeps => ({
      roleResolverPort: { roleFor: async () => 'member' as const },
      statementRoleResolverPort: { roleFor: async () => 'member' as const },
      keyStatusPort: { keyStatus: async () => keyStatus, ownerDidForKey: async (id: string) => id },
    });

    const revoked = await authorizeIngest(verified, { authz: createStatementAuthzPort(statementDeps('revoked')), tenantScope: SCOPE });
    expect(revoked).toMatchObject({ kind: 'quarantine', statusReason: 'signer_key_revoked' });
    // The pipeline only ingests after an accept verdict, so nothing was purged.
    expect(relay.purged).toEqual([]);

    const active = await authorizeIngest(verified, { authz: createStatementAuthzPort(statementDeps('active')), tenantScope: SCOPE });
    expect(active.kind).toBe('accept');
    if (active.kind === 'accept') {
      expect((await ingestRelayTombstone(tombstoneEnvelope, relayDeps(relay))).kind).toBe('applied');
    }
    expect(relay.purged).toEqual([listingEnvelope.cid]);
  });
});
