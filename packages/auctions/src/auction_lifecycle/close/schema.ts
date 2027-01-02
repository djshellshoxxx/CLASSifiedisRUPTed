// F04.S01.M03 Auction close: domain schemas, repositories, command/query I/O and events (PS-034).
import {
  defineEvent,
  defineRepo,
  revision,
  strictObject,
  timestamp,
  uuidv7String,
  z,
} from '@classrup/kernel';
import { aliasString } from '../bids/index.ts';
import {
  auctionSyncMapSchema,
  cidString,
  positiveMoney,
  protocolEnvelopeBaseSchema,
  saltString,
} from '../reserve/index.ts';
import {
  MAX_SECOND_CHANCE_CANDIDATES,
  RESERVE_CHECKS,
  RESULT_FAIL_REASONS,
  RESULT_OUTCOMES,
  RESULT_ROLES,
  RESULT_STATES,
  SECOND_CHANCE_STATUSES,
  UNSOLD_REASONS,
} from './constants.ts';

export const reserveRevealSchema = strictObject({
  reservePrice: positiveMoney(),
  salt: saltString(),
});
export type ReserveReveal = z.output<typeof reserveRevealSchema>;

export const resultDealLinkSchema = strictObject({
  buyerId: z.string().min(8).max(128),
  dealId: z.string().min(1).max(128),
  contextRef: strictObject({
    type: z.literal('auction_result'),
    id: z.string().min(1).max(64),
  }),
  kind: z.enum(['original', 'second_chance']),
  status: z.enum(['opened', 'completed', 'cancelled', 'payment_expired']).optional(),
});
export type ResultDealLink = z.output<typeof resultDealLinkSchema>;

export const secondChanceCandidateEntrySchema = strictObject({
  candidateId: z.string().min(8).max(128),
  lastVisibleBid: positiveMoney(),
});
export type SecondChanceCandidateEntry = z.output<typeof secondChanceCandidateEntrySchema>;

export const secondChanceDataSchema = strictObject({
  candidatesCid: cidString(),
  candidates: z.array(secondChanceCandidateEntrySchema).max(MAX_SECOND_CHANCE_CANDIDATES),
  candidateId: z.string().min(8).max(128).optional(),
  price: positiveMoney().optional(),
  offerCid: cidString().optional(),
  responseCid: cidString().optional(),
  expiresAt: timestamp().optional(),
  status: z.enum(SECOND_CHANCE_STATUSES).optional(),
});
export type SecondChanceData = z.output<typeof secondChanceDataSchema>;

export const hostVoidInfoSchema = strictObject({
  voidCid: cidString(),
  reason: z.string().min(1).max(64),
  appliedAs: z.enum(['voided', 'void_after_payment']),
  rescissionCid: cidString().optional(),
});
export type HostVoidInfo = z.output<typeof hostVoidInfoSchema>;

// ------------------------------------------------------------------ Statement payloads

export const resultStatementPayloadSchema = strictObject({
  resultId: uuidv7String().optional(),
  auctionId: uuidv7String(),
  termsCid: cidString(),
  outcome: z.enum(RESULT_OUTCOMES),
  unsoldReason: z.enum(UNSOLD_REASONS).optional(),
  finalPrice: positiveMoney().optional(),
  winnerAlias: aliasString().optional(),
  winnerCommitment: cidString().optional(),
  reserveCheck: z.enum(RESERVE_CHECKS).optional(),
  reserveReveal: reserveRevealSchema.optional(),
  ledgerHeadSeq: z.int().min(0),
  ledgerHeadHash: cidString(),
  closedAtHost: timestamp(),
});
export type ResultStatementPayload = z.output<typeof resultStatementPayloadSchema>;

export const resultDisclosurePayloadSchema = strictObject({
  resultCid: cidString(),
  auctionId: uuidv7String(),
  winnerId: z.string().min(8).max(128),
  salt: saltString(),
  winningBidCid: cidString(),
  winningBidId: uuidv7String().optional(),
  reserveReveal: reserveRevealSchema.optional(),
});
export type ResultDisclosurePayload = z.output<typeof resultDisclosurePayloadSchema>;

