// Domain schemas, canonical identifiers, signing helpers, repos, and ports for F15.S02.M01 (PS-118) Relay Service.
import { randomBytes } from 'node:crypto';
import {
  defineMachine,
  defineRepo,
  strictObject,
  timestamp,
  z,
  type AppError,
  type Result,
  type WriteScope,
} from '@classrup/kernel';
import {
  bytesToHex,
  canonicalizeBytes,
  createSecret,
  decodeBase64url,
  ed25519GetPublicKey,
  ed25519Sign,
  ed25519VerifyStrict,
  encodeBase64url,
  sha256,
  sha256Base64url,
  type Secret,
} from '@classrup/security';

export const RELAY_SERVICE_MODULE_ID = 'F15.S02.M01' as const;
export const RELAY_IDENTITY_SCHEMA_ID = 'classrup.platform.relay_identity/v1' as const;
export const RELAY_ROTATION_SCHEMA_ID = 'classrup.platform.relay_rotation/v1' as const;
export const RELAY_REVOCATION_SCHEMA_ID = 'classrup.platform.relay_key_revocation/v1' as const;
export const RELAY_RECEIPT_SCHEMA_ID = 'classrup.platform.relay_receipt/v1' as const;
export const RELAY_RESTORE_SCHEMA_ID = 'classrup.platform.relay_restore/v1' as const;

export const RELAY_ROTATE_CONTEXT = 'classrup-relay-rotate:v1' as const;
export const RELAY_REVOKE_CONTEXT = 'classrup-relay-revoke:v1' as const;
export const RELAY_RECEIPT_CONTEXT = 'classrup-relay-receipt:v1' as const;

export const ROTATION_COOLDOWN_MS = 86_400_000;
export const MAX_WELL_KNOWN_SECTION_BYTES = 65_536;
export const MAX_RESTORE_ANNOUNCEMENTS_SERVED = 10;
export const MAX_ROTATE_REASON_CHARS = 200;

export const RELAY_PROCESS_STATES = ['starting', 'ready', 'draining', 'stopped'] as const;
export type RelayProcessState = (typeof RELAY_PROCESS_STATES)[number];

export const RELAY_IDENTITY_STATUSES = ['active', 'retired', 'revoked'] as const;
export type RelayIdentityStatus = (typeof RELAY_IDENTITY_STATUSES)[number];

export const RELAY_REVOKE_REASONS = ['compromised', 'lost', 'superseded'] as const;
export type RelayRevokeReason = (typeof RELAY_REVOKE_REASONS)[number];

const TEXT_ENCODER = new TextEncoder();
const BASE32_LOWER = 'abcdefghijklmnopqrstuvwxyz234567';

/** RFC 4648 lowercase base32 without padding. */
function encodeBase32Lower(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    value = (value << 8) | bytes[i]!;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_LOWER[(value >>> (bits - 5)) & 31]!;
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32_LOWER[(value << (5 - bits)) & 31]!;
  }
  return out;
}

/** Canonical relayId: 'relay:' + first 26 chars of lowercase RFC 4648 base32 of SHA-256(genesis public key). */
export function deriveRelayId(genesisPublicKey: Uint8Array): string {
  return `relay:${encodeBase32Lower(sha256(genesisPublicKey)).slice(0, 26)}`;
}

/** First 16 lowercase hex chars of SHA-256(genesis public key) displayed in Settings > Relays. */
export function relayIdentityFingerprint(genesisPublicKey: Uint8Array): string {
  return bytesToHex(sha256(genesisPublicKey)).slice(0, 16);
}

/** Canonical keyId: '<relayId>#k<seq>'. */
export function formatRelayKeyId(relayId: string, seq: number): string {
  return `${relayId}#k${seq}`;
}

/** Canonical destination string for relay receipts and vault routing. */
export function formatRelayDestination(
  relayId: string,
  target?: { readonly kind: 'mailbox' | 'index' | 'auction'; readonly id: string } | { readonly kind: 'direct'; readonly did: string },
): string {
  if (!target) return relayId;
  if (target.kind === 'direct') return `direct:${target.did}`;
  return `${relayId}/${target.kind}/${target.id}`;
}

