// F08.S01.M01 Private Messaging & Relay Mailboxes: all 15 commands & queries, repos, events,
// per-device author chains, per-recipient delivery rows, and MailboxPort implementation.
import {
  appError,
  defineCommand,
  defineEvent,
  defineQuery,
  defineRepo,
  err,
  isDecodableDid,
  ok,
  receivedFrom,
  timestamp,
  uuidv7String as uuidv7,
  z,
  type AppError,
  type CommandContext,
  type QueryContext,
  type ReadScope,
  type Result,
  type WriteScope,
} from '@classrup/kernel';
import {
  encodeBase64url,
  jcs,
  publicKeyFromDid,
  sha256,
  type SealedRecipientTarget,
  type StatementSigner,
} from '@classrup/security';
import { resolveEffectiveThread, threadRepo } from '../threads/index.ts';
import {
  DEFAULT_MAX_ENVELOPE_BYTES,
  MAILBOX_TTL_MS,
  MAX_ATTACHMENTS,
  MAX_CHAT_WRAPPER_BYTES,
  MAX_MAILBOX_ENVELOPES,
  MAX_PENDING_REQUESTS_PER_DID,
  MAX_PENDING_REQUESTS_TOTAL,
  MAX_PLAINTEXT_BYTES,
  MESSAGE_DELETE_TYPE,
  MESSAGE_RECEIPT_TYPE,
  MESSAGE_TYPE,
  NONCE_REPLAY_WINDOW_MS,
  UNKNOWN_SENDER_CAPACITY_RATIO,
  checkDeviceChain,
  deriveMessageSyncState,
  expiresAtFor,
  isEnvelopeExpired,
  messageEnvelopeSchema,
  messageReceiptSchema,
  privateMessageErrors,
  replyMailboxSchema,
  sealedWrapperSchema,
  signMessageReceipt,
  sortMessagesForDisplay,
  validateMailboxPutGuard,
  validateSealedWrapper,
  verifyMessageReceipt,
  wrappedKeySchema,
  type DeliverySyncState,
  type MessageEnvelope,
  type ReplyMailbox,
  type SealedWrapper,
} from './envelope.ts';
import {
  QUARANTINE_REASONS,
  encryptAndSignMessage,
  rewrapMessageEnvelope,
  sealMessageWrapper,
  signMessageDelete,
  unsealMessageWrapper,
  verifyAndDecryptMessage,
  verifyMailboxClose,
  verifyMessageDelete,
  type QuarantineReason,
} from './e2ee.ts';

const encoder = new TextEncoder();
const B64URL_16_RE = /^[A-Za-z0-9_-]{22}$/;
const B64URL_64_RE = /^[A-Za-z0-9_-]{86}$/;
const CID_RE = /^sha256-[A-Za-z0-9_-]{43}$/;
const RELAY_ID_RE = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/;
const verifiedDid = z.string().max(128).refine(isDecodableDid, { params: { code: 'INVALID_DID_KEY' } });

export const DEFAULT_MAX_MAILBOX_BYTES = 50 * 1024 * 1024;
export const MAX_ACTIVE_MAILBOXES_PER_RELAY = 3;
export const MAX_MAILBOX_DEVICE_KEYS = 10;
export const MAX_CONTACT_HASHES = 2000;
export const MAILBOX_ROTATE_INTERVAL_MS = 30 * 86_400_000;
export const MAX_MESSAGES_PER_MINUTE_UX = 60;
export const MAX_MESSAGES_PER_DAY_UX = 1000;
export const MAX_PUTS_PER_HOUR_PER_KEY = 120;
const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export const relayReceiptSchema = z.strictObject({
  relayId: z.string().regex(RELAY_ID_RE),
  keyId: z.string().min(1).max(256),
  destination: z.string().min(1).max(512),
  digest: z.string().regex(CID_RE),
  receivedAt: timestamp(),
  epoch: z.int().min(0),
  seq: z.int().min(0),
  sig: z.string().regex(B64URL_64_RE),
});
export type RelayReceipt = z.output<typeof relayReceiptSchema>;

export const deliveryRowSchema = z.strictObject({
  recipientDid: verifiedDid,
  mailboxId: z.string().regex(B64URL_16_RE),
  relayId: z.string().regex(RELAY_ID_RE),
  outboxEntryId: z.string().min(1).max(128).optional(),
  syncState: z.enum(['prepared', 'transport_acknowledged', 'peer_accepted', 'failed', 'expired', 'cancelled']),
  relayReceipt: relayReceiptSchema.optional(),
  receiptCid: z.string().regex(CID_RE).optional(),
  lastError: z.string().max(128).optional(),
});
export type StoredDeliveryRow = z.output<typeof deliveryRowSchema>;

export const messageRecordSchema = z.strictObject({
  id: z.string().min(1).max(128),
  tenantId: z.string().min(1).max(128),
  threadId: z.string().min(1).max(128),
  direction: z.enum(['outbound', 'inbound']),
  senderDid: verifiedDid,
  senderDeviceId: z.string().min(1).max(128),
  seq: z.int().min(1),
  prev: z.string().regex(CID_RE).nullable(),
  messageCid: z.string().regex(CID_RE),
  alg: z.literal('xchacha20poly1305-x25519-v1'),
  nonce: z.string().max(64).optional(),
  ciphertext: z.string().max(20_000).optional(),
  keyCommitment: z.string().max(64).optional(),
  wrappedKeys: z.array(wrappedKeySchema).max(64).optional(),
  senderSignature: z.string().max(128).optional(),
  envelope: messageEnvelopeSchema.optional(),
  body: z.string().max(MAX_PLAINTEXT_BYTES).optional(),
  replyToId: z.string().min(1).max(128).optional(),
  attachmentIds: z.array(z.string().min(1).max(128)).max(MAX_ATTACHMENTS).optional(),
  receiptsRequested: z.boolean(),
  deliveries: z.array(deliveryRowSchema).max(64).optional(),
  syncState: z.enum(['local_committed', 'prepared', 'transport_acknowledged', 'peer_accepted', 'failed']).optional(),
  status: z.enum(['active', 'pending_verification', 'quarantined', 'deleted']),
  quarantineReason: z.enum(QUARANTINE_REASONS).optional(),
  staleKeyWarning: z.boolean().optional(),
  createdAtClaim: timestamp(),
  receivedAt: timestamp().optional(),
  relayReceipt: relayReceiptSchema.optional(),
  deletedAt: timestamp().optional(),
  replyMailboxes: z.array(replyMailboxSchema).min(1).max(3),
});
export type MessageRecord = z.output<typeof messageRecordSchema>;

export const messageRepo = defineRepo({
  type: 'comms.message',
  schema: messageRecordSchema,
  indexes: {
    thread: d => d.threadId,
    threadDevice: d => `${d.threadId}/${d.senderDeviceId}`,
    cid: d => d.messageCid,
    status: d => d.status,
  },
});

export const messageReceiptRecordSchema = z.strictObject({
  messageId: z.string().min(1).max(128),
  messageCid: z.string().regex(CID_RE),
  recipientDid: verifiedDid,
  recipientDeviceId: z.string().min(1).max(128),
  kind: z.enum(['delivered', 'read']),
  signedAt: timestamp(),
  statement: messageReceiptSchema,
});
export type MessageReceiptRecord = z.output<typeof messageReceiptRecordSchema>;

export const messageReceiptRepo = defineRepo({
  type: 'comms.message_receipt',
  schema: messageReceiptRecordSchema,
  indexes: {
    message: d => d.messageId,
  },
});

export const ownMailboxRecordSchema = z.strictObject({
  relayId: z.string().regex(RELAY_ID_RE),
  mailboxId: z.string().regex(B64URL_16_RE),
  status: z.enum(['active', 'forwarding', 'closed']),
  registeredAt: timestamp(),
  rotateAt: timestamp(),
  previousMailboxId: z.string().regex(B64URL_16_RE).optional(),
  forwardUntil: timestamp().optional(),
});
export type OwnMailboxRecord = z.output<typeof ownMailboxRecordSchema>;

export const ownMailboxRepo = defineRepo({
  type: 'comms.own_mailbox',
  schema: ownMailboxRecordSchema,
  indexes: {
    relay: d => d.relayId,
    status: d => d.status,
  },
});

export const messageRateRepo = defineRepo({
  type: 'comms.message_rate',
  schema: z.strictObject({
    minuteCount: z.int().min(0),
    minuteStart: timestamp(),
    dayCount: z.int().min(0),
    dayStart: timestamp(),
  }),
  indexes: {},
});

// Relay-side mailbox tables (no sender identifier stored on MailboxEnvelope!).
export const mailboxRecordSchema = z.strictObject({
  mailboxId: z.string().regex(B64URL_16_RE),
  tenantId: z.string().min(1).max(128),
  ownerDid: verifiedDid,
  deviceKeyIds: z.array(z.string().min(1).max(128)).min(1).max(MAX_MAILBOX_DEVICE_KEYS),
  contactHashes: z.array(z.string().min(1).max(128)).max(MAX_CONTACT_HASHES).optional(),
  contactSalt: z.string().min(1).max(128).optional(),
  pushTarget: z.string().min(1).max(512).optional(),
  status: z.enum(['active', 'forwarding', 'closed']),
  rotatedTo: z.string().regex(B64URL_16_RE).optional(),
  forwardUntil: timestamp().optional(),
  unknownPutsDayStart: timestamp().optional(),
  unknownPutsToday: z.int().min(0).default(0),
  createdAt: timestamp(),
  closedAt: timestamp().optional(),
});
export type MailboxRecord = z.output<typeof mailboxRecordSchema>;

export const mailboxRepo = defineRepo({
  type: 'comms.mailbox',
  schema: mailboxRecordSchema,
  indexes: {
    owner: d => d.ownerDid,
    ownerStatus: d => `${d.ownerDid}/${d.status}`,
  },
});

export const mailboxEnvelopeRecordSchema = z.strictObject({
  id: uuidv7(),
  tenantId: z.string().min(1).max(128),
  mailboxId: z.string().regex(B64URL_16_RE),
  v: z.literal(1),
  wrapper: sealedWrapperSchema,
  size: z.int().min(256),
  digest: z.string().regex(CID_RE),
  senderClass: z.enum(['contact', 'unknown']),
  receivedAt: timestamp(),
  receipt: relayReceiptSchema,
  expiresAt: timestamp(),
});
export type MailboxEnvelopeRecord = z.output<typeof mailboxEnvelopeRecordSchema>;

export const mailboxEnvelopeRepo = defineRepo({
  type: 'comms.mailbox_envelope',
  schema: mailboxEnvelopeRecordSchema,
  indexes: {
    mailbox: d => d.mailboxId,
    mailboxDigest: d => `${d.mailboxId}/${d.digest}`,
  },
});

export const mailboxWriterRepo = defineRepo({
  type: 'comms.mailbox_writer',
  schema: z.strictObject({
    mailboxId: z.string().regex(B64URL_16_RE),
    requestKeyHash: z.string().min(1).max(128),
    firstPutAt: timestamp(),
    hourStart: timestamp(),
    putsThisHour: z.int().min(0),
  }),
  indexes: {
    mailbox: d => d.mailboxId,
    writerKey: d => d.requestKeyHash,
  },
});

