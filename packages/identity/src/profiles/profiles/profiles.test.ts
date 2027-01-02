import { describe, expect, it } from 'vitest';
import {
  allowAllAuthz,
  createBus,
  createDeterministicIds,
  createFakeClock,
  createMemoryStorage,
  createRegistry,
  collectingSink,
} from '@classrup/kernel';
import {
  didFromPublicKey,
  ed25519GetPublicKey,
  ed25519Sign,
  encodeBase64url,
} from '@classrup/security';
import {
  assertPublicCell,
  filterBlockedIn,
  isBlockedEitherIn,
  profileDefinitions,
  signProfileEnvelope,
  type ProfileEnvelope,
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

describe('F07.S02.M02 profiles, visibility, coarse regions, and private P3 block list', () => {
  it('validates coarse L1/L2 regions and runs all 8 profile & block commands/queries', async () => {
    expect(assertPublicCell('dpz8').ok).toBe(true);
    expect(assertPublicCell('dpz83').ok).toBe(true);
    expect(assertPublicCell('dpz83a')).toMatchObject({ ok: false, error: { code: 'IDENTITY_REGION_INVALID' } });
    expect(assertPublicCell('dpz')).toMatchObject({ ok: false, error: { code: 'IDENTITY_REGION_INVALID' } });

    const clock = createFakeClock(Date.parse('2026-11-04T10:00:00.000Z'));
    const ids = createDeterministicIds({ now: () => clock.now() });
    const storage = createMemoryStorage();
    const sink = collectingSink();

    const own = makeKey(51);
    const ownDev = makeKey(52);
    const peer1 = makeKey(53);
    const peer1Dev = makeKey(54);
    const blockedPeer = makeKey(55);
    const blockedDev = makeKey(56);

    const consentedRelays = new Set(['https://relay1.example.org']);
    const defs = profileDefinitions({
      localAccount: () => ({ did: own.did, pseudonym: 'Riverstone' }),
      deviceSigner: () => ({ publicKey: ownDev.pubB64, sign: ownDev.sign }),
      keyStatus: {
        isActive: (did, pub) =>
          (did === peer1.did && pub === peer1Dev.pubB64) ||
          (did === blockedPeer.did && pub === blockedDev.pubB64),
        keyStatus: () => undefined,
      },
      consent: { isGranted: (_p, relay) => consentedRelays.has(relay) },
      lastLocationPublicCell: () => 'dpz83',
    });
    expect(defs.all).toHaveLength(8);

    const bus = createBus({
      registry: createRegistry().add(...defs.all),
      storage,
      clock,
      ids,
      authz: allowAllAuthz,
      eventSink: sink,
    });

    const userCtx = { actor: { kind: 'user' as const, id: own.did, roles: [] }, tenantId: 'v1' };
    const strangerCtx = { actor: { kind: 'anonymous' as const }, tenantId: 'v1' };

    // 1. Update profile: rejects 6-char region, mismatched region, >500 cp bio, >5 languages
    expect(
      await bus.dispatch(userCtx, 'identity.profile.update', { regionCell: 'dpz83a', expectedRevision: 0 }, { idempotencyKey: ids.next() }),
    ).toMatchObject({ ok: false, error: { code: 'IDENTITY_REGION_INVALID' } });
    expect(
      await bus.dispatch(userCtx, 'identity.profile.update', { regionCell: 'dpz82', expectedRevision: 0 }, { idempotencyKey: ids.next() }),
    ).toMatchObject({ ok: false, error: { code: 'IDENTITY_REGION_INVALID' } });

    const updated = await bus.dispatch(
      userCtx,
      'identity.profile.update',
      {
        bio: 'Fixes bikes on weekends.',
        languages: ['en-CA', 'fr'],
        regionCell: 'dpz83',
        visibility: { bio: 'public', region: 'contacts', languages: 'private' },
        expectedRevision: 0,
      },
      { idempotencyKey: ids.next() },
    );
    expect(updated.ok).toBe(true);
    if (!updated.ok) throw new Error(updated.error.code);
    const rev1 = (updated.value.value as { revision: number }).revision;

    // 2. Publish public profile: MUST omit contacts (regionCell) and private (languages) fields!
    const pub = await bus.dispatch(
      userCtx,
      'identity.profile.publish',
      {
        audience: 'public',
        targetRelays: ['https://relay1.example.org', 'https://relay2.example.org'],
        expectedRevision: rev1,
      },
      { idempotencyKey: ids.next() },
    );
    expect(pub.ok).toBe(true);
    if (!pub.ok) throw new Error(pub.error.code);
    const pubVal = pub.value.value as { statement: ProfileEnvelope; skippedRelays: string[]; seq: number };
    expect(pubVal.skippedRelays).toEqual(['https://relay2.example.org']);
    expect(pubVal.statement.payload.bio).toBe('Fixes bikes on weekends.');
    expect(pubVal.statement.payload.regionCell).toBeUndefined();
    expect(pubVal.statement.payload.languages).toBeUndefined();

    // 3. identity.profile.get enforces stranger vs contact vs owner views
    const asStranger = await bus.query(strangerCtx, 'identity.profile.get', { did: own.did, viewerContext: 'stranger' });
    expect(asStranger.ok).toBe(true);
    if (asStranger.ok) {
      const p = (asStranger.value.value as { profile: Record<string, unknown> }).profile;
      expect(p.bio).toBe('Fixes bikes on weekends.');
      expect(p.regionCell).toBeUndefined();
      expect(p.languages).toBeUndefined();
    }

    const asContact = await bus.query(strangerCtx, 'identity.profile.get', { did: own.did, viewerContext: 'contact' });
    expect(asContact.ok).toBe(true);
    if (asContact.ok) {
      const p = (asContact.value.value as { profile: Record<string, unknown> }).profile;
      expect(p.regionCell).toBe('dpz83');
      expect(p.languages).toBeUndefined();
    }

    // 4. identity.profile.unpublish issues signed tombstone
    const unpub = await bus.dispatch(
      userCtx,
      'identity.profile.unpublish',
      { expectedRevision: rev1 + 1 },
      { idempotencyKey: ids.next() },
    );
    expect(unpub.ok).toBe(true);
    if (unpub.ok) {
      expect(unpub.value.events[0]?.payload).toMatchObject({ changedFields: ['withdrawn'] });
    }

    // 5. Block add, self-block rejection, block list, isBlockedEither, filterBlocked
    expect(
      await bus.dispatch(userCtx, 'identity.block.add', { blockedDid: own.did }, { idempotencyKey: ids.next() }),
    ).toMatchObject({ ok: false, error: { code: 'VALIDATION_FAILED' } });

    const blk = await bus.dispatch(
      userCtx,
      'identity.block.add',
      { blockedDid: blockedPeer.did, note: 'spam offers' },
      { idempotencyKey: ids.next() },
    );
    expect(blk.ok).toBe(true);
    if (!blk.ok) throw new Error(blk.error.code);
    const blockId = (blk.value.value as { blockId: string }).blockId;

    const listed = await bus.query(userCtx, 'identity.block.list', {});
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      expect((listed.value.value as { items: Array<{ blockedDid: string }> }).items).toHaveLength(1);
    }

    await storage.read(tx => {
      const rs = {
        repo: <T, K extends string>(def: any) => ({
          get: (id: string) => tx.records.get<T>('v1', def.type, id),
          query: (q: any = {}) => {
            const filters = Object.entries(q.where ?? {}).map(([k, v]) => ({ slot: def.slots[k], op: 'eq' as const, value: v as string }));
            return { ok: true as const, value: { items: tx.records.query<T>({ tenant: 'v1', type: def.type, filters, orderSlot: 0, dir: 'asc', limit: q.limit ?? 500 }) } };
          },
        }),
      } as any;
      expect(isBlockedEitherIn(rs, own.did, blockedPeer.did)).toBe(true);
      expect(isBlockedEitherIn(rs, blockedPeer.did, own.did)).toBe(true);
      expect(isBlockedEitherIn(rs, own.did, peer1.did)).toBe(false);
      expect(filterBlockedIn(rs, [peer1.did, blockedPeer.did], own.did)).toEqual([peer1.did]);
      return { ok: true as const, value: undefined };
    });

    // 6. Receive profile from blockedPeer -> silently dropped with no error; from peer1 -> accepted
    const blockedEnv = await signProfileEnvelope({
      authorDid: blockedPeer.did,
      signerKeyPublic: blockedDev.pubB64,
      sign: blockedDev.sign,
      createdAt: clock.iso(),
      seq: 1,
      prev: null,
      audience: 'public',
      payload: { did: blockedPeer.did, displayPseudonym: 'Spammer', bio: 'Buy now' },
    });
    const recBlocked = await bus.dispatch(
      userCtx,
      'identity.profile.receive',
      { statement: blockedEnv, provenance: { receivedAt: clock.iso() } },
      { idempotencyKey: ids.next() },
    );
    expect(recBlocked.ok).toBe(true);
    expect(await bus.query(userCtx, 'identity.profile.get', { did: blockedPeer.did })).toMatchObject({
      ok: false,
      error: { code: 'NOT_FOUND' },
    });

    const peerEnv = await signProfileEnvelope({
      authorDid: peer1.did,
      signerKeyPublic: peer1Dev.pubB64,
      sign: peer1Dev.sign,
      createdAt: clock.iso(),
      seq: 1,
      prev: null,
      audience: 'public',
      payload: { did: peer1.did, displayPseudonym: 'Oakleaf', bio: 'Trades tools', regionCell: 'dpz8' },
    });
    const recPeer = await bus.dispatch(
      userCtx,
      'identity.profile.receive',
      { statement: peerEnv, provenance: { originRelay: 'https://relay1.example.org', via: ['https://relay1.example.org'], receivedAt: clock.iso() } },
      { idempotencyKey: ids.next() },
    );
    expect(recPeer.ok).toBe(true);

    // 7. Block remove
    const unblocked = await bus.dispatch(
      userCtx,
      'identity.block.remove',
      { blockId, expectedRevision: 1 },
      { idempotencyKey: ids.next() },
    );
    expect(unblocked.ok).toBe(true);
  });
});
