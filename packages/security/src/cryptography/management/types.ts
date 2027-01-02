// Domain schemas, constants, repositories, signing helpers, and injected ports for F16.S02.M02 (PS-129).
// 100% isomorphic: zero node: imports. All Ed25519 / JCS / SHA-256 primitives come from ../primitives.ts.
import {
  defineMachine,
  defineRepo,
  strictObject,
  timestamp,
  z,
  type AppError,
  type Result,
} from '@classrup/kernel';
import { ed25519 } from '@noble/curves/ed25519.js';
import { p256 } from '@noble/curves/nist.js';
import {
  canonicalizeBytes,
  decodeBase64url,
  ed25519Sign,
  ed25519VerifyStrict,
  encodeBase64url,
  publicKeyFromDid,
  sha256,
  sha256Base64url,
} from '../primitives.ts';
import type { FreshnessClass, SecurityEnvelope } from '../signatures/index.ts';

export const KEY_MANAGEMENT_MODULE_ID = 'F16.S02.M02' as const;
export const KEY_RECORD_SCHEMA_ID = 'classrup.security.keyrecord/v1' as const;
export const KEY_REVOCATION_SCHEMA_ID = 'classrup.security.keyrevocation/v1' as const;
export const REVOCATION_LIST_CONTEXT = 'classrup/revocation-list/v1' as const;

export const MAX_ACTIVE_DEVICE_KEYS_PER_PRINCIPAL = 10;
export const MAX_ACTIVE_RELAY_OWNED_KEYS = 20;
export const MAX_FINAL_CIDS = 120;
export const MAX_LIST_ENTRIES_PER_CALL = 500;
export const MAX_REVOCATION_STATEMENT_BYTES = 8192;
export const DAILY_RELAY_KEY_REGISTER_LIMIT = 20;
export const DAILY_REVOCATION_RECORD_LIMIT_PER_SOURCE = 50;

export const REVOCATION_PENDING_MS = 7 * 24 * 3_600_000;
export const RECOVERY_WAIT_MS = 72 * 3_600_000;
export const EFFECTIVE_FROM_MAX_FUTURE_MS = 10 * 60_000;
export const EFFECTIVE_FROM_MAX_BACKDATE_MS = 30 * 24 * 3_600_000;
export const LIST_HEAD_MAX_NEXT_UPDATE_MS = 24 * 3_600_000;
export const FRESHNESS_FRESH_MAX_AGE_MS = 24 * 3_600_000;
export const FRESHNESS_STALE_MAX_AGE_MS = 7 * 24 * 3_600_000;
export const HIGH_STAKES_MIN_SOURCES = 2;
export const DAY_MS = 24 * 3_600_000;

export const KEY_ALGORITHMS = ['ed25519', 'ecdsa_p256'] as const;
export type KeyAlgorithm = (typeof KEY_ALGORITHMS)[number];

export const KEY_PURPOSES = ['device_signing', 'relay_transport', 'vapid', 'peer_relay'] as const;
export type KeyPurpose = (typeof KEY_PURPOSES)[number];

export const KEY_RELATIONSHIPS = ['own', 'counterparty', 'relay_hosted', 'relay_owned', 'peer_relay'] as const;
export type KeyRelationship = (typeof KEY_RELATIONSHIPS)[number];

export const KEY_AUTHORITIES = ['f07_identity', 'f15_relay_identity', 'relay_config', 'f11_peer_pin'] as const;
export type KeyAuthority = (typeof KEY_AUTHORITIES)[number];

export const KEY_RECORD_STATUSES = ['active', 'revocation_pending', 'contested', 'revoked', 'expired'] as const;
export type KeyRecordStatus = (typeof KEY_RECORD_STATUSES)[number];

export const REVOCATION_REASONS = [
  'compromised',
  'lost',
  'stolen',
  'superseded',
  'retired',
  'recovery',
  'account_deleted',
  'administrative',
] as const;
export type RevocationReason = (typeof REVOCATION_REASONS)[number];

export const RELAY_OWNED_REVOCATION_REASONS = ['retired', 'compromised', 'administrative'] as const;
export const DEVICE_REVOCATION_REASONS = [
  'lost',
  'stolen',
  'retired',
  'compromised',
  'recovery',
  'superseded',
  'account_deleted',
] as const;

