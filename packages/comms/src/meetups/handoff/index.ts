// F08.S03.M02 Meetup Handoff (Check-in, No-Show Claims & Trusted-Contact Encrypted Share Links):
// - Zero-location check-ins inside [windowStart - 15m, windowEnd + 30m] signed as classrup.comms.checkin/v1
// - Signed no-show claims inside [windowEnd + 30m, windowEnd + 24h] with bidirectional contradiction detection
// - End-to-end encrypted trusted-contact snapshots (<= 2 KiB ciphertext on relay, key strictly in app-origin URL fragment, <= 24 h TTL)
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
  aeadDecrypt,
  aeadEncrypt,
  decodeBase64url,
  ed25519VerifyStrict,
  encodeBase64url,
  generateE2eeKey,
  jcs,
  parseStrictJson,
  publicKeyFromDid,
  sha256,
  sha256Base64url,
  type StatementSigner,
} from '@classrup/security';
import { resolveEffectiveThread } from '../../messaging/threads/index.ts';
import { meetupRepo } from '../coordination/index.ts';

export const MEETUP_CHECKIN_TYPE = 'classrup.comms.checkin/v1';
export const MEETUP_NO_SHOW_TYPE = 'classrup.comms.no_show_report/v1';
export const MEETUP_CHECKIN_SCHEMA = 'classrup.comms.meetup_checkin/v1';
export const MEETUP_SHARE_SCHEMA = 'classrup.comms.meetup_share/v1';

export const CHECKIN_STATUSES = ['pending', 'checked_in', 'no_show', 'void'] as const;
export type CheckinStatus = (typeof CHECKIN_STATUSES)[number];

export const CHECKIN_VOID_REASONS = ['meetup_cancelled', 'rescheduled', 'window_elapsed', 'not_applicable'] as const;
export type CheckinVoidReason = (typeof CHECKIN_VOID_REASONS)[number];

export const SHARE_REVOKE_REASONS = ['owner', 'cancelled', 'rescheduled', 'expired'] as const;
export type ShareRevokeReason = (typeof SHARE_REVOKE_REASONS)[number];

export const CHECKIN_EARLY_WINDOW_MS = 15 * 60_000;
export const CHECKIN_LATE_WINDOW_MS = 30 * 60_000;
export const NO_SHOW_GRACE_MS = 30 * 60_000;
export const NO_SHOW_REPORT_WINDOW_MS = 24 * 3_600_000;
export const SHARE_DEFAULT_EXPIRES_MS = 6 * 3_600_000; // 21_600_000 ms
export const SHARE_MAX_EXPIRES_MS = 24 * 3_600_000; // 86_400_000 ms
export const SHARE_MAX_AFTER_WINDOW_END_MS = 6 * 3_600_000;
export const SHARE_MAX_ACTIVE_PER_MEETUP = 3;
export const SHARE_MAX_ACTIVE_PER_DEVICE_RELAY = 20;
export const SHARE_MAX_PLAINTEXT_BYTES = 1024;
export const SHARE_MAX_CIPHERTEXT_BYTES = 2048;
export const MAX_NO_SHOW_REPORTS_PER_DAY_UX = 5;
export const MAX_INBOUND_NO_SHOW_PER_MEETUP_REPORTER = 3;
const DAY_MS = 86_400_000;

export const meetupHandoffErrors = defineErrors({
  COMMS_CHECKIN_OUTSIDE_WINDOW: { status: 409, retryable: false },
  COMMS_CHECKIN_SIGNATURE_INVALID: { status: 422, retryable: false },
  COMMS_NO_SHOW_NOT_ALLOWED: { status: 409, retryable: false },
  COMMS_SHARE_LIMIT: { status: 409, retryable: false },
});

const encoder = new TextEncoder();
const fatalUtf8 = new TextDecoder('utf-8', { fatal: true });
const CID_RE = /^sha256-[A-Za-z0-9_-]{43}$/;
const B64URL_64_RE = /^[A-Za-z0-9_-]{86}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const RELAY_ID_RE = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/;
const verifiedDid = z.string().max(128).refine(isDecodableDid, { params: { code: 'INVALID_DID_KEY' } });

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i]!.toString(16).padStart(2, '0');
  return out;
}

function digestOf(value: unknown): string {
  return `sha256-${sha256Base64url(encoder.encode(jcs(value)))}`;
}

// ------------------------------------------------------------------ signed statements (zero location)

export const checkinPayloadSchema = z.strictObject({
  meetupId: uuidv7(),
  proposalHash: z.string().regex(CID_RE),
  partyDid: verifiedDid,
  checkedInAtClaim: timestamp(),
});
export type CheckinPayload = z.output<typeof checkinPayloadSchema>;

export const checkinStatementSchema = z.strictObject({
  v: z.literal(1),
  type: z.literal(MEETUP_CHECKIN_TYPE),
  author: verifiedDid,
  payload: checkinPayloadSchema,
  cid: z.string().regex(CID_RE),
  sig: z.string().regex(B64URL_64_RE),
});
export type CheckinStatement = z.output<typeof checkinStatementSchema>;

export const noShowReportPayloadSchema = z.strictObject({
  meetupId: uuidv7(),
  proposalHash: z.string().regex(CID_RE),
  targetDid: verifiedDid,
  reportedByDid: verifiedDid,
  reportedAtClaim: timestamp(),
});
export type NoShowReportPayload = z.output<typeof noShowReportPayloadSchema>;

export const noShowReportStatementSchema = z.strictObject({
  v: z.literal(1),
  type: z.literal(MEETUP_NO_SHOW_TYPE),
  author: verifiedDid,
  payload: noShowReportPayloadSchema,
  cid: z.string().regex(CID_RE),
  sig: z.string().regex(B64URL_64_RE),
});
export type NoShowReportStatement = z.output<typeof noShowReportStatementSchema>;

export async function signCheckinStatement(
  signer: StatementSigner,
  payloadInput: CheckinPayload,
): Promise<CheckinStatement> {
  const payload = checkinPayloadSchema.parse(payloadInput);
  if (signer.principal !== payload.partyDid) throw new Error('FORBIDDEN');
  const unsigned = { v: 1 as const, type: MEETUP_CHECKIN_TYPE as typeof MEETUP_CHECKIN_TYPE, author: signer.principal, payload };
  const cid = digestOf(unsigned);
  const withCid = { ...unsigned, cid };
  const sig = encodeBase64url(await signer.sign(encoder.encode(jcs(withCid))));
  return Object.freeze({ ...withCid, sig });
}

export async function verifyCheckinStatement(
  input: unknown,
  options: { readonly keyFor?: (stmt: CheckinStatement) => Promise<Uint8Array | undefined> } = {},
): Promise<Result<CheckinStatement, AppError>> {
  const parsed = checkinStatementSchema.safeParse(input);
  if (!parsed.success) return err(meetupHandoffErrors.make('COMMS_CHECKIN_SIGNATURE_INVALID'));
  const stmt = parsed.data;
  try {
    const { cid: _cid, sig, ...unsigned } = stmt;
    if (digestOf(unsigned) !== stmt.cid) return err(meetupHandoffErrors.make('COMMS_CHECKIN_SIGNATURE_INVALID'));
    const pub = options.keyFor
      ? await options.keyFor(stmt)
      : stmt.author === stmt.payload.partyDid
        ? publicKeyFromDid(stmt.payload.partyDid)
        : undefined;
    if (!pub || pub.length !== 32) return err(meetupHandoffErrors.make('COMMS_CHECKIN_SIGNATURE_INVALID'));
    const valid = ed25519VerifyStrict(decodeBase64url(sig, 64), encoder.encode(jcs({ ...unsigned, cid: stmt.cid })), pub);
    if (!valid) return err(meetupHandoffErrors.make('COMMS_CHECKIN_SIGNATURE_INVALID'));
  } catch {
    return err(meetupHandoffErrors.make('COMMS_CHECKIN_SIGNATURE_INVALID'));
  }
  return ok(stmt);
}

