import { describe, expect, it } from 'vitest';
import { createTestKernel } from '@classrup/kernel/testing';
import {
  didFromPublicKey,
  ed25519GetPublicKey,
  ed25519Sign,
  encodeBase64url,
  jcs,
  type StatementSigner,
} from '@classrup/security';
import * as commsApi from '../../index.ts';
import {
  DEFAULT_MAX_ENVELOPE_BYTES,
  MAILBOX_TTL_MS,
  MAX_CHAT_WRAPPER_BYTES,
  MAX_CIPHERTEXT_BYTES,
  MAX_PLAINTEXT_BYTES,
  MESSAGE_RECEIPT_TYPE,
  MESSAGE_TYPE,
  checkDeviceChain,
  computeKeyCommitment,
  deriveMessageSyncState,
  expiresAtFor,
  isEnvelopeExpired,
  signMessageEnvelope,
  signMessageReceipt,
  sortMessagesForDisplay,
  validateMailboxPutGuard,
  validateSealedWrapper,
  verifyKeyCommitment,
  verifyMessageEnvelope,
  verifyMessageReceipt,
  type MessageDeliveryRow,
  type MessageEnvelopeUnsigned,
} from './index.ts';

function makeSigner(seedByte: number): StatementSigner {
  const seed = new Uint8Array(32).fill(seedByte);
  const pub = ed25519GetPublicKey(seed);
  const principal = didFromPublicKey(pub);
  return {
    principal,
    sign: async bytes => ed25519Sign(bytes, seed),
    lock() {},
  };
}

const b64 = (len: number, fill = 1) => encodeBase64url(new Uint8Array(len).fill(fill));

async function sampleUnsigned(sender: StatementSigner, overrides: Partial<MessageEnvelopeUnsigned> = {}): Promise<MessageEnvelopeUnsigned> {
  const k = createTestKernel();
  const id = overrides.id ?? k.ids.next();
  const threadId = overrides.threadId ?? k.ids.next();
  const key = new Uint8Array(32).fill(42);
  const commitment = await computeKeyCommitment(key, id);
  return {
    v: 1,
    type: MESSAGE_TYPE,
    id,
    threadId,
    senderDid: sender.principal,
    senderDeviceId: sender.principal,
    seq: 1,
    prev: null,
    alg: 'xchacha20poly1305-x25519-v1',
    nonce: b64(24, 2),
    ciphertext: b64(256, 3),
    keyCommitment: commitment,
    wrappedKeys: [
      {
        recipientDeviceId: 'device-b1',
        ephemeralPub: b64(32, 4),
        nonce: b64(24, 5),
        wrappedKey: b64(48, 6),
      },
    ],
    receiptsRequested: true,
    replyMailboxes: [{ relayId: 'relay.example', mailboxId: b64(16, 7) }],
    createdAtClaim: '2026-12-19T05:00:00.000Z',
    ...overrides,
  };
}

