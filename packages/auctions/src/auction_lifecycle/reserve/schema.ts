// F04.S01.M01 Auction setup and reserve: domain schemas, repositories, command/query I/O and events (PS-035).
import {
  boundedString,
  decodableDid,
  defineEvent,
  defineRepo,
  money,
  revision,
  strictObject,
  timestamp,
  uuidv7String,
  z,
} from '@classrup/kernel';
import { MAX_EXTENSIONS } from '../../auction_integrity/sniping/index.ts';
import {
  AUCTION_CANCEL_STATEMENT_TYPE,
  AUCTION_OPENED_STATEMENT_TYPE,
  AUCTION_STATUSES,
  AUCTION_TERMS_STATEMENT_TYPE,
  CANCEL_REASONS,
  FREEZE_CAUSES,
  HOST_ACCEPTANCE_STATEMENT_TYPE,
  HOST_CANCEL_STATEMENT_TYPE,
  MAX_INCREMENT_TIERS,
  MIN_INCREMENT_TIERS,
  SYNC_STATES,
} from './constants.ts';

export const cidString = () => z.string().regex(/^sha256-[A-Za-z0-9_-]{43}$/, { message: 'INVALID_CID' });
export const signatureString = () => z.string().regex(/^[A-Za-z0-9_-]{86}$/, { message: 'INVALID_SIGNATURE' });
export const saltString = () => z.string().regex(/^[A-Za-z0-9_-]{22,44}$/, { message: 'INVALID_SALT' });
export const currencyCode = () => z.string().regex(/^[A-Z][A-Z0-9]{2,9}$/, { message: 'INVALID_CURRENCY' });
export const positiveMoney = () => money({ sign: 'positive' });
export const hostRelayIdSchema = () => z.string().min(1).max(255);

export const incrementTierSchema = strictObject({
  fromMinor: z.string().regex(/^[1-9][0-9]{0,18}$/),
  incrementMinor: z.string().regex(/^[1-9][0-9]{0,18}$/),
});
export type IncrementTier = z.output<typeof incrementTierSchema>;

export const incrementTableSchema = z.array(incrementTierSchema).min(MIN_INCREMENT_TIERS).max(MAX_INCREMENT_TIERS);

export const auctionSubtypeRefSchema = strictObject({
  slug: z.literal('auctions'),
  entity: z.literal('Auction'),
  id: uuidv7String(),
});
export type AuctionSubtypeRef = z.output<typeof auctionSubtypeRefSchema>;

export const auctionFreezeSchema = strictObject({
  lostWindow: strictObject({
    from: timestamp(),
    to: timestamp(),
  }),
  causes: z.array(z.enum(FREEZE_CAUSES)).min(1).max(2),
  frozenAt: timestamp(),
  announcementCid: cidString().optional(),
});
export type AuctionFreeze = z.output<typeof auctionFreezeSchema>;

export const auctionSyncMapSchema = strictObject({
  host: z.enum(SYNC_STATES),
});
export type AuctionSyncMap = z.output<typeof auctionSyncMapSchema>;

/** Sealed reserve envelope sent E2E-encrypted to hostKeyId (or plaintext inside host decrypt port). */
export const sealedReservePayloadSchema = strictObject({
  auctionId: uuidv7String(),
  reservePrice: positiveMoney(),
  reserveSalt: saltString(),
});
export type SealedReservePayload = z.output<typeof sealedReservePayloadSchema>;

/** Public signed terms payload (classrup.auctions.auction/v1): never includes reservePrice or reserveSalt. */
export const auctionTermsPayloadSchema = strictObject({
  auctionId: uuidv7String(),
  listingId: uuidv7String(),
  listingCid: cidString(),
  sellerId: decodableDid(),
  hostRelayId: hostRelayIdSchema(),
  hostKeyId: decodableDid(),
  currency: currencyCode(),
  startPrice: positiveMoney(),
  reserveCommitment: cidString().optional(),
  incrementTable: incrementTableSchema,
  softCloseRulesVersion: z.string().min(1).max(32),
  startsAt: timestamp(),
  scheduledEndsAt: timestamp(),
  acceptBy: timestamp(),
  pushOptIn: z.boolean(),
});
export type AuctionTermsPayload = z.output<typeof auctionTermsPayloadSchema>;

