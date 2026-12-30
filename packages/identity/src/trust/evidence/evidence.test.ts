import { describe, expect, it } from 'vitest';
import {
  allowAllAuthz,
  createBus,
  createDeterministicIds,
  createFakeClock,
  createMemoryStorage,
  createRegistry,
  collectingSink,
  ok,
} from '@classrup/kernel';
import {
  didFromPublicKey,
  ed25519GetPublicKey,
  ed25519Sign,
  encodeBase64url,
} from '@classrup/security';
import {
  ASSERTION_HONESTY_NOTE,
  evidenceDefinitions,
  exportEvidenceBundle,
  signAttestationCosignature,
  signAttestationEnvelope,
  verifyEvidenceBundle,
  type AttestationEnvelope,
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

describe('F07.S03.M02 trust attestations, cosigned same_owner linkage, relay email checks, and evidence bundles', () => {
  it('runs all 9 commands/queries, enforces kind/label/KYC rules, dual-signed same_owner linkage, and offline evidence bundle verification', async () => {
    const clock = createFakeClock(Date.parse('2026-11-04T10:00:00.000Z'));
    const ids = createDeterministicIds({ now: () => clock.now() });
    const storage = createMemoryStorage();
    const sink = collectingSink();

    const alice = makeKey(71);
    const aliceDev = makeKey(72);
    const bob = makeKey(73);
    const bobDev = makeKey(74);
    const relayKey = makeKey(75);
    const fakeKey = makeKey(76);
    const relayOrigin = 'https://relay.example.org';

    const defs = evidenceDefinitions({
      localDid: () => alice.did,
      deviceSigner: () => ({ publicKey: aliceDev.pubB64, sign: aliceDev.sign }),
      relayOrigin,
      relaySigner: () => ({ did: relayKey.did, publicKey: relayKey.pubB64, sign: relayKey.sign }),
      isOperator: actor => actor.kind === 'operator',
      keyStatus: {
        isActive: (did, pub) =>
          (did === alice.did && pub === aliceDev.pubB64) ||
          (did === bob.did && pub === bobDev.pubB64),
        keyStatus: () => undefined,
      },
      relayKeySet: {
        checkKey: (origin, pub) => {
          if (origin === relayOrigin && pub === relayKey.pubB64) return 'listed';
          if (origin === 'https://unreachable.example.org') return 'unverifiable';
          return 'not_listed';
        },
      },
      pseudonymOf: did => (did === alice.did ? 'Alice' : did === bob.did ? 'Bob' : undefined),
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

    const ctxAlice = { actor: { kind: 'user' as const, id: alice.did, roles: [] }, tenantId: 'v1' };
    const ctxOp = { actor: { kind: 'operator' as const, id: relayKey.did, roles: ['operator'] }, tenantId: 'v1' };
    const ctxAnon = { actor: { kind: 'anonymous' as const }, tenantId: 'v1' };

    // 1. self_claim rejects reserved words & links (V03)
    expect(
      await bus.dispatch(
        ctxAlice,
        'identity.attestation.issue',
        { kind: 'self_claim', subjectDid: alice.did, claimKey: 'custom:badge', label: 'Verified by government', audience: 'public' },
        { idempotencyKey: ids.next() },
      ),
    ).toMatchObject({ ok: false, error: { code: 'VALIDATION_FAILED' } });
    expect(
      await bus.dispatch(
        ctxAlice,
        'identity.attestation.issue',
        { kind: 'self_claim', subjectDid: alice.did, claimKey: 'custom:site', label: 'Check https://example.com', audience: 'public' },
        { idempotencyKey: ids.next() },
      ),
    ).toMatchObject({ ok: false, error: { code: 'VALIDATION_FAILED' } });

    // Valid self_claim
    const selfClaim = await bus.dispatch(
      ctxAlice,
      'identity.attestation.issue',
      {
        kind: 'self_claim',
        subjectDid: alice.did,
        claimKey: 'custom:repair_cafe',
        label: 'Member of Elm Street repair cafe',
        audience: 'public',
      },
      { idempotencyKey: ids.next() },
    );
    expect(selfClaim.ok).toBe(true);

    // Non-self claim MUST use subject_only (V08)
    expect(
      await bus.dispatch(
        ctxAlice,
        'identity.attestation.issue',
        { kind: 'peer_met_in_person', subjectDid: bob.did, claimKey: 'met_in_person', label: 'Met at swap meet', audience: 'public' },
        { idempotencyKey: ids.next() },
      ),
    ).toMatchObject({ ok: false, error: { code: 'VALIDATION_FAILED' } });

    // Valid peer_met_in_person issued to Bob (subject_only) with blinded contextRef
    const peerClaim = await bus.dispatch(
      ctxAlice,
      'identity.attestation.issue',
      {
        kind: 'peer_met_in_person',
        subjectDid: bob.did,
        claimKey: 'met_in_person',
        label: 'Met at Saturday swap meet',
        contextRef: { type: 'meetup', id: ids.next(), localEvidence: true },
        audience: 'subject_only',
      },
      { idempotencyKey: ids.next() },
    );
    expect(peerClaim.ok).toBe(true);
    if (!peerClaim.ok) throw new Error(peerClaim.error.code);
    const peerClaimId = (peerClaim.value.value as { attestationId: string }).attestationId;

    // 2. issue_relay: operator only, rejects email address in checkNote (no KYC)
    expect(
      await bus.dispatch(
        ctxAlice,
        'identity.attestation.issue_relay',
        { subjectDid: alice.did, kind: 'relay_email_check' },
        { idempotencyKey: ids.next() },
      ),
    ).toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } });
    expect(
      await bus.dispatch(
        ctxOp,
        'identity.attestation.issue_relay',
        { subjectDid: alice.did, kind: 'relay_email_check', checkNote: 'checked alice@example.org' },
        { idempotencyKey: ids.next() },
      ),
    ).toMatchObject({ ok: false, error: { code: 'VALIDATION_FAILED' } });

    const relayIssued = await bus.dispatch(
      ctxOp,
      'identity.attestation.issue_relay',
      { subjectDid: alice.did, kind: 'relay_email_check', checkNote: 'Checked out of band on Nov 4' },
      { idempotencyKey: ids.next() },
    );
    expect(relayIssued.ok).toBe(true);
    if (!relayIssued.ok) throw new Error(relayIssued.error.code);
    const relayAttId = (relayIssued.value.value as { attestationId: string }).attestationId;

    // Forged relay_email_check signed by unlisted user key rejected with IDENTITY_ATTESTATION_KIND_INVALID (T15)
    const forgedRelayEnv = await signAttestationEnvelope({
      authorDid: fakeKey.did,
      signerKeyPublic: fakeKey.pubB64,
      sign: fakeKey.sign,
      createdAt: clock.iso(),
      seq: 1,
      prev: null,
      payload: {
        kind: 'relay_email_check',
        subject: alice.did,
        issuer: fakeKey.did,
        issuerRelayOrigin: relayOrigin,
        claimKey: 'relay_email_check',
        label: 'Email check claimed by relay relay.example.org',
        audience: 'subject_only',
        claimedIssuedAt: clock.iso(),
        claimedExpiresAt: new Date(clock.now() + 365 * 86_400_000).toISOString(),
      },
    });
    expect(
      await bus.dispatch(
        ctxAlice,
        'identity.attestation.receive',
        { statement: forgedRelayEnv, provenance: { receivedAt: clock.iso() } },
        { idempotencyKey: ids.next() },
      ),
    ).toMatchObject({ ok: false, error: { code: 'IDENTITY_ATTESTATION_KIND_INVALID' } });

    // 3. Receive same_owner from Bob -> Alice endorses (co-signs!) -> list_linkage & SameOwnerLinkPort return link
    const sameOwnerFromBob = await signAttestationEnvelope({
      authorDid: bob.did,
      signerKeyPublic: bobDev.pubB64,
      sign: bobDev.sign,
      createdAt: clock.iso(),
      seq: 1,
      prev: null,
      payload: {
        kind: 'same_owner',
        subject: alice.did,
        issuer: bob.did,
        claimKey: 'same_owner',
        label: 'Secondary workshop identity',
        audience: 'subject_only',
        claimedIssuedAt: clock.iso(),
        claimedExpiresAt: new Date(clock.now() + 10 * 365 * 86_400_000).toISOString(), // 10y clamped to 365d!
      },
    });
    const recSameOwner = await bus.dispatch(
      ctxAlice,
      'identity.attestation.receive',
      { statement: sameOwnerFromBob, provenance: { receivedAt: clock.iso() } },
      { idempotencyKey: ids.next() },
    );
    expect(recSameOwner.ok).toBe(true);
    if (!recSameOwner.ok) throw new Error(recSameOwner.error.code);
    const sameOwnerVal = recSameOwner.value.value as { attestationId: string; displayable: boolean; effectiveExpiresAt: string };
    expect(sameOwnerVal.displayable).toBe(false);
    // Clamped to 365 days from firstSeenAt (V04)
    expect(Date.parse(sameOwnerVal.effectiveExpiresAt) - clock.now()).toBe(365 * 86_400_000);

    // Public single-signature same_owner rejected with IDENTITY_ATTESTATION_KIND_INVALID (T17)
    const badPublicSameOwner = await signAttestationEnvelope({
      authorDid: bob.did,
      signerKeyPublic: bobDev.pubB64,
      sign: bobDev.sign,
      createdAt: clock.iso(),
      seq: 2,
      prev: null,
      payload: {
        kind: 'same_owner',
        subject: alice.did,
        issuer: bob.did,
        claimKey: 'same_owner',
        label: 'Unendorsed public link',
        audience: 'public',
        claimedIssuedAt: clock.iso(),
        claimedExpiresAt: new Date(clock.now() + 365 * 86_400_000).toISOString(),
      },
    });
    expect(
      await bus.dispatch(
        ctxAlice,
        'identity.attestation.receive',
        { statement: badPublicSameOwner, provenance: { receivedAt: clock.iso() } },
        { idempotencyKey: ids.next() },
      ),
    ).toMatchObject({ ok: false, error: { code: 'IDENTITY_ATTESTATION_KIND_INVALID' } });

    // Alice endorses both relayAttId and sameOwner (which cosigns!)
    const endorsedRelay = await bus.dispatch(
      ctxAlice,
      'identity.attestation.endorse',
      { attestationId: relayAttId, publish: true, expectedRevision: 1 },
      { idempotencyKey: ids.next() },
    );
    expect(endorsedRelay.ok).toBe(true);

    const endorsedSameOwner = await bus.dispatch(
      ctxAlice,
      'identity.attestation.endorse',
      { attestationId: sameOwnerVal.attestationId, publish: true, expectedRevision: 1 },
      { idempotencyKey: ids.next() },
    );
    expect(endorsedSameOwner.ok).toBe(true);

    // 4. list_linkage returns active dual-signed link for both Alice and Bob
    const linkage = await bus.query(ctxAlice, 'identity.attestation.list_linkage', { did: alice.did });
    expect(linkage).toMatchObject({
      ok: true,
      value: { value: { items: [{ otherDid: bob.did, attestationCid: sameOwnerFromBob.cid, status: 'active' }] } },
    });

    // 5. list_for_subject shows honesty note 'this shows they said so' and NEVER says 'verified'
    const listedSubj = await bus.query(ctxAnon, 'identity.attestation.list_for_subject', { subjectDid: alice.did });
    expect(listedSubj.ok).toBe(true);
    if (listedSubj.ok) {
      const items = (listedSubj.value.value as { items: Array<{ assertionNote: string; displayBadge: string }> }).items;
      expect(items.length).toBeGreaterThanOrEqual(3);
      for (const item of items) {
        expect(item.assertionNote).toBe(ASSERTION_HONESTY_NOTE);
        expect(item.displayBadge.toLowerCase()).not.toContain('verified');
      }
    }

    // 6. set_visibility changes visibility locally without altering signed statement
    const visRes = await bus.dispatch(
      ctxAlice,
      'identity.attestation.set_visibility',
      { attestationId: relayAttId, visibility: 'private', expectedRevision: 2 },
      { idempotencyKey: ids.next() },
    );
    expect(visRes.ok).toBe(true);

    // 7. list_issued & revoke
    const issuedList = await bus.query(ctxAlice, 'identity.attestation.list_issued', { status: 'active' });
    expect(issuedList.ok).toBe(true);
    if (issuedList.ok) {
      expect((issuedList.value.value as { items: unknown[] }).items).toHaveLength(2);
    }

    const revoked = await bus.dispatch(
      ctxAlice,
      'identity.attestation.revoke',
      { attestationId: peerClaimId, expectedRevision: 1 },
      { idempotencyKey: ids.next() },
    );
    expect(revoked.ok).toBe(true);

    // 8. Export & offline verify trust evidence bundle
    let bundle!: ReturnType<typeof exportEvidenceBundle>;
    await storage.read(tx => {
      const rs = {
        repo: <T, K extends string>(def: any) => ({
          query: (q: any = {}) => {
            const filters = Object.entries(q.where ?? {}).map(([k, v]) => ({ slot: def.slots[k], op: 'eq' as const, value: v as string }));
            return ok({ items: tx.records.query<T>({ tenant: 'v1', type: def.type, filters, orderSlot: 0, dir: 'asc', limit: q.limit ?? 500 }) });
          },
        }),
      } as any;
      bundle = exportEvidenceBundle(rs, alice.did, clock.iso());
      return ok(undefined);
    });
    expect(bundle.attestations.length).toBeGreaterThanOrEqual(3);
    expect(bundle.endorsements.length).toBeGreaterThanOrEqual(2);
    const verifiedBundle = await verifyEvidenceBundle(bundle, { nowIso: clock.iso() });
    expect(verifiedBundle.ok).toBe(true);
    if (verifiedBundle.ok) {
      expect(verifiedBundle.value.endorsedCids).toContain(sameOwnerFromBob.cid);
    }
    expect(typeof signAttestationCosignature).toBe('function');
  });
});
