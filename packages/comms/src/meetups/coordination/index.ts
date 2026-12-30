// F08.S03.M03 Meetup Coordination:
// - Time-window (15 min..4 h, +15 min..+30 d) & privacy-preserving place negotiation (curator-verified SafeSpot or L3 coarse area)
// - Every party (including proposer) agrees via F08.S02.M02 consent.comms.meetup.agree.v1 bound to exact proposalHash
// - Conflict detection freezes any competing proposals at the same revision (no last-writer-wins)
// - SubjectCanonicalizerPort for comms_meetup: agreed is revocable until windowStart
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
  sha256Hex,
  timestamp,
  uuidv7 as brandedUuidv7,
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
  decodeBase64url,
  ed25519VerifyStrict,
  encodeBase64url,
  jcs,
  publicKeyFromDid,
  sha256,
  sha256Base64url,
  type StatementSigner,
} from '@classrup/security';
import { resolveEffectiveThread, THREAD_CONTEXT_TYPES } from '../../messaging/threads/index.ts';
import {
  consentRepo,
  signConsentStatement,
  type ConsentStatement,
  type ConsentSubject,
} from '../../negotiation/consent/index.ts';
import {
  SPOT_KINDS,
  hasHouseNumberOrAddress,
  isValidTimeZone,
  publishedSpotRepo,
  type SafeSpotStatement,
} from '../safe/index.ts';

export const MEETUP_PROPOSAL_TYPE = 'classrup.comms.meetup/v1';
export const MEETUP_CANCEL_TYPE = 'classrup.comms.meetup_cancel/v1';
export const MEETUP_AGREE_STATEMENT_KEY = 'consent.comms.meetup.agree.v1';
export const MEETUP_AGREE_STATEMENT_TEXT = 'I agree to meet at the specified public place and time window.';

export const MEETUP_PLACE_KINDS = ['safe_spot', 'area'] as const;
export type MeetupPlaceKind = (typeof MEETUP_PLACE_KINDS)[number];

export const MEETUP_STATUSES = ['proposed', 'agreed', 'conflicted', 'cancelled', 'expired', 'elapsed'] as const;
export type MeetupStatus = (typeof MEETUP_STATUSES)[number];

export const MEETUP_CANCEL_REASONS = ['changed_plans', 'unsafe', 'item_unavailable', 'no_response', 'other'] as const;
export type MeetupCancelReason = (typeof MEETUP_CANCEL_REASONS)[number];

export const MEETUP_PROPOSED_REASONS = ['new', 'reschedule', 'agreement_revoked', 'conflict_resolved'] as const;
export type MeetupProposedReason = (typeof MEETUP_PROPOSED_REASONS)[number];

export const MIN_MEETUP_WINDOW_MS = 15 * 60_000;
export const MAX_MEETUP_WINDOW_MS = 4 * 3_600_000;
export const MIN_MEETUP_LEAD_MS = 15 * 60_000;
export const MAX_MEETUP_HORIZON_MS = 30 * 86_400_000;
export const MEETUP_ELAPSED_AFTER_END_MS = 24 * 3_600_000;
export const MAX_MEETUP_RESCHEDULES = 5;
export const MAX_AREA_CELL_CHARS = 6; // L3 or coarser (F06.S02.M01)
export const MIN_AREA_LABEL_CHARS = 3;
export const MAX_AREA_LABEL_CHARS = 80;
export const MAX_MEETUP_PROPOSALS_PER_DAY_UX = 20;
export const MAX_OPEN_MEETUPS_PER_THREAD = 10;
export const MAX_INBOUND_PROPOSALS_PER_PARTY_DAY = 5;
const DAY_MS = 86_400_000;

export const meetupCoordinationErrors = defineErrors({
  COMMS_MEETUP_WINDOW_INVALID: { status: 422, retryable: false },
  COMMS_MEETUP_PLACE_INVALID: { status: 422, retryable: false },
  COMMS_MEETUP_RESCHEDULE_LIMIT: { status: 409, retryable: false },
  COMMS_MEETUP_AGREEMENT_INVALID: { status: 422, retryable: false },
});

const encoder = new TextEncoder();
const CID_RE = /^sha256-[A-Za-z0-9_-]{43}$/;
const CONSENT_CID_RE = /^sha256-(?:[a-f0-9]{64}|[A-Za-z0-9_-]{43})$/;
const B64URL_64_RE = /^[A-Za-z0-9_-]{86}$/;
const GEOHASH_COARSE_RE = /^[0123456789bcdefghjkmnpqrstuvwxyz]{1,6}$/;
const COORDS_PATTERN_RE = /\b-?\d{1,3}\.\d{3,}\s*[,;\s]\s*-?\d{1,3}\.\d{3,}\b/;
const verifiedDid = z.string().max(128).refine(isDecodableDid, { params: { code: 'INVALID_DID_KEY' } });

export const meetupSpotSnapshotSchema = z.strictObject({
  spotId: uuidv7(),
  spotCid: z.string().regex(CID_RE),
  version: z.int().min(1),
  name: z.string().min(2).max(80),
  kind: z.enum(SPOT_KINDS),
  l2Cell: z.string().min(5).max(5),
  accessNote: z.string().max(160).optional(),
});
export type MeetupSpotSnapshot = z.output<typeof meetupSpotSnapshotSchema>;

export const meetupProposalPayloadSchema = z.strictObject({
  meetupId: uuidv7(),
  threadId: z.string().min(1).max(128),
  proposalRevision: z.int().min(1),
  windowStart: timestamp(),
  windowEnd: timestamp(),
  venueTz: z.string().min(1).max(64),
  placeKind: z.enum(MEETUP_PLACE_KINDS),
  safeSpotId: uuidv7().optional(),
  spotSnapshot: meetupSpotSnapshotSchema.optional(),
  areaCell: z.string().max(16).optional(),
  areaLabel: z.string().max(160).optional(),
  partyDids: z.array(verifiedDid).min(2).max(12),
  proposerDid: verifiedDid,
  createdAtClaim: timestamp(),
});
export type MeetupProposalPayload = z.output<typeof meetupProposalPayloadSchema>;

export const meetupProposalStatementSchema = z.strictObject({
  v: z.literal(1),
  type: z.literal(MEETUP_PROPOSAL_TYPE),
  author: verifiedDid,
  payload: meetupProposalPayloadSchema,
  cid: z.string().regex(CID_RE),
  sig: z.string().regex(B64URL_64_RE),
});
export type MeetupProposalStatement = z.output<typeof meetupProposalStatementSchema>;

export const meetupCancelPayloadSchema = z.strictObject({
  meetupId: uuidv7(),
  threadId: z.string().min(1).max(128),
  cancelledByDid: verifiedDid,
  reason: z.enum(MEETUP_CANCEL_REASONS),
  cancelledAtClaim: timestamp(),
});
export type MeetupCancelPayload = z.output<typeof meetupCancelPayloadSchema>;

export const meetupCancelStatementSchema = z.strictObject({
  v: z.literal(1),
  type: z.literal(MEETUP_CANCEL_TYPE),
  author: verifiedDid,
  payload: meetupCancelPayloadSchema,
  cid: z.string().regex(CID_RE),
  sig: z.string().regex(B64URL_64_RE),
});
export type MeetupCancelStatement = z.output<typeof meetupCancelStatementSchema>;