function contextPrefixedBytes(context: string, body: unknown): Uint8Array {
  const prefix = TEXT_ENCODER.encode(`${context}\n`);
  const payload = canonicalizeBytes(body);
  const out = new Uint8Array(prefix.length + payload.length);
  out.set(prefix, 0);
  out.set(payload, prefix.length);
  return out;
}

export function statementCidOf(value: unknown): string {
  return `sha256-${sha256Base64url(canonicalizeBytes(value))}`;
}

export const relayProcessMachine = defineMachine<
  RelayProcessState,
  'ready' | 'fail_start' | 'drain' | 'stop'
>({
  initial: 'starting',
  terminal: ['stopped'],
  transitions: [
    { from: 'starting', on: 'ready', to: 'ready' },
    { from: 'starting', on: 'fail_start', to: 'stopped' },
    { from: 'ready', on: 'drain', to: 'draining' },
    { from: 'draining', on: 'stop', to: 'stopped' },
  ],
});

export const relayIdentityMachine = defineMachine<
  RelayIdentityStatus,
  'retire' | 'revoke'
>({
  initial: 'active',
  terminal: ['revoked'],
  transitions: [
    { from: 'active', on: 'retire', to: 'retired' },
    { from: 'active', on: 'revoke', to: 'revoked' },
    { from: 'retired', on: 'revoke', to: 'revoked' },
  ],
});

export const relayRotationStatementSchema = strictObject({
  schema: z.literal(RELAY_ROTATION_SCHEMA_ID).optional(),
  relayId: z.string().min(1).max(128),
  prevKeyId: z.string().min(1).max(160),
  newKeyId: z.string().min(1).max(160),
  newPublicKey: z.string().min(1).max(128),
  seq: z.int().min(2),
  rotatedAt: timestamp(),
  reason: z.string().max(MAX_ROTATE_REASON_CHARS).optional(),
  sig: z.string().min(1).max(128),
});

export type RelayRotationStatement = z.output<typeof relayRotationStatementSchema>;

export const relayRevocationStatementSchema = strictObject({
  schema: z.literal(RELAY_REVOCATION_SCHEMA_ID).optional(),
  relayId: z.string().min(1).max(128),
  keyId: z.string().min(1).max(160),
  revokedAt: timestamp(),
  reason: z.enum(RELAY_REVOKE_REASONS),
  successorRelayId: z.string().min(1).max(128).optional(),
  sig: z.string().min(1).max(128),
});

export type RelayRevocationStatement = z.output<typeof relayRevocationStatementSchema>;

export const relayRestoreAnnouncementSchema = strictObject({
  schema: z.literal(RELAY_RESTORE_SCHEMA_ID).optional(),
  relayId: z.string().min(1).max(128),
  keyId: z.string().min(1).max(160),
  restoredTo: timestamp(),
  lostWindow: strictObject({
    from: timestamp(),
    to: timestamp(),
  }),
  lastReceiptSeq: z.int().min(0),
  epoch: z.int().min(0),
  announcedAt: timestamp(),
  predecessorRelayId: z.string().min(1).max(128).optional(),
  sig: z.string().min(1).max(128),
});

export type RelayRestoreAnnouncement = z.output<typeof relayRestoreAnnouncementSchema>;

export const relayReceiptSchema = strictObject({
  relayId: z.string().min(1).max(128),
  keyId: z.string().min(1).max(160),
  destination: z.string().min(1).max(512),
  digest: z.string().regex(/^sha256-[A-Za-z0-9_-]{43}$/),
  cid: z.string().min(1).max(128).optional(),
  receivedAt: timestamp(),
  epoch: z.int().min(0),
  seq: z.int().min(1),
  sig: z.string().min(1).max(128),
});

export type RelayReceipt = z.output<typeof relayReceiptSchema>;

export function signRelayRotationStatement(
  body: Omit<RelayRotationStatement, 'sig'>,
  prevPrivateKey: Uint8Array,
): RelayRotationStatement {
  const payload = {
    relayId: body.relayId,
    prevKeyId: body.prevKeyId,
    newKeyId: body.newKeyId,
    newPublicKey: body.newPublicKey,
    seq: body.seq,
    rotatedAt: body.rotatedAt,
    ...(body.reason !== undefined ? { reason: body.reason } : {}),
  };
  const sig = encodeBase64url(ed25519Sign(contextPrefixedBytes(RELAY_ROTATE_CONTEXT, payload), prevPrivateKey));
  return { schema: RELAY_ROTATION_SCHEMA_ID, ...payload, sig };
}

