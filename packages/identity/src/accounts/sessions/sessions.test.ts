import { describe, expect, it } from 'vitest';
import {
  allowAllAuthz,
  appError,
  createBus,
  createDeterministicIds,
  createFakeClock,
  createMemoryStorage,
  createRegistry,
  collectingSink,
  err,
  ok,
} from '@classrup/kernel';
import {
  didFromPublicKey,
  ed25519GetPublicKey,
  ed25519Sign,
  encodeBase64url,
} from '@classrup/security';
import {
  deviceLinkSigningBytes,
  signPortableDoc,
} from '../../profiles/portable/index.ts';
import {
  CHALLENGE_TTL_MS,
  MAX_CHALLENGES_PER_PAIR,
  ROTATION_GRACE_MS,
  loginChallengeMessage,
  recordRequestSignerKey,
  sessionDefinitions,
  sweepRelaySessions,
  verifyRelaySessionToken,
  type ClearUserCachesMessage,
} from './index.ts';

function makeKey(seedByte: number) {
  const seed = new Uint8Array(32).fill(seedByte);
  const pub = ed25519GetPublicKey(seed);
  return {
    seed,
    pub,
    pubB64: encodeBase64url(pub),
    did: didFromPublicKey(pub),
    sign: (bytes: Uint8Array) => ed25519Sign(bytes, seed),
  };
}