export async function signNoShowReportStatement(
  signer: StatementSigner,
  payloadInput: NoShowReportPayload,
): Promise<NoShowReportStatement> {
  const payload = noShowReportPayloadSchema.parse(payloadInput);
  if (signer.principal !== payload.reportedByDid || payload.reportedByDid === payload.targetDid) {
    throw new Error('FORBIDDEN');
  }
  const unsigned = { v: 1 as const, type: MEETUP_NO_SHOW_TYPE as typeof MEETUP_NO_SHOW_TYPE, author: signer.principal, payload };
  const cid = digestOf(unsigned);
  const withCid = { ...unsigned, cid };
  const sig = encodeBase64url(await signer.sign(encoder.encode(jcs(withCid))));
  return Object.freeze({ ...withCid, sig });
}

export async function verifyNoShowReportStatement(
  input: unknown,
  options: { readonly keyFor?: (stmt: NoShowReportStatement) => Promise<Uint8Array | undefined> } = {},
): Promise<Result<NoShowReportStatement, AppError>> {
  const parsed = noShowReportStatementSchema.safeParse(input);
  if (!parsed.success) return err(meetupHandoffErrors.make('COMMS_CHECKIN_SIGNATURE_INVALID'));
  const stmt = parsed.data;
  if (stmt.payload.reportedByDid === stmt.payload.targetDid) {
    return err(meetupHandoffErrors.make('COMMS_CHECKIN_SIGNATURE_INVALID'));
  }
  try {
    const { cid: _cid, sig, ...unsigned } = stmt;
    if (digestOf(unsigned) !== stmt.cid) return err(meetupHandoffErrors.make('COMMS_CHECKIN_SIGNATURE_INVALID'));
    const pub = options.keyFor
      ? await options.keyFor(stmt)
      : stmt.author === stmt.payload.reportedByDid
        ? publicKeyFromDid(stmt.payload.reportedByDid)
        : undefined;
    if (!pub || pub.length !== 32) return err(meetupHandoffErrors.make('COMMS_CHECKIN_SIGNATURE_INVALID'));
    const valid = ed25519VerifyStrict(decodeBase64url(sig, 64), encoder.encode(jcs({ ...unsigned, cid: stmt.cid })), pub);
    if (!valid) return err(meetupHandoffErrors.make('COMMS_CHECKIN_SIGNATURE_INVALID'));
  } catch {
    return err(meetupHandoffErrors.make('COMMS_CHECKIN_SIGNATURE_INVALID'));
  }
  return ok(stmt);
}

// ------------------------------------------------------------------ encrypted trusted-contact share snapshot

/** V12: strict share snapshot schema — ONLY owner's own check-in state, place label, and window. */
export const shareSnapshotSchema = z.strictObject({
  placeLabel: z.string().min(1).max(160),
  windowStart: timestamp(),
  windowEnd: timestamp(),
  ownCheckinState: z.enum(CHECKIN_STATUSES),
  updatedAt: timestamp(),
});
export type ShareSnapshot = z.output<typeof shareSnapshotSchema>;

/**
 * Encrypts a trusted-contact snapshot (<= 1024 B plaintext -> <= 2048 B ciphertext) with XChaCha20-Poly1305.
 * Wire layout: `nonce (24 B) || ciphertext`. The returned `key` stays strictly in the app-origin URL fragment.
 */
export function encryptShareSnapshot(
  snapshotInput: ShareSnapshot,
  shareId: string,
  shareKey?: Uint8Array,
): Result<{ readonly ciphertextB64: string; readonly ciphertextBytes: Uint8Array; readonly key: Uint8Array; readonly keyHash: string }, AppError> {
  const parsed = shareSnapshotSchema.safeParse(snapshotInput);
  if (!parsed.success) return err(appError('VALIDATION_FAILED'));
  const plainBytes = encoder.encode(jcs(parsed.data));
  if (plainBytes.length > SHARE_MAX_PLAINTEXT_BYTES) {
    return err(appError('PAYLOAD_TOO_LARGE'));
  }
  const key = shareKey ? shareKey.slice() : generateE2eeKey();
  if (key.length !== 32) {
    key.fill(0);
    return err(appError('VALIDATION_FAILED'));
  }
  const aad = encoder.encode(`classrup.comms.share.v1|${shareId}`);
  const enc = aeadEncrypt(key, plainBytes, aad);
  if (!enc.ok) {
    key.fill(0);
    return enc;
  }
  const wire = new Uint8Array(24 + enc.value.ciphertext.length);
  wire.set(enc.value.nonce, 0);
  wire.set(enc.value.ciphertext, 24);
  if (wire.length > SHARE_MAX_CIPHERTEXT_BYTES) {
    key.fill(0);
    return err(appError('PAYLOAD_TOO_LARGE'));
  }
  const keyHash = bytesToHex(sha256(key));
  return ok({
    ciphertextB64: encodeBase64url(wire),
    ciphertextBytes: wire,
    key,
    keyHash,
  });
}

/** Decrypts a trusted-contact share snapshot using the fragment key on the app-origin viewer. */
export function decryptShareSnapshot(
  ciphertextB64: string,
  shareId: string,
  keyB64: string,
): Result<ShareSnapshot, AppError> {
  let wire: Uint8Array;
  let key: Uint8Array;
  try {
    wire = decodeBase64url(ciphertextB64, SHARE_MAX_CIPHERTEXT_BYTES);
    key = decodeBase64url(keyB64, 32);
  } catch {
    return err(appError('VALIDATION_FAILED'));
  }
  if (wire.length < 40 || key.length !== 32) return err(appError('VALIDATION_FAILED'));
  const nonce = wire.subarray(0, 24);
  const ct = wire.subarray(24);
  const aad = encoder.encode(`classrup.comms.share.v1|${shareId}`);
  const dec = aeadDecrypt(key, nonce, ct, aad);
  key.fill(0);
  if (!dec.ok) return dec;
  try {
    const obj = parseStrictJson(fatalUtf8.decode(dec.value));
    const parsed = shareSnapshotSchema.safeParse(obj);
    return parsed.success ? ok(parsed.data) : err(appError('VALIDATION_FAILED'));
  } catch {
    return err(appError('VALIDATION_FAILED'));
  }
}

export function buildShareViewerUrl(appOrigin: string, relayId: string, shareId: string, shareKey: Uint8Array): string {
  const base = appOrigin.replace(/\/+$/, '');
  return `${base}/share#r=${encodeURIComponent(relayId)}&s=${encodeURIComponent(shareId)}&k=${encodeBase64url(shareKey)}`;
}

// ------------------------------------------------------------------ repos & events

export const meetupCheckinRecordSchema = z.strictObject({
  id: uuidv7(),
  tenantId: z.string().min(1).max(128),
  meetupId: uuidv7(),
  proposalHash: z.string().regex(CID_RE),
  partyDid: verifiedDid,
  status: z.enum(CHECKIN_STATUSES),
  checkedInAtClaim: timestamp().optional(),
  receivedAt: timestamp().optional(),
  relayReceiptAt: timestamp().optional(),
  checkinStatementCid: z.string().regex(CID_RE).optional(),
  checkinStatement: checkinStatementSchema.optional(),
  reportedByDid: verifiedDid.optional(),
  reportStatementCid: z.string().regex(CID_RE).optional(),
  reportStatement: noShowReportStatementSchema.optional(),
  contradicted: z.boolean(),
  contradictionAnnounced: z.boolean(),
  voidReason: z.enum(CHECKIN_VOID_REASONS).optional(),
});
export type MeetupCheckinRecord = z.output<typeof meetupCheckinRecordSchema>;