export function verifyRelayRotationStatement(
  statement: RelayRotationStatement,
  prevPublicKey: Uint8Array,
): boolean {
  try {
    const sigBytes = decodeBase64url(statement.sig, 64);
    const payload = {
      relayId: statement.relayId,
      prevKeyId: statement.prevKeyId,
      newKeyId: statement.newKeyId,
      newPublicKey: statement.newPublicKey,
      seq: statement.seq,
      rotatedAt: statement.rotatedAt,
      ...(statement.reason !== undefined ? { reason: statement.reason } : {}),
    };
    return ed25519VerifyStrict(sigBytes, contextPrefixedBytes(RELAY_ROTATE_CONTEXT, payload), prevPublicKey);
  } catch {
    return false;
  }
}

export function signRelayRevocationStatement(
  body: Omit<RelayRevocationStatement, 'sig'>,
  revokedKeyPrivate: Uint8Array,
): RelayRevocationStatement {
  const payload = {
    relayId: body.relayId,
    keyId: body.keyId,
    revokedAt: body.revokedAt,
    reason: body.reason,
    ...(body.successorRelayId !== undefined ? { successorRelayId: body.successorRelayId } : {}),
  };
  const sig = encodeBase64url(ed25519Sign(contextPrefixedBytes(RELAY_REVOKE_CONTEXT, payload), revokedKeyPrivate));
  return { schema: RELAY_REVOCATION_SCHEMA_ID, ...payload, sig };
}

export function verifyRelayRevocationStatement(
  statement: RelayRevocationStatement,
  revokedPublicKey: Uint8Array,
): boolean {
  try {
    const sigBytes = decodeBase64url(statement.sig, 64);
    const payload = {
      relayId: statement.relayId,
      keyId: statement.keyId,
      revokedAt: statement.revokedAt,
      reason: statement.reason,
      ...(statement.successorRelayId !== undefined ? { successorRelayId: statement.successorRelayId } : {}),
    };
    return ed25519VerifyStrict(sigBytes, contextPrefixedBytes(RELAY_REVOKE_CONTEXT, payload), revokedPublicKey);
  } catch {
    return false;
  }
}

export function signRelayReceipt(
  body: Omit<RelayReceipt, 'sig'>,
  activePrivateKey: Uint8Array,
): RelayReceipt {
  const payload = {
    relayId: body.relayId,
    keyId: body.keyId,
    destination: body.destination,
    digest: body.digest,
    ...(body.cid !== undefined ? { cid: body.cid } : {}),
    receivedAt: body.receivedAt,
    epoch: body.epoch,
    seq: body.seq,
  };
  const sig = encodeBase64url(ed25519Sign(contextPrefixedBytes(RELAY_RECEIPT_CONTEXT, payload), activePrivateKey));
  return { ...payload, sig };
}

export function verifyRelayReceipt(receipt: RelayReceipt, publicKey: Uint8Array): boolean {
  try {
    const sigBytes = decodeBase64url(receipt.sig, 64);
    const payload = {
      relayId: receipt.relayId,
      keyId: receipt.keyId,
      destination: receipt.destination,
      digest: receipt.digest,
      ...(receipt.cid !== undefined ? { cid: receipt.cid } : {}),
      receivedAt: receipt.receivedAt,
      epoch: receipt.epoch,
      seq: receipt.seq,
    };
    return ed25519VerifyStrict(sigBytes, contextPrefixedBytes(RELAY_RECEIPT_CONTEXT, payload), publicKey);
  } catch {
    return false;
  }
}