export const meetupAgreementRefSchema = z.strictObject({
  partyDid: verifiedDid,
  consentId: z.string().regex(CONSENT_CID_RE),
  proposalHash: z.string().regex(CID_RE),
});
export type MeetupAgreementRef = z.output<typeof meetupAgreementRefSchema>;

export const competingProposalSchema = z.strictObject({
  proposerDid: verifiedDid,
  proposalHash: z.string().regex(CID_RE),
  windowStart: timestamp(),
});
export type CompetingProposal = z.output<typeof competingProposalSchema>;

export const meetupRecordSchema = z.strictObject({
  id: uuidv7(),
  tenantId: z.string().min(1).max(128),
  threadId: z.string().min(1).max(128),
  contextType: z.enum(THREAD_CONTEXT_TYPES).optional(),
  contextId: uuidv7().optional(),
  partyDids: z.array(verifiedDid).min(2).max(12),
  proposalRevision: z.int().min(1),
  proposalHash: z.string().regex(CID_RE),
  proposalHexHash: z.string().regex(/^[a-f0-9]{64}$/),
  proposalCids: z.array(z.string().regex(CID_RE)).min(1).max(64),
  currentProposal: meetupProposalStatementSchema,
  cancelStatement: meetupCancelStatementSchema.optional(),
  windowStart: timestamp(),
  windowEnd: timestamp(),
  venueTz: z.string().min(1).max(64),
  placeKind: z.enum(MEETUP_PLACE_KINDS),
  safeSpotId: uuidv7().optional(),
  spotSnapshot: meetupSpotSnapshotSchema.optional(),
  areaCell: z.string().max(6).optional(),
  areaLabel: z.string().min(MIN_AREA_LABEL_CHARS).max(MAX_AREA_LABEL_CHARS).optional(),
  proposerDid: verifiedDid,
  rescheduleCount: z.int().min(0).max(MAX_MEETUP_RESCHEDULES),
  agreements: z.array(meetupAgreementRefSchema).max(12),
  competingProposals: z.array(competingProposalSchema).max(12).optional(),
  status: z.enum(MEETUP_STATUSES),
  cancelReason: z.enum(MEETUP_CANCEL_REASONS).optional(),
  createdAtClaim: timestamp(),
});
export type MeetupRecord = z.output<typeof meetupRecordSchema>;

export const meetupRepo = defineRepo({
  type: 'comms.meetup',
  schema: meetupRecordSchema,
  indexes: {
    thread: d => d.threadId,
    status: d => d.status,
    context: d => (d.contextType && d.contextId ? `${d.contextType}/${d.contextId}` : ''),
  },
});

export const meetupRateRepo = defineRepo({
  type: 'comms.meetup_rate',
  schema: z.strictObject({
    count: z.int().min(0),
    windowStart: timestamp(),
  }),
  indexes: {},
});

export const meetupProposedEvent = defineEvent(
  'comms.meetup.proposed',
  1,
  'P2',
  z.strictObject({
    meetupId: uuidv7(),
    threadId: z.string().min(1).max(128),
    proposalRevision: z.int().min(1),
    proposalHash: z.string().regex(CID_RE),
    reason: z.enum(MEETUP_PROPOSED_REASONS),
    windowStart: timestamp(),
    windowEnd: timestamp(),
    placeKind: z.enum(MEETUP_PLACE_KINDS),
    proposerDid: verifiedDid,
    partyDids: z.array(verifiedDid).min(2).max(12),
    origin: z.enum(['local', 'federated']),
  }),
);

export const meetupAgreedEvent = defineEvent(
  'comms.meetup.agreed',
  1,
  'P2',
  z.strictObject({
    meetupId: uuidv7(),
    threadId: z.string().min(1).max(128),
    proposalRevision: z.int().min(1),
    proposalHash: z.string().regex(CID_RE),
    partyDids: z.array(verifiedDid).min(2).max(12),
    windowStart: timestamp(),
    windowEnd: timestamp(),
  }),
);

export const meetupCancelledEvent = defineEvent(
  'comms.meetup.cancelled',
  1,
  'P2',
  z.strictObject({
    meetupId: uuidv7(),
    threadId: z.string().min(1).max(128),
    cancelledByDid: verifiedDid,
    partyDids: z.array(verifiedDid).min(2).max(12),
    reason: z.enum(MEETUP_CANCEL_REASONS),
    origin: z.enum(['local', 'federated']),
  }),
);

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i]!.toString(16).padStart(2, '0');
  return out;
}

function digestOf(value: unknown): string {
  return `sha256-${sha256Base64url(encoder.encode(jcs(value)))}`;
}

export function computeProposalHash(payload: MeetupProposalPayload): string {
  return digestOf(payload);
}

export function computeProposalHexHash(payload: MeetupProposalPayload): string {
  return bytesToHex(sha256(encoder.encode(jcs(payload))));
}

/** Validates meetup time window (V01): 15 min..4 h duration, starts +15 min..+30 d from nowMs, valid IANA timezone. */
export function validateMeetupWindow(
  windowStart: string,
  windowEnd: string,
  venueTz: string,
  nowMs: number,
): Result<void, AppError> {
  if (!isValidTimeZone(venueTz)) {
    return err(meetupCoordinationErrors.make('COMMS_MEETUP_WINDOW_INVALID'));
  }
  const startMs = Date.parse(windowStart);
  const endMs = Date.parse(windowEnd);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    return err(meetupCoordinationErrors.make('COMMS_MEETUP_WINDOW_INVALID'));
  }
  const duration = endMs - startMs;
  if (duration < MIN_MEETUP_WINDOW_MS || duration > MAX_MEETUP_WINDOW_MS) {
    return err(meetupCoordinationErrors.make('COMMS_MEETUP_WINDOW_INVALID'));
  }
  const lead = startMs - nowMs;
  if (lead < MIN_MEETUP_LEAD_MS || lead > MAX_MEETUP_HORIZON_MS) {
    return err(meetupCoordinationErrors.make('COMMS_MEETUP_WINDOW_INVALID'));
  }
  return ok(undefined);
}

/**
 * Validates coarse L3 area privacy rules (V02/V03):
 * - areaCell: 1..6 geohash characters (L3 or coarser)
 * - areaLabel: 3..80 characters, NO house-number/street-address patterns, NO GPS coordinates
 */
export function validateCoarseAreaPlace(areaCell: string | undefined, areaLabel: string | undefined): Result<{ readonly areaCell: string; readonly areaLabel: string }, AppError> {
  if (!areaCell || !GEOHASH_COARSE_RE.test(areaCell) || areaCell.length > MAX_AREA_CELL_CHARS) {
    return err(meetupCoordinationErrors.make('COMMS_MEETUP_PLACE_INVALID'));
  }
  if (!areaLabel || areaLabel.trim().length < MIN_AREA_LABEL_CHARS || areaLabel.length > MAX_AREA_LABEL_CHARS) {
    return err(meetupCoordinationErrors.make('COMMS_MEETUP_PLACE_INVALID'));
  }
  if (hasHouseNumberOrAddress(areaLabel) || COORDS_PATTERN_RE.test(areaLabel)) {
    return err(meetupCoordinationErrors.make('COMMS_MEETUP_PLACE_INVALID'));
  }
  return ok({ areaCell, areaLabel: areaLabel.trim() });
}

