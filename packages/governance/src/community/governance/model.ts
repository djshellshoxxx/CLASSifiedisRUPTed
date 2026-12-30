// Community governance (F18.S02.M01 / PS-147): schemas, repos, errors, events, state machines and pure helpers.
import {
  boundedString,
  canonicalJson,
  canonicalUtf8Length,
  decodableDid,
  defineErrors,
  defineEvent,
  defineMachine,
  defineRepo,
  digestBytes,
  sha256Hex,
  timestamp,
  uuidv7String,
  z,
  type AppError,
} from '@classrup/kernel';

export const GOVERNANCE_MODULE = 'F18.S02.M01';

export const POLICY_PROPOSAL_TYPE = 'classrup.governance.policy_proposal/v1';
export const POLICY_DECISION_TYPE = 'classrup.governance.policy_decision/v1';
export const POLICY_WITHDRAWAL_TYPE = 'classrup.governance.policy_withdrawal/v1';
export const POLICY_COSIGN_TYPE = 'classrup.governance.policy_cosign/v1';
export const AUTHORITY_LIST_TYPE = 'classrup.governance.authority_list/v1';
export const POLICY_COMMENT_TYPE = 'classrup.governance.policy_comment/v1';
export const COMMENT_TOMBSTONE_TYPE = 'classrup.federation.tombstone/v1';
export const COMMUNITY_RELAY_RECEIPT_SCHEMA = 'classrup.platform.relay_receipt/v1';

export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;
export const DEFAULT_COMMENT_PERIOD_HOURS = 336;
export const MIN_NORMAL_PERIOD_HOURS = 72;
export const MAX_PERIOD_HOURS = 720;
export const MIN_EXPEDITED_PERIOD_HOURS = 24;
export const AUTHORITY_MIN_TENURE_MS = 14 * DAY_MS;
export const OPENED_AT_CLOCK_SKEW_MS = 10 * 60_000;
export const DECISION_VALIDITY_MS = 30 * DAY_MS;
export const DECISION_PENDING_EXPIRY_MS = 60 * DAY_MS;
export const PENDING_TTL_MS = 30 * DAY_MS;
export const MAX_PROPOSED_CHANGE_BYTES = 16 * 1024;
export const MAX_STATEMENT_BYTES = 64 * 1024;
export const MAX_TARGET_REFS = 20;
export const MAX_ACTIVE_PROPOSALS = 20;
export const MAX_COMMENTS_PER_AUTHOR = 5;
export const MAX_ACK_COMMENT_CIDS = 500;
export const MAX_AUTHORITY_ENTRIES = 10;
export const MAX_USER_TRUSTED_PUBLISHERS = 10;
export const MAX_PENDING_STATEMENTS = 200;
export const MAX_RELAY_UPLOADS_PER_DAY = 50;
export const MAX_COMMENTS_PER_KEY_PER_HOUR = 10;
export const MAX_COMMENTS_PER_PREFIX_PER_DAY = 30;
export const NEW_KEY_AGE_MS = 7 * DAY_MS;
export const MAX_NEW_KEY_COMMENTS_PER_AUTHOR = 1;
export const MAX_NEW_KEY_COMMENTS_PER_PROPOSAL = 25;

export const GOVERNANCE_UI_STRINGS = Object.freeze({
  delegationNotice: 'a different key, not proof of a different person',
  pseudonymityNotice: 'pseudonymity is not anonymity',
  relayReceiptLabel: 'accepted for hosting by relay',
});

export const governanceErrors = defineErrors({
  GOVERNANCE_PROPOSAL_PERIOD_INVALID: { status: 422, retryable: false },
  GOVERNANCE_PROPOSAL_SELF_DECISION: { status: 403, retryable: false },
  GOVERNANCE_PROPOSAL_LIMIT: { status: 409, retryable: false },
  GOVERNANCE_PROPOSAL_NOT_VALID: { status: 412, retryable: false },
  GOVERNANCE_COMMENT_LIMIT: { status: 409, retryable: false },
  GOVERNANCE_AUTHORITY_LIST_INVALID: { status: 422, retryable: false },
  GOVERNANCE_TRUST_LIMIT: { status: 409, retryable: false },
});
export type GovernanceErrorCode = keyof typeof governanceErrors.codes;
export const governanceError = (code: GovernanceErrorCode, params?: Readonly<Record<string, unknown>>): AppError =>
  governanceErrors.make(code, params ? { params } : undefined);

