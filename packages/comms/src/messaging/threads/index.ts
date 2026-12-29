// F08.S01.M02 Conversation threads: deterministic UUIDv8 thread derivation, participant roster
// with verified reply mailboxes, local block filtering, mute, message requests, and superseding.
import {
  appError,
  defineCommand,
  defineErrors,
  defineEvent,
  defineQuery,
  defineRepo,
  err,
  isDecodableDid,
  ok,
  receivedFrom,
  timestamp,
  uuidV8FromDigest,
  uuidv7String as uuidv7,
  z,
  type AppError,
  type CommandContext,
  type QueryContext,
  type ReadScope,
  type Result,
  type StoredRecord,
  type WriteScope,
} from '@classrup/kernel';
import {
  decodeBase64url,
  ed25519VerifyStrict,
  encodeBase64url,
  jcs,
  publicKeyFromDid,
  sha256,
  sha256Base64url,
  type StatementSigner,
} from '@classrup/security';

export const THREAD_OPEN_TYPE = 'classrup.comms.thread_open/v1';
export const THREAD_RECORD_SCHEMA = 'classrup.comms.thread/v1';
export const DELETION_NOTICE_TYPE = 'classrup.privacy.deletion_notice/v1';

export const THREAD_CONTEXT_TYPES = ['listing', 'proposal', 'cycle', 'booking', 'rental', 'direct'] as const;
export type ThreadContextType = (typeof THREAD_CONTEXT_TYPES)[number];

export const ONE_TO_ONE_CONTEXT_TYPES: ReadonlySet<ThreadContextType> = new Set(['listing', 'proposal', 'direct']);
export const GROUP_CONTEXT_TYPES: ReadonlySet<ThreadContextType> = new Set(['cycle', 'booking', 'rental']);

export const THREAD_STATUSES = ['active', 'request', 'archived'] as const;
export type ThreadStatus = (typeof THREAD_STATUSES)[number];

export const THREAD_ARCHIVE_REASONS = [
  'context_closed',
  'blocked',
  'manual',
  'idle',
  'account_deleted',
  'participant_departed',
  'declined',
  'superseded',
] as const;
export type ThreadArchiveReason = (typeof THREAD_ARCHIVE_REASONS)[number];

export const THREAD_MUTE_DURATIONS = ['off', '1h', '8h', '24h', 'forever'] as const;
export type ThreadMuteDuration = (typeof THREAD_MUTE_DURATIONS)[number];

export const MIN_THREAD_PARTICIPANTS = 2;
export const MAX_THREAD_PARTICIPANTS = 12;
export const MAX_THREAD_REPLY_MAILBOXES = 3;
export const MAX_NEW_THREADS_PER_DAY_UX = 30;
export const MAX_THREAD_REQUESTS_PER_DID = 5;
export const MAX_THREAD_REQUESTS_TOTAL = 100;
export const THREAD_IDLE_ARCHIVE_MS = 90 * 86_400_000;
export const THREAD_CONTEXT_CLOSE_GRACE_MS = 14 * 86_400_000;
export const THREAD_REQUEST_EXPIRE_MS = 30 * 86_400_000;
export const THREAD_SUPERSEDE_REHOME_MS = 7 * 86_400_000;
export const THREAD_ARCHIVE_PURGE_MS = 30 * 86_400_000;
const DAY_MS = 86_400_000;

export const threadErrors = defineErrors({
  COMMS_THREAD_PARTICIPANT_LIMIT: { status: 409, retryable: false },
  COMMS_THREAD_EXISTS: { status: 409, retryable: false },
  COMMS_THREAD_OPEN_REJECTED: { status: 422, retryable: false },
});

const encoder = new TextEncoder();
const UUIDV8_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CID_RE = /^sha256-[A-Za-z0-9_-]{43}$/;
const B64URL_16_RE = /^[A-Za-z0-9_-]{22}$/;
const B64URL_64_RE = /^[A-Za-z0-9_-]{86}$/;
const RELAY_ID_RE = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/;
const HEX64_RE = /^[0-9a-f]{64}$/;

const verifiedDid = z.string().max(128).refine(isDecodableDid, { params: { code: 'INVALID_DID_KEY' } });

export const threadReplyMailboxSchema = z.strictObject({
  relayId: z.string().regex(RELAY_ID_RE),
  mailboxId: z.string().regex(B64URL_16_RE),
});
export type ThreadReplyMailbox = z.output<typeof threadReplyMailboxSchema>;

export const threadRecipientMailboxSchema = z.strictObject({
  did: verifiedDid,
  relayId: z.string().regex(RELAY_ID_RE),
  mailboxId: z.string().regex(B64URL_16_RE),
});
export type ThreadRecipientMailbox = z.output<typeof threadRecipientMailboxSchema>;

export const threadParticipantSchema = z.strictObject({
  did: verifiedDid,
  role: z.enum(['owner', 'member']),
  joinedAtClaim: timestamp(),
  replyMailboxes: z.array(threadReplyMailboxSchema).min(1).max(MAX_THREAD_REPLY_MAILBOXES).optional(),
  leftAt: timestamp().optional(),
  departedByNotice: z.string().regex(CID_RE).optional(),
  mutedUntil: timestamp().optional(),
  muteForever: z.boolean().optional(),
  hiddenByLocalBlock: z.boolean().optional(),
});
export type ThreadParticipant = z.output<typeof threadParticipantSchema>;

export const threadOpenParticipantSchema = z.strictObject({
  did: verifiedDid,
  role: z.enum(['owner', 'member']),
  replyMailboxes: z.array(threadReplyMailboxSchema).min(1).max(MAX_THREAD_REPLY_MAILBOXES).optional(),
});
export type ThreadOpenParticipant = z.output<typeof threadOpenParticipantSchema>;

export const threadOpenPayloadSchema = z.strictObject({
  threadId: z.string().regex(UUIDV8_RE),
  contextTenantId: uuidv7().optional(),
  contextType: z.enum(THREAD_CONTEXT_TYPES),
  contextId: uuidv7().optional(),
  generation: z.int().min(1),
  participants: z.array(threadOpenParticipantSchema).min(MIN_THREAD_PARTICIPANTS).max(MAX_THREAD_PARTICIPANTS),
  createdBy: verifiedDid,
  createdAtClaim: timestamp(),
});
export type ThreadOpenPayload = z.output<typeof threadOpenPayloadSchema>;

export const threadOpenStatementSchema = z.strictObject({
  v: z.literal(1),
  type: z.literal(THREAD_OPEN_TYPE),
  author: verifiedDid,
  payload: threadOpenPayloadSchema,
  cid: z.string().regex(CID_RE),
  sig: z.string().regex(B64URL_64_RE),
});
export type ThreadOpenStatement = z.output<typeof threadOpenStatementSchema>;

export const threadRecordSchema = z.strictObject({
  id: z.string().regex(UUIDV8_RE),
  tenantId: z.string().min(1).max(128),
  contextTenantId: uuidv7().optional(),
  contextType: z.enum(THREAD_CONTEXT_TYPES),
  contextId: uuidv7().optional(),
  generation: z.int().min(1),
  threadKeyHash: z.string().regex(HEX64_RE),
  participants: z.array(threadParticipantSchema).min(MIN_THREAD_PARTICIPANTS).max(MAX_THREAD_PARTICIPANTS),
  openStatementCid: z.string().regex(CID_RE).optional(),
  origin: z.enum(['local', 'mirrored']),
  receivedAt: timestamp().optional(),
  status: z.enum(THREAD_STATUSES),
  requestReason: z.enum(['unknown_sender', 'context_missing']).optional(),
  archiveReason: z.enum(THREAD_ARCHIVE_REASONS).optional(),
  supersededBy: z.string().regex(UUIDV8_RE).optional(),
  archivedAt: timestamp().optional(),
  contextClosedAt: timestamp().optional(),
  lastActivityAt: timestamp(),
  createdBy: verifiedDid,
  createdAt: timestamp(),
});
export type ThreadRecord = z.output<typeof threadRecordSchema>;