export const nonPaymentReportPayloadSchema = strictObject({
  resultCid: cidString(),
  resultId: uuidv7String().optional(),
  dealId: z.string().min(1).max(128).optional(),
  reportedAt: timestamp(),
});
export type NonPaymentReportPayload = z.output<typeof nonPaymentReportPayloadSchema>;

export const secondChanceCandidatesPayloadSchema = strictObject({
  resultCid: cidString(),
  resultId: uuidv7String().optional(),
  reportCid: cidString(),
  entries: z.array(secondChanceCandidateEntrySchema).max(MAX_SECOND_CHANCE_CANDIDATES),
});
export type SecondChanceCandidatesPayload = z.output<typeof secondChanceCandidatesPayloadSchema>;

export const secondChanceOfferPayloadSchema = strictObject({
  resultCid: cidString(),
  resultId: uuidv7String().optional(),
  candidatesCid: cidString(),
  candidateId: z.string().min(8).max(128),
  price: positiveMoney(),
  expiresAt: timestamp(),
});
export type SecondChanceOfferPayload = z.output<typeof secondChanceOfferPayloadSchema>;

export const secondChanceResponsePayloadSchema = strictObject({
  offerCid: cidString(),
  resultId: uuidv7String().optional(),
  accept: z.boolean(),
});
export type SecondChanceResponsePayload = z.output<typeof secondChanceResponsePayloadSchema>;

// ------------------------------------------------------------------ Stored AuctionResult aggregate

export const auctionResultSchema = strictObject({
  id: uuidv7String(),
  tenantId: uuidv7String(),
  auctionId: uuidv7String(),
  termsCid: cidString(),
  sellerId: z.string().min(8).max(128),
  listingId: uuidv7String().optional(),
  outcome: z.enum(RESULT_OUTCOMES),
  unsoldReason: z.enum(UNSOLD_REASONS).optional(),
  winningBidId: uuidv7String().optional(),
  winningBidCid: cidString().optional(),
  winnerAlias: aliasString().optional(),
  winnerCommitment: cidString().optional(),
  winnerId: z.string().min(8).max(128).optional(),
  winnerSalt: saltString().optional(),
  finalPrice: positiveMoney().optional(),
  reserveCheck: z.enum(RESERVE_CHECKS),
  reserveReveal: reserveRevealSchema.optional(),
  ledgerHeadSeq: z.int().min(0),
  ledgerHeadHash: cidString(),
  closedAtHost: timestamp(),
  resultCid: cidString(),
  disclosureCid: cidString().optional(),
  resultEnvelope: protocolEnvelopeBaseSchema,
  disclosureEnvelope: protocolEnvelopeBaseSchema.optional(),
  role: z.enum(RESULT_ROLES),
  state: z.enum(RESULT_STATES),
  failReason: z.enum(RESULT_FAIL_REASONS).optional(),
  deals: z.array(resultDealLinkSchema).max(2),
  secondChance: secondChanceDataSchema.optional(),
  nonPaymentReportCid: cidString().optional(),
  nonPaymentRecordedAt: timestamp().optional(),
  candidatesEnvelope: protocolEnvelopeBaseSchema.optional(),
  hostVoid: hostVoidInfoSchema.optional(),
  readoptedAt: timestamp().optional(),
  pseudonymized: z.boolean().optional(),
});
export type AuctionResultData = z.output<typeof auctionResultSchema>;

export const resultRepo = defineRepo({
  type: 'auctions.result',
  schema: auctionResultSchema,
  indexes: {
    auction: (d) => d.auctionId,
    state: (d) => d.state,
    outcome: (d) => d.outcome,
    closedAt: (d) => d.closedAtHost,
  },
});

export const resultQuarantineSchema = strictObject({
  auctionId: z.string().min(1).max(64),
  statementCid: z.string().min(1).max(128),
  statementType: z.string().min(1).max(128),
  reason: z.string().min(1).max(64),
  receivedAt: timestamp(),
  envelope: z.unknown(),
});
export type ResultQuarantineData = z.output<typeof resultQuarantineSchema>;

export const resultQuarantineRepo = defineRepo({
  type: 'auctions.result_quarantine',
  schema: resultQuarantineSchema,
  indexes: {
    auction: (d) => d.auctionId,
  },
});

// ------------------------------------------------------------------ Command & Query I/O