export const mailboxNonceRepo = defineRepo({
  type: 'comms.mailbox_nonce',
  schema: z.strictObject({
    keyid: z.string().min(1).max(256),
    nonce: z.string().min(1).max(256),
    seenAt: timestamp(),
  }),
  indexes: {},
});

// Events produced by F08.S01.M01.
export const messageSentEvent = defineEvent(
  'comms.message.sent',
  1,
  'P2',
  z.strictObject({
    messageId: z.string().min(1).max(128),
    messageCid: z.string().regex(CID_RE),
    threadId: z.string().min(1).max(128),
    senderDeviceId: z.string().min(1).max(128),
    seq: z.int().min(1),
    recipientDid: verifiedDid,
    mailboxId: z.string().regex(B64URL_16_RE),
    relayId: z.string().regex(RELAY_ID_RE),
    relayReceivedAt: timestamp(),
  }),
);

export const messageDeletedEvent = defineEvent(
  'comms.message.deleted',
  1,
  'P2',
  z.strictObject({
    messageId: z.string().min(1).max(128),
    messageCid: z.string().regex(CID_RE),
    threadId: z.string().min(1).max(128),
    senderDid: verifiedDid,
    senderDeviceId: z.string().min(1).max(128),
    seq: z.int().min(1),
    reason: z.enum(['author', 'recipient', 'purge', 'vault_wipe']),
    syncStateAtDelete: z.enum(['local_committed', 'prepared', 'transport_acknowledged', 'peer_accepted', 'failed']),
    attachmentIds: z.array(z.string().min(1).max(128)).max(MAX_ATTACHMENTS),
  }),
);

export const messageReceivedEvent = defineEvent(
  'comms.message.received',
  1,
  'P2',
  z.strictObject({
    messageId: z.string().min(1).max(128),
    messageCid: z.string().regex(CID_RE),
    threadId: z.string().min(1).max(128),
    senderDid: verifiedDid,
    senderDeviceId: z.string().min(1).max(128),
    seq: z.int().min(1),
    receivedAt: timestamp(),
  }),
);

export const mailboxEnvelopesAcknowledgedEvent = defineEvent(
  'comms.mailbox.envelopes_acknowledged',
  1,
  'P2',
  z.strictObject({
    mailboxId: z.string().regex(B64URL_16_RE),
    digests: z.array(z.string().regex(CID_RE)).max(100),
  }),
);

export interface TenantMailboxLimits {
  readonly maxEnvelopeBytes: number;
  readonly maxMailboxBytesPerRecipient: number;
}

export interface MailboxArrivalHook {
  onArrival(input: {
    readonly userDid: string;
    readonly channel: 'push';
    readonly category: 'activity';
    readonly templateKey: 'notify.tpl.activity.wake';
    readonly hookSource: 'mailbox';
  }): void | Promise<void>;
}

export interface RelayStatementSourcePort {
  listForOwner(
    tx: ReadScope,
    params: { readonly ownerDid: string; readonly sinceIssuedAt?: string },
  ): readonly { readonly envelope: unknown; readonly issuedAt: string }[];
}

export interface MailboxPort {
  put(params: {
    readonly relayId: string;
    readonly mailboxId: string;
    readonly recipientDid: string;
    readonly recipients: readonly SealedRecipientTarget[];
    readonly envelope: unknown;
    readonly senderRequestKey: string;
    readonly sentAt: string;
  }): Promise<Result<{ readonly envelopeId: string; readonly receipt: RelayReceipt }, AppError>>;
  fetch(params: {
    readonly mailboxId: string;
    readonly recipientDeviceId: string;
    readonly recipientEd25519Seed: Uint8Array;
    readonly recipientEd25519PublicKey: Uint8Array;
    readonly afterEnvelopeId?: string;
    readonly limit?: number;
  }): Promise<Result<{ readonly items: readonly { readonly envelopeId: string; readonly envelope: unknown; readonly senderRequestKey: string; readonly receipt: RelayReceipt }[]; readonly next?: string }, AppError>>;
  ack(params: { readonly mailboxId: string; readonly envelopeIds: readonly string[] }): Promise<Result<{ readonly deleted: number }, AppError>>;
}

export interface PrivateMessagingOptions {
  // Vault-side dependencies (optional when instantiated on a relay-only node)
  localPrincipal?(): string;
  deviceId?(): string;
  deviceSigner?(): StatementSigner;
  deviceEd25519Seed?(): Uint8Array;
  deviceEd25519PublicKey?(): Uint8Array;
  requestKeyForRelay?(relayId: string): string;
  /** Resolves active Ed25519 device keys from a principal's root-signed portable identity document. */
  recipientDeviceKeys?(tx: ReadScope, did: string): readonly SealedRecipientTarget[];
  /** Checks ONLY the local principal's own block list (F07.S02.M02). */
  isBlockedByLocal?(tx: ReadScope, did: string): boolean;
  /** Resolves sender device public key & status for inbound envelopes. */
  senderKeyFor?(env: MessageEnvelope): Promise<Uint8Array | undefined>;
  senderKeyStatus?(env: MessageEnvelope): Promise<'active' | 'revoked' | 'unknown'>;
  /** Optional in-memory store for message keys (needed if resend rebuilds wrappedKeys). */
  messageKeyFor?(messageId: string): Uint8Array | undefined;
  onMessageKeyCreated?(messageId: string, key: Uint8Array): void;
  // Relay-side dependencies (optional when instantiated on a vault-only node)
  readonly relayId?: string;
  relaySigner?(): StatementSigner;
  relayKeyId?(): string;
  tenantLimits?(tenantId: string): TenantMailboxLimits;
  /** Verifies an RFC 9421 request signature / authenticated keyid for relay mailbox operations. */
  authenticatedKeyId?(ctx: CommandContext | QueryContext): string | undefined;
  /** Resolves the Ed25519 public key for a registered device key ID on the relay (for deliver_relay_statement). */
  devicePublicKeyForId?(keyId: string): Uint8Array | undefined;
  /** Checks whether the caller is an in-process relay operator (never true over HTTP). */
  isInProcessOperator?(ctx: CommandContext): boolean;
  /** Checks F12.S03.M04 new_mailbox_recipients_per_day graduated limit for a request key. */
  checkNewRecipientLimit?(tx: ReadScope, requestKeyHash: string, nowMs: number): boolean;
  readonly arrivalHook?: MailboxArrivalHook;
  readonly relayStatementSources?: readonly RelayStatementSourcePort[];
}

function randomMailboxId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return encodeBase64url(bytes);
}

function hashSalted(salt: string, value: string): string {
  return encodeBase64url(sha256(encoder.encode(`${salt}\0${value}`)));
}

function hashRequestKey(keyid: string): string {
  return encodeBase64url(sha256(encoder.encode(`classrup.comms.reqkey.v1\0${keyid}`)));
}

async function issueRelayReceipt(
  relayId: string,
  keyId: string,
  signer: StatementSigner,
  destination: string,
  digest: string,
  receivedAt: string,
  seq: number,
): Promise<RelayReceipt> {
  const unsigned = { relayId, keyId, destination, digest, receivedAt, epoch: 1, seq };
  const sig = encodeBase64url(await signer.sign(encoder.encode(jcs(unsigned))));
  return { ...unsigned, sig };
}

const provenanceSchema = z.strictObject({
  via: z.array(z.string().min(1).max(253)).max(16).default([]),
  originRelay: z.string().min(1).max(253).optional(),
  relayReceipt: relayReceiptSchema.optional(),
});

