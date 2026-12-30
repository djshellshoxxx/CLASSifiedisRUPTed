// F04.S01.M02 Bidding: domain schemas, repositories, command/query I/O and events (PS-033).
import {
  boundedString,
  decodableDid,
  defineEvent,
  defineRepo,
  revision,
  strictObject,
  timestamp,
  uuidv7String,
  z,
} from '@classrup/kernel';
import { extensionEnvelopeSchema } from '../../auction_integrity/sniping/index.ts';
import {
  auctionSyncMapSchema,
  cidString,
  positiveMoney,
  protocolEnvelopeBaseSchema,
  saltString,
  signatureString,
} from '../reserve/index.ts';
import { BID_KINDS, BID_STATUSES } from './constants.ts';

export const aliasString = () => z.string().regex(/^[A-Z2-7]{6}$/, { message: 'INVALID_ALIAS' });

export const hostAckSchema = strictObject({
  auctionTermsCid: cidString(),
  hostKeyId: decodableDid(),
  acceptedAtClaim: timestamp(),
});
export type HostAck = z.output<typeof hostAckSchema>;

export const relayReceiptSchema = strictObject({
  type: z.literal('classrup.platform.relay_receipt/v1').optional(),
  relayId: z.string().min(1).max(255),
  keyId: z.string().min(8).max(128),
  destination: z.string().min(1).max(512),
  digest: cidString(),
  receivedAt: timestamp(),
  epoch: z.int().min(0),
  seq: z.int().min(1),
  sig: signatureString(),
});
export type RelayReceipt = z.output<typeof relayReceiptSchema>;

export const ledgerHeadSchema = strictObject({
  seq: z.int().min(0),
  hash: cidString(),
});
export type LedgerHead = z.output<typeof ledgerHeadSchema>;

export const bidPayloadSchema = strictObject({
  bidId: uuidv7String().optional(),
  auctionId: uuidv7String(),
  termsCid: cidString(),
  kind: z.enum(['manual', 'proxy']),
  amount: positiveMoney().optional(),
  maxAmount: positiveMoney().optional(),
  bidderId: decodableDid().optional(),
  clientNonce: saltString().optional(),
  sealedPrivate: z.unknown().optional(),
  hostAck: hostAckSchema,
  createdAtClaim: timestamp(),
  notAfter: timestamp(),
  mailboxHint: z.string().min(1).max(255),
  pushOptIn: z.boolean(),
});
export type BidPayload = z.output<typeof bidPayloadSchema>;

export const bidReceiptPayloadSchema = strictObject({
  auctionId: uuidv7String(),
  termsCid: cidString(),
  bidCid: cidString(),
  alias: aliasString(),
  kind: z.enum(BID_KINDS),
  amount: positiveMoney().optional(),
  seq: z.int().min(1).optional(),
  hostTime: timestamp(),
  currentPrice: positiveMoney(),
  leaderAlias: aliasString(),
  reserveMet: z.boolean(),
  bidCount: z.int().min(0),
  currentEndsAt: timestamp(),
  prevHash: cidString().nullable().optional(),
  hash: cidString().optional(),
  head: ledgerHeadSchema,
  extension: extensionEnvelopeSchema.optional(),
});
export type BidReceiptPayload = z.output<typeof bidReceiptPayloadSchema>;

export const bidRetractionPayloadSchema = strictObject({
  auctionId: uuidv7String(),
  bidCid: cidString(),
  reason: boundedString({ min: 1, max: 500 }),
  notAfter: timestamp(),
});
export type BidRetractionPayload = z.output<typeof bidRetractionPayloadSchema>;

export const retractionReceiptPayloadSchema = strictObject({
  auctionId: uuidv7String(),
  termsCid: cidString().optional(),
  retractionCid: cidString(),
  retractedBidCid: cidString(),
  seq: z.int().min(1),
  hostTime: timestamp(),
  newPrice: positiveMoney().optional(),
  newLeaderAlias: aliasString().optional(),
  head: ledgerHeadSchema,
});
export type RetractionReceiptPayload = z.output<typeof retractionReceiptPayloadSchema>;

export const bidOutbidStatementPayloadSchema = strictObject({
  auctionId: uuidv7String(),
  termsCid: cidString(),
  outbidBidCid: cidString(),
  newPrice: positiveMoney(),
  seq: z.int().min(1),
  headHash: cidString(),
  currentEndsAt: timestamp(),
});
export type BidOutbidStatementPayload = z.output<typeof bidOutbidStatementPayloadSchema>;

