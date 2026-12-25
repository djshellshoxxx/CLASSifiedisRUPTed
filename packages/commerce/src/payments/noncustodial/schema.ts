import { defineErrors, defineMachine, minorAmountPattern, timestamp, uuidv7, z } from '@classrup/kernel';
import {
  canonicalizeBytes,
  decodeBase64url,
  ed25519VerifyStrict,
  encodeBase64url,
  publicKeyFromDid,
  sha256,
  sha256Base64url,
} from '@classrup/security';
import { classification } from '@classrup/privacy';

export const NONCUSTODIAL_MODULE = 'F09.S01.M01';

export const noncustodialErrors = defineErrors({
  COMMERCE_CONTEXT_UNKNOWN: { status: 422, retryable: false },
  COMMERCE_DEAL_PARTY_INVALID: { status: 422, retryable: false },
  COMMERCE_DEAL_CONTEXT_CONFLICT: { status: 409, retryable: false },
  COMMERCE_CLAIM_METHOD_NOT_ALLOWED: { status: 422, retryable: false },
  COMMERCE_CLAIM_METHOD_RULE: { status: 422, retryable: false },
  COMMERCE_STATEMENT_INVALID: { status: 422, retryable: false },
  COMMERCE_STATEMENT_FORK: { status: 409, retryable: false },
  COMMERCE_DEAL_FROZEN: { status: 409, retryable: false },
  COMMERCE_CURRENCY_MISMATCH: { status: 422, retryable: false },
});

export const DEAL_SCHEMA = 'classrup.commerce.deal/v1';
export const PAYMENT_CLAIM_SCHEMA = 'classrup.commerce.payment_claim/v1';
export const PAYMENT_ACK_SCHEMA = 'classrup.commerce.payment_ack/v1';
export const PAYMENT_DISPUTE_SCHEMA = 'classrup.commerce.payment_dispute/v1';
export const DEAL_CANCEL_SCHEMA = 'classrup.commerce.deal_cancel/v1';
export const DEAL_COMPLETION_SCHEMA = 'classrup.commerce.deal_completion/v1';
export const DEAL_COMPLETION_EXPORT_FORMAT = 'classrup-deal-completion/v1';

export const CORE_CONTEXT_TYPES = [
  'offer',
  'auction_result',
  'cycle_compensation',
  'service_milestone',
  'rental_deposit',
  'rental_damage',
  'listing_fee',
  'rental_reservation',
  'rental_cancellation_fee',
  'rental_deposit_release',
  'rental_late_fee',
] as const;

const CURRENCY_CODE_RE = /^[A-Z][A-Z0-9]{1,9}$/;
export const POSITIVE_MONEY_38_RE = minorAmountPattern({ sign: 'positive', maxDigits: 38 });
export const UUID_ANY_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const paymentMethodSchema = z.enum(['cash', 'crypto', 'external']);
export type PaymentMethod = z.output<typeof paymentMethodSchema>;

export const obligationPurposeSchema = z.enum([
  'goods',
  'service',
  'deposit',
  'compensation',
  'rent',
  'damage',
  'listing_fee',
  'other',
]);
export type ObligationPurpose = z.output<typeof obligationPurposeSchema>;

export const dealPartyRoleSchema = z.enum(['payer', 'payee', 'both']);
export type DealPartyRole = z.output<typeof dealPartyRoleSchema>;

export const dealStatusSchema = z.enum(['open', 'disputed', 'completed', 'cancelled', 'expired']);
export type DealStatus = z.output<typeof dealStatusSchema>;

export const claimStatusSchema = z.enum([
  'claimed',
  'acknowledged',
  'disputed',
  'pending_confirmation',
  'confirmed',
  'final',
  'reorged',
  'failed',
  'expired',
]);
export type ClaimStatus = z.output<typeof claimStatusSchema>;

/**
 * CTR-COM-001:COM-3 / PS-069-03.R01: the declared PaymentClaim machine. `payee_chain_ack` is the
 * payee's signed chain statement arriving in a vault that has not itself reached final (PS-069-03.R06).
 */
