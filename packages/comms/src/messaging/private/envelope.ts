import { appError, defineErrors, err, isDecodableDid, ok, timestamp, z, type AppError, type Result } from '@classrup/kernel';
import {
  decodeBase64url,
  ed25519VerifyStrict,
  encodeBase64url,
  jcs,
  publicKeyFromDid,
  sha256Base64url,
  type StatementSigner,
} from '@classrup/security';

export const MESSAGE_TYPE = 'classrup.comms.message/v1';
export const MAILBOX_ENVELOPE_TYPE = 'classrup.comms.mailbox_envelope/v1';
export const MESSAGE_RECEIPT_TYPE = 'classrup.comms.message_receipt/v1';
export const MESSAGE_DELETE_TYPE = 'classrup.comms.message_delete/v1';
export const MAILBOX_CLOSE_TYPE = 'classrup.comms.mailbox_close/v1';

export const MAX_PLAINTEXT_BYTES = 8192;
export const MIN_CIPHERTEXT_BYTES = 17;
export const MAX_CIPHERTEXT_BYTES = 12_288;
export const MAX_CHAT_WRAPPER_BYTES = 16_384;
export const DEFAULT_MAX_ENVELOPE_BYTES = 262_144;
export const WRAPPER_BUCKET_BYTES = 256;
export const MAX_WRAPPED_KEYS = 64;
export const MAX_REPLY_MAILBOXES = 3;
export const MAX_ATTACHMENTS = 4;
export const MAX_MAILBOX_ENVELOPES = 1000;
export const UNKNOWN_SENDER_CAPACITY_RATIO = 0.2;
export const UNKNOWN_SENDER_DAILY_LIMIT = 200;
export const MAILBOX_TTL_MS = 30 * 86_400_000;
export const REQUEST_CLOCK_WINDOW_MS = 300_000;
export const NONCE_REPLAY_WINDOW_MS = 600_000;
export const MAX_PENDING_REQUESTS_PER_DID = 5;
export const MAX_PENDING_REQUESTS_TOTAL = 100;
/** base64url length of the largest envelope; the byte limits above are enforced with their own codes. */
const MAX_CIPHERTEXT_CHARS = Math.ceil(DEFAULT_MAX_ENVELOPE_BYTES / 3) * 4;

export const privateMessageErrors = defineErrors({
  COMMS_MESSAGE_SIGNATURE_INVALID: { status: 422, retryable: false },
  COMMS_MESSAGE_NOT_FOR_DEVICE: { status: 422, retryable: false },
  COMMS_MESSAGE_COMMITMENT_MISMATCH: { status: 422, retryable: false },
  COMMS_MESSAGE_RECEIPT_MISMATCH: { status: 409, retryable: false },
  COMMS_MAILBOX_FULL: { status: 507, retryable: true },
  COMMS_MAILBOX_LIMIT: { status: 422, retryable: false },
});

const encoder = new TextEncoder();
const B64URL_RE = /^[A-Za-z0-9_-]+$/;
const B64URL_16_RE = /^[A-Za-z0-9_-]{22}$/;
const B64URL_24_RE = /^[A-Za-z0-9_-]{32}$/;
const B64URL_32_RE = /^[A-Za-z0-9_-]{43}$/;
const B64URL_48_RE = /^[A-Za-z0-9_-]{64}$/;
const B64URL_64_RE = /^[A-Za-z0-9_-]{86}$/;
const CID_RE = /^sha256-[A-Za-z0-9_-]{43}$/;
const RELAY_ID_RE = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/;

export const replyMailboxSchema = z.strictObject({
  relayId: z.string().regex(RELAY_ID_RE),
  mailboxId: z.string().regex(B64URL_16_RE),
});
export type ReplyMailbox = z.output<typeof replyMailboxSchema>;

