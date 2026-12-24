import { defineErrors, defineEvent, defineRepo, isTimestamp, parseIso, timestamp, uuidv7, z, type Id } from '@classrup/kernel';
import { classification } from '@classrup/privacy';
import { jcs, sha256 } from '@classrup/security';
import {
  cleanPlainText,
  codePointLen,
  moneyWireSchema,
  paymentMethodSchema,
  UUID_ANY_RE,
} from '../../payments/noncustodial/index.ts';

export const RECEIPTS_MODULE = 'F09.S02.M01' as const;
export const RECEIPT_SCHEMA = 'classrup.commerce.receipt/v1' as const;
export const RECEIPT_EXPORT_FORMAT = 'classrup-receipt/v1' as const;
export const RECEIPT_SIGN_CONTEXT = 'classrup/receipt/v1' as const;
export const RECEIPT_EXPORT_SECTION = 'commerce.receipts' as const;
export const RECEIPT_DISCLAIMER = 'This records what you assert. It does not prove payment or delivery.' as const;

export const MAX_RECEIPT_FILE_VERIFY_BYTES = 16 * 1024;
export const MAX_RECEIPT_EXPORT_BYTES = 8 * 1024;
export const MAX_RECEIPT_FUTURE_SKEW_MS = 10 * 60 * 1000;
export const MAX_RECEIPTS_PER_DAY = 500;
export const MAX_INGEST_PER_HOUR_PER_PARTY = 20;
export const MAX_QUARANTINE_ENTRIES = 500;
export const MAX_QUARANTINE_BYTES = 5 * 1024 * 1024;
export const RET_EVIDENCE_MS = 730 * 86_400_000;

export const receiptsErrors = defineErrors({
  COMMERCE_RECEIPT_ROLE: { status: 403, retryable: false },
  COMMERCE_RECEIPT_MISMATCH: { status: 422, retryable: false },
  COMMERCE_RECEIPT_SIGNATURE_INVALID: { status: 422, retryable: false },
  COMMERCE_RECEIPT_SKEW: { status: 422, retryable: false },
  COMMERCE_RECEIPT_PARTY_UNBOUND: { status: 422, retryable: false },
  COMMERCE_RECEIPT_KEY_REVOKED: { status: 422, retryable: false },
});

export type ReceiptErrorCode = keyof typeof receiptsErrors.codes;

const CID_RE = /^sha256-[A-Za-z0-9_-]{43}$/;
const cidSchema = z.string().regex(CID_RE);

export const receiptStatementTypeSchema = z.enum(['payer_asserts_paid', 'payee_asserts_received']);
export type ReceiptStatementType = z.output<typeof receiptStatementTypeSchema>;

export const receiptSignerRoleSchema = z.enum(['payer', 'payee']);
export type ReceiptSignerRole = z.output<typeof receiptSignerRoleSchema>;

export const receiptKeyStatusSchema = z.enum([
  'active',
  'revoked_before_receipt',
  'revoked_after_receipt',
  'revoked_receipt_time_unknown',
  'unknown',
]);
export type ReceiptKeyStatus = z.output<typeof receiptKeyStatusSchema>;

export const receiptPartyBindingSchema = z.enum(['verified', 'unverified']);
export type ReceiptPartyBinding = z.output<typeof receiptPartyBindingSchema>;

export const receiptEnvelopeModeSchema = z.enum(['inline', 'hash_only']);
export type ReceiptEnvelopeMode = z.output<typeof receiptEnvelopeModeSchema>;

export const receiptPeerSyncSchema = z.enum([
  'local_committed',
  'prepared',
  'transport_acknowledged',
  'peer_accepted',
  'not_applicable',
]);
export type ReceiptPeerSync = z.output<typeof receiptPeerSyncSchema>;

export const receiptTextSchema = z
  .string().max(4096)
  .refine((s) => codePointLen(s) <= 280, { message: 'TEXT_TOO_LONG' })
  .refine((s) => cleanPlainText(s), { message: 'TEXT_INVALID' });

