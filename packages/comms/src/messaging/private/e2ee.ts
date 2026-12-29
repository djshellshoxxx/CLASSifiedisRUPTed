// F08.S01.M01 v1 E2EE implementation (CTR-PRV-001:PRV-5):
// - 8 KiB UTF-8 cap, 256-byte bucket padded XChaCha20-Poly1305 with AAD `threadId|messageId|senderDeviceId`
// - HMAC-SHA256 key commitment bound to messageId inside the signed statement
// - Per-device X25519 key wrap strictly derived from Ed25519 device keys via agreementPublicKeyOf
// - Sealed-sender 256-byte bucket wrapper { v: 1, mailboxId, ciphertext, size, sentAt } carrying { envelope, senderRequestKey }
// - Signed delete and pre-signed mailbox close statements
import { appError, err, isDecodableDid, ok, timestamp, uuidv7, z, type AppError, type Result } from '@classrup/kernel';
import {
  aeadDecrypt,
  aeadEncrypt,
  agreementPrivateKeyOf,
  agreementPublicKeyOf,
  decodeBase64url,
  e2eeErrors,
  ed25519VerifyStrict,
  encodeBase64url,
  generateE2eeKey,
  jcs,
  padToBucket,
  parseStrictJson,
  publicKeyFromDid,
  sealForDevices,
  sha256Base64url,
  unpadFromBucket,
  unsealForDevice,
  unwrapKeyForDevice,
  wrapKeyForDevice,
  type SealedRecipientTarget,
  type StatementSigner,
} from '@classrup/security';
import {
  DEFAULT_MAX_ENVELOPE_BYTES,
  MAILBOX_CLOSE_TYPE,
  MAX_ATTACHMENTS,
  MAX_CIPHERTEXT_BYTES,
  MAX_PLAINTEXT_BYTES,
  MAX_REPLY_MAILBOXES,
  MAX_WRAPPED_KEYS,
  MESSAGE_DELETE_TYPE,
  MESSAGE_TYPE,
  WRAPPER_BUCKET_BYTES,
  computeKeyCommitment,
  privateMessageErrors,
  signMessageEnvelope,
  validateSealedWrapper,
  verifyKeyCommitment,
  verifyMessageEnvelope,
  type MessageEnvelope,
  type MessageEnvelopeUnsigned,
  type ReplyMailbox,
  type SealedWrapper,
  type WrappedKey,
} from './envelope.ts';

const encoder = new TextEncoder();
const fatalUtf8 = new TextDecoder('utf-8', { fatal: true });
const B64URL_16_RE = /^[A-Za-z0-9_-]{22}$/;
const B64URL_64_RE = /^[A-Za-z0-9_-]{86}$/;
const CID_RE = /^sha256-[A-Za-z0-9_-]{43}$/;
const RELAY_ID_RE = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/;
const verifiedDid = z.string().max(128).refine(isDecodableDid, { params: { code: 'INVALID_DID_KEY' } });

export const QUARANTINE_REASONS = [
  'signature_invalid',
  'key_revoked',
  'unknown_thread',
  'not_participant',
  'undecryptable',
  'commitment_mismatch',
  'fork',
  'message_request',
] as const;
export type QuarantineReason = (typeof QUARANTINE_REASONS)[number];

export interface EncryptAndSignMessageParams {
  readonly signer: StatementSigner;
  readonly messageId: string;
  readonly threadId: string;
  readonly senderDid: string;
  readonly senderDeviceId: string;
  readonly seq: number;
  readonly prev: string | null;
  readonly body: string;
  readonly recipients: readonly SealedRecipientTarget[];
  readonly replyMailboxes: readonly ReplyMailbox[];
  readonly createdAtClaim: string;
  readonly receiptsRequested?: boolean;
  readonly replyToId?: string;
  readonly attachmentIds?: readonly string[];
  /** Optional 32-byte key for deterministic known-answer tests; defaults to fresh CSPRNG key. */
  readonly messageKey?: Uint8Array;
}