export const wrappedKeySchema = z.strictObject({
  recipientDeviceId: z.string().min(1).max(128),
  ephemeralPub: z.string().regex(B64URL_32_RE),
  nonce: z.string().regex(B64URL_24_RE),
  wrappedKey: z.string().regex(B64URL_48_RE),
});
export type WrappedKey = z.output<typeof wrappedKeySchema>;

/** DIV-06: statement DIDs are checked by the authoritative decoder, not only by prefix. */
const verifiedDid = z.string().max(128).refine(isDecodableDid, { params: { code: 'INVALID_DID_KEY' } });

export const messageEnvelopeUnsignedSchema = z.strictObject({
  v: z.literal(1),
  type: z.literal(MESSAGE_TYPE),
  id: z.string().min(1).max(128),
  threadId: z.string().min(1).max(128),
  senderDid: verifiedDid,
  senderDeviceId: z.string().min(1).max(128),
  seq: z.int().min(1),
  prev: z.string().regex(CID_RE).nullable(),
  alg: z.literal('xchacha20poly1305-x25519-v1'),
  nonce: z.string().regex(B64URL_24_RE),
  ciphertext: z.string().max(MAX_CIPHERTEXT_CHARS).regex(B64URL_RE),
  keyCommitment: z.string().regex(B64URL_32_RE),
  wrappedKeys: z.array(wrappedKeySchema).min(1).max(MAX_WRAPPED_KEYS),
  replyToId: z.string().min(1).max(128).optional(),
  attachmentIds: z.array(z.string().min(1).max(128)).max(MAX_ATTACHMENTS).optional(),
  receiptsRequested: z.boolean(),
  replyMailboxes: z.array(replyMailboxSchema).min(1).max(MAX_REPLY_MAILBOXES),
  createdAtClaim: timestamp(),
});
export type MessageEnvelopeUnsigned = z.output<typeof messageEnvelopeUnsignedSchema>;

export const messageEnvelopeSchema = messageEnvelopeUnsignedSchema.extend({
  cid: z.string().regex(CID_RE),
  sig: z.string().regex(B64URL_64_RE),
});
export type MessageEnvelope = z.output<typeof messageEnvelopeSchema>;

export const sealedWrapperSchema = z.strictObject({
  v: z.literal(1),
  mailboxId: z.string().regex(B64URL_16_RE),
  ciphertext: z.string().max(MAX_CIPHERTEXT_CHARS).regex(B64URL_RE),
  size: z.int().min(WRAPPER_BUCKET_BYTES),
  sentAt: timestamp(),
});
export type SealedWrapper = z.output<typeof sealedWrapperSchema>;

export const messageReceiptPayloadSchema = z.strictObject({
  messageId: z.string().min(1).max(128),
  messageCid: z.string().regex(CID_RE),
  recipientDid: verifiedDid,
  recipientDeviceId: z.string().min(1).max(128),
  kind: z.enum(['delivered', 'read']),
  signedAt: timestamp(),
});
export type MessageReceiptPayload = z.output<typeof messageReceiptPayloadSchema>;

export const messageReceiptSchema = z.strictObject({
  v: z.literal(1),
  type: z.literal(MESSAGE_RECEIPT_TYPE),
  author: verifiedDid,
  payload: messageReceiptPayloadSchema,
  cid: z.string().regex(CID_RE),
  sig: z.string().regex(B64URL_64_RE),
});
export type MessageReceipt = z.output<typeof messageReceiptSchema>;

function hasUniqueRelays(mailboxes: readonly ReplyMailbox[]): boolean {
  return new Set(mailboxes.map(m => m.relayId)).size === mailboxes.length;
}

function digestObject(value: Record<string, unknown>): string {
  return `sha256-${sha256Base64url(encoder.encode(jcs(value)))}`;
}

/** Excludes wrappedKeys, cid, and sig per F08.S01.M01 domain_schema.md. */
export function computeMessageCid(envelope: Record<string, unknown>): string {
  const { cid: _cid, sig: _sig, wrappedKeys: _wk, ...signedCore } = envelope;
  return digestObject(signedCore);
}