export const determineResultInput = strictObject({
  auctionId: uuidv7String(),
  fenceToken: z.int().min(0).max(Number.MAX_SAFE_INTEGER),
});
export type DetermineResultInput = z.input<typeof determineResultInput>;

export const determineResultOutput = strictObject({
  resultId: uuidv7String(),
  outcome: z.enum(RESULT_OUTCOMES),
  ledgerHeadSeq: z.int().min(0),
  ledgerHeadHash: cidString(),
  result: protocolEnvelopeBaseSchema,
  disclosure: protocolEnvelopeBaseSchema.optional(),
});
export type DetermineResultOutput = z.output<typeof determineResultOutput>;

export const receiveResultInput = strictObject({
  envelope: z.union([z.string().max(32_768), z.record(z.string().max(512), z.unknown())]),
  disclosure: z.union([z.string().max(32_768), z.record(z.string().max(512), z.unknown())]).optional(),
  via: z.string().min(1).max(64).optional(),
});
export type ReceiveResultInput = z.input<typeof receiveResultInput>;

export const receiveResultOutput = strictObject({
  resultId: uuidv7String(),
  role: z.enum(RESULT_ROLES),
  accepted: z.boolean(),
  quarantined: z.boolean().optional(),
  code: z.string().max(128).optional(),
  dealId: z.string().min(1).max(128).optional(),
});
export type ReceiveResultOutput = z.output<typeof receiveResultOutput>;

export const receiveStatementInput = strictObject({
  envelope: z.union([z.string().max(32_768), z.record(z.string().max(512), z.unknown())]),
  via: z.string().min(1).max(64).optional(),
});
export type ReceiveStatementInput = z.input<typeof receiveStatementInput>;

export const receiveStatementOutput = strictObject({
  resultId: uuidv7String(),
  accepted: z.boolean(),
  quarantined: z.boolean().optional(),
  code: z.string().max(128).optional(),
  state: z.enum(RESULT_STATES),
});
export type ReceiveStatementOutput = z.output<typeof receiveStatementOutput>;

export const reportNonPaymentInput = strictObject({
  resultId: uuidv7String(),
  expectedRevision: revision(),
});
export type ReportNonPaymentInput = z.input<typeof reportNonPaymentInput>;

export const reportNonPaymentOutput = strictObject({
  resultId: uuidv7String(),
  revision: revision(),
  reportCid: cidString(),
  syncState: auctionSyncMapSchema,
});
export type ReportNonPaymentOutput = z.output<typeof reportNonPaymentOutput>;

export const recordNonPaymentInput = strictObject({
  reportEnvelope: z.union([z.string().max(32_768), z.record(z.string().max(512), z.unknown())]),
});
export type RecordNonPaymentInput = z.input<typeof recordNonPaymentInput>;

export const recordNonPaymentOutput = strictObject({
  resultId: uuidv7String(),
  recordedAt: timestamp(),
});
export type RecordNonPaymentOutput = z.output<typeof recordNonPaymentOutput>;

export const nominateSecondChanceInput = strictObject({
  resultId: uuidv7String(),
  reportCid: cidString(),
});
export type NominateSecondChanceInput = z.input<typeof nominateSecondChanceInput>;

export const nominateSecondChanceOutput = strictObject({
  candidates: protocolEnvelopeBaseSchema,
});
export type NominateSecondChanceOutput = z.output<typeof nominateSecondChanceOutput>;

export const offerSecondChanceInput = strictObject({
  resultId: uuidv7String(),
  expectedRevision: revision(),
  candidatesCid: cidString(),
  candidateId: z.string().min(8).max(128),
});
export type OfferSecondChanceInput = z.input<typeof offerSecondChanceInput>;

export const offerSecondChanceOutput = strictObject({
  resultId: uuidv7String(),
  revision: revision(),
  offerCid: cidString(),
  expiresAt: timestamp(),
  syncState: auctionSyncMapSchema,
});
export type OfferSecondChanceOutput = z.output<typeof offerSecondChanceOutput>;

export const respondSecondChanceInput = strictObject({
  resultId: uuidv7String(),
  offerCid: cidString(),
  accept: z.boolean(),
});
export type RespondSecondChanceInput = z.input<typeof respondSecondChanceInput>;