const OPEN = ['claimed', 'disputed', 'pending_confirmation', 'confirmed', 'reorged'] as const;
export const claimStatusMachine = defineMachine({
  initial: 'claimed',
  terminal: ['acknowledged', 'final', 'failed', 'expired'],
  transitions: [
    { from: 'claimed', on: 'acknowledge', to: 'acknowledged' },
    { from: 'disputed', on: 'acknowledge', to: 'acknowledged' },
    { from: 'claimed', on: 'dispute', to: 'disputed' },
    { from: 'claimed', on: 'confirming', to: 'pending_confirmation' },
    { from: 'disputed', on: 'confirming', to: 'pending_confirmation' },
    { from: 'reorged', on: 'confirming', to: 'pending_confirmation' },
    { from: 'pending_confirmation', on: 'confirmed', to: 'confirmed' },
    { from: 'confirmed', on: 'finalized', to: 'final' },
    { from: 'pending_confirmation', on: 'reorged', to: 'reorged' },
    { from: 'confirmed', on: 'reorged', to: 'reorged' },
    ...OPEN.map((from) => ({ from, on: 'failed' as const, to: 'failed' as const })),
    ...OPEN.map((from) => ({ from, on: 'expire' as const, to: 'expired' as const })),
    ...OPEN.map((from) => ({ from, on: 'payee_chain_ack' as const, to: 'final' as const })),
  ],
});
/** Keeping a status (new verification fields, a fork flag) is not a transition. */
export function claimMayMove(from: ClaimStatus, to: ClaimStatus): boolean {
  return from === to || claimStatusMachine.transitions.some((t) => t.from === from && t.to === to);
}

export const failureReasonSchema = z.enum([
  'absent',
  'reverted',
  'underpaid',
  'wrong_address',
  'wrong_asset',
  'before_request',
]);
export type ClaimFailureReason = z.output<typeof failureReasonSchema>;

export const peerSyncStateSchema = z.enum([
  'local_committed',
  'prepared',
  'transport_acknowledged',
  'peer_accepted',
]);
export type PeerSyncState = z.output<typeof peerSyncStateSchema>;

export const verificationSourceSchema = z.enum(['self', 'counterparty', 'chain', 'provider']);
export type VerificationSource = z.output<typeof verificationSourceSchema>;

export const cancelModeSchema = z.enum(['mutual', 'unilateral']);
export type CancelMode = z.output<typeof cancelModeSchema>;

export const cancelReasonSchema = z.enum([
  'mutual',
  'context_voided',
  'withdrawn_before_accept',
  'non_payment',
  'buyer_timeout',
  'conflict_resolved',
  'expired',
  'expired_partial',
]);
export type CancelReason = z.output<typeof cancelReasonSchema>;

export const unilateralCancelReasonSchema = z.enum([
  'context_voided',
  'withdrawn_before_accept',
  'non_payment',
  'buyer_timeout',
  'conflict_resolved',
]);
export type UnilateralCancelReason = z.output<typeof unilateralCancelReasonSchema>;

export const disputeClaimReasonSchema = z.enum(['not_received', 'amount_wrong', 'other']);
export type DisputeClaimReason = z.output<typeof disputeClaimReasonSchema>;

export const contextRefSchema = z.strictObject({
  type: z.string().min(1).max(64),
  id: z.string().regex(UUID_ANY_RE),
});
export type DealContextRef = z.output<typeof contextRefSchema>;

export const moneyWireSchema = z.strictObject({
  amount: z.string().regex(POSITIVE_MONEY_38_RE),
  currency: z.string().regex(CURRENCY_CODE_RE),
});
export type DealMoneyWire = z.output<typeof moneyWireSchema>;

export const dealAssetDescriptorSchema = z.strictObject({
  code: z.string().regex(/^[A-Z0-9]{2,10}$/),
  kind: z.enum(['fiat', 'crypto']),
  decimals: z.int().min(0).max(36),
  chainId: z.enum(['bitcoin-mainnet', 'ethereum-mainnet']).optional(),
  contract: z.string().max(42).optional(),
  digest: z.string().max(128).optional(),
});
export type DealAssetDescriptor = z.output<typeof dealAssetDescriptorSchema>;