/** HMAC-SHA256(K, 'classrup.comms.msg.commit.v1' || messageId), base64url encoded (32 bytes). */
export async function computeKeyCommitment(messageKey: Uint8Array, messageId: string): Promise<string> {
  if (messageKey.length !== 32) throw new Error('Message key must be 32 bytes');
  const key = await crypto.subtle.importKey('raw', messageKey.slice(), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(`classrup.comms.msg.commit.v1${messageId}`));
  return encodeBase64url(new Uint8Array(mac));
}

export async function verifyKeyCommitment(expectedB64: string, messageKey: Uint8Array, messageId: string): Promise<boolean> {
  try {
    const expected = decodeBase64url(expectedB64, 32);
    if (expected.length !== 32 || messageKey.length !== 32) return false;
    const actual = decodeBase64url(await computeKeyCommitment(messageKey, messageId), 32);
    let diff = 0;
    for (let i = 0; i < 32; i++) diff |= expected[i]! ^ actual[i]!;
    return diff === 0;
  } catch {
    return false;
  }
}

export async function signMessageEnvelope(
  signer: StatementSigner,
  unsignedInput: MessageEnvelopeUnsigned,
): Promise<MessageEnvelope> {
  const unsigned = messageEnvelopeUnsignedSchema.parse(unsignedInput);
  if (!hasUniqueRelays(unsigned.replyMailboxes)) {
    throw new Error('VALIDATION_FAILED');
  }
  const cipherBytes = decodeBase64url(unsigned.ciphertext, MAX_CIPHERTEXT_BYTES);
  if (cipherBytes.length < MIN_CIPHERTEXT_BYTES) throw new Error('VALIDATION_FAILED');
  const cid = computeMessageCid(unsigned);
  const { wrappedKeys: _wk, ...signedCore } = unsigned;
  const sig = encodeBase64url(await signer.sign(encoder.encode(jcs({ ...signedCore, cid }))));
  return Object.freeze({ ...unsigned, cid, sig });
}

export async function verifyMessageEnvelope(
  input: unknown,
  options: { readonly keyFor?: (env: MessageEnvelope) => Promise<Uint8Array | undefined> } = {},
): Promise<Result<MessageEnvelope, AppError>> {
  const parsed = messageEnvelopeSchema.safeParse(input);
  if (!parsed.success) return err(appError('VALIDATION_FAILED'));
  const env = parsed.data;

  // V21: distinct canonical relayId entries in replyMailboxes.
  if (!hasUniqueRelays(env.replyMailboxes)) {
    return err(appError('VALIDATION_FAILED'));
  }

  // V01/V02: exact byte-length checks before any signature/decryption work.
  let cipherBytes: Uint8Array;
  try {
    cipherBytes = decodeBase64url(env.ciphertext, MAX_CIPHERTEXT_BYTES);
  } catch {
    return err(appError('PAYLOAD_TOO_LARGE'));
  }
  if (cipherBytes.length > MAX_CIPHERTEXT_BYTES) {
    return err(appError('PAYLOAD_TOO_LARGE'));
  }
  if (cipherBytes.length < MIN_CIPHERTEXT_BYTES) {
    return err(appError('VALIDATION_FAILED'));
  }

  let expectedCid: string;
  try {
    expectedCid = computeMessageCid(env);
  } catch {
    return err(privateMessageErrors.make('COMMS_MESSAGE_SIGNATURE_INVALID'));
  }
  if (env.cid !== expectedCid) {
    return err(privateMessageErrors.make('COMMS_MESSAGE_SIGNATURE_INVALID'));
  }

  let pub: Uint8Array | undefined;
  try {
    pub = options.keyFor
      ? await options.keyFor(env)
      : env.senderDeviceId === env.senderDid
        ? publicKeyFromDid(env.senderDid)
        : undefined;
  } catch {
    return err(privateMessageErrors.make('COMMS_MESSAGE_SIGNATURE_INVALID'));
  }
  if (!pub || pub.length !== 32) {
    return err(privateMessageErrors.make('COMMS_MESSAGE_SIGNATURE_INVALID'));
  }

  try {
    const { wrappedKeys: _wk, sig, ...signedCore } = env;
    const valid = ed25519VerifyStrict(decodeBase64url(sig, 64), encoder.encode(jcs(signedCore)), pub);
    if (!valid) return err(privateMessageErrors.make('COMMS_MESSAGE_SIGNATURE_INVALID'));
  } catch {
    return err(privateMessageErrors.make('COMMS_MESSAGE_SIGNATURE_INVALID'));
  }

  return ok(env);
}

