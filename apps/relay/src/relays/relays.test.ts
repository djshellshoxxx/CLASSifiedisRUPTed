// Unit & integration tests for F15.S02.M01 (PS-118) Relay Service.
import {
  allowAllAuthz,
  createBus,
  createFakeClock,
  createMemoryStorage,
  createRegistry,
  createUuidV7Generator,
  defineCommand,
  ok,
  z,
  type Actor,
  type AppError,
  type DispatchContext,
  type Result,
  type WriteScope,
} from '@classrup/kernel';
import { decodeBase64url, encodeBase64url } from '@classrup/security';
import { describe, expect, it } from 'vitest';
import {
  ROTATION_COOLDOWN_MS,
  createRelayServiceBundle,
  formatRelayDestination,
  relayIdentityFingerprint,
  verifyRelayReceipt,
  verifyRelayRevocationStatement,
  verifyRelayRotationStatement,
  type RelayIdentityDocument,
  type RelayStatusOutput,
  type RevokeRelayIdentityOutput,
  type RotateRelayIdentityOutput,
} from './index.ts';

const NOW_MS = Date.parse('2026-11-04T10:00:00.000Z');
const RELAY_OP: Actor = { kind: 'user', id: 'did:key:zRelayOp', roles: ['relay_operator'] };
const TENANT_OP: Actor = { kind: 'user', id: 'did:key:zTenantOp', roles: ['operator'] };
const MEMBER: Actor = { kind: 'user', id: 'did:key:zMember', roles: ['member'] };
const CLI_SYSTEM: Actor = { kind: 'system', id: 'relay-cli', roles: [] };

function makeHarness() {
  const clock = createFakeClock(NOW_MS);
  const storage = createMemoryStorage();
  const ids = createUuidV7Generator({ now: () => clock.now() });
  const bundle = createRelayServiceBundle({
    clock,
    displayName: 'Community Relay Alpha',
    publicUrl: 'https://relay.example.org',
    getDispatcherStatus: () => ({ lagMs: 42, deadLetters: 1, lastBatchAt: clock.iso() }),
  });

  let txRunner: ((tx: WriteScope) => Promise<Result<unknown, AppError>> | Result<unknown, AppError>) | undefined;
  const runTxCmd = defineCommand({
    name: 'platform.test.run_tx',
    module: 'F15.S02.M01',
    capability: 'platform.relay_identity.rotate',
    input: z.strictObject({}),
    idempotent: false,
    surface: 'relay',
    handler: async (ctx) => (txRunner ? txRunner(ctx.tx) : ok(undefined)),
  });

  const registry = createRegistry();
  registry.add(...bundle.commands, ...bundle.queries, runTxCmd);
  const bus = createBus({ registry, storage, clock, ids, authz: allowAllAuthz });
  const ctx = (actor: Actor): DispatchContext => ({
    actor,
    tenantId: 'tenant:relay',
    correlationId: ids.next(),
  });
  const idem = () => ({ idempotencyKey: ids.next() });
  const runInTx = async <T>(fn: (tx: WriteScope) => Promise<Result<T, AppError>> | Result<T, AppError>): Promise<Result<T, AppError>> => {
    txRunner = fn;
    try {
      const res = await bus.dispatch(ctx(CLI_SYSTEM), 'platform.test.run_tx', {});
      if (!res.ok) return res;
      return ok(res.value.value as T);
    } finally {
      txRunner = undefined;
    }
  };

  return { clock, storage, ids, bundle, bus, ctx, idem, runInTx };
}