export const bidSchema = strictObject({
  id: uuidv7String(),
  tenantId: uuidv7String(),
  auctionId: uuidv7String(),
  termsCid: cidString(),
  bidderId: z.string().min(8).max(128),
  alias: aliasString(),
  kind: z.enum(BID_KINDS),
  amount: positiveMoney().optional(),
  maxAmount: positiveMoney().optional(),
  hostAck: hostAckSchema,
  clientNonce: saltString(),
  createdAtClaim: timestamp(),
  notAfter: timestamp(),
  mailboxHint: z.string().min(1).max(255),
  pushOptIn: z.boolean(),
  bidCid: cidString(),
  seq: z.int().min(1).optional(),
  hostTime: timestamp().optional(),
  prevHash: cidString().nullable().optional(),
  hash: cidString().optional(),
  receiptCid: cidString().optional(),
  receiptEnvelope: protocolEnvelopeBaseSchema.optional(),
  relayReceipt: relayReceiptSchema.optional(),
  extensionCid: cidString().optional(),
  status: z.enum(BID_STATUSES),
  rejectCode: z.string().max(128).optional(),
  possiblyLostAfterRestore: z.boolean().optional(),
  pseudonymized: z.boolean().optional(),
});
export type BidData = z.output<typeof bidSchema>;

export const bidRepo = defineRepo({
  type: 'auctions.bid',
  schema: bidSchema,
  indexes: {
    auction: (d) => d.auctionId,
    bidder: (d) => d.bidderId,
    status: (d) => d.status,
    auctionSeq: (d) => (d.seq !== undefined ? `${d.auctionId}\u0001${String(d.seq).padStart(10, '0')}` : null),
  },
});

export const bidIdempotencySchema = strictObject({
  key: z.string().min(1).max(256),
  auctionId: uuidv7String(),
  bidderId: z.string().min(8).max(128),
  clientNonce: saltString(),
  requestDigest: cidString(),
  receipt: protocolEnvelopeBaseSchema,
  relayReceipt: relayReceiptSchema,
  minNextBid: positiveMoney(),
  expiresAt: timestamp(),
});
export type BidIdempotencyData = z.output<typeof bidIdempotencySchema>;

export const bidIdempotencyRepo = defineRepo({
  type: 'auctions.bid_idempotency',
  schema: bidIdempotencySchema,
  indexes: {
    auction: (d) => d.auctionId,
    expiresAt: (d) => d.expiresAt,
  },
});

export const bidAliasSecretSchema = strictObject({
  auctionId: uuidv7String(),
  secret: z.string().min(16).max(128),
  createdAt: timestamp(),
});
export type BidAliasSecretData = z.output<typeof bidAliasSecretSchema>;

export const bidAliasSecretRepo = defineRepo({
  type: 'auctions.bid_alias_secret',
  schema: bidAliasSecretSchema,
  indexes: {},
});

export const bidQuarantineSchema = strictObject({
  auctionId: z.string().min(1).max(64),
  statementCid: z.string().min(1).max(128),
  statementType: z.string().min(1).max(128),
  reason: z.string().min(1).max(64),
  receivedAt: timestamp(),
  envelope: z.unknown(),
});
export type BidQuarantineData = z.output<typeof bidQuarantineSchema>;

export const bidQuarantineRepo = defineRepo({
  type: 'auctions.bid_quarantine',
  schema: bidQuarantineSchema,
  indexes: {
    auction: (d) => d.auctionId,
  },
});

// ------------------------------------------------------------------ Command & Query I/O

export const bidViewSchema = bidSchema.extend({ revision: revision() });
export type BidView = z.output<typeof bidViewSchema>;

export const submitBidInput = strictObject({
  auctionId: uuidv7String(),
  amount: positiveMoney().optional(),
  maxAmount: positiveMoney().optional(),
  acceptHostKeyId: decodableDid(),
  mailboxHint: z.string().min(1).max(255).optional(),
  clientNonce: saltString().optional(),
});
export type SubmitBidInput = z.input<typeof submitBidInput>;

export const submitBidOutput = strictObject({
  bidId: uuidv7String(),
  status: z.enum(BID_STATUSES),
  notAfter: timestamp(),
  receipt: protocolEnvelopeBaseSchema.optional(),
  relayReceipt: relayReceiptSchema.optional(),
  minNextBid: positiveMoney(),
});
export type SubmitBidOutput = z.output<typeof submitBidOutput>;