/** Validates sealed-sender wrapper (V02/V18) without decrypting or learning sender metadata. */
export function validateSealedWrapper(
  input: unknown,
  options: { readonly targetMailboxId: string; readonly maxEnvelopeBytes?: number },
): Result<{ readonly wrapper: SealedWrapper; readonly digest: string }, AppError> {
  const maxBytes = options.maxEnvelopeBytes ?? DEFAULT_MAX_ENVELOPE_BYTES;
  const parsed = sealedWrapperSchema.safeParse(input);
  if (!parsed.success) return err(appError('VALIDATION_FAILED'));
  const wrapper = parsed.data;
  if (wrapper.mailboxId !== options.targetMailboxId) {
    return err(appError('VALIDATION_FAILED'));
  }
  if (wrapper.size % WRAPPER_BUCKET_BYTES !== 0) {
    return err(appError('VALIDATION_FAILED'));
  }
  if (wrapper.size > maxBytes) {
    return err(appError('PAYLOAD_TOO_LARGE'));
  }
  let cipherBytes: Uint8Array;
  try {
    cipherBytes = decodeBase64url(wrapper.ciphertext, maxBytes);
  } catch {
    return err(appError('PAYLOAD_TOO_LARGE'));
  }
  if (cipherBytes.length !== wrapper.size) {
    return err(appError('VALIDATION_FAILED'));
  }
  const digest = `sha256-${sha256Base64url(cipherBytes)}`;
  return ok({ wrapper, digest });
}

export interface MailboxPutState {
  readonly storedCount: number;
  readonly storedBytes: number;
  readonly maxMailboxBytes: number;
  readonly unknownStoredCount: number;
  readonly unknownStoredBytes: number;
  readonly unknownPutsToday: number;
  readonly seenDigests: ReadonlySet<string>;
  readonly seenNonces: ReadonlyMap<string, number>;
}

export interface MailboxPutRequest {
  readonly keyid: string;
  readonly nonce: string;
  readonly requestCreatedAtMs: number;
  readonly nowMs: number;
  readonly digest: string;
  readonly size: number;
  readonly senderClass: 'contact' | 'unknown';
}

export function validateMailboxPutGuard(
  state: MailboxPutState,
  req: MailboxPutRequest,
): Result<{ readonly duplicate: boolean }, AppError> {
  if (
    !Number.isFinite(req.nowMs) ||
    !Number.isFinite(req.requestCreatedAtMs) ||
    !Number.isFinite(req.size) ||
    req.size < 0
  ) {
    return err(appError('VALIDATION_FAILED'));
  }
  if (Math.abs(req.nowMs - req.requestCreatedAtMs) > REQUEST_CLOCK_WINDOW_MS) {
    return err(appError('UNAUTHENTICATED'));
  }
  const nonceSeenAt = state.seenNonces.get(`${req.keyid}\0${req.nonce}`);
  if (nonceSeenAt !== undefined && req.nowMs - nonceSeenAt < NONCE_REPLAY_WINDOW_MS) {
    return err(appError('UNAUTHENTICATED'));
  }
  if (state.seenDigests.has(req.digest)) {
    return ok({ duplicate: true });
  }
  if (req.senderClass === 'unknown') {
    if (state.unknownPutsToday >= UNKNOWN_SENDER_DAILY_LIMIT) {
      return err(appError('RATE_LIMITED'));
    }
    const maxUnknownCount = Math.floor(MAX_MAILBOX_ENVELOPES * UNKNOWN_SENDER_CAPACITY_RATIO);
    const maxUnknownBytes = Math.floor(state.maxMailboxBytes * UNKNOWN_SENDER_CAPACITY_RATIO);
    if (
      state.unknownStoredCount >= maxUnknownCount ||
      state.unknownStoredBytes + req.size > maxUnknownBytes
    ) {
      return err(privateMessageErrors.make('COMMS_MAILBOX_FULL'));
    }
  }
  if (state.storedCount >= MAX_MAILBOX_ENVELOPES || state.storedBytes + req.size > state.maxMailboxBytes) {
    return err(privateMessageErrors.make('COMMS_MAILBOX_FULL'));
  }
  return ok({ duplicate: false });
}

