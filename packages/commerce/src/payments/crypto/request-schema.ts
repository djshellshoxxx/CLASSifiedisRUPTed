// CryptoPaymentRequest and ChainObservation records and the events this module produces
// (PS-068-01, PS-068-04). Both records are P2 and hold no key material.
import { defineErrors, defineEvent, defineRepo, minorAmountPattern, timestamp, uuidv7, z, decodableDid, isDecodableDid } from '@classrup/kernel';
import { classification } from '@classrup/privacy';
import {
  UUID_ANY_RE,
  contextRefSchema,
  dealAssetDescriptorSchema,
  failureReasonSchema,
  moneyWireSchema,
  storedStatementEnvelopeSchema,
} from '../noncustodial/index.ts';
import { canonicalAddress } from './address.ts';

export const CRYPTO_REQUEST_SCHEMA = 'classrup.commerce.crypto_request/v1';
export const CRYPTO_REQUEST_CANCEL_SCHEMA = 'classrup.commerce.crypto_request_cancel/v1';
export const CHAIN_OBSERVATION_SCHEMA = 'classrup.commerce.chain_observation/v1';

export const cryptoRequestErrors = defineErrors({
  COMMERCE_CRYPTO_ADDRESS_INVALID: { status: 422, retryable: false },
  COMMERCE_CRYPTO_ADDRESS_REUSED: { status: 409, retryable: false },
  COMMERCE_CRYPTO_SECRET_REJECTED: { status: 422, retryable: false },
  COMMERCE_CRYPTO_REQUEST_NOT_OPEN: { status: 409, retryable: false },
  COMMERCE_CRYPTO_TX_REUSED: { status: 409, retryable: false },
});

export const cryptoChainIdSchema = z.enum(['bitcoin-mainnet', 'ethereum-mainnet']);
export const cryptoAssetCodeSchema = z.enum(['BTC', 'ETH', 'USDC']);
export const cryptoRequestStatusSchema = z.enum(['open', 'claimed', 'settled', 'cancelled', 'expired']);
export const observationStatusSchema = z.enum([
  'watching',
  'pending',
  'confirmed',
  'final',
  'reorged',
  'failed',
  'mismatched',
  'stopped',
]);
export type ObservationStatus = z.output<typeof observationStatusSchema>;
export const verifierTrustSchema = z.enum(['user-node', 'user-endpoint', 'relay-signed']);
export type VerifierTrust = z.output<typeof verifierTrustSchema>;

const did = decodableDid();
// A stored party is a did:key, or the pseudonym account deletion leaves in its place; a did:key must still decode (DIV-06).
const party = z.string().min(1).max(200).refine((v) => !v.startsWith('did:key:') || isDecodableDid(v), { params: { code: 'INVALID_DID_KEY' } });
const coveredMoneySchema = z.strictObject({ amount: z.string().regex(minorAmountPattern({ sign: 'nonNegative', maxDigits: 38 })), currency: cryptoAssetCodeSchema });

export const cryptoPaymentRequestSchema = z.strictObject({
  id: uuidv7(),
  vaultId: uuidv7(),
  dealId: z.string().regex(UUID_ANY_RE),
  obligationId: z.string().min(1).max(64),
  contextRef: contextRefSchema,
  payeeId: party,
  payerId: party,
  chainId: cryptoChainIdSchema,
  asset: cryptoAssetCodeSchema,
  assetDescriptor: dealAssetDescriptorSchema,
  address: z.string().min(1).max(90),
  amount: moneyWireSchema,
  chainTipAtCreation: z.int().min(0).optional(),
  coveredAmount: coveredMoneySchema,
  claimIds: z.array(z.string().regex(UUID_ANY_RE)).max(10),
  origin: z.enum(['local', 'peer']),
  expiresAt: timestamp(),
  status: cryptoRequestStatusSchema,
  requestCid: z.string().min(1).max(200),
  requestEnvelope: storedStatementEnvelopeSchema,
  cancelEnvelope: storedStatementEnvelopeSchema.optional(),
  peerSync: z.enum(['local_committed', 'prepared', 'transport_acknowledged', 'peer_accepted']),
  revision: z.int().min(1),
  createdAt: timestamp(),
});
export type CryptoPaymentRequest = z.output<typeof cryptoPaymentRequestSchema>;