export const relayIdentityRecordSchema = strictObject({
  id: z.string().min(1).max(128),
  relayId: z.string().min(1).max(128),
  keyId: z.string().min(1).max(160),
  seq: z.int().min(1),
  publicKey: z.string().min(1).max(128),
  status: z.enum(RELAY_IDENTITY_STATUSES),
  prevKeyId: z.string().min(1).max(160).optional(),
  displayName: z.string().min(1).max(80),
  publicUrl: z.string().min(1).max(512),
  createdAt: timestamp(),
  retiredAt: timestamp().optional(),
  rotationStatement: relayRotationStatementSchema.optional(),
  revokedAt: timestamp().optional(),
  revokeReason: z.enum(RELAY_REVOKE_REASONS).optional(),
  revocationStatement: relayRevocationStatementSchema.optional(),
  predecessorRelayId: z.string().min(1).max(128).optional(),
  revision: z.int().min(1),
});

export type RelayIdentityRecord = z.output<typeof relayIdentityRecordSchema>;

export const relayIdentityMetaSchema = strictObject({
  id: z.string().min(1).max(64),
  currentRelayId: z.string().min(1).max(128),
  displayName: z.string().min(1).max(80),
  publicUrl: z.string().min(1).max(512),
  predecessorRelayId: z.string().min(1).max(128).optional(),
  receiptEpoch: z.int().min(0),
  receiptSeq: z.int().min(0),
  lastRotatedAt: timestamp().optional(),
  restoreAnnouncements: z.array(relayRestoreAnnouncementSchema).max(50),
});

export type RelayIdentityMeta = z.output<typeof relayIdentityMetaSchema>;

export const relayIdentityRepo = defineRepo({
  type: 'relay.identity',
  schema: relayIdentityRecordSchema,
  indexes: {
    relayId: (r) => r.relayId,
    keyId: (r) => r.keyId,
    status: (r) => r.status,
  },
});

export const relayIdentityMetaRepo = defineRepo({
  type: 'relay.identity_meta',
  schema: relayIdentityMetaSchema,
  indexes: {},
});

/** Holds private seeds inside F16.S01.M02 Secret wrappers and manages pre-signed revocation certificates. */
export interface RelayKeyMaterialPort {
  generateKeyPair(): { readonly seed: Secret; readonly publicKey: Uint8Array; readonly publicKeyB64: string };
  storeKey(keyId: string, seed: Secret, preSignedRevocationCert: RelayRevocationStatement): void;
  getSeed(keyId: string): Secret | undefined;
  getRevocationCertificate(keyId: string): RelayRevocationStatement | undefined;
  deleteSeed(keyId: string): void;
  setPendingSuccessor(successor: { readonly relayId: string; readonly seed: Secret; readonly publicKey: Uint8Array; readonly publicKeyB64: string; readonly predecessorRelayId: string }): void;
  consumePendingSuccessor(): { readonly relayId: string; readonly seed: Secret; readonly publicKey: Uint8Array; readonly publicKeyB64: string; readonly predecessorRelayId: string } | undefined;
}

export function createMemoryRelayKeyMaterialPort(): RelayKeyMaterialPort {
  const seeds = new Map<string, Secret>();
  const certs = new Map<string, RelayRevocationStatement>();
  let pendingSuccessor:
    | { readonly relayId: string; readonly seed: Secret; readonly publicKey: Uint8Array; readonly publicKeyB64: string; readonly predecessorRelayId: string }
    | undefined;

  return {
    generateKeyPair() {
      const raw = new Uint8Array(randomBytes(32));
      const publicKey = ed25519GetPublicKey(raw);
      const seed = createSecret(encodeBase64url(raw), {
        name: 'relay_identity_seed',
        source: 'memory',
        loadedAt: new Date().toISOString(),
        kind: 'signing',
      });
      return { seed, publicKey, publicKeyB64: encodeBase64url(publicKey) };
    },
    storeKey(keyId, seed, cert) {
      seeds.set(keyId, seed);
      certs.set(keyId, cert);
    },
    getSeed: (keyId) => seeds.get(keyId),
    getRevocationCertificate: (keyId) => certs.get(keyId),
    deleteSeed(keyId) {
      seeds.delete(keyId);
    },
    setPendingSuccessor(successor) {
      pendingSuccessor = successor;
    },
    consumePendingSuccessor() {
      const s = pendingSuccessor;
      pendingSuccessor = undefined;
      return s;
    },
  };
}