export function privateMessagingDefinitions(options: PrivateMessagingOptions = {}) {
  const isLocal = (ctx: CommandContext | QueryContext): boolean => {
    const me = options.localPrincipal?.();
    return Boolean(me && ctx.actor.kind === 'user' && ctx.actor.id === me);
  };

  const limitsFor = (tenantId: string): TenantMailboxLimits =>
    options.tenantLimits?.(tenantId) ?? {
      maxEnvelopeBytes: DEFAULT_MAX_ENVELOPE_BYTES,
      maxMailboxBytesPerRecipient: DEFAULT_MAX_MAILBOX_BYTES,
    };

  const callerKeyId = (ctx: CommandContext | QueryContext): string | undefined =>
    options.authenticatedKeyId?.(ctx) ?? (ctx.actor.kind === 'user' ? ctx.actor.id : undefined);

  const ownActiveMailboxes = (tx: ReadScope): ReplyMailbox[] => {
    const page = tx.repo(ownMailboxRepo).query({ where: { status: 'active' }, limit: 10 });
    if (!page.ok) return [];
    const byRelay = new Map<string, ReplyMailbox>();
    for (const row of page.value.items) {
      if (!byRelay.has(row.data.relayId) && byRelay.size < 3) {
        byRelay.set(row.data.relayId, { relayId: row.data.relayId, mailboxId: row.data.mailboxId });
      }
    }
    return [...byRelay.values()];
  };

  // ------------------------------------------------------------------ 1. comms.message.send
  const send = defineCommand({
    name: 'comms.message.send',
    module: 'F08.S01.M01',
    capability: 'comms.message.send',
    surface: 'vault',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      messageId: z.string().min(1).max(128),
      threadId: z.string().min(1).max(128),
      body: z.string().min(1).max(MAX_PLAINTEXT_BYTES * 2),
      replyToId: z.string().min(1).max(128).optional(),
      attachmentIds: z.array(z.string().min(1).max(128)).max(MAX_ATTACHMENTS).optional(),
      receiptsRequested: z.boolean().optional(),
    }),
    async handler(ctx, input) {
      if (!isLocal(ctx) || !options.localPrincipal || !options.deviceSigner) {
        return err(appError('FORBIDDEN'));
      }
      const me = options.localPrincipal();
      const signer = options.deviceSigner();
      const senderDeviceId = options.deviceId?.() ?? signer.principal;

      // V02: UTF-8 byte cap of 8192 bytes before any work.
      const bodyBytes = encoder.encode(input.body);
      if (bodyBytes.length === 0) return err(appError('VALIDATION_FAILED'));
      if (bodyBytes.length > MAX_PLAINTEXT_BYTES) return err(appError('PAYLOAD_TOO_LARGE'));

      // Idempotent replay on messageId.
      const msgRepo = ctx.tx.repo(messageRepo);
      const existing = msgRepo.get(input.messageId);
      if (existing) {
        if (existing.data.senderDid !== me || existing.data.threadId !== input.threadId) {
          return err(appError('CONFLICT_STATE'));
        }
        return ok({
          messageId: existing.id,
          messageCid: existing.data.messageCid,
          senderDeviceId: existing.data.senderDeviceId,
          seq: existing.data.seq,
          syncState: existing.data.syncState ?? ('local_committed' as const),
          revision: existing.revision,
        });
      }

      // V03: thread must exist, be active (or superseded < 7d), and actor must be a current participant.
      const threadRow = resolveEffectiveThread(ctx.tx, input.threadId, ctx.clock.now());
      if (!threadRow || threadRow.data.status !== 'active') {
        return err(appError('NOT_FOUND'));
      }
      const activeParticipants = threadRow.data.participants.filter(p => p.leftAt === undefined);
      if (!activeParticipants.some(p => p.did === me)) {
        return err(appError('NOT_FOUND'));
      }

      // V04: local principal has not blocked any recipient in its own block list.
      const otherParticipants = activeParticipants.filter(p => p.did !== me);
      for (const other of otherParticipants) {
        if (options.isBlockedByLocal?.(ctx.tx, other.did)) {
          return err(appError('BLOCKED_PARTY'));
        }
      }

      // V07: replyToId, when set, refers to a message in the same thread.
      if (input.replyToId) {
        const replyTarget = msgRepo.get(input.replyToId);
        if (!replyTarget || replyTarget.data.threadId !== threadRow.id) {
          return err(appError('VALIDATION_FAILED', { fields: [{ path: 'replyToId', code: 'reply_target_not_in_thread' }] }));
        }
      }

      // V09: sender vault UX guard (60/min and 1000/day).
      const rateRepo = ctx.tx.repo(messageRateRepo);
      const rate = rateRepo.get(me);
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const minReset = !rate || nowMs - Date.parse(rate.data.minuteStart) >= MINUTE_MS;
      const dayReset = !rate || nowMs - Date.parse(rate.data.dayStart) >= DAY_MS;
      const minuteCount = minReset ? 0 : rate.data.minuteCount;
      const dayCount = dayReset ? 0 : rate.data.dayCount;
      if (minuteCount >= MAX_MESSAGES_PER_MINUTE_UX || dayCount >= MAX_MESSAGES_PER_DAY_UX) {
        return err(appError('RATE_LIMITED', { retryAfterMs: minuteCount >= MAX_MESSAGES_PER_MINUTE_UX ? MINUTE_MS : DAY_MS }));
      }
      const savedRate = rateRepo.put(
        me,
        {
          minuteCount: minuteCount + 1,
          minuteStart: minReset ? nowIso : rate.data.minuteStart,
          dayCount: dayCount + 1,
          dayStart: dayReset ? nowIso : rate.data.dayStart,
        },
        { expectedRevision: rate?.revision ?? 0 },
      );
      if (!savedRate.ok) return savedRate;

      // V21: replyMailboxes from own active mailboxes (1..3 distinct relays).
      const replyMailboxes = ownActiveMailboxes(ctx.tx);
      if (replyMailboxes.length === 0) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'replyMailboxes', code: 'no_active_mailbox' }] }));
      }

      // Allocate next per-device author chain position (threadId, senderDeviceId).
      const chainPage = msgRepo.query({ where: { threadDevice: `${threadRow.id}/${senderDeviceId}` }, limit: 500 });
      if (!chainPage.ok) return chainPage;
      let highestSeq = 0;
      let prevCid: string | null = null;
      for (const row of chainPage.value.items) {
        if (row.data.seq > highestSeq) {
          highestSeq = row.data.seq;
          prevCid = row.data.messageCid;
        }
      }
      const seq = highestSeq + 1;

      // Collect recipient device targets (including own devices so user's other devices can read).
      const deviceTargets: SealedRecipientTarget[] = [];
      const seenDeviceIds = new Set<string>();
      const addDevicesFor = (did: string) => {
        const resolved = options.recipientDeviceKeys?.(ctx.tx, did);
        if (resolved && resolved.length > 0) {
          for (const d of resolved) {
            if (!seenDeviceIds.has(d.deviceId)) {
              seenDeviceIds.add(d.deviceId);
              deviceTargets.push(d);
            }
          }
        } else {
          // Fallback to principal's root did:key Ed25519 key when no device directory is injected.
          if (!seenDeviceIds.has(did)) {
            seenDeviceIds.add(did);
            deviceTargets.push({ deviceId: did, ed25519PublicKey: publicKeyFromDid(did) });
          }
        }
      };
      addDevicesFor(me);
      for (const other of otherParticipants) addDevicesFor(other.did);

      const encrypted = await encryptAndSignMessage({
        signer,
        messageId: input.messageId,
        threadId: threadRow.id,
        senderDid: me,
        senderDeviceId,
        seq,
        prev: prevCid,
        body: input.body,
        recipients: deviceTargets,
        replyMailboxes,
        createdAtClaim: nowIso,
        receiptsRequested: input.receiptsRequested ?? false,
        ...(input.replyToId !== undefined ? { replyToId: input.replyToId } : {}),
        ...(input.attachmentIds !== undefined ? { attachmentIds: input.attachmentIds } : {}),
      });
      if (!encrypted.ok) return encrypted;

      const { envelope, messageKey } = encrypted.value;
      options.onMessageKeyCreated?.(input.messageId, messageKey.slice());
      messageKey.fill(0);

      // Build per-recipient delivery rows from thread roster's verified replyMailboxes.
      const deliveries: StoredDeliveryRow[] = [];
      for (const other of otherParticipants) {
        for (const mb of other.replyMailboxes ?? []) {
          const entry = ctx.tx.sync.enqueue(`${mb.relayId}/mailbox/${mb.mailboxId}`, envelope);
          deliveries.push({
            recipientDid: other.did,
            mailboxId: mb.mailboxId,
            relayId: mb.relayId,
            outboxEntryId: entry.id,
            syncState: 'prepared',
          });
        }
      }

      const record: MessageRecord = {
        id: input.messageId,
        tenantId: ctx.tenantId,
        threadId: threadRow.id,
        direction: 'outbound',
        senderDid: me,
        senderDeviceId,
        seq,
        prev: prevCid,
        messageCid: envelope.cid,
        alg: envelope.alg,
        nonce: envelope.nonce,
        ciphertext: envelope.ciphertext,
        keyCommitment: envelope.keyCommitment,
        wrappedKeys: envelope.wrappedKeys,
        senderSignature: envelope.sig,
        envelope,
        body: input.body,
        ...(input.replyToId !== undefined ? { replyToId: input.replyToId } : {}),
        ...(input.attachmentIds !== undefined ? { attachmentIds: [...input.attachmentIds] } : {}),
        receiptsRequested: envelope.receiptsRequested,
        deliveries,
        syncState: deliveries.length > 0 ? 'prepared' : 'local_committed',
        status: 'active',
        createdAtClaim: nowIso,
        replyMailboxes,
      };

      const saved = msgRepo.put(input.messageId, record, { expectedRevision: 0 });
      if (!saved.ok) return saved;

      return ok({
        messageId: input.messageId,
        messageCid: envelope.cid,
        senderDeviceId,
        seq,
        syncState: 'local_committed' as const,
        revision: saved.value.revision,
      });
    },
  });

  // ------------------------------------------------------------------ 2. comms.message.resend
  const resend = defineCommand({
    name: 'comms.message.resend',
    module: 'F08.S01.M01',
    capability: 'comms.message.send',
    surface: 'vault',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      messageId: z.string().min(1).max(128),
      recipientDids: z.array(verifiedDid).min(1).max(64).optional(),
    }),
    async handler(ctx, input) {
      if (!isLocal(ctx) || !options.localPrincipal) return err(appError('FORBIDDEN'));
      const me = options.localPrincipal();
      const repo = ctx.tx.repo(messageRepo);
      const row = repo.get(input.messageId);
      if (!row || row.data.direction !== 'outbound' || row.data.senderDid !== me) {
        return err(appError('NOT_FOUND'));
      }
      if (row.data.status === 'deleted' || !row.data.envelope) {
        return err(appError('CONFLICT_STATE'));
      }

      const targetSet = input.recipientDids ? new Set(input.recipientDids) : undefined;
      for (const d of targetSet ?? []) {
        if (options.isBlockedByLocal?.(ctx.tx, d)) {
          return err(appError('BLOCKED_PARTY'));
        }
      }

      // Reuse identical signed envelope; optionally rebuild ONLY wrappedKeys if messageKey is available.
      let envelope = row.data.envelope;
      const savedKey = options.messageKeyFor?.(row.id);
      if (savedKey && options.recipientDeviceKeys) {
        const recipients: SealedRecipientTarget[] = [];
        const seen = new Set<string>();
        const targetDids = new Set([me, ...(row.data.deliveries ?? []).map(d => d.recipientDid), ...(input.recipientDids ?? [])]);
        for (const did of targetDids) {
          for (const dev of options.recipientDeviceKeys(ctx.tx, did)) {
            if (!seen.has(dev.deviceId)) {
              seen.add(dev.deviceId);
              recipients.push(dev);
            }
          }
        }
        if (recipients.length > 0) {
          const rewrapped = await rewrapMessageEnvelope({ envelope, messageKey: savedKey, recipients });
          if (rewrapped.ok) envelope = rewrapped.value;
        }
      }

      const updatedDeliveries: StoredDeliveryRow[] = (row.data.deliveries ?? []).map(d => {
        if (targetSet && !targetSet.has(d.recipientDid)) return d;
        if (d.syncState !== 'failed' && d.syncState !== 'expired') return d;
        const entry = ctx.tx.sync.enqueue(`${d.relayId}/mailbox/${d.mailboxId}`, envelope);
        const { lastError: _err, ...rest } = d;
        return { ...rest, outboxEntryId: entry.id, syncState: 'prepared' as DeliverySyncState };
      });

      const aggregate = deriveMessageSyncState(updatedDeliveries);
      const saved = repo.put(
        row.id,
        {
          ...row.data,
          wrappedKeys: envelope.wrappedKeys,
          envelope,
          deliveries: updatedDeliveries,
          syncState: aggregate.syncState,
        },
        { expectedRevision: row.revision },
      );
      if (!saved.ok) return saved;

      return ok({
        messageId: row.id,
        messageCid: row.data.messageCid,
        deliveries: updatedDeliveries.map(d => ({ recipientDid: d.recipientDid, syncState: d.syncState })),
      });
    },
  });

  // ------------------------------------------------------------------ 3. comms.message.delete
  const deleteMessage = defineCommand({
    name: 'comms.message.delete',
    module: 'F08.S01.M01',
    capability: 'comms.message.delete',
    surface: 'vault',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      messageId: z.string().min(1).max(128),
      expectedRevision: z.int().min(1),
    }),
    async handler(ctx, input) {
      if (!isLocal(ctx) || !options.localPrincipal || !options.deviceSigner) return err(appError('FORBIDDEN'));
      const me = options.localPrincipal();
      const repo = ctx.tx.repo(messageRepo);
      const row = repo.get(input.messageId);
      if (!row) return err(appError('NOT_FOUND'));
      if (row.data.senderDid !== me) return err(appError('FORBIDDEN'));
      if (row.data.status === 'deleted') {
        if (row.revision === input.expectedRevision) {
          return ok({ messageId: row.id, revision: row.revision, deletedAt: row.data.deletedAt! });
        }
        return err(appError('CONFLICT_STATE'));
      }
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }

      const deletedAt = ctx.clock.iso();
      const syncStateAtDelete = row.data.syncState ?? 'local_committed';
      const attachmentIds = [...(row.data.attachmentIds ?? [])];

      const deliveries = (row.data.deliveries ?? []).map(d =>
        d.syncState === 'prepared' || d.syncState === 'failed' || d.syncState === 'expired'
          ? { ...d, syncState: 'cancelled' as DeliverySyncState }
          : d,
      );

      // Sign remote delete request for rows that already reached transport_acknowledged or peer_accepted.
      const deliveredRows = deliveries.filter(d => d.syncState === 'transport_acknowledged' || d.syncState === 'peer_accepted');
      if (deliveredRows.length > 0) {
        const delStmt = await signMessageDelete(options.deviceSigner(), {
          messageId: row.id,
          messageCid: row.data.messageCid,
          threadId: row.data.threadId,
          senderDid: me,
          senderDeviceId: options.deviceId?.() ?? options.deviceSigner().principal,
          deletedAtClaim: deletedAt,
        });
        for (const d of deliveredRows) {
          ctx.tx.sync.enqueue(`${d.relayId}/mailbox/${d.mailboxId}`, delStmt);
        }
      }

      // Erase plaintext, ciphertext, keyCommitment, wrappedKeys -> tombstone only.
      const tombstone: MessageRecord = {
        id: row.data.id,
        tenantId: row.data.tenantId,
        threadId: row.data.threadId,
        direction: row.data.direction,
        senderDid: row.data.senderDid,
        senderDeviceId: row.data.senderDeviceId,
        seq: row.data.seq,
        prev: row.data.prev,
        messageCid: row.data.messageCid,
        alg: row.data.alg,
        receiptsRequested: row.data.receiptsRequested,
        ...(deliveries.length > 0 ? { deliveries } : {}),
        ...(row.data.syncState ? { syncState: row.data.syncState } : {}),
        status: 'deleted',
        createdAtClaim: row.data.createdAtClaim,
        deletedAt,
        replyMailboxes: row.data.replyMailboxes,
      };

      const saved = repo.put(row.id, tombstone, { expectedRevision: row.revision });
      if (!saved.ok) return saved;

      ctx.emit(messageDeletedEvent, {
        aggregate: { type: 'message', id: row.id },
        revision: saved.value.revision,
        payload: {
          messageId: row.id,
          messageCid: row.data.messageCid,
          threadId: row.data.threadId,
          senderDid: row.data.senderDid,
          senderDeviceId: row.data.senderDeviceId,
          seq: row.data.seq,
          reason: 'author',
          syncStateAtDelete,
          attachmentIds,
        },
      });

      return ok({ messageId: row.id, revision: saved.value.revision, deletedAt });
    },
  });

  // ------------------------------------------------------------------ 4. comms.message.acknowledge
  const acknowledge = defineCommand({
    name: 'comms.message.acknowledge',
    module: 'F08.S01.M01',
    capability: 'comms.message.acknowledge',
    surface: 'vault',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      messageId: z.string().min(1).max(128),
      kind: z.enum(['delivered', 'read']),
    }),
    async handler(ctx, input) {
      if (!isLocal(ctx) || !options.localPrincipal || !options.deviceSigner) return err(appError('FORBIDDEN'));
      const me = options.localPrincipal();
      const msg = ctx.tx.repo(messageRepo).get(input.messageId);
      if (!msg || msg.data.status !== 'active' || msg.data.senderDid === me) {
        return err(appError('NOT_FOUND'));
      }
      const receiptKey = `${msg.id}/${me}/${input.kind}`;
      const rRepo = ctx.tx.repo(messageReceiptRepo);
      const existing = rRepo.get(receiptKey);
      if (existing) {
        return ok({
          messageId: existing.data.messageId,
          messageCid: existing.data.messageCid,
          kind: existing.data.kind,
          signedAt: existing.data.signedAt,
        });
      }

      const signer = options.deviceSigner();
      const recipientDeviceId = options.deviceId?.() ?? signer.principal;
      const signedAt = ctx.clock.iso();
      const receipt = await signMessageReceipt(signer, {
        messageId: msg.id,
        messageCid: msg.data.messageCid,
        recipientDid: me,
        recipientDeviceId,
        kind: input.kind,
        signedAt,
      });

      const saved = rRepo.put(
        receiptKey,
        {
          messageId: msg.id,
          messageCid: msg.data.messageCid,
          recipientDid: me,
          recipientDeviceId,
          kind: input.kind,
          signedAt,
          statement: receipt,
        },
        { expectedRevision: 0 },
      );
      if (!saved.ok) return saved;

      // Address receipt to sender's replyMailboxes carried on the message (N27).
      for (const mb of msg.data.replyMailboxes) {
        ctx.tx.sync.enqueue(`${mb.relayId}/mailbox/${mb.mailboxId}`, receipt);
      }

      return ok({ messageId: msg.id, messageCid: msg.data.messageCid, kind: input.kind, signedAt });
    },
  });

  // ------------------------------------------------------------------ 5. comms.mailbox.register
  const registerMailbox = defineCommand({
    name: 'comms.mailbox.register',
    module: 'F08.S01.M01',
    capability: 'comms.mailbox.register',
    surface: 'relay',
    idempotent: true,
    input: z.strictObject({
      ownerDid: verifiedDid,
      deviceKeyIds: z.array(z.string().min(1).max(128)).min(1).max(MAX_MAILBOX_DEVICE_KEYS),
      pushTarget: z.string().min(1).max(512).optional(),
      contactSalt: z.string().min(1).max(128).optional(),
      contactHashes: z.array(z.string().min(1).max(128)).max(MAX_CONTACT_HASHES).optional(),
    }),
    handler(ctx, input) {
      const keyid = callerKeyId(ctx);
      if (!keyid) return err(appError('UNAUTHENTICATED'));
      if (keyid !== input.ownerDid && !input.deviceKeyIds.includes(keyid)) {
        return err(appError('UNAUTHENTICATED'));
      }
      const repo = ctx.tx.repo(mailboxRepo);
      const activePage = repo.query({ where: { ownerStatus: `${input.ownerDid}/active` }, limit: MAX_ACTIVE_MAILBOXES_PER_RELAY + 1 });
      if (!activePage.ok) return activePage;
      // V16: at most 3 active mailboxes per principal at this relay.
      if (activePage.value.items.length >= MAX_ACTIVE_MAILBOXES_PER_RELAY) {
        return err(privateMessageErrors.make('COMMS_MAILBOX_LIMIT'));
      }
      const mailboxId = randomMailboxId();
      const nowIso = ctx.clock.iso();
      const saved = repo.put(
        mailboxId,
        {
          mailboxId,
          tenantId: ctx.tenantId,
          ownerDid: input.ownerDid,
          deviceKeyIds: [...new Set(input.deviceKeyIds)],
          ...(input.pushTarget !== undefined ? { pushTarget: input.pushTarget } : {}),
          ...(input.contactSalt !== undefined ? { contactSalt: input.contactSalt } : {}),
          ...(input.contactHashes !== undefined ? { contactHashes: [...input.contactHashes] } : {}),
          status: 'active',
          unknownPutsToday: 0,
          createdAt: nowIso,
        },
        { expectedRevision: 0 },
      );
      if (!saved.ok) return saved;
      const limits = limitsFor(ctx.tenantId);
      return ok({
        mailboxId,
        capacity: {
          envelopes: MAX_MAILBOX_ENVELOPES,
          bytes: limits.maxMailboxBytesPerRecipient,
          unknownShare: UNKNOWN_SENDER_CAPACITY_RATIO,
        },
      });
    },
  });

  // ------------------------------------------------------------------ 6. comms.mailbox.rotate
  const rotateMailbox = defineCommand({
    name: 'comms.mailbox.rotate',
    module: 'F08.S01.M01',
    capability: 'comms.mailbox.rotate',
    surface: 'relay',
    idempotent: true,
    input: z.strictObject({
      mailboxId: z.string().regex(B64URL_16_RE),
      deviceKeyIds: z.array(z.string().min(1).max(128)).min(1).max(MAX_MAILBOX_DEVICE_KEYS).optional(),
      pushTarget: z.string().min(1).max(512).optional(),
      contactHashes: z.array(z.string().min(1).max(128)).max(MAX_CONTACT_HASHES).optional(),
      newMailboxId: z.boolean().optional(),
      forwardDays: z.int().min(0).max(30).optional(),
      expectedRevision: z.int().min(1).optional(),
    }),
    handler(ctx, input) {
      const keyid = callerKeyId(ctx);
      if (!keyid) return err(appError('UNAUTHENTICATED'));
      const repo = ctx.tx.repo(mailboxRepo);
      const row = repo.get(input.mailboxId);
      if (!row || row.data.status === 'closed') return err(appError('NOT_FOUND'));
      if (keyid !== row.data.ownerDid && !row.data.deviceKeyIds.includes(keyid)) {
        return err(appError('UNAUTHENTICATED'));
      }
      if (input.expectedRevision !== undefined && row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }

      const nextDeviceKeys = input.deviceKeyIds ? [...new Set(input.deviceKeyIds)] : row.data.deviceKeyIds;
      const nextPushTarget = input.pushTarget ?? row.data.pushTarget;
      const nextContactHashes = input.contactHashes ? [...input.contactHashes] : row.data.contactHashes;

      if (input.newMailboxId) {
        const nextId = randomMailboxId();
        const forwardDays = input.forwardDays ?? 14;
        const forwardUntil = new Date(ctx.clock.now() + forwardDays * DAY_MS).toISOString();
        const savedOld = repo.put(
          row.id,
          {
            ...row.data,
            status: forwardDays > 0 ? 'forwarding' : 'closed',
            rotatedTo: nextId,
            ...(forwardDays > 0 ? { forwardUntil } : { closedAt: ctx.clock.iso() }),
          },
          { expectedRevision: row.revision },
        );
        if (!savedOld.ok) return savedOld;
        const savedNew = repo.put(
          nextId,
          {
            mailboxId: nextId,
            tenantId: row.data.tenantId,
            ownerDid: row.data.ownerDid,
            deviceKeyIds: nextDeviceKeys,
            ...(nextPushTarget !== undefined ? { pushTarget: nextPushTarget } : {}),
            ...(row.data.contactSalt !== undefined ? { contactSalt: row.data.contactSalt } : {}),
            ...(nextContactHashes !== undefined ? { contactHashes: nextContactHashes } : {}),
            status: 'active',
            unknownPutsToday: 0,
            createdAt: ctx.clock.iso(),
          },
          { expectedRevision: 0 },
        );
        if (!savedNew.ok) return savedNew;
        return ok({
          mailboxId: nextId,
          previousMailboxId: row.id,
          ...(forwardDays > 0 ? { forwardUntil } : {}),
          revision: savedNew.value.revision,
        });
      }

      const saved = repo.put(
        row.id,
        {
          ...row.data,
          deviceKeyIds: nextDeviceKeys,
          ...(nextPushTarget !== undefined ? { pushTarget: nextPushTarget } : {}),
          ...(nextContactHashes !== undefined ? { contactHashes: nextContactHashes } : {}),
        },
        { expectedRevision: row.revision },
      );
      if (!saved.ok) return saved;
      return ok({ mailboxId: row.id, revision: saved.value.revision });
    },
  });

  // ------------------------------------------------------------------ 7. comms.mailbox.close
  const closeMailbox = defineCommand({
    name: 'comms.mailbox.close',
    module: 'F08.S01.M01',
    capability: 'comms.mailbox.close',
    surface: 'relay',
    idempotent: true,
    input: z.strictObject({
      mailboxId: z.string().regex(B64URL_16_RE),
      closeStatement: z.unknown().optional(),
    }),
    async handler(ctx, input) {
      const repo = ctx.tx.repo(mailboxRepo);
      const row = repo.get(input.mailboxId);
      if (!row) return err(appError('NOT_FOUND'));

      if (input.closeStatement !== undefined) {
        const verified = await verifyMailboxClose(input.closeStatement, {
          expectedMailboxId: input.mailboxId,
          expectedRelayId: options.relayId ?? 'relay.local',
          allowedKeyIds: [row.data.ownerDid, ...row.data.deviceKeyIds],
          nowMs: ctx.clock.now(),
        });
        if (!verified.ok) return verified;
        const nonceKey = `${verified.value.author}\0${verified.value.payload.nonce}`;
        const nRepo = ctx.tx.repo(mailboxNonceRepo);
        if (nRepo.get(nonceKey)) return err(appError('UNAUTHENTICATED'));
        const savedNonce = nRepo.put(
          nonceKey,
          { keyid: verified.value.author, nonce: verified.value.payload.nonce, seenAt: ctx.clock.iso() },
          { expectedRevision: 0 },
        );
        if (!savedNonce.ok) return savedNonce;
      } else {
        const keyid = callerKeyId(ctx);
        if (!keyid || (keyid !== row.data.ownerDid && !row.data.deviceKeyIds.includes(keyid))) {
          return err(appError('UNAUTHENTICATED'));
        }
      }

      if (row.data.status === 'closed') {
        return ok({ mailboxId: row.id, closedAt: row.data.closedAt ?? ctx.clock.iso(), purgedEnvelopes: 0 });
      }

      // Purge all stored envelopes immediately on close.
      const envRepo = ctx.tx.repo(mailboxEnvelopeRepo);
      const envs = envRepo.query({ where: { mailbox: row.id }, limit: MAX_MAILBOX_ENVELOPES + 1 });
      if (!envs.ok) return envs;
      let purgedEnvelopes = 0;
      for (const e of envs.value.items) {
        envRepo.remove(e.id, { expectedRevision: e.revision });
        purgedEnvelopes += 1;
      }

      const closedAt = ctx.clock.iso();
      const saved = repo.put(
        row.id,
        { ...row.data, status: 'closed', closedAt },
        { expectedRevision: row.revision },
      );
      if (!saved.ok) return saved;
      return ok({ mailboxId: row.id, closedAt, purgedEnvelopes });
    },
  });

  // ------------------------------------------------------------------ 8. comms.mailbox.put
  const putMailbox = defineCommand({
    name: 'comms.mailbox.put',
    module: 'F08.S01.M01',
    capability: 'comms.mailbox.put',
    surface: 'relay',
    idempotent: true,
    input: z.strictObject({
      mailboxId: z.string().regex(B64URL_16_RE),
      wrapper: sealedWrapperSchema,
      requestKeyId: z.string().min(1).max(256).optional(),
      requestNonce: z.string().min(1).max(256).optional(),
      requestCreatedAt: timestamp().optional(),
    }),
    async handler(ctx, input) {
      const keyid = input.requestKeyId ?? callerKeyId(ctx);
      if (!keyid) return err(appError('UNAUTHENTICATED'));

      const mRepo = ctx.tx.repo(mailboxRepo);
      let mailboxRow = mRepo.get(input.mailboxId);
      const nowMs = ctx.clock.now();
      // Follow forwarding mailboxes while within forwardUntil.
      if (mailboxRow && mailboxRow.data.status === 'forwarding' && mailboxRow.data.rotatedTo) {
        const forwardUntilMs = mailboxRow.data.forwardUntil ? Date.parse(mailboxRow.data.forwardUntil) : 0;
        if (nowMs < forwardUntilMs) {
          mailboxRow = mRepo.get(mailboxRow.data.rotatedTo);
        } else {
          return err(appError('NOT_FOUND'));
        }
      }
      if (!mailboxRow || mailboxRow.data.status !== 'active') {
        return err(appError('NOT_FOUND'));
      }

      const limits = limitsFor(mailboxRow.data.tenantId);
      const validated = validateSealedWrapper(input.wrapper, {
        targetMailboxId: input.mailboxId,
        maxEnvelopeBytes: limits.maxEnvelopeBytes,
      });
      if (!validated.ok) return validated;
      const { wrapper, digest } = validated.value;

      const nonce = input.requestNonce ?? ctx.commandId;
      const requestCreatedAtMs = input.requestCreatedAt ? Date.parse(input.requestCreatedAt) : nowMs;

      // Determine senderClass without ever storing the request key on MailboxEnvelope.
      let senderClass: 'contact' | 'unknown' = 'unknown';
      if (mailboxRow.data.contactSalt && mailboxRow.data.contactHashes?.length) {
        const salted = hashSalted(mailboxRow.data.contactSalt, keyid);
        if (mailboxRow.data.contactHashes.includes(salted)) senderClass = 'contact';
      }

      // Check existing envelopes & nonces.
      const envRepo = ctx.tx.repo(mailboxEnvelopeRepo);
      const envPage = envRepo.query({ where: { mailbox: mailboxRow.id }, limit: MAX_MAILBOX_ENVELOPES + 1 });
      if (!envPage.ok) return envPage;
      const liveEnvelopes = envPage.value.items.filter(e => !isEnvelopeExpired(e.data.expiresAt, nowMs));

      const dup = liveEnvelopes.find(e => e.data.digest === digest);
      const nonceKey = `${keyid}\0${nonce}`;
      const nRepo = ctx.tx.repo(mailboxNonceRepo);
      const existingNonce = nRepo.get(nonceKey);
      const seenNonces = new Map<string, number>();
      if (existingNonce) {
        seenNonces.set(nonceKey, Date.parse(existingNonce.data.seenAt));
      }

      const dayStartMs = mailboxRow.data.unknownPutsDayStart ? Date.parse(mailboxRow.data.unknownPutsDayStart) : 0;
      const dayReset = !Number.isFinite(dayStartMs) || nowMs - dayStartMs >= DAY_MS;
      const unknownPutsToday = dayReset ? 0 : mailboxRow.data.unknownPutsToday;

      const guard = validateMailboxPutGuard(
        {
          storedCount: liveEnvelopes.length,
          storedBytes: liveEnvelopes.reduce((s, e) => s + e.data.size, 0),
          maxMailboxBytes: limits.maxMailboxBytesPerRecipient,
          unknownStoredCount: liveEnvelopes.filter(e => e.data.senderClass === 'unknown').length,
          unknownStoredBytes: liveEnvelopes.filter(e => e.data.senderClass === 'unknown').reduce((s, e) => s + e.data.size, 0),
          unknownPutsToday,
          seenDigests: new Set(liveEnvelopes.map(e => e.data.digest)),
          seenNonces,
        },
        {
          keyid,
          nonce,
          requestCreatedAtMs,
          nowMs,
          digest,
          size: wrapper.size,
          senderClass,
        },
      );
      if (!guard.ok) return guard;

      // Record (keyid, nonce) replay guard (600 s window).
      const nowIso = ctx.clock.iso();
      if (!existingNonce || nowMs - Date.parse(existingNonce.data.seenAt) >= NONCE_REPLAY_WINDOW_MS) {
        const savedNonce = nRepo.put(
          nonceKey,
          { keyid, nonce, seenAt: nowIso },
          { expectedRevision: existingNonce?.revision ?? 0 },
        );
        if (!savedNonce.ok) return savedNonce;
      }

      // Idempotent duplicate put returns the stored receipt.
      if (guard.value.duplicate && dup) {
        return ok({ envelopeId: dup.id, receipt: dup.data.receipt });
      }

      // Per-(mailbox, requestKey) hourly limit (120/h) and first-put new_mailbox_recipients_per_day (V20).
      const reqKeyHash = hashRequestKey(keyid);
      const wRepo = ctx.tx.repo(mailboxWriterRepo);
      const writerId = `${mailboxRow.id}/${reqKeyHash}`;
      const writer = wRepo.get(writerId);
      if (!writer) {
        if (options.checkNewRecipientLimit && !options.checkNewRecipientLimit(ctx.tx, reqKeyHash, nowMs)) {
          return err(appError('RATE_LIMITED', { retryAfterMs: DAY_MS }));
        }
        const savedWriter = wRepo.put(
          writerId,
          { mailboxId: mailboxRow.id, requestKeyHash: reqKeyHash, firstPutAt: nowIso, hourStart: nowIso, putsThisHour: 1 },
          { expectedRevision: 0 },
        );
        if (!savedWriter.ok) return savedWriter;
      } else {
        const hourReset = nowMs - Date.parse(writer.data.hourStart) >= HOUR_MS;
        const usedHour = hourReset ? 0 : writer.data.putsThisHour;
        if (usedHour >= MAX_PUTS_PER_HOUR_PER_KEY) {
          return err(appError('RATE_LIMITED', { retryAfterMs: HOUR_MS }));
        }
        const savedWriter = wRepo.put(
          writerId,
          {
            ...writer.data,
            hourStart: hourReset ? nowIso : writer.data.hourStart,
            putsThisHour: usedHour + 1,
          },
          { expectedRevision: writer.revision },
        );
        if (!savedWriter.ok) return savedWriter;
      }

      if (senderClass === 'unknown') {
        const savedMailbox = mRepo.put(
          mailboxRow.id,
          {
            ...mailboxRow.data,
            unknownPutsDayStart: dayReset ? nowIso : mailboxRow.data.unknownPutsDayStart ?? nowIso,
            unknownPutsToday: unknownPutsToday + 1,
          },
          { expectedRevision: mailboxRow.revision },
        );
        if (!savedMailbox.ok) return savedMailbox;
      }

      const relayId = options.relayId ?? 'relay.local';
      const destination = `${relayId}/mailbox/${mailboxRow.id}`;
      const relaySigner = options.relaySigner?.();
      const envelopeId = ctx.ids.next();
      const receipt: RelayReceipt = relaySigner
        ? await issueRelayReceipt(
            relayId,
            options.relayKeyId?.() ?? `${relayId}#k1`,
            relaySigner,
            destination,
            digest,
            nowIso,
            liveEnvelopes.length + 1,
          )
        : {
            relayId,
            keyId: options.relayKeyId?.() ?? `${relayId}#k1`,
            destination,
            digest,
            receivedAt: nowIso,
            epoch: 1,
            seq: liveEnvelopes.length + 1,
            sig: encodeBase64url(new Uint8Array(64)),
          };

      const savedEnv = envRepo.put(
        envelopeId,
        {
          id: envelopeId,
          tenantId: mailboxRow.data.tenantId,
          mailboxId: mailboxRow.id,
          v: 1,
          wrapper,
          size: wrapper.size,
          digest,
          senderClass,
          receivedAt: nowIso,
          receipt,
          expiresAt: expiresAtFor(nowIso),
        },
        { expectedRevision: 0 },
      );
      if (!savedEnv.ok) return savedEnv;

      // N17: content-free push wake hook when the owner registered a push target.
      if (mailboxRow.data.pushTarget && options.arrivalHook) {
        await options.arrivalHook.onArrival({
          userDid: mailboxRow.data.ownerDid,
          channel: 'push',
          category: 'activity',
          templateKey: 'notify.tpl.activity.wake',
          hookSource: 'mailbox',
        });
      }

      return ok({ envelopeId, receipt });
    },
  });

  // ------------------------------------------------------------------ 9. comms.mailbox.fetch
  const fetchMailbox = defineCommand({
    name: 'comms.mailbox.fetch',
    module: 'F08.S01.M01',
    capability: 'comms.mailbox.fetch',
    surface: 'relay',
    idempotent: true,
    input: z.strictObject({
      mailboxId: z.string().regex(B64URL_16_RE),
      afterEnvelopeId: uuidv7().optional(),
      limit: z.int().min(1).max(100).default(100),
    }),
    handler(ctx, input) {
      const keyid = callerKeyId(ctx);
      if (!keyid) return err(appError('UNAUTHENTICATED'));
      const mailboxRow = ctx.tx.repo(mailboxRepo).get(input.mailboxId);
      if (!mailboxRow || mailboxRow.data.status === 'closed') return err(appError('NOT_FOUND'));
      if (keyid !== mailboxRow.data.ownerDid && !mailboxRow.data.deviceKeyIds.includes(keyid)) {
        return err(appError('UNAUTHENTICATED'));
      }
      const page = ctx.tx.repo(mailboxEnvelopeRepo).query({ where: { mailbox: mailboxRow.id }, limit: MAX_MAILBOX_ENVELOPES });
      if (!page.ok) return page;
      const nowMs = ctx.clock.now();
      const sorted = page.value.items
        .map(r => r.data)
        .filter(e => !isEnvelopeExpired(e.expiresAt, nowMs))
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

      let startIdx = 0;
      if (input.afterEnvelopeId) {
        const idx = sorted.findIndex(e => e.id > input.afterEnvelopeId!);
        startIdx = idx >= 0 ? idx : sorted.length;
      }
      const slice = sorted.slice(startIdx, startIdx + input.limit);
      const next = startIdx + input.limit < sorted.length ? slice[slice.length - 1]?.id : undefined;
      return ok({
        items: slice.map(e => ({
          envelopeId: e.id,
          wrapper: e.wrapper,
          senderClass: e.senderClass,
          receivedAt: e.receivedAt,
          receipt: e.receipt,
        })),
        ...(next !== undefined ? { next } : {}),
      });
    },
  });

  // ------------------------------------------------------------------ 10. comms.mailbox.ack
  const ackMailbox = defineCommand({
    name: 'comms.mailbox.ack',
    module: 'F08.S01.M01',
    capability: 'comms.mailbox.ack',
    surface: 'relay',
    idempotent: true,
    input: z.strictObject({
      mailboxId: z.string().regex(B64URL_16_RE),
      envelopeIds: z.array(uuidv7()).min(1).max(100),
    }),
    handler(ctx, input) {
      const keyid = callerKeyId(ctx);
      if (!keyid) return err(appError('UNAUTHENTICATED'));
      const mailboxRow = ctx.tx.repo(mailboxRepo).get(input.mailboxId);
      if (!mailboxRow || mailboxRow.data.status === 'closed') return err(appError('NOT_FOUND'));
      if (keyid !== mailboxRow.data.ownerDid && !mailboxRow.data.deviceKeyIds.includes(keyid)) {
        return err(appError('UNAUTHENTICATED'));
      }
      const envRepo = ctx.tx.repo(mailboxEnvelopeRepo);
      const digests: string[] = [];
      for (const id of input.envelopeIds) {
        const row = envRepo.get(id);
        if (!row || row.data.mailboxId !== mailboxRow.id) continue;
        digests.push(row.data.digest);
        envRepo.remove(id, { expectedRevision: row.revision });
      }
      if (digests.length > 0) {
        ctx.emit(mailboxEnvelopesAcknowledgedEvent, {
          aggregate: { type: 'mailbox', id: mailboxRow.id },
          revision: mailboxRow.revision,
          payload: { mailboxId: mailboxRow.id, digests },
        });
      }
      return ok({ deleted: digests.length });
    },
  });

  // ------------------------------------------------------------------ 11. comms.message.receive
  type ReceiveMessageOutcome = {
    readonly kind: 'message' | 'receipt' | 'delete';
    readonly messageCid: string;
    readonly messageId?: string;
    readonly status: 'active' | 'quarantined' | 'deleted' | 'dropped';
  };
  const receive = defineCommand({
    name: 'comms.message.receive',
    module: 'F08.S01.M01',
    capability: 'comms.message.receive',
    surface: 'vault',
    idempotent: true,
    input: z.strictObject({
      envelope: z.unknown(),
      provenance: provenanceSchema.default({ via: [] }),
    }),
    async handler(ctx, input): Promise<Result<ReceiveMessageOutcome, AppError>> {
      if (!isLocal(ctx) || !options.localPrincipal) return err(appError('FORBIDDEN'));
      const me = options.localPrincipal();
      const raw = input.envelope;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return err(appError('VALIDATION_FAILED'));
      }
      const type = (raw as Record<string, unknown>)['type'];

      // --- Inbound classrup.comms.message_receipt/v1
      if (type === MESSAGE_RECEIPT_TYPE) {
        const parsedReceipt = messageReceiptSchema.safeParse(raw);
        if (!parsedReceipt.success) return err(appError('VALIDATION_FAILED'));
        const rec = parsedReceipt.data;
        const msgRepo = ctx.tx.repo(messageRepo);
        const msg = msgRepo.get(rec.payload.messageId);
        if (!msg) return err(privateMessageErrors.make('COMMS_MESSAGE_RECEIPT_MISMATCH'));
        const verified = await verifyMessageReceipt(rec, {
          expectedMessageCid: msg.data.messageCid,
          expectedRecipientDid: rec.payload.recipientDid,
        });
        if (!verified.ok) return verified;

        const receiptKey = `${msg.id}/${rec.payload.recipientDid}/${rec.payload.kind}`;
        const rRepo = ctx.tx.repo(messageReceiptRepo);
        if (!rRepo.get(receiptKey)) {
          const savedReceipt = rRepo.put(
            receiptKey,
            {
              messageId: msg.id,
              messageCid: rec.payload.messageCid,
              recipientDid: rec.payload.recipientDid,
              recipientDeviceId: rec.payload.recipientDeviceId,
              kind: rec.payload.kind,
              signedAt: rec.payload.signedAt,
              statement: verified.value,
            },
            { expectedRevision: 0 },
          );
          if (!savedReceipt.ok) return savedReceipt;
        }

        if (msg.data.direction === 'outbound' && msg.data.deliveries && rec.payload.kind === 'delivered') {
          const updatedDeliveries = msg.data.deliveries.map(d =>
            d.recipientDid === rec.payload.recipientDid
              ? { ...d, syncState: 'peer_accepted' as DeliverySyncState, receiptCid: verified.value.cid }
              : d,
          );
          const agg = deriveMessageSyncState(updatedDeliveries);
          const savedMsg = msgRepo.put(
            msg.id,
            { ...msg.data, deliveries: updatedDeliveries, syncState: agg.syncState },
            { expectedRevision: msg.revision },
          );
          if (!savedMsg.ok) return savedMsg;
        }
        return ok({
          kind: 'receipt' as const,
          messageCid: rec.payload.messageCid,
          messageId: rec.payload.messageId,
          status: 'active' as const,
        });
      }

      // --- Inbound classrup.comms.message_delete/v1
      if (type === MESSAGE_DELETE_TYPE) {
        const verified = await verifyMessageDelete(raw);
        if (!verified.ok) return verified;
        const del = verified.value;
        const msgRepo = ctx.tx.repo(messageRepo);
        const msg = msgRepo.get(del.payload.messageId);
        if (!msg) {
          return ok({ kind: 'delete' as const, messageCid: del.payload.messageCid, messageId: del.payload.messageId, status: 'deleted' as const });
        }
        if (msg.data.senderDid !== del.payload.senderDid || msg.data.messageCid !== del.payload.messageCid) {
          return err(privateMessageErrors.make('COMMS_MESSAGE_SIGNATURE_INVALID'));
        }
        if (msg.data.status === 'deleted') {
          return ok({ kind: 'delete' as const, messageCid: msg.data.messageCid, messageId: msg.id, status: 'deleted' as const });
        }
        const deletedAt = ctx.clock.iso();
        const saved = msgRepo.put(
          msg.id,
          {
            id: msg.data.id,
            tenantId: msg.data.tenantId,
            threadId: msg.data.threadId,
            direction: msg.data.direction,
            senderDid: msg.data.senderDid,
            senderDeviceId: msg.data.senderDeviceId,
            seq: msg.data.seq,
            prev: msg.data.prev,
            messageCid: msg.data.messageCid,
            alg: msg.data.alg,
            receiptsRequested: msg.data.receiptsRequested,
            status: 'deleted',
            createdAtClaim: msg.data.createdAtClaim,
            deletedAt,
            replyMailboxes: msg.data.replyMailboxes,
          },
          { expectedRevision: msg.revision },
        );
        if (!saved.ok) return saved;
        ctx.emit(messageDeletedEvent, {
          aggregate: { type: 'message', id: msg.id },
          revision: saved.value.revision,
          payload: {
            messageId: msg.id,
            messageCid: msg.data.messageCid,
            threadId: msg.data.threadId,
            senderDid: msg.data.senderDid,
            senderDeviceId: msg.data.senderDeviceId,
            seq: msg.data.seq,
            reason: 'author',
            syncStateAtDelete: msg.data.syncState ?? 'peer_accepted',
            attachmentIds: [...(msg.data.attachmentIds ?? [])],
          },
        });
        return ok({ kind: 'delete' as const, messageCid: msg.data.messageCid, messageId: msg.id, status: 'deleted' as const });
      }

      // --- Inbound classrup.comms.message/v1
      if (type !== MESSAGE_TYPE) {
        return err(appError('VALIDATION_FAILED'));
      }
      const parsedShape = messageEnvelopeSchema.safeParse(raw);
      if (!parsedShape.success) return err(appError('VALIDATION_FAILED'));
      const env = parsedShape.data;

      // V04 / N7: chat envelopes from DIDs the local principal blocked are dropped silently and return ok.
      if (env.senderDid !== me && options.isBlockedByLocal?.(ctx.tx, env.senderDid)) {
        return ok({ kind: 'message' as const, messageCid: env.cid, messageId: env.id, status: 'dropped' as const });
      }

      const msgRepo = ctx.tx.repo(messageRepo);
      const dup = msgRepo.get(env.id);
      if (dup) {
        return ok({
          kind: 'message' as const,
          messageCid: dup.data.messageCid,
          messageId: dup.id,
          status: dup.data.status === 'deleted' ? ('deleted' as const) : dup.data.status === 'active' ? ('active' as const) : ('quarantined' as const),
        });
      }

      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const effectiveThread = resolveEffectiveThread(ctx.tx, env.threadId, nowMs);
      const effectiveThreadId = effectiveThread?.id ?? env.threadId;

      const storeQuarantined = (reason: QuarantineReason): Result<{ readonly kind: 'message'; readonly messageCid: string; readonly messageId: string; readonly status: 'quarantined' | 'dropped' }, AppError> => {
        // V13: cap pending message_request messages (5 per unknown DID, 100 total).
        if (reason === 'message_request') {
          const qPage = msgRepo.query({ where: { status: 'quarantined' }, limit: MAX_PENDING_REQUESTS_TOTAL + 1 });
          if (!qPage.ok) return qPage;
          const reqs = qPage.value.items.filter(r => r.data.quarantineReason === 'message_request');
          if (reqs.length >= MAX_PENDING_REQUESTS_TOTAL || reqs.filter(r => r.data.senderDid === env.senderDid).length >= MAX_PENDING_REQUESTS_PER_DID) {
            return ok({ kind: 'message', messageCid: env.cid, messageId: env.id, status: 'dropped' });
          }
        }
        const savedQ = msgRepo.put(
          env.id,
          {
            id: env.id,
            tenantId: ctx.tenantId,
            threadId: effectiveThreadId,
            direction: 'inbound',
            senderDid: env.senderDid,
            senderDeviceId: env.senderDeviceId,
            seq: env.seq,
            prev: env.prev,
            messageCid: env.cid,
            alg: env.alg,
            nonce: env.nonce,
            ciphertext: env.ciphertext,
            keyCommitment: env.keyCommitment,
            wrappedKeys: env.wrappedKeys,
            senderSignature: env.sig,
            envelope: env,
            ...(env.replyToId !== undefined ? { replyToId: env.replyToId } : {}),
            ...(env.attachmentIds !== undefined ? { attachmentIds: env.attachmentIds } : {}),
            receiptsRequested: env.receiptsRequested,
            status: 'quarantined',
            quarantineReason: reason,
            createdAtClaim: env.createdAtClaim,
            receivedAt: nowIso,
            ...(input.provenance.relayReceipt ? { relayReceipt: input.provenance.relayReceipt } : {}),
            replyMailboxes: env.replyMailboxes,
          },
          { expectedRevision: 0 },
        );
        if (!savedQ.ok) return savedQ;
        return ok({ kind: 'message', messageCid: env.cid, messageId: env.id, status: 'quarantined' });
      };

      // Verify & decrypt using recipient device key material.
      const deviceId = options.deviceId?.() ?? me;
      const seed = options.deviceEd25519Seed?.();
      const pub = options.deviceEd25519PublicKey?.();
      if (!seed || !pub) {
        return storeQuarantined('undecryptable');
      }

      const decrypted = await verifyAndDecryptMessage(env, {
        recipientDeviceId: deviceId,
        recipientEd25519Seed: seed,
        recipientEd25519PublicKey: pub,
        ...(options.senderKeyFor ? { keyFor: options.senderKeyFor } : {}),
        ...(options.senderKeyStatus ? { keyStatus: options.senderKeyStatus } : {}),
        threadExists: () => Boolean(effectiveThread && effectiveThread.data.status !== 'archived'),
        isParticipant: (_tid, sender) => Boolean(effectiveThread?.data.participants.some(p => p.did === sender && p.leftAt === undefined)),
      });

      if (!decrypted.ok) {
        const reason = (decrypted.error.params['quarantineReason'] as QuarantineReason | undefined) ?? 'signature_invalid';
        return storeQuarantined(reason);
      }

      const { body, messageKey, staleKeyWarning } = decrypted.value;
      messageKey.fill(0);

      // V15: per-device author chain check (detects forks without colliding across different devices).
      const chainPage = msgRepo.query({ where: { threadDevice: `${effectiveThreadId}/${env.senderDeviceId}` }, limit: 500 });
      if (!chainPage.ok) return chainPage;
      const chainPositions = chainPage.value.items.map(r => ({
        threadId: r.data.threadId,
        senderDeviceId: r.data.senderDeviceId,
        seq: r.data.seq,
        cid: r.data.messageCid,
        prev: r.data.prev,
      }));
      const chainCheck = checkDeviceChain(chainPositions, {
        threadId: effectiveThreadId,
        senderDeviceId: env.senderDeviceId,
        seq: env.seq,
        prev: env.prev,
        cid: env.cid,
      });
      if (chainCheck === 'duplicate') {
        return ok({ kind: 'message' as const, messageCid: env.cid, messageId: env.id, status: 'active' as const });
      }
      if (chainCheck === 'fork') {
        // Quarantine the conflicting earlier message with the same seq as well (domain invariant).
        const conflicting = chainPage.value.items.find(r => r.data.seq === env.seq && r.data.messageCid !== env.cid);
        if (conflicting && conflicting.data.status !== 'quarantined') {
          msgRepo.put(
            conflicting.id,
            { ...conflicting.data, status: 'quarantined', quarantineReason: 'fork' },
            { expectedRevision: conflicting.revision },
          );
        }
        return storeQuarantined('fork');
      }

      // If the thread is still a pending message request, quarantine as message_request.
      if (effectiveThread && effectiveThread.data.status === 'request') {
        return storeQuarantined('message_request');
      }

      // Refresh sender's verified replyMailboxes in the thread roster (N27).
      if (effectiveThread) {
        const updatedParticipants = effectiveThread.data.participants.map(p =>
          p.did === env.senderDid ? { ...p, replyMailboxes: [...env.replyMailboxes] } : p,
        );
        ctx.tx.repo(threadRepo).put(
          effectiveThread.id,
          { ...effectiveThread.data, participants: updatedParticipants, lastActivityAt: nowIso },
          { expectedRevision: effectiveThread.revision },
        );
      }

      const saved = msgRepo.put(
        env.id,
        {
          id: env.id,
          tenantId: ctx.tenantId,
          threadId: effectiveThreadId,
          direction: 'inbound',
          senderDid: env.senderDid,
          senderDeviceId: env.senderDeviceId,
          seq: env.seq,
          prev: env.prev,
          messageCid: env.cid,
          alg: env.alg,
          nonce: env.nonce,
          ciphertext: env.ciphertext,
          keyCommitment: env.keyCommitment,
          wrappedKeys: env.wrappedKeys,
          senderSignature: env.sig,
          envelope: env,
          body,
          ...(env.replyToId !== undefined ? { replyToId: env.replyToId } : {}),
          ...(env.attachmentIds !== undefined ? { attachmentIds: env.attachmentIds } : {}),
          receiptsRequested: env.receiptsRequested,
          status: 'active',
          ...(staleKeyWarning ? { staleKeyWarning: true } : {}),
          createdAtClaim: env.createdAtClaim,
          receivedAt: nowIso,
          ...(input.provenance.relayReceipt ? { relayReceipt: input.provenance.relayReceipt } : {}),
          replyMailboxes: env.replyMailboxes,
        },
        { expectedRevision: 0 },
      );
      if (!saved.ok) return saved;

      const fedCtx = receivedFrom(
        ctx,
        { author: env.senderDid, sig: env.sig },
        ctx.actor.kind === 'anonymous' ? undefined : ctx.actor.id,
      );
      fedCtx.emit(messageReceivedEvent, {
        aggregate: { type: 'message', id: env.id },
        revision: saved.value.revision,
        payload: {
          messageId: env.id,
          messageCid: env.cid,
          threadId: effectiveThreadId,
          senderDid: env.senderDid,
          senderDeviceId: env.senderDeviceId,
          seq: env.seq,
          receivedAt: nowIso,
        },
      });

      return ok({ kind: 'message' as const, messageCid: env.cid, messageId: env.id, status: 'active' as const });
    },
  });

  // ------------------------------------------------------------------ 12. comms.mailbox.deliver_relay_statement
  const deliverRelayStatement = defineCommand({
    name: 'comms.mailbox.deliver_relay_statement',
    module: 'F08.S01.M01',
    capability: 'comms.mailbox.deliver_relay_statement',
    surface: 'relay',
    idempotent: true,
    input: z.strictObject({
      ownerDid: verifiedDid,
      envelope: z.record(z.string().max(128), z.unknown()),
    }),
    async handler(ctx, input) {
      // V22: relay-local in-process operator command only (never routable over HTTP).
      if (options.isInProcessOperator && !options.isInProcessOperator(ctx)) {
        return err(appError('FORBIDDEN'));
      }
      const relaySigner = options.relaySigner?.();
      if (!relaySigner) return err(appError('VALIDATION_FAILED'));
      if (input.envelope['author'] !== relaySigner.principal) {
        return err(appError('VALIDATION_FAILED'));
      }

      const mRepo = ctx.tx.repo(mailboxRepo);
      const activePage = mRepo.query({ where: { ownerStatus: `${input.ownerDid}/active` }, limit: 1 });
      if (!activePage.ok) return activePage;
      const mailboxRow = activePage.value.items[0];
      if (!mailboxRow) return err(appError('NOT_FOUND'));

      const targets: SealedRecipientTarget[] = [];
      for (const devId of mailboxRow.data.deviceKeyIds) {
        const pub = options.devicePublicKeyForId?.(devId) ?? (isDecodableDid(devId) ? publicKeyFromDid(devId) : undefined);
        if (pub) targets.push({ deviceId: devId, ed25519PublicKey: pub });
      }
      if (targets.length === 0) {
        targets.push({ deviceId: mailboxRow.data.ownerDid, ed25519PublicKey: publicKeyFromDid(mailboxRow.data.ownerDid) });
      }

      const limits = limitsFor(mailboxRow.data.tenantId);
      const nowIso = ctx.clock.iso();
      const sealed = sealMessageWrapper({
        mailboxId: mailboxRow.id,
        envelope: input.envelope,
        senderRequestKey: relaySigner.principal,
        recipients: targets,
        sentAt: nowIso,
        maxEnvelopeBytes: limits.maxEnvelopeBytes,
      });
      if (!sealed.ok) return sealed;

      const envRepo = ctx.tx.repo(mailboxEnvelopeRepo);
      const envPage = envRepo.query({ where: { mailbox: mailboxRow.id }, limit: MAX_MAILBOX_ENVELOPES + 1 });
      if (!envPage.ok) return envPage;
      const nowMs = ctx.clock.now();
      const live = envPage.value.items.filter(e => !isEnvelopeExpired(e.data.expiresAt, nowMs));
      const dup = live.find(e => e.data.digest === sealed.value.digest);
      if (dup) {
        return ok({ mailboxId: mailboxRow.id, envelopeId: dup.id, receipt: dup.data.receipt });
      }
      const storedBytes = live.reduce((s, e) => s + e.data.size, 0);
      if (live.length >= MAX_MAILBOX_ENVELOPES || storedBytes + sealed.value.wrapper.size > limits.maxMailboxBytesPerRecipient) {
        return err(privateMessageErrors.make('COMMS_MAILBOX_FULL'));
      }

      const relayId = options.relayId ?? 'relay.local';
      const destination = `${relayId}/mailbox/${mailboxRow.id}`;
      const receipt = await issueRelayReceipt(
        relayId,
        options.relayKeyId?.() ?? `${relayId}#k1`,
        relaySigner,
        destination,
        sealed.value.digest,
        nowIso,
        live.length + 1,
      );
      const envelopeId = ctx.ids.next();
      const saved = envRepo.put(
        envelopeId,
        {
          id: envelopeId,
          tenantId: mailboxRow.data.tenantId,
          mailboxId: mailboxRow.id,
          v: 1,
          wrapper: sealed.value.wrapper,
          size: sealed.value.wrapper.size,
          digest: sealed.value.digest,
          senderClass: 'contact',
          receivedAt: nowIso,
          receipt,
          expiresAt: expiresAtFor(nowIso),
        },
        { expectedRevision: 0 },
      );
      if (!saved.ok) return saved;

      if (mailboxRow.data.pushTarget && options.arrivalHook) {
        await options.arrivalHook.onArrival({
          userDid: mailboxRow.data.ownerDid,
          channel: 'push',
          category: 'activity',
          templateKey: 'notify.tpl.activity.wake',
          hookSource: 'mailbox',
        });
      }

      return ok({ mailboxId: mailboxRow.id, envelopeId, receipt });
    },
  });

  // ------------------------------------------------------------------ 13. comms.message.list_thread
  const listThread = defineQuery({
    name: 'comms.message.list_thread',
    module: 'F08.S01.M01',
    capability: 'comms.message.read_thread',
    surface: 'vault',
    input: z.strictObject({
      threadId: z.string().min(1).max(128),
      after: z
        .strictObject({
          createdAtClaim: timestamp(),
          senderDeviceId: z.string().min(1).max(128),
          seq: z.int().min(1),
        })
        .optional(),
      limit: z.int().min(1).max(100).default(100),
    }),
    handler(ctx, input) {
      if (!isLocal(ctx) || !options.localPrincipal) return err(appError('FORBIDDEN'));
      const me = options.localPrincipal();
      const threadRow = resolveEffectiveThread(ctx.tx, input.threadId, ctx.clock.now());
      if (!threadRow || !threadRow.data.participants.some(p => p.did === me)) {
        return err(appError('NOT_FOUND'));
      }
      const page = ctx.tx.repo(messageRepo).query({ where: { thread: threadRow.id }, limit: 500 });
      if (!page.ok) return page;
      const sorted = sortMessagesForDisplay(page.value.items.map(r => r.data));

      let filtered = sorted;
      if (input.after) {
        const afterT = Date.parse(input.after.createdAtClaim);
        filtered = sorted.filter(m => {
          const mt = Date.parse(m.createdAtClaim);
          if (mt !== afterT) return mt > afterT;
          if (m.senderDeviceId !== input.after!.senderDeviceId) return m.senderDeviceId > input.after!.senderDeviceId;
          return m.seq > input.after!.seq;
        });
      }

      const slice = filtered.slice(0, input.limit);
      const rRepo = ctx.tx.repo(messageReceiptRepo);
      const items = slice.map(m => {
        const receiptsPage = rRepo.query({ where: { message: m.id }, limit: 64 });
        const receipts = receiptsPage.ok ? receiptsPage.value.items.map(r => r.data.statement) : [];
        const deliverySummary = deriveMessageSyncState(m.deliveries ?? []);
        return {
          ...m,
          deliverySummary,
          receipts,
        };
      });
      const last = slice[slice.length - 1];
      const next =
        filtered.length > input.limit && last
          ? { createdAtClaim: last.createdAtClaim, senderDeviceId: last.senderDeviceId, seq: last.seq }
          : undefined;

      return ok({ items, ...(next !== undefined ? { next } : {}) });
    },
  });

  // ------------------------------------------------------------------ 14. comms.mailbox.list_own
  const listOwnMailboxes = defineQuery({
    name: 'comms.mailbox.list_own',
    module: 'F08.S01.M01',
    capability: 'comms.mailbox.read_own',
    surface: 'vault',
    input: z.strictObject({
      relayIds: z.array(z.string().regex(RELAY_ID_RE)).max(10).optional(),
    }),
    handler(ctx, input) {
      if (!isLocal(ctx)) return err(appError('FORBIDDEN'));
      const page = ctx.tx.repo(ownMailboxRepo).query({ where: { status: 'active' }, limit: 50 });
      if (!page.ok) return page;
      const filterSet = input.relayIds ? new Set(input.relayIds) : undefined;
      const byRelay = new Map<string, { readonly relayId: string; readonly mailboxId: string; readonly status: 'active'; readonly rotateAt: string }>();
      for (const row of page.value.items) {
        if (row.data.status !== 'active') continue;
        if (filterSet && !filterSet.has(row.data.relayId)) continue;
        if (!byRelay.has(row.data.relayId) && byRelay.size < 10) {
          byRelay.set(row.data.relayId, {
            relayId: row.data.relayId,
            mailboxId: row.data.mailboxId,
            status: 'active',
            rotateAt: row.data.rotateAt,
          });
        }
      }
      return ok({ items: [...byRelay.values()] });
    },
  });

  // ------------------------------------------------------------------ 15. comms.mailbox.list_relay_statements
  const listRelayStatements = defineQuery({
    name: 'comms.mailbox.list_relay_statements',
    module: 'F08.S01.M01',
    capability: 'comms.mailbox.list_relay_statements',
    surface: 'relay',
    input: z.strictObject({
      ownerDid: verifiedDid,
      sinceIssuedAt: timestamp().optional(),
      cursor: z.string().max(2000).optional(),
      limit: z.int().min(1).max(50).default(50),
    }),
    handler(ctx, input) {
      // V23: authenticated by a key of ownerDid.
      const keyid = callerKeyId(ctx);
      if (!keyid || keyid !== input.ownerDid) {
        return err(appError('UNAUTHENTICATED'));
      }
      const all: { readonly envelope: unknown; readonly issuedAt: string }[] = [];
      for (const source of options.relayStatementSources ?? []) {
        all.push(
          ...source.listForOwner(ctx.tx, {
            ownerDid: input.ownerDid,
            ...(input.sinceIssuedAt !== undefined ? { sinceIssuedAt: input.sinceIssuedAt } : {}),
          }),
        );
      }
      const sinceMs = input.sinceIssuedAt ? Date.parse(input.sinceIssuedAt) : undefined;
      const sorted = all
        .filter(item => sinceMs === undefined || Date.parse(item.issuedAt) >= sinceMs)
        .sort((a, b) => (a.issuedAt < b.issuedAt ? -1 : a.issuedAt > b.issuedAt ? 1 : 0));

      const startIdx = input.cursor ? Math.max(0, Number.parseInt(input.cursor, 10) || 0) : 0;
      const slice = sorted.slice(startIdx, startIdx + input.limit);
      const next = startIdx + input.limit < sorted.length ? String(startIdx + input.limit) : undefined;
      return ok({ items: slice, ...(next !== undefined ? { next } : {}) });
    },
  });

  return {
    send,
    resend,
    delete: deleteMessage,
    acknowledge,
    registerMailbox,
    rotateMailbox,
    closeMailbox,
    putMailbox,
    fetchMailbox,
    ackMailbox,
    receive,
    deliverRelayStatement,
    listThread,
    listOwnMailboxes,
    listRelayStatements,
    all: [
      send,
      resend,
      deleteMessage,
      acknowledge,
      registerMailbox,
      rotateMailbox,
      closeMailbox,
      putMailbox,
      fetchMailbox,
      ackMailbox,
      receive,
      deliverRelayStatement,
      listThread,
      listOwnMailboxes,
      listRelayStatements,
    ] as const,
  };
}