/** The signed body of classrup.commerce.crypto_request/v1. */
export const cryptoRequestStatementSchema = cryptoPaymentRequestSchema.pick({
  id: true,
  dealId: true,
  obligationId: true,
  contextRef: true,
  payeeId: true,
  payerId: true,
  chainId: true,
  asset: true,
  assetDescriptor: true,
  address: true,
  amount: true,
  chainTipAtCreation: true,
  expiresAt: true,
  createdAt: true,
}).extend({ payeeId: did, payerId: did });

export const chainObservationSchema = z.strictObject({
  id: uuidv7(),
  vaultId: uuidv7(),
  requestId: z.string().regex(UUID_ANY_RE),
  claimId: z.string().regex(UUID_ANY_RE),
  chainId: cryptoChainIdSchema,
  txid: z.string().min(1).max(140),
  status: observationStatusSchema,
  matchResult: z.enum(['none', 'match', 'underpaid', 'wrong_address', 'wrong_asset', 'before_request', 'reverted']),
  receivedAmount: moneyWireSchema.optional(),
  blockHash: z.string().max(80).optional(),
  blockHeight: z.int().min(0).optional(),
  confirmations: z.int().min(0),
  requiredConfirmations: z.int().min(0),
  finalityPolicy: z.enum(['btc-6-conf', 'evm-finalized-tag']),
  verifierId: z.string().min(1).max(64),
  verifierTrust: verifierTrustSchema,
  observerRole: z.enum(['payer', 'payee']),
  firstSeenAt: timestamp().optional(),
  checkedAt: timestamp(),
  lastTipSeen: z.int().min(0),
  lastProgressAt: timestamp(),
  reorgCount: z.int().min(0),
  disagreement: z.boolean(),
  postFinalWatchUntil: z.int().min(0).optional(),
  deepReorgAlertAt: timestamp().optional(),
  budgetPausedAt: timestamp().optional(),
  revision: z.int().min(1),
});
export type ChainObservation = z.output<typeof chainObservationSchema>;

export const cryptoVerifierEndpointKindSchema = z.enum(['own-node', 'esplora', 'evm-jsonrpc', 'relay']);
export type CryptoVerifierEndpointKind = z.output<typeof cryptoVerifierEndpointKindSchema>;

export const cryptoVerifierEndpointSchema = z.strictObject({
  kind: cryptoVerifierEndpointKindSchema,
  url: z.string().min(1).max(512),
  apiKeyRef: z.string().min(1).max(128).optional(),
});
export type CryptoVerifierEndpointConfig = z.output<typeof cryptoVerifierEndpointSchema>;

export const cryptoVerifierConfigSchema = z.strictObject({
  chainId: cryptoChainIdSchema,
  endpoints: z.array(cryptoVerifierEndpointSchema).min(1).max(2),
  quorum: z.union([z.literal(1), z.literal(2)]).default(1),
  testedAt: timestamp(),
  ok: z.boolean(),
  consent: z.enum(['granted', 'missing']),
  revision: z.int().min(1),
});
export type CryptoVerifierConfig = z.output<typeof cryptoVerifierConfigSchema>;

export const cryptoRequestRepo = defineRepo({
  type: 'commerce.crypto_request',
  schema: cryptoPaymentRequestSchema,
  indexes: {
    status: (r) => r.status,
    obligation: (r) => `${r.dealId}:${r.obligationId}`,
    address: (r) => `${r.chainId}:${canonicalAddress(r.chainId, r.address)}`,
    dealId: (r) => r.dealId,
  },
});

export const chainObservationRepo = defineRepo({
  type: 'commerce.chain_observation',
  schema: chainObservationSchema,
  indexes: {
    claimId: (o) => o.claimId,
    tx: (o) => `${o.chainId}:${o.txid.toLowerCase()}`,
    requestId: (o) => o.requestId,
    status: (o) => o.status,
  },
});

export const cryptoVerifierConfigRepo = defineRepo({
  type: 'commerce.crypto_verifier_config',
  schema: cryptoVerifierConfigSchema,
  indexes: {},
});