export const hostAcceptancePayloadSchema = strictObject({
  auctionId: uuidv7String().optional(),
  termsCid: cidString(),
  softCloseRulesVersion: z.string().min(1).max(32),
  hostTime: timestamp(),
});
export type HostAcceptancePayload = z.output<typeof hostAcceptancePayloadSchema>;

export const auctionOpenedPayloadSchema = strictObject({
  auctionId: uuidv7String(),
  termsCid: cidString(),
  openedAt: timestamp(),
  currentEndsAt: timestamp(),
});
export type AuctionOpenedPayload = z.output<typeof auctionOpenedPayloadSchema>;

export const auctionCancelPayloadSchema = strictObject({
  auctionId: uuidv7String(),
  termsCid: cidString(),
  reason: z.enum(CANCEL_REASONS),
});
export type AuctionCancelPayload = z.output<typeof auctionCancelPayloadSchema>;

export const hostCancelPayloadSchema = strictObject({
  auctionId: uuidv7String(),
  termsCid: cidString(),
  reason: z.enum(CANCEL_REASONS),
  bidCount: z.int().min(0),
  hostTime: timestamp(),
  detail: boundedString({ min: 1, max: 500 }).optional(),
});
export type HostCancelPayload = z.output<typeof hostCancelPayloadSchema>;

export const protocolEnvelopeBaseSchema = strictObject({
  v: z.literal(1),
  type: z.string().min(1).max(128),
  cid: cidString(),
  author: z.string().min(8).max(128),
  createdAt: timestamp(),
  seq: z.int().min(1).max(Number.MAX_SAFE_INTEGER),
  prev: cidString().nullable(),
  payload: z.unknown(),
  ext: z.looseObject({}).optional(),
  sig: signatureString(),
});
export type StoredProtocolEnvelope = z.output<typeof protocolEnvelopeBaseSchema>;

export const auctionSchema = strictObject({
  id: uuidv7String(),
  tenantId: uuidv7String(),
  listingId: uuidv7String().optional(),
  listingCid: cidString().optional(),
  listingCidHistory: z.array(cidString()).max(256),
  sellerId: z.string().min(8).max(128),
  hostRelayId: hostRelayIdSchema(),
  hostKeyId: decodableDid(),
  currency: currencyCode(),
  startPrice: positiveMoney(),
  reserveCommitment: cidString().optional(),
  reservePrice: positiveMoney().optional(),
  reserveSalt: saltString().optional(),
  incrementTable: incrementTableSchema,
  softCloseRulesVersion: z.string().min(1).max(32),
  startsAt: timestamp(),
  scheduledEndsAt: timestamp(),
  acceptBy: timestamp().optional(),
  currentEndsAt: timestamp(),
  extensionCount: z.int().min(0).max(MAX_EXTENSIONS),
  currentPrice: positiveMoney().optional(),
  bidCount: z.int().min(0),
  lastBidSeq: z.int().min(0),
  lastKnownAt: timestamp().optional(),
  reserveMet: z.boolean(),
  termsCid: cidString().optional(),
  hostAcceptanceCid: cidString().optional(),
  openedCid: cidString().optional(),
  hostCancelCid: cidString().optional(),
  termsEnvelope: protocolEnvelopeBaseSchema.optional(),
  hostAcceptanceEnvelope: protocolEnvelopeBaseSchema.optional(),
  openedEnvelope: protocolEnvelopeBaseSchema.optional(),
  hostCancelEnvelope: protocolEnvelopeBaseSchema.optional(),
  pushOptIn: z.boolean(),
  status: z.enum(AUCTION_STATUSES),
  cancelReason: z.enum(CANCEL_REASONS).optional(),
  syncState: auctionSyncMapSchema,
  freeze: auctionFreezeSchema.optional(),
  readoptedResultCid: cidString().optional(),
  conflictingHostEvidence: z.array(cidString()).max(32).optional(),
  pseudonymized: z.boolean().optional(),
  createdAt: timestamp(),
});
export type AuctionData = z.output<typeof auctionSchema>;

