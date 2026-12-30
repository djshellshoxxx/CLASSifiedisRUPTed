// F11.S03.M01 Peer Allowlist, Quotas & Health (PS-091) tests — covers all 11 cmds/queries + health/rotation/SSRF.
import { describe, expect, it } from 'vitest';
import {
  allowAllAuthz,
  createBus,
  createFakeClock,
  createMemoryStorage,
  createRegistry,
  createUuidV7Generator,
  unwrap,
} from '@classrup/kernel';
import { ed25519GetPublicKey } from '@classrup/security';
import { didKeyEncode, signProtocolEnvelope } from '../../protocol/signatures/index.ts';
import {
  KEY_ROTATION_OVERLAP_MS,
  OFFER_EXPIRY_MS,
  applyPeerFault,
  consumePeerQuota,
  expireProposedPeers,
  peerKeyFingerprint,
  recoverPeerHealth,
  trustDefinitions,
  validatePeerBaseUrl,
} from './index.ts';

const NOW = Date.parse('2026-12-24T10:00:00.000Z');
const keys = (fill: number) => {
  const sk = new Uint8Array(32).fill(fill);
  const pub = ed25519GetPublicKey(sk);
  return { sk, pub, did: unwrap(didKeyEncode(pub)) };
};
const relayA = keys(0x11);
const relayB = keys(0x22);
const relayBNext = keys(0x23);

function signStmt(who: ReturnType<typeof keys>, type: string, payload: unknown, seq = 1, prev: string | null = null, at = NOW) {
  return unwrap(
    signProtocolEnvelope(
      { v: 1, type, author: who.did, createdAt: new Date(at).toISOString(), seq, prev, payload, ext: { stream: 'pub', signerKey: who.did } },
      who.sk,
    ),
  );
}

function makeHarness(localRelayId = 'relay:a.example', extra: Partial<Parameters<typeof trustDefinitions>[0]> = {}) {
  const clock = createFakeClock(NOW);
  const storage = createMemoryStorage();
  const defs = trustDefinitions({ localRelayId, ...extra });
  const registry = createRegistry();
  for (const d of defs.all) registry.add(d);
  const ids = createUuidV7Generator({ now: () => clock.now() });
  const bus = createBus({ registry, storage, clock, ids, authz: allowAllAuthz });
  const ctx = { actor: { kind: 'user' as const, id: 'operator:a', roles: ['operator'] }, tenantId: 'tenant:a' };
  const cmdRaw = (name: string, input: unknown) => bus.dispatch(ctx, name, input, { idempotencyKey: ids.next() });
  const cmd = async <T>(name: string, input: unknown): Promise<T> => unwrap(await cmdRaw(name, input)).value as T;
  const qryRaw = (name: string, input: unknown) => bus.query(ctx, name, input);
  const qry = async <T>(name: string, input: unknown): Promise<T> => unwrap(await qryRaw(name, input)).value as T;
  return { clock, storage, bus, ctx, cmd, cmdRaw, qry, qryRaw };
}