export const receiptStatementSchema = z.strictObject({
  claimCid: cidSchema,
  dealId: z.string().regex(UUID_ANY_RE),
  contextCid: cidSchema,
  amount: moneyWireSchema,
  method: paymentMethodSchema,
  text: receiptTextSchema.optional(),
});
export type ReceiptStatement = z.output<typeof receiptStatementSchema>;

export const keyLinkSchema = z.strictObject({
  deviceLinkCids: z.array(cidSchema).max(32).optional(),
  chain: z.array(z.record(z.string().max(512), z.unknown())).max(32).optional(),
  identityDocSnapshot: z.record(z.string().max(512), z.unknown()).optional(),
});
export type KeyLink = z.output<typeof keyLinkSchema>;

export const relayReceiptSchema = z.strictObject({
  relayId: z.string().min(1).max(128),
  at: timestamp(),
  receiptCid: cidSchema,
  sig: z.string().min(1).max(256),
});
export type RelayReceipt = z.output<typeof relayReceiptSchema>;

export const trustedReceiptTimeSchema = z.strictObject({
  source: z.enum(['local', 'relay']),
  at: timestamp(),
  relayId: z.string().min(1).max(128).optional(),
});
export type TrustedReceiptTime = z.output<typeof trustedReceiptTimeSchema>;

export const receiptSecurityEnvelopeSchema = z.strictObject({
  v: z.literal(1),
  ctx: z.string().min(1).max(128),
  kid: z.string().min(1).max(256),
  alg: z.literal('ed25519'),
  signedAt: timestamp(),
  payloadHash: cidSchema,
  payload: z.unknown().optional(),
  sig: z.string().min(1).max(256),
});
export type ReceiptSecurityEnvelope = z.output<typeof receiptSecurityEnvelopeSchema>;

export const receiptVerificationSchema = z.strictObject({
  checkedAt: timestamp(),
  accepted: z.boolean(),
  reason: z.string().min(1).max(128).optional(),
  result: z.enum(['valid', 'invalid']),
  partyBinding: receiptPartyBindingSchema,
  keyStatus: receiptKeyStatusSchema,
  trustedReceiptTime: trustedReceiptTimeSchema.optional(),
  revocationEffectiveFrom: timestamp().optional(),
  provenance: z.enum(['local', 'peer']),
});
export type ReceiptVerification = z.output<typeof receiptVerificationSchema>;

export const receiptSchema = z.strictObject({
  id: z.string().regex(UUID_ANY_RE),
  vaultId: uuidv7(),
  claimId: uuidv7(),
  dealId: z.string().regex(UUID_ANY_RE),
  statementType: receiptStatementTypeSchema,
  statement: receiptStatementSchema,
  signerId: z.string().min(1).max(256),
  signingKeyId: z.string().min(1).max(256),
  keyLink: keyLinkSchema,
  signerRole: receiptSignerRoleSchema,
  signedAt: timestamp(),
  receivedAt: timestamp().optional(),
  relayReceipt: relayReceiptSchema.optional(),
  envelope: receiptSecurityEnvelopeSchema,
  sig: z.string().min(1).max(256),
  envelopeMode: receiptEnvelopeModeSchema,
  receiptCid: cidSchema,
  verification: receiptVerificationSchema,
  peerSync: receiptPeerSyncSchema,
  notificationsSuppressed: z.boolean().optional(),
  unverifiableAfterPseudonymization: z.boolean().optional(),
  revision: z.int().min(1),
});
export type Receipt = z.output<typeof receiptSchema>;

export const receiptExportFileSchema = z.strictObject({
  format: z.literal(RECEIPT_EXPORT_FORMAT),
  claimId: uuidv7(),
  statementType: receiptStatementTypeSchema,
  statement: receiptStatementSchema,
  signerId: z.string().min(1).max(256),
  signingKeyId: z.string().min(1).max(256),
  signerRole: receiptSignerRoleSchema,
  keyLink: keyLinkSchema,
  signedAt: timestamp(),
  relayReceipt: relayReceiptSchema.optional(),
  envelope: receiptSecurityEnvelopeSchema,
  sig: z.string().min(1).max(256),
  receiptCid: cidSchema,
  disclaimer: z.literal(RECEIPT_DISCLAIMER),
});
export type ReceiptExportFile = z.output<typeof receiptExportFileSchema>;