export const meetupCheckinRepo = defineRepo({
  type: 'comms.meetup_checkin',
  schema: meetupCheckinRecordSchema,
  indexes: {
    meetup: d => d.meetupId,
    meetupPartyHash: d => `${d.meetupId}/${d.partyDid}/${d.proposalHash}`,
  },
});

// Device-only P3 record: stores keyHash ONLY, NEVER the share key.
export const meetupShareRecordSchema = z.strictObject({
  id: uuidv7(),
  meetupId: uuidv7(),
  ownerDid: verifiedDid,
  relayId: z.string().regex(RELAY_ID_RE),
  creatorKeyId: z.string().min(1).max(128),
  keyHash: z.string().regex(HEX64_RE),
  snapshotRevision: z.int().min(1),
  expiresAt: timestamp(),
  revoked: z.boolean(),
  blobState: z.enum(['stored', 'unavailable', 'deleted']),
  createdAt: timestamp(),
});
export type MeetupShareRecord = z.output<typeof meetupShareRecordSchema>;

export const meetupShareRepo = defineRepo({
  type: 'comms.meetup_share',
  schema: meetupShareRecordSchema,
  indexes: {
    meetup: d => d.meetupId,
    owner: d => d.ownerDid,
  },
});

// Relay-side ephemeral opaque blob table: carries NO P3 field and NO share key.
export const meetupShareBlobSchema = z.strictObject({
  shareId: uuidv7(),
  creatorKeyId: z.string().min(1).max(128),
  snapshotRevision: z.int().min(1),
  ciphertext: z.string().min(1).max(Math.ceil(SHARE_MAX_CIPHERTEXT_BYTES / 3) * 4 + 4),
  keyHash: z.string().regex(HEX64_RE),
  expiresAt: timestamp(),
});
export type MeetupShareBlobRecord = z.output<typeof meetupShareBlobSchema>;

export const meetupShareBlobRepo = defineRepo({
  type: 'comms.meetup_share_blob',
  schema: meetupShareBlobSchema,
  indexes: {
    creator: d => d.creatorKeyId,
  },
});

export const handoffRateRepo = defineRepo({
  type: 'comms.handoff_rate',
  schema: z.strictObject({
    noShowCount: z.int().min(0),
    windowStart: timestamp(),
  }),
  indexes: {},
});

export const meetupCheckedInEvent = defineEvent(
  'comms.meetup.checked_in',
  1,
  'P2',
  z.strictObject({
    meetupId: uuidv7(),
    partyDid: verifiedDid,
    partyDids: z.array(verifiedDid).min(2).max(12),
    checkedInAtClaim: timestamp(),
    checkinStatementCid: z.string().regex(CID_RE),
    origin: z.enum(['local', 'federated']),
  }),
);

export const meetupNoShowEvent = defineEvent(
  'comms.meetup.no_show',
  1,
  'P2',
  z.strictObject({
    meetupId: uuidv7(),
    targetDid: verifiedDid,
    reportedByDid: verifiedDid,
    reportStatementCid: z.string().regex(CID_RE),
    claim: z.literal(true),
    contradicted: z.boolean(),
    origin: z.enum(['local', 'federated']),
  }),
);

export const meetupNoShowContradictedEvent = defineEvent(
  'comms.meetup.no_show_contradicted',
  1,
  'P2',
  z.strictObject({
    meetupId: uuidv7(),
    targetDid: verifiedDid,
    reportedByDid: verifiedDid,
    reportStatementCid: z.string().regex(CID_RE),
    checkinStatementCid: z.string().regex(CID_RE),
  }),
);

export const meetupShareCreatedEvent = defineEvent(
  'comms.meetup_share.created',
  1,
  'P3',
  z.strictObject({
    shareId: uuidv7(),
    meetupId: uuidv7(),
    expiresAt: timestamp(),
  }),
);

export const meetupShareRevokedEvent = defineEvent(
  'comms.meetup_share.revoked',
  1,
  'P3',
  z.strictObject({
    shareId: uuidv7(),
    meetupId: uuidv7(),
    reason: z.enum(SHARE_REVOKE_REASONS),
  }),
);

export interface MeetupHandoffOptions {
  // Vault-side options
  localPrincipal?(): string;
  signer?(): StatementSigner;
  readonly appOrigin?: string;
  readonly relayId?: string;
  readonly shareFeatureEnabled?: boolean;
  isBlockedByLocal?(tx: ReadScope, did: string): boolean;
  /** Optional relay RPC adapter for vault share commands (put/delete). */
  putShareBlob?(input: {
    readonly shareId: string;
    readonly snapshotRevision: number;
    readonly ciphertext: string;
    readonly keyHash: string;
    readonly expiresAt: string;
  }): Promise<Result<{ readonly shareId: string; readonly snapshotRevision: number }, AppError>>;
  deleteShareBlob?(shareId: string): Promise<Result<{ readonly shareId: string; readonly deleted: true }, AppError>>;
  // Relay-side options
  authenticatedKeyId?(ctx: CommandContext | QueryContext): string | undefined;
}

function checkinKey(meetupId: string, partyDid: string, proposalHash: string): string {
  return `${meetupId}/${partyDid}/${proposalHash}`;
}

