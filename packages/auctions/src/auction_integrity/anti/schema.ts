// F04.S02.M01 Anti-shill controls: domain schemas, repositories, command/query I/O and events (PS-036).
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
import {
  ALLOW_LIST_COVERED_REASONS,
  ALLOW_LIST_MAX_REASON_CP,
  ALLOW_LIST_MIN_REASON_CP,
  SHILL_ALL_REASONS,
  SHILL_MAX_HEURISTIC_SCORE,
  SHILL_SCORING_VERSION,
  SHILL_STATUSES,
  SHILL_VERDICTS,
} from './constants.ts';

export const shillEvidenceItemSchema = strictObject({
  type: z.string().min(1).max(64),
  ref: z.string().min(1).max(256),
  ageSeconds: z.int().min(0),
});
export type ShillEvidenceItem = z.output<typeof shillEvidenceItemSchema>;

export const shillCheckSchema = strictObject({
  id: uuidv7String(),
  tenantId: uuidv7String(),
  auctionId: uuidv7String(),
  subjectId: z.string().min(8).max(128),
  verdict: z.enum(SHILL_VERDICTS),
  reasons: z.array(z.enum(SHILL_ALL_REASONS)).min(1).max(8),
  evidence: z.array(shillEvidenceItemSchema).max(10),
  score: z.int().min(0).max(100),
  scoringVersion: z.string().min(1).max(32),
  triggerBidSeq: z.int().min(1).optional(),
  status: z.enum(SHILL_STATUSES),
  reviewId: uuidv7String().optional(),
  decidedAt: timestamp(),
  retentionClass: z.enum(['RET-EVIDENCE', 'RET-SHORT']),
});
export type ShillCheckData = z.output<typeof shillCheckSchema>;

export const shillCheckRepo = defineRepo({
  type: 'auctions.shill_check',
  schema: shillCheckSchema,
  indexes: {
    auction: (d) => d.auctionId,
    subject: (d) => d.subjectId,
    status: (d) => d.status,
    auctionSubject: (d) => `${d.auctionId}\u0001${d.subjectId}`,
  },
});

export const shillAllowListSchema = strictObject({
  id: uuidv7String(),
  tenantId: uuidv7String(),
  auctionId: uuidv7String(),
  bidderId: z.string().min(8).max(128),
  coveredReasons: z.array(z.enum(ALLOW_LIST_COVERED_REASONS)).min(1).max(2),
  reason: boundedString({ min: ALLOW_LIST_MIN_REASON_CP, max: ALLOW_LIST_MAX_REASON_CP }),
  grantedBy: z.string().min(8).max(128),
  grantedAt: timestamp(),
  expiresAt: timestamp(),
});
export type ShillAllowListData = z.output<typeof shillAllowListSchema>;

export const shillAllowListRepo = defineRepo({
  type: 'auctions.shill_allow_list',
  schema: shillAllowListSchema,
  indexes: {
    auction: (d) => d.auctionId,
    auctionBidder: (d) => `${d.auctionId}\u0001${d.bidderId}`,
  },
});

export const linkageAttestationEntrySchema = strictObject({
  peerDid: z.string().min(8).max(128),
  attestationId: z.string().min(1).max(128),
  dualSigned: z.boolean(),
  revokedAt: timestamp().optional(),
});

export const shillLinkageCacheSchema = strictObject({
  did: z.string().min(8).max(128),
  activeKeys: z.array(z.string().min(8).max(128)).max(64),
  revokedKeys: z.array(z.string().min(8).max(128)).max(128),
  removedKeys: z.array(z.string().min(8).max(128)).max(128),
  attestations: z.array(linkageAttestationEntrySchema).max(128),
  hostRegisteredWith: z.array(strictObject({ peerDid: z.string().min(8).max(128), ref: z.string().min(1).max(128) })).max(128),
  refreshedAt: timestamp(),
});
export type ShillLinkageCacheData = z.output<typeof shillLinkageCacheSchema>;

export const shillLinkageCacheRepo = defineRepo({
  type: 'auctions.shill_linkage_cache',
  schema: shillLinkageCacheSchema,
  indexes: {
    did: (d) => d.did,
    refreshedAt: (d) => d.refreshedAt,
  },
});