export const respondSecondChanceOutput = strictObject({
  resultId: uuidv7String(),
  accepted: z.boolean(),
  responseCid: cidString(),
  dealId: z.string().min(1).max(128).optional(),
  syncState: auctionSyncMapSchema,
});
export type RespondSecondChanceOutput = z.output<typeof respondSecondChanceOutput>;

export const freezeClosesInput = strictObject({
  lostWindow: strictObject({
    from: timestamp(),
    to: timestamp(),
  }),
});
export type FreezeClosesInput = z.input<typeof freezeClosesInput>;

export const freezeClosesOutput = strictObject({
  frozenAuctionIds: z.array(uuidv7String()).max(500),
});
export type FreezeClosesOutput = z.output<typeof freezeClosesOutput>;

export const readoptResultInput = strictObject({
  resultEnvelope: z.union([z.string().max(32_768), z.record(z.string().max(512), z.unknown())]),
  disclosureEnvelope: z.union([z.string().max(32_768), z.record(z.string().max(512), z.unknown())]).optional(),
});
export type ReadoptResultInput = z.input<typeof readoptResultInput>;

export const readoptResultOutput = strictObject({
  resultId: uuidv7String(),
  readopted: z.boolean(),
  auctionStatus: z.literal('closed'),
});
export type ReadoptResultOutput = z.output<typeof readoptResultOutput>;

export const resultPublicProjectionSchema = strictObject({
  id: uuidv7String(),
  auctionId: uuidv7String(),
  termsCid: cidString(),
  outcome: z.enum(RESULT_OUTCOMES),
  unsoldReason: z.enum(UNSOLD_REASONS).optional(),
  finalPrice: positiveMoney().optional(),
  winnerAlias: aliasString().optional(),
  winnerCommitment: cidString().optional(),
  reserveCheck: z.enum(RESERVE_CHECKS),
  reserveReveal: reserveRevealSchema.optional(),
  ledgerHeadSeq: z.int().min(0),
  ledgerHeadHash: cidString(),
  closedAtHost: timestamp(),
  resultCid: cidString(),
  // Seller and winner private fields (absent for non-party public viewers)
  winnerId: z.string().min(8).max(128).optional(),
  deals: z.array(resultDealLinkSchema).max(64).optional(),
  state: z.enum(RESULT_STATES).optional(),
  hostVoid: hostVoidInfoSchema.optional(),
});

export const getResultInput = strictObject({
  auctionId: uuidv7String(),
});

export const getResultOutput = strictObject({
  result: resultPublicProjectionSchema,
});
export type GetResultOutput = z.output<typeof getResultOutput>;

export const verifyResultInput = strictObject({
  auctionId: uuidv7String(),
});

export const verifyResultOutput = strictObject({
  signatureOk: z.boolean(),
  disclosureOk: z.boolean().optional(),
  ledgerHeadConsistentWithMyReceipts: z.boolean(),
  mismatchSeq: z.int().min(1).optional(),
});
export type VerifyResultOutput = z.output<typeof verifyResultOutput>;

// ------------------------------------------------------------------ Events produced & consumed

export const auctionClosedPayloadSchema = strictObject({
  auctionId: uuidv7String(),
  resultId: uuidv7String(),
  sellerId: z.string().min(8).max(128),
  outcome: z.enum(RESULT_OUTCOMES),
  closedAtHost: timestamp(),
  ledgerHeadSeq: z.int().min(0),
  ledgerHeadHash: cidString(),
});
export const auctionClosedEvent = defineEvent('auctions.auction.closed', 1, 'P0', auctionClosedPayloadSchema);

export const auctionWonPayloadSchema = strictObject({
  auctionId: uuidv7String(),
  resultId: uuidv7String(),
  sellerId: z.string().min(8).max(128),
  winnerId: z.string().min(8).max(128).optional(),
  winnerAlias: aliasString(),
  finalPrice: positiveMoney(),
  winningBidId: uuidv7String().optional(),
});
export const auctionWonEvent = defineEvent('auctions.auction.won', 1, 'P2', auctionWonPayloadSchema);

export const auctionUnsoldPayloadSchema = strictObject({
  auctionId: uuidv7String(),
  listingId: uuidv7String().optional(),
  resultId: uuidv7String(),
  sellerId: z.string().min(8).max(128),
  reason: z.enum(UNSOLD_REASONS),
});
export const auctionUnsoldEvent = defineEvent('auctions.auction.unsold', 1, 'P0', auctionUnsoldPayloadSchema);

