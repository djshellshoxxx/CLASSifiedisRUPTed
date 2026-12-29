// F07.S03.M01 Signed reviews, bilateral review tickets, review windows, and local reputation summaries.
import {
  appError,
  boundedString,
  codePointLength,
  decodableDid,
  defineCommand,
  defineErrors,
  defineEvent,
  defineQuery,
  defineRepo,
  err,
  ok,
  timestamp,
  uuidv7String,
  z,
  type AppError,
  type CommandContext,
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
  sha256Base64url,
} from '@classrup/security';
import type { ConsentCheckPort } from '../../accounts/pseudonyms/index.ts';
import type { KeyStatusPort } from '../../profiles/portable/index.ts';
import {
  signTombstoneEnvelope,
  tombstoneEnvelopeSchema,
  type BlockPort,
  type ProfileStatementPublisherPort,
} from '../../profiles/profiles/index.ts';
import {
  DEFAULT_PRIOR_MEAN,
  HIGH_WEIGHT_THRESHOLD,
  MAX_ISLAND_NODES,
  MAX_LOW_WEIGHT_PER_AUTHOR,
  MAX_SELECTED_REVIEWS,
  MIN_ISLAND_EDGES,
  MIN_VAULT_REVIEWS_FOR_EMPIRICAL_PRIOR,
  PRIOR_STRENGTH,
  REPEAT_RECIP_WINDOW_MS,
  REPUTATION_ALGORITHM_VERSION,
  REVIEW_CONTEXT_TYPES,
  REVIEW_OUTCOMES,
  REVIEW_TAGS,
  VIEWER_KNOWN_WEIGHT_FLOOR,
  computeReputationSummary,
  pairRefOf,
  type ComputedReputationSummary,
  type ComputedReviewWeight,
  type DampeningNotice,
  type NoShowClaimInput,
  type ReputationComputationInput,
  type ReviewContextType,
  type ReviewOutcome,
  type ReviewTag,
  type ScoringReviewInput,
} from './scoring.ts';

export {
  DEFAULT_PRIOR_MEAN,
  HIGH_WEIGHT_THRESHOLD,
  MAX_ISLAND_NODES,
  MAX_LOW_WEIGHT_PER_AUTHOR,
  MAX_SELECTED_REVIEWS,
  MIN_ISLAND_EDGES,
  MIN_VAULT_REVIEWS_FOR_EMPIRICAL_PRIOR,
  PRIOR_STRENGTH,
  REPEAT_RECIP_WINDOW_MS,
  REPUTATION_ALGORITHM_VERSION,
  REVIEW_CONTEXT_TYPES,
  REVIEW_OUTCOMES,
  REVIEW_TAGS,
  VIEWER_KNOWN_WEIGHT_FLOOR,
  computeReputationSummary,
  pairRefOf,
  type ComputedReputationSummary,
  type ComputedReviewWeight,
  type DampeningNotice,
  type NoShowClaimInput,
  type ReputationComputationInput,
  type ReviewContextType,
  type ReviewOutcome,
  type ReviewTag,
  type ScoringReviewInput,
};

export const REPUTATION_MODULE = 'F07.S03.M01';
export const REVIEW_SCHEMA = 'classrup.identity.review/v1';
export const REVIEW_TICKET_SCHEMA = 'classrup.identity.review_ticket/v1';
export const REPUTATION_SUMMARY_SCHEMA = 'classrup.identity.reputation_summary/v1';
export const REVIEW_WINDOW_SCHEMA = 'classrup.identity.review_window/v1';

export const REVIEW_WINDOW_MS = 30 * 86_400_000;
export const REVIEW_SKEW_MS = 2 * 86_400_000;
export const MAX_COMMENT_CODE_POINTS = 500;
export const MAX_REVIEW_TAGS = 3;
export const MAX_WINDOW_PAIRS = 66;
export const MAX_REVIEWS_PER_24H = 30;
export const MAX_RECEIVED_PER_HOUR = 200;
export const MAX_REVIEW_BYTES = 16_384;

export const reputationErrors = defineErrors({
  IDENTITY_REVIEW_SIGNATURE_INVALID: { status: 422, retryable: false },
  IDENTITY_REVIEW_PROOF_INCOMPLETE: { status: 422, retryable: false },
  IDENTITY_REVIEW_NOT_ELIGIBLE: { status: 422, retryable: false },
  IDENTITY_REVIEW_DUPLICATE: { status: 409, retryable: false },
  IDENTITY_REVIEW_WINDOW_CLOSED: { status: 410, retryable: false },
});

const encoder = new TextEncoder();
const B64_32_RE = /^[A-Za-z0-9_-]{43}$/;
const B64_64_RE = /^[A-Za-z0-9_-]{86}$/;
const CID_RE = /^sha256-[A-Za-z0-9_-]{43}$/;
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;

export const reviewTicketPayloadSchema = z.strictObject({
  contextType: z.enum(REVIEW_CONTEXT_TYPES),
  pairRef: z.string().regex(B64_32_RE),
  issuer: decodableDid(),
  holder: decodableDid(),
  phase: z.enum(['opening', 'completion']),
  claimedAt: timestamp(),
});
export type ReviewTicketPayload = z.output<typeof reviewTicketPayloadSchema>;

export const reviewTicketEnvelopeSchema = z.strictObject({
  v: z.literal(1),
  type: z.literal(REVIEW_TICKET_SCHEMA),
  author: decodableDid(),
  createdAt: timestamp(),
  seq: z.int().min(1),
  prev: z.string().regex(CID_RE).nullable(),
  payload: reviewTicketPayloadSchema,
  ext: z.strictObject({
    stream: z.string().min(1).max(64),
    audience: z.literal('participants'),
    signerKey: z.string().regex(B64_32_RE),
  }),
  cid: z.string().regex(CID_RE),
  sig: z.string().regex(B64_64_RE),
});
export type ReviewTicketEnvelope = z.output<typeof reviewTicketEnvelopeSchema>;

export const reviewProofSchema = z.strictObject({
  ticket: reviewTicketEnvelopeSchema.optional(),
  completionTicket: reviewTicketEnvelopeSchema.optional(),
  openingEvidence: z
    .strictObject({
      statementCid: z.string().regex(CID_RE),
      subjectSig: z.string().regex(B64_64_RE),
    })
    .optional(),
});
export type ReviewProof = z.output<typeof reviewProofSchema>;

export const reviewPayloadSchema = z.strictObject({
  contextType: z.enum(REVIEW_CONTEXT_TYPES),
  pairRef: z.string().regex(B64_32_RE),
  contextId: uuidv7String().optional(),
  completionCid: z.string().regex(CID_RE).optional(),
  authorDid: decodableDid(),
  subjectDid: decodableDid(),
  authorRole: boundedString({ min: 1, max: 24 }),
  outcome: z.enum(REVIEW_OUTCOMES),
  disputeFlag: z.boolean(),
  disputeCaseCid: z.string().regex(CID_RE).optional(),
  audience: z.enum(['subject_only', 'public']),
  rating: z.int().min(1).max(5),
  tags: z.array(z.enum(REVIEW_TAGS)).max(MAX_REVIEW_TAGS).optional(),
  comment: boundedString({ min: 0, max: MAX_COMMENT_CODE_POINTS }).optional(),
  proof: reviewProofSchema,
  claimedPostedAt: timestamp(),
});
export type ReviewStatementPayload = z.output<typeof reviewPayloadSchema>;

export const reviewEnvelopeSchema = z.strictObject({
  v: z.literal(1),
  type: z.literal(REVIEW_SCHEMA),
  author: decodableDid(),
  createdAt: timestamp(),
  seq: z.int().min(1),
  prev: z.string().regex(CID_RE).nullable(),
  payload: reviewPayloadSchema,
  ext: z.strictObject({
    stream: z.string().min(1).max(64),
    audience: z.enum(['public', 'participants']),
    signerKey: z.string().regex(B64_32_RE),
  }),
  cid: z.string().regex(CID_RE),
  sig: z.string().regex(B64_64_RE),
});
export type ReviewEnvelope = z.output<typeof reviewEnvelopeSchema>;