export const uuid = uuidv7String;
export const principalDidSchema = decodableDid();

const plainText = (min: number, max: number) =>
  boundedString({ min, max }).refine((v) => !/[\p{Cc}\p{Cf}]/u.test(v), { params: { code: 'CONTROL_CHARACTER' } });

export const proposalTitleSchema = plainText(3, 120);
export const proposalSummarySchema = plainText(10, 2000);
export const changelogEntrySchema = plainText(10, 1000);
export const expeditedReasonSchema = plainText(10, 500);
export const rationaleSchema = plainText(10, 2000);
export const commentBodySchema = boundedString({ min: 1, max: 2000 }).refine(
  (v) => !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u.test(v),
  { params: { code: 'CONTROL_CHARACTER' } },
);
export const reasonKeySchema = z.string().regex(/^[a-z0-9_.]{3,120}$/);

export const targetTypeSchema = z.enum([
  'jurisdiction_profile',
  'prohibited_rule',
  'category',
  'platform_policy',
  'other',
]);
export type TargetType = z.output<typeof targetTypeSchema>;

export const trustScopeSchema = z.enum(['taxonomy', 'rules', 'profiles', 'proposals', 'transparency']);
export type TrustScope = z.output<typeof trustScopeSchema>;

export const proposalStatusSchema = z.enum([
  'draft',
  'open_for_comment',
  'decision_pending',
  'approved',
  'rejected',
  'withdrawn',
  'conflicted',
]);
export type ProposalStatus = z.output<typeof proposalStatusSchema>;

export const decisionOutcomeSchema = z.enum(['approved', 'rejected']);
export type DecisionOutcome = z.output<typeof decisionOutcomeSchema>;

export const authorityRoleSchema = z.enum(['decider', 'cosigner']);
export type AuthorityRole = z.output<typeof authorityRoleSchema>;

export const commentStatusSchema = z.enum(['visible', 'hidden', 'withdrawn']);
export type CommentStatus = z.output<typeof commentStatusSchema>;

export const pendingReasonSchema = z.enum([
  'untrusted_publisher',
  'paused_publisher',
  'owner_review',
  'decision_unavailable',
]);
export type PendingStatementReason = z.output<typeof pendingReasonSchema>;

export const pendingStatusSchema = z.enum(['pending', 'applied', 'discarded', 'refused']);
export type PendingStatementStatus = z.output<typeof pendingStatusSchema>;

export const communityRelayReceiptSchema = z.strictObject({
  schema: z.literal(COMMUNITY_RELAY_RECEIPT_SCHEMA),
  relayId: z.string().min(1).max(200),
  receivedAt: timestamp(),
  cid: z.string().min(1).max(200),
  keyId: z.string().min(1).max(200),
  sig: z.string().min(1).max(500),
});
export type CommunityRelayReceipt = z.output<typeof communityRelayReceiptSchema>;

export const looseEnvelopeSchema = z.looseObject({
  cid: z.string().min(1).max(200),
  type: z.string().min(1).max(200),
});

export const proposedChangeSchema = z.record(z.string().min(1).max(200), z.unknown());

export const policyProposalPayloadSchema = z.strictObject({
  proposalId: uuid(),
  publisherId: principalDidSchema,
  title: proposalTitleSchema,
  summary: proposalSummarySchema,
  targetType: targetTypeSchema,
  targetRefs: z.array(z.string().min(1).max(200)).min(1).max(MAX_TARGET_REFS),
  proposedChange: proposedChangeSchema,
  changeDigest: z.string().min(1).max(200),
  changelogEntry: changelogEntrySchema,
  commentPeriodHours: z.int().min(MIN_EXPEDITED_PERIOD_HOURS).max(MAX_PERIOD_HOURS),
  expedited: z.boolean(),
  expeditedReason: expeditedReasonSchema.optional(),
  coSignerId: principalDidSchema.optional(),
  cosignCid: z.string().min(1).max(200).optional(),
  openedAt: timestamp(),
});
export type PolicyProposalPayload = z.output<typeof policyProposalPayloadSchema>;

export const policyCosignPayloadSchema = z.strictObject({
  proposalId: uuid(),
  proposalCid: z.string().min(1).max(200),
  publisherId: principalDidSchema,
  coSignerId: principalDidSchema,
  changeDigest: z.string().min(1).max(200),
  cosignedAt: timestamp(),
});
export type PolicyCosignPayload = z.output<typeof policyCosignPayloadSchema>;