export function meetupHandoffDefinitions(options: MeetupHandoffOptions = {}) {
  const isLocal = (ctx: CommandContext | QueryContext): boolean => {
    const me = options.localPrincipal?.();
    return Boolean(me && ctx.actor.kind === 'user' && ctx.actor.id === me);
  };

  const relayCallerKey = (ctx: CommandContext | QueryContext): string | undefined =>
    options.authenticatedKeyId?.(ctx) ?? (ctx.actor.kind === 'user' ? ctx.actor.id : undefined);

  function enqueueToMeetupPeers(
    ctx: CommandContext,
    threadId: string,
    statement: { readonly cid: string; readonly type: string } & Record<string, unknown>,
  ) {
    const me = options.localPrincipal?.();
    const threadRow = resolveEffectiveThread(ctx.tx, threadId, ctx.clock.now());
    if (!threadRow) return;
    for (const p of threadRow.data.participants) {
      if (p.did === me || p.leftAt !== undefined) continue;
      for (const mb of p.replyMailboxes ?? []) {
        ctx.tx.sync.enqueue(`${mb.relayId}/mailbox/${mb.mailboxId}`, statement);
      }
    }
  }

  // ------------------------------------------------------------------ 1. comms.meetup.check_in
  const checkIn = defineCommand({
    name: 'comms.meetup.check_in',
    module: 'F08.S03.M02',
    capability: 'comms.meetup.check_in',
    surface: 'vault',
    idempotent: true,
    deliveryEligible: true,
    // V04: strictObject rejects coordinates, accuracy, device identifiers, or location fields!
    input: z.strictObject({
      meetupId: uuidv7(),
      expectedRevision: z.int().min(1),
    }),
    async handler(ctx, input) {
      if (!isLocal(ctx) || !options.localPrincipal || !options.signer) return err(appError('FORBIDDEN'));
      const me = options.localPrincipal();
      const meetupRow = ctx.tx.repo(meetupRepo).get(input.meetupId);
      if (!meetupRow) return err(appError('NOT_FOUND'));
      if (!meetupRow.data.partyDids.includes(me)) return err(appError('FORBIDDEN'));
      if (meetupRow.data.status !== 'agreed') return err(appError('CONFLICT_STATE'));

      const cRepo = ctx.tx.repo(meetupCheckinRepo);
      const idxKey = checkinKey(meetupRow.id, me, meetupRow.data.proposalHash);
      const existingPage = cRepo.query({ where: { meetupPartyHash: idxKey }, limit: 1 });
      if (!existingPage.ok) return existingPage;
      const existing = existingPage.value.items[0];

      // Idempotent replay if already checked in.
      if (existing && existing.data.status === 'checked_in') {
        return ok({
          checkinId: existing.id,
          status: 'checked_in' as const,
          checkedInAtClaim: existing.data.checkedInAtClaim!,
          revision: existing.revision,
        });
      }
      if (existing && existing.data.status !== 'pending') {
        return err(appError('CONFLICT_STATE'));
      }
      if (existing && existing.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: existing.revision } }));
      }
      if (!existing && meetupRow.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: meetupRow.revision } }));
      }

      // V02: local clock must be inside [windowStart - 15m, windowEnd + 30m].
      const nowMs = ctx.clock.now();
      const startMs = Date.parse(meetupRow.data.windowStart);
      const endMs = Date.parse(meetupRow.data.windowEnd);
      if (nowMs < startMs - CHECKIN_EARLY_WINDOW_MS || nowMs > endMs + CHECKIN_LATE_WINDOW_MS) {
        return err(meetupHandoffErrors.make('COMMS_CHECKIN_OUTSIDE_WINDOW'));
      }

      const checkedInAtClaim = ctx.clock.iso();
      const stmt = await signCheckinStatement(options.signer(), {
        meetupId: meetupRow.id,
        proposalHash: meetupRow.data.proposalHash,
        partyDid: me,
        checkedInAtClaim,
      });

      const checkinId = existing?.id ?? ctx.ids.next();
      const hasReport = Boolean(existing?.data.reportStatementCid);
      const contradicted = hasReport;
      const saved = cRepo.put(
        checkinId,
        {
          id: checkinId,
          tenantId: ctx.tenantId,
          meetupId: meetupRow.id,
          proposalHash: meetupRow.data.proposalHash,
          partyDid: me,
          status: 'checked_in',
          checkedInAtClaim,
          checkinStatementCid: stmt.cid,
          checkinStatement: stmt,
          ...(existing?.data.reportedByDid ? { reportedByDid: existing.data.reportedByDid } : {}),
          ...(existing?.data.reportStatementCid ? { reportStatementCid: existing.data.reportStatementCid } : {}),
          ...(existing?.data.reportStatement ? { reportStatement: existing.data.reportStatement } : {}),
          contradicted,
          contradictionAnnounced: existing?.data.contradictionAnnounced ?? false,
        },
        { expectedRevision: existing?.revision ?? 0 },
      );
      if (!saved.ok) return saved;

      enqueueToMeetupPeers(ctx, meetupRow.data.threadId, stmt);

      ctx.emit(meetupCheckedInEvent, {
        aggregate: { type: 'meetup_checkin', id: checkinId },
        revision: saved.value.revision,
        payload: {
          meetupId: meetupRow.id,
          partyDid: me,
          partyDids: meetupRow.data.partyDids,
          checkedInAtClaim,
          checkinStatementCid: stmt.cid,
          origin: 'local',
        },
      });

      return ok({
        checkinId,
        status: 'checked_in' as const,
        checkedInAtClaim,
        revision: saved.value.revision,
      });
    },
  });

  // ------------------------------------------------------------------ 2. comms.meetup.report_no_show
  const reportNoShow = defineCommand({
    name: 'comms.meetup.report_no_show',
    module: 'F08.S03.M02',
    capability: 'comms.meetup.report_no_show',
    surface: 'vault',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      meetupId: uuidv7(),
      targetDid: verifiedDid,
      expectedRevision: z.int().min(1),
    }),
    async handler(ctx, input) {
      if (!isLocal(ctx) || !options.localPrincipal || !options.signer) return err(appError('FORBIDDEN'));
      const me = options.localPrincipal();
      const meetupRow = ctx.tx.repo(meetupRepo).get(input.meetupId);
      if (!meetupRow) return err(appError('NOT_FOUND'));
      if (!meetupRow.data.partyDids.includes(me) || !meetupRow.data.partyDids.includes(input.targetDid) || input.targetDid === me) {
        return err(appError('FORBIDDEN'));
      }
      if (meetupRow.data.status !== 'agreed') return err(appError('CONFLICT_STATE'));

      // V05: time window [windowEnd + 30m, windowEnd + 24h].
      const nowMs = ctx.clock.now();
      const endMs = Date.parse(meetupRow.data.windowEnd);
      if (nowMs < endMs + NO_SHOW_GRACE_MS || nowMs > endMs + NO_SHOW_REPORT_WINDOW_MS) {
        return err(meetupHandoffErrors.make('COMMS_NO_SHOW_NOT_ALLOWED'));
      }

      const cRepo = ctx.tx.repo(meetupCheckinRepo);
      // V05: reporter must have status checked_in.
      const ownPage = cRepo.query({ where: { meetupPartyHash: checkinKey(meetupRow.id, me, meetupRow.data.proposalHash) }, limit: 1 });
      if (!ownPage.ok) return ownPage;
      const ownCheckin = ownPage.value.items[0];
      if (!ownCheckin || ownCheckin.data.status !== 'checked_in') {
        return err(meetupHandoffErrors.make('COMMS_NO_SHOW_NOT_ALLOWED'));
      }

      // Target record check: must NOT have a verified check-in in reporter's vault.
      const targetPage = cRepo.query({ where: { meetupPartyHash: checkinKey(meetupRow.id, input.targetDid, meetupRow.data.proposalHash) }, limit: 1 });
      if (!targetPage.ok) return targetPage;
      const targetRow = targetPage.value.items[0];
      if (targetRow && (targetRow.data.status === 'checked_in' || targetRow.data.checkinStatementCid)) {
        return err(meetupHandoffErrors.make('COMMS_NO_SHOW_NOT_ALLOWED'));
      }
      if (targetRow && targetRow.data.status === 'no_show' && targetRow.data.reportedByDid === me) {
        return ok({
          checkinId: targetRow.id,
          status: 'no_show' as const,
          contradicted: targetRow.data.contradicted,
          revision: targetRow.revision,
        });
      }
      if (targetRow && targetRow.data.status !== 'pending') {
        return err(appError('CONFLICT_STATE'));
      }
      if (targetRow && targetRow.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: targetRow.revision } }));
      }

      // V08: UX guard — max 5 no-show reports per day.
      const rRepo = ctx.tx.repo(handoffRateRepo);
      const rate = rRepo.get(me);
      const nowIso = ctx.clock.iso();
      const reset = !rate || nowMs - Date.parse(rate.data.windowStart) >= DAY_MS;
      const used = reset ? 0 : rate.data.noShowCount;
      if (used >= MAX_NO_SHOW_REPORTS_PER_DAY_UX) {
        return err(appError('RATE_LIMITED', { retryAfterMs: DAY_MS }));
      }
      const savedRate = rRepo.put(
        me,
        { noShowCount: used + 1, windowStart: reset ? nowIso : rate.data.windowStart },
        { expectedRevision: rate?.revision ?? 0 },
      );
      if (!savedRate.ok) return savedRate;

      const stmt = await signNoShowReportStatement(options.signer(), {
        meetupId: meetupRow.id,
        proposalHash: meetupRow.data.proposalHash,
        targetDid: input.targetDid,
        reportedByDid: me,
        reportedAtClaim: nowIso,
      });

      const checkinId = targetRow?.id ?? ctx.ids.next();
      const saved = cRepo.put(
        checkinId,
        {
          id: checkinId,
          tenantId: ctx.tenantId,
          meetupId: meetupRow.id,
          proposalHash: meetupRow.data.proposalHash,
          partyDid: input.targetDid,
          status: 'no_show',
          reportedByDid: me,
          reportStatementCid: stmt.cid,
          reportStatement: stmt,
          contradicted: false,
          contradictionAnnounced: false,
        },
        { expectedRevision: targetRow?.revision ?? 0 },
      );
      if (!saved.ok) return saved;

      enqueueToMeetupPeers(ctx, meetupRow.data.threadId, stmt);

      ctx.emit(meetupNoShowEvent, {
        aggregate: { type: 'meetup_checkin', id: checkinId },
        revision: saved.value.revision,
        payload: {
          meetupId: meetupRow.id,
          targetDid: input.targetDid,
          reportedByDid: me,
          reportStatementCid: stmt.cid,
          claim: true,
          contradicted: false,
          origin: 'local',
        },
      });

      return ok({
        checkinId,
        status: 'no_show' as const,
        contradicted: false,
        revision: saved.value.revision,
      });
    },
  });

  // ------------------------------------------------------------------ 3. comms.meetup_share.create
  const createShare = defineCommand({
    name: 'comms.meetup_share.create',
    module: 'F08.S03.M02',
    capability: 'comms.meetup_share.create',
    surface: 'vault',
    idempotent: true,
    input: z.strictObject({
      shareId: uuidv7().optional(),
      meetupId: uuidv7(),
      expiresInMs: z.int().min(60_000).default(SHARE_DEFAULT_EXPIRES_MS),
    }),
    async handler(ctx, input) {
      if (options.shareFeatureEnabled === false) return err(appError('FEATURE_DISABLED'));
      if (!isLocal(ctx) || !options.localPrincipal || !options.signer) return err(appError('FORBIDDEN'));
      const me = options.localPrincipal();

      const meetupRow = ctx.tx.repo(meetupRepo).get(input.meetupId);
      if (!meetupRow) return err(appError('NOT_FOUND'));
      if (!meetupRow.data.partyDids.includes(me)) return err(appError('FORBIDDEN'));
      if (meetupRow.data.status !== 'agreed') return err(appError('CONFLICT_STATE'));

      // V07: expiry <= 24h and not later than windowEnd + 6h; max 3 active shares per meetup.
      if (input.expiresInMs > SHARE_MAX_EXPIRES_MS) {
        return err(meetupHandoffErrors.make('COMMS_SHARE_LIMIT'));
      }
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const maxAllowedExpiryMs = Math.min(
        nowMs + SHARE_MAX_EXPIRES_MS,
        Date.parse(meetupRow.data.windowEnd) + SHARE_MAX_AFTER_WINDOW_END_MS,
      );
      const requestedExpiryMs = nowMs + input.expiresInMs;
      if (requestedExpiryMs > maxAllowedExpiryMs || requestedExpiryMs <= nowMs) {
        return err(meetupHandoffErrors.make('COMMS_SHARE_LIMIT'));
      }
      const expiresAt = new Date(requestedExpiryMs).toISOString();

      const sRepo = ctx.tx.repo(meetupShareRepo);
      const existingPage = sRepo.query({ where: { meetup: meetupRow.id }, limit: 20 });
      if (!existingPage.ok) return existingPage;
      const activeCount = existingPage.value.items.filter(
        r => r.data.ownerDid === me && !r.data.revoked && Date.parse(r.data.expiresAt) > nowMs,
      ).length;
      if (activeCount >= SHARE_MAX_ACTIVE_PER_MEETUP) {
        return err(meetupHandoffErrors.make('COMMS_SHARE_LIMIT'));
      }

      // Build strict owner-only snapshot (V12): place label, window, owner's own check-in state ONLY.
      const ownCheckinPage = ctx.tx.repo(meetupCheckinRepo).query({
        where: { meetupPartyHash: checkinKey(meetupRow.id, me, meetupRow.data.proposalHash) },
        limit: 1,
      });
      const ownState: CheckinStatus = ownCheckinPage.ok ? (ownCheckinPage.value.items[0]?.data.status ?? 'pending') : 'pending';
      const placeLabel =
        meetupRow.data.placeKind === 'safe_spot'
          ? (meetupRow.data.spotSnapshot?.name ?? 'Public safe spot')
          : (meetupRow.data.areaLabel ?? 'Public area');

      const shareId = input.shareId ?? ctx.ids.next();
      const enc = encryptShareSnapshot(
        {
          placeLabel,
          windowStart: meetupRow.data.windowStart,
          windowEnd: meetupRow.data.windowEnd,
          ownCheckinState: ownState,
          updatedAt: nowIso,
        },
        shareId,
      );
      if (!enc.ok) return enc;

      const relayId = options.relayId ?? 'relay.local';
      const appOrigin = options.appOrigin ?? 'https://app.classrupted.invalid';
      let blobState: 'stored' | 'unavailable' = 'stored';
      if (options.putShareBlob) {
        const putRes = await options.putShareBlob({
          shareId,
          snapshotRevision: 1,
          ciphertext: enc.value.ciphertextB64,
          keyHash: enc.value.keyHash,
          expiresAt,
        });
        if (!putRes.ok) {
          enc.value.key.fill(0);
          return putRes;
        }
      } else {
        // Store locally in share blob repo if single-node / in-memory composition.
        const savedBlob = ctx.tx.repo(meetupShareBlobRepo).put(
          shareId,
          {
            shareId,
            creatorKeyId: options.signer().principal,
            snapshotRevision: 1,
            ciphertext: enc.value.ciphertextB64,
            keyHash: enc.value.keyHash,
            expiresAt,
          },
          { expectedRevision: 0 },
        );
        if (!savedBlob.ok) blobState = 'unavailable';
      }

      const url = buildShareViewerUrl(appOrigin, relayId, shareId, enc.value.key);
      // Zeroize key immediately; never persist the share key!
      enc.value.key.fill(0);

      const saved = sRepo.put(
        shareId,
        {
          id: shareId,
          meetupId: meetupRow.id,
          ownerDid: me,
          relayId,
          creatorKeyId: options.signer().principal,
          keyHash: enc.value.keyHash,
          snapshotRevision: 1,
          expiresAt,
          revoked: false,
          blobState,
          createdAt: nowIso,
        },
        { expectedRevision: 0 },
      );
      if (!saved.ok) return saved;

      ctx.emit(meetupShareCreatedEvent, {
        aggregate: { type: 'meetup_share', id: shareId },
        revision: saved.value.revision,
        payload: { shareId, meetupId: meetupRow.id, expiresAt },
      });

      return ok({ shareId, url, expiresAt });
    },
  });

  // ------------------------------------------------------------------ 4. comms.meetup_share.put
  const putShare = defineCommand({
    name: 'comms.meetup_share.put',
    module: 'F08.S03.M02',
    capability: 'comms.meetup_share.put',
    surface: 'relay',
    idempotent: true,
    input: z.strictObject({
      shareId: uuidv7(),
      snapshotRevision: z.int().min(1),
      ciphertext: z.string().min(1).max(Math.ceil(SHARE_MAX_CIPHERTEXT_BYTES / 3) * 4 + 4),
      keyHash: z.string().regex(HEX64_RE),
      expiresAt: timestamp(),
    }),
    handler(ctx, input) {
      if (options.shareFeatureEnabled === false) return err(appError('FEATURE_DISABLED'));
      const creatorKeyId = relayCallerKey(ctx);
      if (!creatorKeyId) return err(appError('UNAUTHENTICATED'));

      // V09: ciphertext must decode to at most 2048 bytes.
      let cipherBytes: Uint8Array;
      try {
        cipherBytes = decodeBase64url(input.ciphertext, SHARE_MAX_CIPHERTEXT_BYTES);
      } catch {
        return err(appError('PAYLOAD_TOO_LARGE'));
      }
      if (cipherBytes.length > SHARE_MAX_CIPHERTEXT_BYTES) {
        return err(appError('PAYLOAD_TOO_LARGE'));
      }

      // V07: expiry at most 24h from now.
      const nowMs = ctx.clock.now();
      const expMs = Date.parse(input.expiresAt);
      if (!Number.isFinite(expMs) || expMs <= nowMs || expMs - nowMs > SHARE_MAX_EXPIRES_MS) {
        return err(meetupHandoffErrors.make('COMMS_SHARE_LIMIT'));
      }

      const bRepo = ctx.tx.repo(meetupShareBlobRepo);
      const existing = bRepo.get(input.shareId);
      if (existing) {
        // V10: only the creating device key may update the blob.
        if (existing.data.creatorKeyId !== creatorKeyId) {
          return err(appError('FORBIDDEN'));
        }
        if (input.snapshotRevision < existing.data.snapshotRevision) {
          return err(appError('CONFLICT_REVISION', { params: { currentRevision: existing.data.snapshotRevision } }));
        }
        if (input.snapshotRevision === existing.data.snapshotRevision && existing.data.ciphertext === input.ciphertext) {
          return ok({ shareId: existing.id, snapshotRevision: existing.data.snapshotRevision });
        }
        const saved = bRepo.put(
          existing.id,
          {
            ...existing.data,
            snapshotRevision: input.snapshotRevision,
            ciphertext: input.ciphertext,
            keyHash: input.keyHash,
            expiresAt: input.expiresAt,
          },
          { expectedRevision: existing.revision },
        );
        return saved.ok ? ok({ shareId: existing.id, snapshotRevision: input.snapshotRevision }) : saved;
      }

      // Relay per-device active share limit (20 per device).
      const byCreator = bRepo.query({ where: { creator: creatorKeyId }, limit: SHARE_MAX_ACTIVE_PER_DEVICE_RELAY + 1 });
      if (!byCreator.ok) return byCreator;
      const activeForDevice = byCreator.value.items.filter(r => Date.parse(r.data.expiresAt) > nowMs).length;
      if (activeForDevice >= SHARE_MAX_ACTIVE_PER_DEVICE_RELAY) {
        return err(meetupHandoffErrors.make('COMMS_SHARE_LIMIT'));
      }

      const saved = bRepo.put(
        input.shareId,
        {
          shareId: input.shareId,
          creatorKeyId,
          snapshotRevision: input.snapshotRevision,
          ciphertext: input.ciphertext,
          keyHash: input.keyHash,
          expiresAt: input.expiresAt,
        },
        { expectedRevision: 0 },
      );
      return saved.ok ? ok({ shareId: input.shareId, snapshotRevision: input.snapshotRevision }) : saved;
    },
  });

  // ------------------------------------------------------------------ 5. comms.meetup_share.delete
  const deleteShare = defineCommand({
    name: 'comms.meetup_share.delete',
    module: 'F08.S03.M02',
    capability: 'comms.meetup_share.delete',
    surface: 'relay',
    idempotent: true,
    input: z.strictObject({
      shareId: uuidv7(),
    }),
    handler(ctx, input) {
      const callerKey = relayCallerKey(ctx);
      if (!callerKey) return err(appError('UNAUTHENTICATED'));
      const bRepo = ctx.tx.repo(meetupShareBlobRepo);
      const existing = bRepo.get(input.shareId);
      if (!existing) return err(appError('NOT_FOUND'));
      if (existing.data.creatorKeyId !== callerKey) return err(appError('FORBIDDEN'));
      bRepo.remove(input.shareId, { expectedRevision: existing.revision });
      return ok({ shareId: input.shareId, deleted: true as const });
    },
  });

  // ------------------------------------------------------------------ 6. comms.meetup_share.revoke
  const revokeShare = defineCommand({
    name: 'comms.meetup_share.revoke',
    module: 'F08.S03.M02',
    capability: 'comms.meetup_share.revoke',
    surface: 'vault',
    idempotent: true,
    input: z.strictObject({
      shareId: uuidv7(),
      expectedRevision: z.int().min(1),
    }),
    async handler(ctx, input) {
      if (!isLocal(ctx) || !options.localPrincipal) return err(appError('FORBIDDEN'));
      const me = options.localPrincipal();
      const sRepo = ctx.tx.repo(meetupShareRepo);
      const row = sRepo.get(input.shareId);
      if (!row) return err(appError('NOT_FOUND'));
      if (row.data.ownerDid !== me) return err(appError('FORBIDDEN'));
      if (row.data.revoked) {
        if (row.revision === input.expectedRevision) {
          return ok({ shareId: row.id, revision: row.revision, revoked: true as const });
        }
        return err(appError('CONFLICT_STATE'));
      }
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }

      if (options.deleteShareBlob) {
        const del = await options.deleteShareBlob(row.id);
        if (!del.ok && del.error.code !== 'NOT_FOUND') return del;
      } else {
        const bRepo = ctx.tx.repo(meetupShareBlobRepo);
        const blobRow = bRepo.get(row.id);
        if (blobRow) bRepo.remove(row.id, { expectedRevision: blobRow.revision });
      }

      const saved = sRepo.put(
        row.id,
        { ...row.data, revoked: true, blobState: 'deleted' },
        { expectedRevision: row.revision },
      );
      if (!saved.ok) return saved;

      ctx.emit(meetupShareRevokedEvent, {
        aggregate: { type: 'meetup_share', id: row.id },
        revision: saved.value.revision,
        payload: { shareId: row.id, meetupId: row.data.meetupId, reason: 'owner' },
      });

      return ok({ shareId: row.id, revision: saved.value.revision, revoked: true as const });
    },
  });

  // ------------------------------------------------------------------ 7. comms.meetup_share.view
  const viewShare = defineQuery({
    name: 'comms.meetup_share.view',
    module: 'F08.S03.M02',
    capability: 'comms.meetup_share.view',
    surface: 'relay',
    auth: 'public',
    input: z.strictObject({
      shareId: uuidv7(),
    }),
    handler(ctx, input) {
      const row = ctx.tx.repo(meetupShareBlobRepo).get(input.shareId);
      if (!row || ctx.clock.now() >= Date.parse(row.data.expiresAt)) {
        return err(appError('NOT_FOUND'));
      }
      // Relay returns ciphertext ONLY — never serves viewer HTML/JS or any P3 metadata.
      return ok({
        ciphertext: row.data.ciphertext,
        snapshotRevision: row.data.snapshotRevision,
        expiresAt: row.data.expiresAt,
      });
    },
  });

  // ------------------------------------------------------------------ 8. comms.meetup.list_checkins
  const listCheckins = defineQuery({
    name: 'comms.meetup.list_checkins',
    module: 'F08.S03.M02',
    capability: 'comms.meetup.read_checkin',
    surface: 'vault',
    input: z.strictObject({
      meetupId: uuidv7(),
    }),
    handler(ctx, input) {
      if (!isLocal(ctx) || !options.localPrincipal) return err(appError('FORBIDDEN'));
      const me = options.localPrincipal();
      const meetupRow = ctx.tx.repo(meetupRepo).get(input.meetupId);
      if (!meetupRow || !meetupRow.data.partyDids.includes(me)) return err(appError('NOT_FOUND'));

      const cPage = ctx.tx.repo(meetupCheckinRepo).query({ where: { meetup: meetupRow.id }, limit: 64 });
      if (!cPage.ok) return cPage;
      const sPage = ctx.tx.repo(meetupShareRepo).query({ where: { meetup: meetupRow.id }, limit: 32 });
      if (!sPage.ok) return sPage;

      return ok({
        items: cPage.value.items.map(r => r.data),
        shares: sPage.value.items.filter(r => r.data.ownerDid === me).map(r => r.data),
      });
    },
  });

  return {
    checkIn,
    reportNoShow,
    createShare,
    putShare,
    deleteShare,
    revokeShare,
    viewShare,
    listCheckins,
    all: [checkIn, reportNoShow, createShare, putShare, deleteShare, revokeShare, viewShare, listCheckins] as const,
  };
}

