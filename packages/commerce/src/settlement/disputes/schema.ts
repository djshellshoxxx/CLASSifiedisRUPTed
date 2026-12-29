import { defineErrors, defineEvent, defineRepo, timestamp, uuidv7, z } from '@classrup/kernel';
import { classification } from '@classrup/privacy';
import { encodeBase64url, jcs, sha256 } from '@classrup/security';
import {
  cleanPlainText,
  codePointLen,
  moneyWireSchema,
  UUID_ANY_RE,
} from '../../payments/noncustodial/index.ts';

export const DISPUTES_MODULE = 'F09.S02.M02' as const;
export const DISPUTE_SCHEMA = 'classrup.commerce.dispute/v1' as const;
export const DISPUTE_EVIDENCE_SCHEMA = 'classrup.commerce.dispute_evidence/v1' as const;
export const DISPUTE_RESPONSE_SCHEMA = 'classrup.commerce.dispute_response/v1' as const;
export const DISPUTE_MEDIATOR_SCHEMA = 'classrup.commerce.dispute_mediator/v1' as const;
export const DISPUTE_MEDIATOR_ACCEPT_SCHEMA = 'classrup.commerce.dispute_mediator_accept/v1' as const;
export const DISPUTE_OUTCOME_SCHEMA = 'classrup.commerce.dispute_outcome/v1' as const;
export const DISPUTE_OUTCOME_ACCEPT_SCHEMA = 'classrup.commerce.dispute_outcome_accept/v1' as const;
export const DISPUTE_WITHDRAW_SCHEMA = 'classrup.commerce.dispute_withdraw/v1' as const;
export const DISPUTE_EXPORT_SECTION = 'commerce.disputes' as const;
export const DISPUTE_SIGN_CONTEXT = 'classrup/dispute/v1' as const;

export const MAX_EVIDENCE_PER_PARTY = 20;
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
export const MAX_CASE_EVIDENCE_BYTES = 50 * 1024 * 1024;
export const MAX_DESCRIPTION_CODE_POINTS = 1000;
export const MAX_CAPTION_CODE_POINTS = 280;
export const MAX_OUTCOME_ROUNDS = 3;
export const MAX_CASES_PER_DAY = 5;
export const MAX_EVIDENCE_PER_HOUR_PER_PARTY = 20;
export const MAX_DISPUTE_INGEST_PER_HOUR_PER_PARTY = 20;
export const DISPUTE_MAX_QUARANTINE_ENTRIES = 500;
export const DISPUTE_MAX_QUARANTINE_BYTES = 5 * 1024 * 1024;

export const RESPONSE_WINDOW_MS = 7 * 86_400_000;
export const EVIDENCE_WINDOW_MS = 14 * 86_400_000;
export const PROPOSAL_WINDOW_MS = 7 * 86_400_000;
export const LAPSE_WINDOW_MS = 30 * 86_400_000;
export const DISPUTE_RET_EVIDENCE_MS = 730 * 86_400_000;

export const disputesErrors = defineErrors({
  COMMERCE_DISPUTE_CONTEXT_INVALID: { status: 422, retryable: false },
  COMMERCE_DISPUTE_DUPLICATE: { status: 409, retryable: false },
  COMMERCE_DISPUTE_EVIDENCE_LIMIT: { status: 413, retryable: false },
  COMMERCE_DISPUTE_MEDIATOR_UNAVAILABLE: { status: 409, retryable: false },
  COMMERCE_DISPUTE_OUTCOME_INVALID: { status: 422, retryable: false },
  COMMERCE_DISPUTE_FORK: { status: 409, retryable: false },
  COMMERCE_DISPUTE_STATEMENT_INVALID: { status: 422, retryable: false },
  COMMERCE_DISPUTE_MEDIATOR_UNVERIFIED: { status: 409, retryable: false },
});