export const threadRepo = defineRepo({
  type: 'comms.thread',
  schema: threadRecordSchema,
  indexes: {
    keyHash: d => d.threadKeyHash,
    status: d => d.status,
    context: d => (d.contextId ? `${d.contextType}/${d.contextId}` : d.contextType),
  },
});

export const threadRateRepo = defineRepo({
  type: 'comms.thread_rate',
  schema: z.strictObject({
    count: z.int().min(0),
    windowStart: timestamp(),
  }),
  indexes: {},
});

export const threadCreatedEvent = defineEvent(
  'comms.thread.created',
  1,
  'P2',
  z.strictObject({
    threadId: z.string().regex(UUIDV8_RE),
    generation: z.int().min(1),
    contextType: z.enum(THREAD_CONTEXT_TYPES),
    contextId: uuidv7().optional(),
    participantDids: z.array(verifiedDid).min(MIN_THREAD_PARTICIPANTS).max(MAX_THREAD_PARTICIPANTS),
    createdBy: verifiedDid,
    origin: z.enum(['local', 'mirrored']),
  }),
);

export const threadArchivedEvent = defineEvent(
  'comms.thread.archived',
  1,
  'P2',
  z.strictObject({
    threadId: z.string().regex(UUIDV8_RE),
    contextType: z.enum(THREAD_CONTEXT_TYPES),
    contextId: uuidv7().optional(),
    participantDids: z.array(verifiedDid).min(MIN_THREAD_PARTICIPANTS).max(MAX_THREAD_PARTICIPANTS),
    reason: z.enum(THREAD_ARCHIVE_REASONS),
    supersededBy: z.string().regex(UUIDV8_RE).optional(),
  }),
);

export const departureNoticePayloadSchema = z.strictObject({
  requestId: uuidv7(),
  signedAt: timestamp(),
  kind: z.literal('departure'),
  effectiveAt: timestamp(),
  recourse: z.literal('none'),
});
export type DepartureNoticePayload = z.output<typeof departureNoticePayloadSchema>;

export interface ThreadDerivationInput {
  readonly contextTenantId?: string | undefined;
  readonly contextType: ThreadContextType;
  readonly contextId?: string | undefined;
  readonly participantDids: readonly string[];
  readonly generation: number;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i]!.toString(16).padStart(2, '0');
  return out;
}

function domainHashBytes(domain: string, payload: unknown): Uint8Array {
  const prefix = encoder.encode(`${domain}\0`);
  const body = encoder.encode(jcs(payload));
  const combined = new Uint8Array(prefix.length + body.length);
  combined.set(prefix, 0);
  combined.set(body, prefix.length);
  return sha256(combined);
}

function sortedPairFor(contextType: ThreadContextType, participantDids: readonly string[]): readonly string[] | null {
  if (!ONE_TO_ONE_CONTEXT_TYPES.has(contextType)) return null;
  const unique = [...new Set(participantDids)].sort();
  return unique;
}

/**
 * F08.S01.M02 domain requirement 05: deterministic UUIDv8 derived from
 * SHA-256('classrup.comms.thread.v1' || 0x00 || JCS([contextTenantId, contextType, contextId, sortedPair, generation])).
 */
export function deriveThreadId(input: ThreadDerivationInput): string {
  const sortedPair = sortedPairFor(input.contextType, input.participantDids);
  const digest = domainHashBytes('classrup.comms.thread.v1', [
    input.contextTenantId ?? null,
    input.contextType,
    input.contextId ?? null,
    sortedPair,
    input.generation,
  ]);
  return uuidV8FromDigest(digest);
}

/** SHA-256 hex of the derivation key without generation (indexed for superseding & uniqueness). */
export function deriveThreadKeyHash(input: Omit<ThreadDerivationInput, 'generation'>): string {
  const sortedPair = sortedPairFor(input.contextType, input.participantDids);
  const digest = domainHashBytes('classrup.comms.thread.v1', [
    input.contextTenantId ?? null,
    input.contextType,
    input.contextId ?? null,
    sortedPair,
  ]);
  return bytesToHex(digest);
}

function hasUniqueRelays(mailboxes: readonly ThreadReplyMailbox[]): boolean {
  return mailboxes.length >= 1 && mailboxes.length <= MAX_THREAD_REPLY_MAILBOXES && new Set(mailboxes.map(m => m.relayId)).size === mailboxes.length;
}

function statementDigest(unsigned: Record<string, unknown>): string {
  return `sha256-${sha256Base64url(encoder.encode(jcs(unsigned)))}`;
}

export async function signThreadOpen(
  signer: StatementSigner,
  payloadInput: ThreadOpenPayload,
): Promise<ThreadOpenStatement> {
  const payload = threadOpenPayloadSchema.parse(payloadInput);
  const creatorEntry = payload.participants.find(p => p.did === payload.createdBy);
  if (!creatorEntry?.replyMailboxes || !hasUniqueRelays(creatorEntry.replyMailboxes)) {
    throw new Error('COMMS_THREAD_OPEN_REJECTED');
  }
  for (const p of payload.participants) {
    if (p.replyMailboxes && !hasUniqueRelays(p.replyMailboxes)) {
      throw new Error('COMMS_THREAD_OPEN_REJECTED');
    }
  }
  const expectedId = deriveThreadId({
    contextTenantId: payload.contextTenantId,
    contextType: payload.contextType,
    contextId: payload.contextId,
    participantDids: payload.participants.map(p => p.did),
    generation: payload.generation,
  });
  if (payload.threadId !== expectedId) {
    throw new Error('COMMS_THREAD_OPEN_REJECTED');
  }
  const unsigned = { v: 1 as const, type: THREAD_OPEN_TYPE as typeof THREAD_OPEN_TYPE, author: signer.principal, payload };
  const cid = statementDigest(unsigned);
  const withCid = { ...unsigned, cid };
  const sig = encodeBase64url(await signer.sign(encoder.encode(jcs(withCid))));
  return Object.freeze({ ...withCid, sig });
}