describe('F11.S03.M01 Peer Allowlist, Quotas & Health', () => {
  it('validates peer base URLs against SSRF (private IPs, loopback, http, non-443, DNS rebinding)', async () => {
    expect((await validatePeerBaseUrl('https://relay-b.example')).ok).toBe(true);
    expect((await validatePeerBaseUrl('http://relay-b.example')).ok).toBe(false);
    expect((await validatePeerBaseUrl('https://127.0.0.1')).ok).toBe(false);
    expect((await validatePeerBaseUrl('https://10.0.0.5')).ok).toBe(false);
    expect((await validatePeerBaseUrl('https://relay-b.example:8443')).ok).toBe(false);
    expect((await validatePeerBaseUrl('https://relay-b.example', { resolveHost: async () => ['192.168.1.10'] })).ok).toBe(false);
    expect((await validatePeerBaseUrl('https://relay-b.example', { resolveHost: async () => ['93.184.216.34'] })).ok).toBe(true);
  });

  it('runs complete opt-in peering handshake (propose -> receive_offer -> accept -> receive_accept) and resolve_key', async () => {
    let offerEnv: unknown;
    const hA = makeHarness('relay:a.example', {
      publishStatement: async ({ type, payload }) => {
        const env = signStmt(relayA, type, { ...payload, relayId: 'relay:a.example', relayKey: relayA.did, baseUrl: 'https://relay-a.example' });
        offerEnv = env;
        return { ok: true, value: { cid: env.cid, envelope: env } };
      },
    });
    const hB = makeHarness('relay:b.example');

    const idB = signStmt(relayB, 'classrup.federation.relay_identity/v1', { relayId: 'relay:b.example', relayKey: relayB.did });
    const proposed = await hA.cmd<{ peerId: string; status: string; offerStatementCid: string; fingerprint: string }>(
      'federation.peer.propose',
      { baseUrl: 'https://relay-b.example', kind: 'peer_relay', direction: 'both', identityStatement: idB },
    );
    expect(proposed.status).toBe('proposed');
    expect(proposed.fingerprint).toBe(peerKeyFingerprint(relayB.did));

    const offered = await hB.cmd<{ peerId: string; status: string; origin: string }>('federation.peer.receive_offer', {
      offer: offerEnv,
      sourceIpPrefix: '198.51.100.0/24',
    });
    expect(offered).toMatchObject({ status: 'proposed', origin: 'inbound' });

    const noFp = await hB.cmdRaw('federation.peer.accept', { peerId: offered.peerId, expectedRevision: 1, fingerprintConfirmed: false });
    expect(noFp.ok).toBe(false);
    if (!noFp.ok) expect(noFp.error.code).toBe('PRECONDITION_FAILED');

    const acceptedB = await hB.cmd<{ peerId: string; revision: number; status: string }>('federation.peer.accept', {
      peerId: offered.peerId,
      expectedRevision: 1,
      fingerprintConfirmed: true,
    });
    expect(acceptedB.status).toBe('active');

    const acceptEnv = signStmt(relayB, 'classrup.federation.peer_accept/v1', {
      offerStatementCid: proposed.offerStatementCid,
      relayId: 'relay:b.example',
      targetRelayId: 'relay:a.example',
    });
    const receivedAccept = await hA.cmd<{ peerId: string; status: string; awaitingFingerprint: boolean }>(
      'federation.peer.receive_accept',
      { accept: acceptEnv, fingerprintConfirmed: true },
    );
    expect(receivedAccept).toMatchObject({ peerId: proposed.peerId, status: 'active', awaitingFingerprint: false });

    const listed = await hA.qry<{ items: unknown[] }>('federation.peer.list', { status: 'active' });
    expect(listed.items).toHaveLength(1);
    const got = await hA.qry<{ peer: { relayId: string }; quotaUse: { envelopesLastHour: number } }>('federation.peer.get', {
      peerId: proposed.peerId,
    });
    expect(got.peer.relayId).toBe('relay:b.example');
    const resolved = await hA.qry<{ relayId: string; status: string }>('federation.peer.resolve_key', { keyId: relayB.did });
    expect(resolved).toMatchObject({ relayId: 'relay:b.example', status: 'active' });
  });

  it('supports key rotation with 7-day overlap, suspend, reinstate, health faults, and removal', async () => {
    const h = makeHarness('relay:a.example');
    const idB = signStmt(relayB, 'classrup.federation.relay_identity/v1', { relayId: 'relay:b.example', relayKey: relayB.did });
    const prop = await h.cmd<{ peerId: string }>('federation.peer.propose', {
      baseUrl: 'https://relay-b.example',
      kind: 'selected_relay',
      direction: 'both',
      identityStatement: idB,
    });
    const act = await h.cmd<{ revision: number }>('federation.peer.accept', {
      peerId: prop.peerId,
      expectedRevision: 1,
      fingerprintConfirmed: true,
      listInIdentityDoc: true,
    });

    const rotation = signStmt(relayB, 'classrup.federation.key_rotation/v1', {
      newKey: relayBNext.did,
      effectiveAt: new Date(NOW).toISOString(),
    });
    const upd = await h.cmd<{ revision: number }>('federation.peer.update', {
      peerId: prop.peerId,
      expectedRevision: act.revision,
      rotation,
    });
    expect((await h.qryRaw('federation.peer.resolve_key', { keyId: relayBNext.did })).ok).toBe(true);
    expect((await h.qryRaw('federation.peer.resolve_key', { keyId: relayB.did })).ok).toBe(true);

    h.clock.advance(KEY_ROTATION_OVERLAP_MS + 60_000);
    const expiredOld = await h.qryRaw('federation.peer.resolve_key', { keyId: relayB.did });
    expect(expiredOld.ok).toBe(false);
    if (!expiredOld.ok) expect(expiredOld.error.code).toBe('FEDERATION_KEY_MISMATCH');

    const susp = await h.cmd<{ revision: number; status: string }>('federation.peer.suspend', {
      peerId: prop.peerId,
      expectedRevision: upd.revision,
      reason: 'operator',
    });
    expect(susp.status).toBe('suspended');

    const rein = await h.cmd<{ revision: number; status: string }>('federation.peer.reinstate', {
      peerId: prop.peerId,
      expectedRevision: susp.revision,
      fingerprintConfirmed: true,
    });
    expect(rein.status).toBe('active');

    await h.storage.transaction((tx) => {
      const scope = {
        repo: (def: never) => ({
          get: (id: string) => tx.records.get(h.ctx.tenantId, (def as { type: string }).type, id),
          require: (id: string) => {
            const r = tx.records.get(h.ctx.tenantId, (def as { type: string }).type, id);
            return r ? { ok: true as const, value: r } : { ok: false as const, error: { code: 'NOT_FOUND' } as never };
          },
          query: () => ({ ok: true as const, value: { items: [] } }),
          put: (id: string, data: unknown, opts: { expectedRevision: number }) =>
            tx.records.put({
              tenant: h.ctx.tenantId,
              type: (def as { type: string }).type,
              id,
              data,
              idx: [null, null, null, null],
              expectedRevision: opts.expectedRevision,
              now: h.clock.now(),
            }),
          remove: () => ({ ok: true as const, value: undefined }),
          restore: () => ({ ok: true as const, value: 'restored' as const }),
        }),
      } as never;
      expect(consumePeerQuota(scope, prop.peerId, 10, h.clock.now()).ok).toBe(true);
      expect(recoverPeerHealth(scope, prop.peerId, 200, h.clock.now()).ok).toBe(true);
      const f1 = applyPeerFault(scope, prop.peerId, 'relay_key_equivocation', h.clock.now());
      expect(f1.ok && f1.value.suspended).toBe(false);
      const f2 = applyPeerFault(scope, prop.peerId, 'relay_key_equivocation', h.clock.now() + 1000);
      expect(f2.ok && f2.value.suspended && f2.value.reason === 'equivocation').toBe(true);
      return { ok: true as const, value: undefined };
    });

    const gotAfterFault = await h.qry<{ peer: { status: string; revision: number } }>('federation.peer.get', { peerId: prop.peerId });
    expect(gotAfterFault.peer.status).toBe('suspended');

    const removed = await h.cmd<{ status: string }>('federation.peer.remove', {
      peerId: prop.peerId,
      expectedRevision: gotAfterFault.peer.revision,
    });
    expect(removed.status).toBe('removed');
    expect(OFFER_EXPIRY_MS).toBe(14 * 86_400_000);
    expect(typeof expireProposedPeers).toBe('function');
  });
});