export function spotSnapshotFromStatement(statement: SafeSpotStatement): MeetupSpotSnapshot {
  const p = statement.payload;
  return {
    spotId: p.spotId,
    spotCid: statement.cid,
    version: p.version,
    name: p.name,
    kind: p.kind,
    l2Cell: p.l2Cell,
    ...(p.accessNote !== undefined ? { accessNote: p.accessNote } : {}),
  };
}

export async function signMeetupProposal(
  signer: StatementSigner,
  payloadInput: MeetupProposalPayload,
): Promise<MeetupProposalStatement> {
  const payload = meetupProposalPayloadSchema.parse(payloadInput);
  if (signer.principal !== payload.proposerDid) throw new Error('FORBIDDEN');
  const unsigned = { v: 1 as const, type: MEETUP_PROPOSAL_TYPE as typeof MEETUP_PROPOSAL_TYPE, author: signer.principal, payload };
  const cid = digestOf(unsigned);
  const withCid = { ...unsigned, cid };
  const sig = encodeBase64url(await signer.sign(encoder.encode(jcs(withCid))));
  return Object.freeze({ ...withCid, sig });
}

export async function verifyMeetupProposal(
  input: unknown,
  options: { readonly keyFor?: (stmt: MeetupProposalStatement) => Promise<Uint8Array | undefined> } = {},
): Promise<Result<MeetupProposalStatement, AppError>> {
  const parsed = meetupProposalStatementSchema.safeParse(input);
  if (!parsed.success) return err(appError('VALIDATION_FAILED'));
  const stmt = parsed.data;
  try {
    const { cid: _cid, sig, ...unsigned } = stmt;
    if (digestOf(unsigned) !== stmt.cid) return err(appError('UNAUTHENTICATED'));
    const pub = options.keyFor
      ? await options.keyFor(stmt)
      : stmt.author === stmt.payload.proposerDid
        ? publicKeyFromDid(stmt.payload.proposerDid)
        : undefined;
    if (!pub || pub.length !== 32) return err(appError('UNAUTHENTICATED'));
    const valid = ed25519VerifyStrict(decodeBase64url(sig, 64), encoder.encode(jcs({ ...unsigned, cid: stmt.cid })), pub);
    if (!valid) return err(appError('UNAUTHENTICATED'));
  } catch {
    return err(appError('UNAUTHENTICATED'));
  }
  return ok(stmt);
}

export async function signMeetupCancel(
  signer: StatementSigner,
  payloadInput: MeetupCancelPayload,
): Promise<MeetupCancelStatement> {
  const payload = meetupCancelPayloadSchema.parse(payloadInput);
  if (signer.principal !== payload.cancelledByDid) throw new Error('FORBIDDEN');
  const unsigned = { v: 1 as const, type: MEETUP_CANCEL_TYPE as typeof MEETUP_CANCEL_TYPE, author: signer.principal, payload };
  const cid = digestOf(unsigned);
  const withCid = { ...unsigned, cid };
  const sig = encodeBase64url(await signer.sign(encoder.encode(jcs(withCid))));
  return Object.freeze({ ...withCid, sig });
}

export async function verifyMeetupCancel(
  input: unknown,
  options: { readonly keyFor?: (stmt: MeetupCancelStatement) => Promise<Uint8Array | undefined> } = {},
): Promise<Result<MeetupCancelStatement, AppError>> {
  const parsed = meetupCancelStatementSchema.safeParse(input);
  if (!parsed.success) return err(appError('VALIDATION_FAILED'));
  const stmt = parsed.data;
  try {
    const { cid: _cid, sig, ...unsigned } = stmt;
    if (digestOf(unsigned) !== stmt.cid) return err(appError('UNAUTHENTICATED'));
    const pub = options.keyFor
      ? await options.keyFor(stmt)
      : stmt.author === stmt.payload.cancelledByDid
        ? publicKeyFromDid(stmt.payload.cancelledByDid)
        : undefined;
    if (!pub || pub.length !== 32) return err(appError('UNAUTHENTICATED'));
    const valid = ed25519VerifyStrict(decodeBase64url(sig, 64), encoder.encode(jcs({ ...unsigned, cid: stmt.cid })), pub);
    if (!valid) return err(appError('UNAUTHENTICATED'));
  } catch {
    return err(appError('UNAUTHENTICATED'));
  }
  return ok(stmt);
}

/**
 * SubjectCanonicalizerPort adapter for F08.S02.M02 (`subjectType: 'comms_meetup'`).
 * `committed` is true ONLY once the local clock passes `windowStart` of the agreed meetup,
 * so consents remain revocable until `windowStart`.
 */
export function resolveMeetupConsentSubject(
  tx: ReadScope,
  meetupId: string,
  nowMs: number,
  requestedRevision?: number,
): ConsentSubject | undefined {
  const row = tx.repo(meetupRepo).get(meetupId);
  if (!row) return undefined;
  if (requestedRevision !== undefined && requestedRevision !== row.data.proposalRevision) {
    return undefined;
  }
  const windowStarted = nowMs >= Date.parse(row.data.windowStart);
  return {
    revision: row.data.proposalRevision,
    currentRevision: row.data.proposalRevision,
    hash: row.data.proposalHexHash,
    participants: row.data.partyDids.map(did => ({ did, roles: ['party'] })),
    committed: row.data.status === 'agreed' && windowStarted,
  };
}

export interface MeetupCoordinationOptions {
  localPrincipal(): string;
  signer(): StatementSigner;
  isBlockedByLocal?(tx: ReadScope, did: string): boolean;
  /** Optional safe-spot lookup (defaults to local `publishedSpotRepo`). */
  safeSpotFor?(tx: ReadScope, spotId: string): SafeSpotStatement | undefined;
  /** Optional custom statement text hash for consent.comms.meetup.agree.v1. */
  readonly statementTextHash?: string;
  /** Optional custom delivery callback for meetup & consent statements. */
  deliverStatement?(tx: WriteScope, threadId: string, statement: { readonly cid: string; readonly type: string } & Record<string, unknown>): void;
}