export async function verifyThreadOpen(
  input: unknown,
  options: { readonly keyFor?: (statement: ThreadOpenStatement) => Promise<Uint8Array | undefined> } = {},
): Promise<Result<ThreadOpenStatement, AppError>> {
  const parsed = threadOpenStatementSchema.safeParse(input);
  if (!parsed.success) {
    return err(threadErrors.make('COMMS_THREAD_OPEN_REJECTED'));
  }
  const stmt = parsed.data;
  const p = stmt.payload;

  const uniqueDids = new Set(p.participants.map(x => x.did));
  if (uniqueDids.size !== p.participants.length || uniqueDids.size < MIN_THREAD_PARTICIPANTS || uniqueDids.size > MAX_THREAD_PARTICIPANTS) {
    return err(threadErrors.make('COMMS_THREAD_PARTICIPANT_LIMIT'));
  }
  if (ONE_TO_ONE_CONTEXT_TYPES.has(p.contextType) && uniqueDids.size !== 2) {
    return err(threadErrors.make('COMMS_THREAD_PARTICIPANT_LIMIT'));
  }
  if (p.contextType === 'direct' && (p.contextId !== undefined || p.contextTenantId !== undefined)) {
    return err(threadErrors.make('COMMS_THREAD_OPEN_REJECTED'));
  }
  if (p.contextType !== 'direct' && p.contextId === undefined) {
    return err(threadErrors.make('COMMS_THREAD_OPEN_REJECTED'));
  }

  // V13: creator entry must carry 1..3 valid replyMailboxes with distinct relays.
  const creatorEntry = p.participants.find(x => x.did === p.createdBy);
  if (!creatorEntry?.replyMailboxes || !hasUniqueRelays(creatorEntry.replyMailboxes)) {
    return err(threadErrors.make('COMMS_THREAD_OPEN_REJECTED'));
  }
  for (const participant of p.participants) {
    if (participant.replyMailboxes && !hasUniqueRelays(participant.replyMailboxes)) {
      return err(threadErrors.make('COMMS_THREAD_OPEN_REJECTED'));
    }
  }

  // V09: derived threadId must match derivation of contextTenantId, contextType, contextId, participants, generation.
  const expectedId = deriveThreadId({
    contextTenantId: p.contextTenantId,
    contextType: p.contextType,
    contextId: p.contextId,
    participantDids: p.participants.map(x => x.did),
    generation: p.generation,
  });
  if (p.threadId !== expectedId) {
    return err(threadErrors.make('COMMS_THREAD_OPEN_REJECTED'));
  }

  try {
    const { cid: _cid, sig, ...unsigned } = stmt;
    if (statementDigest(unsigned) !== stmt.cid) {
      return err(threadErrors.make('COMMS_THREAD_OPEN_REJECTED'));
    }
    const pub = options.keyFor
      ? await options.keyFor(stmt)
      : stmt.author === p.createdBy
        ? publicKeyFromDid(p.createdBy)
        : undefined;
    if (!pub || pub.length !== 32) {
      return err(threadErrors.make('COMMS_THREAD_OPEN_REJECTED'));
    }
    const valid = ed25519VerifyStrict(decodeBase64url(sig, 64), encoder.encode(jcs({ ...unsigned, cid: stmt.cid })), pub);
    if (!valid) {
      return err(threadErrors.make('COMMS_THREAD_OPEN_REJECTED'));
    }
  } catch {
    return err(threadErrors.make('COMMS_THREAD_OPEN_REJECTED'));
  }

  return ok(stmt);
}

/** Context owner adapter registered per context type (listing, proposal, cycle, booking, rental). */
export interface ThreadContextPort {
  exists(tx: ReadScope, contextId: string): boolean;
  isParty(tx: ReadScope, contextId: string, did: string): boolean;
  roster(tx: ReadScope, contextId: string): readonly string[];
  isClosed(tx: ReadScope, contextId: string): boolean;
  recipients(tx: ReadScope, contextId: string): readonly ThreadRecipientMailbox[];
  contextTenantId?(tx: ReadScope, contextId: string): string | undefined;
  listingOwner?(tx: ReadScope, contextId: string): string | undefined;
}

export interface ThreadPublishInput {
  readonly statement: ThreadOpenStatement;
  readonly recipients: readonly ThreadRecipientMailbox[];
  readonly stream: string;
}

export interface ThreadOptions {
  localPrincipal(): string;
  signer(): StatementSigner;
  ownReplyMailboxes(tx: ReadScope): readonly ThreadReplyMailbox[];
  contextPort?(contextType: Exclude<ThreadContextType, 'direct'>): ThreadContextPort | undefined;
  /** Checks ONLY the local principal's own block list (F07.S02.M02, N7). */
  isBlockedByLocal?(tx: ReadScope, did: string): boolean;
  /** Optional local block action invoked by decline_request({ block: true }). */
  blockDidLocally?(tx: WriteScope, did: string): void;
  /** Checks whether a principal has at least one known active device key (V06). */
  hasKnownDeviceKey?(tx: ReadScope, did: string): boolean;
  /** Whether the sender DID is already known/accepted in this vault (unknown senders land in status request). */
  isKnownSender?(tx: ReadScope, did: string): boolean;
  /** Key resolver for inbound thread_open statements (must verify active device key of createdBy). */
  keyFor?(statement: ThreadOpenStatement): Promise<Uint8Array | undefined>;
  /** Optional StatementPublisherPort hook (federation.record.publish). */
  publishStatement?(tx: WriteScope, input: ThreadPublishInput): void;
}

const provenanceSchema = z.strictObject({
  via: z.array(z.string().min(1).max(253)).max(16).default([]),
  originRelay: z.string().min(1).max(253).optional(),
});

function isCurrentParticipant(thread: ThreadRecord, did: string): boolean {
  return thread.participants.some(p => p.did === did && p.leftAt === undefined);
}

function activeParticipantDids(thread: ThreadRecord): string[] {
  return thread.participants.filter(p => p.leftAt === undefined).map(p => p.did);
}

/**
 * Resolves a target threadId, re-homing messages for up to 7 days if the thread was archived with
 * reason `superseded` (F08.S01.M02 domain requirement & workflow).
 */
export function resolveEffectiveThread(
  tx: ReadScope,
  threadId: string,
  nowMs: number,
): StoredRecord<ThreadRecord> | undefined {
  const repo = tx.repo(threadRepo);
  let current = repo.get(threadId);
  let hops = 0;
  while (current && current.data.status === 'archived' && current.data.archiveReason === 'superseded' && current.data.supersededBy && hops < 8) {
    const archivedAtMs = current.data.archivedAt ? Date.parse(current.data.archivedAt) : Number.NaN;
    if (!Number.isFinite(archivedAtMs) || nowMs - archivedAtMs > THREAD_SUPERSEDE_REHOME_MS) {
      return current;
    }
    const next = repo.get(current.data.supersededBy);
    if (!next) return current;
    current = next;
    hops += 1;
  }
  return current;
}