export const policyDecisionPayloadSchema = z.strictObject({
  proposalId: uuid(),
  proposalCid: z.string().min(1).max(200),
  publisherId: principalDidSchema,
  deciderId: principalDidSchema,
  outcome: decisionOutcomeSchema,
  rationale: rationaleSchema,
  targetType: targetTypeSchema,
  targetRefs: z.array(z.string().min(1).max(200)).min(1).max(MAX_TARGET_REFS),
  changeDigest: z.string().min(1).max(200),
  proposalReceipt: communityRelayReceiptSchema,
  acknowledgedCommentCids: z.array(z.string().min(1).max(200)).max(MAX_ACK_COMMENT_CIDS),
  decidedAt: timestamp(),
});
export type PolicyDecisionPayload = z.output<typeof policyDecisionPayloadSchema>;

export const policyWithdrawalPayloadSchema = z.strictObject({
  proposalId: uuid(),
  proposalCid: z.string().min(1).max(200),
  publisherId: principalDidSchema,
  reason: boundedString({ min: 1, max: 500 }).optional(),
  withdrawnAt: timestamp(),
});
export type PolicyWithdrawalPayload = z.output<typeof policyWithdrawalPayloadSchema>;

export const authorityEntryInputSchema = z.strictObject({
  key: principalDidSchema,
  role: authorityRoleSchema,
});
export type AuthorityEntryInput = z.output<typeof authorityEntryInputSchema>;

export const authorityEntryStoredSchema = z.strictObject({
  key: principalDidSchema,
  role: authorityRoleSchema,
  firstListedReceiptAt: timestamp(),
});
export type AuthorityEntryStored = z.output<typeof authorityEntryStoredSchema>;

export const authorityListPayloadSchema = z.strictObject({
  publisherId: principalDidSchema,
  version: z.int().min(1),
  entries: z.array(authorityEntryInputSchema).min(1).max(MAX_AUTHORITY_ENTRIES),
  createdAt: timestamp(),
});
export type AuthorityListPayload = z.output<typeof authorityListPayloadSchema>;

export const policyCommentPayloadSchema = z.strictObject({
  commentId: uuid(),
  proposalId: uuid(),
  proposalCid: z.string().min(1).max(200),
  authorId: principalDidSchema,
  body: commentBodySchema,
  createdAt: timestamp(),
});
export type PolicyCommentPayload = z.output<typeof policyCommentPayloadSchema>;

export const commentTombstonePayloadSchema = z.strictObject({
  target: z.string().min(1).max(200),
  reason: z.literal('author_withdrawal'),
  withdrawnAt: timestamp().optional(),
});
export type CommentTombstonePayload = z.output<typeof commentTombstonePayloadSchema>;