export const CID_PATTERN = /^sha256-[A-Za-z0-9_-]{43}$/;
export const KEY_THUMBPRINT_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

/** KeyRecord lifecycle state machine (F16.S02.M02 workflow_state_machine). revoked and expired are terminal. */
export const keyRecordMachine = defineMachine<
  KeyRecordStatus,
  'revoke' | 'start_pending' | 'expire' | 'confirm_revoke' | 'reject_pending' | 'contest' | 'resolve_revoke' | 'resolve_keep'
>({
  initial: 'active',
  terminal: ['revoked', 'expired'],
  transitions: [
    { from: 'active', on: 'revoke', to: 'revoked' },
    { from: 'active', on: 'start_pending', to: 'revocation_pending' },
    { from: 'active', on: 'expire', to: 'expired' },
    { from: 'revocation_pending', on: 'confirm_revoke', to: 'revoked' },
    { from: 'revocation_pending', on: 'reject_pending', to: 'active' },
    { from: 'revocation_pending', on: 'contest', to: 'contested' },
    { from: 'contested', on: 'resolve_revoke', to: 'revoked' },
    { from: 'contested', on: 'resolve_keep', to: 'active' },
  ],
});

/** SHA-256 thumbprint of raw public key bytes, unpadded base64url (43 chars). */
export function computeKeyThumbprint(rawPublicKey: Uint8Array): string {
  return encodeBase64url(sha256(rawPublicKey));
}

function encodeBase58Btc(bytes: Uint8Array): string {
  if (bytes.length === 0) return '';
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros += 1;
  let num = 0n;
  for (let i = 0; i < bytes.length; i += 1) {
    num = (num << 8n) | BigInt(bytes[i]!);
  }
  let encoded = '';
  while (num > 0n) {
    const rem = Number(num % 58n);
    encoded = BASE58_ALPHABET[rem]! + encoded;
    num /= 58n;
  }
  return '1'.repeat(zeros) + encoded;
}

/** F07.S01.M01 display fingerprint: first 16 base58btc characters of SHA-256 over the raw public key. */
export function computeKeyFingerprint(rawPublicKey: Uint8Array): string {
  const digest = sha256(rawPublicKey);
  return encodeBase58Btc(digest).slice(0, 16);
}

/** Formats the 16-char fingerprint into 4 groups of 4 for UI display. */
export function formatKeyFingerprint(fingerprint: string): string {
  return fingerprint.replace(/(.{4})(?=.)/g, '$1-');
}

/** Content identifier (`sha256-<base64url>`) over canonical bytes. */
export function computeContentId(bytes: Uint8Array): string {
  return `sha256-${sha256Base64url(bytes)}`;
}