export const auctionRepo = defineRepo({
  type: 'auctions.auction',
  schema: auctionSchema,
  indexes: {
    listing: (d) => d.listingId ?? null,
    seller: (d) => d.sellerId,
    status: (d) => d.status,
    host: (d) => d.hostRelayId,
  },
});

export const auctionQuarantineSchema = strictObject({
  auctionId: z.string().min(1).max(64),
  statementCid: z.string().min(1).max(128),
  statementType: z.string().min(1).max(128),
  reason: z.string().min(1).max(64),
  receivedAt: timestamp(),
  envelope: z.unknown(),
});
export type AuctionQuarantineData = z.output<typeof auctionQuarantineSchema>;

export const auctionQuarantineRepo = defineRepo({
  type: 'auctions.auction_quarantine',
  schema: auctionQuarantineSchema,
  indexes: {
    auction: (d) => d.auctionId,
  },
});

// ------------------------------------------------------------------ Public projection (P0)

export const auctionPublicProjectionSchema = strictObject({
  id: uuidv7String(),
  listingId: uuidv7String().optional(),
  listingCid: cidString().optional(),
  listingCidHistory: z.array(cidString()).max(64),
  sellerId: z.string().min(8).max(128),
  hostRelayId: hostRelayIdSchema(),
  hostKeyId: decodableDid(),
  currency: currencyCode(),
  startPrice: positiveMoney(),
  reserveCommitment: cidString().optional(),
  incrementTable: incrementTableSchema,
  softCloseRulesVersion: z.string().min(1).max(32),
  startsAt: timestamp(),
  scheduledEndsAt: timestamp(),
  acceptBy: timestamp().optional(),
  currentEndsAt: timestamp(),
  extensionCount: z.int().min(0).max(MAX_EXTENSIONS),
  currentPrice: positiveMoney().optional(),
  bidCount: z.int().min(0),
  reserveMet: z.boolean(),
  termsCid: cidString().optional(),
  status: z.enum(AUCTION_STATUSES),
  cancelReason: z.enum(CANCEL_REASONS).optional(),
  freeze: auctionFreezeSchema.optional(),
  createdAt: timestamp(),
});
export type AuctionPublicProjection = z.output<typeof auctionPublicProjectionSchema>;

export const auctionSellerViewSchema = auctionSchema.extend({
  revision: revision(),
});
export type AuctionSellerView = z.output<typeof auctionSellerViewSchema>;

// ------------------------------------------------------------------ Command & Query I/O schemas

export const createAuctionInput = strictObject({
  listingId: uuidv7String().optional(),
  hostRelayId: hostRelayIdSchema(),
  hostKeyId: decodableDid().optional(),
  currency: currencyCode(),
  startPrice: positiveMoney(),
  reservePrice: positiveMoney().optional(),
  incrementTable: incrementTableSchema.optional(),
  softCloseRulesVersion: z.string().min(1).max(32).optional(),
  startsAt: timestamp(),
  durationMs: z.int().min(1),
});
export type CreateAuctionInput = z.input<typeof createAuctionInput>;

export const createAuctionOutput = strictObject({
  auctionId: uuidv7String(),
  revision: z.literal(1),
  status: z.literal('draft'),
  reserveCommitment: cidString().optional(),
  subtypeRef: auctionSubtypeRefSchema,
});
export type CreateAuctionOutput = z.output<typeof createAuctionOutput>;

export const scheduleAuctionInput = strictObject({
  auctionId: uuidv7String(),
  expectedRevision: revision(),
  listingId: uuidv7String().optional(),
  listingCid: cidString().optional(),
});
export type ScheduleAuctionInput = z.input<typeof scheduleAuctionInput>;