describe('F15.S02.M01 Relay Service (PS-118)', () => {
  it('initializes self-certifying genesis identity, rotates with signed chain and 24h cooldown, and issues verifiable receipts', async () => {
    const { clock, bundle, bus, ctx, idem, runInTx } = makeHarness();

    const gen = await runInTx((tx) => bundle.service.initGenesisIdentity(tx));
    expect(gen.ok).toBe(true);
    if (!gen.ok) throw new Error(gen.error.code);
    const genesis = gen.value;
    expect(genesis.relayId).toMatch(/^relay:[a-z2-7]{26}$/);
    expect(genesis.keyId).toBe(`${genesis.relayId}#k1`);
    expect(relayIdentityFingerprint(decodeBase64url(genesis.publicKey, 32))).toMatch(/^[0-9a-f]{16}$/);
    expect(formatRelayDestination(genesis.relayId, { kind: 'mailbox', id: 'mbx_1' })).toBe(`${genesis.relayId}/mailbox/mbx_1`);

    // Issue signed receipt with #k1
    const receiptRes = await runInTx((tx) =>
      bundle.service.receiptPort.issue(tx, {
        destination: formatRelayDestination(genesis.relayId, { kind: 'mailbox', id: 'mbx_1' }),
        bodyBytes: new TextEncoder().encode('ciphertext-bytes'),
      }),
    );
    expect(receiptRes.ok).toBe(true);
    if (receiptRes.ok) {
      expect(receiptRes.value.seq).toBe(1);
      expect(verifyRelayReceipt(receiptRes.value, decodeBase64url(genesis.publicKey, 32))).toBe(true);
    }

    // Tenant operator cannot rotate
    const denied = await bus.dispatch(
      ctx(TENANT_OP),
      'platform.relay_identity.rotate',
      { reason: 'routine rotation', expectedRevision: 1 },
      idem(),
    );
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.error.code).toBe('FORBIDDEN');

    // Rotate #k1 -> #k2
    const rot1 = await bus.dispatch(
      ctx(RELAY_OP),
      'platform.relay_identity.rotate',
      { reason: 'quarterly key hygiene', expectedRevision: 1 },
      idem(),
    );
    expect(rot1.ok).toBe(true);
    if (!rot1.ok) throw new Error(rot1.error.code);
    const r1 = rot1.value.value as RotateRelayIdentityOutput;
    expect(r1.keyId).toBe(`${genesis.relayId}#k2`);
    expect(r1.retiredKeyId).toBe(genesis.keyId);
    expect(rot1.value.events.some((e) => e.type === 'platform.relay_identity.rotated')).toBe(true);

    // Second rotation within 24h is RATE_LIMITED (V11)
    const tooSoon = await bus.dispatch(
      ctx(RELAY_OP),
      'platform.relay_identity.rotate',
      { reason: 'too early', expectedRevision: 1 },
      idem(),
    );
    expect(tooSoon.ok).toBe(false);
    if (!tooSoon.ok) expect(tooSoon.error.code).toBe('RATE_LIMITED');

    // After 24h, second rotation succeeds -> #k3
    clock.advance(ROTATION_COOLDOWN_MS + 1000);
    const rot2 = await bus.dispatch(
      ctx(RELAY_OP),
      'platform.relay_identity.rotate',
      { reason: 'second rotation', expectedRevision: 1 },
      idem(),
    );
    expect(rot2.ok).toBe(true);

    // Register WellKnownSectionPort (valid, duplicate rejected, oversized & throwing omitted)
    expect(bundle.service.registerWellKnownSection({ sectionName: 'moderationKeys', version: '1', read: () => ({ keys: ['mk1'] }) }).ok).toBe(true);
    expect(bundle.service.registerWellKnownSection({ sectionName: 'moderationKeys', version: '1', read: () => ({}) }).ok).toBe(false);
    expect(bundle.service.registerWellKnownSection({ sectionName: 'broken', version: '1', read: () => { throw new Error('boom'); } }).ok).toBe(true);
    expect(bundle.service.registerWellKnownSection({ sectionName: 'huge', version: '1', read: () => ({ pad: 'x'.repeat(70_000) }) }).ok).toBe(true);

    // Public well-known identity doc verifies full rotation chain
    const docRes = await bus.query(ctx(MEMBER), 'platform.relay_identity.get', { includeRetired: true });
    expect(docRes.ok).toBe(true);
    if (!docRes.ok) throw new Error(docRes.error.code);
    const doc = docRes.value.value as RelayIdentityDocument;
    expect(doc.relayId).toBe(genesis.relayId);
    expect(doc.keys).toHaveLength(3);
    expect(doc.sections).toEqual({ moderationKeys: { keys: ['mk1'] } });

    const k1 = doc.keys.find((k) => k.seq === 1)!;
    const k2 = doc.keys.find((k) => k.seq === 2)!;
    expect(k2.rotationStatement).toBeDefined();
    expect(verifyRelayRotationStatement(k2.rotationStatement!, decodeBase64url(k1.publicKey, 32))).toBe(true);
  });

  it('revokes compromised key with successorRelayId linkage, runs NewIdentityHook, and supports certificate-only fallback', async () => {
    const { bundle, bus, ctx, idem, runInTx } = makeHarness();

    const gen = await runInTx((tx) => bundle.service.initGenesisIdentity(tx));
    if (!gen.ok) throw new Error(gen.error.code);
    const genesis = gen.value;

    // Register NewIdentityHook (as F15.S03.M03 does)
    bundle.service.registerNewIdentityHook(({ relayId, keyId, predecessorRelayId, predecessorRevokedAt, announcedAt, signWithGenesisKey }) => {
      const payload = {
        relayId,
        keyId,
        restoredTo: announcedAt,
        lostWindow: { from: predecessorRevokedAt ?? announcedAt, to: announcedAt },
        lastReceiptSeq: 0,
        epoch: 0,
        announcedAt,
        predecessorRelayId,
      };
      const sig = encodeBase64url(signWithGenesisKey(new TextEncoder().encode(`classrup-relay-restore:v1\n${JSON.stringify(payload)}`)));
      return { ...payload, sig };
    });

    // Revoke active key as compromised (exempt from 24h cooldown) -> names successorRelayId
    const rev = await bus.dispatch(
      ctx(CLI_SYSTEM),
      'platform.relay_identity.revoke',
      { keyId: genesis.keyId, reason: 'compromised', expectedRevision: 1 },
      idem(),
    );
    expect(rev.ok).toBe(true);
    if (!rev.ok) throw new Error(rev.error.code);
    const revOut = rev.value.value as RevokeRelayIdentityOutput;
    expect(revOut.activeKeyRemaining).toBe(false);
    expect(revOut.successorRelayId).toMatch(/^relay:[a-z2-7]{26}$/);
    expect(revOut.successorRelayId).not.toBe(genesis.relayId);

    // Verify revocation statement signed by compromised key itself
    const oldDoc = await bus.query(ctx(MEMBER), 'platform.relay_identity.get', {});
    expect(oldDoc.ok).toBe(true);
    if (oldDoc.ok) {
      const d = oldDoc.value.value as RelayIdentityDocument;
      expect(d.keys[0]!.status).toBe('revoked');
      expect(verifyRelayRevocationStatement(d.keys[0]!.revocationStatement!, decodeBase64url(genesis.publicKey, 32))).toBe(true);
    }

    // initNewIdentity activates the pending successorRelayId and publishes restore announcement naming predecessorRelayId
    const newIdRes = await runInTx((tx) => bundle.service.initNewIdentity(tx));
    expect(newIdRes.ok).toBe(true);
    if (!newIdRes.ok) throw new Error(newIdRes.error.code);
    expect(newIdRes.value.identity.relayId).toBe(revOut.successorRelayId);
    expect(newIdRes.value.identity.predecessorRelayId).toBe(genesis.relayId);
    expect(newIdRes.value.announcement?.predecessorRelayId).toBe(genesis.relayId);

    // Simulate lost key file: delete seed and revoke via pre-signed certificate (useCertificate: true)
    bundle.service.keyMaterial.deleteSeed(newIdRes.value.identity.keyId);
    const certRev = await bus.dispatch(
      ctx(CLI_SYSTEM),
      'platform.relay_identity.revoke',
      { keyId: newIdRes.value.identity.keyId, reason: 'compromised', expectedRevision: 1, useCertificate: true },
      idem(),
    );
    expect(certRev.ok).toBe(true);
    if (certRev.ok) {
      expect((certRev.value.value as RevokeRelayIdentityOutput).successorRelayId).toBeUndefined();
    }
  });

  it('enforces operator role on platform.relay.get_status and tracks process lifecycle transitions', async () => {
    const { clock, bundle, bus, ctx, runInTx } = makeHarness();
    await runInTx((tx) => bundle.service.initGenesisIdentity(tx));

    const denied = await bus.query(ctx(MEMBER), 'platform.relay.get_status', {});
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.error.code).toBe('FORBIDDEN');

    expect(bundle.service.transitionState('ready').ok).toBe(true);
    clock.advance(5000);
    const readyStatus = await bus.query(ctx(RELAY_OP), 'platform.relay.get_status', {});
    expect(readyStatus.ok).toBe(true);
    if (readyStatus.ok) {
      const st = readyStatus.value.value as RelayStatusOutput;
      expect(st.state).toBe('ready');
      expect(st.uptimeMs).toBe(5000);
      expect(st.sqliteDriver).toBe('node:sqlite');
      expect(st.draining).toBe(false);
      expect(st.dispatcher.lagMs).toBe(42);
      expect(st.activeKeyId).toMatch(/#k1$/);
    }

    expect(bundle.service.transitionState('drain').ok).toBe(true);
    const drainStatus = await bus.query(ctx(RELAY_OP), 'platform.relay.get_status', {});
    if (drainStatus.ok) expect((drainStatus.value.value as RelayStatusOutput).draining).toBe(true);
    expect(bundle.service.transitionState('stop').ok).toBe(true);
    // Terminal state cannot transition back
    expect(bundle.service.transitionState('ready').ok).toBe(false);
  });
});