export const shillActivitySchema = strictObject({
  id: z.string().min(1).max(128),
  auctionId: uuidv7String(),
  sellerId: z.string().min(8).max(128),
  subjectId: z.string().min(8).max(128),
  kind: z.enum(['bid', 'auto', 'retraction', 'outbid', 'closed', 'won']),
  seq: z.int().min(0),
  leaderChanged: z.boolean().optional(),
  atMinNextBid: z.boolean().optional(),
  followedByAuto: z.boolean().optional(),
  winnerId: z.string().min(8).max(128).optional(),
  at: timestamp(),
});
export type ShillActivityData = z.output<typeof shillActivitySchema>;

export const shillActivityRepo = defineRepo({
  type: 'auctions.shill_activity',
  schema: shillActivitySchema,
  indexes: {
    subject: (d) => d.subjectId,
    auction: (d) => d.auctionId,
    seller: (d) => d.sellerId,
    at: (d) => d.at,
  },
});

// ------------------------------------------------------------------ Command & Query I/O

export const shillCheckViewSchema = shillCheckSchema.extend({
  revision: revision(),
});
export type ShillCheckView = z.output<typeof shillCheckViewSchema>;

export const shillCheckInput = strictObject({
  auctionId: uuidv7String(),
  bidderId: z.string().min(8).max(128),
});
export type ShillCheckInput = z.input<typeof shillCheckInput>;

export const shillCheckOutput = strictObject({
  verdict: z.enum(['allow', 'deny']),
  checkId: uuidv7String().optional(),
  flags: z.array(z.literal('linkage_stale')).max(8).optional(),
});
export type ShillCheckOutput = z.output<typeof shillCheckOutput>;

export const shillScoreInput = strictObject({
  auctionId: uuidv7String(),
  bidderId: z.string().min(8).max(128),
  triggerBidSeq: z.int().min(1),
});
export type ShillScoreInput = z.input<typeof shillScoreInput>;

export const shillScoreOutput = strictObject({
  score: z.int().min(0).max(SHILL_MAX_HEURISTIC_SCORE),
  flagged: z.boolean(),
  checkId: uuidv7String().optional(),
  scoringVersion: z.literal(SHILL_SCORING_VERSION),
});
export type ShillScoreOutput = z.output<typeof shillScoreOutput>;

export const allowPairInput = strictObject({
  auctionId: uuidv7String(),
  bidderId: z.string().min(8).max(128),
  coveredReasons: z.array(z.enum(ALLOW_LIST_COVERED_REASONS)).min(1).max(2),
  reason: boundedString({ min: ALLOW_LIST_MIN_REASON_CP, max: ALLOW_LIST_MAX_REASON_CP }),
});
export type AllowPairInput = z.input<typeof allowPairInput>;

export const allowPairOutput = strictObject({
  allowListId: uuidv7String(),
  expiresAt: timestamp(),
});
export type AllowPairOutput = z.output<typeof allowPairOutput>;

export const listForReviewInput = strictObject({
  status: z.enum(['flagged', 'under_review']).optional(),
  reason: z.literal('linkage_stale').optional(),
  minScore: z.int().min(0).max(100).optional(),
  cursor: z.string().max(512).optional(),
  limit: z.int().min(1).max(50).optional(),
});

export const listForReviewOutput = strictObject({
  items: z.array(shillCheckViewSchema).max(200),
  nextCursor: z.string().max(512).optional(),
});
export type ListForReviewOutput = z.output<typeof listForReviewOutput>;

export const getPolicyInput = strictObject({
  hostRelayId: z.string().min(1).max(255),
});

export const getPolicyOutput = strictObject({
  controls: z.array(z.string().max(512)).max(64),
  limits: z.array(z.string().max(512)).max(64),
  scoringVersion: z.literal(SHILL_SCORING_VERSION),
  thresholds: strictObject({
    flag: z.literal(60),
    highPriority: z.literal(85),
  }),
  appealContact: z.string().max(512),
});
export type GetPolicyOutput = z.output<typeof getPolicyOutput>;

// ------------------------------------------------------------------ Events produced & consumed

export const shillSuspectedPayloadSchema = strictObject({
  checkId: uuidv7String(),
  auctionId: uuidv7String(),
  subjectId: z.string().min(8).max(128),
  score: z.int().min(60).max(SHILL_MAX_HEURISTIC_SCORE),
  reasons: z.array(z.enum(SHILL_ALL_REASONS)).min(1).max(8),
  triggerBidSeq: z.int().min(1),
  scoringVersion: z.literal(SHILL_SCORING_VERSION),
});
export const shillSuspectedEvent = defineEvent('auctions.shill.suspected', 1, 'P3', shillSuspectedPayloadSchema);