export const scheduleAuctionOutput = strictObject({
  auctionId: uuidv7String(),
  revision: revision(),
  termsCid: cidString(),
  listingCid: cidString(),
  acceptBy: timestamp(),
  syncState: auctionSyncMapSchema,
});
export type ScheduleAuctionOutput = z.output<typeof scheduleAuctionOutput>;

export const acceptHostingInput = strictObject({
  termsEnvelope: z.union([z.string().max(32_768), z.record(z.string().max(512), z.unknown())]),
  reserveEnvelope: z
    .union([
      z.string().max(32_768),
      sealedReservePayloadSchema,
      z.record(z.string().max(512), z.unknown()),
    ])
    .optional(),
});
export type AcceptHostingInput = z.input<typeof acceptHostingInput>;

export const acceptHostingOutput = z.union([
  strictObject({
    hostAcceptance: protocolEnvelopeBaseSchema,
    hostTime: timestamp(),
  }),
  strictObject({
    hostCancel: protocolEnvelopeBaseSchema,
  }),
]);
export type AcceptHostingOutput = z.output<typeof acceptHostingOutput>;

export const openAuctionInput = strictObject({
  auctionId: uuidv7String(),
});
export type OpenAuctionInput = z.input<typeof openAuctionInput>;

export const openAuctionOutput = strictObject({
  auctionId: uuidv7String(),
  revision: revision(),
  hostTime: timestamp(),
  opened: protocolEnvelopeBaseSchema,
});
export type OpenAuctionOutput = z.output<typeof openAuctionOutput>;

export const cancelAuctionInput = strictObject({
  auctionId: uuidv7String(),
  expectedRevision: revision(),
  reason: z.enum(CANCEL_REASONS),
  releaseAnyway: z.boolean().optional(),
});
export type CancelAuctionInput = z.input<typeof cancelAuctionInput>;

export const cancelAuctionOutput = strictObject({
  auctionId: uuidv7String(),
  revision: revision(),
  status: z.enum(['cancelled', 'cancel_pending']),
  syncState: auctionSyncMapSchema,
});
export type CancelAuctionOutput = z.output<typeof cancelAuctionOutput>;

export const applyCancelInput = strictObject({
  auctionId: uuidv7String(),
  cancelEnvelope: z.union([z.string().max(32_768), z.record(z.string().max(512), z.unknown())]).optional(),
  moderatorReason: z.enum(CANCEL_REASONS).optional(),
  detail: boundedString({ min: 1, max: 500 }).optional(),
});
export type ApplyCancelInput = z.input<typeof applyCancelInput>;

export const applyCancelOutput = strictObject({
  auctionId: uuidv7String(),
  revision: revision(),
  hostCancel: protocolEnvelopeBaseSchema,
});
export type ApplyCancelOutput = z.output<typeof applyCancelOutput>;

export const receiveAuctionInput = strictObject({
  envelope: z.union([z.string().max(32_768), z.record(z.string().max(512), z.unknown())]),
  via: z.string().min(1).max(64).optional(),
});
export type ReceiveAuctionInput = z.input<typeof receiveAuctionInput>;

export const receiveAuctionOutput = strictObject({
  auctionId: uuidv7String(),
  accepted: z.boolean(),
  quarantined: z.boolean().optional(),
  code: z.string().max(128).optional(),
  status: z.enum(AUCTION_STATUSES),
});
export type ReceiveAuctionOutput = z.output<typeof receiveAuctionOutput>;

export const adjustEndInput = strictObject({
  auctionId: uuidv7String(),
  newEndsAt: timestamp(),
  expectedExtensionCount: z.int().min(0).max(MAX_EXTENSIONS),
  fenceToken: z.int().min(0).max(Number.MAX_SAFE_INTEGER),
});
export type AdjustEndInput = z.input<typeof adjustEndInput>;

export const adjustEndOutput = strictObject({
  auctionId: uuidv7String(),
  currentEndsAt: timestamp(),
  extensionCount: z.int().min(0).max(MAX_EXTENSIONS),
});
export type AdjustEndOutput = z.output<typeof adjustEndOutput>;