const CID_RE = /^sha256-[A-Za-z0-9_-]{43}$/;
const REF_CID_RE = /^(?:blob:)?sha256-[A-Za-z0-9_-]{43}$/;

export const disputeContextRefSchema = z.strictObject({
  type: z.string().min(1).max(64),
  id: z.string().regex(UUID_ANY_RE),
});
export type DisputeContextRef = z.output<typeof disputeContextRefSchema>;

export const disputePartySchema = z.strictObject({
  did: z.string().min(1).max(256),
  role: z.string().min(1).max(64),
});
export type DisputeParty = z.output<typeof disputePartySchema>;

export const disputeReasonSchema = z.enum([
  'not_received',
  'not_as_described',
  'payment_not_acknowledged',
  'no_show',
  'damage',
  'other',
]);
export type DisputeReason = z.output<typeof disputeReasonSchema>;

export const disputeStatusSchema = z.enum([
  'opened',
  'evidence',
  'mediation',
  'outcome_proposed',
  'resolved',
  'withdrawn',
]);
export type DisputeStatus = z.output<typeof disputeStatusSchema>;

export const disputeOutcomeTypeSchema = z.enum([
  'no_fault_close',
  'refund_claimed',
  'return_agreed',
  'enforcement_referral',
]);
export type DisputeOutcomeType = z.output<typeof disputeOutcomeTypeSchema>;

export const disputeResolutionSchema = z.enum([
  'no_fault_close',
  'refund_claimed',
  'return_agreed',
  'enforcement_referral',
  'lapsed',
]);
export type DisputeResolution = z.output<typeof disputeResolutionSchema>;

export const disputeDispositionKindSchema = z.enum(['continue', 'settled', 'cancelled', 'waived']);
export type DisputeDispositionKind = z.output<typeof disputeDispositionKindSchema>;

export const DEFAULT_DEAL_DISPOSITION: Readonly<Record<DisputeResolution, DisputeDispositionKind>> = Object.freeze({
  no_fault_close: 'continue',
  refund_claimed: 'settled',
  return_agreed: 'cancelled',
  enforcement_referral: 'continue',
  lapsed: 'continue',
});

export const ALLOWED_DISPUTE_TRANSITIONS: Readonly<Record<DisputeStatus, readonly DisputeStatus[]>> = Object.freeze({
  opened: ['evidence', 'mediation', 'resolved', 'withdrawn'],
  evidence: ['mediation', 'outcome_proposed', 'resolved', 'withdrawn'],
  mediation: ['outcome_proposed', 'resolved', 'withdrawn'],
  outcome_proposed: ['resolved', 'evidence', 'withdrawn'],
  resolved: [],
  withdrawn: [],
});

export function canTransitionDispute(from: DisputeStatus, to: DisputeStatus): boolean {
  return ALLOWED_DISPUTE_TRANSITIONS[from].includes(to);
}

export const disputeServiceScopeSchema = z.strictObject({
  scope: z.string().min(1).max(64),
  scopeKey: z.string().min(1).max(200),
  milestoneId: z.string().regex(UUID_ANY_RE).optional(),
});
export type DisputeServiceScope = z.output<typeof disputeServiceScopeSchema>;

export const disputeEvidenceKindSchema = z.enum([
  'message',
  'attachment',
  'receipt',
  'claim',
  'statement',
  'note',
]);

export const disputeEvidenceItemSchema = z.strictObject({
  id: z.string().min(1).max(128),
  authorId: z.string().min(1).max(256),
  kind: disputeEvidenceKindSchema,
  refCid: z.string().regex(REF_CID_RE),
  sha256: z.string().regex(CID_RE).optional(),
  sizeBytes: z.int().min(0).optional(),
  stripped: z.boolean(),
  caption: z
    .string().max(4096)
    .refine((s) => codePointLen(s) <= MAX_CAPTION_CODE_POINTS, { message: 'CAPTION_TOO_LONG' })
    .refine((s) => cleanPlainText(s), { message: 'CAPTION_INVALID' })
    .optional(),
  sharedWithMediator: z.boolean(),
});
export type DisputeEvidenceItem = z.output<typeof disputeEvidenceItemSchema>;