export function expiresAtFor(receivedAtIso: string): string {
  return new Date(Date.parse(receivedAtIso) + MAILBOX_TTL_MS).toISOString();
}

export function isEnvelopeExpired(expiresAtIso: string, nowMs: number): boolean {
  return nowMs >= Date.parse(expiresAtIso);
}

export async function signMessageReceipt(
  signer: StatementSigner,
  payloadInput: MessageReceiptPayload,
): Promise<MessageReceipt> {
  const payload = messageReceiptPayloadSchema.parse(payloadInput);
  if (signer.principal !== payload.recipientDid && signer.principal !== payload.recipientDeviceId) {
    throw new Error('FORBIDDEN');
  }
  const unsigned = { v: 1 as const, type: MESSAGE_RECEIPT_TYPE as typeof MESSAGE_RECEIPT_TYPE, author: signer.principal, payload };
  const cid = digestObject(unsigned);
  const withCid = { ...unsigned, cid };
  const sig = encodeBase64url(await signer.sign(encoder.encode(jcs(withCid))));
  return Object.freeze({ ...withCid, sig });
}

export async function verifyMessageReceipt(
  input: unknown,
  options: {
    readonly expectedMessageCid: string;
    readonly expectedRecipientDid: string;
    readonly keyFor?: (receipt: MessageReceipt) => Promise<Uint8Array | undefined>;
  },
): Promise<Result<MessageReceipt, AppError>> {
  const parsed = messageReceiptSchema.safeParse(input);
  if (!parsed.success) return err(appError('VALIDATION_FAILED'));
  const receipt = parsed.data;
  const deviceAuthorized = Boolean(options.keyFor) && receipt.author === receipt.payload.recipientDeviceId;
  if (
    receipt.payload.messageCid !== options.expectedMessageCid ||
    receipt.payload.recipientDid !== options.expectedRecipientDid ||
    (receipt.author !== options.expectedRecipientDid && !deviceAuthorized)
  ) {
    return err(privateMessageErrors.make('COMMS_MESSAGE_RECEIPT_MISMATCH'));
  }
  try {
    const { cid: _cid, sig, ...unsigned } = receipt;
    if (digestObject(unsigned) !== receipt.cid) {
      return err(privateMessageErrors.make('COMMS_MESSAGE_RECEIPT_MISMATCH'));
    }
    const pub = options.keyFor
      ? await options.keyFor(receipt)
      : receipt.payload.recipientDeviceId === receipt.payload.recipientDid
        ? publicKeyFromDid(receipt.payload.recipientDid)
        : undefined;
    if (!pub || pub.length !== 32) {
      return err(privateMessageErrors.make('COMMS_MESSAGE_RECEIPT_MISMATCH'));
    }
    const valid = ed25519VerifyStrict(decodeBase64url(sig, 64), encoder.encode(jcs({ ...unsigned, cid: receipt.cid })), pub);
    if (!valid) return err(privateMessageErrors.make('COMMS_MESSAGE_RECEIPT_MISMATCH'));
  } catch {
    return err(privateMessageErrors.make('COMMS_MESSAGE_RECEIPT_MISMATCH'));
  }
  return ok(receipt);
}