describe('F07.S01.M02 vault unlock sessions and relay challenge-response sessions', () => {
  it('handles vault unlock/lock/change_passphrase, backoff, idle/hidden auto-lock, and principal switch cache clearing', async () => {
    const clock = createFakeClock(Date.parse('2026-11-04T10:00:00.000Z'));
    let monoMs = 10_000;
    const ids = createDeterministicIds({ now: () => clock.now() });
    const storage = createMemoryStorage();
    const sink = collectingSink();
    const cleared: ClearUserCachesMessage[] = [];

    const p1 = makeKey(1);
    const p1Dev = makeKey(2);
    const p2 = makeKey(3);
    const p2Dev = makeKey(4);
    let pass1 = 'correct horse battery staple';

    const defs = sessionDefinitions({
      monotonicNow: () => monoMs,
      onClearUserCaches: msg => cleared.push(msg),
      vaultKeystore: {
        unlock({ passphrase }) {
          if (passphrase === pass1) {
            return ok({ did: p1.did, deviceKeyPublic: p1Dev.pubB64, vaultKey: new Uint8Array(32).fill(7), partition: 'p1' });
          }
          if (passphrase === 'second principal secret phrase') {
            return ok({ did: p2.did, deviceKeyPublic: p2Dev.pubB64, vaultKey: new Uint8Array(32).fill(8), partition: 'p2' });
          }
          return err(appError('UNAUTHENTICATED'));
        },
        changePassphrase(curr, next) {
          if (curr !== pass1) return err(appError('UNAUTHENTICATED'));
          pass1 = next;
          return ok({ rewrappedKeyCount: 3, lockedOtherSessions: 1 });
        },
      },
    });
    expect(defs.all).toHaveLength(9);

    const bus = createBus({
      registry: createRegistry().add(...defs.all),
      storage,
      clock,
      ids,
      authz: allowAllAuthz,
      eventSink: sink,
    });

    const anon = { actor: { kind: 'anonymous' as const }, tenantId: 'v1' };
    const ctx1 = { actor: { kind: 'user' as const, id: p1.did, roles: [] }, tenantId: 'v1' };

    // Out-of-range idle timeouts rejected (V05)
    expect(
      await bus.dispatch(anon, 'identity.session.unlock', { passphrase: pass1, idleTimeoutMs: 1_000 }),
    ).toMatchObject({ ok: false, error: { code: 'VALIDATION_FAILED' } });
    expect(
      await bus.dispatch(anon, 'identity.session.unlock', { passphrase: pass1, idleTimeoutMs: 9 * 3_600_000 }),
    ).toMatchObject({ ok: false, error: { code: 'VALIDATION_FAILED' } });

    // 5 failed attempts trigger local backoff (V06)
    for (let i = 0; i < 5; i++) {
      expect(await bus.dispatch(anon, 'identity.session.unlock', { passphrase: 'wrong passphrase here' })).toMatchObject({
        ok: false,
        error: { code: 'UNAUTHENTICATED' },
      });
    }
    expect(await bus.dispatch(anon, 'identity.session.unlock', { passphrase: pass1 })).toMatchObject({
      ok: false,
      error: { code: 'RATE_LIMITED' },
    });

    // Advance monotonic clock past 1s backoff -> unlock succeeds
    monoMs += 1_500;
    const unlocked1 = await bus.dispatch(anon, 'identity.session.unlock', { passphrase: pass1, idleTimeoutMs: 60_000 });
    expect(unlocked1.ok).toBe(true);
    if (!unlocked1.ok) throw new Error(unlocked1.error.code);
    const s1 = unlocked1.value.value as { sessionId: string };

    // Attach in-memory relay token to P1 session
    defs.attachVaultRelayToken('relay.1', ids.next(), p1Dev.pubB64, 'A'.repeat(43), clock.iso());

    // Change passphrase rejects weak or identical passphrases, succeeds for valid new one
    expect(
      await bus.dispatch(ctx1, 'identity.session.change_passphrase', { currentPassphrase: pass1, newPassphrase: 'weak' }),
    ).toMatchObject({ ok: false, error: { code: 'VALIDATION_FAILED' } });
    const changed = await bus.dispatch(ctx1, 'identity.session.change_passphrase', {
      currentPassphrase: pass1,
      newPassphrase: 'brand new strong passphrase',
    });
    expect(changed.ok).toBe(true);
    if (changed.ok) {
      expect(changed.value.value).toMatchObject({ rewrappedKeyCount: 3, lockedOtherSessions: 1 });
    }

    // Principal switch: P2 unlocks while P1 is active -> P1 locked with principal_switch, tokens dropped, CLEAR_USER_CACHES sent
    const unlocked2 = await bus.dispatch(anon, 'identity.session.unlock', {
      passphrase: 'second principal secret phrase',
      idleTimeoutMs: 120_000,
    });
    expect(unlocked2.ok).toBe(true);
    expect(cleared).toContainEqual({ type: 'CLEAR_USER_CACHES', reason: 'principal_switch', partition: 'p1' });

    // Page hidden timeout auto-locks P2 via monotonic clock
    defs.setVaultPageHidden(true);
    monoMs += 120_000;
    const auto = defs.checkVaultTimeouts();
    expect(auto).toEqual({ locked: true, reason: 'idle' });
    expect(cleared[cleared.length - 1]).toEqual({ type: 'CLEAR_USER_CACHES', reason: 'lock', partition: 'p2' });

    // Explicit lock on already-ended s1 is idempotent
    const lockAgain = await bus.dispatch(ctx1, 'identity.session.lock', { sessionId: s1.sessionId }, { idempotencyKey: ids.next() });
    expect(lockAgain.ok).toBe(true);
    if (lockAgain.ok) {
      expect(lockAgain.value.value).toMatchObject({ status: 'revoked', droppedRelayTokens: 0, cacheMessage: 'CLEAR_USER_CACHES' });
    }
  });

  it('handles relay challenge-response, eviction, inline portable doc, 30s rotation grace, revocation, and in-process linked_keys', async () => {
    const clock = createFakeClock(Date.parse('2026-11-04T10:00:00.000Z'));
    const ids = createDeterministicIds({ now: () => clock.now() });
    const storage = createMemoryStorage();
    const sink = collectingSink();

    const root = makeKey(11);
    const dev1 = makeKey(12);
    const dev2 = makeKey(13);
    const relayId = 'relay.example.org';
    const encoder = new TextEncoder();

    const inlineDoc = signPortableDoc({
      authorDid: root.did,
      sign: root.sign,
      createdAt: clock.iso(),
      seq: 1,
      prev: null,
      payload: {
        pseudonym: 'Riverstone',
        deviceKeys: [
          {
            publicKey: dev1.pubB64,
            status: 'active',
            addedAt: clock.iso(),
            linkNonce: 'n1',
            possessionSig: encodeBase64url(dev1.sign(deviceLinkSigningBytes(root.did, dev1.pubB64, 'n1'))),
          },
        ],
        revokedKeyHashes: [],
        relays: ['https://relay.example.org'],
        issuedAt: clock.iso(),
        expiresAt: new Date(clock.now() + 180 * 86_400_000).toISOString(),
      },
    });

    const knownKeys = new Map<string, Set<string>>();
    const defs = sessionDefinitions({
      relayId,
      documentPort: {
        storeInlineDocument(doc) {
          knownKeys.set(
            doc.author,
            new Set(doc.payload.deviceKeys.filter(k => k.status === 'active').map(k => k.publicKey)),
          );
          return ok(undefined);
        },
        getKeyStatus(did, pub) {
          const active = knownKeys.get(did)?.has(pub) ?? false;
          return {
            status: active
              ? { status: 'active', learnedAt: clock.iso(), contested: false, recoveryPending: false }
              : { status: 'unknown', learnedAt: clock.iso(), contested: false, recoveryPending: false },
            docVerifiedAtMs: clock.now(),
          };
        },
      },
    });

    const bus = createBus({
      registry: createRegistry().add(...defs.all),
      storage,
      clock,
      ids,
      authz: allowAllAuthz,
      eventSink: sink,
    });

    const anon = { actor: { kind: 'anonymous' as const }, tenantId: 'r1' };
    const ctxUser = { actor: { kind: 'user' as const, id: root.did, roles: [] }, tenantId: 'r1' };

    // Flooding 6 challenges from attacker prefix evicts oldest of attacker prefix (cap 5), victim still gets one
    const issuedAttacker: Array<{ challengeId: string; nonce: string }> = [];
    for (let i = 0; i < MAX_CHALLENGES_PER_PAIR + 1; i++) {
      const c = await bus.dispatch(anon, 'identity.login_challenge.issue', {
        did: root.did,
        relayId,
        ipPrefix: '203.0.113.0/24',
      });
      expect(c.ok).toBe(true);
      if (c.ok) issuedAttacker.push(c.value.value as { challengeId: string; nonce: string });
    }
    const oldestEvicted = issuedAttacker[0]!;
    const badStart = await bus.dispatch(anon, 'identity.session.start', {
      challengeId: oldestEvicted.challengeId,
      did: root.did,
      deviceKeyPublic: dev1.pubB64,
      nonce: oldestEvicted.nonce,
      signature: encodeBase64url(dev1.sign(encoder.encode(loginChallengeMessage(relayId, oldestEvicted.nonce)))),
      identityDocument: inlineDoc,
      ipPrefix: '203.0.113.0/24',
    });
    expect(badStart).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } });

    // Victim gets a fresh challenge and starts a relay session with inline doc
    const ch = await bus.dispatch(anon, 'identity.login_challenge.issue', {
      did: root.did,
      relayId,
      ipPrefix: '198.51.100.0/24',
    });
    expect(ch.ok).toBe(true);
    if (!ch.ok) throw new Error(ch.error.code);
    const { challengeId, nonce } = ch.value.value as { challengeId: string; nonce: string };

    const started = await bus.dispatch(anon, 'identity.session.start', {
      challengeId,
      did: root.did,
      deviceKeyPublic: dev1.pubB64,
      nonce,
      signature: encodeBase64url(dev1.sign(encoder.encode(loginChallengeMessage(relayId, nonce)))),
      identityDocument: inlineDoc,
      uaLabel: 'Firefox on Linux',
      ipPrefix: '198.51.100.0/24',
    });
    expect(started.ok).toBe(true);
    if (!started.ok) throw new Error(started.error.code);
    const { sessionId, token } = started.value.value as { sessionId: string; token: string };

    // Replay of same challenge fails with UNAUTHENTICATED
    expect(
      await bus.dispatch(anon, 'identity.session.start', {
        challengeId,
        did: root.did,
        deviceKeyPublic: dev1.pubB64,
        nonce,
        signature: encodeBase64url(dev1.sign(encoder.encode(loginChallengeMessage(relayId, nonce)))),
        ipPrefix: '198.51.100.0/24',
      }),
    ).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } });

    // Record another device key signed request under same session for anti-shill linkage
    await storage.transaction(tx => {
      const scope = { tx, tenantId: 'r1', clock, ids, deliveryEligible: false };
      void scope;
      return ok(undefined);
    });
    // Use bus rotation + token verification
    const rotated = await bus.dispatch(ctxUser, 'identity.session.rotate', { sessionId, expectedRevision: 1 });
    expect(rotated.ok).toBe(true);
    if (!rotated.ok) throw new Error(rotated.error.code);
    const { sessionId: sessionId2, token: token2 } = rotated.value.value as { sessionId: string; token: string };
    // Rotate must NOT emit identity.session.revoked yet (only identity.session.started)
    expect(rotated.value.events.map(e => e.type)).toEqual(['identity.session.started']);

    // Verify old token works during 30s grace, then expires after 30s and sweep emits rotated
    const insideGrace = await storage.transaction(tx => {
      const ws = {
        repo: <T, K extends string>(def: Parameters<typeof tx.records.get>[1] extends never ? never : any) => ({
          get: (id: string) => tx.records.get<T>('r1', def.type, id),
          require: (id: string) => {
            const r = tx.records.get<T>('r1', def.type, id);
            return r ? ok(r) : err(appError('NOT_FOUND'));
          },
          query: (q: any = {}) => {
            const filters = Object.entries(q.where ?? {}).map(([k, v]) => ({ slot: def.slots[k], op: 'eq' as const, value: v as string }));
            const items = tx.records.query<T>({ tenant: 'r1', type: def.type, filters, orderSlot: 0, dir: 'asc', limit: q.limit ?? 50 });
            return ok({ items });
          },
          put: (id: string, data: T, opts: { expectedRevision: number }) => {
            const idx: [string | null, string | null, string | null, string | null] = [null, null, null, null];
            for (const name of Object.keys(def.slots)) idx[def.slots[name] - 1] = def.indexes[name](data) ?? null;
            return tx.records.put<T>({ tenant: 'r1', type: def.type, id, data, idx, expectedRevision: opts.expectedRevision, now: clock.now() });
          },
          remove: (id: string, opts: { expectedRevision: number }) => tx.records.remove('r1', def.type, id, opts.expectedRevision),
          restore: () => ok('identical' as const),
        }),
      } as any;
      recordRequestSignerKey(ws, sessionId2, dev2.pubB64, clock.iso());
      return verifyRelaySessionToken(ws, token, clock.now() + 10_000);
    });
    expect(insideGrace.ok).toBe(true);

    // Advance past 30s grace -> sweep ends rotating session with reason rotated
    clock.advance(ROTATION_GRACE_MS + 1_000);
    const swept = await storage.transaction(tx => {
      const ws = {
        repo: <T, K extends string>(def: any) => ({
          get: (id: string) => tx.records.get<T>('r1', def.type, id),
          query: (q: any = {}) => ok({ items: tx.records.query<T>({ tenant: 'r1', type: def.type, filters: [], orderSlot: 0, dir: 'asc', limit: q.limit ?? 500 }) }),
          put: (id: string, data: T, opts: { expectedRevision: number }) => {
            const idx: [string | null, string | null, string | null, string | null] = [null, null, null, null];
            for (const name of Object.keys(def.slots)) idx[def.slots[name] - 1] = def.indexes[name](data) ?? null;
            return tx.records.put<T>({ tenant: 'r1', type: def.type, id, data, idx, expectedRevision: opts.expectedRevision, now: clock.now() });
          },
        }),
      } as any;
      return sweepRelaySessions(ws, clock.now());
    });
    expect(swept).toMatchObject({ ok: true, value: { endedSessions: 1 } });

    // identity.session.linked_keys returns dev1 & dev2 in one session chain with NO ipPrefix, uaLabel, or times
    const linked = await bus.query(ctxUser, 'identity.session.linked_keys', { publicKey: dev2.pubB64 });
    expect(linked.ok).toBe(true);
    if (linked.ok) {
      const items = (linked.value.value as { items: Array<Record<string, unknown>> }).items;
      expect(items).toHaveLength(1);
      expect(items[0]?.deviceKeys).toEqual([dev1.pubB64, dev2.pubB64].sort());
      expect(items[0]).not.toHaveProperty('ipPrefix');
      expect(items[0]).not.toHaveProperty('uaLabel');
    }

    // Remote HTTP call to linked_keys is unreachable (surface: 'vault')
    const remoteLinked = await bus.query({ ...ctxUser, origin: 'remote' }, 'identity.session.linked_keys', { publicKey: dev2.pubB64 });
    expect(remoteLinked.ok).toBe(false);

    // list_own shows active rotated session without leaking tokenHash or raw token
    const listed = await bus.query(ctxUser, 'identity.session.list_own', { kind: 'relay_token', status: 'active' });
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      const json = JSON.stringify(listed.value.value);
      expect(json).not.toContain(token);
      expect(json).not.toContain(token2);
      expect(json).not.toContain('tokenHash');
    }

    // Revoke sessionId2
    const rev = await bus.dispatch(ctxUser, 'identity.session.revoke', { sessionId: sessionId2 }, { idempotencyKey: ids.next() });
    expect(rev).toMatchObject({ ok: true, value: { value: { revokedCount: 1 } } });
    expect(CHALLENGE_TTL_MS).toBe(120_000);
  });
});