export const disputeMediatorDirectoryEntrySchema = z.strictObject({
  mediatorDid: z.string().min(1).max(256),
  relayId: z.string().min(1).max(128),
  policyUrl: z.string().min(1).max(512),
  validUntil: timestamp(),
  relaySig: z.string().min(1).max(512),
});
export type DisputeMediatorDirectoryEntry = z.output<typeof disputeMediatorDirectoryEntrySchema>;

export const disputeMediatorDirectoryListingSchema = z.strictObject({
  mediatorDid: z.string().min(1).max(256),
  relayId: z.string().min(1).max(128),
  displayName: z.string().min(1).max(120),
  languages: z.array(z.string().min(1).max(32)).max(20),
  policyUrl: z.string().min(1).max(512),
  validUntil: timestamp(),
  relaySig: z.string().min(1).max(512),
});
export type DisputeMediatorDirectoryListing = z.output<typeof disputeMediatorDirectoryListingSchema>;

export const disputeMediatorSchema = z.strictObject({
  did: z.string().min(1).max(256),
  relayId: z.string().min(1).max(128),
  directoryEntry: disputeMediatorDirectoryEntrySchema.optional(),
  trust: z.enum(['relay_verified', 'self_declared']),
  acceptedBy: z.array(z.string().min(1).max(256)).max(20),
  status: z.enum(['proposed', 'active', 'unavailable']),
});
export type DisputeMediator = z.output<typeof disputeMediatorSchema>;

export const disputeDispositionSchema = z.strictObject({
  kind: disputeDispositionKindSchema,
  favouredDid: z.string().min(1).max(256).optional(),
  agreedAmount: moneyWireSchema.optional(),
});
export type DisputeDisposition = z.output<typeof disputeDispositionSchema>;

export const disputeOutcomeSchema = z.strictObject({
  type: disputeOutcomeTypeSchema,
  proposedBy: z.string().min(1).max(256),
  advisoryRefund: moneyWireSchema.optional(),
  disposition: disputeDispositionSchema.optional(),
  note: z
    .string().max(4096)
    .refine((s) => codePointLen(s) <= 500, { message: 'NOTE_TOO_LONG' })
    .refine((s) => cleanPlainText(s), { message: 'NOTE_INVALID' })
    .optional(),
  acceptedBy: z.array(z.string().min(1).max(256)).max(21),
  rejectedBy: z.array(z.string().min(1).max(256)).max(21),
  outcomeCid: z.string().regex(CID_RE),
});
export type DisputeOutcome = z.output<typeof disputeOutcomeSchema>;

export const disputeDeadlinesSchema = z.strictObject({
  responseBy: timestamp(),
  evidenceBy: timestamp(),
  proposalBy: timestamp(),
  lapseAt: timestamp(),
});
export type DisputeDeadlines = z.output<typeof disputeDeadlinesSchema>;

export const disputeSecurityEnvelopeSchema = z.strictObject({
  v: z.literal(1),
  ctx: z.string().min(1).max(128),
  kid: z.string().min(1).max(256),
  alg: z.literal('ed25519'),
  signedAt: timestamp(),
  payloadHash: z.string().regex(CID_RE),
  payload: z.unknown().optional(),
  sig: z.string().min(1).max(256),
});
export type DisputeSecurityEnvelope = z.output<typeof disputeSecurityEnvelopeSchema>;

export const disputeResponseRecordSchema = z.strictObject({
  respondentId: z.string().min(1).max(256),
  response: z.enum(['accept_facts', 'contest', 'partial']),
  description: z
    .string().max(4096)
    .min(1)
    .refine((s) => codePointLen(s) <= MAX_DESCRIPTION_CODE_POINTS, { message: 'DESCRIPTION_TOO_LONG' })
    .refine((s) => cleanPlainText(s), { message: 'DESCRIPTION_INVALID' }),
  respondedAt: timestamp(),
});
export type DisputeResponseRecord = z.output<typeof disputeResponseRecordSchema>;