export const placeBidInput = strictObject({
  bidEnvelope: z.union([z.string().max(32_768), z.record(z.string().max(512), z.unknown())]),
});
export type PlaceBidInput = z.input<typeof placeBidInput>;

export const placeBidOutput = strictObject({
  receipt: protocolEnvelopeBaseSchema,
  relayReceipt: relayReceiptSchema,
  minNextBid: positiveMoney(),
});
export type PlaceBidOutput = z.output<typeof placeBidOutput>;

export const retractBidInput = strictObject({
  auctionId: uuidv7String(),
  bidId: uuidv7String(),
  reason: boundedString({ min: 1, max: 500 }),
});
export type RetractBidInput = z.input<typeof retractBidInput>;

export const retractBidOutput = strictObject({
  retractionCid: cidString(),
  syncState: auctionSyncMapSchema,
  receipt: protocolEnvelopeBaseSchema.optional(),
});
export type RetractBidOutput = z.output<typeof retractBidOutput>;

export const applyRetractionInput = strictObject({
  retractionEnvelope: z.union([z.string().max(32_768), z.record(z.string().max(512), z.unknown())]),
});
export type ApplyRetractionInput = z.input<typeof applyRetractionInput>;

export const applyRetractionOutput = strictObject({
  receipt: protocolEnvelopeBaseSchema,
  relayReceipt: relayReceiptSchema,
});
export type ApplyRetractionOutput = z.output<typeof applyRetractionOutput>;

export const receiveBidInput = strictObject({
  envelope: z.union([z.string().max(32_768), z.record(z.string().max(512), z.unknown())]),
  via: z.string().min(1).max(64).optional(),
});
export type ReceiveBidInput = z.input<typeof receiveBidInput>;

export const receiveBidOutput = strictObject({
  bidId: uuidv7String().optional(),
  accepted: z.boolean(),
  quarantined: z.boolean().optional(),
  code: z.string().max(128).optional(),
  status: z.enum(BID_STATUSES).optional(),
});
export type ReceiveBidOutput = z.output<typeof receiveBidOutput>;

export const freezeBidActivityInput = strictObject({
  lostWindow: strictObject({
    from: timestamp(),
    to: timestamp(),
  }),
});
export type FreezeBidActivityInput = z.input<typeof freezeBidActivityInput>;

export const freezeBidActivityOutput = strictObject({
  frozenAuctionIds: z.array(uuidv7String()).max(500),
});
export type FreezeBidActivityOutput = z.output<typeof freezeBidActivityOutput>;

export const publicLedgerEntrySchema = strictObject({
  seq: z.int().min(1),
  alias: aliasString(),
  amount: positiveMoney().optional(),
  kind: z.enum(BID_KINDS),
  hostTime: timestamp(),
  bidCid: cidString(),
  hash: cidString(),
});
export type PublicLedgerEntry = z.output<typeof publicLedgerEntrySchema>;

export const listBidsForAuctionInput = strictObject({
  auctionId: uuidv7String(),
  cursor: z.string().max(512).optional(),
  limit: z.int().min(1).max(100).optional(),
});

export const listBidsForAuctionOutput = strictObject({
  items: z.array(publicLedgerEntrySchema).max(500),
  head: strictObject({
    seq: z.int().min(0),
    hash: cidString(),
    hostSig: signatureString().optional(),
  }),
  nextCursor: z.string().max(512).optional(),
});
export type ListBidsForAuctionOutput = z.output<typeof listBidsForAuctionOutput>;

export const listMyBidsInput = strictObject({
  status: z.enum(BID_STATUSES).optional(),
  cursor: z.string().max(512).optional(),
  limit: z.int().min(1).max(50).optional(),
});

export const listMyBidsOutput = strictObject({
  items: z.array(bidViewSchema).max(500),
  nextCursor: z.string().max(512).optional(),
});
export type ListMyBidsOutput = z.output<typeof listMyBidsOutput>;

export const verifyLedgerInput = strictObject({
  auctionId: uuidv7String(),
});

export const verifyLedgerOutput = strictObject({
  consistentWithReceipts: z.boolean(),
  firstBrokenSeq: z.int().min(1).optional(),
  receiptsChecked: z.int().min(0),
  scope: z.literal('own_receipts_only'),
});
export type VerifyLedgerOutput = z.output<typeof verifyLedgerOutput>;