export interface EncryptedSignedMessage {
  readonly envelope: MessageEnvelope;
  readonly messageKey: Uint8Array;
}

function messageAad(threadId: string, messageId: string, senderDeviceId: string): Uint8Array {
  return encoder.encode(`${threadId}|${messageId}|${senderDeviceId}`);
}

function zeroize(buf: Uint8Array | undefined): void {
  if (buf) buf.fill(0);
}

/**
 * Encrypts UTF-8 message plaintext (1..8192 bytes, 256-byte bucket padded) with XChaCha20-Poly1305
 * under a random per-message key K with AAD `threadId|messageId|senderDeviceId`, computes the
 * HMAC-SHA256 key commitment bound to messageId, wraps K for each recipient device strictly from
 * its active Ed25519 public key via `agreementPublicKeyOf`, and Ed25519-signs the envelope.
 */
export async function encryptAndSignMessage(
  params: EncryptAndSignMessageParams,
): Promise<Result<EncryptedSignedMessage, AppError>> {
  const plainBytes = encoder.encode(params.body);
  if (plainBytes.length === 0) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'body', code: 'empty_body' }] }));
  }
  if (plainBytes.length > MAX_PLAINTEXT_BYTES) {
    return err(appError('PAYLOAD_TOO_LARGE', { fields: [{ path: 'body', code: 'exceeds_8192_bytes' }] }));
  }
  if (params.recipients.length === 0 || params.recipients.length > MAX_WRAPPED_KEYS) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'recipients', code: 'invalid_count' }] }));
  }
  if (
    params.replyMailboxes.length === 0 ||
    params.replyMailboxes.length > MAX_REPLY_MAILBOXES ||
    new Set(params.replyMailboxes.map(m => m.relayId)).size !== params.replyMailboxes.length
  ) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'replyMailboxes', code: 'invalid_reply_mailboxes' }] }));
  }
  if (params.attachmentIds && params.attachmentIds.length > MAX_ATTACHMENTS) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'attachmentIds', code: 'too_many_attachments' }] }));
  }

  const padded = padToBucket(plainBytes, WRAPPER_BUCKET_BYTES, MAX_PLAINTEXT_BYTES);
  if (!padded.ok) return padded;

  const key = params.messageKey ? params.messageKey.slice() : generateE2eeKey();
  if (key.length !== 32) {
    zeroize(key);
    return err(e2eeErrors.make('SECURITY_E2EE_INVALID_INPUT'));
  }

  try {
    const aad = messageAad(params.threadId, params.messageId, params.senderDeviceId);
    const enc = aeadEncrypt(key, padded.value, aad);
    if (!enc.ok) {
      zeroize(key);
      return enc;
    }
    if (enc.value.ciphertext.length > MAX_CIPHERTEXT_BYTES) {
      zeroize(key);
      return err(appError('PAYLOAD_TOO_LARGE'));
    }

    const keyCommitment = await computeKeyCommitment(key, params.messageId);
    const wrappedKeys: WrappedKey[] = [];
    for (const recipient of params.recipients) {
      // V17: strictly derive agreement key from Ed25519 public key; refuse small-order/non-canonical keys.
      const derived = agreementPublicKeyOf(recipient.ed25519PublicKey);
      if (!derived.ok) {
        zeroize(key);
        return derived;
      }
      const wrapped = wrapKeyForDevice({
        messageKey: key,
        recipientDeviceId: recipient.deviceId,
        recipientEd25519PublicKey: recipient.ed25519PublicKey,
      });
      if (!wrapped.ok) {
        zeroize(key);
        return wrapped;
      }
      wrappedKeys.push(wrapped.value);
    }

    const unsigned: MessageEnvelopeUnsigned = {
      v: 1,
      type: MESSAGE_TYPE,
      id: params.messageId,
      threadId: params.threadId,
      senderDid: params.senderDid,
      senderDeviceId: params.senderDeviceId,
      seq: params.seq,
      prev: params.prev,
      alg: 'xchacha20poly1305-x25519-v1',
      nonce: encodeBase64url(enc.value.nonce),
      ciphertext: encodeBase64url(enc.value.ciphertext),
      keyCommitment,
      wrappedKeys,
      ...(params.replyToId !== undefined ? { replyToId: params.replyToId } : {}),
      ...(params.attachmentIds !== undefined ? { attachmentIds: [...params.attachmentIds] } : {}),
      receiptsRequested: params.receiptsRequested ?? false,
      replyMailboxes: [...params.replyMailboxes],
      createdAtClaim: params.createdAtClaim,
    };

    const envelope = await signMessageEnvelope(params.signer, unsigned);
    return ok({ envelope, messageKey: key });
  } catch {
    zeroize(key);
    return err(appError('VALIDATION_FAILED'));
  }
}