function envelopeCid(unsigned: Record<string, unknown>): string {
  const { cid: _cid, sig: _sig, ...rest } = unsigned;
  return `sha256-${sha256Base64url(encoder.encode(jcs(rest)))}`;
}

export async function signReviewTicketEnvelope(params: {
  readonly authorDid: string;
  readonly signerKeyPublic: string;
  readonly sign: (bytes: Uint8Array) => Promise<Uint8Array> | Uint8Array;
  readonly createdAt: string;
  readonly seq: number;
  readonly prev: string | null;
  readonly payload: ReviewTicketPayload;
}): Promise<ReviewTicketEnvelope> {
  const unsigned = {
    v: 1 as const,
    type: REVIEW_TICKET_SCHEMA as typeof REVIEW_TICKET_SCHEMA,
    author: params.authorDid,
    createdAt: params.createdAt,
    seq: params.seq,
    prev: params.prev,
    payload: params.payload,
    ext: { stream: 'e2e', audience: 'participants' as const, signerKey: params.signerKeyPublic },
  };
  const cid = envelopeCid(unsigned);
  const withCid = { ...unsigned, cid };
  const sig = encodeBase64url(await params.sign(encoder.encode(jcs(withCid))));
  return Object.freeze({ ...withCid, sig });
}

export async function verifyReviewTicketEnvelope(
  input: unknown,
  options: { readonly keyStatus?: KeyStatusPort; readonly nowIso: string },
): Promise<Result<ReviewTicketEnvelope, AppError>> {
  const parsed = reviewTicketEnvelopeSchema.safeParse(input);
  if (!parsed.success) return err(reputationErrors.make('IDENTITY_REVIEW_SIGNATURE_INVALID'));
  const env = parsed.data;
  if (env.author !== env.payload.issuer || env.payload.issuer === env.payload.holder) {
    return err(reputationErrors.make('IDENTITY_REVIEW_SIGNATURE_INVALID'));
  }
  if (options.keyStatus) {
    const active = await options.keyStatus.isActive(env.author, env.ext.signerKey, options.nowIso);
    if (!active) return err(reputationErrors.make('IDENTITY_REVIEW_SIGNATURE_INVALID'));
  }
  try {
    const pub = decodeBase64url(env.ext.signerKey, 32);
    if (pub.length !== 32 || envelopeCid(env) !== env.cid) {
      return err(reputationErrors.make('IDENTITY_REVIEW_SIGNATURE_INVALID'));
    }
    const { sig, ...withCid } = env;
    if (!ed25519VerifyStrict(decodeBase64url(sig, 64), encoder.encode(jcs(withCid)), pub)) {
      return err(reputationErrors.make('IDENTITY_REVIEW_SIGNATURE_INVALID'));
    }
  } catch {
    return err(reputationErrors.make('IDENTITY_REVIEW_SIGNATURE_INVALID'));
  }
  return ok(env);
}

export async function signReviewEnvelope(params: {
  readonly authorDid: string;
  readonly signerKeyPublic: string;
  readonly sign: (bytes: Uint8Array) => Promise<Uint8Array> | Uint8Array;
  readonly createdAt: string;
  readonly seq: number;
  readonly prev: string | null;
  readonly payload: ReviewStatementPayload;
}): Promise<ReviewEnvelope> {
  const envAudience = params.payload.audience === 'public' ? ('public' as const) : ('participants' as const);
  const unsigned = {
    v: 1 as const,
    type: REVIEW_SCHEMA as typeof REVIEW_SCHEMA,
    author: params.authorDid,
    createdAt: params.createdAt,
    seq: params.seq,
    prev: params.prev,
    payload: params.payload,
    ext: {
      stream: envAudience === 'public' ? 'pub' : 'e2e',
      audience: envAudience,
      signerKey: params.signerKeyPublic,
    },
  };
  const cid = envelopeCid(unsigned);
  const withCid = { ...unsigned, cid };
  const sig = encodeBase64url(await params.sign(encoder.encode(jcs(withCid))));
  return Object.freeze({ ...withCid, sig });
}

export type QuarantineReason =
  | 'signature_invalid'
  | 'signer_revoked'
  | 'proof_incomplete'
  | 'not_eligible'
  | 'outside_window'
  | 'schema_invalid'
  | 'duplicate';

