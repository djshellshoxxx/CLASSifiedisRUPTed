// Phase 5 light fuzz / property-based tests (seed 20261219) over recently audited modules:
// comms messaging, identity portable docs, comms safe meetups, commerce receipts, chain-verifier,
// and commerce disputes.
// Evidence only; synthetic data only; fixed clock (no network, no wall clock).
// Note: codec/JCS, envelope, money grammar/precision, and federation import are already covered by
// tests/compat/* and tests/integration/fuzz-mission-complete.test.ts.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { unwrap } from '../../packages/kernel/src/index.ts';
import {
  didFromPublicKey,
  ed25519GetPublicKey,
  ed25519Sign,
  encodeBase64url,
  jcs,
  sha256Base64url,
  sign as securitySign,
  type KeyHandle,
  type StatementSigner,
} from '../../packages/security/src/index.ts';
import {
  checkDeviceChain,
  isEnvelopeExpired,
  sortMessagesForDisplay,
  validateMailboxPutGuard,
  validateSealedWrapper,
  type MailboxPutState,
} from '../../packages/comms/src/messaging/private/index.ts';
import {
  EXPIRY_MS,
  REVOCATION_CLAMP_MS,
  clampRevokesEffectiveAt,
  deviceLinkSigningBytes,
  signPortableDoc,
  verifyPortableDoc,
  type DeviceKeyEntry,
  type PortableDocPayload,
} from '../../packages/identity/src/profiles/portable/index.ts';
import {
  signCuratorList,
  signSafeSpot,
  signSafeSpotRetirement,
  verifySafeSpot,
  verifySafeSpotRetirement,
} from '../../packages/comms/src/meetups/safe/index.ts';
import {
  RECEIPT_SIGN_CONTEXT,
  verifyReceiptOffline,
  type KeyLink,
  type OfflineVerifyInput,
  type ReceiptDeviceLinkVerifierPort,
} from '../../packages/commerce/src/settlement/receipts/index.ts';
import {
  evaluateChainFinality,
  type ChainTxObservation,
} from '../../packages/commerce/src/payments/crypto/chain-verifier.ts';
import {
  canTransitionDispute,
  disputeCaseSchema,
  disputeEvidenceItemSchema,
  disputeOutcomeSchema,
  disputeSecurityEnvelopeSchema,
} from '../../packages/commerce/src/settlement/disputes/index.ts';

const SEED = 20261219;
const FIXED_NOW_ISO = '2026-12-19T00:00:00.000Z';
const FIXED_NOW_MS = Date.parse(FIXED_NOW_ISO);
const encoder = new TextEncoder();

function makeKeypair(seedByte: number, kid: string) {
  const seed = Uint8Array.from({ length: 32 }, (_, i) => (seedByte + i * 7) & 0xff);
  const publicKey = ed25519GetPublicKey(seed);
  const did = didFromPublicKey(publicKey);
  const signer: StatementSigner = {
    principal: did,
    sign: async (bytes) => ed25519Sign(bytes, seed),
    lock() {},
  };
  const handle: KeyHandle = {
    kid,
    role: 'device',
    publicKey,
    sign: (bytes) => ed25519Sign(bytes, seed),
  };
  return { seed, publicKey, did, kid, signer, handle };
}

const ROOT_KEY = makeKeypair(0x12, 'kid-fuzz-root');
const DEV_KEY = makeKeypair(0x23, 'kid-fuzz-dev');
const RELAY_KEY = makeKeypair(0x34, 'kid-fuzz-relay');
const CURATOR_KEY = makeKeypair(0x45, 'kid-fuzz-curator');
const STRANGER_KEY = makeKeypair(0x56, 'kid-fuzz-stranger');

function shuffleWithSeed<T>(items: readonly T[], swapIndexes: readonly number[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.abs(swapIndexes[i % Math.max(1, swapIndexes.length)] ?? 0) % (i + 1);
    const tmp = out[i]!;
    out[i] = out[j]!;
    out[j] = tmp;
  }
  return out;
}