export function threadDefinitions(options: ThreadOptions) {
  const isLocal = (ctx: CommandContext | QueryContext) =>
    ctx.actor.kind === 'user' && ctx.actor.id === options.localPrincipal();

  const blocked = (tx: ReadScope, did: string) => options.isBlockedByLocal?.(tx, did) ?? false;

  const create = defineCommand({
    name: 'comms.thread.create',
    module: 'F08.S01.M02',
    capability: 'comms.thread.create',
    surface: 'vault',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      contextType: z.enum(THREAD_CONTEXT_TYPES),
      contextId: uuidv7().optional(),
      participantDids: z.array(verifiedDid).min(1).max(MAX_THREAD_PARTICIPANTS - 1),
      participantMailboxes: z.array(threadRecipientMailboxSchema).max(MAX_THREAD_PARTICIPANTS * MAX_THREAD_REPLY_MAILBOXES).optional(),
    }),
    async handler(ctx, input) {
      if (!isLocal(ctx)) return err(appError('FORBIDDEN'));
      const me = options.localPrincipal();
      const allDids = [...new Set([me, ...input.participantDids])];

      // V03: participant count 2..12 (and exactly 2 for one-to-one contexts).
      if (allDids.length < MIN_THREAD_PARTICIPANTS || allDids.length > MAX_THREAD_PARTICIPANTS) {
        return err(threadErrors.make('COMMS_THREAD_PARTICIPANT_LIMIT'));
      }
      if (ONE_TO_ONE_CONTEXT_TYPES.has(input.contextType) && allDids.length !== 2) {
        return err(threadErrors.make('COMMS_THREAD_PARTICIPANT_LIMIT'));
      }

      // V02: local principal has not blocked any participant in its own block list.
      for (const did of allDids) {
        if (did !== me && blocked(ctx.tx, did)) {
          return err(appError('BLOCKED_PARTY'));
        }
      }

      // V01 / V06: context validation and recipient mailbox resolution.
      let contextTenantId: string | undefined;
      let contextRecipients: readonly ThreadRecipientMailbox[] = [];
      if (input.contextType === 'direct') {
        if (input.contextId !== undefined) return err(appError('VALIDATION_FAILED'));
        if (options.hasKnownDeviceKey) {
          for (const did of allDids) {
            if (!options.hasKnownDeviceKey(ctx.tx, did)) {
              return err(appError('VALIDATION_FAILED', { fields: [{ path: 'participantDids', code: 'no_known_device_key' }] }));
            }
          }
        }
        contextRecipients = input.participantMailboxes ?? [];
      } else {
        if (!input.contextId) return err(appError('VALIDATION_FAILED'));
        const port = options.contextPort?.(input.contextType);
        if (!port || !port.exists(ctx.tx, input.contextId)) {
          return err(appError('NOT_FOUND'));
        }
        if (port.isClosed(ctx.tx, input.contextId)) {
          return err(appError('VALIDATION_FAILED', { fields: [{ path: 'contextId', code: 'context_closed' }] }));
        }
        if (input.contextType === 'proposal' && !port.isParty(ctx.tx, input.contextId, me)) {
          return err(appError('VALIDATION_FAILED'));
        }
        if (GROUP_CONTEXT_TYPES.has(input.contextType)) {
          const roster = new Set(port.roster(ctx.tx, input.contextId));
          for (const did of allDids) {
            if (!roster.has(did)) return err(appError('VALIDATION_FAILED'));
          }
        }
        contextTenantId = port.contextTenantId?.(ctx.tx, input.contextId);
        contextRecipients = [...port.recipients(ctx.tx, input.contextId), ...(input.participantMailboxes ?? [])];
      }

      // V13: creator must have 1..3 own replyMailboxes, and at least one mailbox per other participant.
      const ownMailboxes = options.ownReplyMailboxes(ctx.tx);
      if (!hasUniqueRelays(ownMailboxes)) {
        return err(threadErrors.make('COMMS_THREAD_OPEN_REJECTED'));
      }

      const otherDids = allDids.filter(d => d !== me);
      const mailboxesByDid = new Map<string, ThreadReplyMailbox[]>();
      for (const rec of contextRecipients) {
        if (!otherDids.includes(rec.did)) continue;
        const list = mailboxesByDid.get(rec.did) ?? [];
        if (!list.some(m => m.relayId === rec.relayId) && list.length < MAX_THREAD_REPLY_MAILBOXES) {
          list.push({ relayId: rec.relayId, mailboxId: rec.mailboxId });
          mailboxesByDid.set(rec.did, list);
        }
      }
      for (const did of otherDids) {
        if ((mailboxesByDid.get(did)?.length ?? 0) === 0) {
          return err(threadErrors.make('COMMS_THREAD_OPEN_REJECTED'));
        }
      }

      // Deterministic derivation & generation calculation.
      const keyHash = deriveThreadKeyHash({
        contextTenantId,
        contextType: input.contextType,
        contextId: input.contextId,
        participantDids: allDids,
      });
      const repo = ctx.tx.repo(threadRepo);
      const existingPage = repo.query({ where: { keyHash }, limit: 100 });
      if (!existingPage.ok) return existingPage;
      const prior = existingPage.value.items;
      const open = prior.find(r => r.data.status !== 'archived');
      // V04: idempotent return with existing: true if a non-archived thread already exists.
      if (open) {
        return ok({
          threadId: open.id,
          generation: open.data.generation,
          revision: open.revision,
          existing: true,
        });
      }

      // V07: creator vault UX guard — max 30 new threads per day.
      const rateRepo = ctx.tx.repo(threadRateRepo);
      const rateRow = rateRepo.get(me);
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const rateReset = !rateRow || nowMs - Date.parse(rateRow.data.windowStart) >= DAY_MS;
      const usedToday = rateReset ? 0 : rateRow.data.count;
      if (usedToday >= MAX_NEW_THREADS_PER_DAY_UX) {
        return err(appError('RATE_LIMITED', { retryAfterMs: DAY_MS }));
      }
      const savedRate = rateRepo.put(
        me,
        { count: usedToday + 1, windowStart: rateReset ? nowIso : rateRow.data.windowStart },
        { expectedRevision: rateRow?.revision ?? 0 },
      );
      if (!savedRate.ok) return savedRate;

      const maxGen = prior.reduce((acc, row) => Math.max(acc, row.data.generation), 0);
      const generation = maxGen + 1;
      const threadId = deriveThreadId({
        contextTenantId,
        contextType: input.contextType,
        contextId: input.contextId,
        participantDids: allDids,
        generation,
      });

      const openParticipants: ThreadOpenParticipant[] = allDids.map(did => ({
        did,
        role: did === me ? 'owner' : 'member',
        ...(did === me
          ? { replyMailboxes: [...ownMailboxes] }
          : mailboxesByDid.get(did)?.length
            ? { replyMailboxes: mailboxesByDid.get(did)! }
            : {}),
      }));

      let statement: ThreadOpenStatement;
      try {
        statement = await signThreadOpen(options.signer(), {
          threadId,
          ...(contextTenantId !== undefined ? { contextTenantId } : {}),
          contextType: input.contextType,
          ...(input.contextId !== undefined ? { contextId: input.contextId } : {}),
          generation,
          participants: openParticipants,
          createdBy: me,
          createdAtClaim: nowIso,
        });
      } catch {
        return err(threadErrors.make('COMMS_THREAD_OPEN_REJECTED'));
      }

      const participants: ThreadParticipant[] = openParticipants.map(p => ({
        did: p.did,
        role: p.role,
        joinedAtClaim: nowIso,
        ...(p.replyMailboxes ? { replyMailboxes: p.replyMailboxes } : {}),
        ...(p.did === me ? { muteForever: false } : {}),
      }));

      const record: ThreadRecord = {
        id: threadId,
        tenantId: ctx.tenantId,
        ...(contextTenantId !== undefined ? { contextTenantId } : {}),
        contextType: input.contextType,
        ...(input.contextId !== undefined ? { contextId: input.contextId } : {}),
        generation,
        threadKeyHash: keyHash,
        participants,
        openStatementCid: statement.cid,
        origin: 'local',
        status: 'active',
        lastActivityAt: nowIso,
        createdBy: me,
        createdAt: nowIso,
      };

      const saved = repo.put(threadId, record, { expectedRevision: 0 });
      if (!saved.ok) return saved;

      // Publish signed classrup.comms.thread_open/v1 via StatementPublisherPort or outbox.
      const recipientList: ThreadRecipientMailbox[] = [];
      for (const [did, list] of mailboxesByDid.entries()) {
        for (const mb of list) recipientList.push({ did, relayId: mb.relayId, mailboxId: mb.mailboxId });
      }
      if (options.publishStatement) {
        options.publishStatement(ctx.tx, {
          statement,
          recipients: recipientList,
          stream: `thr:${threadId}`,
        });
      } else {
        for (const r of recipientList) {
          ctx.tx.sync.enqueue(`${r.relayId}/mailbox/${r.mailboxId}`, statement);
        }
      }

      ctx.emit(threadCreatedEvent, {
        aggregate: { type: 'thread', id: threadId },
        revision: saved.value.revision,
        payload: {
          threadId,
          generation,
          contextType: input.contextType,
          ...(input.contextId !== undefined ? { contextId: input.contextId } : {}),
          participantDids: allDids,
          createdBy: me,
          origin: 'local',
        },
      });

      return ok({
        threadId,
        generation,
        revision: saved.value.revision,
        existing: false,
      });
    },
  });

  const archive = defineCommand({
    name: 'comms.thread.archive',
    module: 'F08.S01.M02',
    capability: 'comms.thread.archive',
    surface: 'vault',
    idempotent: true,
    input: z.strictObject({
      threadId: z.string().regex(UUIDV8_RE),
      expectedRevision: z.int().min(1),
    }),
    handler(ctx, input) {
      if (!isLocal(ctx)) return err(appError('FORBIDDEN'));
      const me = options.localPrincipal();
      const repo = ctx.tx.repo(threadRepo);
      const row = repo.get(input.threadId);
      if (!row || !isCurrentParticipant(row.data, me)) return err(appError('NOT_FOUND'));
      if (!ONE_TO_ONE_CONTEXT_TYPES.has(row.data.contextType)) {
        return err(appError('FORBIDDEN'));
      }
      if (row.data.status === 'archived') {
        if (row.revision === input.expectedRevision) {
          return ok({ threadId: row.id, revision: row.revision, archivedAt: row.data.archivedAt! });
        }
        return err(appError('CONFLICT_STATE'));
      }
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      const archivedAt = ctx.clock.iso();
      const saved = repo.put(
        row.id,
        {
          ...row.data,
          status: 'archived',
          archiveReason: 'manual',
          archivedAt,
        },
        { expectedRevision: row.revision },
      );
      if (!saved.ok) return saved;
      ctx.emit(threadArchivedEvent, {
        aggregate: { type: 'thread', id: row.id },
        revision: saved.value.revision,
        payload: {
          threadId: row.id,
          contextType: row.data.contextType,
          ...(row.data.contextId !== undefined ? { contextId: row.data.contextId } : {}),
          participantDids: activeParticipantDids(row.data),
          reason: 'manual',
        },
      });
      return ok({ threadId: row.id, revision: saved.value.revision, archivedAt });
    },
  });

  const mute = defineCommand({
    name: 'comms.thread.mute',
    module: 'F08.S01.M02',
    capability: 'comms.thread.mute',
    surface: 'vault',
    idempotent: true,
    input: z.strictObject({
      threadId: z.string().regex(UUIDV8_RE),
      duration: z.enum(THREAD_MUTE_DURATIONS),
    }),
    handler(ctx, input) {
      if (!isLocal(ctx)) return err(appError('FORBIDDEN'));
      const me = options.localPrincipal();
      const repo = ctx.tx.repo(threadRepo);
      const row = repo.get(input.threadId);
      if (!row || !isCurrentParticipant(row.data, me)) return err(appError('NOT_FOUND'));
      if (row.data.status === 'archived') return err(appError('CONFLICT_STATE'));

      const nowMs = ctx.clock.now();
      let mutedUntil: string | undefined;
      let muteForever = false;
      if (input.duration === '1h') mutedUntil = new Date(nowMs + 3_600_000).toISOString();
      else if (input.duration === '8h') mutedUntil = new Date(nowMs + 8 * 3_600_000).toISOString();
      else if (input.duration === '24h') mutedUntil = new Date(nowMs + 24 * 3_600_000).toISOString();
      else if (input.duration === 'forever') muteForever = true;

      const updatedParticipants = row.data.participants.map(p => {
        if (p.did !== me) return p;
        const { mutedUntil: _oldUntil, ...rest } = p;
        return {
          ...rest,
          ...(mutedUntil !== undefined ? { mutedUntil } : {}),
          muteForever,
        };
      });

      const saved = repo.put(
        row.id,
        { ...row.data, participants: updatedParticipants },
        { expectedRevision: row.revision },
      );
      if (!saved.ok) return saved;
      return ok({
        threadId: row.id,
        ...(mutedUntil !== undefined ? { mutedUntil } : {}),
        muteForever,
      });
    },
  });

  const acceptRequest = defineCommand({
    name: 'comms.thread.accept_request',
    module: 'F08.S01.M02',
    capability: 'comms.thread.manage_request',
    surface: 'vault',
    idempotent: true,
    input: z.strictObject({
      threadId: z.string().regex(UUIDV8_RE),
      expectedRevision: z.int().min(1),
    }),
    handler(ctx, input) {
      if (!isLocal(ctx)) return err(appError('FORBIDDEN'));
      const me = options.localPrincipal();
      const repo = ctx.tx.repo(threadRepo);
      const row = repo.get(input.threadId);
      if (!row || !isCurrentParticipant(row.data, me)) return err(appError('NOT_FOUND'));
      if (row.data.status !== 'request') return err(appError('CONFLICT_STATE'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      if (blocked(ctx.tx, row.data.createdBy)) {
        return err(appError('BLOCKED_PARTY'));
      }
      const { requestReason: _rr, ...rest } = row.data;
      const saved = repo.put(
        row.id,
        { ...rest, status: 'active', lastActivityAt: ctx.clock.iso() },
        { expectedRevision: row.revision },
      );
      if (!saved.ok) return saved;
      ctx.emit(threadCreatedEvent, {
        aggregate: { type: 'thread', id: row.id },
        revision: saved.value.revision,
        payload: {
          threadId: row.id,
          generation: row.data.generation,
          contextType: row.data.contextType,
          ...(row.data.contextId !== undefined ? { contextId: row.data.contextId } : {}),
          participantDids: activeParticipantDids(row.data),
          createdBy: row.data.createdBy,
          origin: 'mirrored',
        },
      });
      return ok({ threadId: row.id, revision: saved.value.revision, status: 'active' as const });
    },
  });

  const declineRequest = defineCommand({
    name: 'comms.thread.decline_request',
    module: 'F08.S01.M02',
    capability: 'comms.thread.manage_request',
    surface: 'vault',
    idempotent: true,
    input: z.strictObject({
      threadId: z.string().regex(UUIDV8_RE),
      expectedRevision: z.int().min(1),
      block: z.boolean().optional(),
    }),
    handler(ctx, input) {
      if (!isLocal(ctx)) return err(appError('FORBIDDEN'));
      const me = options.localPrincipal();
      const repo = ctx.tx.repo(threadRepo);
      const row = repo.get(input.threadId);
      if (!row || !isCurrentParticipant(row.data, me)) return err(appError('NOT_FOUND'));
      if (row.data.status !== 'request') return err(appError('CONFLICT_STATE'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      const reason: ThreadArchiveReason = input.block ? 'blocked' : 'declined';
      if (input.block && row.data.createdBy !== me) {
        options.blockDidLocally?.(ctx.tx, row.data.createdBy);
      }
      const saved = repo.put(
        row.id,
        {
          ...row.data,
          status: 'archived',
          archiveReason: reason,
          archivedAt: ctx.clock.iso(),
        },
        { expectedRevision: row.revision },
      );
      if (!saved.ok) return saved;
      ctx.emit(threadArchivedEvent, {
        aggregate: { type: 'thread', id: row.id },
        revision: saved.value.revision,
        payload: {
          threadId: row.id,
          contextType: row.data.contextType,
          ...(row.data.contextId !== undefined ? { contextId: row.data.contextId } : {}),
          participantDids: activeParticipantDids(row.data),
          reason,
        },
      });
      return ok({ threadId: row.id, revision: saved.value.revision, status: 'archived' as const });
    },
  });

  const receiveOpen = defineCommand({
    name: 'comms.thread.receive_open',
    module: 'F08.S01.M02',
    capability: 'comms.thread.receive_open',
    surface: 'vault',
    idempotent: true,
    input: z.strictObject({
      envelope: z.unknown(),
      provenance: provenanceSchema.default({ via: [] }),
    }),
    async handler(ctx, input) {
      if (!isLocal(ctx)) return err(appError('FORBIDDEN'));
      const me = options.localPrincipal();
      const verified = await verifyThreadOpen(input.envelope, {
        ...(options.keyFor ? { keyFor: options.keyFor } : {}),
      });
      if (!verified.ok) return verified;
      const stmt = verified.value;
      const p = stmt.payload;

      if (!p.participants.some(x => x.did === me)) {
        return err(threadErrors.make('COMMS_THREAD_OPEN_REJECTED'));
      }

      // N7: silently drop statements from DIDs the local principal blocked without signalling anything.
      if (p.createdBy !== me && blocked(ctx.tx, p.createdBy)) {
        return ok({ threadId: p.threadId, status: 'archived' as const, existing: false });
      }

      // V08: entitlement check per context type.
      let contextMissing = false;
      if (p.contextType !== 'direct') {
        const port = options.contextPort?.(p.contextType);
        if (!p.contextId || !port || !port.exists(ctx.tx, p.contextId)) {
          contextMissing = true;
        } else if (p.contextType === 'listing') {
          const owner = port.listingOwner?.(ctx.tx, p.contextId);
          if (owner && !p.participants.some(x => x.did === owner)) {
            return err(threadErrors.make('COMMS_THREAD_OPEN_REJECTED'));
          }
        } else if (p.contextType === 'proposal') {
          if (!port.isParty(ctx.tx, p.contextId, p.createdBy)) {
            return err(threadErrors.make('COMMS_THREAD_OPEN_REJECTED'));
          }
        } else {
          // cycle, booking, rental: createdBy and every listed participant must be on context roster.
          const roster = new Set(port.roster(ctx.tx, p.contextId));
          if (!roster.has(p.createdBy) || !p.participants.every(x => roster.has(x.did))) {
            return err(threadErrors.make('COMMS_THREAD_OPEN_REJECTED'));
          }
        }
      }

      const repo = ctx.tx.repo(threadRepo);
      const existing = repo.get(p.threadId);
      if (existing) {
        // Idempotent concurrent create or replay: update creator's verified replyMailboxes only.
        const creatorEntry = p.participants.find(x => x.did === p.createdBy);
        if (creatorEntry?.replyMailboxes) {
          const updatedParticipants = existing.data.participants.map(part =>
            part.did === p.createdBy ? { ...part, replyMailboxes: creatorEntry.replyMailboxes } : part,
          );
          const updated = repo.put(
            existing.id,
            { ...existing.data, participants: updatedParticipants },
            { expectedRevision: existing.revision },
          );
          if (!updated.ok) return updated;
        }
        return ok({ threadId: existing.id, status: existing.data.status, existing: true });
      }

      const keyHash = deriveThreadKeyHash({
        contextTenantId: p.contextTenantId,
        contextType: p.contextType,
        contextId: p.contextId,
        participantDids: p.participants.map(x => x.did),
      });

      const knownSender = p.createdBy === me || (options.isKnownSender?.(ctx.tx, p.createdBy) ?? false);
      const isRequest = contextMissing || !knownSender;

      // V10: receiving vault cap on pending message requests (5 per unknown DID, 100 total).
      if (isRequest) {
        const pendingPage = repo.query({ where: { status: 'request' }, limit: MAX_THREAD_REQUESTS_TOTAL + 1 });
        if (!pendingPage.ok) return pendingPage;
        const pending = pendingPage.value.items;
        const perSender = pending.filter(r => r.data.createdBy === p.createdBy).length;
        if (pending.length >= MAX_THREAD_REQUESTS_TOTAL || perSender >= MAX_THREAD_REQUESTS_PER_DID) {
          return ok({ threadId: p.threadId, status: 'archived' as const, existing: false });
        }
      }

      // Check for older generation with same keyHash -> supersede active older generation.
      const siblingsPage = repo.query({ where: { keyHash }, limit: 100 });
      if (!siblingsPage.ok) return siblingsPage;
      const nowIso = ctx.clock.iso();
      for (const sibling of siblingsPage.value.items) {
        if (sibling.data.status !== 'archived' && sibling.data.generation < p.generation) {
          const archived = repo.put(
            sibling.id,
            {
              ...sibling.data,
              status: 'archived',
              archiveReason: 'superseded',
              supersededBy: p.threadId,
              archivedAt: nowIso,
            },
            { expectedRevision: sibling.revision },
          );
          if (!archived.ok) return archived;
          ctx.emit(threadArchivedEvent, {
            aggregate: { type: 'thread', id: sibling.id },
            revision: archived.value.revision,
            payload: {
              threadId: sibling.id,
              contextType: sibling.data.contextType,
              ...(sibling.data.contextId !== undefined ? { contextId: sibling.data.contextId } : {}),
              participantDids: activeParticipantDids(sibling.data),
              reason: 'superseded',
              supersededBy: p.threadId,
            },
          });
        }
      }

      const ownMailboxes = options.ownReplyMailboxes(ctx.tx);
      const participants: ThreadParticipant[] = p.participants.map(part => {
        // N27: only store replyMailboxes authored by the statement creator (or own mailboxes for self).
        const replyMailboxes =
          part.did === p.createdBy
            ? part.replyMailboxes
            : part.did === me && hasUniqueRelays(ownMailboxes)
              ? [...ownMailboxes]
              : undefined;
        return {
          did: part.did,
          role: part.role,
          joinedAtClaim: p.createdAtClaim,
          ...(replyMailboxes ? { replyMailboxes } : {}),
          ...(part.did === me ? { muteForever: false } : {}),
          ...(part.did !== me && blocked(ctx.tx, part.did) ? { hiddenByLocalBlock: true } : {}),
        };
      });

      const status: ThreadStatus = isRequest ? 'request' : 'active';
      const record: ThreadRecord = {
        id: p.threadId,
        tenantId: ctx.tenantId,
        ...(p.contextTenantId !== undefined ? { contextTenantId: p.contextTenantId } : {}),
        contextType: p.contextType,
        ...(p.contextId !== undefined ? { contextId: p.contextId } : {}),
        generation: p.generation,
        threadKeyHash: keyHash,
        participants,
        openStatementCid: stmt.cid,
        origin: 'mirrored',
        receivedAt: nowIso,
        status,
        ...(isRequest ? { requestReason: contextMissing ? 'context_missing' : 'unknown_sender' } : {}),
        lastActivityAt: nowIso,
        createdBy: p.createdBy,
        createdAt: nowIso,
      };

      const saved = repo.put(p.threadId, record, { expectedRevision: 0 });
      if (!saved.ok) return saved;

      if (status === 'active') {
        const fedCtx = receivedFrom(
          ctx,
          { author: stmt.author, sig: stmt.sig },
          ctx.actor.kind === 'anonymous' ? undefined : ctx.actor.id,
        );
        fedCtx.emit(threadCreatedEvent, {
          aggregate: { type: 'thread', id: p.threadId },
          revision: saved.value.revision,
          payload: {
            threadId: p.threadId,
            generation: p.generation,
            contextType: p.contextType,
            ...(p.contextId !== undefined ? { contextId: p.contextId } : {}),
            participantDids: p.participants.map(x => x.did),
            createdBy: p.createdBy,
            origin: 'mirrored',
          },
        });
      }

      return ok({ threadId: p.threadId, status, existing: false });
    },
  });

  const refreshReplyMailboxes = defineCommand({
    name: 'comms.thread.refresh_reply_mailboxes',
    module: 'F08.S01.M02',
    capability: 'comms.thread.receive_open',
    surface: 'vault',
    idempotent: true,
    input: z.strictObject({
      threadId: z.string().regex(UUIDV8_RE),
      did: verifiedDid,
      replyMailboxes: z.array(threadReplyMailboxSchema).min(1).max(MAX_THREAD_REPLY_MAILBOXES),
      sourceCid: z.string().regex(CID_RE),
    }),
    handler(ctx, input) {
      if (!isLocal(ctx)) return err(appError('FORBIDDEN'));
      if (!hasUniqueRelays(input.replyMailboxes)) {
        return err(appError('VALIDATION_FAILED'));
      }
      const repo = ctx.tx.repo(threadRepo);
      const row = resolveEffectiveThread(ctx.tx, input.threadId, ctx.clock.now());
      if (!row) return err(appError('NOT_FOUND'));
      if (!isCurrentParticipant(row.data, input.did)) {
        return err(appError('FORBIDDEN'));
      }
      const updatedParticipants = row.data.participants.map(part =>
        part.did === input.did ? { ...part, replyMailboxes: [...input.replyMailboxes] } : part,
      );
      const saved = repo.put(
        row.id,
        { ...row.data, participants: updatedParticipants, lastActivityAt: ctx.clock.iso() },
        { expectedRevision: row.revision },
      );
      if (!saved.ok) return saved;
      return ok({
        threadId: row.id,
        did: input.did,
        replyMailboxes: [...input.replyMailboxes],
        revision: saved.value.revision,
      });
    },
  });

  const listMine = defineQuery({
    name: 'comms.thread.list_mine',
    module: 'F08.S01.M02',
    capability: 'comms.thread.read_own',
    surface: 'vault',
    input: z.strictObject({
      status: z.enum(THREAD_STATUSES).optional(),
      contextType: z.enum(THREAD_CONTEXT_TYPES).optional(),
      cursor: z.string().max(2000).optional(),
      limit: z.int().min(1).max(50).default(50),
    }),
    handler(ctx, input) {
      if (!isLocal(ctx)) return err(appError('FORBIDDEN'));
      const me = options.localPrincipal();
      const page = ctx.tx.repo(threadRepo).query({
        ...(input.status ? { where: { status: input.status } } : {}),
        limit: 500,
      });
      if (!page.ok) return page;
      const filtered = page.value.items
        .map(r => r.data)
        .filter(t => t.participants.some(p => p.did === me))
        .filter(t => !input.contextType || t.contextType === input.contextType)
        .sort((a, b) => (a.lastActivityAt > b.lastActivityAt ? -1 : a.lastActivityAt < b.lastActivityAt ? 1 : a.id < b.id ? -1 : 1));

      let startIdx = 0;
      if (input.cursor) {
        const idx = filtered.findIndex(t => t.id === input.cursor);
        startIdx = idx >= 0 ? idx + 1 : filtered.length;
      }
      const slice = filtered.slice(startIdx, startIdx + input.limit);
      const nextCursor = startIdx + input.limit < filtered.length ? slice[slice.length - 1]?.id : undefined;
      return ok({
        items: slice,
        ...(nextCursor !== undefined ? { nextCursor } : {}),
      });
    },
  });

  const get = defineQuery({
    name: 'comms.thread.get',
    module: 'F08.S01.M02',
    capability: 'comms.thread.read_own',
    surface: 'vault',
    input: z.strictObject({
      threadId: z.string().regex(UUIDV8_RE),
    }),
    handler(ctx, input) {
      if (!isLocal(ctx)) return err(appError('FORBIDDEN'));
      const me = options.localPrincipal();
      const row = ctx.tx.repo(threadRepo).get(input.threadId);
      if (!row || !row.data.participants.some(p => p.did === me)) {
        return err(appError('NOT_FOUND'));
      }
      return ok({ thread: row.data });
    },
  });

  const recipients = defineQuery({
    name: 'comms.thread.recipients',
    module: 'F08.S01.M02',
    capability: 'comms.thread.read_own',
    surface: 'vault',
    input: z.strictObject({
      threadId: z.string().regex(UUIDV8_RE),
    }),
    handler(ctx, input) {
      if (!isLocal(ctx)) return err(appError('FORBIDDEN'));
      const me = options.localPrincipal();
      const row = resolveEffectiveThread(ctx.tx, input.threadId, ctx.clock.now());
      if (!row || !row.data.participants.some(p => p.did === me)) {
        return err(appError('NOT_FOUND'));
      }
      const items: ThreadRecipientMailbox[] = [];
      for (const participant of row.data.participants) {
        if (participant.did === me || participant.leftAt !== undefined) continue;
        const seenRelays = new Set<string>();
        for (const mb of participant.replyMailboxes ?? []) {
          if (seenRelays.has(mb.relayId) || seenRelays.size >= MAX_THREAD_REPLY_MAILBOXES) continue;
          seenRelays.add(mb.relayId);
          items.push({ did: participant.did, relayId: mb.relayId, mailboxId: mb.mailboxId });
        }
      }
      return ok({ items });
    },
  });

  return {
    create,
    archive,
    mute,
    acceptRequest,
    declineRequest,
    receiveOpen,
    refreshReplyMailboxes,
    listMine,
    get,
    recipients,
    all: [
      create,
      archive,
      mute,
      acceptRequest,
      declineRequest,
      receiveOpen,
      refreshReplyMailboxes,
      listMine,
      get,
      recipients,
    ] as const,
  };
}

/**
 * Applies a verified `classrup.privacy.deletion_notice/v1` (kind: departure) across local threads.
 * V12: payload must match the strict allowlist with NO DID or threadId; the departing DID is taken
 * exclusively from `envelopeAuthor` (CTR-FED-001 FED-7).
 */
export function applyDepartureNoticeToThreads(
  tx: WriteScope,
  params: {
    readonly envelopeAuthor: string;
    readonly noticeCid: string;
    readonly payload: unknown;
    readonly receivedAtIso: string;
    readonly emit?: CommandContext['emit'];
  },
): Result<{ readonly updatedThreadIds: readonly string[]; readonly archivedThreadIds: readonly string[] }, AppError> {
  if (!isDecodableDid(params.envelopeAuthor) || !CID_RE.test(params.noticeCid)) {
    return err(appError('VALIDATION_FAILED'));
  }
  const parsed = departureNoticePayloadSchema.safeParse(params.payload);
  if (!parsed.success) {
    return err(appError('VALIDATION_FAILED'));
  }

  const repo = tx.repo(threadRepo);
  const page = repo.query({ limit: 500 });
  if (!page.ok) return page;

  const updatedThreadIds: string[] = [];
  const archivedThreadIds: string[] = [];

  for (const row of page.value.items) {
    const member = row.data.participants.find(p => p.did === params.envelopeAuthor && p.leftAt === undefined);
    if (!member) continue;
    const updatedParticipants = row.data.participants.map(p =>
      p.did === params.envelopeAuthor
        ? { ...p, leftAt: params.receivedAtIso, departedByNotice: params.noticeCid }
        : p,
    );
    const remainingActive = updatedParticipants.filter(p => p.leftAt === undefined);
    const shouldArchive = row.data.status !== 'archived' && remainingActive.length < MIN_THREAD_PARTICIPANTS;
    const nextRecord: ThreadRecord = {
      ...row.data,
      participants: updatedParticipants,
      ...(shouldArchive
        ? {
            status: 'archived' as const,
            archiveReason: 'participant_departed' as const,
            archivedAt: params.receivedAtIso,
          }
        : {}),
    };
    const saved = repo.put(row.id, nextRecord, { expectedRevision: row.revision });
    if (!saved.ok) return saved;
    updatedThreadIds.push(row.id);
    if (shouldArchive) {
      archivedThreadIds.push(row.id);
      params.emit?.(threadArchivedEvent, {
        aggregate: { type: 'thread', id: row.id },
        revision: saved.value.revision,
        payload: {
          threadId: row.id,
          contextType: row.data.contextType,
          ...(row.data.contextId !== undefined ? { contextId: row.data.contextId } : {}),
          participantDids: row.data.participants.map(p => p.did),
          reason: 'participant_departed',
        },
      });
    }
  }

  return ok({ updatedThreadIds, archivedThreadIds });
}

/**
 * Applies a local block (`identity.block.added`) silently in the blocker's vault only (N7):
 * direct threads archive with reason `blocked`; group threads mark the blocked participant hidden.
 */
export function applyLocalBlockToThreads(
  tx: WriteScope,
  params: {
    readonly localDid: string;
    readonly blockedDid: string;
    readonly nowIso: string;
    readonly emit?: CommandContext['emit'];
  },
): Result<{ readonly archivedThreadIds: readonly string[]; readonly hiddenInThreadIds: readonly string[] }, AppError> {
  const repo = tx.repo(threadRepo);
  const page = repo.query({ limit: 500 });
  if (!page.ok) return page;
  const archivedThreadIds: string[] = [];
  const hiddenInThreadIds: string[] = [];

  for (const row of page.value.items) {
    if (row.data.status === 'archived') continue;
    const hasBlocked = row.data.participants.some(p => p.did === params.blockedDid && p.leftAt === undefined);
    if (!hasBlocked) continue;
    if (row.data.contextType === 'direct' || (ONE_TO_ONE_CONTEXT_TYPES.has(row.data.contextType) && row.data.status === 'request')) {
      const saved = repo.put(
        row.id,
        {
          ...row.data,
          status: 'archived',
          archiveReason: 'blocked',
          archivedAt: params.nowIso,
        },
        { expectedRevision: row.revision },
      );
      if (!saved.ok) return saved;
      archivedThreadIds.push(row.id);
      params.emit?.(threadArchivedEvent, {
        aggregate: { type: 'thread', id: row.id },
        revision: saved.value.revision,
        payload: {
          threadId: row.id,
          contextType: row.data.contextType,
          ...(row.data.contextId !== undefined ? { contextId: row.data.contextId } : {}),
          participantDids: activeParticipantDids(row.data),
          reason: 'blocked',
        },
      });
    } else if (GROUP_CONTEXT_TYPES.has(row.data.contextType)) {
      const updatedParticipants = row.data.participants.map(p =>
        p.did === params.blockedDid ? { ...p, hiddenByLocalBlock: true } : p,
      );
      const saved = repo.put(row.id, { ...row.data, participants: updatedParticipants }, { expectedRevision: row.revision });
      if (!saved.ok) return saved;
      hiddenInThreadIds.push(row.id);
    }
  }
  return ok({ archivedThreadIds, hiddenInThreadIds });
}

/**
 * Applies idempotent group roster changes (e.g. `mutiny.party.joined` / `mutiny.party.left`),
 * deriving the deterministic threadId on first join and enforcing the 12-participant cap.
 */
export function applyContextRosterUpdate(
  tx: WriteScope,
  params: {
    readonly tenantId: string;
    readonly contextTenantId?: string;
    readonly contextType: Exclude<ThreadContextType, 'direct' | 'listing' | 'proposal'>;
    readonly contextId: string;
    readonly action: 'join' | 'leave';
    readonly partyDid: string;
    readonly seedParticipants?: readonly string[];
    readonly nowIso: string;
  },
): Result<{ readonly threadId: string }, AppError> {
  if (!isDecodableDid(params.partyDid)) return err(appError('VALIDATION_FAILED'));
  const threadId = deriveThreadId({
    contextTenantId: params.contextTenantId,
    contextType: params.contextType,
    contextId: params.contextId,
    participantDids: [],
    generation: 1,
  });
  const keyHash = deriveThreadKeyHash({
    contextTenantId: params.contextTenantId,
    contextType: params.contextType,
    contextId: params.contextId,
    participantDids: [],
  });
  const repo = tx.repo(threadRepo);
  const existing = repo.get(threadId);
  if (!existing) {
    if (params.action === 'leave') return ok({ threadId });
    const initialDids = [...new Set([...(params.seedParticipants ?? []), params.partyDid])];
    if (initialDids.length < MIN_THREAD_PARTICIPANTS || initialDids.length > MAX_THREAD_PARTICIPANTS) {
      return err(threadErrors.make('COMMS_THREAD_PARTICIPANT_LIMIT'));
    }
    const saved = repo.put(
      threadId,
      {
        id: threadId,
        tenantId: params.tenantId,
        ...(params.contextTenantId !== undefined ? { contextTenantId: params.contextTenantId } : {}),
        contextType: params.contextType,
        contextId: params.contextId,
        generation: 1,
        threadKeyHash: keyHash,
        participants: initialDids.map((did, idx) => ({
          did,
          role: idx === 0 ? 'owner' : 'member',
          joinedAtClaim: params.nowIso,
        })),
        origin: 'local',
        status: 'active',
        lastActivityAt: params.nowIso,
        createdBy: initialDids[0]!,
        createdAt: params.nowIso,
      },
      { expectedRevision: 0 },
    );
    return saved.ok ? ok({ threadId }) : saved;
  }

  if (existing.data.status === 'archived') return ok({ threadId });
  if (params.action === 'join') {
    const active = existing.data.participants.filter(p => p.leftAt === undefined);
    if (active.some(p => p.did === params.partyDid)) return ok({ threadId });
    if (active.length >= MAX_THREAD_PARTICIPANTS) {
      return err(threadErrors.make('COMMS_THREAD_PARTICIPANT_LIMIT'));
    }
    const saved = repo.put(
      threadId,
      {
        ...existing.data,
        participants: [
          ...existing.data.participants,
          { did: params.partyDid, role: 'member', joinedAtClaim: params.nowIso },
        ],
      },
      { expectedRevision: existing.revision },
    );
    return saved.ok ? ok({ threadId }) : saved;
  }

  // leave: set leftAt idempotently (never cleared)
  const target = existing.data.participants.find(p => p.did === params.partyDid && p.leftAt === undefined);
  if (!target) return ok({ threadId });
  const updatedParticipants = existing.data.participants.map(p =>
    p.did === params.partyDid && p.leftAt === undefined ? { ...p, leftAt: params.nowIso } : p,
  );
  const saved = repo.put(
    threadId,
    { ...existing.data, participants: updatedParticipants },
    { expectedRevision: existing.revision },
  );
  return saved.ok ? ok({ threadId }) : saved;
}

/** Local sweep for 90-day idle threads, 30-day expired requests, and 14-day closed-context grace periods. */
export function sweepThreads(
  tx: WriteScope,
  params: { readonly nowMs: number; readonly emit?: CommandContext['emit'] },
): Result<{ readonly archivedIds: readonly string[] }, AppError> {
  const repo = tx.repo(threadRepo);
  const page = repo.query({ limit: 500 });
  if (!page.ok) return page;
  const nowIso = new Date(params.nowMs).toISOString();
  const archivedIds: string[] = [];

  for (const row of page.value.items) {
    if (row.data.status === 'archived') continue;
    let reason: ThreadArchiveReason | undefined;
    if (row.data.status === 'request' && params.nowMs - Date.parse(row.data.createdAt) >= THREAD_REQUEST_EXPIRE_MS) {
      reason = 'declined';
    } else if (row.data.contextClosedAt && params.nowMs - Date.parse(row.data.contextClosedAt) >= THREAD_CONTEXT_CLOSE_GRACE_MS) {
      reason = 'context_closed';
    } else if (row.data.status === 'active' && params.nowMs - Date.parse(row.data.lastActivityAt) >= THREAD_IDLE_ARCHIVE_MS) {
      reason = 'idle';
    }
    if (!reason) continue;
    const saved = repo.put(
      row.id,
      { ...row.data, status: 'archived', archiveReason: reason, archivedAt: nowIso },
      { expectedRevision: row.revision },
    );
    if (!saved.ok) return saved;
    archivedIds.push(row.id);
    params.emit?.(threadArchivedEvent, {
      aggregate: { type: 'thread', id: row.id },
      revision: saved.value.revision,
      payload: {
        threadId: row.id,
        contextType: row.data.contextType,
        ...(row.data.contextId !== undefined ? { contextId: row.data.contextId } : {}),
        participantDids: activeParticipantDids(row.data),
        reason,
      },
    });
  }
  return ok({ archivedIds });
}