/**
 * Rebuilds only `wrappedKeys` for a refreshed recipient device list on resend, keeping the exact
 * signed envelope bytes and `messageCid` unchanged (F08.S01.M01 edge case & workflow).
 */
export async function rewrapMessageEnvelope(params: {
  readonly envelope: MessageEnvelope;
  readonly messageKey: Uint8Array;
  readonly recipients: readonly SealedRecipientTarget[];
}): Promise<Result<MessageEnvelope, AppError>> {
  if (params.recipients.length === 0 || params.recipients.length > MAX_WRAPPED_KEYS) {
    return err(appError('VALIDATION_FAILED'));
  }
  const matches = await verifyKeyCommitment(params.envelope.keyCommitment, params.messageKey, params.envelope.id);
  if (!matches) {
    return err(privateMessageErrors.make('COMMS_MESSAGE_COMMITMENT_MISMATCH'));
  }
  const wrappedKeys: WrappedKey[] = [];
  for (const r of params.recipients) {
    const derived = agreementPublicKeyOf(r.ed25519PublicKey);
    if (!derived.ok) return derived;
    const wrapped = wrapKeyForDevice({
      messageKey: params.messageKey,
      recipientDeviceId: r.deviceId,
      recipientEd25519PublicKey: r.ed25519PublicKey,
    });
    if (!wrapped.ok) return wrapped;
    wrappedKeys.push(wrapped.value);
  }
  return ok(Object.freeze({ ...params.envelope, wrappedKeys }));
}

export interface VerifyAndDecryptMessageOptions {
  readonly recipientDeviceId: string;
  readonly recipientEd25519Seed: Uint8Array;
  readonly recipientEd25519PublicKey: Uint8Array;
  readonly keyFor?: (env: MessageEnvelope) => Promise<Uint8Array | undefined>;
  readonly keyStatus?: (env: MessageEnvelope) => Promise<'active' | 'revoked' | 'unknown'>;
  readonly threadExists?: (threadId: string) => boolean;
  readonly isParticipant?: (threadId: string, senderDid: string) => boolean;
}

export interface DecryptedVerifiedMessage {
  readonly envelope: MessageEnvelope;
  readonly body: string;
  readonly plaintext: Uint8Array;
  readonly messageKey: Uint8Array;
  readonly staleKeyWarning: boolean;
}

function quarantineErr(error: AppError, reason: QuarantineReason): Result<never, AppError> {
  return err({
    ...error,
    params: { ...error.params, quarantineReason: reason },
  });
}

/**
 * Strictly verifies an inbound message envelope, checks key status and thread participation,
 * unwraps the per-message key K for the recipient device, verifies the HMAC-SHA256 key commitment,
 * AEAD-decrypts with AAD `threadId|messageId|senderDeviceId`, unpads, and classifies any failure
 * with a `quarantineReason` in `error.params`.
 */