// ------------------------------------------------------------------ inbound verification & lifecycle helpers

/**
 * Ingests an inbound `classrup.comms.checkin/v1` statement.
 * If a no-show report already existed for that party, keeps status `no_show`, attaches the verified check-in,
 * marks `contradicted: true`, and emits `comms.meetup.no_show_contradicted` once (T08, T16).
 */
export async function ingestCheckinStatement(
  tx: WriteScope,
  params: {
    readonly tenantId: string;
    readonly localDid: string;
    readonly statement: unknown;
    readonly nowIso: string;
    readonly relayReceiptAt?: string;
    readonly isBlockedByLocal?: (tx: ReadScope, did: string) => boolean;
    readonly keyFor?: (stmt: CheckinStatement) => Promise<Uint8Array | undefined>;
    readonly emit?: CommandContext['emit'];
  },
): Promise<Result<{ readonly checkinId: string; readonly status: CheckinStatus | 'dropped'; readonly contradicted: boolean }, AppError>> {
  const verified = await verifyCheckinStatement(params.statement, {
    ...(params.keyFor ? { keyFor: params.keyFor } : {}),
  });
  if (!verified.ok) return verified;
  const stmt = verified.value;
  const p = stmt.payload;

  // V11: silently drop statements from DIDs the local principal blocked.
  if (p.partyDid !== params.localDid && params.isBlockedByLocal?.(tx, p.partyDid)) {
    return ok({ checkinId: '', status: 'dropped', contradicted: false });
  }

  const meetupRow = tx.repo(meetupRepo).get(p.meetupId);
  if (!meetupRow || !meetupRow.data.partyDids.includes(p.partyDid) || meetupRow.data.proposalHash !== p.proposalHash) {
    return err(meetupHandoffErrors.make('COMMS_CHECKIN_SIGNATURE_INVALID'));
  }

  const cRepo = tx.repo(meetupCheckinRepo);
  const page = cRepo.query({ where: { meetupPartyHash: checkinKey(p.meetupId, p.partyDid, p.proposalHash) }, limit: 1 });
  if (!page.ok) return page;
  const existing = page.value.items[0];
  if (existing?.data.checkinStatementCid === stmt.cid) {
    return ok({ checkinId: existing.id, status: existing.data.status, contradicted: existing.data.contradicted });
  }

  const hasPriorNoShow = Boolean(existing?.data.reportStatementCid);
  const nextStatus: CheckinStatus = existing && existing.data.status === 'no_show' ? 'no_show' : 'checked_in';
  const contradicted = hasPriorNoShow;
  const shouldEmitContradiction = contradicted && !(existing?.data.contradictionAnnounced ?? false);
  const checkinId = existing?.id ?? `01900000-0000-7000-8000-${bytesToHex(sha256(encoder.encode(stmt.cid))).slice(0, 12)}`;

  const saved = cRepo.put(
    checkinId,
    {
      id: checkinId,
      tenantId: params.tenantId,
      meetupId: p.meetupId,
      proposalHash: p.proposalHash,
      partyDid: p.partyDid,
      status: nextStatus,
      checkedInAtClaim: p.checkedInAtClaim,
      receivedAt: params.nowIso,
      ...(params.relayReceiptAt !== undefined ? { relayReceiptAt: params.relayReceiptAt } : {}),
      checkinStatementCid: stmt.cid,
      checkinStatement: stmt,
      ...(existing?.data.reportedByDid ? { reportedByDid: existing.data.reportedByDid } : {}),
      ...(existing?.data.reportStatementCid ? { reportStatementCid: existing.data.reportStatementCid } : {}),
      ...(existing?.data.reportStatement ? { reportStatement: existing.data.reportStatement } : {}),
      contradicted,
      contradictionAnnounced: (existing?.data.contradictionAnnounced ?? false) || shouldEmitContradiction,
    },
    { expectedRevision: existing?.revision ?? 0 },
  );
  if (!saved.ok) return saved;

  params.emit?.(meetupCheckedInEvent, {
    aggregate: { type: 'meetup_checkin', id: checkinId },
    revision: saved.value.revision,
    payload: {
      meetupId: p.meetupId,
      partyDid: p.partyDid,
      partyDids: meetupRow.data.partyDids,
      checkedInAtClaim: p.checkedInAtClaim,
      checkinStatementCid: stmt.cid,
      origin: 'federated',
    },
  });

  if (shouldEmitContradiction && existing?.data.reportedByDid && existing.data.reportStatementCid) {
    params.emit?.(meetupNoShowContradictedEvent, {
      aggregate: { type: 'meetup_checkin', id: checkinId },
      revision: saved.value.revision,
      payload: {
        meetupId: p.meetupId,
        targetDid: p.partyDid,
        reportedByDid: existing.data.reportedByDid,
        reportStatementCid: existing.data.reportStatementCid,
        checkinStatementCid: stmt.cid,
      },
    });
  }

  return ok({ checkinId, status: nextStatus, contradicted });
}

