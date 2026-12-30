// F04.S02.M03 Auction fraud review: domain schemas, immutable audit trail repo, command/query I/O and events (PS-037).
import {
  boundedString,
  defineEvent,
  defineRepo,
  revision,
  strictObject,
  timestamp,
  uuidv7String,
  z,
} from '@classrup/kernel';
import { cidString, protocolEnvelopeBaseSchema } from '../../auction_lifecycle/reserve/index.ts';
import {
  APPEAL_OUTCOMES,
  MAX_FACTS_SUMMARY_CP,
  MAX_FINDINGS_CP,
  MAX_RULE_REFS,
  MAX_TRIGGERS_PER_REVIEW,
  MIN_FACTS_SUMMARY_CP,
  MIN_FINDINGS_CP,
  MIN_RULE_REFS,
  REVIEW_AUDIT_ACTIONS,
  REVIEW_DECISIONS,
  REVIEW_PRIORITIES,
  REVIEW_STATUSES,
  REVIEW_TRIGGER_KINDS,
  VOID_REASONS,
} from './constants.ts';

export const reviewTriggerSchema = strictObject({
  kind: z.enum(REVIEW_TRIGGER_KINDS),
  ref: z.string().min(1).max(256),
  at: timestamp(),
});
export type ReviewTrigger = z.output<typeof reviewTriggerSchema>;

export const frozenRefsSchema = strictObject({
  termsCid: cidString(),
  ledgerHeadSeq: z.int().min(0),
  ledgerHeadHash: cidString(),
  extensionCids: z.array(cidString()).max(64),
  resultCid: cidString().optional(),
});
export type FrozenRefs = z.output<typeof frozenRefsSchema>;

export const appealReducedToSchema = strictObject({
  kind: z.string().min(1).max(64),
  expiresAt: timestamp().optional(),
  restrictedCapabilities: z.array(z.string().min(1).max(128)).max(32).optional(),
});
export type AppealReducedTo = z.output<typeof appealReducedToSchema>;

// ------------------------------------------------------------------ Host statements (void & rescission)

export const voidStatementPayloadSchema = strictObject({
  auctionId: uuidv7String(),
  termsCid: cidString(),
  resultCid: cidString(),
  resultId: uuidv7String().optional(),
  reason: z.enum(VOID_REASONS),
  decidedAt: timestamp(),
});
export type VoidStatementPayload = z.output<typeof voidStatementPayloadSchema>;

export const voidRescissionPayloadSchema = strictObject({
  voidCid: cidString(),
  auctionId: uuidv7String(),
  appealDecisionCid: z.string().min(1).max(128),
  decidedAt: timestamp(),
});
export type VoidRescissionPayload = z.output<typeof voidRescissionPayloadSchema>;

// ------------------------------------------------------------------ Stored aggregates & immutable audit trail

export const auctionReviewSchema = strictObject({
  id: uuidv7String(),
  tenantId: uuidv7String(),
  auctionId: uuidv7String(),
  resultId: uuidv7String().optional(),
  triggers: z.array(reviewTriggerSchema).min(1).max(MAX_TRIGGERS_PER_REVIEW),
  confirmedCheckIds: z.array(uuidv7String()).max(MAX_TRIGGERS_PER_REVIEW),
  priority: z.enum(REVIEW_PRIORITIES),
  status: z.enum(REVIEW_STATUSES),
  assigneeId: z.string().min(8).max(128).optional(),
  evidenceSnapshotIds: z.array(z.string().min(1).max(128)).max(128),
  frozenRefs: frozenRefsSchema.optional(),
  findings: boundedString({ min: 0, max: MAX_FINDINGS_CP }).optional(),
  ruleRefs: z.array(z.string().min(1).max(128)).min(MIN_RULE_REFS).max(MAX_RULE_REFS).optional(),
  factsSummary: boundedString({ min: MIN_FACTS_SUMMARY_CP, max: MAX_FACTS_SUMMARY_CP }).optional(),
  decision: z.enum(REVIEW_DECISIONS).optional(),
  voidReason: z.enum(VOID_REASONS).optional(),
  subjectKeys: z.array(z.string().min(8).max(128)).max(64).optional(),
  proposedBy: z.string().min(8).max(128).optional(),
  proposedAt: timestamp().optional(),
  proposalExpiresAt: timestamp().optional(),
  confirmedBy: z.string().min(8).max(128).optional(),
  voidCid: cidString().optional(),
  voidEnvelope: protocolEnvelopeBaseSchema.optional(),
  enforcementActionId: z.string().min(1).max(128).optional(),
  moderationCaseId: z.string().min(1).max(128).optional(),
  appealOutcome: z.enum(APPEAL_OUTCOMES).optional(),
  appealReducedTo: appealReducedToSchema.optional(),
  rescissionCid: cidString().optional(),
  rescissionEnvelope: protocolEnvelopeBaseSchema.optional(),
  openedAt: timestamp(),
  decidedAt: timestamp().optional(),
});
export type AuctionReviewData = z.output<typeof auctionReviewSchema>;