export async function verifyAndDecryptMessage(
  input: unknown,
  options: VerifyAndDecryptMessageOptions,
): Promise<Result<DecryptedVerifiedMessage, AppError>> {
  const verified = await verifyMessageEnvelope(input, {
    ...(options.keyFor ? { keyFor: options.keyFor } : {}),
  });
  if (!verified.ok) {
    return quarantineErr(verified.error, 'signature_invalid');
  }
  const env = verified.value;

  let staleKeyWarning = false;
  if (options.keyStatus) {
    const status = await options.keyStatus(env);
    if (status === 'revoked') {
      return quarantineErr(privateMessageErrors.make('COMMS_MESSAGE_SIGNATURE_INVALID'), 'key_revoked');
    }
    if (status === 'unknown') {
      staleKeyWarning = true;
    }
  }

  if (options.threadExists && !options.threadExists(env.threadId)) {
    return quarantineErr(appError('NOT_FOUND'), 'unknown_thread');
  }
  if (options.isParticipant && !options.isParticipant(env.threadId, env.senderDid)) {
    return quarantineErr(appError('FORBIDDEN'), 'not_participant');
  }

  // Validate recipient's own derived agreement keys first.
  const ownPub = agreementPublicKeyOf(options.recipientEd25519PublicKey);
  if (!ownPub.ok) return quarantineErr(ownPub.error, 'undecryptable');
  const ownPriv = agreementPrivateKeyOf(options.recipientEd25519Seed);
  if (!ownPriv.ok) return quarantineErr(ownPriv.error, 'undecryptable');
  zeroize(ownPriv.value);

  const wrapped = env.wrappedKeys.find(w => w.recipientDeviceId === options.recipientDeviceId);
  if (!wrapped) {
    return quarantineErr(privateMessageErrors.make('COMMS_MESSAGE_NOT_FOR_DEVICE'), 'undecryptable');
  }

  const unwrapped = unwrapKeyForDevice({
    wrapped,
    recipientEd25519Seed: options.recipientEd25519Seed,
    recipientEd25519PublicKey: options.recipientEd25519PublicKey,
  });
  if (!unwrapped.ok) {
    return quarantineErr(privateMessageErrors.make('COMMS_MESSAGE_NOT_FOR_DEVICE'), 'undecryptable');
  }
  const messageKey = unwrapped.value;

  // V12: verify key commitment BEFORE accepting plaintext (defeats multi-key ciphertext attacks).
  const committed = await verifyKeyCommitment(env.keyCommitment, messageKey, env.id);
  if (!committed) {
    zeroize(messageKey);
    return quarantineErr(privateMessageErrors.make('COMMS_MESSAGE_COMMITMENT_MISMATCH'), 'commitment_mismatch');
  }

  try {
    const nonce = decodeBase64url(env.nonce, 24);
    const cipherBytes = decodeBase64url(env.ciphertext, MAX_CIPHERTEXT_BYTES);
    const aad = messageAad(env.threadId, env.id, env.senderDeviceId);
    const dec = aeadDecrypt(messageKey, nonce, cipherBytes, aad);
    if (!dec.ok) {
      zeroize(messageKey);
      return quarantineErr(dec.error, 'undecryptable');
    }
    const unpadded = unpadFromBucket(dec.value);
    if (!unpadded.ok || unpadded.value.length === 0 || unpadded.value.length > MAX_PLAINTEXT_BYTES) {
      zeroize(messageKey);
      return quarantineErr(e2eeErrors.make('SECURITY_E2EE_DECRYPT_FAILED'), 'undecryptable');
    }
    const body = fatalUtf8.decode(unpadded.value);
    return ok({
      envelope: env,
      body,
      plaintext: unpadded.value,
      messageKey,
      staleKeyWarning,
    });
  } catch {
    zeroize(messageKey);
    return quarantineErr(e2eeErrors.make('SECURITY_E2EE_DECRYPT_FAILED'), 'undecryptable');
  }
}

