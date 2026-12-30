// Unit & integration tests for F16.S02.M02 (PS-129) Key Registry & Revocation.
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
import { p256 } from '@noble/curves/nist.js';
import { describe, expect, it, vi } from 'vitest';
import {
  didFromPublicKey,
  ed25519GetPublicKey,
  ed25519Sign,
  encodeBase64url,
} from '../primitives.ts';
import { sign as signEnvelope, type KeyHandle } from '../signatures/index.ts';
import {
  REVOCATION_LIST_CONTEXT,
  computeKeyFingerprint,
  computeKeyThumbprint,
  createKeyManagementBundle,
  formatKeyFingerprint,
  keyRecordRepo,
  revocationListHeadRepo,
  revokedKeyRepo,
  signKeyRevocationStatement,
  type ExternalUserKeyStatus,
} from './index.ts';

const NOW_MS = Date.parse('2026-11-04T10:00:00.000Z');
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

function makeEdKey(seedByte: number) {
  const sk = new Uint8Array(32).fill(seedByte);
  const pk = ed25519GetPublicKey(sk);
  return {
    sk,
    pk,
    b64: encodeBase64url(pk),
    did: didFromPublicKey(pk),
    keyId: computeKeyThumbprint(pk),
  };
}

function makeP256PublicKey(seedByte: number): { readonly b64: string; readonly keyId: string } {
  const priv = new Uint8Array(32).fill(seedByte);
  priv[0] = (seedByte % 120) + 1;
  const pub = p256.getPublicKey(priv, false);
  return { b64: encodeBase64url(pub), keyId: computeKeyThumbprint(pub) };
}

function makeHarness(extraOpts: Parameters<typeof createKeyManagementBundle>[0] = {}) {
  const clock = createFakeClock(NOW_MS);
  const storage = createMemoryStorage();
  const ids = createUuidV7Generator({ now: () => clock.now() });
  const relayKey = makeEdKey(0xaa);
  const relaySigner = {
    relayId: 'relay:alpha',
    relayDid: relayKey.did,
    keyId: relayKey.did,
    publicKey: relayKey.pk,
    sign: (bytes: Uint8Array) => ed25519Sign(bytes, relayKey.sk),
  };
  const bundle = createKeyManagementBundle({
    clock,
    relayId: 'relay:alpha',
    relayDid: relayKey.did,
    relaySigner,
    ...extraOpts,
  });

  let txRunner: ((tx: WriteScope) => Promise<Result<unknown, AppError>> | Result<unknown, AppError>) | undefined;
  const runTxCmd = defineCommand({
    name: 'security.test.run_tx',
    module: 'F16.S02.M02',
    capability: 'security.keyrecord.register',
    input: z.strictObject({}),
    idempotent: false,
    surface: 'both',
    handler: async (ctx) => (txRunner ? txRunner(ctx.tx) : ok(undefined)),
  });

  const registry = createRegistry();
  registry.add(...bundle.commands, ...bundle.queries, ...bundle.subscribers, runTxCmd);
  const bus = createBus({
    registry,
    storage,
    clock,
    ids,
    authz: allowAllAuthz,
  });

  const ctx = (actor: Actor): DispatchContext => ({
    actor,
    tenantId: 'tenant:alpha',
    correlationId: ids.next(),
  });
  const idem = () => ({ idempotencyKey: ids.next() });
  const runInTx = async <T>(fn: (tx: WriteScope) => Promise<Result<T, AppError>> | Result<T, AppError>): Promise<Result<T, AppError>> => {
    txRunner = fn;
    try {
      const res = await bus.dispatch(ctx({ kind: 'system', id: 'test', roles: [] }), 'security.test.run_tx', {});
      if (!res.ok) return res;
      return ok(res.value.value as T);
    } finally {
      txRunner = undefined;
    }
  };

  return { clock, storage, ids, relayKey, relaySigner, bundle, bus, ctx, idem, runInTx };
}