export function meetupCoordinationDefinitions(options: MeetupCoordinationOptions) {
  const isLocal = (ctx: CommandContext | QueryContext) =>
    ctx.actor.kind === 'user' && ctx.actor.id === options.localPrincipal();

  const resolveSpot = (tx: ReadScope, spotId: string, nowMs: number): SafeSpotStatement | undefined => {
    if (options.safeSpotFor) return options.safeSpotFor(tx, spotId);
    const row = tx.repo(publishedSpotRepo).get(spotId);
    if (!row || row.data.status !== 'active') return undefined;
    if (row.data.validUntil && Date.parse(row.data.validUntil) <= nowMs) return undefined;
    return row.data.statement;
  };

  async function signAndStoreAgreementConsent(
    ctx: CommandContext,
    meetupId: string,
    proposalRevision: number,
    proposalHexHash: string,
  ): Promise<ConsentStatement> {
    const me = options.localPrincipal();
    const signer = options.signer();
    const textHash = options.statementTextHash ?? (await sha256Hex(MEETUP_AGREE_STATEMENT_TEXT));
    const nowIso = ctx.clock.iso();
    const stmt = await signConsentStatement(signer, {
      signerDid: me,
      signerKeyId: signer.principal,
      subjectType: 'comms_meetup',
      subjectRef: brandedUuidv7().parse(meetupId),
      subjectRevision: proposalRevision,
      subjectRevisionHash: proposalHexHash,
      statementKey: MEETUP_AGREE_STATEMENT_KEY,
      statementTextHash: textHash,
      signedAtClaim: nowIso,
      kind: 'consent',
    });
    const cRepo = ctx.tx.repo(consentRepo);
    if (!cRepo.get(stmt.cid)) {
      cRepo.put(
        stmt.cid,
        {
          statement: stmt,
          status: 'valid',
          clockSuspect: false,
          receivedAt: nowIso,
          verifiedAt: nowIso,
          provenance: { via: [] },
        },
        { expectedRevision: 0 },
      );
    }
    return stmt;
  }

  function validatePlace(
    tx: ReadScope,
    nowMs: number,
    input: {
      readonly placeKind: MeetupPlaceKind;
      readonly safeSpotId?: string | undefined;
      readonly areaCell?: string | undefined;
      readonly areaLabel?: string | undefined;
    },
  ): Result<{ readonly safeSpotId?: string; readonly spotSnapshot?: MeetupSpotSnapshot; readonly areaCell?: string; readonly areaLabel?: string }, AppError> {
    if (input.placeKind === 'safe_spot') {
      if (!input.safeSpotId) return err(meetupCoordinationErrors.make('COMMS_MEETUP_PLACE_INVALID'));
      const spot = resolveSpot(tx, input.safeSpotId, nowMs);
      if (!spot) return err(meetupCoordinationErrors.make('COMMS_MEETUP_PLACE_INVALID'));
      return ok({ safeSpotId: input.safeSpotId, spotSnapshot: spotSnapshotFromStatement(spot) });
    }
    const area = validateCoarseAreaPlace(input.areaCell, input.areaLabel);
    if (!area.ok) return area;
    return ok({ areaCell: area.value.areaCell, areaLabel: area.value.areaLabel });
  }

  function enqueueToPeers(
    ctx: CommandContext,
    threadId: string,
    statement: { readonly cid: string; readonly type: string } & Record<string, unknown>,
  ) {
    if (options.deliverStatement) {
      options.deliverStatement(ctx.tx, threadId, statement);
      return;
    }
    const me = options.localPrincipal();
    const threadRow = resolveEffectiveThread(ctx.tx, threadId, ctx.clock.now());
    if (!threadRow) return;
    for (const p of threadRow.data.participants) {
      if (p.did === me || p.leftAt !== undefined) continue;
      for (const mb of p.replyMailboxes ?? []) {
        ctx.tx.sync.enqueue(`${mb.relayId}/mailbox/${mb.mailboxId}`, statement);
      }
    }
  }

  // ------------------------------------------------------------------ 1. comms.meetup.propose
  const propose = defineCommand({
    name: 'comms.meetup.propose',
    module: 'F08.S03.M03',
    capability: 'comms.meetup.propose',
    surface: 'vault',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      meetupId: uuidv7().optional(),
      threadId: z.string().min(1).max(128),
      windowStart: timestamp(),
      windowEnd: timestamp(),
      venueTz: z.string().min(1).max(64),
      placeKind: z.enum(MEETUP_PLACE_KINDS),
      safeSpotId: uuidv7().optional(),
      areaCell: z.string().max(16).optional(),
      areaLabel: z.string().max(160).optional(),
    }),
    async handler(ctx, input) {
      if (!isLocal(ctx)) return err(appError('FORBIDDEN'));
      const me = options.localPrincipal();
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();

      // V01: window validation.
      const winOk = validateMeetupWindow(input.windowStart, input.windowEnd, input.venueTz, nowMs);
      if (!winOk.ok) return winOk;

      // V04: thread must be active and actor must be a current participant.
      const threadRow = resolveEffectiveThread(ctx.tx, input.threadId, nowMs);
      if (!threadRow || threadRow.data.status !== 'active') return err(appError('NOT_FOUND'));
      const partyDids = threadRow.data.participants.filter(p => p.leftAt === undefined).map(p => p.did);
      if (!partyDids.includes(me) || partyDids.length < 2) return err(appError('VALIDATION_FAILED'));

      // V05: local principal has not blocked any party.
      for (const did of partyDids) {
        if (did !== me && options.isBlockedByLocal?.(ctx.tx, did)) {
          return err(appError('BLOCKED_PARTY'));
        }
      }

      // V02/V03: place privacy validation (verified SafeSpot or coarse L3 area without address).
      const place = validatePlace(ctx.tx, nowMs, input);
      if (!place.ok) return place;

      // Idempotent replay when meetupId already exists with rev 1.
      const mRepo = ctx.tx.repo(meetupRepo);
      const meetupId = input.meetupId ?? ctx.ids.next();
      const existing = mRepo.get(meetupId);
      if (existing) {
        if (existing.data.proposerDid !== me || existing.data.threadId !== threadRow.id) {
          return err(appError('CONFLICT_STATE'));
        }
        const ownAgree = existing.data.agreements.find(a => a.partyDid === me);
        return ok({
          meetupId: existing.id,
          proposalRevision: existing.data.proposalRevision,
          proposalHash: existing.data.proposalHash,
          proposerConsentId: ownAgree?.consentId ?? '',
        });
      }

      // V09: UX guard — max 20 proposals per day.
      const rRepo = ctx.tx.repo(meetupRateRepo);
      const rate = rRepo.get(me);
      const reset = !rate || nowMs - Date.parse(rate.data.windowStart) >= DAY_MS;
      const used = reset ? 0 : rate.data.count;
      if (used >= MAX_MEETUP_PROPOSALS_PER_DAY_UX) {
        return err(appError('RATE_LIMITED', { retryAfterMs: DAY_MS }));
      }
      const savedRate = rRepo.put(
        me,
        { count: used + 1, windowStart: reset ? nowIso : rate.data.windowStart },
        { expectedRevision: rate?.revision ?? 0 },
      );
      if (!savedRate.ok) return savedRate;

      const payload: MeetupProposalPayload = {
        meetupId,
        threadId: threadRow.id,
        proposalRevision: 1,
        windowStart: input.windowStart,
        windowEnd: input.windowEnd,
        venueTz: input.venueTz,
        placeKind: input.placeKind,
        ...(place.value.safeSpotId !== undefined ? { safeSpotId: place.value.safeSpotId } : {}),
        ...(place.value.spotSnapshot !== undefined ? { spotSnapshot: place.value.spotSnapshot } : {}),
        ...(place.value.areaCell !== undefined ? { areaCell: place.value.areaCell } : {}),
        ...(place.value.areaLabel !== undefined ? { areaLabel: place.value.areaLabel } : {}),
        partyDids,
        proposerDid: me,
        createdAtClaim: nowIso,
      };
      const proposalHash = computeProposalHash(payload);
      const proposalHexHash = computeProposalHexHash(payload);
      const statement = await signMeetupProposal(options.signer(), payload);
      const consentStmt = await signAndStoreAgreementConsent(ctx, meetupId, 1, proposalHexHash);

      const saved = mRepo.put(
        meetupId,
        {
          id: meetupId,
          tenantId: ctx.tenantId,
          threadId: threadRow.id,
          contextType: threadRow.data.contextType,
          ...(threadRow.data.contextId !== undefined ? { contextId: threadRow.data.contextId } : {}),
          partyDids,
          proposalRevision: 1,
          proposalHash,
          proposalHexHash,
          proposalCids: [statement.cid],
          currentProposal: statement,
          windowStart: input.windowStart,
          windowEnd: input.windowEnd,
          venueTz: input.venueTz,
          placeKind: input.placeKind,
          ...(place.value.safeSpotId !== undefined ? { safeSpotId: place.value.safeSpotId } : {}),
          ...(place.value.spotSnapshot !== undefined ? { spotSnapshot: place.value.spotSnapshot } : {}),
          ...(place.value.areaCell !== undefined ? { areaCell: place.value.areaCell } : {}),
          ...(place.value.areaLabel !== undefined ? { areaLabel: place.value.areaLabel } : {}),
          proposerDid: me,
          rescheduleCount: 0,
          agreements: [{ partyDid: me, consentId: consentStmt.cid, proposalHash }],
          status: 'proposed',
          createdAtClaim: nowIso,
        },
        { expectedRevision: 0 },
      );
      if (!saved.ok) return saved;

      enqueueToPeers(ctx, threadRow.id, statement);
      enqueueToPeers(ctx, threadRow.id, { ...consentStmt, type: 'classrup.comms.consent/v1' });

      ctx.emit(meetupProposedEvent, {
        aggregate: { type: 'meetup', id: meetupId },
        revision: saved.value.revision,
        payload: {
          meetupId,
          threadId: threadRow.id,
          proposalRevision: 1,
          proposalHash,
          reason: 'new',
          windowStart: input.windowStart,
          windowEnd: input.windowEnd,
          placeKind: input.placeKind,
          proposerDid: me,
          partyDids,
          origin: 'local',
        },
      });

      return ok({
        meetupId,
        proposalRevision: 1,
        proposalHash,
        proposerConsentId: consentStmt.cid,
      });
    },
  });

  // ------------------------------------------------------------------ 2. comms.meetup.agree
  const agree = defineCommand({
    name: 'comms.meetup.agree',
    module: 'F08.S03.M03',
    capability: 'comms.meetup.agree',
    surface: 'vault',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      meetupId: uuidv7(),
      expectedRevision: z.int().min(1),
    }),
    async handler(ctx, input) {
      if (!isLocal(ctx)) return err(appError('FORBIDDEN'));
      const me = options.localPrincipal();
      const mRepo = ctx.tx.repo(meetupRepo);
      const row = mRepo.get(input.meetupId);
      if (!row || !row.data.partyDids.includes(me)) return err(appError('NOT_FOUND'));
      if (row.data.proposalRevision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.data.proposalRevision } }));
      }
      if (row.data.status !== 'proposed' && row.data.status !== 'agreed') {
        return err(appError('CONFLICT_STATE'));
      }
      // Cannot agree once windowStart has already passed.
      if (ctx.clock.now() >= Date.parse(row.data.windowStart)) {
        return err(meetupCoordinationErrors.make('COMMS_MEETUP_WINDOW_INVALID'));
      }

      // Idempotent if already agreed for current proposalHash.
      const already = row.data.agreements.find(
        a => a.partyDid === me && a.proposalHash === row.data.proposalHash,
      );
      if (already) {
        return ok({
          meetupId: row.id,
          revision: row.revision,
          consentId: already.consentId,
          status: row.data.status === 'agreed' ? ('agreed' as const) : ('proposed' as const),
        });
      }

      const consentStmt = await signAndStoreAgreementConsent(
        ctx,
        row.id,
        row.data.proposalRevision,
        row.data.proposalHexHash,
      );
      const nextAgreements: MeetupAgreementRef[] = [
        ...row.data.agreements.filter(a => a.proposalHash === row.data.proposalHash && a.partyDid !== me),
        { partyDid: me, consentId: consentStmt.cid, proposalHash: row.data.proposalHash },
      ];
      const allAgreed = row.data.partyDids.every(did =>
        nextAgreements.some(a => a.partyDid === did && a.proposalHash === row.data.proposalHash),
      );
      const nextStatus = allAgreed ? ('agreed' as const) : ('proposed' as const);

      const saved = mRepo.put(
        row.id,
        { ...row.data, agreements: nextAgreements, status: nextStatus },
        { expectedRevision: row.revision },
      );
      if (!saved.ok) return saved;

      enqueueToPeers(ctx, row.data.threadId, { ...consentStmt, type: 'classrup.comms.consent/v1' });

      if (nextStatus === 'agreed') {
        ctx.emit(meetupAgreedEvent, {
          aggregate: { type: 'meetup', id: row.id },
          revision: saved.value.revision,
          payload: {
            meetupId: row.id,
            threadId: row.data.threadId,
            proposalRevision: row.data.proposalRevision,
            proposalHash: row.data.proposalHash,
            partyDids: row.data.partyDids,
            windowStart: row.data.windowStart,
            windowEnd: row.data.windowEnd,
          },
        });
      }

      return ok({
        meetupId: row.id,
        revision: saved.value.revision,
        consentId: consentStmt.cid,
        status: nextStatus,
      });
    },
  });

  // ------------------------------------------------------------------ 3. comms.meetup.reschedule
  const reschedule = defineCommand({
    name: 'comms.meetup.reschedule',
    module: 'F08.S03.M03',
    capability: 'comms.meetup.reschedule',
    surface: 'vault',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      meetupId: uuidv7(),
      expectedRevision: z.int().min(1),
      windowStart: timestamp(),
      windowEnd: timestamp(),
      venueTz: z.string().min(1).max(64).optional(),
      placeKind: z.enum(MEETUP_PLACE_KINDS),
      safeSpotId: uuidv7().optional(),
      areaCell: z.string().max(16).optional(),
      areaLabel: z.string().max(160).optional(),
    }),
    async handler(ctx, input) {
      if (!isLocal(ctx)) return err(appError('FORBIDDEN'));
      const me = options.localPrincipal();
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();

      const mRepo = ctx.tx.repo(meetupRepo);
      const row = mRepo.get(input.meetupId);
      if (!row || !row.data.partyDids.includes(me)) return err(appError('NOT_FOUND'));
      if (row.data.status === 'cancelled' || row.data.status === 'expired' || row.data.status === 'elapsed') {
        return err(appError('CONFLICT_STATE'));
      }
      if (row.data.proposalRevision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.data.proposalRevision } }));
      }
      // V05: local principal has not blocked any party.
      for (const did of row.data.partyDids) {
        if (did !== me && options.isBlockedByLocal?.(ctx.tx, did)) {
          return err(appError('BLOCKED_PARTY'));
        }
      }
      // V06: reschedule cap of 5.
      if (row.data.rescheduleCount >= MAX_MEETUP_RESCHEDULES) {
        return err(meetupCoordinationErrors.make('COMMS_MEETUP_RESCHEDULE_LIMIT'));
      }

      const venueTz = input.venueTz ?? row.data.venueTz;
      const winOk = validateMeetupWindow(input.windowStart, input.windowEnd, venueTz, nowMs);
      if (!winOk.ok) return winOk;

      const place = validatePlace(ctx.tx, nowMs, input);
      if (!place.ok) return place;

      const nextProposalRevision = row.data.proposalRevision + 1;
      const nextRescheduleCount = row.data.rescheduleCount + 1;
      const wasConflicted = row.data.status === 'conflicted';

      const payload: MeetupProposalPayload = {
        meetupId: row.id,
        threadId: row.data.threadId,
        proposalRevision: nextProposalRevision,
        windowStart: input.windowStart,
        windowEnd: input.windowEnd,
        venueTz,
        placeKind: input.placeKind,
        ...(place.value.safeSpotId !== undefined ? { safeSpotId: place.value.safeSpotId } : {}),
        ...(place.value.spotSnapshot !== undefined ? { spotSnapshot: place.value.spotSnapshot } : {}),
        ...(place.value.areaCell !== undefined ? { areaCell: place.value.areaCell } : {}),
        ...(place.value.areaLabel !== undefined ? { areaLabel: place.value.areaLabel } : {}),
        partyDids: row.data.partyDids,
        proposerDid: me,
        createdAtClaim: nowIso,
      };
      const proposalHash = computeProposalHash(payload);
      const proposalHexHash = computeProposalHexHash(payload);
      const statement = await signMeetupProposal(options.signer(), payload);
      const consentStmt = await signAndStoreAgreementConsent(ctx, row.id, nextProposalRevision, proposalHexHash);

      const { safeSpotId: _ss, spotSnapshot: _sn, areaCell: _ac, areaLabel: _al, competingProposals: _cp, ...base } = row.data;
      const saved = mRepo.put(
        row.id,
        {
          ...base,
          proposalRevision: nextProposalRevision,
          proposalHash,
          proposalHexHash,
          proposalCids: [...row.data.proposalCids, statement.cid],
          currentProposal: statement,
          windowStart: input.windowStart,
          windowEnd: input.windowEnd,
          venueTz,
          placeKind: input.placeKind,
          ...(place.value.safeSpotId !== undefined ? { safeSpotId: place.value.safeSpotId } : {}),
          ...(place.value.spotSnapshot !== undefined ? { spotSnapshot: place.value.spotSnapshot } : {}),
          ...(place.value.areaCell !== undefined ? { areaCell: place.value.areaCell } : {}),
          ...(place.value.areaLabel !== undefined ? { areaLabel: place.value.areaLabel } : {}),
          proposerDid: me,
          rescheduleCount: nextRescheduleCount,
          agreements: [{ partyDid: me, consentId: consentStmt.cid, proposalHash }],
          status: 'proposed',
        },
        { expectedRevision: row.revision },
      );
      if (!saved.ok) return saved;

      enqueueToPeers(ctx, row.data.threadId, statement);
      enqueueToPeers(ctx, row.data.threadId, { ...consentStmt, type: 'classrup.comms.consent/v1' });

      ctx.emit(meetupProposedEvent, {
        aggregate: { type: 'meetup', id: row.id },
        revision: saved.value.revision,
        payload: {
          meetupId: row.id,
          threadId: row.data.threadId,
          proposalRevision: nextProposalRevision,
          proposalHash,
          reason: wasConflicted ? 'conflict_resolved' : 'reschedule',
          windowStart: input.windowStart,
          windowEnd: input.windowEnd,
          placeKind: input.placeKind,
          proposerDid: me,
          partyDids: row.data.partyDids,
          origin: 'local',
        },
      });

      return ok({
        meetupId: row.id,
        proposalRevision: nextProposalRevision,
        proposalHash,
        rescheduleCount: nextRescheduleCount,
        proposerConsentId: consentStmt.cid,
      });
    },
  });

  // ------------------------------------------------------------------ 4. comms.meetup.cancel
  const cancel = defineCommand({
    name: 'comms.meetup.cancel',
    module: 'F08.S03.M03',
    capability: 'comms.meetup.cancel',
    surface: 'vault',
    idempotent: true,
    deliveryEligible: true,
    input: z.strictObject({
      meetupId: uuidv7(),
      expectedRevision: z.int().min(1),
      reason: z.enum(MEETUP_CANCEL_REASONS),
    }),
    async handler(ctx, input) {
      if (!isLocal(ctx)) return err(appError('FORBIDDEN'));
      const me = options.localPrincipal();
      const mRepo = ctx.tx.repo(meetupRepo);
      const row = mRepo.get(input.meetupId);
      if (!row || !row.data.partyDids.includes(me)) return err(appError('NOT_FOUND'));
      if (row.data.status === 'cancelled') {
        if (row.data.proposalRevision === input.expectedRevision) {
          return ok({ meetupId: row.id, revision: row.revision, status: 'cancelled' as const });
        }
        return err(appError('CONFLICT_STATE'));
      }
      if (row.data.status === 'expired' || row.data.status === 'elapsed') {
        return err(appError('CONFLICT_STATE'));
      }
      if (row.data.proposalRevision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.data.proposalRevision } }));
      }

      const cancelStmt = await signMeetupCancel(options.signer(), {
        meetupId: row.id,
        threadId: row.data.threadId,
        cancelledByDid: me,
        reason: input.reason,
        cancelledAtClaim: ctx.clock.iso(),
      });

      const saved = mRepo.put(
        row.id,
        {
          ...row.data,
          status: 'cancelled',
          cancelReason: input.reason,
          cancelStatement: cancelStmt,
        },
        { expectedRevision: row.revision },
      );
      if (!saved.ok) return saved;

      enqueueToPeers(ctx, row.data.threadId, cancelStmt);

      ctx.emit(meetupCancelledEvent, {
        aggregate: { type: 'meetup', id: row.id },
        revision: saved.value.revision,
        payload: {
          meetupId: row.id,
          threadId: row.data.threadId,
          cancelledByDid: me,
          partyDids: row.data.partyDids,
          reason: input.reason,
          origin: 'local',
        },
      });

      return ok({ meetupId: row.id, revision: saved.value.revision, status: 'cancelled' as const });
    },
  });

  // ------------------------------------------------------------------ 5. comms.meetup.list_for_thread
  const listForThread = defineQuery({
    name: 'comms.meetup.list_for_thread',
    module: 'F08.S03.M03',
    capability: 'comms.meetup.read',
    surface: 'vault',
    input: z.strictObject({
      threadId: z.string().min(1).max(128),
      status: z.enum(MEETUP_STATUSES).optional(),
      limit: z.int().min(1).max(50).default(50),
    }),
    handler(ctx, input) {
      if (!isLocal(ctx)) return err(appError('FORBIDDEN'));
      const me = options.localPrincipal();
      const threadRow = resolveEffectiveThread(ctx.tx, input.threadId, ctx.clock.now());
      if (!threadRow || !threadRow.data.participants.some(p => p.did === me)) {
        return err(appError('NOT_FOUND'));
      }
      const page = ctx.tx.repo(meetupRepo).query({ where: { thread: threadRow.id }, limit: 200 });
      if (!page.ok) return page;
      const items = page.value.items
        .map(r => r.data)
        .filter(m => !input.status || m.status === input.status)
        .sort((a, b) => (a.createdAtClaim < b.createdAtClaim ? -1 : a.createdAtClaim > b.createdAtClaim ? 1 : a.id < b.id ? -1 : 1))
        .slice(0, input.limit)
        .map(m => ({
          ...m,
          partyAgreementStatus: m.partyDids.map(did => ({
            partyDid: did,
            agreed: m.agreements.some(a => a.partyDid === did && a.proposalHash === m.proposalHash),
          })),
        }));
      return ok({ items });
    },
  });

  return {
    propose,
    agree,
    reschedule,
    cancel,
    listForThread,
    all: [propose, agree, reschedule, cancel, listForThread] as const,
  };
}