export const resultNonPaymentPayloadSchema = strictObject({
  resultId: uuidv7String(),
  auctionId: uuidv7String(),
  sellerId: z.string().min(8).max(128),
  winnerId: z.string().min(8).max(128),
  reportCid: cidString(),
});
export const resultNonPaymentEvent = defineEvent('auctions.result.non_payment', 1, 'P2', resultNonPaymentPayloadSchema);

export const resultSecondChanceOfferedPayloadSchema = strictObject({
  resultId: uuidv7String(),
  auctionId: uuidv7String(),
  sellerId: z.string().min(8).max(128),
  candidateId: z.string().min(8).max(128),
  price: positiveMoney(),
  offerCid: cidString(),
  expiresAt: timestamp(),
});
export const resultSecondChanceOfferedEvent = defineEvent(
  'auctions.result.second_chance_offered',
  1,
  'P2',
  resultSecondChanceOfferedPayloadSchema,
);

// Consumed event views
export const closeDealOpenedView = defineEvent(
  'commerce.deal.opened',
  1,
  'P2',
  z.object({
    dealId: z.string().min(1).max(128),
    contextRef: z.object({ type: z.string().max(64), id: z.string().max(128) }),
    buyerId: z.string().min(8).max(128).optional(),
  }),
);
export const closeDealCompletedView = defineEvent(
  'commerce.deal.completed',
  1,
  'P2',
  z.object({
    dealId: z.string().min(1).max(128),
    contextRef: z.object({ type: z.string().max(64), id: z.string().max(128) }),
  }),
);
export const closeDealCancelledView = defineEvent(
  'commerce.deal.cancelled',
  1,
  'P2',
  z.object({
    dealId: z.string().min(1).max(128),
    contextRef: z.object({ type: z.string().max(64), id: z.string().max(128) }),
  }),
);
export const closePaymentExpiredView = defineEvent(
  'commerce.payment.expired',
  1,
  'P2',
  z.object({
    dealId: z.string().min(1).max(128),
  }),
);
export const closeAuctionFrozenView = defineEvent(
  'auctions.auction.frozen',
  1,
  'P0',
  z.object({
    auctionId: uuidv7String(),
    lostWindow: strictObject({ from: timestamp(), to: timestamp() }),
  }),
);
export const closeResultVoidedView = defineEvent(
  'auctions.result.voided',
  1,
  'P2',
  z.object({
    auctionId: uuidv7String(),
    resultId: uuidv7String(),
    reason: z.string().min(1).max(64),
    voidCid: cidString(),
  }),
);
export const closeDeletionCompletedView = defineEvent(
  'privacy.deletion.completed',
  1,
  'P1',
  z.object({
    requestId: z.string().max(512).optional(),
    did: z.string().max(128).optional(),
    pseudonym: z.string().max(128).optional(),
  }),
);

// ------------------------------------------------------------------ Field classification (F10.S02.M02)

export const RESULT_FIELD_CLASSIFICATION = Object.freeze({
  id: { class: 'P0' },
  tenantId: { class: 'P0' },
  auctionId: { class: 'P0' },
  termsCid: { class: 'P0' },
  sellerId: { class: 'P2' },
  outcome: { class: 'P0' },
  unsoldReason: { class: 'P0' },
  winningBidId: { class: 'P2' },
  winnerAlias: { class: 'P0' },
  winnerCommitment: { class: 'P0' },
  winnerId: { class: 'P2' },
  winnerSalt: { class: 'P2' },
  finalPrice: { class: 'P0' },
  reserveCheck: { class: 'P0' },
  reserveReveal: { class: 'P2' },
  ledgerHeadSeq: { class: 'P0' },
  ledgerHeadHash: { class: 'P0' },
  closedAtHost: { class: 'P0' },
  resultCid: { class: 'P0' },
  disclosureCid: { class: 'P2' },
  role: { class: 'P2' },
  state: { class: 'P2' },
  deals: { class: 'P2' },
  secondChance: { class: 'P2' },
  nonPaymentReportCid: { class: 'P2' },
  hostVoid: { class: 'P2' },
} as const);