/**
 * Ingests an inbound `classrup.comms.no_show_report/v1` statement.
 * If the accused already has a verified check-in, keeps status `checked_in`, stores report fields,
 * sets `contradicted: true`, and emits `comms.meetup.no_show` with `contradicted: true` (T08, T16).
 */
export async function ingestNoShowReportStatement(
  tx: WriteScope,
  params: {
    readonly tenantId: string;
    readonly localDid: string;
    readonly statement: unknown;
    readonly nowIso: string;
    readonly isBlockedByLocal?: (tx: ReadScope, did: string) => boolean;
    readonly keyFor?: (stmt: NoShowReportStatement) => Promise<Uint8Array | undefined>;
    readonly emit?: CommandContext['emit'];
  },
): Promise<Result<{ readonly checkinId: string; readonly status: CheckinStatus | 'dropped'; readonly contradicted: boolean }, AppError>> {
  const verified = await verifyNoShowReportStatement(params.statement, {
    ...(params.keyFor ? { keyFor: params.keyFor } : {}),
  });
  if (!verified.ok) return verified;
  const stmt = verified.value;
  const p = stmt.payload;

  // V11: silently drop statements from DIDs the local principal blocked.
  if (p.reportedByDid !== params.localDid && params.isBlockedByLocal?.(tx, p.reportedByDid)) {
    return ok({ checkinId: '', status: 'dropped', contradicted: false });
  }

  const meetupRow = tx.repo(meetupRepo).get(p.meetupId);
  if (
    !meetupRow ||
    !meetupRow.data.partyDids.includes(p.reportedByDid) ||
    !meetupRow.data.partyDids.includes(p.targetDid) ||
    meetupRow.data.proposalHash !== p.proposalHash
  ) {
    return err(meetupHandoffErrors.make('COMMS_CHECKIN_SIGNATURE_INVALID'));
  }

  const cRepo = tx.repo(meetupCheckinRepo);
  // V08 receiver cap: at most 3 no-show reports per meetup and reporter.
  const mPage = cRepo.query({ where: { meetup: p.meetupId }, limit: 64 });
  if (!mPage.ok) return mPage;
  const reportsByReporter = mPage.value.items.filter(r => r.data.reportedByDid === p.reportedByDid).length;
  const existing = mPage.value.items.find(r => r.data.partyDid === p.targetDid && r.data.proposalHash === p.proposalHash);
  if (existing?.data.reportStatementCid === stmt.cid) {
    return ok({ checkinId: existing.id, status: existing.data.status, contradicted: existing.data.contradicted });
  }
  if (reportsByReporter >= MAX_INBOUND_NO_SHOW_PER_MEETUP_REPORTER) {
    return ok({ checkinId: '', status: 'dropped', contradicted: false });
  }

  const alreadyCheckedIn = Boolean(existing?.data.checkinStatementCid);
  const nextStatus: CheckinStatus = alreadyCheckedIn ? 'checked_in' : 'no_show';
  const contradicted = alreadyCheckedIn;
  const checkinId = existing?.id ?? `01900000-0000-7000-8000-${bytesToHex(sha256(encoder.encode(stmt.cid))).slice(0, 12)}`;

  const saved = cRepo.put(
    checkinId,
    {
      id: checkinId,
      tenantId: params.tenantId,
      meetupId: p.meetupId,
      proposalHash: p.proposalHash,
      partyDid: p.targetDid,
      status: nextStatus,
      ...(existing?.data.checkedInAtClaim ? { checkedInAtClaim: existing.data.checkedInAtClaim } : {}),
      ...(existing?.data.receivedAt ? { receivedAt: existing.data.receivedAt } : { receivedAt: params.nowIso }),
      ...(existing?.data.relayReceiptAt ? { relayReceiptAt: existing.data.relayReceiptAt } : {}),
      ...(existing?.data.checkinStatementCid ? { checkinStatementCid: existing.data.checkinStatementCid } : {}),
      ...(existing?.data.checkinStatement ? { checkinStatement: existing.data.checkinStatement } : {}),
      reportedByDid: p.reportedByDid,
      reportStatementCid: stmt.cid,
      reportStatement: stmt,
      contradicted,
      contradictionAnnounced: contradicted,
    },
    { expectedRevision: existing?.revision ?? 0 },
  );
  if (!saved.ok) return saved;

  params.emit?.(meetupNoShowEvent, {
    aggregate: { type: 'meetup_checkin', id: checkinId },
    revision: saved.value.revision,
    payload: {
      meetupId: p.meetupId,
      targetDid: p.targetDid,
      reportedByDid: p.reportedByDid,
      reportStatementCid: stmt.cid,
      claim: true,
      contradicted,
      origin: 'federated',
    },
  });

  return ok({ checkinId, status: nextStatus, contradicted });
}