export const markClosedInput = strictObject({
  auctionId: uuidv7String(),
  fenceToken: z.int().min(0).max(Number.MAX_SAFE_INTEGER),
  readoptedResultCid: cidString().optional(),
});
export type MarkClosedInput = z.input<typeof markClosedInput>;

export const markClosedOutput = strictObject({
  auctionId: uuidv7String(),
  revision: revision(),
});
export type MarkClosedOutput = z.output<typeof markClosedOutput>;

export const freezeAuctionInput = strictObject({
  auctionId: uuidv7String(),
  lostWindow: strictObject({
    from: timestamp(),
    to: timestamp(),
  }),
  cause: z.enum(FREEZE_CAUSES),
});
export type FreezeAuctionInput = z.input<typeof freezeAuctionInput>;

export const freezeAuctionOutput = strictObject({
  auctionId: uuidv7String(),
  status: z.literal('frozen'),
  frozenAt: timestamp(),
  causes: z.array(z.enum(FREEZE_CAUSES)).min(1).max(2),
});
export type FreezeAuctionOutput = z.output<typeof freezeAuctionOutput>;

export const getPublicAuctionInput = strictObject({
  auctionId: uuidv7String(),
});

export const getPublicAuctionOutput = strictObject({
  auction: auctionPublicProjectionSchema,
  softCloseRulesVersion: z.string().min(1).max(32),
  listingCid: cidString().optional(),
  listingEditedAfterBids: z.boolean(),
  host: strictObject({
    relayId: hostRelayIdSchema(),
    name: z.string().max(128),
    policyUrl: z.string().max(512).optional(),
  }),
  hostTime: timestamp(),
});
export type GetPublicAuctionOutput = z.output<typeof getPublicAuctionOutput>;

export const listMineAuctionsInput = strictObject({
  status: z.enum(AUCTION_STATUSES).optional(),
  cursor: z.string().max(512).optional(),
  limit: z.int().min(1).max(50).optional(),
});

export const listMineAuctionsOutput = strictObject({
  items: z.array(auctionSellerViewSchema).max(200),
  nextCursor: z.string().max(512).optional(),
});
export type ListMineAuctionsOutput = z.output<typeof listMineAuctionsOutput>;

export const editLockInput = strictObject({
  listingId: uuidv7String(),
});

export const editLockOutput = strictObject({
  locked: z.boolean(),
  bidCount: z.int().min(0),
  lastKnownAt: timestamp().optional(),
  auctionId: uuidv7String().optional(),
});
export type EditLockOutput = z.output<typeof editLockOutput>;

// ------------------------------------------------------------------ Events produced & consumed

export const auctionScheduledPayloadSchema = strictObject({
  auctionId: uuidv7String(),
  listingId: uuidv7String(),
  listingCid: cidString(),
  sellerId: z.string().min(8).max(128),
  hostRelayId: hostRelayIdSchema(),
  startsAt: timestamp(),
  scheduledEndsAt: timestamp(),
  currency: currencyCode(),
  startPrice: positiveMoney(),
  reserveCommitment: cidString().optional(),
  softCloseRulesVersion: z.string().min(1).max(32),
  termsCid: cidString(),
});
export const auctionScheduledEvent = defineEvent('auctions.auction.scheduled', 1, 'P0', auctionScheduledPayloadSchema);

export const auctionOpenedEventPayloadSchema = strictObject({
  auctionId: uuidv7String(),
  sellerId: z.string().min(8).max(128),
  hostRelayId: hostRelayIdSchema(),
  openedAt: timestamp(),
  currentEndsAt: timestamp(),
  openedCid: cidString(),
});
export const auctionOpenedEvent = defineEvent('auctions.auction.opened', 1, 'P0', auctionOpenedEventPayloadSchema);