export interface SealMessageWrapperParams {
  readonly mailboxId: string;
  readonly envelope: unknown;
  readonly senderRequestKey: string;
  readonly recipients: readonly SealedRecipientTarget[];
  readonly sentAt: string;
  readonly maxEnvelopeBytes?: number;
}

export interface UnsealedMessageWrapper {
  readonly envelope: unknown;
  readonly senderRequestKey: string;
  readonly wrapper: SealedWrapper;
  readonly digest: string;
}

/**
 * Seals `{ envelope, senderRequestKey }` into a 256-byte bucket padded sealed-sender wrapper
 * `{ v: 1, mailboxId, ciphertext, size, sentAt }` for recipient devices derived via `agreementPublicKeyOf`.
 */
export function sealMessageWrapper(
  params: SealMessageWrapperParams,
): Result<{ readonly wrapper: SealedWrapper; readonly digest: string }, AppError> {
  if (!B64URL_16_RE.test(params.mailboxId) || !isDecodableDid(params.senderRequestKey)) {
    return err(appError('VALIDATION_FAILED'));
  }
  if (!timestamp().safeParse(params.sentAt).success) {
    return err(appError('VALIDATION_FAILED'));
  }
  if (!params.envelope || typeof params.envelope !== 'object') {
    return err(appError('VALIDATION_FAILED'));
  }
  const maxBytes = params.maxEnvelopeBytes ?? DEFAULT_MAX_ENVELOPE_BYTES;
  // Strictly enforce V17 before sealing.
  for (const r of params.recipients) {
    const derived = agreementPublicKeyOf(r.ed25519PublicKey);
    if (!derived.ok) return derived;
  }
  let payloadBytes: Uint8Array;
  try {
    payloadBytes = encoder.encode(jcs({ envelope: params.envelope, senderRequestKey: params.senderRequestKey }));
  } catch {
    return err(appError('VALIDATION_FAILED'));
  }
  const sealed = sealForDevices({
    payloadBytes,
    recipients: params.recipients,
    mailboxId: params.mailboxId,
    bucketBytes: WRAPPER_BUCKET_BYTES,
    maxBytes,
  });
  if (!sealed.ok) return sealed;

  const wrapper: SealedWrapper = {
    v: 1,
    mailboxId: params.mailboxId,
    ciphertext: encodeBase64url(sealed.value),
    size: sealed.value.length,
    sentAt: params.sentAt,
  };
  return validateSealedWrapper(wrapper, { targetMailboxId: params.mailboxId, maxEnvelopeBytes: maxBytes });
}

/**
 * Validates and unseals a sealed-sender wrapper for a recipient device, returning `{ envelope, senderRequestKey }`.
 */
export function unsealMessageWrapper(
  input: unknown,
  options: {
    readonly mailboxId: string;
    readonly recipientDeviceId: string;
    readonly recipientEd25519Seed: Uint8Array;
    readonly recipientEd25519PublicKey: Uint8Array;
    readonly maxEnvelopeBytes?: number;
  },
): Result<UnsealedMessageWrapper, AppError> {
  const maxBytes = options.maxEnvelopeBytes ?? DEFAULT_MAX_ENVELOPE_BYTES;
  const validated = validateSealedWrapper(input, { targetMailboxId: options.mailboxId, maxEnvelopeBytes: maxBytes });
  if (!validated.ok) return validated;

  let sealedBytes: Uint8Array;
  try {
    sealedBytes = decodeBase64url(validated.value.wrapper.ciphertext, maxBytes);
  } catch {
    return err(e2eeErrors.make('SECURITY_E2EE_DECRYPT_FAILED'));
  }

  const unsealed = unsealForDevice({
    sealedBytes,
    mailboxId: options.mailboxId,
    recipientDeviceId: options.recipientDeviceId,
    recipientEd25519Seed: options.recipientEd25519Seed,
    recipientEd25519PublicKey: options.recipientEd25519PublicKey,
  });
  if (!unsealed.ok) return unsealed;

  let parsed: unknown;
  try {
    parsed = parseStrictJson(fatalUtf8.decode(unsealed.value));
  } catch {
    return err(e2eeErrors.make('SECURITY_E2EE_DECRYPT_FAILED'));
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return err(e2eeErrors.make('SECURITY_E2EE_DECRYPT_FAILED'));
  }
  const obj = parsed as Record<string, unknown>;
  const senderRequestKey = obj['senderRequestKey'];
  const envelope = obj['envelope'];
  if (typeof senderRequestKey !== 'string' || !isDecodableDid(senderRequestKey) || !envelope || typeof envelope !== 'object') {
    return err(e2eeErrors.make('SECURITY_E2EE_DECRYPT_FAILED'));
  }
  return ok({
    envelope,
    senderRequestKey,
    wrapper: validated.value.wrapper,
    digest: validated.value.digest,
  });
}