/**
 * Composes an F11.S02.M01 MailboxPort backed by relay transport callbacks using `sealMessageWrapper`
 * and `unsealMessageWrapper` (256-byte bucket sealed sender).
 */
export function createMailboxPort(transport: {
  putWrapper(params: {
    readonly relayId: string;
    readonly mailboxId: string;
    readonly wrapper: SealedWrapper;
    readonly senderRequestKey: string;
  }): Promise<Result<{ readonly envelopeId: string; readonly receipt: RelayReceipt }, AppError>>;
  fetchWrappers(params: {
    readonly mailboxId: string;
    readonly afterEnvelopeId?: string;
    readonly limit?: number;
  }): Promise<Result<{ readonly items: readonly { readonly envelopeId: string; readonly wrapper: SealedWrapper; readonly receipt: RelayReceipt }[]; readonly next?: string }, AppError>>;
  ackEnvelopes(params: {
    readonly mailboxId: string;
    readonly envelopeIds: readonly string[];
  }): Promise<Result<{ readonly deleted: number }, AppError>>;
}): MailboxPort {
  return {
    async put(params) {
      const sealed = sealMessageWrapper({
        mailboxId: params.mailboxId,
        envelope: params.envelope,
        senderRequestKey: params.senderRequestKey,
        recipients: params.recipients,
        sentAt: params.sentAt,
        maxEnvelopeBytes: MAX_CHAT_WRAPPER_BYTES,
      });
      if (!sealed.ok) return sealed;
      return transport.putWrapper({
        relayId: params.relayId,
        mailboxId: params.mailboxId,
        wrapper: sealed.value.wrapper,
        senderRequestKey: params.senderRequestKey,
      });
    },
    async fetch(params) {
      const fetched = await transport.fetchWrappers({
        mailboxId: params.mailboxId,
        ...(params.afterEnvelopeId !== undefined ? { afterEnvelopeId: params.afterEnvelopeId } : {}),
        ...(params.limit !== undefined ? { limit: params.limit } : {}),
      });
      if (!fetched.ok) return fetched;
      const items: { readonly envelopeId: string; readonly envelope: unknown; readonly senderRequestKey: string; readonly receipt: RelayReceipt }[] = [];
      for (const item of fetched.value.items) {
        const unsealed = unsealMessageWrapper(item.wrapper, {
          mailboxId: params.mailboxId,
          recipientDeviceId: params.recipientDeviceId,
          recipientEd25519Seed: params.recipientEd25519Seed,
          recipientEd25519PublicKey: params.recipientEd25519PublicKey,
        });
        if (unsealed.ok) {
          items.push({
            envelopeId: item.envelopeId,
            envelope: unsealed.value.envelope,
            senderRequestKey: unsealed.value.senderRequestKey,
            receipt: item.receipt,
          });
        }
      }
      return ok({ items, ...(fetched.value.next !== undefined ? { next: fetched.value.next } : {}) });
    },
    ack(params) {
      return transport.ackEnvelopes(params);
    },
  };
}

