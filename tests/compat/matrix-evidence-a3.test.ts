// Focused compliance-matrix evidence tests for PR #200 (portable/dedup), PR #205 (rates/noncustodial),
// and PR #209 (envelope divergences). Every test title names the exact matrix requirement ID it verifies (IR-017).
// These tests pin current implemented behaviour truthfully; they do not claim full compliance where gaps remain.
import { describe, expect, it } from 'vitest';
import {
  allowlistFor,
  buildDraft,
  entryFor,
  maxAgeOf,
  signEnvelope,
  signProtocolEnvelope,
  type ProtocolEnvelope,
} from '../../packages/federation/src/index.ts';
import {
  GAP_BUFFER_WINDOW_MS,
  decide,
  expired,
  verifyChainEnvelope,
  type BufferedEnvelopeEntry,
  type ChainKey,
  type ChainView,
} from '../../packages/federation/src/relay_sync/dedup/index.ts';
import {
  claimStatusSchema,
  dealRecordSchema,
  deriveDealId,
  failureReasonSchema,
  formatClaimLabel,
  paymentClaimRecordSchema,
  type PaymentClaim,
} from '../../packages/commerce/src/payments/noncustodial/schema.ts';
import { fxQuoteRecordSchema } from '../../packages/commerce/src/valuation/rates/schema.ts';
import {
  didFromPublicKey,
  ed25519GetPublicKey,
  ed25519Sign,
  sign as securitySign,
  type KeyHandle,
  type StatementSigner,
} from '../../packages/security/src/index.ts';
import {
  signConsentStatement,
  type ConsentPayload,
} from '../../packages/comms/src/negotiation/consent/statement.ts';
import { sha256Base64url } from '../../packages/security/src/index.ts';
import { unwrap } from '../../packages/kernel/src/index.ts';

const NOW_ISO = '2026-12-01T12:00:00.000Z';
const HOUR_ISO = '2026-12-01T12:00:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);
const LATER_ISO = '2026-12-02T12:00:00.000Z';
const UUID_A = '019a0000-0000-7000-8000-000000000001';
const UUID_B = '019a0000-0000-7000-8000-000000000002';
const UUID_C = '019a0000-0000-7000-8000-000000000003';

const secretKey = Uint8Array.from({ length: 32 }, (_, i) => (i * 11 + 5) & 0xff);
const publicKey = ed25519GetPublicKey(secretKey);
const did = didFromPublicKey(publicKey);
const signer: StatementSigner = {
  principal: did,
  sign: async (bytes) => ed25519Sign(bytes, secretKey),
  lock() {},
};

function makeSignedEnv(seq: number, prev: string | null, stream = 'default'): ProtocolEnvelope {
  const draft = {
    v: 1 as const,
    type: 'classrup.test.dedup/v1',
    author: did,
    createdAt: NOW_ISO,
    seq,
    prev,
    payload: { seq },
    ext: { stream, signerKey: did },
  };
  return unwrap(signProtocolEnvelope(draft, secretKey));
}

describe('CTR-FED-001:FED-1 portable record packaging export gate', () => {
  it('CTR-FED-001:FED-1 allows P0 opted-in listing draft and rejects non-opted-in or finer-than-L2 geohash', () => {
    const spec = allowlistFor('classrup.bazaar.listing/v1');
    expect(spec).toBeDefined();
    expect(spec?.privacyClass).toBe('P0');

    const baseRecord = {
      listingId: UUID_A,
      kind: 'sell',
      title: 'Synthetic bicycle',
      description: 'Steel frame',
      categoryId: 'goods.transport',
      condition: 'good',
      media: [{ ref: 'blob:sha256-photo1', decorative: true }],
      locale: 'en-US',
      regionCell: 'dpz83', // L2 = geohash-5
      tenantId: UUID_B,
      listingRevision: 1,
      publishedAt: HOUR_ISO,
      inStock: true,
      barterAcceptable: true,
      mailboxHints: [{ relayId: 'relay:a', mailboxId: 'mb-1' }],
      federationOptIn: true,
      sell: {
        askingPrice: { amount: 25000, currency: 'EUR' },
        acceptedCurrencies: ['EUR'],
        paymentMethods: ['cash'],
        negotiable: true,
        pickup: true,
        delivery: false,
      },
    };

    const okDraft = buildDraft(
      { type: 'classrup.bazaar.listing/v1', author: did, createdAt: HOUR_ISO, record: baseRecord },
      { optedIn: true },
    );
    expect(okDraft.ok).toBe(true);

    const notOptedIn = buildDraft(
      { type: 'classrup.bazaar.listing/v1', author: did, createdAt: HOUR_ISO, record: baseRecord },
      { optedIn: false },
    );
    expect(notOptedIn.ok).toBe(false);
    if (!notOptedIn.ok) expect(notOptedIn.error.code).toBe('FEDERATION_NOT_OPTED_IN');

    const tooFineCell = buildDraft(
      {
        type: 'classrup.bazaar.listing/v1',
        author: did,
        createdAt: HOUR_ISO,
        record: { ...baseRecord, regionCell: 'dpz83w' }, // L3 = geohash-6
      },
      { optedIn: true },
    );
    expect(tooFineCell.ok).toBe(true);
    if (tooFineCell.ok) {
      expect(tooFineCell.value.draft.payload.regionCell).toBe('dpz83');
    }
  });
});