export const dealPartySchema = z.strictObject({
  did: z.string().min(1).max(200),
  role: dealPartyRoleSchema,
});
export type DealParty = z.output<typeof dealPartySchema>;

export const dealRecipientSchema = z.strictObject({
  did: z.string().min(1).max(200),
  mailboxId: z.string().min(1).max(200),
});
export type DealRecipient = z.output<typeof dealRecipientSchema>;

export const dealObligationSchema = z.strictObject({
  obligationId: z.string().min(1).max(64),
  payerId: z.string().min(1).max(200),
  payeeId: z.string().min(1).max(200),
  amount: moneyWireSchema,
  asset: dealAssetDescriptorSchema.optional(),
  purpose: obligationPurposeSchema,
  allowedMethods: z.array(paymentMethodSchema).min(1).max(3),
});
export type DealObligation = z.output<typeof dealObligationSchema>;

export const storedStatementEnvelopeSchema = z.strictObject({
  v: z.literal(1),
  type: z.string().min(1).max(160),
  author: z.string().min(1).max(200),
  createdAt: timestamp(),
  seq: z.int().min(1),
  prev: z.string().max(512).nullable(),
  payload: z.unknown(),
  ext: z.record(z.string().max(512), z.unknown()).optional(),
  cid: z.string().min(1).max(200),
  sig: z.string().min(1).max(256),
});
export type StoredStatementEnvelope = z.output<typeof storedStatementEnvelopeSchema>;

export const dealCancellationSchema = z.strictObject({
  mode: cancelModeSchema,
  reason: cancelReasonSchema,
  byDid: z.string().min(1).max(200).optional(),
  cancelCids: z.array(z.string().min(1).max(200)).max(20),
});

export const dealCompletionSchema = z.strictObject({
  completionCid: z.string().min(1).max(200),
  signedBy: z.array(z.string().min(1).max(200)).max(20),
  completedAt: timestamp(),
});

export const dealFrozenSchema = z.strictObject({
  reason: z.literal('inventory_conflict'),
  since: timestamp(),
  holdIds: z.array(z.string().min(1).max(128)).max(50),
});