/** Purges expired relay mailbox envelopes and replay nonces (RET-SHORT 30 d / RET-EPHEMERAL 600 s). */
export function sweepRelayMailboxes(tx: WriteScope, nowMs: number): Result<{ readonly purgedEnvelopes: number; readonly purgedNonces: number }, AppError> {
  const envRepo = tx.repo(mailboxEnvelopeRepo);
  const envPage = envRepo.query({ limit: 500 });
  if (!envPage.ok) return envPage;
  let purgedEnvelopes = 0;
  for (const row of envPage.value.items) {
    if (isEnvelopeExpired(row.data.expiresAt, nowMs)) {
      envRepo.remove(row.id, { expectedRevision: row.revision });
      purgedEnvelopes += 1;
    }
  }
  const nRepo = tx.repo(mailboxNonceRepo);
  const nPage = nRepo.query({ limit: 500 });
  if (!nPage.ok) return nPage;
  let purgedNonces = 0;
  for (const row of nPage.value.items) {
    if (nowMs - Date.parse(row.data.seenAt) >= NONCE_REPLAY_WINDOW_MS) {
      nRepo.remove(row.id, { expectedRevision: row.revision });
      purgedNonces += 1;
    }
  }
  return ok({ purgedEnvelopes, purgedNonces });
}

export { MAILBOX_TTL_MS };