// ------------------------------------------------------------------ signed delete & pre-signed mailbox close

export const messageDeletePayloadSchema = z.strictObject({
  messageId: z.string().min(1).max(128),
  messageCid: z.string().regex(CID_RE),
  threadId: z.string().min(1).max(128),
  senderDid: verifiedDid,
  senderDeviceId: z.string().min(1).max(128),
  deletedAtClaim: timestamp(),
});
export type MessageDeletePayload = z.output<typeof messageDeletePayloadSchema>;

export const messageDeleteStatementSchema = z.strictObject({
  v: z.literal(1),
  type: z.literal(MESSAGE_DELETE_TYPE),
  author: verifiedDid,
  payload: messageDeletePayloadSchema,
  cid: z.string().regex(CID_RE),
  sig: z.string().regex(B64URL_64_RE),
});
export type MessageDeleteStatement = z.output<typeof messageDeleteStatementSchema>;

export const mailboxClosePayloadSchema = z.strictObject({
  mailboxId: z.string().regex(B64URL_16_RE),
  relayId: z.string().regex(RELAY_ID_RE),
  requestId: uuidv7(),
  signedAt: timestamp(),
  nonce: z.string().min(8).max(128),
});
export type MailboxClosePayload = z.output<typeof mailboxClosePayloadSchema>;

export const mailboxCloseStatementSchema = z.strictObject({
  v: z.literal(1),
  type: z.literal(MAILBOX_CLOSE_TYPE),
  author: verifiedDid,
  payload: mailboxClosePayloadSchema,
  cid: z.string().regex(CID_RE),
  sig: z.string().regex(B64URL_64_RE),
});
export type MailboxCloseStatement = z.output<typeof mailboxCloseStatementSchema>;

function statementCidOf(unsigned: Record<string, unknown>): string {
  return `sha256-${sha256Base64url(encoder.encode(jcs(unsigned)))}`;
}

export async function signMessageDelete(
  signer: StatementSigner,
  payloadInput: MessageDeletePayload,
): Promise<MessageDeleteStatement> {
  const payload = messageDeletePayloadSchema.parse(payloadInput);
  if (signer.principal !== payload.senderDid && signer.principal !== payload.senderDeviceId) {
    throw new Error('FORBIDDEN');
  }
  const unsigned = { v: 1 as const, type: MESSAGE_DELETE_TYPE as typeof MESSAGE_DELETE_TYPE, author: signer.principal, payload };
  const cid = statementCidOf(unsigned);
  const withCid = { ...unsigned, cid };
  const sig = encodeBase64url(await signer.sign(encoder.encode(jcs(withCid))));
  return Object.freeze({ ...withCid, sig });
}