describe('F08.S01.M01 private messaging contracts', () => {
  it('re-exports messaging namespace from comms package root', () => {
    expect(commsApi.messaging.MESSAGE_TYPE).toBe('classrup.comms.message/v1');
    expect(commsApi.messaging.verifyMessageEnvelope).toBe(verifyMessageEnvelope);
  });

  it('signs and verifies message envelopes and rejects tampered ciphertext, bad lengths, and non-unique reply relays', async () => {
    const alice = makeSigner(1);
    const bob = makeSigner(2);
    const unsigned = await sampleUnsigned(alice);
    const env = await signMessageEnvelope(alice, unsigned);

    const verified = await verifyMessageEnvelope(env);
    expect(verified.ok).toBe(true);

    // wrappedKeys is not covered by sender sig (authenticated by AEAD + keyCommitment)
    const rewrapped = {
      ...env,
      wrappedKeys: [{ ...env.wrappedKeys[0]!, wrappedKey: b64(48, 99) }],
    };
    expect((await verifyMessageEnvelope(rewrapped)).ok).toBe(true);

    // Tampered ciphertext breaks signature/CID
    const tampered = { ...env, ciphertext: b64(256, 99) };
    expect(await verifyMessageEnvelope(tampered)).toMatchObject({
      ok: false,
      error: { code: 'COMMS_MESSAGE_SIGNATURE_INVALID' },
    });

    // Wrong signer claiming alice DID
    const forged = await signMessageEnvelope(bob, unsigned);
    expect(await verifyMessageEnvelope(forged)).toMatchObject({
      ok: false,
      error: { code: 'COMMS_MESSAGE_SIGNATURE_INVALID' },
    });

    // Ciphertext exceeding 12288 bytes -> PAYLOAD_TOO_LARGE
    const tooBig = await sampleUnsigned(alice, { ciphertext: b64(MAX_CIPHERTEXT_BYTES + 1, 3) });
    expect(await verifyMessageEnvelope({ ...tooBig, cid: env.cid, sig: env.sig })).toMatchObject({
      ok: false,
      error: { code: 'PAYLOAD_TOO_LARGE' },
    });

    // Ciphertext below 17 bytes -> VALIDATION_FAILED
    const tooSmall = await sampleUnsigned(alice, { ciphertext: b64(16, 3) });
    expect(await verifyMessageEnvelope({ ...tooSmall, cid: env.cid, sig: env.sig })).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION_FAILED' },
    });

    // Duplicate relayId in replyMailboxes -> VALIDATION_FAILED (V21)
    const dupRelay = await sampleUnsigned(alice, {
      replyMailboxes: [
        { relayId: 'relay.example', mailboxId: b64(16, 7) },
        { relayId: 'relay.example', mailboxId: b64(16, 8) },
      ],
    });
    expect(await verifyMessageEnvelope({ ...dupRelay, cid: env.cid, sig: env.sig })).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION_FAILED' },
    });

    // Wrong nonce length -> VALIDATION_FAILED (V01)
    const badNonce = await sampleUnsigned(alice, { nonce: b64(12, 2) });
    expect(await verifyMessageEnvelope({ ...badNonce, cid: env.cid, sig: env.sig })).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION_FAILED' },
    });

    expect(MAX_PLAINTEXT_BYTES).toBe(8192);
  });

  it('computes and verifies HMAC-SHA256 key commitment bound to messageId', async () => {
    const key = new Uint8Array(32).fill(7);
    const wrongKey = new Uint8Array(32).fill(8);
    const commitment = await computeKeyCommitment(key, 'msg-1');
    expect(await verifyKeyCommitment(commitment, key, 'msg-1')).toBe(true);
    expect(await verifyKeyCommitment(commitment, wrongKey, 'msg-1')).toBe(false);
    expect(await verifyKeyCommitment(commitment, key, 'msg-2')).toBe(false);
    expect(await verifyKeyCommitment(b64(32, 0), key, 'msg-1')).toBe(false);
  });

  it('validates sealed-sender wrappers (V02/V18) and rejects sender metadata leakage or unpadded sizes', () => {
    const mailboxId = b64(16, 11);
    const goodCipher = b64(512, 12);
    const okRes = validateSealedWrapper(
      {
        v: 1,
        mailboxId,
        ciphertext: goodCipher,
        size: 512,
        sentAt: '2026-12-19T05:00:00.000Z',
      },
      { targetMailboxId: mailboxId, maxEnvelopeBytes: MAX_CHAT_WRAPPER_BYTES },
    );
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.value.digest).toMatch(/^sha256-/);
    }

    // Extra senderDid field rejected (sealed sender invariant)
    expect(
      validateSealedWrapper(
        {
          v: 1,
          mailboxId,
          ciphertext: goodCipher,
          size: 512,
          sentAt: '2026-12-19T05:00:00.000Z',
          senderDid: 'did:key:z6Mk...',
        },
        { targetMailboxId: mailboxId },
      ),
    ).toMatchObject({ ok: false, error: { code: 'VALIDATION_FAILED' } });

    // Non-256-byte bucket rejected
    expect(
      validateSealedWrapper(
        { v: 1, mailboxId, ciphertext: b64(300, 12), size: 300, sentAt: '2026-12-19T05:00:00.000Z' },
        { targetMailboxId: mailboxId },
      ),
    ).toMatchObject({ ok: false, error: { code: 'VALIDATION_FAILED' } });

    // Wrong target mailboxId rejected
    expect(
      validateSealedWrapper(
        { v: 1, mailboxId, ciphertext: goodCipher, size: 512, sentAt: '2026-12-19T05:00:00.000Z' },
        { targetMailboxId: b64(16, 99) },
      ),
    ).toMatchObject({ ok: false, error: { code: 'VALIDATION_FAILED' } });

    // Oversized wrapper rejected with PAYLOAD_TOO_LARGE
    expect(
      validateSealedWrapper(
        {
          v: 1,
          mailboxId,
          ciphertext: b64(MAX_CHAT_WRAPPER_BYTES + 256, 12),
          size: MAX_CHAT_WRAPPER_BYTES + 256,
          sentAt: '2026-12-19T05:00:00.000Z',
        },
        { targetMailboxId: mailboxId, maxEnvelopeBytes: MAX_CHAT_WRAPPER_BYTES },
      ),
    ).toMatchObject({ ok: false, error: { code: 'PAYLOAD_TOO_LARGE' } });

    expect(DEFAULT_MAX_ENVELOPE_BYTES).toBe(262_144);
  });

  it('enforces mailbox put replay, clock window, dedupe, contact reserve, and expiry guards', () => {
    const now = Date.parse('2026-12-19T05:00:00.000Z');
    const baseState = {
      storedCount: 100,
      storedBytes: 10_000,
      maxMailboxBytes: 1_048_576,
      unknownStoredCount: 10,
      unknownStoredBytes: 2_000,
      unknownPutsToday: 10,
      seenDigests: new Set<string>(['sha256-dup']),
      seenNonces: new Map<string, number>([['k1\0n-old', now - 100_000]]),
    };

    // Valid put
    expect(
      validateMailboxPutGuard(baseState, {
        keyid: 'k1',
        nonce: 'n-fresh',
        requestCreatedAtMs: now - 10_000,
        nowMs: now,
        digest: 'sha256-new',
        size: 512,
        senderClass: 'unknown',
      }),
    ).toEqual({ ok: true, value: { duplicate: false } });

    // Duplicate digest returns duplicate: true
    expect(
      validateMailboxPutGuard(baseState, {
        keyid: 'k1',
        nonce: 'n-fresh',
        requestCreatedAtMs: now,
        nowMs: now,
        digest: 'sha256-dup',
        size: 512,
        senderClass: 'unknown',
      }),
    ).toEqual({ ok: true, value: { duplicate: true } });

    // Replay nonce within 600s -> UNAUTHENTICATED
    expect(
      validateMailboxPutGuard(baseState, {
        keyid: 'k1',
        nonce: 'n-old',
        requestCreatedAtMs: now,
        nowMs: now,
        digest: 'sha256-new',
        size: 512,
        senderClass: 'contact',
      }),
    ).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } });

    // Clock skew > 300s -> UNAUTHENTICATED
    expect(
      validateMailboxPutGuard(baseState, {
        keyid: 'k1',
        nonce: 'n-fresh',
        requestCreatedAtMs: now - 301_000,
        nowMs: now,
        digest: 'sha256-new',
        size: 512,
        senderClass: 'contact',
      }),
    ).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } });

    // Unknown sender hits 200/day -> RATE_LIMITED; contact still allowed
    expect(
      validateMailboxPutGuard(
        { ...baseState, unknownPutsToday: 200 },
        { keyid: 'k1', nonce: 'n-fresh', requestCreatedAtMs: now, nowMs: now, digest: 'sha256-x', size: 512, senderClass: 'unknown' },
      ),
    ).toMatchObject({ ok: false, error: { code: 'RATE_LIMITED' } });
    expect(
      validateMailboxPutGuard(
        { ...baseState, unknownPutsToday: 200 },
        { keyid: 'k1', nonce: 'n-fresh', requestCreatedAtMs: now, nowMs: now, digest: 'sha256-x', size: 512, senderClass: 'contact' },
      ),
    ).toEqual({ ok: true, value: { duplicate: false } });

    // Unknown sender hits 20% capacity reserve -> COMMS_MAILBOX_FULL; contact still allowed
    expect(
      validateMailboxPutGuard(
        { ...baseState, unknownStoredCount: 200 },
        { keyid: 'k1', nonce: 'n-fresh', requestCreatedAtMs: now, nowMs: now, digest: 'sha256-x', size: 512, senderClass: 'unknown' },
      ),
    ).toMatchObject({ ok: false, error: { code: 'COMMS_MAILBOX_FULL' } });
    expect(
      validateMailboxPutGuard(
        { ...baseState, unknownStoredCount: 200 },
        { keyid: 'k1', nonce: 'n-fresh', requestCreatedAtMs: now, nowMs: now, digest: 'sha256-x', size: 512, senderClass: 'contact' },
      ),
    ).toEqual({ ok: true, value: { duplicate: false } });

    // 30-day mailbox expiry
    const receivedAt = new Date(now).toISOString();
    const exp = expiresAtFor(receivedAt);
    expect(Date.parse(exp) - now).toBe(MAILBOX_TTL_MS);
    expect(isEnvelopeExpired(exp, now + MAILBOX_TTL_MS - 1)).toBe(false);
    expect(isEnvelopeExpired(exp, now + MAILBOX_TTL_MS)).toBe(true);
  });

  it('validates message receipts strictly against messageCid and recipient (V14)', async () => {
    const alice = makeSigner(1);
    const bob = makeSigner(2);
    const env = await signMessageEnvelope(alice, await sampleUnsigned(alice));

    const receipt = await signMessageReceipt(bob, {
      messageId: env.id,
      messageCid: env.cid,
      recipientDid: bob.principal,
      recipientDeviceId: bob.principal,
      kind: 'delivered',
      signedAt: '2026-12-19T05:01:00.000Z',
    });
    expect(receipt.type).toBe(MESSAGE_RECEIPT_TYPE);
    expect(
      (await verifyMessageReceipt(receipt, { expectedMessageCid: env.cid, expectedRecipientDid: bob.principal })).ok,
    ).toBe(true);

    // Named as bob's, signed by someone else
    const { sig: _sig, ...signed } = receipt;
    const foreign = { ...signed, sig: encodeBase64url(await alice.sign(new TextEncoder().encode(jcs(signed)))) };
    expect(
      await verifyMessageReceipt(foreign, { expectedMessageCid: env.cid, expectedRecipientDid: bob.principal }),
    ).toMatchObject({ ok: false, error: { code: 'COMMS_MESSAGE_RECEIPT_MISMATCH' } });

    // Mismatched messageCid rejected
    expect(
      await verifyMessageReceipt(receipt, {
        expectedMessageCid: `sha256-${b64(32, 88)}`,
        expectedRecipientDid: bob.principal,
      }),
    ).toMatchObject({ ok: false, error: { code: 'COMMS_MESSAGE_RECEIPT_MISMATCH' } });

    // Wrong recipient rejected
    expect(
      await verifyMessageReceipt(receipt, { expectedMessageCid: env.cid, expectedRecipientDid: alice.principal }),
    ).toMatchObject({ ok: false, error: { code: 'COMMS_MESSAGE_RECEIPT_MISMATCH' } });
  });

  it('derives aggregate syncState ("k of n acknowledged"), checks per-device chains, and sorts messages deterministically', () => {
    const rows: MessageDeliveryRow[] = [
      { recipientDid: 'did:key:b', mailboxId: 'm1', relayId: 'r1', syncState: 'peer_accepted' },
      { recipientDid: 'did:key:c', mailboxId: 'm2', relayId: 'r1', syncState: 'transport_acknowledged' },
    ];
    expect(deriveMessageSyncState(rows)).toEqual({
      syncState: 'transport_acknowledged',
      acknowledged: 1,
      total: 2,
      label: '1 of 2 acknowledged',
    });

    const allAck: MessageDeliveryRow[] = [
      { recipientDid: 'did:key:b', mailboxId: 'm1', relayId: 'r1', syncState: 'peer_accepted' },
      { recipientDid: 'did:key:c', mailboxId: 'm2', relayId: 'r1', syncState: 'peer_accepted' },
    ];
    expect(deriveMessageSyncState(allAck)).toEqual({
      syncState: 'peer_accepted',
      acknowledged: 2,
      total: 2,
      label: '2 of 2 acknowledged',
    });

    // Per-device chain: fork detected on same (threadId, senderDeviceId, seq) with different cid
    expect(
      checkDeviceChain(
        [{ threadId: 't1', senderDeviceId: 'd1', seq: 1, cid: 'cid-1' }],
        { threadId: 't1', senderDeviceId: 'd1', seq: 1, prev: null, cid: 'cid-2' },
      ),
    ).toBe('fork');
    expect(
      checkDeviceChain(
        [{ threadId: 't1', senderDeviceId: 'd1', seq: 1, cid: 'cid-1' }],
        { threadId: 't1', senderDeviceId: 'd1', seq: 2, prev: 'cid-1', cid: 'cid-2' },
      ),
    ).toBe('ok');
    expect(
      checkDeviceChain(
        [{ threadId: 't1', senderDeviceId: 'd1', seq: 1, cid: 'cid-1' }],
        { threadId: 't1', senderDeviceId: 'd1', seq: 3, prev: 'cid-x', cid: 'cid-3' },
      ),
    ).toBe('gap');

    // Display ordering: (createdAtClaim, senderDeviceId, seq)
    const sorted = sortMessagesForDisplay([
      { createdAtClaim: '2026-12-19T05:00:00.000Z', senderDeviceId: 'd2', seq: 1 },
      { createdAtClaim: '2026-12-19T05:00:00.000Z', senderDeviceId: 'd1', seq: 2 },
      { createdAtClaim: '2026-12-19T05:00:00.000Z', senderDeviceId: 'd1', seq: 1 },
      { createdAtClaim: '2026-12-19T04:59:00.000Z', senderDeviceId: 'd9', seq: 9 },
    ]);
    expect(sorted.map(m => `${m.senderDeviceId}:${m.seq}`)).toEqual(['d9:9', 'd1:1', 'd1:2', 'd2:1']);
  });

  it('verifies device-signed receipts via keyFor bound to expectedRecipientDid', async () => {
    const alice = makeSigner(1);
    const bob = makeSigner(2);
    const bobDeviceSeed = new Uint8Array(32).fill(22);
    const bobDevicePub = ed25519GetPublicKey(bobDeviceSeed);
    const bobDevice: StatementSigner = {
      principal: didFromPublicKey(bobDevicePub),
      sign: async bytes => ed25519Sign(bytes, bobDeviceSeed),
      lock() {},
    };
    const env = await signMessageEnvelope(alice, await sampleUnsigned(alice));

    const deviceReceipt = await signMessageReceipt(bobDevice, {
      messageId: env.id,
      messageCid: env.cid,
      recipientDid: bob.principal,
      recipientDeviceId: bobDevice.principal,
      kind: 'read',
      signedAt: '2026-12-19T05:02:00.000Z',
    });

    // Without keyFor, non-DID-matching device receipt is rejected
    expect(
      (await verifyMessageReceipt(deviceReceipt, {
        expectedMessageCid: env.cid,
        expectedRecipientDid: bob.principal,
      })).ok,
    ).toBe(false);

    // With keyFor returning the verified device public key bound to expectedRecipientDid, succeeds
    expect(
      (await verifyMessageReceipt(deviceReceipt, {
        expectedMessageCid: env.cid,
        expectedRecipientDid: bob.principal,
        keyFor: async r => (r.payload.recipientDid === bob.principal && r.payload.recipientDeviceId === bobDevice.principal ? bobDevicePub : undefined),
      })).ok,
    ).toBe(true);

    // Wrong expectedRecipientDid still rejected even with keyFor
    expect(
      await verifyMessageReceipt(deviceReceipt, {
        expectedMessageCid: env.cid,
        expectedRecipientDid: alice.principal,
        keyFor: async () => bobDevicePub,
      }),
    ).toMatchObject({ ok: false, error: { code: 'COMMS_MESSAGE_RECEIPT_MISMATCH' } });
  });

  it('supports valid device chain backfill and rejects malformed NaN timestamps or sizes', () => {
    // Backfill seq 2 between seq 1 and seq 3
    expect(
      checkDeviceChain(
        [
          { threadId: 't1', senderDeviceId: 'd1', seq: 1, cid: 'cid-1', prev: null },
          { threadId: 't1', senderDeviceId: 'd1', seq: 3, cid: 'cid-3', prev: 'cid-2' },
        ],
        { threadId: 't1', senderDeviceId: 'd1', seq: 2, prev: 'cid-1', cid: 'cid-2' },
      ),
    ).toBe('ok');

    // Backfill with wrong predecessor prev -> fork
    expect(
      checkDeviceChain(
        [
          { threadId: 't1', senderDeviceId: 'd1', seq: 1, cid: 'cid-1', prev: null },
          { threadId: 't1', senderDeviceId: 'd1', seq: 3, cid: 'cid-3', prev: 'cid-2' },
        ],
        { threadId: 't1', senderDeviceId: 'd1', seq: 2, prev: 'cid-bad', cid: 'cid-2' },
      ),
    ).toBe('fork');

    // Backfill whose cid breaks successor's prev -> fork
    expect(
      checkDeviceChain(
        [
          { threadId: 't1', senderDeviceId: 'd1', seq: 1, cid: 'cid-1', prev: null },
          { threadId: 't1', senderDeviceId: 'd1', seq: 3, cid: 'cid-3', prev: 'cid-expected' },
        ],
        { threadId: 't1', senderDeviceId: 'd1', seq: 2, prev: 'cid-1', cid: 'cid-other' },
      ),
    ).toBe('fork');

    // NaN guards in validateMailboxPutGuard
    const now = Date.parse('2026-12-19T05:00:00.000Z');
    const baseState = {
      storedCount: 0,
      storedBytes: 0,
      maxMailboxBytes: 1_048_576,
      unknownStoredCount: 0,
      unknownStoredBytes: 0,
      unknownPutsToday: 0,
      seenDigests: new Set<string>(),
      seenNonces: new Map<string, number>(),
    };
    expect(
      validateMailboxPutGuard(baseState, {
        keyid: 'k1',
        nonce: 'n1',
        requestCreatedAtMs: Number.NaN,
        nowMs: now,
        digest: 'sha256-a',
        size: 512,
        senderClass: 'contact',
      }).ok,
    ).toBe(false);
    expect(
      validateMailboxPutGuard(baseState, {
        keyid: 'k1',
        nonce: 'n1',
        requestCreatedAtMs: now,
        nowMs: now,
        digest: 'sha256-a',
        size: -1,
        senderClass: 'contact',
      }).ok,
    ).toBe(false);

    // NaN createdAtClaim in sortMessagesForDisplay does not corrupt order (sorted after valid timestamps)
    const sorted = sortMessagesForDisplay([
      { createdAtClaim: 'invalid-date', senderDeviceId: 'd1', seq: 1 },
      { createdAtClaim: '2026-12-19T05:00:00.000Z', senderDeviceId: 'd2', seq: 1 },
      { createdAtClaim: '2026-12-19T04:00:00.000Z', senderDeviceId: 'd3', seq: 1 },
    ]);
    expect(sorted.map(m => m.senderDeviceId)).toEqual(['d3', 'd2', 'd1']);
  });
});