export const disputeCaseSchema = z.strictObject({
  id: z.string().regex(UUID_ANY_RE),
  vaultId: uuidv7(),
  contextRef: disputeContextRefSchema,
  contextCid: z.string().regex(CID_RE),
  parties: z.array(disputePartySchema).min(2).max(20),
  openerId: z.string().min(1).max(256),
  respondentIds: z.array(z.string().min(1).max(256)).min(1).max(19),
  reason: disputeReasonSchema,
  serviceScope: disputeServiceScopeSchema.optional(),
  idempotencyRef: z.string().min(1).max(64).optional(),
  description: z
    .string().max(4096)
    .min(1)
    .refine((s) => codePointLen(s) <= MAX_DESCRIPTION_CODE_POINTS, { message: 'DESCRIPTION_TOO_LONG' })
    .refine((s) => cleanPlainText(s), { message: 'DESCRIPTION_INVALID' }),
  responses: z.array(disputeResponseRecordSchema).max(19).optional(),
  evidence: z.array(disputeEvidenceItemSchema).max(400),
  mediator: disputeMediatorSchema.optional(),
  outcome: disputeOutcomeSchema.optional(),
  round: z.int().min(1).max(MAX_OUTCOME_ROUNDS + 1),
  noResponseReceivedHere: z.boolean(),
  hiddenFromBlocked: z.int().min(0),
  status: disputeStatusSchema,
  resolution: disputeResolutionSchema.optional(),
  deadlines: disputeDeadlinesSchema,
  caseCid: z.string().regex(CID_RE),
  forkDetected: z.boolean(),
  peerSync: z.record(z.string().max(512), z.enum(['local_committed', 'prepared', 'transport_acknowledged', 'peer_accepted'])),
  revision: z.int().min(1),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type DisputeCase = z.output<typeof disputeCaseSchema>;

export const disputeCaseRepo = defineRepo({
  type: 'commerce.dispute_case',
  schema: disputeCaseSchema,
  indexes: {
    opener: (c) => c.openerId,
    context: (c) => `${c.contextRef.type}:${c.contextRef.id}`,
    idem: (c) => c.idempotencyRef ?? '',
    status: (c) => c.status,
  },
});

const ENCODER = new TextEncoder();

export function computeDisputeCid(payload: unknown): string {
  const digest = sha256(ENCODER.encode(jcs(payload)));
  return `sha256-${encodeBase64url(digest)}`;
}

/** Deterministic UUID-shaped case ID from sha256(contextRef + openerId + openedSeq) so mirrors converge. */
export function deriveDisputeCaseId(contextRef: DisputeContextRef, openerId: string, openedSeq: number): string {
  const digest = sha256(ENCODER.encode(jcs({ contextRef, openerId, openedSeq })));
  const b = Uint8Array.from(digest.slice(0, 16));
  b[6] = (b[6]! & 0x0f) | 0x80; // UUIDv8
  b[8] = (b[8]! & 0x3f) | 0x80; // RFC 4122 variant
  const hex = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export const disputeOpenedEvent = defineEvent(
  'commerce.dispute.opened',
  1,
  'P2',
  z.strictObject({
    caseId: z.string().regex(UUID_ANY_RE),
    caseCid: z.string().regex(CID_RE),
    contextRef: disputeContextRefSchema,
    contextCid: z.string().regex(CID_RE),
    openerId: z.string().max(512),
    respondentIds: z.array(z.string().max(512)).max(100),
    parties: z.array(disputePartySchema).max(100),
    reason: disputeReasonSchema,
    serviceScope: disputeServiceScopeSchema.optional(),
    idempotencyRef: z.string().max(512).optional(),
  }),
);

export const disputeRespondedEvent = defineEvent(
  'commerce.dispute.responded',
  1,
  'P2',
  z.strictObject({
    caseId: z.string().regex(UUID_ANY_RE),
    contextRef: disputeContextRefSchema,
    respondentId: z.string().max(512),
    response: z.enum(['accept_facts', 'contest', 'partial']),
    openerId: z.string().max(512),
    respondentIds: z.array(z.string().max(512)).max(100),
    parties: z.array(disputePartySchema).max(100),
  }),
);

export const disputeEvidenceAddedEvent = defineEvent(
  'commerce.dispute.evidence_added',
  1,
  'P2',
  z.strictObject({
    caseId: z.string().regex(UUID_ANY_RE),
    contextRef: disputeContextRefSchema,
    evidenceId: z.string().max(512),
    authorId: z.string().max(512),
    kind: disputeEvidenceKindSchema,
    openerId: z.string().max(512),
    respondentIds: z.array(z.string().max(512)).max(100),
    parties: z.array(disputePartySchema).max(100),
  }),
);

export const disputeOutcomeProposedEvent = defineEvent(
  'commerce.dispute.outcome_proposed',
  1,
  'P2',
  z.strictObject({
    caseId: z.string().regex(UUID_ANY_RE),
    contextRef: disputeContextRefSchema,
    openerId: z.string().max(512),
    respondentIds: z.array(z.string().max(512)).max(100),
    parties: z.array(disputePartySchema).max(100),
    outcomeType: disputeOutcomeTypeSchema,
    disposition: disputeDispositionSchema.optional(),
    proposedBy: z.string().max(512),
    round: z.int().min(1),
    proposalBy: timestamp(),
  }),
);

export const disputeResolvedEvent = defineEvent(
  'commerce.dispute.resolved',
  1,
  'P2',
  z.strictObject({
    caseId: z.string().regex(UUID_ANY_RE),
    caseCid: z.string().regex(CID_RE),
    contextRef: disputeContextRefSchema,
    contextCid: z.string().regex(CID_RE),
    openerId: z.string().max(512),
    respondentIds: z.array(z.string().max(512)).max(100),
    parties: z.array(disputePartySchema).max(100),
    resolution: disputeResolutionSchema,
    outcomeType: disputeOutcomeTypeSchema.optional(),
    advisoryRefund: moneyWireSchema.optional(),
    disposition: disputeDispositionSchema.optional(),
    acceptedBy: z.array(z.string().max(512)).max(100),
    outcomeCid: z.string().regex(CID_RE).optional(),
  }),
);

export const disputeWithdrawnEvent = defineEvent(
  'commerce.dispute.withdrawn',
  1,
  'P2',
  z.strictObject({
    caseId: z.string().regex(UUID_ANY_RE),
    caseCid: z.string().regex(CID_RE),
    contextRef: disputeContextRefSchema,
    openerId: z.string().max(512),
    respondentIds: z.array(z.string().max(512)).max(100),
    parties: z.array(disputePartySchema).max(100),
  }),
);

export const paymentDisputedView = defineEvent(
  'commerce.payment.disputed',
  1,
  'P2',
  z.object({ claimId: z.string().max(512).optional(), dealId: z.string().max(512).optional() }),
);

export const servicesDisputeOpenedView = defineEvent(
  'services.dispute.opened',
  1,
  'P2',
  z.object({ bookingId: z.string().max(512).optional(), origin: z.string().max(4096).optional() }),
);

export const disputeDeletionCompletedView = defineEvent(
  'privacy.deletion.completed',
  1,
  'P1',
  z.object({ requestId: z.string().max(512), did: z.string().max(512).optional(), pseudonym: z.string().max(512).optional() }),
);

export const DISPUTE_CLASSIFICATION_MAP: Parameters<typeof classification.registerClassification>[0] = Object.freeze({
  schema: DISPUTE_SCHEMA,
  fields: {
    id: { class: 'P0' },
    vaultId: { class: 'P0' },
    'contextRef.type': { class: 'P0' },
    'contextRef.id': { class: 'P1' },
    contextCid: { class: 'P2' },
    'parties[].did': { class: 'P2' },
    'parties[].role': { class: 'P1' },
    openerId: { class: 'P2' },
    'respondentIds[]': { class: 'P2' },
    reason: { class: 'P1' },
    'serviceScope.scope': { class: 'P1' },
    'serviceScope.scopeKey': { class: 'P1' },
    'serviceScope.milestoneId': { class: 'P1' },
    idempotencyRef: { class: 'P1' },
    description: { class: 'P2' },
    'responses[].respondentId': { class: 'P2' },
    'responses[].response': { class: 'P1' },
    'responses[].description': { class: 'P2' },
    'responses[].respondedAt': { class: 'P1' },
    'evidence[].id': { class: 'P0' },
    'evidence[].authorId': { class: 'P2' },
    'evidence[].kind': { class: 'P0' },
    'evidence[].refCid': { class: 'P2' },
    'evidence[].sha256': { class: 'P2' },
    'evidence[].sizeBytes': { class: 'P0' },
    'evidence[].stripped': { class: 'P0' },
    'evidence[].caption': { class: 'P2' },
    'evidence[].sharedWithMediator': { class: 'P0' },
    'mediator.did': { class: 'P2' },
    'mediator.relayId': { class: 'P0' },
    'mediator.directoryEntry.mediatorDid': { class: 'P2' },
    'mediator.directoryEntry.relayId': { class: 'P0' },
    'mediator.directoryEntry.policyUrl': { class: 'P0' },
    'mediator.directoryEntry.validUntil': { class: 'P0' },
    'mediator.directoryEntry.relaySig': { class: 'P2' },
    'mediator.trust': { class: 'P0' },
    'mediator.acceptedBy[]': { class: 'P2' },
    'mediator.status': { class: 'P0' },
    'outcome.type': { class: 'P1' },
    'outcome.proposedBy': { class: 'P2' },
    'outcome.advisoryRefund.amount': { class: 'P2' },
    'outcome.advisoryRefund.currency': { class: 'P0' },
    'outcome.disposition.kind': { class: 'P1' },
    'outcome.disposition.favouredDid': { class: 'P2' },
    'outcome.disposition.agreedAmount.amount': { class: 'P2' },
    'outcome.disposition.agreedAmount.currency': { class: 'P0' },
    'outcome.note': { class: 'P2' },
    'outcome.acceptedBy[]': { class: 'P2' },
    'outcome.rejectedBy[]': { class: 'P2' },
    'outcome.outcomeCid': { class: 'P2' },
    round: { class: 'P0' },
    noResponseReceivedHere: { class: 'P0' },
    hiddenFromBlocked: { class: 'P0' },
    status: { class: 'P0' },
    resolution: { class: 'P0' },
    'deadlines.responseBy': { class: 'P1' },
    'deadlines.evidenceBy': { class: 'P1' },
    'deadlines.proposalBy': { class: 'P1' },
    'deadlines.lapseAt': { class: 'P1' },
    caseCid: { class: 'P2' },
    forkDetected: { class: 'P0' },
    peerSync: { class: 'P1' },
    revision: { class: 'P0' },
    createdAt: { class: 'P1' },
    updatedAt: { class: 'P1' },
  },
} as const);

export function registerDisputeClassifications(): void {
  const paths = classification.fieldPathsOfZod(disputeCaseSchema);
  const check = classification.validateCoverage(DISPUTE_CLASSIFICATION_MAP, paths);
  if (!check.ok) {
    throw new Error(`Dispute classification coverage failed: ${check.error.code} ${JSON.stringify(check.error.params ?? {})}`);
  }
  try {
    classification.registerClassification(DISPUTE_CLASSIFICATION_MAP);
  } catch {
    // Idempotent across repeated test imports
  }
}