export const auctionCancelledPayloadSchema = strictObject({
  auctionId: uuidv7String(),
  listingId: uuidv7String().optional(),
  sellerId: z.string().min(8).max(128),
  reason: z.enum(CANCEL_REASONS),
  bidCount: z.int().min(0),
  hostCancelCid: cidString().optional(),
});
export const auctionCancelledEvent = defineEvent('auctions.auction.cancelled', 1, 'P0', auctionCancelledPayloadSchema);

export const auctionFrozenPayloadSchema = strictObject({
  auctionId: uuidv7String(),
  listingId: uuidv7String().optional(),
  sellerId: z.string().min(8).max(128),
  hostRelayId: hostRelayIdSchema(),
  lostWindow: strictObject({
    from: timestamp(),
    to: timestamp(),
  }),
  causes: z.array(z.enum(FREEZE_CAUSES)).max(16).optional(),
  frozenAt: timestamp(),
  announcementCid: cidString().optional(),
  localStatus: z.enum(AUCTION_STATUSES).optional(),
});
export const auctionFrozenEvent = defineEvent('auctions.auction.frozen', 1, 'P0', auctionFrozenPayloadSchema);

// Consumed event views (owned by sibling modules)
export const listingUnpublishedView = defineEvent('bazaar.listing.unpublished', 1, 'P0', z.object({ listingId: uuidv7String() }));
export const listingExpiredView = defineEvent('bazaar.listing.expired', 1, 'P0', z.object({ listingId: uuidv7String() }));
export const auctionClosedReserveView = defineEvent(
  'auctions.auction.closed',
  1,
  'P0',
  z.object({
    auctionId: uuidv7String(),
    resultId: uuidv7String().optional(),
    outcome: z.enum(['won', 'unsold']).optional(),
  }),
);
export const bidPlacedReserveView = defineEvent(
  'auctions.bid.placed',
  1,
  'P2',
  z.object({
    auctionId: uuidv7String(),
    listingId: uuidv7String().optional(),
    sellerId: z.string().min(8).max(128).optional(),
    newPrice: positiveMoney(),
    seq: z.int().min(1),
    bidCount: z.int().min(1),
    reserveMet: z.boolean(),
    hostTime: timestamp(),
  }),
);
export const deletionCompletedReserveView = defineEvent(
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

export const AUCTION_FIELD_CLASSIFICATION = Object.freeze({
  id: { class: 'P0' },
  tenantId: { class: 'P0' },
  listingId: { class: 'P0' },
  listingCid: { class: 'P0' },
  listingCidHistory: { class: 'P0' },
  sellerId: { class: 'P2' },
  hostRelayId: { class: 'P0' },
  hostKeyId: { class: 'P0' },
  currency: { class: 'P0' },
  startPrice: { class: 'P0' },
  reserveCommitment: { class: 'P0' },
  reservePrice: { class: 'P3' },
  reserveSalt: { class: 'P3' },
  incrementTable: { class: 'P0' },
  softCloseRulesVersion: { class: 'P0' },
  startsAt: { class: 'P0' },
  scheduledEndsAt: { class: 'P0' },
  acceptBy: { class: 'P0' },
  currentEndsAt: { class: 'P0' },
  extensionCount: { class: 'P0' },
  currentPrice: { class: 'P0' },
  bidCount: { class: 'P0' },
  lastBidSeq: { class: 'P0' },
  lastKnownAt: { class: 'P2' },
  reserveMet: { class: 'P0' },
  termsCid: { class: 'P0' },
  hostAcceptanceCid: { class: 'P0' },
  openedCid: { class: 'P0' },
  hostCancelCid: { class: 'P0' },
  pushOptIn: { class: 'P2' },
  status: { class: 'P0' },
  cancelReason: { class: 'P0' },
  syncState: { class: 'P2' },
  freeze: { class: 'P0' },
  createdAt: { class: 'P0' },
} as const);

export {
  AUCTION_CANCEL_STATEMENT_TYPE,
  AUCTION_OPENED_STATEMENT_TYPE,
  AUCTION_TERMS_STATEMENT_TYPE,
  HOST_ACCEPTANCE_STATEMENT_TYPE,
  HOST_CANCEL_STATEMENT_TYPE,
};