/** Voids pending check-ins and revokes active trusted-contact shares when a meetup is cancelled or rescheduled. */
export function voidCheckinsAndRevokeShares(
  tx: WriteScope,
  params: {
    readonly meetupId: string;
    readonly reason: 'cancelled' | 'rescheduled';
    readonly emit?: CommandContext['emit'];
  },
): Result<{ readonly voidedCheckins: number; readonly revokedShares: number }, AppError> {
  const cRepo = tx.repo(meetupCheckinRepo);
  const cPage = cRepo.query({ where: { meetup: params.meetupId }, limit: 64 });
  if (!cPage.ok) return cPage;
  let voidedCheckins = 0;
  const voidReason: CheckinVoidReason = params.reason === 'cancelled' ? 'meetup_cancelled' : 'rescheduled';
  for (const row of cPage.value.items) {
    if (row.data.status !== 'pending') continue;
    const saved = cRepo.put(row.id, { ...row.data, status: 'void', voidReason }, { expectedRevision: row.revision });
    if (!saved.ok) return saved;
    voidedCheckins += 1;
  }

  const sRepo = tx.repo(meetupShareRepo);
  const bRepo = tx.repo(meetupShareBlobRepo);
  const sPage = sRepo.query({ where: { meetup: params.meetupId }, limit: 32 });
  if (!sPage.ok) return sPage;
  let revokedShares = 0;
  for (const row of sPage.value.items) {
    if (row.data.revoked) continue;
    const blobRow = bRepo.get(row.id);
    if (blobRow) bRepo.remove(row.id, { expectedRevision: blobRow.revision });
    const saved = sRepo.put(
      row.id,
      { ...row.data, revoked: true, blobState: 'deleted' },
      { expectedRevision: row.revision },
    );
    if (!saved.ok) return saved;
    params.emit?.(meetupShareRevokedEvent, {
      aggregate: { type: 'meetup_share', id: row.id },
      revision: saved.value.revision,
      payload: { shareId: row.id, meetupId: params.meetupId, reason: params.reason },
    });
    revokedShares += 1;
  }
  return ok({ voidedCheckins, revokedShares });
}