export const policyProposalRecordSchema = z.strictObject({
  tenantId: z.string().max(512),
  publisherId: principalDidSchema,
  title: proposalTitleSchema,
  summary: proposalSummarySchema,
  targetType: targetTypeSchema,
  targetRefs: z.array(z.string().min(1).max(200)).min(1).max(MAX_TARGET_REFS),
  proposedChange: proposedChangeSchema,
  changeDigest: z.string().min(1).max(200),
  changelogEntry: changelogEntrySchema,
  commentPeriodHours: z.int().min(MIN_EXPEDITED_PERIOD_HOURS).max(MAX_PERIOD_HOURS),
  expedited: z.boolean(),
  expeditedReason: expeditedReasonSchema.optional(),
  coSignerId: principalDidSchema.optional(),
  cosignCid: z.string().min(1).max(200).optional(),
  status: proposalStatusSchema,
  proposalCid: z.string().min(1).max(200).optional(),
  draftEnvelope: looseEnvelopeSchema.optional(),
  proposalEnvelope: looseEnvelopeSchema.optional(),
  openedAt: timestamp().optional(),
  plannedCommentEndsAt: timestamp().optional(),
  proposalReceipt: communityRelayReceiptSchema.optional(),
  commentEndsAt: timestamp().optional(),
  commentCount: z.int().min(0),
  outcome: decisionOutcomeSchema.optional(),
  rationale: rationaleSchema.optional(),
  deciderId: principalDidSchema.optional(),
  decisionCid: z.string().min(1).max(200).optional(),
  decisionEnvelope: looseEnvelopeSchema.optional(),
  decisionReceipt: communityRelayReceiptSchema.optional(),
  acknowledgedCommentCids: z.array(z.string().min(1).max(200)).max(MAX_ACK_COMMENT_CIDS).optional(),
  decidedAt: timestamp().optional(),
  validUntil: timestamp().optional(),
  withdrawalCid: z.string().min(1).max(200).optional(),
  withdrawalEnvelope: looseEnvelopeSchema.optional(),
  conflictCids: z.array(z.string().min(1).max(200)).max(100).optional(),
  statementCid: z.string().min(1).max(200).optional(),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type PolicyProposalData = z.output<typeof policyProposalRecordSchema>;
export type PolicyProposal = PolicyProposalData & { readonly id: string; readonly revision: number };

export const policyProposalRepo = defineRepo({
  type: 'governance.policy_proposal',
  schema: policyProposalRecordSchema,
  indexes: {
    publisher: (d) => d.publisherId,
    status: (d) => d.status,
    cid: (d) => d.proposalCid ?? '',
    targetType: (d) => d.targetType,
  },
});

export const policyCommentRecordSchema = z.strictObject({
  tenantId: z.string().max(512),
  proposalId: uuid(),
  proposalCid: z.string().min(1).max(200),
  authorId: principalDidSchema,
  body: commentBodySchema.optional(),
  status: commentStatusSchema,
  hiddenReasonKey: reasonKeySchema.optional(),
  statementCid: z.string().min(1).max(200),
  envelope: looseEnvelopeSchema.optional(),
  relayReceipt: communityRelayReceiptSchema.optional(),
  relayReceiptAt: timestamp().optional(),
  tombstoneCid: z.string().min(1).max(200).optional(),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type PolicyCommentData = z.output<typeof policyCommentRecordSchema>;
export type PolicyComment = PolicyCommentData & { readonly id: string; readonly revision: number };

export const policyCommentRepo = defineRepo({
  type: 'governance.policy_comment',
  schema: policyCommentRecordSchema,
  indexes: {
    proposal: (d) => d.proposalId,
    proposalCid: (d) => d.proposalCid,
    author: (d) => `${d.proposalId}|${d.authorId}`,
    cid: (d) => d.statementCid,
  },
});

export const policyCosignRecordSchema = z.strictObject({
  proposalId: uuid(),
  proposalCid: z.string().min(1).max(200),
  publisherId: principalDidSchema,
  coSignerId: principalDidSchema,
  changeDigest: z.string().min(1).max(200),
  cosignCid: z.string().min(1).max(200),
  envelope: looseEnvelopeSchema,
  receipt: communityRelayReceiptSchema.optional(),
  cosignedAt: timestamp(),
});
export type PolicyCosignData = z.output<typeof policyCosignRecordSchema>;

export const policyCosignRepo = defineRepo({
  type: 'governance.policy_cosign',
  schema: policyCosignRecordSchema,
  indexes: {
    proposalCid: (d) => d.proposalCid,
    cid: (d) => d.cosignCid,
  },
});

export const authorityListRecordSchema = z.strictObject({
  tenantId: z.string().max(512),
  publisherId: principalDidSchema,
  version: z.int().min(1),
  status: z.enum(['draft', 'active', 'superseded']),
  entries: z.array(authorityEntryStoredSchema).min(1).max(MAX_AUTHORITY_ENTRIES),
  addedKeys: z.array(principalDidSchema).max(MAX_AUTHORITY_ENTRIES),
  removedKeys: z.array(principalDidSchema).max(MAX_AUTHORITY_ENTRIES),
  statementCid: z.string().min(1).max(200).optional(),
  envelope: looseEnvelopeSchema.optional(),
  receipt: communityRelayReceiptSchema.optional(),
  anchoredAt: timestamp(),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type AuthorityListData = z.output<typeof authorityListRecordSchema>;

export const authorityListRepo = defineRepo({
  type: 'governance.authority_list',
  schema: authorityListRecordSchema,
  indexes: {
    publisher: (d) => d.publisherId,
    status: (d) => `${d.publisherId}|${d.status}`,
    cid: (d) => d.statementCid ?? '',
  },
});

export const trustedPublisherRecordSchema = z.strictObject({
  publisherDid: principalDidSchema,
  fingerprint: z.string().length(16),
  scopes: z.array(trustScopeSchema).min(1).max(5),
  pinnedScopes: z.array(trustScopeSchema).max(5),
  pinned: z.boolean(),
  paused: z.boolean(),
  addedVia: z.enum(['user_confirmation', 'bundled']),
  trustedAt: timestamp(),
  updatedAt: timestamp(),
});
export type TrustedPublisherData = z.output<typeof trustedPublisherRecordSchema>;

export const trustedPublisherRepo = defineRepo({
  type: 'governance.trusted_publisher',
  schema: trustedPublisherRecordSchema,
  indexes: {
    addedVia: (d) => d.addedVia,
  },
});

export const pendingStatementRecordSchema = z.strictObject({
  statementCid: z.string().min(1).max(200),
  statementType: z.string().min(1).max(200),
  scope: trustScopeSchema,
  publisherDid: principalDidSchema,
  targetKey: z.string().max(200).optional(),
  envelope: looseEnvelopeSchema,
  receipt: communityRelayReceiptSchema.optional(),
  reason: pendingReasonSchema,
  ownerModule: z.string().min(1).max(40),
  receivedAt: timestamp(),
  expiresAt: timestamp(),
  status: pendingStatusSchema,
  updatedAt: timestamp(),
});
export type PendingStatementData = z.output<typeof pendingStatementRecordSchema>;
export type PendingStatement = PendingStatementData & { readonly id: string; readonly revision: number };

export const pendingStatementRepo = defineRepo({
  type: 'governance.pending_statement',
  schema: pendingStatementRecordSchema,
  indexes: {
    cid: (d) => d.statementCid,
    publisher: (d) => d.publisherDid,
    status: (d) => d.status,
    scope: (d) => d.scope,
  },
});

export const communityRelayStatementSchema = z.strictObject({
  statementCid: z.string().min(1).max(200),
  statementType: z.string().min(1).max(200),
  publisherId: principalDidSchema,
  proposalId: uuid().optional(),
  proposalCid: z.string().min(1).max(200).optional(),
  kind: z.enum(['policy_proposal', 'policy_decision', 'policy_withdrawal', 'policy_cosign', 'authority_list']),
  envelope: looseEnvelopeSchema,
  receipt: communityRelayReceiptSchema,
  uploadedAt: timestamp(),
});
export type CommunityRelayStatement = z.output<typeof communityRelayStatementSchema>;

export const communityRelayStatementRepo = defineRepo({
  type: 'governance.community_relay_statement',
  schema: communityRelayStatementSchema,
  indexes: {
    cid: (d) => d.statementCid,
    proposalId: (d) => d.proposalId ?? '',
    publisherKind: (d) => `${d.publisherId}|${d.kind}`,
  },
});

export const communityRelayLogSchema = z.strictObject({
  timestamps: z.array(timestamp()).max(100000),
});
export const communityRelayLogRepo = defineRepo({
  type: 'governance.community_relay_log',
  schema: communityRelayLogSchema,
  indexes: {},
});

export const deletionPauseRepo = defineRepo({
  type: 'governance.community_deletion_pause',
  schema: z.strictObject({
    principalId: z.string().min(1).max(200),
    paused: z.boolean(),
    updatedAt: timestamp(),
  }),
  indexes: {},
});

// Events
export const policyProposalOpened = defineEvent(
  'governance.policy_proposal.opened',
  1,
  'P0',
  z.strictObject({
    proposalId: z.string().max(512),
    publisherId: z.string().max(512),
    targetType: targetTypeSchema,
    proposalStatementCid: z.string().max(512),
    plannedCommentEndsAt: timestamp(),
    commentEndsAt: timestamp().optional(),
  }),
);

export const policyProposalDecided = defineEvent(
  'governance.policy_proposal.decided',
  1,
  'P0',
  z.strictObject({
    proposalId: z.string().max(512),
    publisherId: z.string().max(512),
    deciderId: z.string().max(512).optional(),
    targetType: z.string().max(256),
    targetRefs: z.array(z.string().max(4096)).max(100000),
    outcome: z.enum(['approved', 'rejected', 'conflicted', 'withdrawn']),
    proposedChange: z.record(z.string().max(512), z.unknown()).optional(),
    proposedChangeCid: z.string().max(512).optional(),
    changeDigest: z.string().max(4096).optional(),
    proposalStatementCid: z.string().max(512).optional(),
    decisionCid: z.string().max(512).optional(),
    changelogEntry: z.string().max(4096).optional(),
    validUntil: z.string().max(64).optional(),
    scope: z.enum(['vault', 'relay']).optional(),
  }),
);

export const privacyDeletionRequestedEvent = defineEvent(
  'privacy.deletion.requested',
  1,
  'P3',
  z.strictObject({ principalId: z.string().max(512) }),
);

export const privacyDeletionCancelledEvent = defineEvent(
  'privacy.deletion.cancelled',
  1,
  'P3',
  z.strictObject({ principalId: z.string().max(512) }),
);

// State machines (PS-147-03)
export const proposalMachine = defineMachine({
  initial: 'draft',
  terminal: ['conflicted'],
  transitions: [
    { from: 'draft', to: 'open_for_comment', on: 'open' },
    { from: 'draft', to: 'withdrawn', on: 'discard' },
    { from: 'open_for_comment', to: 'decision_pending', on: 'period_ended' },
    { from: 'open_for_comment', to: 'withdrawn', on: 'withdraw' },
    { from: 'open_for_comment', to: 'approved', on: 'approve' },
    { from: 'open_for_comment', to: 'rejected', on: 'reject' },
    { from: 'decision_pending', to: 'approved', on: 'approve' },
    { from: 'decision_pending', to: 'rejected', on: 'reject' },
    { from: 'decision_pending', to: 'withdrawn', on: 'withdraw' },
    { from: 'approved', to: 'conflicted', on: 'conflict' },
    { from: 'rejected', to: 'conflicted', on: 'conflict' },
    { from: 'withdrawn', to: 'conflicted', on: 'conflict' },
  ],
});

export const pendingStatementMachine = defineMachine({
  initial: 'pending',
  terminal: ['applied', 'discarded', 'refused'],
  transitions: [
    { from: 'pending', to: 'applied', on: 'apply' },
    { from: 'pending', to: 'refused', on: 'refuse' },
    { from: 'pending', to: 'discarded', on: 'discard' },
  ],
});

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function encodeBase32Prefix(bytes: Uint8Array, length: number): string {
  let out = '';
  let buffer = 0;
  let bitsLeft = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bitsLeft += 8;
    while (bitsLeft >= 5 && out.length < length) {
      bitsLeft -= 5;
      out += BASE32_ALPHABET[(buffer >> bitsLeft) & 31]!;
    }
    if (out.length >= length) break;
  }
  if (out.length < length && bitsLeft > 0) {
    out += BASE32_ALPHABET[(buffer << (5 - bitsLeft)) & 31]!;
  }
  return out.slice(0, length);
}

/** First 16 RFC 4648 base32 characters of SHA-256 of the publisher DID key. */
export async function computePublisherFingerprint(publisherDid: string): Promise<string> {
  const digest = await digestBytes(publisherDid);
  return encodeBase32Prefix(digest, 16);
}

/** Deterministic content digest over RFC 8785 canonical JSON (`sha256-<hex>`). */
export async function computeContentDigest(value: unknown): Promise<string> {
  return `sha256-${await sha256Hex(canonicalJson(value))}`;
}

/** Restricts a proposedChange map to the requested targetRefs subset. */
export function restrictProposedChange(
  proposedChange: Readonly<Record<string, unknown>>,
  targetRefs: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const ref of [...new Set(targetRefs)].sort()) {
    if (Object.prototype.hasOwnProperty.call(proposedChange, ref)) {
      out[ref] = proposedChange[ref];
    }
  }
  return out;
}

export function utf8JsonLength(value: unknown): number {
  return canonicalUtf8Length(value);
}

export const STATEMENT_REGISTRY_ENTRIES = Object.freeze([
  { type: POLICY_PROPOSAL_TYPE, audience: 'public' as const, signerRole: 'publisher' as const, maxAgeMs: null },
  { type: POLICY_DECISION_TYPE, audience: 'public' as const, signerRole: 'delegated_decider' as const, maxAgeMs: null },
  { type: POLICY_WITHDRAWAL_TYPE, audience: 'public' as const, signerRole: 'publisher' as const, maxAgeMs: null },
  { type: POLICY_COSIGN_TYPE, audience: 'public' as const, signerRole: 'delegated_cosigner' as const, maxAgeMs: 60 * DAY_MS },
  { type: AUTHORITY_LIST_TYPE, audience: 'public' as const, signerRole: 'publisher' as const, maxAgeMs: null },
  { type: POLICY_COMMENT_TYPE, audience: 'community' as const, signerRole: 'comment_author' as const, maxAgeMs: 45 * DAY_MS },
  { type: COMMENT_TOMBSTONE_TYPE, audience: 'community' as const, signerRole: 'target_author' as const, maxAgeMs: null },
]);