export const issueReceiptInputSchema = z.strictObject({
  claimId: uuidv7(),
  statementType: receiptStatementTypeSchema,
  text: receiptTextSchema.optional(),
  signedAt: timestamp().optional(),
});
export type IssueReceiptInput = z.input<typeof issueReceiptInputSchema>;

export const issueReceiptOutputSchema = z.strictObject({
  receiptId: z.string().regex(UUID_ANY_RE),
  receiptCid: cidSchema,
  signerId: z.string().min(1).max(256),
  signingKeyId: z.string().min(1).max(256),
  signedAt: timestamp(),
  peerSync: receiptPeerSyncSchema,
});

export const ingestReceiptInputSchema = z.strictObject({
  claimId: uuidv7().optional(),
  envelope: receiptSecurityEnvelopeSchema,
  payload: z.unknown().optional(),
  statementType: receiptStatementTypeSchema,
  signerId: z.string().min(1).max(256),
  signingKeyId: z.string().min(1).max(256),
  keyLink: keyLinkSchema,
  relayReceipt: relayReceiptSchema.optional(),
});
export type IngestReceiptInput = z.input<typeof ingestReceiptInputSchema>;

export const ingestReceiptOutputSchema = z.strictObject({
  outcome: z.enum(['stored', 'quarantined', 'duplicate', 'dropped']),
  receiptId: z.string().regex(UUID_ANY_RE).optional(),
  reason: z.string().min(1).max(128).optional(),
  notificationsSuppressed: z.boolean().optional(),
});

export const verifyReceiptInputSchema = z.union([
  z.strictObject({ receiptId: z.string().regex(UUID_ANY_RE) }),
  z.strictObject({ file: z.string().min(1).max(MAX_RECEIPT_EXPORT_BYTES * 4) }),
]);

export const verifyReceiptOutputSchema = z.strictObject({
  accepted: z.boolean(),
  result: z.enum(['valid', 'invalid']),
  reasons: z.array(z.string().max(4096)).max(100000),
  signerId: z.string().max(512),
  signingKeyId: z.string().max(512),
  partyBinding: receiptPartyBindingSchema,
  signedAt: z.string().max(64),
  keyStatus: receiptKeyStatusSchema,
  trustedReceiptTime: trustedReceiptTimeSchema.optional(),
  label: z.string().max(4096),
  disclaimer: z.literal(RECEIPT_DISCLAIMER),
});
export type VerifyReceiptOutput = z.output<typeof verifyReceiptOutputSchema>;

export const exportReceiptInputSchema = z.strictObject({ receiptId: z.string().regex(UUID_ANY_RE) });
export const exportReceiptOutputSchema = z.strictObject({
  file: z.string().max(MAX_RECEIPT_EXPORT_BYTES),
  sizeBytes: z.int().min(1).max(MAX_RECEIPT_EXPORT_BYTES),
});

export const listReceiptsForClaimInputSchema = z.strictObject({ claimId: uuidv7() });
export const listReceiptsForClaimOutputSchema = z.strictObject({
  items: z.array(receiptSchema).max(100000),
});

export const receiptIssuedPayloadSchema = z.strictObject({
  receiptId: z.string().regex(UUID_ANY_RE),
  claimId: uuidv7(),
  dealId: z.string().regex(UUID_ANY_RE),
  statementType: receiptStatementTypeSchema,
  signerId: z.string().min(1).max(256),
  signingKeyId: z.string().min(1).max(256),
  parties: z.array(z.strictObject({ did: z.string().max(512), role: z.string().max(256) })).max(100),
  partyBinding: receiptPartyBindingSchema,
  provenance: z.enum(['local', 'peer']),
});

export const receiptIssuedEvent = defineEvent('commerce.receipt.issued', 1, 'P2', receiptIssuedPayloadSchema);