describe('Phase 5 light fuzz: recently audited modules', () => {
  it('comms messaging: guards reject garbage, sort is permutation-invariant, chain never throws, expiry monotonic', () => {
    const emptyState: MailboxPutState = {
      storedCount: 0,
      storedBytes: 0,
      maxMailboxBytes: 1024 * 1024,
      unknownStoredCount: 0,
      unknownStoredBytes: 0,
      unknownPutsToday: 0,
      seenDigests: new Set(),
      seenNonces: new Map(),
    };

    fc.assert(
      fc.property(fc.anything(), (input) => {
        const res = validateSealedWrapper(input, { targetMailboxId: 'mbox-1' });
        expect(typeof res.ok).toBe('boolean');
        if (res.ok) {
          expect(res.value.wrapper.mailboxId).toBe('mbox-1');
          expect(res.value.wrapper.size % 256).toBe(0);
        }
      }),
      { numRuns: 1000, seed: SEED },
    );

    fc.assert(
      fc.property(
        fc.record({
          keyid: fc.string({ maxLength: 32 }),
          nonce: fc.string({ maxLength: 32 }),
          requestCreatedAtMs: fc.oneof(fc.double(), fc.constant(Number.NaN), fc.constant(Number.POSITIVE_INFINITY), fc.integer()),
          nowMs: fc.oneof(fc.double(), fc.constant(Number.NaN), fc.constant(Number.NEGATIVE_INFINITY), fc.integer()),
          digest: fc.string({ maxLength: 64 }),
          size: fc.oneof(fc.double(), fc.constant(Number.NaN), fc.integer({ min: -100, max: 2_000_000 })),
          senderClass: fc.constantFrom('contact' as const, 'unknown' as const),
        }),
        (req) => {
          const res = validateMailboxPutGuard(emptyState, req);
          expect(typeof res.ok).toBe('boolean');
          if (!Number.isFinite(req.nowMs) || !Number.isFinite(req.requestCreatedAtMs) || !Number.isFinite(req.size) || req.size < 0) {
            expect(res.ok).toBe(false);
          }
        },
      ),
      { numRuns: 1000, seed: SEED + 1 },
    );

    const msgArb = fc.record({
      createdAtClaim: fc.oneof(
        fc.integer({ min: Date.UTC(2020, 0, 1), max: Date.UTC(2030, 0, 1) }).map((ms) => new Date(ms).toISOString()),
        fc.constantFrom('not-a-date', '', '2026-99-99T00:00:00.000Z'),
      ),
      senderDeviceId: fc.constantFrom('dev-a', 'dev-b', 'dev-c'),
      seq: fc.integer({ min: 1, max: 20 }),
    });
    fc.assert(
      fc.property(
        fc.uniqueArray(msgArb, {
          maxLength: 20,
          selector: (m) => `${m.createdAtClaim}\0${m.senderDeviceId}\0${m.seq}`,
        }),
        fc.array(fc.nat(100), { minLength: 1, maxLength: 20 }),
        (msgs, swaps) => {
          const sorted1 = sortMessagesForDisplay(msgs);
          const sorted2 = sortMessagesForDisplay(shuffleWithSeed(msgs, swaps));
          expect(sorted2).toEqual(sorted1);
        },
      ),
      { numRuns: 1000, seed: SEED + 2 },
    );

    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            threadId: fc.constantFrom('t1', 't2'),
            senderDeviceId: fc.constantFrom('d1', 'd2'),
            seq: fc.oneof(fc.integer({ min: -2, max: 10 }), fc.constant(Number.NaN)),
            cid: fc.constantFrom('c1', 'c2', 'c3'),
            prev: fc.option(fc.constantFrom('c1', 'c2', 'c3'), { nil: null }),
          }),
          { maxLength: 10 },
        ),
        fc.record({
          threadId: fc.constantFrom('t1', 't2'),
          senderDeviceId: fc.constantFrom('d1', 'd2'),
          seq: fc.oneof(fc.integer({ min: -2, max: 10 }), fc.constant(Number.NaN)),
          cid: fc.constantFrom('c1', 'c2', 'c3'),
          prev: fc.option(fc.constantFrom('c1', 'c2', 'c3'), { nil: null }),
        }),
        (existing, incoming) => {
          const outcome = checkDeviceChain(existing, incoming);
          expect(['ok', 'duplicate', 'fork', 'gap']).toContain(outcome);
        },
      ),
      { numRuns: 1000, seed: SEED + 3 },
    );

    fc.assert(
      fc.property(
        fc.integer({ min: Date.UTC(2020, 0, 1), max: Date.UTC(2030, 0, 1) }),
        fc.integer({ min: Date.UTC(2020, 0, 1), max: Date.UTC(2030, 0, 1) }),
        fc.nat(86_400_000 * 30),
        (expMs, t1, delta) => {
          const iso = new Date(expMs).toISOString();
          if (isEnvelopeExpired(iso, t1)) {
            expect(isEnvelopeExpired(iso, t1 + delta)).toBe(true);
          }
        },
      ),
      { numRuns: 1000, seed: SEED + 4 },
    );
  });

  it('identity portable: verifyPortableDoc rejects garbage and mutations; clampRevokesEffectiveAt stays in bounds', () => {
    const linkNonce = encodeBase64url(Uint8Array.from({ length: 16 }, (_, i) => i + 1));
    const devPubB64 = encodeBase64url(DEV_KEY.publicKey);
    const possessionSig = encodeBase64url(
      ed25519Sign(deviceLinkSigningBytes(ROOT_KEY.did, devPubB64, linkNonce), DEV_KEY.seed),
    );
    const entry: DeviceKeyEntry = {
      publicKey: devPubB64,
      linkNonce,
      possessionSig,
      addedAt: FIXED_NOW_ISO,
      status: 'active',
    };
    const payload: PortableDocPayload = {
      pseudonym: 'fuzz-user',
      deviceKeys: [entry],
      revokedKeyHashes: [],
      relays: ['https://relay.example'],
      issuedAt: FIXED_NOW_ISO,
      expiresAt: new Date(FIXED_NOW_MS + EXPIRY_MS).toISOString(),
    };
    const validDoc = signPortableDoc({
      authorDid: ROOT_KEY.did,
      sign: (b) => ed25519Sign(b, ROOT_KEY.seed),
      createdAt: FIXED_NOW_ISO,
      seq: 1,
      prev: null,
      payload,
    });
    expect(verifyPortableDoc(validDoc, { now: FIXED_NOW_MS }).ok).toBe(true);

    fc.assert(
      fc.property(fc.anything(), (input) => {
        const res = verifyPortableDoc(input, { now: FIXED_NOW_MS });
        expect(res.ok).toBe(false);
      }),
      { numRuns: 1000, seed: SEED + 10 },
    );

    fc.assert(
      fc.property(
        fc.constantFrom('seq', 'sig', 'cid', 'author', 'expiresAt', 'relay', 'dupDevice'),
        fc.string({ minLength: 1, maxLength: 16 }),
        (field, noise) => {
          const mutated: Record<string, unknown> = structuredClone(validDoc) as unknown as Record<string, unknown>;
          const p = mutated['payload'] as Record<string, unknown>;
          if (field === 'seq') mutated['seq'] = 2;
          else if (field === 'sig') mutated['sig'] = validDoc.sig.slice(0, -1) + (validDoc.sig.endsWith('A') ? 'B' : 'A');
          else if (field === 'cid') mutated['cid'] = `sha256-${'A'.repeat(43)}`;
          else if (field === 'author') mutated['author'] = STRANGER_KEY.did;
          else if (field === 'expiresAt') p['expiresAt'] = new Date(FIXED_NOW_MS + EXPIRY_MS + 1000).toISOString();
          else if (field === 'relay') p['relays'] = [`http://insecure.example/${noise}`];
          else if (field === 'dupDevice') p['deviceKeys'] = [entry, entry];
          expect(verifyPortableDoc(mutated, { now: FIXED_NOW_MS }).ok).toBe(false);
        },
      ),
      { numRuns: 300, seed: SEED + 11 },
    );

    fc.assert(
      fc.property(
        fc.integer({ min: Date.UTC(2020, 0, 1), max: Date.UTC(2030, 0, 1) }),
        fc.integer({ min: Date.UTC(2020, 0, 1), max: Date.UTC(2030, 0, 1) }),
        (claimedMs, evidenceMs) => {
          const res = clampRevokesEffectiveAt(new Date(claimedMs).toISOString(), new Date(evidenceMs).toISOString());
          const outMs = Date.parse(res.effectiveRevokedAt);
          expect(outMs).toBeGreaterThanOrEqual(evidenceMs - REVOCATION_CLAMP_MS);
          expect(outMs).toBeLessThanOrEqual(evidenceMs);
          if (!res.clamped) {
            expect(outMs).toBe(claimedMs);
          }
        },
      ),
      { numRuns: 1000, seed: SEED + 12 },
    );
  });

  it('comms safe meetups: verifySafeSpot and verifySafeSpotRetirement reject garbage and tampered copies', async () => {
    const spotId = '0192f3a0-0000-7000-8000-000000000099' as Parameters<typeof signSafeSpot>[1]['spotId'];
    const curatorList = await signCuratorList(RELAY_KEY.signer, {
      relayId: 'relay.example',
      version: 1,
      curators: [{ curatorDid: CURATOR_KEY.did, label: 'Curator', addedAt: FIXED_NOW_ISO }],
      issuedAt: FIXED_NOW_ISO,
    });
    const validSpot = await signSafeSpot(CURATOR_KEY.signer, {
      spotId,
      l2Cell: 'u33dc',
      name: 'Central Public Library',
      kind: 'library',
      accessNote: 'Main lobby',
      hours: [{ dayOfWeek: 1, open: '09:00', close: '17:00' }],
      venueTz: 'UTC',
      curatorDid: CURATOR_KEY.did,
      hostRelayId: 'relay.example',
      version: 1,
      issuedAt: FIXED_NOW_ISO,
    });
    const validRetire = await signSafeSpotRetirement(CURATOR_KEY.signer, {
      spotId,
      hostRelayId: 'relay.example',
      reason: 'closed',
      issuedAt: FIXED_NOW_ISO,
    });
    expect((await verifySafeSpot(validSpot, curatorList)).ok).toBe(true);
    expect(
      (await verifySafeSpotRetirement(validRetire, { curatorDid: CURATOR_KEY.did, relayDid: RELAY_KEY.did, expectedSpotId: spotId, expectedHostRelayId: 'relay.example' })).ok,
    ).toBe(true);

    await fc.assert(
      fc.asyncProperty(fc.anything(), async (input) => {
        expect((await verifySafeSpot(input, curatorList)).ok).toBe(false);
        expect((await verifySafeSpotRetirement(input, { curatorDid: CURATOR_KEY.did, relayDid: RELAY_KEY.did })).ok).toBe(false);
      }),
      { numRuns: 300, seed: SEED + 20 },
    );

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('sig', 'cid', 'cell', 'name', 'hostRelayId', 'author'),
        async (field) => {
          const mutated = structuredClone(validSpot) as Record<string, unknown>;
          const p = mutated['payload'] as Record<string, unknown>;
          if (field === 'sig') mutated['sig'] = validSpot.sig.slice(0, -1) + (validSpot.sig.endsWith('A') ? 'B' : 'A');
          else if (field === 'cid') mutated['cid'] = `sha256-${'A'.repeat(43)}`;
          else if (field === 'cell') p['l2Cell'] = 'u33dc12';
          else if (field === 'name') p['name'] = '123 Main Street';
          else if (field === 'hostRelayId') p['hostRelayId'] = 'evil.example';
          else if (field === 'author') mutated['author'] = STRANGER_KEY.did;
          expect((await verifySafeSpot(mutated, curatorList)).ok).toBe(false);
        },
      ),
      { numRuns: 300, seed: SEED + 21 },
    );
  });

  it('commerce receipts: verifyReceiptOffline rejects tampered envelopes and payloads', async () => {
    const stmt = {
      claimCid: `sha256-${'D'.repeat(43)}`,
      dealId: '0192f3a1-0000-7000-8000-000000000001',
      contextCid: `sha256-${'C'.repeat(43)}`,
      amount: { amount: '4500', currency: 'EUR' },
      method: 'cash' as const,
    };
    const linkBody = {
      type: 'classrup.identity.device_link/v1',
      principalDid: ROOT_KEY.did,
      deviceKid: DEV_KEY.kid,
      devicePublicKey: encodeBase64url(DEV_KEY.publicKey),
      issuedAt: '2026-11-01T00:00:00.000Z',
    };
    const linkBytes = encoder.encode(jcs(linkBody));
    const keyLink: KeyLink = {
      deviceLinkCids: [`sha256-${sha256Base64url(linkBytes)}`],
      chain: [{ ...linkBody, cid: `sha256-${sha256Base64url(linkBytes)}`, sig: encodeBase64url(ed25519Sign(linkBytes, ROOT_KEY.seed)) }],
    };
    const deviceLinkVerifier: ReceiptDeviceLinkVerifierPort = {
      verifyLink({ signerId, signingKeyId }) {
        if (signerId === ROOT_KEY.did && signingKeyId === DEV_KEY.kid) {
          return { verified: true, publicKey: DEV_KEY.publicKey };
        }
        return { verified: false };
      },
    };
    const envelope = unwrap(
      await securitySign(RECEIPT_SIGN_CONTEXT, stmt, DEV_KEY.handle, { inline: true, signedAt: FIXED_NOW_ISO }),
    );
    const validInput: OfflineVerifyInput = {
      envelope: envelope as OfflineVerifyInput['envelope'],
      payload: stmt,
      statementType: 'payer_asserts_paid',
      signerId: ROOT_KEY.did,
      signingKeyId: DEV_KEY.kid,
      keyLink,
      signerRole: 'payer',
      receivedAt: FIXED_NOW_ISO,
    };
    const validOut = await verifyReceiptOffline(validInput, {
      deviceLinkVerifier,
      nowMs: FIXED_NOW_MS,
    });
    expect(validOut.accepted).toBe(true);

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('sig', 'kid', 'amount', 'currency', 'signingKeyId'),
        fc.string({ minLength: 1, maxLength: 12 }),
        async (field, noise) => {
          const mutated: OfflineVerifyInput = structuredClone(validInput);
          const envMut = mutated.envelope as unknown as Record<string, unknown>;
          const payloadMut = structuredClone(stmt) as Record<string, unknown>;
          if (field === 'sig') {
            const sig = String(envMut['sig']);
            envMut['sig'] = sig.slice(0, -1) + (sig.endsWith('A') ? 'B' : 'A');
          } else if (field === 'kid') {
            envMut['kid'] = `${DEV_KEY.kid}-${noise}`;
          } else if (field === 'amount') {
            payloadMut['amount'] = { amount: '4501', currency: 'EUR' };
          } else if (field === 'currency') {
            payloadMut['amount'] = { amount: '4500', currency: 'USD' };
          } else if (field === 'signingKeyId') {
            (mutated as unknown as Record<string, unknown>)['signingKeyId'] = STRANGER_KEY.kid;
          }
          const out = await verifyReceiptOffline(
            { ...mutated, payload: payloadMut },
            { deviceLinkVerifier, nowMs: FIXED_NOW_MS },
          );
          expect(out.accepted).toBe(false);
          expect(out.result).toBe('invalid');
        },
      ),
      { numRuns: 300, seed: SEED + 30 },
    );
  });

  it('commerce chain-verifier: rejects non-decimal expectedAmount and never throws on arbitrary tx records', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 40 }).filter((s) => !/^\d+$/.test(s)), (badAmount) => {
        const res = evaluateChainFinality({
          chainId: 'bitcoin-mainnet',
          expectedAddress: 'bc1qexample',
          expectedAmount: badAmount,
          expectedAsset: 'BTC',
          verifierConfigured: true,
          tip: { height: 100, hash: '00aa' },
          tx: { found: true, toAddress: 'bc1qexample', amount: '100', asset: 'BTC', blockHeight: 90, blockHash: '00bb' },
        });
        expect(res.status).toBe('failed');
      }),
      { numRuns: 1000, seed: SEED + 40 },
    );

    fc.assert(
      fc.property(
        fc.constantFrom('bitcoin-mainnet', 'ethereum-mainnet', 'unknown-chain'),
        fc.record({
          found: fc.boolean(),
          toAddress: fc.option(fc.string({ maxLength: 48 }), { nil: undefined }),
          amount: fc.option(fc.string({ maxLength: 40 }), { nil: undefined }),
          asset: fc.option(fc.string({ maxLength: 16 }), { nil: undefined }),
          contract: fc.option(fc.string({ maxLength: 48 }), { nil: undefined }),
          blockHeight: fc.option(fc.oneof(fc.integer(), fc.double(), fc.constant(Number.NaN)), { nil: undefined }),
          blockHash: fc.option(fc.string({ maxLength: 64 }), { nil: undefined }),
          reverted: fc.option(fc.boolean(), { nil: undefined }),
        }),
        (chainId, tx) => {
          const res = evaluateChainFinality({
            chainId,
            expectedAddress: '0xAbCdEf',
            expectedAmount: '1000',
            expectedAsset: 'ETH',
            verifierConfigured: true,
            tip: { height: 200, hash: '0x01' },
            finalizedCheckpoint: { height: 180, hash: '0x02' },
            tx: tx as ChainTxObservation,
          });
          expect(['claimed', 'pending_confirmation', 'confirmed', 'final', 'failed']).toContain(res.status);
        },
      ),
      { numRuns: 1000, seed: SEED + 41 },
    );
  });

  it('commerce disputes: schemas never throw on arbitrary input and transitions return booleans', () => {
    fc.assert(
      fc.property(fc.anything(), (input) => {
        expect(typeof disputeCaseSchema.safeParse(input).success).toBe('boolean');
        expect(typeof disputeEvidenceItemSchema.safeParse(input).success).toBe('boolean');
        expect(typeof disputeOutcomeSchema.safeParse(input).success).toBe('boolean');
        expect(typeof disputeSecurityEnvelopeSchema.safeParse(input).success).toBe('boolean');
      }),
      { numRuns: 1000, seed: SEED + 50 },
    );

    const statuses = ['opened', 'evidence', 'mediation', 'outcome_proposed', 'resolved', 'withdrawn'] as const;
    fc.assert(
      fc.property(fc.constantFrom(...statuses), fc.constantFrom(...statuses), (from, to) => {
        expect(typeof canTransitionDispute(from, to)).toBe('boolean');
      }),
      { numRuns: 1000, seed: SEED + 51 },
    );
  });
});