export const reviewRepo = defineRepo({
  type: 'auctions.review',
  schema: auctionReviewSchema,
  indexes: {
    auction: (d) => d.auctionId,
    status: (d) => d.status,
    priority: (d) => d.priority,
    enforcementAction: (d) => d.enforcementActionId ?? null,
  },
});

/** Append-only hash-chained immutable review audit trail. */
export const reviewAuditSchema = strictObject({
  id: z.string().min(1).max(128),
  tenantId: uuidv7String(),
  reviewId: uuidv7String(),
  auctionId: uuidv7String(),
  seq: z.int().min(1),
  action: z.enum(REVIEW_AUDIT_ACTIONS),
  actorId: z.string().min(1).max(128),
  at: timestamp(),
  prevHash: cidString(),
  hash: cidString(),
  summary: z.string().min(1).max(256),
});
export type ReviewAuditData = z.output<typeof reviewAuditSchema>;

export const reviewAuditRepo = defineRepo({
  type: 'auctions.review_audit',
  schema: reviewAuditSchema,
  indexes: {
    review: (d) => d.reviewId,
    auction: (d) => d.auctionId,
    actor: (d) => d.actorId,
    at: (d) => d.at,
  },
});

export const voidStatementRecordSchema = strictObject({
  id: z.string().min(1).max(128),
  tenantId: uuidv7String(),
  auctionId: uuidv7String(),
  resultId: uuidv7String().optional(),
  kind: z.enum(['void', 'rescission']),
  statementCid: cidString(),
  voidCid: cidString(),
  reason: z.enum(VOID_REASONS).optional(),
  appealDecisionCid: z.string().min(1).max(128).optional(),
  decidedAt: timestamp(),
  receivedAt: timestamp(),
  envelope: protocolEnvelopeBaseSchema,
});
export type VoidStatementRecordData = z.output<typeof voidStatementRecordSchema>;

export const voidStatementRepo = defineRepo({
  type: 'auctions.void_statement',
  schema: voidStatementRecordSchema,
  indexes: {
    auction: (d) => d.auctionId,
    result: (d) => d.resultId ?? null,
  },
});

export const voidQuarantineSchema = strictObject({
  auctionId: z.string().min(1).max(64),
  statementCid: z.string().min(1).max(128),
  statementType: z.string().min(1).max(128),
  reason: z.string().min(1).max(64),
  receivedAt: timestamp(),
  envelope: z.unknown(),
});
export type VoidQuarantineData = z.output<typeof voidQuarantineSchema>;

export const voidQuarantineRepo = defineRepo({
  type: 'auctions.void_quarantine',
  schema: voidQuarantineSchema,
  indexes: {
    auction: (d) => d.auctionId,
  },
});

// ------------------------------------------------------------------ Command & Query I/O

export const reviewViewSchema = auctionReviewSchema.extend({ revision: revision() });
export type ReviewView = z.output<typeof reviewViewSchema>;

export const openReviewInput = strictObject({
  auctionId: uuidv7String(),
  trigger: strictObject({
    kind: z.enum(REVIEW_TRIGGER_KINDS),
    ref: z.string().min(1).max(256),
  }),
  priority: z.enum(REVIEW_PRIORITIES).optional(),
  snapshotId: z.string().min(1).max(128).optional(),
});
export type OpenReviewInput = z.input<typeof openReviewInput>;

export const openReviewOutput = strictObject({
  reviewId: uuidv7String(),
  revision: revision(),
  status: z.enum(REVIEW_STATUSES),
  merged: z.boolean(),
});
export type OpenReviewOutput = z.output<typeof openReviewOutput>;

export const assignReviewInput = strictObject({
  reviewId: uuidv7String(),
  expectedRevision: revision(),
});
export type AssignReviewInput = z.input<typeof assignReviewInput>;

export const assignReviewOutput = strictObject({
  reviewId: uuidv7String(),
  revision: revision(),
  evidenceSnapshotIds: z.array(z.string().min(1).max(128)).max(64),
  frozenRefs: frozenRefsSchema,
});
export type AssignReviewOutput = z.output<typeof assignReviewOutput>;

export const dismissReviewInput = strictObject({
  reviewId: uuidv7String(),
  expectedRevision: revision(),
  findings: boundedString({ min: 1, max: MAX_FINDINGS_CP }),
});
export type DismissReviewInput = z.input<typeof dismissReviewInput>;

export const dismissReviewOutput = strictObject({
  reviewId: uuidv7String(),
  revision: revision(),
});
export type DismissReviewOutput = z.output<typeof dismissReviewOutput>;