export const dealRecordSchema = z.strictObject({
  id: z.string().regex(UUID_ANY_RE),
  vaultId: uuidv7(),
  contextRef: contextRefSchema,
  contextCid: z.string().min(1).max(200),
  parties: z.array(dealPartySchema).min(2).max(20),
  recipients: z.array(dealRecipientSchema).min(1).max(20),
  openerRole: z.string().min(1).max(64),
  obligations: z.array(dealObligationSchema).min(1).max(10),
  status: dealStatusSchema,
  openCaseIds: z.array(z.string().min(1).max(128)).max(50),
  disputeFlag: z.boolean(),
  expiresAt: timestamp(),
  dealCid: z.string().min(1).max(200),
  peerSync: z.record(z.string().max(512), peerSyncStateSchema),
  cancelSigners: z.array(z.string().min(1).max(200)).max(20),
  cancellation: dealCancellationSchema.optional(),
  completion: dealCompletionSchema.optional(),
  frozen: dealFrozenSchema.optional(),
  dealEnvelope: storedStatementEnvelopeSchema.optional(),
  cancelEnvelopes: z.record(z.string().max(512), storedStatementEnvelopeSchema).optional(),
  completionEnvelopes: z.record(z.string().max(512), storedStatementEnvelopeSchema).optional(),
  notificationsSuppressed: z.boolean().optional(),
  signatureUnverifiableAfterPseudonymization: z.boolean().optional(),
  lastActivityAt: timestamp(),
  revision: z.int().min(1),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type Deal = z.output<typeof dealRecordSchema>;

export const methodRefSchema = z.union([
  z.strictObject({ termsCid: z.string().min(1).max(200) }),
  z.strictObject({ requestId: z.string().regex(UUID_ANY_RE), requestCid: z.string().min(1).max(200) }),
]);
export type ClaimMethodRef = z.output<typeof methodRefSchema>;

export const claimVerificationSchema = z.strictObject({
  source: verificationSourceSchema,
  chainId: z.string().min(1).max(64).optional(),
  confirmations: z.int().min(0).optional(),
  requiredConfirmations: z.int().min(1).optional(),
  finalityPolicy: z.string().min(1).max(64).optional(),
  checkedAt: timestamp().optional(),
  verifierVersion: z.string().min(1).max(64).optional(),
});
export type ClaimVerification = z.output<typeof claimVerificationSchema>;

export const paymentClaimRecordSchema = z.strictObject({
  id: uuidv7(),
  vaultId: uuidv7(),
  dealId: z.string().regex(UUID_ANY_RE),
  obligationId: z.string().min(1).max(64),
  contextRef: contextRefSchema,
  method: paymentMethodSchema,
  amount: moneyWireSchema,
  asset: dealAssetDescriptorSchema.optional(),
  methodRef: methodRefSchema.optional(),
  payerId: z.string().min(1).max(200),
  payeeId: z.string().min(1).max(200),
  claimedAt: timestamp(),
  receivedAt: timestamp(),
  txRef: z.string().max(140).optional(),
  note: z.string().max(1120).optional(),
  status: claimStatusSchema,
  failureReason: failureReasonSchema.optional(),
  verification: claimVerificationSchema,
  sendHold: z.literal('txid_lookup_pending').optional(),
  lastProgressAt: timestamp(),
  claimCid: z.string().min(1).max(200).optional(),
  ackCid: z.string().min(1).max(200).optional(),
  disputeCid: z.string().min(1).max(200).optional(),
  seq: z.int().min(0),
  prev: z.string().min(1).max(200).optional(),
  forkDetected: z.boolean(),
  conflictingCids: z.array(z.string().min(1).max(200)).max(10).optional(),
  claimEnvelope: storedStatementEnvelopeSchema.optional(),
  ackEnvelope: storedStatementEnvelopeSchema.optional(),
  disputeEnvelope: storedStatementEnvelopeSchema.optional(),
  notificationsSuppressed: z.boolean().optional(),
  signatureUnverifiableAfterPseudonymization: z.boolean().optional(),
  peerSync: peerSyncStateSchema,
  revision: z.int().min(1),
});
export type PaymentClaim = z.output<typeof paymentClaimRecordSchema>;

/** CTR-COM-001:COM-2, the contracted PaymentClaim. There is no paid flag (COM-1). */
export const paymentClaimContractSchema = z.strictObject({
  id: uuidv7(),
  tenantId: uuidv7(),
  contextRef: contextRefSchema,
  method: paymentMethodSchema,
  amount: moneyWireSchema,
  payerId: z.string().min(1).max(200),
  payeeId: z.string().min(1).max(200),
  claimedAt: timestamp(),
  txRef: z.string().max(140).optional(),
  status: claimStatusSchema,
  verification: claimVerificationSchema,
});
export type PaymentClaimContract = z.output<typeof paymentClaimContractSchema>;

/** ADR-0016: the tenant slot of a local record is the vault that holds it, so `vaultId` is `tenantId`. */
export function toContractClaim(claim: PaymentClaim): PaymentClaimContract {
  return paymentClaimContractSchema.parse({
    id: claim.id,
    tenantId: claim.vaultId,
    contextRef: claim.contextRef,
    method: claim.method,
    amount: claim.amount,
    payerId: claim.payerId,
    payeeId: claim.payeeId,
    claimedAt: claim.claimedAt,
    ...(claim.txRef !== undefined ? { txRef: claim.txRef } : {}),
    status: claim.status,
    verification: claim.verification,
  });
}

export const completionExportSchema = z.strictObject({
  format: z.literal(DEAL_COMPLETION_EXPORT_FORMAT),
  completion: z.strictObject({
    dealId: z.string().regex(UUID_ANY_RE),
    dealCid: z.string().min(1).max(200),
    completionCid: z.string().min(1).max(200),
    outcome: z.literal('completed'),
  }),
  signatures: z.array(
    z.strictObject({
      did: z.string().min(1).max(200),
      sig: z.string().min(1).max(256),
      envelope: storedStatementEnvelopeSchema,
    }),
  ).min(2).max(20),
});
export type CompletionExportProof = z.output<typeof completionExportSchema>;

/** Deterministic UUIDv8 derived from sha256(JCS { contextRef, contextCid }) per RFC 9562 section 5.8. */
export function deriveDealId(contextRef: DealContextRef, contextCid: string): string {
  const hash = sha256(canonicalizeBytes({ contextRef, contextCid }));
  const b = new Uint8Array(hash.slice(0, 16));
  b[6] = (b[6]! & 0x0f) | 0x80; // version 8
  b[8] = (b[8]! & 0x3f) | 0x80; // variant 10xx
  const hex = Array.from(b, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** Canonical Deal terms CID shared by all parties' vaults. */
export function computeDealCid(terms: {
  readonly contextRef: DealContextRef;
  readonly contextCid: string;
  readonly parties: readonly DealParty[];
  readonly obligations: readonly DealObligation[];
}): string {
  return `sha256-${sha256Base64url(canonicalizeBytes({
    contextRef: terms.contextRef,
    contextCid: terms.contextCid,
    parties: terms.parties,
    obligations: terms.obligations,
  }))}`;
}

/** Deterministic completion body CID signed by every party as classrup.commerce.deal_completion/v1. */
export function computeCompletionCid(body: {
  readonly dealId: string;
  readonly dealCid: string;
  readonly outcome: 'completed';
}): string {
  return `sha256-${sha256Base64url(canonicalizeBytes(body))}`;
}

/** Per-Deal stream identifier per N25 / V09. */
export function deriveDealStream(dealId: string): string {
  const digest = sha256(new TextEncoder().encode(dealId));
  return `thr:${encodeBase64url(digest).slice(0, 22)}`;
}

/** Compute FED-2 statement CID over envelope without cid and sig. */
export function statementBodyCid(envWithoutCidAndSig: Record<string, unknown>): string {
  return `sha256-${sha256Base64url(canonicalizeBytes(envWithoutCidAndSig))}`;
}

/**
 * True when a statement names no signing key but its author's. Every consumer authorizes on `author`, and no
 * delegation can be checked here (CR-PROTO-0003 CRP-ENV-015, OD-03), so another `ext.signerKey` proves nothing.
 */
export function signerIsAuthor(env: { readonly author: string; readonly ext?: Readonly<Record<string, unknown>> | undefined }): boolean {
  return !env.ext || !Object.hasOwn(env.ext, 'signerKey') || env.ext['signerKey'] === env.author;
}

/** Verify FED-2 envelope CID and the author's Ed25519 signature strictly over canonicalizeBytes(withoutSig). */
export function verifyStatementSignature(env: StoredStatementEnvelope): boolean {
  const { cid, sig, ...body } = env;
  const expectedCid = statementBodyCid(body);
  if (cid !== expectedCid || !signerIsAuthor(env)) return false;
  try {
    const pub = publicKeyFromDid(env.author);
    const sigBytes = decodeBase64url(sig, 64);
    if (sigBytes.length !== 64) return false;
    const withCid = { ...body, cid };
    return ed25519VerifyStrict(sigBytes, canonicalizeBytes(withCid), pub);
  } catch {
    return false;
  }
}

export function codePointLen(s: string): number {
  let n = 0;
  for (const _ of s) n++;
  return n;
}

export function cleanPlainText(s: string): boolean {
  return !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(s);
}

/** Exact COM-4 UI status label for a PaymentClaim in this vault. */
export function formatClaimLabel(claim: PaymentClaim): string {
  if (claim.sendHold === 'txid_lookup_pending') {
    return 'held on device (txid lookup pending)';
  }
  if (claim.forkDetected) {
    return 'frozen — conflicting signed claim statements';
  }
  switch (claim.status) {
    case 'claimed':
      return 'claimed (unverified)';
    case 'acknowledged':
      return 'acknowledged by payee';
    case 'disputed':
      return 'disputed by payee';
    case 'pending_confirmation':
      return 'confirming on chain per your verifier';
    case 'confirmed': {
      const n = claim.verification.confirmations ?? 0;
      const m = claim.verification.requiredConfirmations ?? 0;
      const base = `confirmed ${n} of ${m} per your verifier`;
      return claim.verification.chainId?.startsWith('ethereum')
        ? `${base}; awaiting finalized checkpoint`
        : base;
    }
    case 'final':
      return claim.ackCid
        ? "final - confirmed by the payee's verifier (signed)"
        : 'final per your verifier; payee has not confirmed';
    case 'reorged':
      return 'reorged per your verifier';
    case 'failed':
      return 'transaction does not match request';
    case 'expired':
      return 'expired';
  }
}

/** Exact COM-3 / COM-4 Deal status label + non-custodial disclosure sentence. */
export function formatDealLabel(deal: Deal): { readonly chip: string; readonly disclosure: string } {
  const disclosure = 'Payments happen directly between you; ClassRup never holds money.';
  if (deal.frozen) {
    return { chip: 'Frozen - stock conflict being resolved', disclosure };
  }
  switch (deal.status) {
    case 'open':
      return { chip: 'Open', disclosure };
    case 'disputed':
      return { chip: 'Disputed', disclosure };
    case 'completed':
      return { chip: 'Completed', disclosure };
    case 'cancelled':
      return {
        chip: deal.cancellation?.mode === 'unilateral' ? 'Cancelled by one party' : 'Cancelled',
        disclosure,
      };
    case 'expired':
      return {
        chip: deal.cancellation?.reason === 'expired_partial' ? 'Partly paid and expired' : 'Expired',
        disclosure,
      };
  }
}

function envelopeClassificationEntries(prefix: string): classification.ClassificationMap['fields'] {
  return {
    [`${prefix}.v`]: { class: 'P0' },
    [`${prefix}.type`]: { class: 'P0' },
    [`${prefix}.author`]: { class: 'P2', redact: 'hash' },
    [`${prefix}.createdAt`]: { class: 'P1' },
    [`${prefix}.seq`]: { class: 'P0' },
    [`${prefix}.prev`]: { class: 'P2' },
    [`${prefix}.payload`]: { class: 'P2' },
    [`${prefix}.ext`]: { class: 'P2' },
    [`${prefix}.cid`]: { class: 'P2' },
    [`${prefix}.sig`]: { class: 'P2' },
  };
}

export const DEAL_CLASSIFICATION_MAP: classification.ClassificationMap = (() => {
  const map: classification.ClassificationMap = {
    schema: DEAL_SCHEMA,
    fields: {
      id: { class: 'P1' },
      vaultId: { class: 'P1' },
      'contextRef.type': { class: 'P1' },
      'contextRef.id': { class: 'P1' },
      contextCid: { class: 'P2' },
      'parties[].did': { class: 'P2', redact: 'hash' },
      'parties[].role': { class: 'P1' },
      'recipients[].did': { class: 'P2', redact: 'hash' },
      'recipients[].mailboxId': { class: 'P2' },
      openerRole: { class: 'P1' },
      'obligations[].obligationId': { class: 'P1' },
      'obligations[].payerId': { class: 'P2', redact: 'hash' },
      'obligations[].payeeId': { class: 'P2', redact: 'hash' },
      'obligations[].amount.amount': { class: 'P2' },
      'obligations[].amount.currency': { class: 'P1' },
      'obligations[].asset.code': { class: 'P0' },
      'obligations[].asset.kind': { class: 'P0' },
      'obligations[].asset.decimals': { class: 'P0' },
      'obligations[].asset.chainId': { class: 'P0' },
      'obligations[].asset.contract': { class: 'P0' },
      'obligations[].asset.digest': { class: 'P0' },
      'obligations[].purpose': { class: 'P1' },
      'obligations[].allowedMethods[]': { class: 'P0' },
      status: { class: 'P1' },
      'openCaseIds[]': { class: 'P1' },
      disputeFlag: { class: 'P1' },
      expiresAt: { class: 'P1' },
      dealCid: { class: 'P2' },
      peerSync: { class: 'P1' },
      'cancelSigners[]': { class: 'P2', redact: 'hash' },
      'cancellation.mode': { class: 'P1' },
      'cancellation.reason': { class: 'P1' },
      'cancellation.byDid': { class: 'P2', redact: 'hash' },
      'cancellation.cancelCids[]': { class: 'P2' },
      'completion.completionCid': { class: 'P2' },
      'completion.signedBy[]': { class: 'P2', redact: 'hash' },
      'completion.completedAt': { class: 'P1' },
      'frozen.reason': { class: 'P1' },
      'frozen.since': { class: 'P1' },
      'frozen.holdIds[]': { class: 'P1' },
      ...envelopeClassificationEntries('dealEnvelope'),
      cancelEnvelopes: { class: 'P2' },
      completionEnvelopes: { class: 'P2' },
      notificationsSuppressed: { class: 'P0' },
      signatureUnverifiableAfterPseudonymization: { class: 'P0' },
      lastActivityAt: { class: 'P1' },
      revision: { class: 'P0' },
      createdAt: { class: 'P1' },
      updatedAt: { class: 'P1' },
    },
  };
  return map;
})();

export const PAYMENT_CLAIM_CLASSIFICATION_MAP: classification.ClassificationMap = (() => {
  const map: classification.ClassificationMap = {
    schema: PAYMENT_CLAIM_SCHEMA,
    fields: {
      id: { class: 'P1' },
      vaultId: { class: 'P1' },
      dealId: { class: 'P1' },
      obligationId: { class: 'P1' },
      'contextRef.type': { class: 'P1' },
      'contextRef.id': { class: 'P1' },
      method: { class: 'P1' },
      'amount.amount': { class: 'P2' },
      'amount.currency': { class: 'P1' },
      'asset.code': { class: 'P0' },
      'asset.kind': { class: 'P0' },
      'asset.decimals': { class: 'P0' },
      'asset.chainId': { class: 'P0' },
      'asset.contract': { class: 'P0' },
      'asset.digest': { class: 'P0' },
      methodRef: { class: 'P2' },
      payerId: { class: 'P2', redact: 'hash' },
      payeeId: { class: 'P2', redact: 'hash' },
      claimedAt: { class: 'P2' },
      receivedAt: { class: 'P1' },
      txRef: { class: 'P2' },
      note: { class: 'P2' },
      status: { class: 'P1' },
      failureReason: { class: 'P1' },
      'verification.source': { class: 'P1' },
      'verification.chainId': { class: 'P0' },
      'verification.confirmations': { class: 'P0' },
      'verification.requiredConfirmations': { class: 'P0' },
      'verification.finalityPolicy': { class: 'P0' },
      'verification.checkedAt': { class: 'P1' },
      'verification.verifierVersion': { class: 'P0' },
      sendHold: { class: 'P1' },
      lastProgressAt: { class: 'P1' },
      claimCid: { class: 'P2' },
      ackCid: { class: 'P2' },
      disputeCid: { class: 'P2' },
      seq: { class: 'P0' },
      prev: { class: 'P2' },
      forkDetected: { class: 'P1' },
      'conflictingCids[]': { class: 'P2' },
      ...envelopeClassificationEntries('claimEnvelope'),
      ...envelopeClassificationEntries('ackEnvelope'),
      ...envelopeClassificationEntries('disputeEnvelope'),
      notificationsSuppressed: { class: 'P0' },
      signatureUnverifiableAfterPseudonymization: { class: 'P0' },
      peerSync: { class: 'P1' },
      revision: { class: 'P0' },
    },
  };
  return map;
})();

export function registerNoncustodialClassifications(): void {
  const dealPaths = classification.fieldPathsOfZod(dealRecordSchema);
  const dCheck = classification.validateCoverage(DEAL_CLASSIFICATION_MAP, dealPaths);
  if (!dCheck.ok) {
    throw new Error(`Deal classification coverage failed: ${dCheck.error.code} ${JSON.stringify(dCheck.error.params ?? {})}`);
  }
  const claimPaths = classification.fieldPathsOfZod(paymentClaimRecordSchema);
  const cCheck = classification.validateCoverage(PAYMENT_CLAIM_CLASSIFICATION_MAP, claimPaths);
  if (!cCheck.ok) {
    throw new Error(`PaymentClaim classification coverage failed: ${cCheck.error.code} ${JSON.stringify(cCheck.error.params ?? {})}`);
  }
  for (const map of [DEAL_CLASSIFICATION_MAP, PAYMENT_CLAIM_CLASSIFICATION_MAP]) {
    try {
      classification.registerClassification(map);
    } catch {
      // Ignore duplicate registration across hot-reloaded test suites.
    }
  }
}