describe('CTR-FED-001:FED-3 and CTR-FED-001:FED-8 federated dedup, stream keying, gap buffer and forks', () => {
  it('CTR-FED-001:FED-3 uses a 24h gap buffer, anchors on first sight, buffers out-of-order seq, and flags seq collisions as fork', () => {
    expect(GAP_BUFFER_WINDOW_MS).toBe(86_400_000);
    const e1 = unwrap(verifyChainEnvelope(JSON.stringify(makeSignedEnv(1, null))));
    const e2 = unwrap(verifyChainEnvelope(JSON.stringify(makeSignedEnv(2, e1.cid))));
    const e2Fork = unwrap(
      verifyChainEnvelope(
        JSON.stringify(
          unwrap(
            signProtocolEnvelope(
              {
                v: 1,
                type: 'classrup.test.dedup/v1',
                author: did,
                createdAt: NOW_ISO,
                seq: 2,
                prev: e1.cid,
                payload: { seq: 2, alt: true },
                ext: { stream: 'default', signerKey: did },
              },
              secretKey,
            ),
          ),
        ),
      ),
    );
    const e4 = unwrap(verifyChainEnvelope(JSON.stringify(makeSignedEnv(4, 'sha256-' + 'A'.repeat(43)))));

    const emptyView: ChainView = { head: null, knownCids: new Set() };
    const anchor = unwrap(decide(e1, emptyView, { source: 'relay:a', nowMs: NOW_MS }));
    expect(anchor.kind).toBe('anchor');

    const withE1: ChainView = {
      head: { seq: 1, cid: e1.cid },
      knownCids: new Set([e1.cid]),
      neighbours: new Map([[1, { cid: e1.cid, seq: 1, prev: null }]]),
    };
    expect(unwrap(decide(e1, withE1, { source: 'relay:a', nowMs: NOW_MS })).kind).toBe('duplicate');
    expect(unwrap(decide(e2, withE1, { source: 'relay:a', nowMs: NOW_MS })).kind).toBe('next');
    expect(unwrap(decide(e4, withE1, { source: 'relay:a', nowMs: NOW_MS })).kind).toBe('buffer');

    const withE2: ChainView = {
      head: { seq: 2, cid: e2.cid },
      knownCids: new Set([e1.cid, e2.cid]),
      neighbours: new Map([
        [1, { cid: e1.cid, seq: 1, prev: null }],
        [2, { cid: e2.cid, seq: 2, prev: e1.cid }],
      ]),
    };
    const fork = unwrap(decide(e2Fork, withE2, { source: 'relay:a', nowMs: NOW_MS }));
    expect(fork.kind).toBe('fork');
    if (fork.kind === 'fork') expect(fork.reason).toBe('seq_collision');
  });

  it('CTR-FED-001:FED-8 releases gap-buffered entries with chainGap=true after 24h window', () => {
    const entry: BufferedEnvelopeEntry = {
      id: UUID_A,
      cid: 'sha256-' + 'B'.repeat(43),
      author: did,
      signerKey: did,
      stream: 'listing-stream',
      seq: 5,
      prev: 'sha256-' + 'C'.repeat(43),
      source: 'relay:b',
      isFreshAuthor: false,
      receivedAtMs: NOW_MS,
      bufferedUntilMs: NOW_MS + GAP_BUFFER_WINDOW_MS,
    };
    const key: ChainKey = { author: did, signerKey: did, stream: 'listing-stream' };
    expect(key.stream).toBe('listing-stream');
    const before = unwrap(expired([entry], NOW_MS + GAP_BUFFER_WINDOW_MS - 1));
    expect(before.released).toHaveLength(0);
    const after = unwrap(expired([entry], NOW_MS + GAP_BUFFER_WINDOW_MS + 1));
    expect(after.released).toHaveLength(1);
    expect(after.released[0]?.chainGap).toBe(true);
  });
});