export type DeliverySyncState = 'prepared' | 'transport_acknowledged' | 'peer_accepted' | 'failed' | 'expired' | 'cancelled';
export type AggregateSyncState = 'local_committed' | 'prepared' | 'transport_acknowledged' | 'peer_accepted' | 'failed';

export interface MessageDeliveryRow {
  readonly recipientDid: string;
  readonly mailboxId: string;
  readonly relayId: string;
  readonly syncState: DeliverySyncState;
}

const SYNC_RANK: Readonly<Record<DeliverySyncState, number>> = {
  failed: 0,
  expired: 0,
  cancelled: 0,
  prepared: 1,
  transport_acknowledged: 2,
  peer_accepted: 3,
};

export function deriveMessageSyncState(deliveries: readonly MessageDeliveryRow[]): {
  readonly syncState: AggregateSyncState;
  readonly acknowledged: number;
  readonly total: number;
  readonly label: string;
} {
  const total = deliveries.length;
  const acknowledged = deliveries.filter(d => d.syncState === 'peer_accepted').length;
  if (total === 0) {
    return { syncState: 'local_committed', acknowledged: 0, total: 0, label: '0 of 0 acknowledged' };
  }
  let minRank = 3;
  for (const row of deliveries) {
    minRank = Math.min(minRank, SYNC_RANK[row.syncState]);
  }
  const syncState: AggregateSyncState =
    minRank === 0 ? 'failed' : minRank === 1 ? 'prepared' : minRank === 2 ? 'transport_acknowledged' : 'peer_accepted';
  return { syncState, acknowledged, total, label: `${acknowledged} of ${total} acknowledged` };
}

export interface ChainPosition {
  readonly threadId: string;
  readonly senderDeviceId: string;
  readonly seq: number;
  readonly cid: string;
  readonly prev?: string | null;
}

export function checkDeviceChain(
  existing: readonly ChainPosition[],
  incoming: ChainPosition & { readonly prev: string | null },
): 'ok' | 'duplicate' | 'fork' | 'gap' {
  const scoped = existing.filter(e => e.threadId === incoming.threadId && e.senderDeviceId === incoming.senderDeviceId);
  const sameSeq = scoped.find(e => e.seq === incoming.seq);
  if (sameSeq) return sameSeq.cid === incoming.cid ? 'duplicate' : 'fork';
  if (incoming.seq === 1 && incoming.prev !== null) return 'fork';
  const pred = scoped.find(e => e.seq === incoming.seq - 1);
  const succ = scoped.find(e => e.seq === incoming.seq + 1);
  if (pred && incoming.prev !== pred.cid) return 'fork';
  if (succ && succ.prev !== undefined && succ.prev !== incoming.cid) return 'fork';
  if (pred) return 'ok';
  if (incoming.seq === 1) return 'ok';
  return 'gap';
}

export function sortMessagesForDisplay<T extends { readonly createdAtClaim: string; readonly senderDeviceId: string; readonly seq: number }>(
  messages: readonly T[],
): T[] {
  return [...messages].sort((a, b) => {
    const ta = Date.parse(a.createdAtClaim);
    const tb = Date.parse(b.createdAtClaim);
    const aValid = Number.isFinite(ta);
    const bValid = Number.isFinite(tb);
    if (!aValid || !bValid) {
      if (aValid !== bValid) return aValid ? -1 : 1;
    } else if (ta !== tb) {
      return ta - tb;
    }
    if (a.senderDeviceId !== b.senderDeviceId) {
      return a.senderDeviceId < b.senderDeviceId ? -1 : 1;
    }
    if (a.seq !== b.seq) {
      return a.seq - b.seq;
    }
    return a.createdAtClaim < b.createdAtClaim ? -1 : a.createdAtClaim > b.createdAtClaim ? 1 : 0;
  });
}