export const deviceKeyRevokedView = defineEvent(
  'identity.device_key.revoked',
  1,
  'P1',
  z.object({
    keyId: z.string().max(512).min(1),
    effectiveFrom: timestamp(),
  }),
);

export const deletionCompletedView = defineEvent(
  'privacy.deletion.completed',
  1,
  'P1',
  z.object({
    requestId: z.string().max(512).min(1),
    did: z.string().max(512).min(1).optional(),
    pseudonym: z.string().max(512).min(1).optional(),
  }),
);

export const paymentAcknowledgedView = defineEvent(
  'commerce.payment.acknowledged',
  1,
  'P2',
  z.object({
    claimId: uuidv7().optional(),
    dealId: z.string().max(512).optional(),
  }),
);

export const paymentFinalizedView = defineEvent(
  'commerce.payment.finalized',
  1,
  'P2',
  z.object({
    claimId: uuidv7().optional(),
    dealId: z.string().max(512).optional(),
  }),
);

export const keyRevocationRecordSchema = z.strictObject({
  keyId: z.string().min(1).max(256),
  effectiveFrom: timestamp(),
  recordedAt: timestamp(),
});
export type KeyRevocationRecord = z.output<typeof keyRevocationRecordSchema>;

export const receiptRepo = defineRepo({
  type: 'commerce.receipt',
  schema: receiptSchema,
  indexes: {
    claim: (r) => r.claimId,
    deal: (r) => r.dealId,
    key: (r) => r.signingKeyId,
    signer: (r) => r.signerId,
  },
});

export const keyRevocationRepo = defineRepo({
  type: 'commerce.receipt_key_revocation',
  schema: keyRevocationRecordSchema,
  indexes: {},
});

const RECEIPT_ID_ENCODER = new TextEncoder();

export function receiptUniqueKey(claimId: string, signerId: string, statementType: ReceiptStatementType): string {
  return `${claimId}:${signerId}:${statementType}`;
}