export const cancelAuctionReviewInput = strictObject({
  reviewId: uuidv7String(),
  expectedRevision: revision(),
  findings: boundedString({ min: 1, max: MAX_FINDINGS_CP }),
});
export type CancelAuctionReviewInput = z.input<typeof cancelAuctionReviewInput>;

export const cancelAuctionReviewOutput = strictObject({
  reviewId: uuidv7String(),
  revision: revision(),
  auctionStatus: z.literal('cancelled'),
});
export type CancelAuctionReviewOutput = z.output<typeof cancelAuctionReviewOutput>;

export const proposeVoidInput = strictObject({
  reviewId: uuidv7String(),
  expectedRevision: revision(),
  voidReason: z.enum(VOID_REASONS),
  findings: boundedString({ min: MIN_FINDINGS_CP, max: MAX_FINDINGS_CP }),
  ruleRefs: z.array(z.string().min(1).max(128)).min(MIN_RULE_REFS).max(MAX_RULE_REFS),
  factsSummary: boundedString({ min: MIN_FACTS_SUMMARY_CP, max: MAX_FACTS_SUMMARY_CP }),
  confirmedCheckIds: z.array(uuidv7String()).max(MAX_TRIGGERS_PER_REVIEW).optional(),
  subjectKeys: z.array(z.string().min(8).max(128)).max(64).optional(),
});
export type ProposeVoidInput = z.input<typeof proposeVoidInput>;

export const proposeVoidOutput = strictObject({
  reviewId: uuidv7String(),
  revision: revision(),
  expiresAt: timestamp(),
});
export type ProposeVoidOutput = z.output<typeof proposeVoidOutput>;

export const confirmVoidInput = strictObject({
  reviewId: uuidv7String(),
  expectedRevision: revision(),
  confirm: z.boolean(),
});
export type ConfirmVoidInput = z.input<typeof confirmVoidInput>;

export const confirmVoidOutput = strictObject({
  reviewId: uuidv7String(),
  revision: revision(),
  voidCid: cidString().optional(),
  enforcementActionId: z.string().min(1).max(128).optional(),
  moderationCaseId: z.string().min(1).max(128).optional(),
  status: z.enum(['voided', 'in_review']),
});
export type ConfirmVoidOutput = z.output<typeof confirmVoidOutput>;

export const rescindVoidInput = strictObject({
  reviewId: uuidv7String(),
  appealId: z.string().min(1).max(128),
  appealDecisionCid: z.string().min(1).max(128),
});
export type RescindVoidInput = z.input<typeof rescindVoidInput>;

export const rescindVoidOutput = strictObject({
  reviewId: uuidv7String(),
  rescissionCid: cidString(),
});
export type RescindVoidOutput = z.output<typeof rescindVoidOutput>;

export const receiveVoidInput = strictObject({
  envelope: z.union([z.string().max(32_768), z.record(z.string().max(512), z.unknown())]),
  via: z.string().min(1).max(64).optional(),
});
export type ReceiveVoidInput = z.input<typeof receiveVoidInput>;

export const receiveVoidOutput = strictObject({
  accepted: z.boolean(),
  quarantined: z.boolean().optional(),
  code: z.string().max(128).optional(),
  kind: z.enum(['void', 'rescission']),
});
export type ReceiveVoidOutput = z.output<typeof receiveVoidOutput>;

export const listReviewsInput = strictObject({
  status: z.enum(REVIEW_STATUSES).optional(),
  priority: z.enum(REVIEW_PRIORITIES).optional(),
  cursor: z.string().max(512).optional(),
  limit: z.int().min(1).max(50).optional(),
});

export const listReviewsOutput = strictObject({
  items: z.array(reviewViewSchema).max(200),
  nextCursor: z.string().max(512).optional(),
});
export type ListReviewsOutput = z.output<typeof listReviewsOutput>;

export const getReviewInput = strictObject({
  reviewId: uuidv7String(),
});

export const getReviewOutput = strictObject({
  review: reviewViewSchema,
  evidenceSummary: strictObject({
    snapshotCount: z.int().min(0),
    auditCount: z.int().min(0),
    auditChainValid: z.boolean(),
    frozenRefs: frozenRefsSchema.optional(),
  }),
});
export type GetReviewOutput = z.output<typeof getReviewOutput>;

// ------------------------------------------------------------------ Events produced & consumed

export const reviewOpenedPayloadSchema = strictObject({
  reviewId: uuidv7String(),
  auctionId: uuidv7String(),
  triggers: z.array(strictObject({ kind: z.enum(REVIEW_TRIGGER_KINDS), ref: z.string().min(1).max(256) })).min(1).max(64),
  priority: z.enum(REVIEW_PRIORITIES),
  merged: z.boolean(),
});
export const reviewOpenedEvent = defineEvent('auctions.review.opened', 1, 'P3', reviewOpenedPayloadSchema);