/**
 * Ingests an inbound `classrup.comms.meetup/v1` proposal statement and its accompanying proposer consent.
 * Detects same-revision conflicting proposals regardless of proposer and freezes the meetup as `conflicted`.
 */
export async function ingestMeetupProposal(
  tx: WriteScope,
  params: {
    readonly tenantId: string;
    readonly localDid: string;
    readonly statement: unknown;
    readonly proposerConsent: ConsentStatement;
    readonly nowMs: number;
    readonly safeSpotFor?: (tx: ReadScope, spotId: string) => SafeSpotStatement | undefined;
    readonly isBlockedByLocal?: (tx: ReadScope, did: string) => boolean;
    readonly keyFor?: (stmt: MeetupProposalStatement) => Promise<Uint8Array | undefined>;
    readonly emit?: CommandContext['emit'];
  },
): Promise<Result<{ readonly meetupId: string; readonly status: MeetupStatus | 'dropped' }, AppError>> {
  const verified = await verifyMeetupProposal(params.statement, {
    ...(params.keyFor ? { keyFor: params.keyFor } : {}),
  });
  if (!verified.ok) return verified;
  const stmt = verified.value;
  const p = stmt.payload;

  // V05 / N7: silently drop proposals from DIDs the local principal blocked.
  if (p.proposerDid !== params.localDid && params.isBlockedByLocal?.(tx, p.proposerDid)) {
    return ok({ meetupId: p.meetupId, status: 'dropped' });
  }
  if (!p.partyDids.includes(p.proposerDid) || !p.partyDids.includes(params.localDid)) {
    return err(appError('FORBIDDEN'));
  }

  // Validate place privacy (V02/V03): spotSnapshot must exactly match curator-verified spot statement; areaLabel checked for addresses.
  if (p.placeKind === 'safe_spot') {
    if (!p.safeSpotId || !p.spotSnapshot) return err(meetupCoordinationErrors.make('COMMS_MEETUP_PLACE_INVALID'));
    const spot = params.safeSpotFor
      ? params.safeSpotFor(tx, p.safeSpotId)
      : tx.repo(publishedSpotRepo).get(p.safeSpotId)?.data.statement;
    if (!spot) return err(meetupCoordinationErrors.make('COMMS_MEETUP_PLACE_INVALID'));
    const expectedSnap = spotSnapshotFromStatement(spot);
    if (jcs(expectedSnap) !== jcs(p.spotSnapshot)) {
      return err(meetupCoordinationErrors.make('COMMS_MEETUP_PLACE_INVALID'));
    }
  } else {
    const areaOk = validateCoarseAreaPlace(p.areaCell, p.areaLabel);
    if (!areaOk.ok) return areaOk;
  }

  // V10: inbound proposal must be accompanied by proposer's own agreement consent for its proposalHash.
  const proposalHash = computeProposalHash(p);
  const proposalHexHash = computeProposalHexHash(p);
  const cp = params.proposerConsent.payload;
  if (
    cp.kind !== 'consent' ||
    cp.signerDid !== p.proposerDid ||
    cp.subjectType !== 'comms_meetup' ||
    cp.subjectRef !== p.meetupId ||
    cp.subjectRevision !== p.proposalRevision ||
    cp.subjectRevisionHash !== proposalHexHash ||
    cp.statementKey !== MEETUP_AGREE_STATEMENT_KEY
  ) {
    return err(meetupCoordinationErrors.make('COMMS_MEETUP_AGREEMENT_INVALID'));
  }

  const mRepo = tx.repo(meetupRepo);
  const existing = mRepo.get(p.meetupId);
  if (existing) {
    if (existing.data.proposalCids.includes(stmt.cid)) {
      return ok({ meetupId: existing.id, status: existing.data.status });
    }
    if (existing.data.status === 'cancelled' || existing.data.status === 'expired' || existing.data.status === 'elapsed') {
      return ok({ meetupId: existing.id, status: existing.data.status });
    }
    // Conflict detection: any two distinct valid proposals with the SAME revision freeze as conflicted.
    if (p.proposalRevision === existing.data.proposalRevision && proposalHash !== existing.data.proposalHash) {
      const competing: CompetingProposal[] = [
        ...(existing.data.competingProposals ?? [
          {
            proposerDid: existing.data.proposerDid,
            proposalHash: existing.data.proposalHash,
            windowStart: existing.data.windowStart,
          },
        ]),
        { proposerDid: p.proposerDid, proposalHash, windowStart: p.windowStart },
      ];
      const saved = mRepo.put(
        existing.id,
        {
          ...existing.data,
          proposalCids: [...existing.data.proposalCids, stmt.cid],
          competingProposals: competing,
          status: 'conflicted',
        },
        { expectedRevision: existing.revision },
      );
      if (!saved.ok) return saved;
      return ok({ meetupId: existing.id, status: 'conflicted' });
    }
    if (p.proposalRevision < existing.data.proposalRevision) {
      return ok({ meetupId: existing.id, status: existing.data.status });
    }
    // Higher revision: reschedule or conflict resolution.
    if (existing.data.rescheduleCount >= MAX_MEETUP_RESCHEDULES) {
      return err(meetupCoordinationErrors.make('COMMS_MEETUP_RESCHEDULE_LIMIT'));
    }
    const wasConflicted = existing.data.status === 'conflicted';
    const { safeSpotId: _ss, spotSnapshot: _sn, areaCell: _ac, areaLabel: _al, competingProposals: _cp, ...base } = existing.data;
    const saved = mRepo.put(
      existing.id,
      {
        ...base,
        proposalRevision: p.proposalRevision,
        proposalHash,
        proposalHexHash,
        proposalCids: [...existing.data.proposalCids, stmt.cid],
        currentProposal: stmt,
        windowStart: p.windowStart,
        windowEnd: p.windowEnd,
        venueTz: p.venueTz,
        placeKind: p.placeKind,
        ...(p.safeSpotId !== undefined ? { safeSpotId: p.safeSpotId } : {}),
        ...(p.spotSnapshot !== undefined ? { spotSnapshot: p.spotSnapshot } : {}),
        ...(p.areaCell !== undefined ? { areaCell: p.areaCell } : {}),
        ...(p.areaLabel !== undefined ? { areaLabel: p.areaLabel } : {}),
        proposerDid: p.proposerDid,
        rescheduleCount: existing.data.rescheduleCount + 1,
        agreements: [{ partyDid: p.proposerDid, consentId: params.proposerConsent.cid, proposalHash }],
        status: 'proposed',
      },
      { expectedRevision: existing.revision },
    );
    if (!saved.ok) return saved;
    params.emit?.(meetupProposedEvent, {
      aggregate: { type: 'meetup', id: existing.id },
      revision: saved.value.revision,
      payload: {
        meetupId: existing.id,
        threadId: existing.data.threadId,
        proposalRevision: p.proposalRevision,
        proposalHash,
        reason: wasConflicted ? 'conflict_resolved' : 'reschedule',
        windowStart: p.windowStart,
        windowEnd: p.windowEnd,
        placeKind: p.placeKind,
        proposerDid: p.proposerDid,
        partyDids: existing.data.partyDids,
        origin: 'federated',
      },
    });
    return ok({ meetupId: existing.id, status: 'proposed' });
  }

  // V09 receiving vault cap: max 10 open meetups per thread and 5 new proposals per party per day.
  const tPage = mRepo.query({ where: { thread: p.threadId }, limit: 100 });
  if (!tPage.ok) return tPage;
  const openCount = tPage.value.items.filter(
    r => r.data.status === 'proposed' || r.data.status === 'agreed' || r.data.status === 'conflicted',
  ).length;
  const partyToday = tPage.value.items.filter(
    r => r.data.proposerDid === p.proposerDid && params.nowMs - Date.parse(r.data.createdAtClaim) < DAY_MS,
  ).length;
  if (openCount >= MAX_OPEN_MEETUPS_PER_THREAD || partyToday >= MAX_INBOUND_PROPOSALS_PER_PARTY_DAY) {
    return ok({ meetupId: p.meetupId, status: 'dropped' });
  }

  const saved = mRepo.put(
    p.meetupId,
    {
      id: p.meetupId,
      tenantId: params.tenantId,
      threadId: p.threadId,
      partyDids: p.partyDids,
      proposalRevision: p.proposalRevision,
      proposalHash,
      proposalHexHash,
      proposalCids: [stmt.cid],
      currentProposal: stmt,
      windowStart: p.windowStart,
      windowEnd: p.windowEnd,
      venueTz: p.venueTz,
      placeKind: p.placeKind,
      ...(p.safeSpotId !== undefined ? { safeSpotId: p.safeSpotId } : {}),
      ...(p.spotSnapshot !== undefined ? { spotSnapshot: p.spotSnapshot } : {}),
      ...(p.areaCell !== undefined ? { areaCell: p.areaCell } : {}),
      ...(p.areaLabel !== undefined ? { areaLabel: p.areaLabel } : {}),
      proposerDid: p.proposerDid,
      rescheduleCount: 0,
      agreements: [{ partyDid: p.proposerDid, consentId: params.proposerConsent.cid, proposalHash }],
      status: 'proposed',
      createdAtClaim: p.createdAtClaim,
    },
    { expectedRevision: 0 },
  );
  if (!saved.ok) return saved;

  params.emit?.(meetupProposedEvent, {
    aggregate: { type: 'meetup', id: p.meetupId },
    revision: saved.value.revision,
    payload: {
      meetupId: p.meetupId,
      threadId: p.threadId,
      proposalRevision: p.proposalRevision,
      proposalHash,
      reason: 'new',
      windowStart: p.windowStart,
      windowEnd: p.windowEnd,
      placeKind: p.placeKind,
      proposerDid: p.proposerDid,
      partyDids: p.partyDids,
      origin: 'federated',
    },
  });

  return ok({ meetupId: p.meetupId, status: 'proposed' });
}