/** Honest status label for a ChainObservation (PS-068-03.R06/R07/R08, never "N of 0"). */
export function formatObservationLabel(
  obs: ChainObservation,
  claim?: { readonly ackCid?: string; readonly verification?: { readonly source?: string } },
): string {
  if (obs.disagreement) return 'endpoint disagreement';
  if (obs.budgetPausedAt) return 'verification paused - check budget reached';
  if (obs.status === 'final') {
    if (obs.deepReorgAlertAt) return 'deep-reorg alert';
    if (claim?.ackCid && claim.verification?.source === 'chain') {
      return "final - confirmed by the payee's verifier (signed)";
    }
    return obs.observerRole === 'payer'
      ? 'final per your verifier; payee has not confirmed'
      : 'final per your verifier';
  }
  if (obs.status === 'confirmed') {
    return obs.finalityPolicy === 'evm-finalized-tag' || obs.requiredConfirmations <= 0
      ? 'awaiting finalized checkpoint'
      : `confirmed ${obs.confirmations} of ${obs.requiredConfirmations} per your verifier`;
  }
  if (obs.status === 'pending') return 'pending confirmation';
  if (obs.status === 'reorged') return 'reorged';
  if (obs.status === 'mismatched' || obs.status === 'failed') return 'transaction does not match request';
  return 'claimed (unverified)';
}

const routed = {
  claimId: uuidv7(),
  dealId: z.string().regex(UUID_ANY_RE),
  contextRef: contextRefSchema,
  obligationId: z.string().min(1).max(64),
  payerId: party,
  payeeId: party,
  chainId: cryptoChainIdSchema,
  txid: z.string().min(1).max(140),
};

export const cryptoConfirmingEvent = defineEvent('commerce.payment.confirming', 1, 'P2', z.strictObject({
  ...routed,
  confirmations: z.int().min(0),
  /** Absent for the EVM finalized-tag policy: never "N of 0". */
  requiredConfirmations: z.int().min(1).optional(),
  finalityPolicy: z.string().min(1).max(64),
  verifierId: z.string().min(1).max(64),
  label: z.string().min(1).max(120),
}));
export const cryptoConfirmedEvent = defineEvent('commerce.payment.confirmed', 1, 'P2', z.strictObject({
  ...routed,
  confirmations: z.int().min(0),
  blockHeight: z.int().min(0),
  verifierId: z.string().min(1).max(64),
}));
export const cryptoFinalizedEvent = defineEvent('commerce.payment.finalized', 1, 'P2', z.strictObject({
  ...routed,
  finalityPolicy: z.string().min(1).max(64),
  checkedAt: timestamp(),
  verifierId: z.string().min(1).max(64),
  observerRole: z.enum(['payer', 'payee']),
}));
export const cryptoReorgedEvent = defineEvent('commerce.payment.reorged', 1, 'P2', z.strictObject({
  ...routed,
  /** Absent when the transaction left the mempool before it was ever mined. */
  previousBlockHash: z.string().max(80).optional(),
  reorgCount: z.int().min(1),
}));
export const cryptoFailedEvent = defineEvent('commerce.payment.failed', 1, 'P2', z.strictObject({
  ...routed,
  reason: failureReasonSchema,
  receivedAmount: moneyWireSchema.optional(),
}));

/** PS-068-07.R06: every stored field carries an F10.S02.M02 class. */
function registerClassifications(schemaId: string, schema: z.ZodType, classOf: (path: string) => 'P0' | 'P1' | 'P2'): void {
  const map: classification.ClassificationMap = {
    schema: schemaId,
    fields: Object.fromEntries(classification.fieldPathsOfZod(schema).map((path) => [path, { class: classOf(path) }])),
  };
  try {
    classification.registerClassification(map);
  } catch {
    // Ignore duplicate registration across hot-reloaded test suites.
  }
}

// P2 unless listed: new fields default to the strictest class used here.
const PUBLIC_ASSET = /^(assetDescriptor\.|chainId$|asset$|status$|origin$|revision$|finalityPolicy$)/;
const INTERNAL = /^(id|vaultId|requestId|peerSync|expiresAt|createdAt|checkedAt|lastProgressAt|firstSeenAt)$/;
const classOf = (path: string): 'P0' | 'P1' | 'P2' => (PUBLIC_ASSET.test(path) ? 'P0' : INTERNAL.test(path) ? 'P1' : 'P2');

registerClassifications(CRYPTO_REQUEST_SCHEMA, cryptoPaymentRequestSchema, classOf);
registerClassifications(CHAIN_OBSERVATION_SCHEMA, chainObservationSchema, classOf);