/** Local & relay sweep: deletes expired share blobs, revokes expired vault shares, and voids elapsed pending check-ins. */
export function sweepHandoffRecords(
  tx: WriteScope,
  params: { readonly nowMs: number; readonly emit?: CommandContext['emit'] },
): Result<{ readonly expiredBlobs: number; readonly expiredShares: number; readonly voidedCheckins: number }, AppError> {
  const bRepo = tx.repo(meetupShareBlobRepo);
  const bPage = bRepo.query({ limit: 500 });
  if (!bPage.ok) return bPage;
  let expiredBlobs = 0;
  for (const row of bPage.value.items) {
    if (params.nowMs >= Date.parse(row.data.expiresAt)) {
      bRepo.remove(row.id, { expectedRevision: row.revision });
      expiredBlobs += 1;
    }
  }

  const sRepo = tx.repo(meetupShareRepo);
  const sPage = sRepo.query({ limit: 500 });
  if (!sPage.ok) return sPage;
  let expiredShares = 0;
  for (const row of sPage.value.items) {
    if (!row.data.revoked && params.nowMs >= Date.parse(row.data.expiresAt)) {
      const blobRow = bRepo.get(row.id);
      if (blobRow) bRepo.remove(row.id, { expectedRevision: blobRow.revision });
      const saved = sRepo.put(
        row.id,
        { ...row.data, revoked: true, blobState: 'deleted' },
        { expectedRevision: row.revision },
      );
      if (!saved.ok) return saved;
      params.emit?.(meetupShareRevokedEvent, {
        aggregate: { type: 'meetup_share', id: row.id },
        revision: saved.value.revision,
        payload: { shareId: row.id, meetupId: row.data.meetupId, reason: 'expired' },
      });
      expiredShares += 1;
    }
  }

  const cRepo = tx.repo(meetupCheckinRepo);
  const mRepo = tx.repo(meetupRepo);
  const cPage = cRepo.query({ limit: 500 });
  if (!cPage.ok) return cPage;
  let voidedCheckins = 0;
  for (const row of cPage.value.items) {
    if (row.data.status !== 'pending') continue;
    const meetup = mRepo.get(row.data.meetupId);
    if (meetup && params.nowMs >= Date.parse(meetup.data.windowEnd) + NO_SHOW_REPORT_WINDOW_MS) {
      const saved = cRepo.put(
        row.id,
        { ...row.data, status: 'void', voidReason: 'window_elapsed' },
        { expectedRevision: row.revision },
      );
      if (!saved.ok) return saved;
      voidedCheckins += 1;
    }
  }

  return ok({ expiredBlobs, expiredShares, voidedCheckins });
}