// Repos
export const reviewRecordSchema = z.strictObject({
  contextType: z.enum(REVIEW_CONTEXT_TYPES),
  pairRef: z.string().regex(B64_32_RE),
  contextId: uuidv7String().optional(),
  completionCid: z.string().regex(CID_RE).optional(),
  authorDid: decodableDid(),
  subjectDid: decodableDid(),
  authorRole: boundedString({ min: 1, max: 24 }),
  outcome: z.enum(REVIEW_OUTCOMES),
  disputeFlag: z.boolean(),
  disputeCaseCid: z.string().regex(CID_RE).optional(),
  audience: z.enum(['subject_only', 'public']),
  rating: z.int().min(1).max(5),
  tags: z.array(z.enum(REVIEW_TAGS)).max(MAX_REVIEW_TAGS).optional(),
  comment: boundedString({ min: 0, max: MAX_COMMENT_CODE_POINTS }).optional(),
  proof: reviewProofSchema,
  claimedPostedAt: timestamp(),
  firstSeenAt: timestamp(),
  origin: z.enum(['own', 'received']),
  provenance: z
    .strictObject({
      originRelay: z.string().max(255).optional(),
      via: z.array(z.string().max(255)).max(32),
      receivedAt: timestamp(),
      verifiedAt: timestamp(),
      notServedBy: z.array(z.string().max(255)).max(32).optional(),
    })
    .optional(),
  cid: z.string().regex(CID_RE),
  signerKey: z.string().regex(B64_32_RE),
  sig: z.string().regex(B64_64_RE),
  tombstone: tombstoneEnvelopeSchema.optional(),
  revokedSignerMarker: z.boolean().optional(),
  syncState: z.enum(['local_committed', 'prepared', 'transport_acknowledged', 'peer_accepted']).optional(),
  status: z.enum(['pending_verification', 'posted', 'hidden', 'quarantined', 'withdrawn']),
  quarantineReason: z
    .enum([
      'signature_invalid',
      'signer_revoked',
      'proof_incomplete',
      'not_eligible',
      'outside_window',
      'schema_invalid',
      'duplicate',
    ])
    .optional(),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type ReviewData = z.output<typeof reviewRecordSchema>;

export const reviewRepo = defineRepo({
  type: 'identity.review',
  schema: reviewRecordSchema,
  indexes: {
    authorPair: d => `${d.authorDid}|${d.pairRef}`,
    cid: d => d.cid,
    subjectStatus: d => `${d.subjectDid}|${d.status}`,
    subjectDid: d => d.subjectDid,
  },
});

export const reviewWindowRecordSchema = z.strictObject({
  contextType: z.enum(REVIEW_CONTEXT_TYPES),
  contextId: uuidv7String(),
  contextCid: z.string().regex(CID_RE),
  completionCid: z.string().regex(CID_RE).optional(),
  outcome: z.enum(REVIEW_OUTCOMES).optional(),
  disputeCaseCid: z.string().regex(CID_RE).optional(),
  parties: z.array(z.strictObject({ did: decodableDid(), role: boundedString({ min: 1, max: 24 }) })).max(66),
  legs: z
    .array(z.strictObject({ legId: z.string().min(1).max(64), giverId: decodableDid(), receiverId: decodableDid() }))
    .max(66)
    .optional(),
  pairs: z.array(z.tuple([decodableDid(), decodableDid()])).max(MAX_WINDOW_PAIRS),
  issuedTicketCids: z.array(z.string().regex(CID_RE)).max(MAX_WINDOW_PAIRS),
  receivedTickets: z
    .array(
      z.strictObject({
        subjectDid: decodableDid(),
        ticketCid: z.string().regex(CID_RE),
        phase: z.enum(['opening', 'completion']),
        ticket: reviewTicketEnvelopeSchema,
      }),
    )
    .max(MAX_WINDOW_PAIRS * 2),
  missingFields: z.array(z.string().max(64)).max(32).optional(),
  opensAt: timestamp().optional(),
  closesAt: timestamp().optional(),
  status: z.enum(['pending', 'open', 'quarantined', 'closed']),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type ReviewWindowData = z.output<typeof reviewWindowRecordSchema>;

export const reviewWindowRepo = defineRepo({
  type: 'identity.review_window',
  schema: reviewWindowRecordSchema,
  indexes: {
    ctx: d => `${d.contextType}|${d.contextId}`,
    status: d => d.status,
  },
});

export const noShowClaimSchema = z.strictObject({
  subjectDid: decodableDid(),
  meetupRefHash: z.string().min(1).max(128),
  reportedByDid: decodableDid(),
  reportStatementCid: z.string().regex(CID_RE),
  firstSeenAt: timestamp(),
  contradicted: z.boolean(),
  checkinStatementCid: z.string().regex(CID_RE).optional(),
});

export const noShowClaimRepo = defineRepo({
  type: 'identity.no_show_claim',
  schema: noShowClaimSchema,
  indexes: {
    subjectDid: d => d.subjectDid,
    reportCid: d => d.reportStatementCid,
  },
});

export const reputationSummaryRecordSchema = z.strictObject({
  subjectDid: decodableDid(),
  reviewCount: z.int().min(0),
  selectedReviewCount: z.int().min(0),
  authorDiversity: z.int().min(0),
  positiveCount: z.int().min(0),
  negativeCount: z.int().min(0),
  outcomeCounts: z.strictObject({
    completed: z.int().min(0),
    disputed: z.int().min(0),
    cancelled: z.int().min(0),
  }),
  effectiveWeight: z.number(),
  bayesianAvg: z.number(),
  priorMean: z.number(),
  completedByType: z.strictObject({
    deal: z.int().min(0),
    cycle: z.int().min(0),
    booking: z.int().min(0),
    rental: z.int().min(0),
  }),
  noShowClaims: z.int().min(0),
  contradictedNoShowClaims: z.int().min(0),
  noShowClaimRefs: z
    .array(
      z.strictObject({
        meetupRefHash: z.string().min(1).max(128),
        reportedByDid: decodableDid(),
        reportStatementCid: z.string().regex(CID_RE),
        firstSeenAt: timestamp(),
        contradicted: z.boolean(),
        checkinStatementCid: z.string().regex(CID_RE).optional(),
      }),
    )
    .max(100),
  sourceCount: z.int().min(0),
  dampeningNotice: z.enum(['none', 'many_new_authors', 'linked_authors', 'island']),
  algorithmVersion: z.string().min(1).max(32),
  computedAt: timestamp(),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type ReputationSummaryData = z.output<typeof reputationSummaryRecordSchema>;

export const reputationSummaryRepo = defineRepo({
  type: 'identity.reputation_summary',
  schema: reputationSummaryRecordSchema,
  indexes: {
    subjectDid: d => d.subjectDid,
  },
});

// Events
export const reviewPostedEvent = defineEvent(
  'identity.review.posted',
  1,
  'P1',
  z.strictObject({
    reviewId: uuidv7String(),
    contextType: z.enum(REVIEW_CONTEXT_TYPES),
    pairRef: z.string().regex(B64_32_RE),
    authorDid: decodableDid(),
    subjectDid: decodableDid(),
    rating: z.int().min(1).max(5),
    outcome: z.enum(REVIEW_OUTCOMES),
    origin: z.enum(['own', 'received']),
  }),
);

export const reputationRecomputedEvent = defineEvent(
  'identity.reputation.recomputed',
  1,
  'P1',
  z.strictObject({
    subjectDid: decodableDid(),
    reviewCount: z.int().min(0),
    selectedReviewCount: z.int().min(0),
    bayesianAvg: z.number(),
    effectiveWeight: z.number(),
    outcomeCounts: z.strictObject({
      completed: z.int().min(0),
      disputed: z.int().min(0),
      cancelled: z.int().min(0),
    }),
    noShowClaims: z.int().min(0),
    algorithmVersion: z.string().min(1).max(32),
  }),
);

export interface ReputationOptions {
  readonly localDid?: () => string | undefined;
  readonly statementPublisher?: ProfileStatementPublisherPort;
  readonly deviceSigner?: () => { readonly publicKey: string; readonly sign: (bytes: Uint8Array) => Promise<Uint8Array> | Uint8Array } | undefined;
  readonly keyStatus?: KeyStatusPort;
  readonly blockPort?: BlockPort;
  readonly consent?: ConsentCheckPort;
  readonly authorFirstSeenMs?: () => ReadonlyMap<string, number>;
  readonly authorCompletedCount?: () => ReadonlyMap<string, number>;
  readonly viewerCompletedWith?: () => ReadonlySet<string>;
}

function listAll<T>(
  repo: { query(q?: { readonly limit?: number; readonly cursor?: string }): Result<{ readonly items: readonly StoredRecord<T>[]; readonly nextCursor?: string }, AppError> },
): StoredRecord<T>[] {
  const out: StoredRecord<T>[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = repo.query({ limit: 500, ...(cursor ? { cursor } : {}) });
    if (!page.ok) break;
    out.push(...page.value.items);
    if (!page.value.nextCursor) break;
    cursor = page.value.nextCursor;
  }
  return out;
}

/** Computes eligible [authorDid, subjectDid] pairs where localDid is the author (leg-connected only for cycles). */
export function computeEligiblePairs(
  contextType: ReviewContextType,
  localDid: string,
  parties: readonly { readonly did: string; readonly role: string }[],
  legs?: readonly { readonly legId: string; readonly giverId: string; readonly receiverId: string }[],
): [string, string][] {
  const counterparties = new Set<string>();
  if (contextType === 'cycle') {
    for (const leg of legs ?? []) {
      if (leg.giverId === localDid && leg.receiverId !== localDid) counterparties.add(leg.receiverId);
      if (leg.receiverId === localDid && leg.giverId !== localDid) counterparties.add(leg.giverId);
    }
  } else {
    if (parties.some(p => p.did === localDid)) {
      for (const p of parties) {
        if (p.did !== localDid) counterparties.add(p.did);
      }
    }
  }
  return [...counterparties].slice(0, MAX_WINDOW_PAIRS).map(subjectDid => [localDid, subjectDid]);
}

/** Creates a pending ReviewWindow when a transaction context opens. */
export function openPendingReviewWindow(
  ctx: Pick<CommandContext, 'tx' | 'clock' | 'ids'>,
  params: {
    readonly contextType: ReviewContextType;
    readonly contextId: string;
    readonly contextCid: string;
    readonly localDid: string;
    readonly parties: readonly { readonly did: string; readonly role: string }[];
    readonly legs?: readonly { readonly legId: string; readonly giverId: string; readonly receiverId: string }[];
    readonly issuedTicketCids?: readonly string[];
  },
): Result<StoredRecord<ReviewWindowData>, AppError> {
  const repo = ctx.tx.repo(reviewWindowRepo);
  const existing = repo.query({ where: { ctx: `${params.contextType}|${params.contextId}` }, limit: 1 });
  if (existing.ok && existing.value.items.length > 0) return ok(existing.value.items[0]!);

  const nowIso = ctx.clock.iso();
  const pairs = computeEligiblePairs(params.contextType, params.localDid, params.parties, params.legs);
  const id = ctx.ids.next();
  return repo.put(
    id,
    {
      contextType: params.contextType,
      contextId: params.contextId,
      contextCid: params.contextCid,
      parties: [...params.parties],
      ...(params.legs ? { legs: [...params.legs] } : {}),
      pairs,
      issuedTicketCids: [...(params.issuedTicketCids ?? [])],
      receivedTickets: [],
      status: 'pending',
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    { expectedRevision: 0 },
  );
}

/** Opens (for 30 days) or quarantines a ReviewWindow when an outcome event arrives (V12). */
export function activateReviewWindow(
  ctx: Pick<CommandContext, 'tx' | 'clock' | 'ids'>,
  params: {
    readonly contextType: ReviewContextType;
    readonly contextId: string;
    readonly contextCid?: string;
    readonly completionCid?: string;
    readonly outcome: ReviewOutcome;
    readonly disputeCaseCid?: string;
    readonly localDid: string;
    readonly parties?: readonly { readonly did: string; readonly role: string }[];
    readonly legs?: readonly { readonly legId: string; readonly giverId: string; readonly receiverId: string }[];
    readonly proofVerified?: boolean;
  },
): Result<StoredRecord<ReviewWindowData>, AppError> {
  const repo = ctx.tx.repo(reviewWindowRepo);
  const found = repo.query({ where: { ctx: `${params.contextType}|${params.contextId}` }, limit: 1 });
  const existing = found.ok ? found.value.items[0] : undefined;

  const missingFields: string[] = [];
  if (params.outcome === 'completed' && !params.completionCid) missingFields.push('completionCid');
  if (!params.parties || params.parties.length < 2) missingFields.push('parties');
  if (params.contextType === 'cycle' && (!params.legs || params.legs.length === 0)) missingFields.push('legs');
  if (params.proofVerified === false) missingFields.push('completionProof');

  const nowMs = ctx.clock.now();
  const nowIso = ctx.clock.iso();
  const id = existing?.id ?? ctx.ids.next();
  const contextCid = existing?.data.contextCid ?? params.contextCid ?? params.completionCid;
  if (!contextCid) return err(appError('VALIDATION_FAILED'));

  if (missingFields.length > 0) {
    return repo.put(
      id,
      {
        contextType: params.contextType,
        contextId: params.contextId,
        contextCid,
        ...(params.completionCid ? { completionCid: params.completionCid } : {}),
        outcome: params.outcome,
        parties: existing?.data.parties ?? [...(params.parties ?? [])],
        ...(params.legs ? { legs: [...params.legs] } : existing?.data.legs ? { legs: existing.data.legs } : {}),
        pairs: existing?.data.pairs ?? [],
        issuedTicketCids: existing?.data.issuedTicketCids ?? [],
        receivedTickets: existing?.data.receivedTickets ?? [],
        missingFields,
        status: 'quarantined',
        createdAt: existing?.data.createdAt ?? nowIso,
        updatedAt: nowIso,
      },
      { expectedRevision: existing?.revision ?? 0 },
    );
  }

  const parties = [...params.parties!];
  const pairs = computeEligiblePairs(params.contextType, params.localDid, parties, params.legs ?? existing?.data.legs);
  const opensAt = existing?.data.opensAt ?? nowIso;
  const closesAt = existing?.data.closesAt ?? new Date(Date.parse(opensAt) + REVIEW_WINDOW_MS).toISOString();

  return repo.put(
    id,
    {
      contextType: params.contextType,
      contextId: params.contextId,
      contextCid,
      ...(params.completionCid ? { completionCid: params.completionCid } : existing?.data.completionCid ? { completionCid: existing.data.completionCid } : {}),
      outcome: params.outcome,
      ...(params.disputeCaseCid ? { disputeCaseCid: params.disputeCaseCid } : existing?.data.disputeCaseCid ? { disputeCaseCid: existing.data.disputeCaseCid } : {}),
      parties,
      ...(params.legs ? { legs: [...params.legs] } : existing?.data.legs ? { legs: existing.data.legs } : {}),
      pairs,
      issuedTicketCids: existing?.data.issuedTicketCids ?? [],
      receivedTickets: existing?.data.receivedTickets ?? [],
      opensAt,
      closesAt,
      status: nowMs >= Date.parse(closesAt) ? 'closed' : 'open',
      createdAt: existing?.data.createdAt ?? nowIso,
      updatedAt: nowIso,
    },
    { expectedRevision: existing?.revision ?? 0 },
  );
}

/** Records a displayed no-show claim (weight 0 in rep-1) and optionally marks it contradicted. */
export function recordNoShowClaim(
  ctx: Pick<CommandContext, 'tx' | 'clock' | 'ids'>,
  claim: {
    readonly subjectDid: string;
    readonly meetupRefHash: string;
    readonly reportedByDid: string;
    readonly reportStatementCid: string;
    readonly contradicted?: boolean;
    readonly checkinStatementCid?: string;
  },
): Result<StoredRecord<z.output<typeof noShowClaimSchema>>, AppError> {
  const repo = ctx.tx.repo(noShowClaimRepo);
  const dup = repo.query({ where: { reportCid: claim.reportStatementCid }, limit: 1 });
  if (dup.ok && dup.value.items.length > 0) {
    const existing = dup.value.items[0]!;
    if (claim.contradicted && !existing.data.contradicted) {
      return repo.put(
        existing.id,
        {
          ...existing.data,
          contradicted: true,
          ...(claim.checkinStatementCid ? { checkinStatementCid: claim.checkinStatementCid } : {}),
        },
        { expectedRevision: existing.revision },
      );
    }
    return ok(existing);
  }
  return repo.put(
    ctx.ids.next(),
    {
      subjectDid: claim.subjectDid,
      meetupRefHash: claim.meetupRefHash,
      reportedByDid: claim.reportedByDid,
      reportStatementCid: claim.reportStatementCid,
      firstSeenAt: ctx.clock.iso(),
      contradicted: claim.contradicted ?? false,
      ...(claim.checkinStatementCid ? { checkinStatementCid: claim.checkinStatementCid } : {}),
    },
    { expectedRevision: 0 },
  );
}

export function reputationDefinitions(options: ReputationOptions = {}) {
  const authorPostHistory = new Map<string, number[]>();

  function recomputeSummaryInTx(
    ctx: Pick<CommandContext, 'tx' | 'clock' | 'ids' | 'emit'>,
    subjectDid: string,
  ): Result<StoredRecord<ReputationSummaryData>, AppError> {
    const allPosted: ScoringReviewInput[] = listAll(ctx.tx.repo(reviewRepo))
      .filter(r => r.data.status === 'posted')
      .map(r => ({
        cid: r.data.cid,
        contextType: r.data.contextType,
        pairRef: r.data.pairRef,
        authorDid: r.data.authorDid,
        subjectDid: r.data.subjectDid,
        outcome: r.data.outcome,
        rating: r.data.rating,
        firstSeenAt: r.data.firstSeenAt,
        origin: r.data.origin,
        ...(r.data.provenance ? { provenance: r.data.provenance } : {}),
      }));

    const claimsPage = ctx.tx.repo(noShowClaimRepo).query({ where: { subjectDid }, limit: 100 });
    const claims: NoShowClaimInput[] = claimsPage.ok
      ? claimsPage.value.items.map(c => ({
          meetupRefHash: c.data.meetupRefHash,
          reportedByDid: c.data.reportedByDid,
          reportStatementCid: c.data.reportStatementCid,
          firstSeenAt: c.data.firstSeenAt,
          contradicted: c.data.contradicted,
          ...(c.data.checkinStatementCid ? { checkinStatementCid: c.data.checkinStatementCid } : {}),
        }))
      : [];

    const computed = computeReputationSummary({
      subjectDid,
      allVaultReviews: allPosted,
      noShowClaims: claims,
      ...(options.authorFirstSeenMs ? { authorFirstSeenMs: options.authorFirstSeenMs() } : {}),
      ...(options.authorCompletedCount ? { authorCompletedCount: options.authorCompletedCount() } : {}),
      ...(options.viewerCompletedWith ? { viewerCompletedWith: options.viewerCompletedWith() } : {}),
      nowMs: ctx.clock.now(),
    });

    const summaryRepo = ctx.tx.repo(reputationSummaryRepo);
    const existing = summaryRepo.query({ where: { subjectDid }, limit: 1 });
    const prev = existing.ok ? existing.value.items[0] : undefined;
    const nowIso = ctx.clock.iso();
    const id = prev?.id ?? ctx.ids.next();

    const saved = summaryRepo.put(
      id,
      {
        subjectDid,
        reviewCount: computed.reviewCount,
        selectedReviewCount: computed.selectedReviewCount,
        authorDiversity: computed.authorDiversity,
        positiveCount: computed.positiveCount,
        negativeCount: computed.negativeCount,
        outcomeCounts: computed.outcomeCounts,
        effectiveWeight: computed.effectiveWeight,
        bayesianAvg: computed.bayesianAvg,
        priorMean: computed.priorMean,
        completedByType: computed.completedByType,
        noShowClaims: computed.noShowClaims,
        contradictedNoShowClaims: computed.contradictedNoShowClaims,
        noShowClaimRefs: [...computed.noShowClaimRefs],
        sourceCount: computed.sourceCount,
        dampeningNotice: computed.dampeningNotice,
        algorithmVersion: computed.algorithmVersion,
        computedAt: computed.computedAt,
        createdAt: prev?.data.createdAt ?? nowIso,
        updatedAt: nowIso,
      },
      { expectedRevision: prev?.revision ?? 0 },
    );
    if (!saved.ok) return saved;

    ctx.emit(reputationRecomputedEvent, {
      aggregate: { type: 'identity.reputation_summary', id },
      revision: saved.value.revision,
      payload: {
        subjectDid,
        reviewCount: computed.reviewCount,
        selectedReviewCount: computed.selectedReviewCount,
        bayesianAvg: computed.bayesianAvg,
        effectiveWeight: computed.effectiveWeight,
        outcomeCounts: computed.outcomeCounts,
        noShowClaims: computed.noShowClaims,
        algorithmVersion: computed.algorithmVersion,
      },
    });
    return saved;
  }

  const postReview = defineCommand({
    name: 'identity.review.post',
    module: REPUTATION_MODULE,
    capability: 'identity.review.post',
    idempotent: true,
    surface: 'vault',
    auth: 'required',
    deliveryEligible: true,
    input: z.strictObject({
      contextType: z.enum(REVIEW_CONTEXT_TYPES),
      contextId: uuidv7String(),
      subjectDid: decodableDid(),
      rating: z.int().min(1).max(5),
      tags: z.array(z.enum(REVIEW_TAGS)).max(MAX_REVIEW_TAGS).optional(),
      comment: z.string().max(2048).optional(),
      audience: z.enum(['subject_only', 'public']),
      targetRelays: z.array(z.string().min(1).max(255)).max(16).optional(),
      openingEvidence: z
        .strictObject({
          statementCid: z.string().regex(CID_RE),
          subjectSig: z.string().regex(B64_64_RE),
        })
        .optional(),
    }),
    async handler(ctx, input) {
      if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
      const authorDid = options.localDid?.() ?? ctx.actor.id;

      // V08: anti-self-rating check
      if (authorDid === input.subjectDid) {
        return err(appError('VALIDATION_FAILED'));
      }

      // Block check
      if (options.blockPort?.isBlockedEither(authorDid, input.subjectDid)) {
        return err(appError('BLOCKED_PARTY'));
      }

      // V01: comment normalization & <= 500 code points
      let cleanComment: string | undefined;
      if (input.comment !== undefined) {
        cleanComment = input.comment.normalize('NFC').replace(CONTROL_CHARS_RE, '');
        if (codePointLength(cleanComment) > MAX_COMMENT_CODE_POINTS) {
          return err(appError('VALIDATION_FAILED'));
        }
      }

      // V07: author rate limit 30 reviews per 24 hours
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const recent = (authorPostHistory.get(authorDid) ?? []).filter(t => nowMs - t < 86_400_000);
      if (recent.length >= MAX_REVIEWS_PER_24H) {
        return err(appError('RATE_LIMITED'));
      }

      // V04 & V06: check open ReviewWindow and pair eligibility
      const winPage = ctx.tx.repo(reviewWindowRepo).query({ where: { ctx: `${input.contextType}|${input.contextId}` }, limit: 1 });
      if (!winPage.ok || winPage.value.items.length === 0) {
        return err(reputationErrors.make('IDENTITY_REVIEW_NOT_ELIGIBLE'));
      }
      const win = winPage.value.items[0]!;
      if (win.data.status !== 'open' || !win.data.outcome || !win.data.closesAt) {
        return err(reputationErrors.make('IDENTITY_REVIEW_WINDOW_CLOSED'));
      }
      if (nowMs >= Date.parse(win.data.closesAt)) {
        return err(reputationErrors.make('IDENTITY_REVIEW_WINDOW_CLOSED'));
      }
      const eligible = win.data.pairs.some(([a, s]) => a === authorDid && s === input.subjectDid);
      if (!eligible) {
        return err(reputationErrors.make('IDENTITY_REVIEW_NOT_ELIGIBLE'));
      }

      const pairRef = pairRefOf(win.data.contextCid, authorDid, input.subjectDid);

      // V05: duplicate review check per (authorDid, pairRef)
      const dupCheck = ctx.tx.repo(reviewRepo).query({ where: { authorPair: `${authorDid}|${pairRef}` }, limit: 1 });
      if (dupCheck.ok && dupCheck.value.items.length > 0) {
        return err(reputationErrors.make('IDENTITY_REVIEW_DUPLICATE'));
      }

      // V03: proof requires subject's review ticket (public requires ticket; subject_only may use openingEvidence)
      const subjectTickets = win.data.receivedTickets.filter(t => t.subjectDid === input.subjectDid);
      const openingTicket = subjectTickets.find(t => t.phase === 'opening')?.ticket ?? subjectTickets[0]?.ticket;
      const completionTicket = subjectTickets.find(t => t.phase === 'completion')?.ticket;

      if (input.audience === 'public' && !openingTicket) {
        return err(reputationErrors.make('IDENTITY_REVIEW_PROOF_INCOMPLETE'));
      }
      if (input.audience === 'subject_only' && !openingTicket && !input.openingEvidence) {
        return err(reputationErrors.make('IDENTITY_REVIEW_PROOF_INCOMPLETE'));
      }

      // V11: consent check per relay for public reviews
      const targetRelays = input.targetRelays ?? [];
      const consentedRelays: string[] = [];
      const skippedRelays: string[] = [];
      if (input.audience === 'public') {
        for (const relayId of targetRelays) {
          const granted = options.consent ? await options.consent.isGranted('federation_publish', relayId) : true;
          if (granted) consentedRelays.push(relayId);
          else skippedRelays.push(relayId);
        }
        if (targetRelays.length > 0 && consentedRelays.length === 0) {
          return err(appError('PRECONDITION_FAILED'));
        }
      }

      const authorRole = win.data.parties.find(p => p.did === authorDid)?.role ?? 'party';
      const disputeFlag = win.data.outcome === 'disputed';

      // V09: Public reviews NEVER carry contextId, completionCid, disputeCaseCid, or openingEvidence
      const proof: ReviewProof = {
        ...(openingTicket ? { ticket: openingTicket } : {}),
        ...(completionTicket ? { completionTicket } : {}),
        ...(input.audience === 'subject_only' && input.openingEvidence ? { openingEvidence: input.openingEvidence } : {}),
      };

      const statementPayload: ReviewStatementPayload = {
        contextType: input.contextType,
        pairRef,
        ...(input.audience === 'subject_only' ? { contextId: input.contextId } : {}),
        ...(input.audience === 'subject_only' && win.data.completionCid ? { completionCid: win.data.completionCid } : {}),
        authorDid,
        subjectDid: input.subjectDid,
        authorRole,
        outcome: win.data.outcome,
        disputeFlag,
        ...(input.audience === 'subject_only' && win.data.disputeCaseCid ? { disputeCaseCid: win.data.disputeCaseCid } : {}),
        audience: input.audience,
        rating: input.rating,
        ...(input.tags && input.tags.length > 0 ? { tags: [...input.tags] } : {}),
        ...(cleanComment !== undefined ? { comment: cleanComment } : {}),
        proof,
        claimedPostedAt: nowIso,
      };

      let cid: string;
      let statement: unknown;
      let signerKey: string;
      let sig: string;

      if (options.statementPublisher) {
        const pub = await options.statementPublisher.publish({
          type: REVIEW_SCHEMA,
          audience: input.audience === 'public' ? 'public' : 'participants',
          payload: statementPayload,
          ...(consentedRelays.length > 0 ? { destinationRelays: consentedRelays } : {}),
        });
        if (!pub.ok) return pub;
        cid = pub.value.cid;
        statement = pub.value.envelope;
        const envObj = pub.value.envelope as { ext?: { signerKey?: string }; sig?: string };
        signerKey = envObj.ext?.signerKey ?? 'A'.repeat(43);
        sig = envObj.sig ?? 'A'.repeat(86);
      } else {
        const signer = options.deviceSigner?.();
        if (!signer) return err(appError('FORBIDDEN'));
        const env = await signReviewEnvelope({
          authorDid,
          signerKeyPublic: signer.publicKey,
          sign: signer.sign,
          createdAt: nowIso,
          seq: 1,
          prev: null,
          payload: statementPayload,
        });
        cid = env.cid;
        statement = env;
        signerKey = signer.publicKey;
        sig = env.sig;
        for (const relayId of consentedRelays) {
          ctx.tx.sync.enqueue(relayId, env);
        }
      }

      const reviewId = ctx.ids.next();
      const saved = ctx.tx.repo(reviewRepo).put(
        reviewId,
        {
          contextType: input.contextType,
          pairRef,
          contextId: input.contextId,
          ...(win.data.completionCid ? { completionCid: win.data.completionCid } : {}),
          authorDid,
          subjectDid: input.subjectDid,
          authorRole,
          outcome: win.data.outcome,
          disputeFlag,
          ...(win.data.disputeCaseCid ? { disputeCaseCid: win.data.disputeCaseCid } : {}),
          audience: input.audience,
          rating: input.rating,
          ...(input.tags && input.tags.length > 0 ? { tags: [...input.tags] } : {}),
          ...(cleanComment !== undefined ? { comment: cleanComment } : {}),
          proof,
          claimedPostedAt: nowIso,
          firstSeenAt: nowIso,
          origin: 'own',
          cid,
          signerKey,
          sig,
          syncState: 'local_committed',
          status: 'posted',
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        { expectedRevision: 0 },
      );
      if (!saved.ok) return saved;

      recent.push(nowMs);
      authorPostHistory.set(authorDid, recent);

      ctx.emit(reviewPostedEvent, {
        aggregate: { type: 'identity.review', id: reviewId },
        revision: saved.value.revision,
        payload: {
          reviewId,
          contextType: input.contextType,
          pairRef,
          authorDid,
          subjectDid: input.subjectDid,
          rating: input.rating,
          outcome: win.data.outcome,
          origin: 'own',
        },
      });

      const recomputed = recomputeSummaryInTx(ctx, input.subjectDid);
      if (!recomputed.ok) return recomputed;

      return ok({
        reviewId,
        cid,
        pairRef,
        statement,
        syncState: 'local_committed' as const,
        skippedRelays,
      });
    },
  });

  const receiveReview = defineCommand({
    name: 'identity.review.receive',
    module: REPUTATION_MODULE,
    capability: 'identity.review.receive',
    idempotent: true,
    surface: 'vault',
    auth: 'required',
    input: z.strictObject({
      statement: z.unknown(),
      provenance: z.strictObject({
        originRelay: z.string().max(255).optional(),
        via: z.array(z.string().max(255)).max(32).default([]),
        receivedAt: timestamp(),
      }),
    }),
    async handler(ctx, input): Promise<Result<{ readonly reviewId: string; readonly status: 'posted' | 'quarantined'; readonly quarantineReason?: QuarantineReason }, AppError>> {
      const ownDid = options.localDid?.();
      const rawAuthor =
        input.statement && typeof input.statement === 'object' && 'author' in input.statement && typeof (input.statement as { author?: unknown }).author === 'string'
          ? (input.statement as { author: string }).author
          : undefined;

      // Drop blocked DIDs silently
      if (rawAuthor && ownDid && options.blockPort?.isBlockedEither(ownDid, rawAuthor)) {
        return ok({ reviewId: '', status: 'quarantined', quarantineReason: 'not_eligible' });
      }

      if (encoder.encode(JSON.stringify(input.statement)).length > MAX_REVIEW_BYTES) {
        return err(appError('VALIDATION_FAILED'));
      }

      const parsed = reviewEnvelopeSchema.safeParse(input.statement);
      if (!parsed.success) return err(appError('VALIDATION_FAILED'));
      const env = parsed.data;
      const p = env.payload;

      // V08: anti-self-rating
      if (env.author !== p.authorDid || p.authorDid === p.subjectDid) {
        return err(appError('VALIDATION_FAILED'));
      }

      // V09: public reviews must not contain contextId, completionCid, disputeCaseCid, or openingEvidence
      if (
        p.audience === 'public' &&
        (p.contextId !== undefined || p.completionCid !== undefined || p.disputeCaseCid !== undefined || p.proof.openingEvidence !== undefined)
      ) {
        return err(appError('VALIDATION_FAILED'));
      }

      // Idempotency by cid
      const repo = ctx.tx.repo(reviewRepo);
      const byCid = repo.query({ where: { cid: env.cid }, limit: 1 });
      if (byCid.ok && byCid.value.items.length > 0) {
        const hit = byCid.value.items[0]!;
        return ok({
          reviewId: hit.id,
          status: hit.data.status === 'posted' ? 'posted' : 'quarantined',
          ...(hit.data.quarantineReason ? { quarantineReason: hit.data.quarantineReason } : {}),
        });
      }

      // V05: duplicate (authorDid, pairRef)
      const dup = repo.query({ where: { authorPair: `${p.authorDid}|${p.pairRef}` }, limit: 1 });
      if (dup.ok && dup.value.items.length > 0) {
        return err(reputationErrors.make('IDENTITY_REVIEW_DUPLICATE'));
      }

      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      let quarantineReason: QuarantineReason | undefined;

      // V02: verify envelope signature & signer key status at receipt
      try {
        const pub = decodeBase64url(env.ext.signerKey, 32);
        const { sig, ...withCid } = env;
        const cidOk = envelopeCid(env) === env.cid;
        const sigOk = pub.length === 32 && cidOk && ed25519VerifyStrict(decodeBase64url(sig, 64), encoder.encode(jcs(withCid)), pub);
        if (!sigOk) quarantineReason = 'signature_invalid';
      } catch {
        quarantineReason = 'signature_invalid';
      }

      if (!quarantineReason && options.keyStatus) {
        const active = await options.keyStatus.isActive(env.author, env.ext.signerKey, nowIso);
        if (!active) quarantineReason = 'signer_revoked';
      }

      // V03 & V04: verify subject-signed review ticket naming authorDid as holder for pairRef
      if (!quarantineReason) {
        const ticket = p.proof.ticket;
        if (!ticket) {
          if (p.audience === 'public' || !p.proof.openingEvidence) {
            quarantineReason = 'proof_incomplete';
          }
        } else {
          const verifiedTicket = await verifyReviewTicketEnvelope(ticket, {
            ...(options.keyStatus ? { keyStatus: options.keyStatus } : {}),
            nowIso,
          });
          if (!verifiedTicket.ok) {
            quarantineReason = 'proof_incomplete';
          } else if (
            verifiedTicket.value.payload.issuer !== p.subjectDid ||
            verifiedTicket.value.payload.holder !== p.authorDid ||
            verifiedTicket.value.payload.pairRef !== p.pairRef ||
            verifiedTicket.value.payload.contextType !== p.contextType
          ) {
            quarantineReason = 'proof_incomplete';
          } else {
            // V06: claimedPostedAt within 30 days + 2 days skew after ticket claimedAt
            const postedMs = Date.parse(p.claimedPostedAt);
            const ticketMs = Date.parse(verifiedTicket.value.payload.claimedAt);
            if (postedMs - ticketMs > REVIEW_WINDOW_MS + REVIEW_SKEW_MS) {
              quarantineReason = 'outside_window';
            }
          }
        }
      }

      const status: 'posted' | 'quarantined' = quarantineReason ? 'quarantined' : 'posted';
      const reviewId = ctx.ids.next();
      const saved = repo.put(
        reviewId,
        {
          contextType: p.contextType,
          pairRef: p.pairRef,
          ...(p.contextId ? { contextId: p.contextId } : {}),
          ...(p.completionCid ? { completionCid: p.completionCid } : {}),
          authorDid: p.authorDid,
          subjectDid: p.subjectDid,
          authorRole: p.authorRole,
          outcome: p.outcome,
          disputeFlag: p.disputeFlag,
          ...(p.disputeCaseCid ? { disputeCaseCid: p.disputeCaseCid } : {}),
          audience: p.audience,
          rating: p.rating,
          ...(p.tags ? { tags: p.tags } : {}),
          ...(p.comment !== undefined ? { comment: p.comment } : {}),
          proof: p.proof,
          claimedPostedAt: p.claimedPostedAt,
          firstSeenAt: nowIso,
          origin: 'received',
          provenance: {
            ...(input.provenance.originRelay ? { originRelay: input.provenance.originRelay } : {}),
            via: [...input.provenance.via],
            receivedAt: input.provenance.receivedAt,
            verifiedAt: nowIso,
          },
          cid: env.cid,
          signerKey: env.ext.signerKey,
          sig: env.sig,
          status,
          ...(quarantineReason ? { quarantineReason } : {}),
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        { expectedRevision: 0 },
      );
      if (!saved.ok) return saved;

      if (status === 'posted') {
        ctx.emit(reviewPostedEvent, {
          aggregate: { type: 'identity.review', id: reviewId },
          revision: saved.value.revision,
          federated: { author: env.author, sig: env.sig },
          payload: {
            reviewId,
            contextType: p.contextType,
            pairRef: p.pairRef,
            authorDid: p.authorDid,
            subjectDid: p.subjectDid,
            rating: p.rating,
            outcome: p.outcome,
            origin: 'received',
          },
        });
        const recomputed = recomputeSummaryInTx(ctx, p.subjectDid);
        if (!recomputed.ok) return recomputed;
      }

      return ok({
        reviewId,
        status,
        ...(quarantineReason ? { quarantineReason } : {}),
      });
    },
  });

  const receiveReviewTicket = defineCommand({
    name: 'identity.review_ticket.receive',
    module: REPUTATION_MODULE,
    capability: 'identity.review_ticket.receive',
    idempotent: true,
    surface: 'vault',
    auth: 'required',
    input: z.strictObject({
      ticket: z.unknown(),
      provenance: z.strictObject({
        originRelay: z.string().max(255).optional(),
        receivedAt: timestamp(),
      }),
    }),
    async handler(ctx, input): Promise<Result<{ readonly windowId: string; readonly phase: 'opening' | 'completion'; readonly status: 'stored' | 'quarantined' }, AppError>> {
      const nowIso = ctx.clock.iso();
      const verified = await verifyReviewTicketEnvelope(input.ticket, {
        ...(options.keyStatus ? { keyStatus: options.keyStatus } : {}),
        nowIso,
      });
      if (!verified.ok) return verified;
      const ticket = verified.value;
      const ownDid = options.localDid?.();

      // Silent drop for blocked issuers
      if (ownDid && options.blockPort?.isBlockedEither(ownDid, ticket.payload.issuer)) {
        return ok({ windowId: '', phase: ticket.payload.phase, status: 'quarantined' });
      }
      if (ownDid && ticket.payload.holder !== ownDid) {
        return err(reputationErrors.make('IDENTITY_REVIEW_NOT_ELIGIBLE'));
      }

      // Find matching pending/open window for pairRef
      const windows = listAll(ctx.tx.repo(reviewWindowRepo));
      const match = windows.find(
        w =>
          w.data.contextType === ticket.payload.contextType &&
          (w.data.status === 'pending' || w.data.status === 'open') &&
          pairRefOf(w.data.contextCid, ticket.payload.holder, ticket.payload.issuer) === ticket.payload.pairRef &&
          w.data.pairs.some(([a, s]) => a === ticket.payload.holder && s === ticket.payload.issuer),
      );
      if (!match) {
        return ok({ windowId: '', phase: ticket.payload.phase, status: 'quarantined' });
      }

      if (match.data.receivedTickets.some(t => t.ticketCid === ticket.cid)) {
        return ok({ windowId: match.id, phase: ticket.payload.phase, status: 'stored' });
      }

      const saved = ctx.tx.repo(reviewWindowRepo).put(
        match.id,
        {
          ...match.data,
          receivedTickets: [
            ...match.data.receivedTickets,
            {
              subjectDid: ticket.payload.issuer,
              ticketCid: ticket.cid,
              phase: ticket.payload.phase,
              ticket,
            },
          ],
          updatedAt: nowIso,
        },
        { expectedRevision: match.revision },
      );
      if (!saved.ok) return saved;
      return ok({ windowId: match.id, phase: ticket.payload.phase, status: 'stored' });
    },
  });

  const withdrawReview = defineCommand({
    name: 'identity.review.withdraw',
    module: REPUTATION_MODULE,
    capability: 'identity.review.withdraw',
    idempotent: true,
    surface: 'vault',
    auth: 'required',
    deliveryEligible: true,
    input: z.strictObject({
      reviewId: uuidv7String(),
      expectedRevision: z.int().min(1),
    }),
    async handler(ctx, input) {
      if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
      const ownDid = options.localDid?.() ?? ctx.actor.id;
      const repo = ctx.tx.repo(reviewRepo);
      const rec = repo.get(input.reviewId);
      if (!rec || rec.data.authorDid !== ownDid) return err(appError('NOT_FOUND'));
      if (rec.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: rec.revision } }));
      }
      if (rec.data.status === 'withdrawn') {
        return err(appError('CONFLICT_STATE'));
      }

      const nowIso = ctx.clock.iso();
      let tombstone: unknown;
      if (options.statementPublisher) {
        const res = await options.statementPublisher.issueTombstone({
          targetCid: rec.data.cid,
          reason: 'withdrawn',
          audience: rec.data.audience === 'public' ? 'public' : 'participants',
          sourceRecordId: rec.id,
        });
        if (!res.ok) return res;
        tombstone = res.value.envelope;
      } else {
        const signer = options.deviceSigner?.();
        if (!signer) return err(appError('FORBIDDEN'));
        tombstone = await signTombstoneEnvelope({
          authorDid: ownDid,
          signerKeyPublic: signer.publicKey,
          sign: signer.sign,
          createdAt: nowIso,
          seq: 2,
          prev: rec.data.cid,
          targetCid: rec.data.cid,
          reason: 'withdrawn',
        });
      }

      const parsedTomb = tombstoneEnvelopeSchema.safeParse(tombstone);
      const { comment: _c, tags: _t, ...rest } = rec.data;
      const saved = repo.put(
        rec.id,
        {
          ...rest,
          status: 'withdrawn',
          ...(parsedTomb.success ? { tombstone: parsedTomb.data } : {}),
          updatedAt: nowIso,
        },
        { expectedRevision: input.expectedRevision },
      );
      if (!saved.ok) return saved;

      const recomputed = recomputeSummaryInTx(ctx, rec.data.subjectDid);
      if (!recomputed.ok) return recomputed;

      return ok({
        reviewId: rec.id,
        revision: saved.value.revision,
        tombstone,
      });
    },
  });

  const hideReview = defineCommand({
    name: 'identity.review.hide',
    module: REPUTATION_MODULE,
    capability: 'identity.review.hide_local',
    idempotent: true,
    surface: 'vault',
    auth: 'required',
    input: z.strictObject({
      reviewId: uuidv7String(),
      hidden: z.boolean(),
      expectedRevision: z.int().min(1),
    }),
    handler(ctx, input) {
      const repo = ctx.tx.repo(reviewRepo);
      const rec = repo.get(input.reviewId);
      if (!rec) return err(appError('NOT_FOUND'));
      if (rec.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: rec.revision } }));
      }
      if (rec.data.status !== 'posted' && rec.data.status !== 'hidden') {
        return err(appError('CONFLICT_STATE'));
      }
      const nextStatus = input.hidden ? ('hidden' as const) : ('posted' as const);
      const saved = repo.put(
        rec.id,
        { ...rec.data, status: nextStatus, updatedAt: ctx.clock.iso() },
        { expectedRevision: input.expectedRevision },
      );
      if (!saved.ok) return saved;

      const recomputed = recomputeSummaryInTx(ctx, rec.data.subjectDid);
      if (!recomputed.ok) return recomputed;

      return ok({ reviewId: rec.id, revision: saved.value.revision });
    },
  });

  const getReputation = defineQuery({
    name: 'identity.reputation.get',
    module: REPUTATION_MODULE,
    capability: 'identity.reputation_summary.read',
    surface: 'vault',
    auth: 'required',
    input: z.strictObject({
      subjectDid: decodableDid(),
    }),
    handler(ctx, input) {
      const found = ctx.tx.repo(reputationSummaryRepo).query({ where: { subjectDid: input.subjectDid }, limit: 1 });
      if (!found.ok || found.value.items.length === 0) {
        return err(appError('NOT_FOUND'));
      }
      const rec = found.value.items[0]!;
      return ok({
        summary: { id: rec.id, revision: rec.revision, ...rec.data },
        note: 'based on reviews seen by this device' as const,
      });
    },
  });

  const listReviewsForSubject = defineQuery({
    name: 'identity.review.list_for_subject',
    module: REPUTATION_MODULE,
    capability: 'identity.review.read',
    surface: 'vault',
    auth: 'required',
    input: z.strictObject({
      subjectDid: decodableDid(),
      status: z.enum(['posted', 'hidden']).optional(),
      outcome: z.enum(REVIEW_OUTCOMES).optional(),
      cursor: z.string().max(256).optional(),
      limit: z.int().min(1).max(50).optional(),
    }),
    handler(ctx, input) {
      const status = input.status ?? 'posted';
      const page = ctx.tx.repo(reviewRepo).query({
        where: { subjectStatus: `${input.subjectDid}|${status}` },
        limit: input.limit ?? 50,
        ...(input.cursor ? { cursor: input.cursor } : {}),
      });
      if (!page.ok) return page;
      const items = page.value.items
        .filter(r => !input.outcome || r.data.outcome === input.outcome)
        .map(r => ({ id: r.id, revision: r.revision, ...r.data }));
      return ok({
        items,
        ...(page.value.nextCursor ? { nextCursor: page.value.nextCursor } : {}),
      });
    },
  });

  const listEligibleReviews = defineQuery({
    name: 'identity.review.list_eligible',
    module: REPUTATION_MODULE,
    capability: 'identity.review_window.read_own',
    surface: 'vault',
    auth: 'required',
    input: z.strictObject({
      cursor: z.string().max(256).optional(),
      limit: z.int().min(1).max(50).optional(),
    }),
    handler(ctx, input) {
      const nowMs = ctx.clock.now();
      const limit = input.limit ?? 50;
      const windows = listAll(ctx.tx.repo(reviewWindowRepo)).filter(
        w => w.data.status === 'open' && w.data.closesAt !== undefined && nowMs < Date.parse(w.data.closesAt),
      );
      const items: Array<{
        readonly windowId: string;
        readonly contextType: ReviewContextType;
        readonly contextId: string;
        readonly subjectDid: string;
        readonly outcome: ReviewOutcome;
        readonly publicAllowed: boolean;
        readonly closesAt: string;
      }> = [];

      for (const w of windows) {
        if (!w.data.outcome || !w.data.closesAt) continue;
        for (const [authorDid, subjectDid] of w.data.pairs) {
          const pairRef = pairRefOf(w.data.contextCid, authorDid, subjectDid);
          const already = ctx.tx.repo(reviewRepo).query({ where: { authorPair: `${authorDid}|${pairRef}` }, limit: 1 });
          if (already.ok && already.value.items.length > 0) continue;
          const hasTicket = w.data.receivedTickets.some(t => t.subjectDid === subjectDid);
          items.push({
            windowId: w.id,
            contextType: w.data.contextType,
            contextId: w.data.contextId,
            subjectDid,
            outcome: w.data.outcome,
            publicAllowed: hasTicket,
            closesAt: w.data.closesAt,
          });
        }
      }
      return ok({ items: items.slice(0, limit) });
    },
  });

  /** Applies a tombstone to a review: only author-authored tombstone withdraws it; relay tombstone updates provenance. */
  function applyReviewTombstone(
    ctx: Pick<CommandContext, 'tx' | 'clock' | 'ids' | 'emit'>,
    params: { readonly targetCid: string; readonly tombstoneAuthorDid: string; readonly originRelay?: string },
  ): Result<{ readonly withdrawn: boolean }, AppError> {
    const repo = ctx.tx.repo(reviewRepo);
    const found = repo.query({ where: { cid: params.targetCid }, limit: 1 });
    if (!found.ok || found.value.items.length === 0) return ok({ withdrawn: false });
    const rec = found.value.items[0]!;
    const nowIso = ctx.clock.iso();

    if (params.tombstoneAuthorDid === rec.data.authorDid) {
      const { comment: _c, tags: _t, ...rest } = rec.data;
      const saved = repo.put(
        rec.id,
        { ...rest, status: 'withdrawn', updatedAt: nowIso },
        { expectedRevision: rec.revision },
      );
      if (!saved.ok) return saved;
      const recomputed = recomputeSummaryInTx(ctx, rec.data.subjectDid);
      return recomputed.ok ? ok({ withdrawn: true }) : recomputed;
    }

    if (params.originRelay && rec.data.provenance) {
      const notServed = new Set(rec.data.provenance.notServedBy ?? []);
      notServed.add(params.originRelay);
      const saved = repo.put(
        rec.id,
        {
          ...rec.data,
          provenance: {
            ...rec.data.provenance,
            via: rec.data.provenance.via.filter(v => v !== params.originRelay),
            notServedBy: [...notServed],
          },
          updatedAt: nowIso,
        },
        { expectedRevision: rec.revision },
      );
      if (!saved.ok) return saved;
      const recomputed = recomputeSummaryInTx(ctx, rec.data.subjectDid);
      return recomputed.ok ? ok({ withdrawn: false }) : recomputed;
    }

    return ok({ withdrawn: false });
  }

  return {
    postReview,
    receiveReview,
    receiveReviewTicket,
    withdrawReview,
    hideReview,
    getReputation,
    listReviewsForSubject,
    listEligibleReviews,
    recomputeSummaryInTx,
    applyReviewTombstone,
    all: [
      postReview,
      receiveReview,
      receiveReviewTicket,
      withdrawReview,
      hideReview,
      getReputation,
      listReviewsForSubject,
      listEligibleReviews,
    ] as const,
  };
}