export async function verifyMessageDelete(
  input: unknown,
  options: {
    readonly expectedSenderDid?: string;
    readonly keyFor?: (stmt: MessageDeleteStatement) => Promise<Uint8Array | undefined>;
  } = {},
): Promise<Result<MessageDeleteStatement, AppError>> {
  const parsed = messageDeleteStatementSchema.safeParse(input);
  if (!parsed.success) return err(appError('VALIDATION_FAILED'));
  const stmt = parsed.data;
  if (options.expectedSenderDid && stmt.payload.senderDid !== options.expectedSenderDid) {
    return err(appError('FORBIDDEN'));
  }
  try {
    const { cid: _cid, sig, ...unsigned } = stmt;
    if (statementCidOf(unsigned) !== stmt.cid) {
      return err(privateMessageErrors.make('COMMS_MESSAGE_SIGNATURE_INVALID'));
    }
    const pub = options.keyFor
      ? await options.keyFor(stmt)
      : stmt.author === stmt.payload.senderDid
        ? publicKeyFromDid(stmt.payload.senderDid)
        : undefined;
    if (!pub || pub.length !== 32) {
      return err(privateMessageErrors.make('COMMS_MESSAGE_SIGNATURE_INVALID'));
    }
    const valid = ed25519VerifyStrict(decodeBase64url(sig, 64), encoder.encode(jcs({ ...unsigned, cid: stmt.cid })), pub);
    if (!valid) return err(privateMessageErrors.make('COMMS_MESSAGE_SIGNATURE_INVALID'));
  } catch {
    return err(privateMessageErrors.make('COMMS_MESSAGE_SIGNATURE_INVALID'));
  }
  return ok(stmt);
}

export async function signMailboxClose(
  signer: StatementSigner,
  payloadInput: MailboxClosePayload,
): Promise<MailboxCloseStatement> {
  const payload = mailboxClosePayloadSchema.parse(payloadInput);
  const unsigned = { v: 1 as const, type: MAILBOX_CLOSE_TYPE as typeof MAILBOX_CLOSE_TYPE, author: signer.principal, payload };
  const cid = statementCidOf(unsigned);
  const withCid = { ...unsigned, cid };
  const sig = encodeBase64url(await signer.sign(encoder.encode(jcs(withCid))));
  return Object.freeze({ ...withCid, sig });
}

export async function verifyMailboxClose(
  input: unknown,
  options: {
    readonly expectedMailboxId: string;
    readonly expectedRelayId: string;
    readonly allowedKeyIds: readonly string[];
    readonly nowMs: number;
    readonly keyFor?: (stmt: MailboxCloseStatement) => Promise<Uint8Array | undefined>;
  },
): Promise<Result<MailboxCloseStatement, AppError>> {
  const parsed = mailboxCloseStatementSchema.safeParse(input);
  if (!parsed.success) return err(appError('VALIDATION_FAILED'));
  const stmt = parsed.data;
  if (stmt.payload.mailboxId !== options.expectedMailboxId || stmt.payload.relayId !== options.expectedRelayId) {
    return err(appError('UNAUTHENTICATED'));
  }
  const signedAtMs = Date.parse(stmt.payload.signedAt);
  if (!Number.isFinite(signedAtMs) || options.nowMs - signedAtMs > 30 * 86_400_000 || signedAtMs > options.nowMs + 300_000) {
    return err(appError('UNAUTHENTICATED'));
  }
  if (!options.allowedKeyIds.includes(stmt.author)) {
    return err(appError('UNAUTHENTICATED'));
  }
  try {
    const { cid: _cid, sig, ...unsigned } = stmt;
    if (statementCidOf(unsigned) !== stmt.cid) return err(appError('UNAUTHENTICATED'));
    const pub = options.keyFor ? await options.keyFor(stmt) : publicKeyFromDid(stmt.author);
    if (!pub || pub.length !== 32) return err(appError('UNAUTHENTICATED'));
    const valid = ed25519VerifyStrict(decodeBase64url(sig, 64), encoder.encode(jcs({ ...unsigned, cid: stmt.cid })), pub);
    if (!valid) return err(appError('UNAUTHENTICATED'));
  } catch {
    return err(appError('UNAUTHENTICATED'));
  }
  return ok(stmt);
}