const RELAY_OP: Actor = { kind: 'user', id: 'did:key:zRelayOp', roles: ['relay_operator'] };
const MEMBER: Actor = { kind: 'user', id: 'did:key:zMember', roles: ['member'] };

describe('F16.S02.M02 Key Registry & Revocation (PS-129)', () => {
  it('registers, queries, revokes VAPID keys, emits events, and enforces strict revocation permanence even after purge', async () => {
    const { bus, ctx, idem, storage, clock, bundle, runInTx } = makeHarness();
    const vapid = makeP256PublicKey(7);

    // Non-operator refused
    const denied = await bus.dispatch(
      ctx(MEMBER),
      'security.keyrecord.register',
      { purpose: 'vapid', publicKey: vapid.b64, algorithm: 'ecdsa_p256' },
      idem(),
    );
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.error.code).toBe('FORBIDDEN');

    // Agreement key refused
    const agreement = await bus.dispatch(
      ctx(RELAY_OP),
      'security.keyrecord.register',
      { purpose: 'agreement', publicKey: vapid.b64, algorithm: 'x25519' },
      idem(),
    );
    expect(agreement.ok).toBe(false);
    if (!agreement.ok) expect(agreement.error.code).toBe('SECURITY_KEY_UNAUTHORIZED');

    // Register VAPID key
    const reg = await bus.dispatch(
      ctx(RELAY_OP),
      'security.keyrecord.register',
      { purpose: 'vapid', publicKey: vapid.b64, algorithm: 'ecdsa_p256' },
      idem(),
    );
    expect(reg.ok).toBe(true);
    if (!reg.ok) throw new Error(reg.error.code);
    const regVal = reg.value.value as { keyRecordId: string; keyId: string; status: string; revision: number };
    expect(regVal.keyId).toBe(vapid.keyId);
    expect(regVal.status).toBe('active');
    expect(regVal.revision).toBe(1);
    expect(reg.value.events.some((e) => e.type === 'security.key.registered')).toBe(true);

    // security.keyrecord.get returns public key metadata
    const got = await bus.query(ctx(MEMBER), 'security.keyrecord.get', { keyId: vapid.keyId });
    expect(got.ok).toBe(true);
    if (got.ok) {
      expect(got.value.value).toMatchObject({
        keyId: vapid.keyId,
        publicKey: vapid.b64,
        algorithm: 'ecdsa_p256',
        purpose: 'vapid',
        relationship: 'relay_owned',
        status: 'active',
      });
    }

    // Wrong expectedRevision rejected
    const badRev = await bus.dispatch(
      ctx(RELAY_OP),
      'security.keyrecord.revoke',
      { keyId: vapid.keyId, reason: 'compromised', expectedRevision: 99 },
      idem(),
    );
    expect(badRev.ok).toBe(false);
    if (!badRev.ok) expect(badRev.error.code).toBe('CONFLICT_REVISION');

    // Revoke VAPID key
    const rev = await bus.dispatch(
      ctx(RELAY_OP),
      'security.keyrecord.revoke',
      { keyId: vapid.keyId, reason: 'compromised', expectedRevision: 1 },
      idem(),
    );
    expect(rev.ok).toBe(true);
    if (!rev.ok) throw new Error(rev.error.code);
    const revVal = rev.value.value as { keyRecordId: string; revision: number; revocationStatementCid: string; listSeq: number };
    expect(revVal.revision).toBe(2);
    expect(revVal.listSeq).toBe(1);
    expect(revVal.revocationStatementCid).toMatch(/^sha256-/);
    expect(rev.value.events.some((e) => e.type === 'security.key.revoked')).toBe(true);

    // List revocations contains P0 fields and signed head
    const list = await bus.query(ctx(MEMBER), 'security.keyrecord.list_revocations', {});
    expect(list.ok).toBe(true);
    if (list.ok) {
      const val = list.value.value as { head: { ctx: string; sig: string }; items: { keyHash: string }[] };
      expect(val.head.ctx).toBe(REVOCATION_LIST_CONTEXT);
      expect(val.items).toHaveLength(1);
      expect(val.items[0]!.keyHash).toBe(vapid.keyId);
    }

    // Purge KeyRecord after RET-EVIDENCE; permanent revoked-key set MUST survive and block re-registration (T18)
    clock.advance(800 * DAY_MS);
    const purged = await runInTx((ws) => bundle.service.purgeAgedKeyRecords(ws, new Date(clock.now() - 365 * DAY_MS).toISOString()));
    expect(purged.ok).toBe(true);
    if (purged.ok) expect(purged.value.purged).toBe(1);

    await storage.read((tx) => {
      expect(tx.records.get('tenant:alpha', keyRecordRepo.type, regVal.keyRecordId)).toBeUndefined();
      expect(tx.records.get('tenant:alpha', revokedKeyRepo.type, vapid.keyId)).toBeDefined();
    });

    const reReg = await bus.dispatch(
      ctx(RELAY_OP),
      'security.keyrecord.register',
      { purpose: 'vapid', publicKey: vapid.b64, algorithm: 'ecdsa_p256' },
      idem(),
    );
    expect(reReg.ok).toBe(false);
    if (!reReg.ok) expect(reReg.error.code).toBe('CONFLICT_STATE');

    // Status still reports revoked from permanent set
    const statusAfterPurge = await bus.query(ctx(MEMBER), 'security.keyrecord.get_status', { keyId: vapid.keyId });
    expect(statusAfterPurge.ok).toBe(true);
    if (statusAfterPurge.ok) {
      expect((statusAfterPurge.value.value as { status: string }).status).toBe('revoked');
    }
  });

  it('verifies Ed25519 signatures strictly on record_revocation, clamps backdated effectiveFrom, and handles revocation arriving before key', async () => {
    const peerKey = makeEdKey(0x21);
    const attackerKey = makeEdKey(0x22);
    const { bus, ctx, idem, bundle, runInTx } = makeHarness({
      peerKeyPort: {
        resolveKey: (peerId) => (peerId === 'peer:z' ? { publicKey: peerKey.b64, ownerPrincipal: peerKey.did } : null),
      },
    });

    const sixtyDaysAgo = new Date(NOW_MS - 60 * DAY_MS).toISOString();
    const signedSelf = signKeyRevocationStatement(
      {
        keyId: peerKey.keyId,
        publicKey: peerKey.b64,
        ownerPrincipal: peerKey.did,
        reason: 'compromised',
        effectiveFrom: sixtyDaysAgo,
        revokedByKey: peerKey.did,
      },
      peerKey.sk,
    );

    // Tampered signature rejected
    const badSig = await bus.dispatch(
      ctx(MEMBER),
      'security.keyrecord.record_revocation',
      {
        revocationStatement: signedSelf.statement,
        signature: encodeBase64url(new Uint8Array(64).fill(9)),
        source: 'relay:peer',
      },
      idem(),
    );
    expect(badSig.ok).toBe(false);
    if (!badSig.ok) expect(badSig.error.code).toBe('SECURITY_KEY_UNAUTHORIZED');

    // Unauthorized attacker signer rejected
    const forged = signKeyRevocationStatement(
      {
        keyId: peerKey.keyId,
        publicKey: peerKey.b64,
        ownerPrincipal: peerKey.did,
        reason: 'compromised',
        revokedByKey: attackerKey.did,
      },
      attackerKey.sk,
    );
    const forgedRes = await bus.dispatch(
      ctx(MEMBER),
      'security.keyrecord.record_revocation',
      { revocationStatement: forged.statement, signature: forged.signature, source: 'relay:peer' },
      idem(),
    );
    expect(forgedRes.ok).toBe(false);
    if (!forgedRes.ok) expect(forgedRes.error.code).toBe('SECURITY_KEY_UNAUTHORIZED');

    // Valid revocation arriving BEFORE peer is added goes straight into permanent revoked-key set
    const recRes = await bus.dispatch(
      ctx(MEMBER),
      'security.keyrecord.record_revocation',
      { revocationStatement: signedSelf.statement, signature: signedSelf.signature, source: 'relay:peer' },
      idem(),
    );
    expect(recRes.ok).toBe(true);
    if (!recRes.ok) throw new Error(recRes.error.code);
    expect(recRes.value.value).toMatchObject({
      inRevokedSet: true,
      effectiveFromClamped: true,
    });

    // When peer is added afterwards, its KeyRecord is recorded directly as revoked (T04)
    const added = await runInTx((ws) => bundle.service.onPeerAdded(ws, 'tenant:alpha', { peerId: 'peer:z' }));
    expect(added.ok).toBe(true);
    if (added.ok) {
      expect(added.value.data.status).toBe('revoked');
      expect(added.value.data.effectiveFromClamped).toBe(true);
      expect(added.value.data.revocationEffectiveFrom).toBe(new Date(NOW_MS - 30 * DAY_MS).toISOString());
    }
  });

  it('delegates user keys to ExternalKeyStatusPort, enforces finalCids for account_deleted, and clears finalListed on compromise', async () => {
    const userKey = makeEdKey(0x31);
    let currentExternalStatus: ExternalUserKeyStatus = {
      status: 'revoked',
      revocationReason: 'account_deleted',
      revokedAt: new Date(NOW_MS).toISOString(),
    };
    const keyStatusSpy = vi.fn(async () => currentExternalStatus);
    const refreshSpy = vi.fn();

    const { bus, ctx, idem } = makeHarness({
      keyStatusPort: { keyStatus: keyStatusSpy },
      identityRefreshPort: { refresh: refreshSpy },
    });

    const cid1 = `sha256-${'A'.repeat(43)}`;
    const cid2 = `sha256-${'B'.repeat(43)}`;
    const cid3 = `sha256-${'C'.repeat(43)}`;

    // finalCids rejected for non-account_deleted reason (V09)
    const badFinal = signKeyRevocationStatement(
      {
        keyId: userKey.keyId,
        publicKey: userKey.b64,
        ownerPrincipal: userKey.did,
        reason: 'lost',
        revokedByKey: userKey.did,
        finalCids: [cid1],
      },
      userKey.sk,
    );
    const badFinalRes = await bus.dispatch(
      ctx(MEMBER),
      'security.keyrecord.record_revocation',
      { revocationStatement: badFinal.statement, signature: badFinal.signature, source: 'relay:x' },
      idem(),
    );
    expect(badFinalRes.ok).toBe(false);
    if (!badFinalRes.ok) expect(badFinalRes.error.code).toBe('VALIDATION_FAILED');

    // Valid account_deleted revocation with finalCids records refresh hint + finalCids
    const delStmt = signKeyRevocationStatement(
      {
        keyId: userKey.keyId,
        publicKey: userKey.b64,
        ownerPrincipal: userKey.did,
        reason: 'account_deleted',
        revokedByKey: userKey.did,
        finalCids: [cid1, cid2],
      },
      userKey.sk,
    );
    const delRes = await bus.dispatch(
      ctx(MEMBER),
      'security.keyrecord.record_revocation',
      { revocationStatement: delStmt.statement, signature: delStmt.signature, source: 'relay:x' },
      idem(),
    );
    expect(delRes.ok).toBe(true);
    if (delRes.ok) {
      expect(delRes.value.value).toMatchObject({ refreshHint: true, finalCidsRecorded: 2, applied: false });
    }
    expect(refreshSpy).toHaveBeenCalledTimes(1);

    // get_status calls KeyStatusPort once; cid1 is finalListed, cid3 is not
    const s1 = await bus.query(ctx(MEMBER), 'security.keyrecord.get_status', {
      did: userKey.did,
      publicKey: userKey.b64,
      statementCid: cid1,
    });
    expect(s1.ok).toBe(true);
    if (s1.ok) {
      expect(s1.value.value).toMatchObject({ status: 'revoked', revocationReason: 'account_deleted', finalListed: true });
    }
    expect(keyStatusSpy).toHaveBeenCalledTimes(1);

    const s3 = await bus.query(ctx(MEMBER), 'security.keyrecord.get_status', {
      did: userKey.did,
      publicKey: userKey.b64,
      statementCid: cid3,
    });
    expect(s3.ok).toBe(true);
    if (s3.ok) expect((s3.value.value as { finalListed: boolean }).finalListed).toBe(false);

    // When F07 later reports compromised, finalCids are NO LONGER honoured (T19)
    currentExternalStatus = { status: 'revoked', revocationReason: 'compromised' };
    const sComp = await bus.query(ctx(MEMBER), 'security.keyrecord.get_status', {
      did: userKey.did,
      publicKey: userKey.b64,
      statementCid: cid1,
    });
    expect(sComp.ok).toBe(true);
    if (sComp.ok) {
      expect(sComp.value.value).toMatchObject({ status: 'revoked', revocationReason: 'compromised', finalListed: false });
    }
  });

  it('rejects monotonic list head replay (SECURITY_REVOCATION_LIST_STALE) and classifies freshness fresh|stale|unknown including high-stakes 2-source rule', async () => {
    const relayX = makeEdKey(0x41);
    const relayY = makeEdKey(0x42);
    const counterpartyKey = makeEdKey(0x43);
    const ownKey = makeEdKey(0x44);

    const { bus, ctx, idem, bundle, storage, clock, runInTx } = makeHarness({
      resolveRelayPublicKey: (rid) => {
        if (rid === 'relay:x') return relayX.pk;
        if (rid === 'relay:y') return relayY.pk;
        return null;
      },
    });

    const signHead = async (key: ReturnType<typeof makeEdKey>, rid: string, listSeq: number, issuedMs: number) => {
      const handle: KeyHandle = {
        kid: key.did,
        role: 'relay',
        publicKey: key.pk,
        sign: (b) => ed25519Sign(b, key.sk),
      };
      const payload = {
        relayId: rid,
        listSeq,
        issuedAt: new Date(issuedMs).toISOString(),
        nextUpdateBy: new Date(issuedMs + 6 * HOUR_MS).toISOString(),
        headHash: `sha256-${String(listSeq).padStart(43, 'a')}`,
        entryCount: 0,
      };
      const env = await signEnvelope(REVOCATION_LIST_CONTEXT, payload, handle, { inline: true, now: issuedMs });
      if (!env.ok) throw new Error(env.error.code);
      return env.value;
    };

    // Seed counterparty key + own key via F07 event handlers
    const seedRes = await runInTx((ws) => {
      const ownRes = bundle.service.onDeviceKeyAdded(ws, 'tenant:alpha', { did: ownKey.did, publicKey: ownKey.b64 });
      if (!ownRes.ok) return ownRes;
      return bundle.service.onPortableDocPublished(ws, 'tenant:alpha', {
        did: counterpartyKey.did,
        origin: 'received',
        docSeq: 1,
        docCid: `sha256-${'D'.repeat(43)}`,
        sourceRelayId: 'relay:x',
        issuedAt: new Date(NOW_MS).toISOString(),
        addedKeys: [{ publicKey: counterpartyKey.b64 }],
      });
    });
    expect(seedRes.ok).toBe(true);

    // Own key list & always fresh
    const ownList = await bus.query(ctx(MEMBER), 'security.keyrecord.list_own', {});
    expect(ownList.ok).toBe(true);
    if (ownList.ok) expect((ownList.value.value as { items: unknown[] }).items).toHaveLength(1);

    const ownStatus = await bus.query(ctx(MEMBER), 'security.keyrecord.get_status', { keyId: ownKey.keyId, highStakes: true });
    expect(ownStatus.ok).toBe(true);
    if (ownStatus.ok) expect((ownStatus.value.value as { freshnessClass: string }).freshnessClass).toBe('fresh');

    // Counterparty with 1 source: fresh for normal check, stale for highStakes!
    const cpNormal = await bus.query(ctx(MEMBER), 'security.keyrecord.get_status', { keyId: counterpartyKey.keyId });
    expect(cpNormal.ok).toBe(true);
    if (cpNormal.ok) expect((cpNormal.value.value as { freshnessClass: string }).freshnessClass).toBe('fresh');

    const cpHigh1 = await bus.query(ctx(MEMBER), 'security.keyrecord.get_status', { keyId: counterpartyKey.keyId, highStakes: true });
    expect(cpHigh1.ok).toBe(true);
    if (cpHigh1.ok) expect(cpHigh1.value.value).toMatchObject({ freshnessClass: 'stale', independentSources: 1 });

    // Ingest list head seq 5 from relay:x, then replay seq 4 -> SECURITY_REVOCATION_LIST_STALE
    const headX5 = await signHead(relayX, 'relay:x', 5, NOW_MS);
    const ingX5 = await bus.dispatch(ctx(MEMBER), 'security.keyrecord.ingest_list', { relayId: 'relay:x', head: headX5, entries: [] }, idem());
    expect(ingX5.ok).toBe(true);

    const headX4 = await signHead(relayX, 'relay:x', 4, NOW_MS - HOUR_MS);
    const replay = await bus.dispatch(ctx(MEMBER), 'security.keyrecord.ingest_list', { relayId: 'relay:x', head: headX4, entries: [] }, idem());
    expect(replay.ok).toBe(false);
    if (!replay.ok) expect(replay.error.code).toBe('SECURITY_REVOCATION_LIST_STALE');

    // Stored head stayed at seq 5 and replayCount incremented via afterRefusal
    await storage.read((tx) => {
      const stored = tx.records.get<{ listSeq: number; replayCount: number }>('tenant:alpha', revocationListHeadRepo.type, 'relay:x');
      expect(stored?.data.listSeq).toBe(5);
      expect(stored?.data.replayCount).toBe(1);
    });

    // Ingest second independent source relay:y -> highStakes now fresh!
    const headY1 = await signHead(relayY, 'relay:y', 1, NOW_MS);
    const ingY1 = await bus.dispatch(ctx(MEMBER), 'security.keyrecord.ingest_list', { relayId: 'relay:y', head: headY1, entries: [] }, idem());
    expect(ingY1.ok).toBe(true);

    const cpHigh2 = await bus.query(ctx(MEMBER), 'security.keyrecord.get_status', { keyId: counterpartyKey.keyId, highStakes: true });
    expect(cpHigh2.ok).toBe(true);
    if (cpHigh2.ok) expect(cpHigh2.value.value).toMatchObject({ freshnessClass: 'fresh', independentSources: 2 });

    // Advance 30 hours -> stale; advance 8 days -> unknown
    clock.advance(30 * HOUR_MS);
    const cpStale = await bus.query(ctx(MEMBER), 'security.keyrecord.get_status', { keyId: counterpartyKey.keyId });
    expect(cpStale.ok).toBe(true);
    if (cpStale.ok) expect((cpStale.value.value as { freshnessClass: string }).freshnessClass).toBe('stale');

    clock.advance(8 * DAY_MS);
    const cpUnknown = await bus.query(ctx(MEMBER), 'security.keyrecord.get_status', { keyId: counterpartyKey.keyId });
    expect(cpUnknown.ok).toBe(true);
    if (cpUnknown.ok) expect((cpUnknown.value.value as { freshnessClass: string }).freshnessClass).toBe('unknown');

    // Fingerprint helper format (16 base58btc chars, 4x4 grouped)
    const fp = computeKeyFingerprint(ownKey.pk);
    expect(fp).toHaveLength(16);
    expect(formatKeyFingerprint(fp)).toMatch(/^[1-9A-HJ-NP-Za-km-z]{4}(-[1-9A-HJ-NP-Za-km-z]{4}){3}$/);
  });
});