/** Validates that raw public key bytes are a valid canonical curve point for the declared algorithm. */
export function isValidAlgorithmPublicKey(algorithm: KeyAlgorithm, rawBytes: Uint8Array): boolean {
  if (algorithm === 'ed25519') {
    if (rawBytes.length !== 32) return false;
    try {
      const point = ed25519.Point.fromBytes(rawBytes, false);
      return !point.isSmallOrder() && point.isTorsionFree();
    } catch {
      return false;
    }
  }
  if (algorithm === 'ecdsa_p256') {
    if (rawBytes.length !== 33 && rawBytes.length !== 65) return false;
    try {
      const point = p256.Point.fromBytes(rawBytes);
      point.assertValidity();
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

/** Decodes a base64url public key string (or did:key for ed25519) and checks point validity. */
export function decodeAndValidatePublicKey(algorithm: KeyAlgorithm, encoded: string): Uint8Array | null {
  try {
    if (algorithm === 'ed25519' && encoded.startsWith('did:key:')) {
      const raw = publicKeyFromDid(encoded);
      return isValidAlgorithmPublicKey('ed25519', raw) ? raw : null;
    }
    const maxLen = algorithm === 'ed25519' ? 32 : 65;
    const raw = decodeBase64url(encoded, maxLen);
    return isValidAlgorithmPublicKey(algorithm, raw) ? raw : null;
  } catch {
    return null;
  }
}

export const keyRecordSchema = strictObject({
  id: z.string().min(1).max(128),
  tenantId: z.string().min(1).max(128),
  keyId: z.string().regex(KEY_THUMBPRINT_PATTERN),
  publicKey: z.string().min(1).max(256),
  algorithm: z.enum(KEY_ALGORITHMS),
  purpose: z.enum(KEY_PURPOSES),
  ownerPrincipal: z.string().min(1).max(256),
  relationship: z.enum(KEY_RELATIONSHIPS),
  authority: z.enum(KEY_AUTHORITIES),
  status: z.enum(KEY_RECORD_STATUSES),
  docSeq: z.int().min(0).optional(),
  docCid: z.string().min(1).max(128).optional(),
  notBefore: timestamp(),
  notAfter: timestamp().optional(),
  firstSeenAt: timestamp(),
  pendingUntil: timestamp().optional(),
  revokedAt: timestamp().optional(),
  revocationEffectiveFrom: timestamp().optional(),
  earliestEvidenceAt: timestamp().optional(),
  effectiveFromClamped: z.boolean().optional(),
  revocationReason: z.enum(REVOCATION_REASONS).optional(),
  finalCids: z.array(z.string().regex(CID_PATTERN)).max(MAX_FINAL_CIDS).optional(),
  revocationStatementCid: z.string().min(1).max(128).optional(),
  freshnessCheckedAt: timestamp(),
  freshnessIssuedAt: timestamp().optional(),
  freshnessSources: z.array(z.string().min(1).max(256)).max(64),
  revision: z.int().min(1),
});

export type KeyRecord = z.output<typeof keyRecordSchema>;

export const revokedKeyEntrySchema = strictObject({
  keyHash: z.string().regex(KEY_THUMBPRINT_PATTERN),
  revokedAt: timestamp(),
  revocationStatementCid: z.string().min(1).max(128),
  reason: z.enum(REVOCATION_REASONS).optional(),
  ownerPrincipal: z.string().min(1).max(256).optional(),
  revocationEffectiveFrom: timestamp().optional(),
  earliestEvidenceAt: timestamp().optional(),
  effectiveFromClamped: z.boolean().optional(),
  finalCids: z.array(z.string().regex(CID_PATTERN)).max(MAX_FINAL_CIDS).optional(),
});

export type RevokedKeyEntry = z.output<typeof revokedKeyEntrySchema>;

export const revocationListHeadPayloadSchema = strictObject({
  relayId: z.string().min(1).max(256),
  listSeq: z.int().min(0),
  issuedAt: timestamp(),
  nextUpdateBy: timestamp(),
  headHash: z.string().min(1).max(128),
  entryCount: z.int().min(0),
});

export type RevocationListHeadPayload = z.output<typeof revocationListHeadPayloadSchema>;

export const storedRevocationListHeadSchema = strictObject({
  relayId: z.string().min(1).max(256),
  listSeq: z.int().min(0),
  issuedAt: timestamp(),
  nextUpdateBy: timestamp(),
  headHash: z.string().min(1).max(128),
  entryCount: z.int().min(0),
  signature: z.string().min(1).max(256),
  kid: z.string().min(1).max(256),
  signedAt: timestamp(),
  payloadHash: z.string().regex(CID_PATTERN),
  fetchedAt: timestamp(),
  replayCount: z.int().min(0),
  lastReplaySeq: z.int().min(0).optional(),
  lastReplayAt: timestamp().optional(),
});

export type StoredRevocationListHead = z.output<typeof storedRevocationListHeadSchema>;

export const revocationListEntrySchema = strictObject({
  seq: z.int().min(1),
  seqKey: z.string().min(1).max(32),
  keyHash: z.string().regex(KEY_THUMBPRINT_PATTERN),
  did: z.string().min(1).max(256).optional(),
  docSeq: z.int().min(0).optional(),
  docCid: z.string().min(1).max(128).optional(),
  revocationStatementCid: z.string().min(1).max(128).optional(),
  reason: z.enum(REVOCATION_REASONS),
  revokedAt: timestamp(),
  effectiveFrom: timestamp(),
  relayId: z.string().min(1).max(256).optional(),
});

export type RevocationListEntry = z.output<typeof revocationListEntrySchema>;

export const keyMgmtMetaSchema = strictObject({
  id: z.string().min(1).max(256),
  listSeq: z.int().min(0).optional(),
  count: z.int().min(0).optional(),
  windowStartMs: z.int().min(0).optional(),
  statementCid: z.string().min(1).max(128).optional(),
  keyRecordId: z.string().min(1).max(128).optional(),
  keyId: z.string().min(1).max(128).optional(),
  finalCids: z.array(z.string().regex(CID_PATTERN)).max(MAX_FINAL_CIDS).optional(),
});

export type KeyMgmtMeta = z.output<typeof keyMgmtMetaSchema>;

export const keyRecordRepo = defineRepo({
  type: 'security.key_record',
  schema: keyRecordSchema,
  indexes: {
    keyId: (r) => r.keyId,
    ownerPrincipal: (r) => r.ownerPrincipal,
    status: (r) => r.status,
    relationship: (r) => r.relationship,
  },
});

export const revokedKeyRepo = defineRepo({
  type: 'security.revoked_key',
  schema: revokedKeyEntrySchema,
  indexes: {
    keyHash: (r) => r.keyHash,
  },
});

export const revocationListHeadRepo = defineRepo({
  type: 'security.revocation_list_head',
  schema: storedRevocationListHeadSchema,
  indexes: {
    relayId: (r) => r.relayId,
  },
});

export const revocationListEntryRepo = defineRepo({
  type: 'security.revocation_list_entry',
  schema: revocationListEntrySchema,
  indexes: {
    keyHash: (r) => r.keyHash,
    seqKey: (r) => r.seqKey,
    relayId: (r) => r.relayId,
  },
});

export const keyMgmtMetaRepo = defineRepo({
  type: 'security.key_mgmt_meta',
  schema: keyMgmtMetaSchema,
  indexes: {},
});

/** Canonical payload of classrup.security.keyrevocation/v1. */
export const keyRevocationStatementSchema = strictObject({
  schema: z.literal(KEY_REVOCATION_SCHEMA_ID).optional(),
  keyId: z.string().regex(KEY_THUMBPRINT_PATTERN),
  publicKey: z.string().min(1).max(256),
  ownerPrincipal: z.string().min(1).max(256),
  reason: z.enum(REVOCATION_REASONS),
  effectiveFrom: timestamp().optional(),
  revokedByKey: z.string().min(1).max(256),
  finalCids: z.array(z.string().regex(CID_PATTERN)).max(MAX_FINAL_CIDS).optional(),
});

export type KeyRevocationStatement = z.output<typeof keyRevocationStatementSchema>;

export function buildKeyRevocationSigningBytes(statement: KeyRevocationStatement): Uint8Array {
  return canonicalizeBytes({
    schema: KEY_REVOCATION_SCHEMA_ID,
    keyId: statement.keyId,
    publicKey: statement.publicKey,
    ownerPrincipal: statement.ownerPrincipal,
    reason: statement.reason,
    ...(statement.effectiveFrom !== undefined ? { effectiveFrom: statement.effectiveFrom } : {}),
    revokedByKey: statement.revokedByKey,
    ...(statement.finalCids !== undefined ? { finalCids: statement.finalCids } : {}),
  });
}

export function computeRevocationStatementCid(statement: KeyRevocationStatement, signature: string): string {
  return computeContentId(
    canonicalizeBytes({
      statement: {
        schema: KEY_REVOCATION_SCHEMA_ID,
        keyId: statement.keyId,
        publicKey: statement.publicKey,
        ownerPrincipal: statement.ownerPrincipal,
        reason: statement.reason,
        ...(statement.effectiveFrom !== undefined ? { effectiveFrom: statement.effectiveFrom } : {}),
        revokedByKey: statement.revokedByKey,
        ...(statement.finalCids !== undefined ? { finalCids: statement.finalCids } : {}),
      },
      signature,
    }),
  );
}

/** Signs a classrup.security.keyrevocation/v1 statement using Ed25519. */
export function signKeyRevocationStatement(
  statement: KeyRevocationStatement,
  privateKey: Uint8Array,
): { readonly statement: KeyRevocationStatement; readonly signature: string; readonly cid: string } {
  const normalized: KeyRevocationStatement = { ...statement, schema: KEY_REVOCATION_SCHEMA_ID };
  const sigBytes = ed25519Sign(buildKeyRevocationSigningBytes(normalized), privateKey);
  const signature = encodeBase64url(sigBytes);
  return {
    statement: normalized,
    signature,
    cid: computeRevocationStatementCid(normalized, signature),
  };
}

/** Verifies a classrup.security.keyrevocation/v1 signature strictly via ed25519VerifyStrict from ../primitives.ts. */
export function verifyKeyRevocationStatementSignature(
  statement: KeyRevocationStatement,
  signature: string,
  signerPublicKey: Uint8Array,
): boolean {
  try {
    const sigBytes = decodeBase64url(signature, 64);
    if (sigBytes.length !== 64) return false;
    return ed25519VerifyStrict(sigBytes, buildKeyRevocationSigningBytes(statement), signerPublicKey);
  } catch {
    return false;
  }
}

export interface ExternalUserKeyStatus {
  readonly status: KeyRecordStatus;
  readonly algorithm?: KeyAlgorithm;
  readonly purpose?: KeyPurpose;
  readonly revokedAt?: string;
  readonly revocationReason?: RevocationReason;
  readonly revocationEffectiveFrom?: string;
  readonly effectiveFromClamped?: boolean;
  readonly finalCids?: readonly string[];
  readonly docSeq?: number;
  readonly docCid?: string;
}

/** Injected F07.S02.M01 KeyStatusPort (wired at composition root). */
export interface ExternalKeyStatusPort {
  keyStatus(
    did: string,
    publicKey: string,
    at?: string,
  ): Promise<ExternalUserKeyStatus | null> | ExternalUserKeyStatus | null;
}

/** Injected F07.S02.M01 IdentityRefreshPort. */
export interface IdentityRefreshPort {
  refresh(did: string, relays?: readonly string[]): Promise<void> | void;
}

/** Injected F11.S03.M01 PeerKeyPort. */
export interface PeerKeyPort {
  resolveKey(peerId: string):
    | Promise<{ readonly keyId?: string; readonly publicKey: string; readonly ownerPrincipal?: string } | null>
    | { readonly keyId?: string; readonly publicKey: string; readonly ownerPrincipal?: string }
    | null;
}

/** Relay identity signing capability for relay-owned key revocations and revocation list heads. */
export interface KeyManagementRelaySigner {
  readonly relayId: string;
  readonly relayDid: string;
  readonly keyId: string;
  readonly publicKey: Uint8Array;
  sign(bytes: Uint8Array): Uint8Array | Promise<Uint8Array>;
}

// Command & query input schemas
export const registerKeyRecordInputSchema = strictObject({
  purpose: z.string().min(1).max(64),
  publicKey: z.string().min(1).max(256),
  algorithm: z.string().min(1).max(64),
  notAfter: timestamp().optional(),
  ownerPrincipal: z.string().min(1).max(256).optional(),
});

export type RegisterKeyRecordInput = z.output<typeof registerKeyRecordInputSchema>;

export const revokeKeyRecordInputSchema = strictObject({
  keyId: z.string().min(1).max(128),
  reason: z.enum(REVOCATION_REASONS),
  effectiveFrom: timestamp().optional(),
  expectedRevision: z.int().min(1),
  finalCids: z.array(z.string().max(128)).max(200).optional(),
});

export type RevokeKeyRecordInput = z.output<typeof revokeKeyRecordInputSchema>;

export const recordRevocationInputSchema = strictObject({
  revocationStatement: z.record(z.string().max(128), z.unknown()),
  signature: z.string().min(1).max(256),
  source: z.string().min(1).max(256),
  relayReceipt: strictObject({
    receivedAt: timestamp(),
    relayId: z.string().min(1).max(256).optional(),
  }).optional(),
});

export type RecordRevocationInput = z.output<typeof recordRevocationInputSchema>;

export const revocationListEntryInputSchema = strictObject({
  keyHash: z.string().regex(KEY_THUMBPRINT_PATTERN),
  did: z.string().min(1).max(256).optional(),
  docSeq: z.int().min(0).optional(),
  docCid: z.string().min(1).max(128).optional(),
  revocationStatementCid: z.string().min(1).max(128).optional(),
  reason: z.enum(REVOCATION_REASONS),
  revokedAt: timestamp(),
  effectiveFrom: timestamp(),
});

export const ingestRevocationListInputSchema = strictObject({
  relayId: z.string().min(1).max(256),
  head: z.unknown(),
  entries: z.array(revocationListEntryInputSchema).max(MAX_LIST_ENTRIES_PER_CALL + 1),
  cursor: z.string().min(1).max(256).optional(),
});

export type IngestRevocationListInput = z.output<typeof ingestRevocationListInputSchema>;

export const getKeyStatusInputSchema = strictObject({
  keyId: z.string().min(1).max(128).optional(),
  did: z.string().min(1).max(256).optional(),
  publicKey: z.string().min(1).max(256).optional(),
  at: timestamp().optional(),
  statementCid: z.string().min(1).max(128).optional(),
  highStakes: z.boolean().optional(),
});

export type GetKeyStatusInput = z.output<typeof getKeyStatusInputSchema>;

export const getKeyRecordInputSchema = strictObject({
  keyId: z.string().min(1).max(128),
});

export type GetKeyRecordInput = z.output<typeof getKeyRecordInputSchema>;

export const listRevocationsInputSchema = strictObject({
  sinceSeq: z.int().min(0).optional(),
  cursor: z.string().min(1).max(256).optional(),
  limit: z.int().min(1).max(MAX_LIST_ENTRIES_PER_CALL).optional(),
});

export type ListRevocationsInput = z.output<typeof listRevocationsInputSchema>;

export const listOwnKeysInputSchema = strictObject({
  includeRevoked: z.boolean().optional(),
});

export type ListOwnKeysInput = z.output<typeof listOwnKeysInputSchema>;

// Output types
export interface KeyStatusResult {
  readonly status: KeyRecordStatus;
  readonly algorithm: KeyAlgorithm;
  readonly purpose: KeyPurpose;
  readonly relationship: KeyRelationship;
  readonly authority: KeyAuthority;
  readonly revokedAt?: string;
  readonly revocationReason?: RevocationReason;
  readonly revocationEffectiveFrom?: string;
  readonly effectiveFromClamped: boolean;
  readonly finalListed: boolean;
  readonly freshnessCheckedAt: string;
  readonly freshnessIssuedAt?: string;
  readonly freshnessAgeMs: number;
  readonly independentSources: number;
  readonly freshnessClass: FreshnessClass;
}

export interface KeyGetResult {
  readonly keyId: string;
  readonly publicKey: string;
  readonly algorithm: KeyAlgorithm;
  readonly purpose: KeyPurpose;
  readonly ownerPrincipal: string;
  readonly relationship: KeyRelationship;
  readonly status: KeyRecordStatus;
}

export interface PublicRevocationListItem {
  readonly keyHash: string;
  readonly did?: string;
  readonly docSeq?: number;
  readonly docCid?: string;
  readonly revocationStatementCid?: string;
  readonly reason: RevocationReason;
  readonly revokedAt: string;
  readonly effectiveFrom: string;
}

export interface ListRevocationsResult {
  readonly head: SecurityEnvelope | (RevocationListHeadPayload & { readonly signed: false });
  readonly items: readonly PublicRevocationListItem[];
  readonly nextCursor?: string;
}

export interface KeyRegisteredEventPayload {
  readonly keyRecordId: string;
  readonly keyId: string;
  readonly publicKey: string;
  readonly algorithm: KeyAlgorithm;
  readonly purpose: KeyPurpose;
  readonly ownerPrincipal: string;
  readonly relationship: KeyRelationship;
  readonly authority: KeyAuthority;
  readonly docSeq?: number;
}

export interface KeyRevokedEventPayload {
  readonly keyRecordId: string;
  readonly keyId: string;
  readonly ownerPrincipal: string;
  readonly purpose: KeyPurpose;
  readonly relationship: KeyRelationship;
  readonly reason: RevocationReason;
  readonly revokedAt: string;
  readonly revocationEffectiveFrom: string;
  readonly effectiveFromClamped: boolean;
  readonly source: string;
}

export interface KeyManagementMutationResult<T> {
  readonly data: T;
  readonly registeredEvents: readonly KeyRegisteredEventPayload[];
  readonly revokedEvents: readonly KeyRevokedEventPayload[];
}

export type KeyManagementResult<T> = Result<T, AppError>;