// ------------------------------------------------------------------ Events produced & consumed

export const bidPlacedPayloadSchema = strictObject({
  auctionId: uuidv7String(),
  listingId: uuidv7String().optional(),
  sellerId: z.string().min(8).max(128),
  bidId: uuidv7String().optional(),
  bidCid: cidString(),
  alias: aliasString(),
  bidderId: z.string().min(8).max(128).optional(),
  kind: z.enum(BID_KINDS),
  amount: positiveMoney().optional(),
  newPrice: positiveMoney(),
  seq: z.int().min(1),
  bidCount: z.int().min(1),
  leaderChanged: z.boolean(),
  reserveMet: z.boolean(),
  atMinNextBid: z.boolean().optional(),
  hostTime: timestamp(),
});
export const bidPlacedEvent = defineEvent('auctions.bid.placed', 1, 'P2', bidPlacedPayloadSchema);

export const bidOutbidPayloadSchema = strictObject({
  auctionId: uuidv7String(),
  outbidBidId: uuidv7String(),
  outbidderId: z.string().min(8).max(128),
  newPrice: positiveMoney(),
  seq: z.int().min(1),
});
export const bidOutbidEvent = defineEvent('auctions.bid.outbid', 1, 'P2', bidOutbidPayloadSchema);

export const bidRetractedPayloadSchema = strictObject({
  auctionId: uuidv7String(),
  bidId: uuidv7String(),
  bidderId: z.string().min(8).max(128),
  alias: aliasString(),
  newPrice: positiveMoney().optional(),
  newLeaderAlias: aliasString().optional(),
  seq: z.int().min(1),
  hostTime: timestamp(),
});
export const bidRetractedEvent = defineEvent('auctions.bid.retracted', 1, 'P2', bidRetractedPayloadSchema);

// Consumed event views
export const bidsAuctionOpenedView = defineEvent('auctions.auction.opened', 1, 'P0', z.object({ auctionId: uuidv7String() }));
export const bidsAuctionClosedView = defineEvent(
  'auctions.auction.closed',
  1,
  'P0',
  z.object({ auctionId: uuidv7String(), outcome: z.enum(['won', 'unsold']).optional() }),
);
export const bidsAuctionWonView = defineEvent(
  'auctions.auction.won',
  1,
  'P2',
  z.object({
    auctionId: uuidv7String(),
    winnerId: z.string().min(8).max(128).optional(),
    winnerAlias: aliasString().optional(),
    winningBidId: uuidv7String().optional(),
  }),
);
export const bidsAuctionCancelledView = defineEvent('auctions.auction.cancelled', 1, 'P0', z.object({ auctionId: uuidv7String() }));
export const bidsAuctionExtendedView = defineEvent(
  'auctions.auction.extended',
  1,
  'P0',
  z.object({ auctionId: uuidv7String(), newEndsAt: timestamp() }),
);
export const bidsAuctionFrozenView = defineEvent(
  'auctions.auction.frozen',
  1,
  'P0',
  z.object({
    auctionId: uuidv7String(),
    lostWindow: strictObject({ from: timestamp(), to: timestamp() }),
  }),
);
export const bidsResultVoidedView = defineEvent('auctions.result.voided', 1, 'P2', z.object({ auctionId: uuidv7String() }));
export const bidsDeletionCompletedView = defineEvent(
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

export const BID_FIELD_CLASSIFICATION = Object.freeze({
  id: { class: 'P2' },
  tenantId: { class: 'P0' },
  auctionId: { class: 'P0' },
  termsCid: { class: 'P0' },
  bidderId: { class: 'P3' },
  alias: { class: 'P0' },
  kind: { class: 'P0' },
  amount: { class: 'P0' },
  maxAmount: { class: 'P3' },
  hostAck: { class: 'P2' },
  clientNonce: { class: 'P3' },
  createdAtClaim: { class: 'P2' },
  notAfter: { class: 'P2' },
  mailboxHint: { class: 'P2' },
  pushOptIn: { class: 'P2' },
  bidCid: { class: 'P0' },
  seq: { class: 'P0' },
  hostTime: { class: 'P0' },
  prevHash: { class: 'P0' },
  hash: { class: 'P0' },
  receiptCid: { class: 'P2' },
  relayReceipt: { class: 'P2' },
  extensionCid: { class: 'P0' },
  status: { class: 'P2' },
} as const);