/** Inverted-registration port for named sections of /.well-known/classrup-relay.json (max 64 KiB each). */
export interface WellKnownSectionPort {
  readonly sectionName: string;
  readonly version: string;
  read(): unknown | Promise<unknown>;
}

/** Inverted-registration signer port (never exposes private seed). */
export interface RelaySignerPort {
  sign(context: string, bytes: Uint8Array): Promise<Result<{ readonly keyId: string; readonly sig: string }, AppError>>;
}

/** Inverted-registration hook called by initNewIdentity before port opens (F15.S03.M03). */
export type NewIdentityHook = (params: {
  readonly relayId: string;
  readonly keyId: string;
  readonly predecessorRelayId: string;
  readonly predecessorRevokedAt?: string;
  readonly announcedAt: string;
  readonly signWithGenesisKey: (bytes: Uint8Array) => Uint8Array;
}) => Promise<RelayRestoreAnnouncement> | RelayRestoreAnnouncement;

export interface ReceiptPort {
  issue(
    tx: WriteScope,
    params: { readonly destination: string; readonly bodyBytes: Uint8Array; readonly cid?: string },
  ): Result<RelayReceipt, AppError>;
}

// Command & query input schemas
export const rotateRelayIdentityInputSchema = strictObject({
  reason: z.string().min(1).max(MAX_ROTATE_REASON_CHARS),
  expectedRevision: z.int().min(1),
});

export type RotateRelayIdentityInput = z.output<typeof rotateRelayIdentityInputSchema>;

export const revokeRelayIdentityInputSchema = strictObject({
  keyId: z.string().min(1).max(160),
  reason: z.enum(RELAY_REVOKE_REASONS),
  expectedRevision: z.int().min(1),
  useCertificate: z.boolean().optional(),
});

export type RevokeRelayIdentityInput = z.output<typeof revokeRelayIdentityInputSchema>;

export const getRelayIdentityInputSchema = strictObject({
  includeRetired: z.boolean().optional(),
});

export type GetRelayIdentityInput = z.output<typeof getRelayIdentityInputSchema>;

export const getRelayStatusInputSchema = strictObject({});
export type GetRelayStatusInput = z.output<typeof getRelayStatusInputSchema>;

// Outputs
export interface RotateRelayIdentityOutput {
  readonly keyId: string;
  readonly publicKey: string;
  readonly retiredKeyId: string;
  readonly rotationStatementCid: string;
}

export interface RevokeRelayIdentityOutput {
  readonly keyId: string;
  readonly revokedAt: string;
  readonly revocationStatementCid: string;
  readonly activeKeyRemaining: boolean;
  readonly successorRelayId?: string;
}

export interface RelayIdentityDocument {
  readonly relayId: string;
  readonly displayName: string;
  readonly publicUrl: string;
  readonly predecessorRelayId?: string;
  readonly keys: readonly {
    readonly keyId: string;
    readonly seq: number;
    readonly publicKey: string;
    readonly status: RelayIdentityStatus;
    readonly prevKeyId?: string;
    readonly createdAt: string;
    readonly retiredAt?: string;
    readonly revokedAt?: string;
    readonly rotationStatement?: RelayRotationStatement;
    readonly revocationStatement?: RelayRevocationStatement;
  }[];
  readonly restoreAnnouncements: readonly RelayRestoreAnnouncement[];
  readonly receiptEpoch: number;
  readonly software: { readonly name: string; readonly version: string };
  readonly features: readonly string[];
  readonly sections: Readonly<Record<string, unknown>>;
}

export interface RelayStatusOutput {
  readonly state: RelayProcessState;
  readonly uptimeMs: number;
  readonly nodeVersion: string;
  readonly sqliteDriver: 'node:sqlite';
  readonly dispatcher: {
    readonly lagMs: number;
    readonly deadLetters: number;
    readonly lastBatchAt: string | null;
  };
  readonly draining: boolean;
  readonly activeKeyId: string | null;
}

export interface RelayIdentityRotatedEventPayload {
  readonly relayId: string;
  readonly change: 'rotated' | 'revoked';
  readonly newKeyId?: string;
  readonly retiredKeyId?: string;
  readonly revokedKeyId?: string;
  readonly reason?: string;
  readonly at: string;
}