/** Applies a verified agreement consent revocation to a meetup (before windowStart -> proposed; after -> conflicted). */
export function applyConsentRevocationToMeetup(
  tx: WriteScope,
  params: {
    readonly meetupId: string;
    readonly signerDid: string;
    readonly nowMs: number;
    readonly emit?: CommandContext['emit'];
  },
): Result<{ readonly status: MeetupStatus }, AppError> {
  const mRepo = tx.repo(meetupRepo);
  const row = mRepo.get(params.meetupId);
  if (!row) return err(appError('NOT_FOUND'));
  if (row.data.status !== 'agreed' && row.data.status !== 'proposed') {
    return ok({ status: row.data.status });
  }
  const windowStarted = params.nowMs >= Date.parse(row.data.windowStart);
  if (windowStarted) {
    const saved = mRepo.put(row.id, { ...row.data, status: 'conflicted' }, { expectedRevision: row.revision });
    return saved.ok ? ok({ status: 'conflicted' }) : saved;
  }
  const remaining = row.data.agreements.filter(a => a.partyDid !== params.signerDid);
  const saved = mRepo.put(
    row.id,
    { ...row.data, agreements: remaining, status: 'proposed' },
    { expectedRevision: row.revision },
  );
  if (!saved.ok) return saved;
  params.emit?.(meetupProposedEvent, {
    aggregate: { type: 'meetup', id: row.id },
    revision: saved.value.revision,
    payload: {
      meetupId: row.id,
      threadId: row.data.threadId,
      proposalRevision: row.data.proposalRevision,
      proposalHash: row.data.proposalHash,
      reason: 'agreement_revoked',
      windowStart: row.data.windowStart,
      windowEnd: row.data.windowEnd,
      placeKind: row.data.placeKind,
      proposerDid: row.data.proposerDid,
      partyDids: row.data.partyDids,
      origin: 'federated',
    },
  });
  return ok({ status: 'proposed' });
}