/** Deterministic UUIDv8 derived from (claimId, signerId, statementType) so expectedRevision: 0 prevents duplicate issuance/ingest. */
export function deriveReceiptId(claimId: string, signerId: string, statementType: ReceiptStatementType): Id<string> {
  const digest = sha256(RECEIPT_ID_ENCODER.encode(jcs({ claimId, signerId, statementType })));
  const b = Uint8Array.from(digest.slice(0, 16));
  b[6] = (b[6]! & 0x0f) | 0x80; // UUIDv8
  b[8] = (b[8]! & 0x3f) | 0x80; // RFC 4122 variant
  const hex = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}` as Id<string>;
}

/**
 * Derive key status exclusively from a trusted receipt time (local receivedAt or verified relayReceipt)
 * compared to the revocation effective-from timestamp. Never uses signer's claimed signedAt.
 */
export function deriveKeyStatus(
  trustedReceiptTime: TrustedReceiptTime | undefined,
  revocationEffectiveFrom: string | undefined,
): ReceiptKeyStatus {
  if (!revocationEffectiveFrom) return 'active';
  if (!trustedReceiptTime || !isTimestamp(trustedReceiptTime.at) || !isTimestamp(revocationEffectiveFrom)) {
    return 'revoked_receipt_time_unknown';
  }
  const trustedMs = parseIso(trustedReceiptTime.at);
  const revokedMs = parseIso(revocationEffectiveFrom);
  return trustedMs >= revokedMs ? 'revoked_before_receipt' : 'revoked_after_receipt';
}

export function buildReceiptLabel(
  result: 'valid' | 'invalid',
  partyBinding: ReceiptPartyBinding,
  keyStatus: ReceiptKeyStatus,
  signerRole: ReceiptSignerRole,
  trustedReceiptTime?: TrustedReceiptTime,
): string {
  const relaySuffix =
    trustedReceiptTime?.source === 'relay' && trustedReceiptTime.relayId
      ? ` (according to relay ${trustedReceiptTime.relayId})`
      : '';
  if (result === 'invalid' && keyStatus !== 'revoked_before_receipt' && keyStatus !== 'revoked_receipt_time_unknown') {
    return 'Invalid';
  }
  if (keyStatus === 'revoked_before_receipt') {
    return `Key revoked before this receipt arrived${relaySuffix}`;
  }
  if (keyStatus === 'revoked_receipt_time_unknown') {
    return 'Key revoked; signing time unverifiable';
  }
  if (result === 'invalid') {
    return 'Invalid';
  }
  if (partyBinding === 'unverified') {
    return 'Signature valid - party not proven';
  }
  if (keyStatus === 'revoked_after_receipt') {
    return `Valid for ${signerRole} — Key revoked after this receipt arrived${relaySuffix}`;
  }
  return `Valid for ${signerRole}${relaySuffix}`;
}

export const RECEIPT_CLASSIFICATION_MAP: Parameters<typeof classification.registerClassification>[0] = Object.freeze({
  schema: RECEIPT_SCHEMA,
  fields: {
    id: { class: 'P0' },
    vaultId: { class: 'P0' },
    claimId: { class: 'P1' },
    dealId: { class: 'P1' },
    statementType: { class: 'P1' },
    'statement.claimCid': { class: 'P2' },
    'statement.dealId': { class: 'P1' },
    'statement.contextCid': { class: 'P2' },
    'statement.amount.amount': { class: 'P2' },
    'statement.amount.currency': { class: 'P0' },
    'statement.method': { class: 'P1' },
    'statement.text': { class: 'P2' },
    signerId: { class: 'P2' },
    signingKeyId: { class: 'P2' },
    'keyLink.deviceLinkCids[]': { class: 'P2' },
    'keyLink.chain[]': { class: 'P2' },
    'keyLink.identityDocSnapshot': { class: 'P2' },
    signerRole: { class: 'P1' },
    signedAt: { class: 'P1' },
    receivedAt: { class: 'P1' },
    'relayReceipt.relayId': { class: 'P0' },
    'relayReceipt.at': { class: 'P1' },
    'relayReceipt.receiptCid': { class: 'P2' },
    'relayReceipt.sig': { class: 'P2' },
    'envelope.v': { class: 'P0' },
    'envelope.ctx': { class: 'P0' },
    'envelope.kid': { class: 'P2' },
    'envelope.alg': { class: 'P0' },
    'envelope.signedAt': { class: 'P1' },
    'envelope.payloadHash': { class: 'P2' },
    'envelope.payload': { class: 'P2' },
    'envelope.sig': { class: 'P2' },
    sig: { class: 'P2' },
    envelopeMode: { class: 'P0' },
    receiptCid: { class: 'P2' },
    'verification.checkedAt': { class: 'P1' },
    'verification.accepted': { class: 'P0' },
    'verification.reason': { class: 'P0' },
    'verification.result': { class: 'P0' },
    'verification.partyBinding': { class: 'P0' },
    'verification.keyStatus': { class: 'P0' },
    'verification.trustedReceiptTime.source': { class: 'P0' },
    'verification.trustedReceiptTime.at': { class: 'P1' },
    'verification.trustedReceiptTime.relayId': { class: 'P0' },
    'verification.revocationEffectiveFrom': { class: 'P1' },
    'verification.provenance': { class: 'P0' },
    peerSync: { class: 'P1' },
    notificationsSuppressed: { class: 'P0' },
    unverifiableAfterPseudonymization: { class: 'P0' },
    revision: { class: 'P0' },
  },
} as const);

export function registerReceiptClassifications(): void {
  const paths = classification.fieldPathsOfZod(receiptSchema);
  const check = classification.validateCoverage(RECEIPT_CLASSIFICATION_MAP, paths);
  if (!check.ok) {
    throw new Error(`Receipt classification coverage failed: ${check.error.code} ${JSON.stringify(check.error.params ?? {})}`);
  }
  try {
    classification.registerClassification(RECEIPT_CLASSIFICATION_MAP);
  } catch {
    // Idempotent across repeated module imports in test runners
  }
}