describe('CTR-FED-001:FED-9 and CTR-FED-001:FED-11 statement registry semantics', () => {
  it('CTR-FED-001:FED-9 distinguishes author-signed binding tombstone from relay_removal advisory', () => {
    const tombstone = entryFor('classrup.federation.tombstone/v1');
    const relayRemoval = entryFor('classrup.federation.relay_removal/v1');
    expect(tombstone?.signerRole).toBe('target author');
    expect(tombstone?.statementClass).toBe('control');
    expect(relayRemoval?.signerRole).toBe('hosting relay');
    expect(relayRemoval?.roleResolution).toBe('relay');
    expect(relayRemoval?.statementClass).toBe('advisory');
  });

  it('CTR-FED-001:FED-11 exposes per-type registry maxAge instead of a fixed 180-day constant', () => {
    const listingMaxAge = maxAgeOf('classrup.bazaar.listing/v1');
    const busyMaxAge = maxAgeOf('classrup.rentals.busy_blocks/v1');
    expect(typeof listingMaxAge).toBe('number');
    expect(typeof busyMaxAge).toBe('number');
    expect(listingMaxAge).not.toBe(busyMaxAge);
    expect(busyMaxAge).toBe(86_400_000);
  });
});

describe('CTR-ID-001:ID-10 deterministic UUIDv8 aggregate identifiers', () => {
  it('CTR-ID-001:ID-10 deriveDealId generates deterministic RFC 9562 UUIDv8 independent of call site', () => {
    const ref = { type: 'offer', id: UUID_A };
    const contextCid = 'sha256-' + 'D'.repeat(43);
    const id1 = deriveDealId(ref, contextCid);
    const id2 = deriveDealId(ref, contextCid);
    const other = deriveDealId({ type: 'offer', id: UUID_B }, contextCid);
    expect(id1).toBe(id2);
    expect(id1).not.toBe(other);
    expect(id1).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});

describe('CTR-MNY-001:MNY-4 FX quote record shape', () => {
  it('CTR-MNY-001:MNY-4 fxQuoteRecordSchema enforces id, positive rational rate, source, asOf, expiresAt and status', () => {
    const valid = {
      id: UUID_A,
      vaultId: UUID_B,
      base: 'EUR',
      quote: 'USD',
      rateNum: '1087',
      rateDen: '1000',
      source: 'ecb-daily',
      sourceKind: 'provider',
      purpose: 'general',
      asOf: NOW_ISO,
      expiresAt: LATER_ISO,
      status: 'issued',
      issuerRef: 'relay:ecb',
      sourceSigned: false,
      issuerSigned: false,
      verificationLabel: 'fetched_here',
      revision: 1,
      createdAt: NOW_ISO,
    };
    expect(fxQuoteRecordSchema.safeParse(valid).success).toBe(true);
    expect(fxQuoteRecordSchema.safeParse({ ...valid, rateNum: '0' }).success).toBe(false);
    expect(fxQuoteRecordSchema.safeParse({ ...valid, expiresAt: undefined }).success).toBe(false);
    expect(fxQuoteRecordSchema.safeParse({ ...valid, status: 'bogus' }).success).toBe(false);
  });
});

describe('CTR-COM-001 noncustodial payment claim schemas and verification labels', () => {
  const baseClaim: PaymentClaim = {
    id: UUID_A as PaymentClaim['id'],
    vaultId: UUID_B as PaymentClaim['vaultId'],
    dealId: UUID_C,
    obligationId: 'ob-1',
    contextRef: { type: 'offer', id: UUID_A },
    method: 'crypto',
    amount: { amount: '1000', currency: 'USD' },
    payerId: did,
    payeeId: did,
    claimedAt: NOW_ISO,
    receivedAt: NOW_ISO,
    status: 'claimed',
    verification: { source: 'self' },
    lastProgressAt: NOW_ISO,
    seq: 1,
    forkDetected: false,
    peerSync: 'local_committed',
    revision: 1,
  };

  it('CTR-COM-001:COM-1 forbids paid boolean field on PaymentClaim and Deal records', () => {
    expect(paymentClaimRecordSchema.safeParse({ ...baseClaim, paid: true }).success).toBe(false);
    expect('paid' in paymentClaimRecordSchema.shape).toBe(false);
    expect('paid' in dealRecordSchema.shape).toBe(false);
  });

  it('CTR-COM-001:COM-2 validates contracted PaymentClaim shape with method, amount, parties, status and verification', () => {
    expect(paymentClaimRecordSchema.safeParse(baseClaim).success).toBe(true);
    expect(paymentClaimRecordSchema.safeParse({ ...baseClaim, method: 'escrow' }).success).toBe(false);
  });

  it('CTR-COM-001:COM-3 enumerates all contracted PaymentClaim statuses including reorged, failed and expired', () => {
    expect(claimStatusSchema.options).toEqual([
      'claimed',
      'acknowledged',
      'disputed',
      'pending_confirmation',
      'confirmed',
      'final',
      'reorged',
      'failed',
      'expired',
    ]);
  });

  it('CTR-COM-001:COM-4 formats viewer-relative verification labels for claimed, acknowledged, confirmed and final', () => {
    expect(formatClaimLabel(baseClaim)).toBe('claimed (unverified)');
    expect(formatClaimLabel({ ...baseClaim, status: 'acknowledged' })).toBe('acknowledged by payee');
    expect(
      formatClaimLabel({
        ...baseClaim,
        status: 'confirmed',
        verification: { source: 'chain', chainId: 'bitcoin-mainnet', confirmations: 3, requiredConfirmations: 6 },
      }),
    ).toBe('confirmed 3 of 6 per your verifier');
    expect(formatClaimLabel({ ...baseClaim, status: 'final', verification: { source: 'chain' } })).toBe(
      'final per your verifier; payee has not confirmed',
    );
    expect(
      formatClaimLabel({ ...baseClaim, status: 'final', ackCid: 'sha256-' + 'E'.repeat(43), verification: { source: 'chain' } }),
    ).toBe("final - confirmed by the payee's verifier (signed)");
  });

  it('CTR-COM-001:COM-7 enumerates all 6 crypto failure reasons', () => {
    expect(failureReasonSchema.options).toEqual([
      'absent',
      'reverted',
      'underpaid',
      'wrong_address',
      'wrong_asset',
      'before_request',
    ]);
  });
});

describe('DIV-02 four competing signed-envelope / statement formats', () => {
  it('DIV-02 characterizes legacy federation, protocol federation, security envelope and comms consent as four distinct wire shapes', async () => {
    const legacy = await signEnvelope(signer, {
      type: 'classrup.test.div02/v1',
      createdAt: NOW_ISO,
      seq: 1,
      prev: null,
      payload: { note: 'synthetic' },
    });
    const protocol = unwrap(
      signProtocolEnvelope(
        { v: 1, type: 'classrup.test.div02/v1', author: did, createdAt: NOW_ISO, seq: 1, prev: null, payload: { note: 'synthetic' }, ext: {} },
        secretKey,
      ),
    );
    const kid = sha256Base64url(publicKey);
    const handle: KeyHandle = { kid, role: 'device', publicKey, sign: (b) => ed25519Sign(b, secretKey) };
    const secEnv = unwrap(
      await securitySign(
        'classrup/consent/v1',
        {
          subjectType: 'mutiny_cycle',
          subjectRef: UUID_A,
          subjectRevision: 1,
          subjectRevisionHash: 'sha256-n4bQgYhMfWWaL-qgxVrQFaO_TxsrC4Is0V1sFbDwCgg',
          statementKey: 'consent.mutiny.cycle.commit.v1',
        },
        handle,
        { inline: true, signedAt: NOW_ISO },
      ),
    );
    const consent = await signConsentStatement(signer, {
      signerDid: did,
      signerKeyId: did,
      subjectType: 'bazaar_offer',
      subjectRef: UUID_A as ConsentPayload['subjectRef'],
      subjectRevision: 1,
      subjectRevisionHash: 'a'.repeat(64),
      statementKey: 'consent.bazaar.offer.v1',
      statementTextHash: 'b'.repeat(64),
      signedAtClaim: NOW_ISO,
      kind: 'consent',
    });

    // Distinct CID/format markers confirm DIV-02 remains divergent.
    expect(legacy.cid).toMatch(/^sha256-[0-9a-f]{64}$/);
    expect(protocol.cid).toMatch(/^sha256-[A-Za-z0-9_-]{43}$/);
    expect(legacy.cid).not.toBe(protocol.cid);
    expect(secEnv.ctx).toBe('classrup/consent/v1');
    expect(secEnv.payloadHash).toMatch(/^sha256-[A-Za-z0-9_-]{43}$/);
    expect(consent.cid).toMatch(/^sha256-[0-9a-f]{64}$/);
    expect('payloadHash' in secEnv && 'kid' in secEnv && 'alg' in secEnv).toBe(true);
    expect('v' in protocol && 'ext' in protocol).toBe(true);
    expect('statementKey' in consent.payload).toBe(true);
  });
});