/** Local sweep: expires proposed & conflicted meetups whose windows passed, moves agreed meetups 24h past windowEnd to elapsed. */
export function sweepMeetups(
  tx: WriteScope,
  nowMs: number,
): Result<{ readonly expired: number; readonly elapsed: number }, AppError> {
  const mRepo = tx.repo(meetupRepo);
  const page = mRepo.query({ limit: 500 });
  if (!page.ok) return page;
  let expired = 0;
  let elapsed = 0;

  for (const row of page.value.items) {
    if (row.data.status === 'proposed' && nowMs >= Date.parse(row.data.windowStart)) {
      const saved = mRepo.put(row.id, { ...row.data, status: 'expired' }, { expectedRevision: row.revision });
      if (!saved.ok) return saved;
      expired += 1;
    } else if (row.data.status === 'conflicted') {
      const competing = row.data.competingProposals ?? [{ proposerDid: row.data.proposerDid, proposalHash: row.data.proposalHash, windowStart: row.data.windowStart }];
      if (competing.every(c => nowMs >= Date.parse(c.windowStart))) {
        const saved = mRepo.put(row.id, { ...row.data, status: 'expired' }, { expectedRevision: row.revision });
        if (!saved.ok) return saved;
        expired += 1;
      }
    } else if (row.data.status === 'agreed' && nowMs >= Date.parse(row.data.windowEnd) + MEETUP_ELAPSED_AFTER_END_MS) {
      const saved = mRepo.put(row.id, { ...row.data, status: 'elapsed' }, { expectedRevision: row.revision });
      if (!saved.ok) return saved;
      elapsed += 1;
    }
  }
  return ok({ expired, elapsed });
}