export const resultVoidedPayloadSchema = strictObject({
  auctionId: uuidv7String(),
  resultId: uuidv7String(),
  sellerId: z.string().min(8).max(128).optional(),
  winnerId: z.string().min(8).max(128).optional(),
  parties: z.array(
    strictObject({
      did: z.string().min(8).max(128),
      role: z.enum(['seller', 'winner', 'bidder']),
    }),
  ).max(64),
  reason: z.enum(VOID_REASONS),
  voidCid: cidString(),
  decidedAt: timestamp(),
  subjectKeys: z.array(z.string().min(8).max(128)).max(64).optional(),
});
export const resultVoidedEvent = defineEvent('auctions.result.voided', 1, 'P2', resultVoidedPayloadSchema);

export const reviewClosedPayloadSchema = strictObject({
  reviewId: uuidv7String(),
  auctionId: uuidv7String(),
  decision: z.enum(REVIEW_DECISIONS),
  voided: z.boolean(),
  voidReason: z.enum(VOID_REASONS).optional(),
  confirmedCheckIds: z.array(uuidv7String()).max(64),
});
export const reviewClosedEvent = defineEvent('auctions.review.closed', 1, 'P3', reviewClosedPayloadSchema);

// Consumed event views (7)
export const fraudShillSuspectedView = defineEvent(
  'auctions.shill.suspected',
  1,
  'P3',
  z.object({
    checkId: uuidv7String(),
    auctionId: uuidv7String(),
    score: z.int().min(0).max(100),
  }),
);
export const fraudReportReceivedView = defineEvent(
  'moderation.report.received',
  1,
  'P2',
  z.object({
    reportId: z.string().min(1).max(128),
    receiptId: z.string().min(1).max(128),
    targetType: z.string().min(1).max(64),
    targetId: z.string().min(1).max(128),
    snapshotId: z.string().min(1).max(128).optional(),
  }),
);
export const fraudNonPaymentView = defineEvent(
  'auctions.result.non_payment',
  1,
  'P2',
  z.object({
    resultId: uuidv7String(),
    auctionId: uuidv7String(),
    winnerId: z.string().min(8).max(128),
    reportCid: cidString(),
  }),
);
export const fraudAuctionClosedView = defineEvent(
  'auctions.auction.closed',
  1,
  'P0',
  z.object({
    auctionId: uuidv7String(),
    resultId: uuidv7String(),
    outcome: z.enum(['won', 'unsold']).optional(),
  }),
);
export const fraudListingEditedView = defineEvent(
  'bazaar.listing.edited',
  1,
  'P0',
  z.object({
    listingId: uuidv7String(),
    listingCid: cidString().optional(),
    material: z.boolean().optional(),
  }),
);
export const fraudAppealDecidedView = defineEvent(
  'moderation.appeal.decided',
  1,
  'P2',
  z.object({
    appealId: z.string().min(1).max(128),
    actionId: z.string().min(1).max(128),
    outcome: z.enum(APPEAL_OUTCOMES),
    origin: z.enum(['relay', 'vault']).optional(),
    appealDecisionCid: z.string().min(1).max(128).optional(),
    reducedTo: appealReducedToSchema.optional(),
  }),
);
export const fraudDeletionCompletedView = defineEvent(
  'privacy.deletion.completed',
  1,
  'P1',
  z.object({
    requestId: z.string().max(512).optional(),
    did: z.string().max(128).optional(),
    pseudonym: z.string().max(128).optional(),
  }),
);

// ------------------------------------------------------------------ Field classification (P3 host-only)

export const REVIEW_FIELD_CLASSIFICATION = Object.freeze({
  id: { class: 'P3' },
  tenantId: { class: 'P3' },
  auctionId: { class: 'P3' },
  resultId: { class: 'P3' },
  triggers: { class: 'P3' },
  confirmedCheckIds: { class: 'P3' },
  priority: { class: 'P3' },
  status: { class: 'P3' },
  assigneeId: { class: 'P3' },
  evidenceSnapshotIds: { class: 'P3' },
  frozenRefs: { class: 'P3' },
  findings: { class: 'P3' },
  ruleRefs: { class: 'P3' },
  factsSummary: { class: 'P3' },
  decision: { class: 'P3' },
  voidReason: { class: 'P3' },
  subjectKeys: { class: 'P3' },
  proposedBy: { class: 'P3' },
  confirmedBy: { class: 'P3' },
  voidCid: { class: 'P2' },
  enforcementActionId: { class: 'P3' },
  appealOutcome: { class: 'P3' },
  rescissionCid: { class: 'P2' },
  openedAt: { class: 'P3' },
  decidedAt: { class: 'P3' },
} as const);