// Consumed event views
export const antiBidPlacedView = defineEvent(
  'auctions.bid.placed',
  1,
  'P2',
  z.object({
    auctionId: uuidv7String(),
    sellerId: z.string().min(8).max(128),
    bidderId: z.string().min(8).max(128).optional(),
    kind: z.enum(['manual', 'proxy', 'auto', 'retraction']),
    seq: z.int().min(1),
    leaderChanged: z.boolean().optional(),
    atMinNextBid: z.boolean().optional(),
    hostTime: timestamp(),
  }),
);
export const antiBidOutbidView = defineEvent(
  'auctions.bid.outbid',
  1,
  'P2',
  z.object({
    auctionId: uuidv7String(),
    outbidderId: z.string().min(8).max(128),
    seq: z.int().min(1),
  }),
);
export const antiBidRetractedView = defineEvent(
  'auctions.bid.retracted',
  1,
  'P2',
  z.object({
    auctionId: uuidv7String(),
    bidderId: z.string().min(8).max(128),
    seq: z.int().min(1),
    hostTime: timestamp(),
  }),
);
export const antiAuctionClosedView = defineEvent(
  'auctions.auction.closed',
  1,
  'P0',
  z.object({
    auctionId: uuidv7String(),
    sellerId: z.string().min(8).max(128),
    closedAtHost: timestamp(),
  }),
);
export const antiAuctionWonView = defineEvent(
  'auctions.auction.won',
  1,
  'P2',
  z.object({
    auctionId: uuidv7String(),
    sellerId: z.string().min(8).max(128),
    winnerId: z.string().min(8).max(128).optional(),
  }),
);
export const antiAuctionScheduledView = defineEvent(
  'auctions.auction.scheduled',
  1,
  'P0',
  z.object({
    auctionId: uuidv7String(),
    sellerId: z.string().min(8).max(128),
  }),
);
export const antiReviewOpenedView = defineEvent(
  'auctions.review.opened',
  1,
  'P3',
  z.object({
    reviewId: uuidv7String(),
    auctionId: uuidv7String(),
    triggers: z.array(z.object({ kind: z.string().max(64), ref: z.string().max(256) })).max(64),
  }),
);
export const antiReviewClosedView = defineEvent(
  'auctions.review.closed',
  1,
  'P3',
  z.object({
    reviewId: uuidv7String(),
    auctionId: uuidv7String(),
    confirmedCheckIds: z.array(uuidv7String()).max(64),
  }),
);
export const antiAttestationAddedView = defineEvent(
  'identity.attestation.added',
  1,
  'P2',
  z.object({
    kind: z.string().max(64),
    subjectDid: z.string().min(8).max(128),
    issuerDid: z.string().min(8).max(128),
    attestationId: z.string().min(1).max(128),
    dualSigned: z.boolean().optional(),
  }),
);
export const antiAttestationRevokedView = defineEvent(
  'identity.attestation.revoked',
  1,
  'P2',
  z.object({
    subjectDid: z.string().min(8).max(128),
    issuerDid: z.string().min(8).max(128).optional(),
    attestationId: z.string().min(1).max(128),
    revokedAt: timestamp(),
  }),
);
export const antiPortableDocPublishedView = defineEvent(
  'identity.portable_doc.published',
  1,
  'P0',
  z.object({
    did: z.string().min(8).max(128),
    activeKeys: z.array(z.string().max(128)).max(64).optional(),
    revokedKeys: z.array(z.string().max(128)).max(64).optional(),
    removedKeys: z.array(z.string().max(128)).max(64).optional(),
  }),
);
export const antiDeletionCompletedView = defineEvent(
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

export const SHILL_CHECK_CLASSIFICATION = Object.freeze({
  id: { class: 'P3' },
  tenantId: { class: 'P3' },
  auctionId: { class: 'P3' },
  subjectId: { class: 'P3' },
  verdict: { class: 'P3' },
  reasons: { class: 'P3' },
  evidence: { class: 'P3' },
  score: { class: 'P3' },
  scoringVersion: { class: 'P3' },
  triggerBidSeq: { class: 'P3' },
  status: { class: 'P3' },
  reviewId: { class: 'P3' },
  decidedAt: { class: 'P3' },
  retentionClass: { class: 'P3' },
} as const);
