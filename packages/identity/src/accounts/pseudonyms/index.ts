// F07.S01.M01 Pseudonymous accounts, device keys, and optional relay handle registry.
import {
  appError,
  boundedString,
  codePointLength,
  decodableDid,
  defineCommand,
  defineEvent,
  defineQuery,
  defineRepo,
  err,
  ok,
  timestamp,
  uuidv7String,
  z,
  type AppError,
  type CommandContext,
  type ReadScope,
  type Result,
  type StoredRecord,
  type WriteScope,
} from '@classrup/kernel';
import {
  decodeBase64url,
  didFromPublicKey,
  ed25519GetPublicKey,
  ed25519Sign,
  ed25519VerifyStrict,
  encodeBase64url,
  jcs,
  publicKeyFromDid,
  sha256Base64url,
} from '@classrup/security';
import {
  fingerprintDetails,
  fingerprintOf,
  formatFingerprint,
  rawPublicKeyBytes,
  spokenFingerprintOf,
  decodeSpokenFingerprint,
  WORDLIST_2048,
  WORDLIST_SIZE,
  FINGERPRINT_LENGTH,
  SPOKEN_WORD_COUNT,
  wordlistIndexOf,
  type FingerprintDetails,
  type SpokenFingerprint,
} from './fingerprint.ts';
import {
  MAX_PSEUDONYM_CODE_POINTS,
  MIN_PSEUDONYM_CODE_POINTS,
  RESERVED_NAMES,
  RESERVED_SKELETONS,
  SKELETON_VERSION,
  analyzePseudonym,
  isHighlyRestrictiveScript,
  normalizePseudonym,
  pseudonymErrors,
  pseudonymSkeleton,
  validatePseudonym,
  type PseudonymAnalysis,
  type PseudonymReasonCode,
  type ValidatedPseudonym,
} from './pseudonym.ts';

export {
  FINGERPRINT_LENGTH,
  MAX_PSEUDONYM_CODE_POINTS,
  MIN_PSEUDONYM_CODE_POINTS,
  RESERVED_NAMES,
  RESERVED_SKELETONS,
  SKELETON_VERSION,
  SPOKEN_WORD_COUNT,
  WORDLIST_2048,
  WORDLIST_SIZE,
  analyzePseudonym,
  decodeSpokenFingerprint,
  fingerprintDetails,
  fingerprintOf,
  formatFingerprint,
  isHighlyRestrictiveScript,
  normalizePseudonym,
  pseudonymErrors,
  pseudonymSkeleton,
  rawPublicKeyBytes,
  spokenFingerprintOf,
  validatePseudonym,
  wordlistIndexOf,
  type FingerprintDetails,
  type PseudonymAnalysis,
  type PseudonymReasonCode,
  type SpokenFingerprint,
  type ValidatedPseudonym,
};

export const PSEUDONYMS_MODULE = 'F07.S01.M01';
export const ACCOUNT_SCHEMA = 'classrup.identity.account/v1';
export const DEVICE_KEY_SCHEMA = 'classrup.identity.device_key/v1';
export const HANDLE_REGISTRATION_SCHEMA = 'classrup.identity.handle_registration/v1';
export const DEVICE_LINK_TYPE = 'classrup.identity.device_link/v1';
export const KEY_REVOCATION_TYPE = 'classrup.security.keyrevocation/v1';
export const HANDLE_CLAIM_TYPE = 'classrup.identity.handle_claim/v1';
export const HANDLE_RELEASE_TYPE = 'classrup.identity.handle_release/v1';

export const DEVICE_LINK_POSSESSION_PREFIX = 'classrup-device-link:v1';
export const DEVICE_LINK_AUTH_PREFIX = 'classrup-device-link-auth:v1';
export const KEY_REVOCATION_PREFIX = 'classrup-keyrevocation:v1';
export const HANDLE_STATEMENT_PREFIX = 'classrup-handle:v1';

export const MAX_ACTIVE_DEVICES = 10;
export const MAX_DEVICE_LABEL_CODE_POINTS = 40;
export const MAX_FINAL_CIDS = 120;
export const LINK_OFFER_TTL_MS = 10 * 60_000;
export const PENDING_REVOCATION_MS = 7 * 86_400_000;
export const HANDLE_COOLDOWN_MS = 30 * 86_400_000;
export const HANDLE_RESERVATION_MS = 30 * 86_400_000;
export const HANDLE_SKEW_MS = 10 * 60_000;

export const DEVICE_REVOKE_REASONS = [
  'lost',
  'stolen',
  'retired',
  'compromised',
  'recovery',
  'superseded',
  'account_deleted',
] as const;
export type DeviceRevokeReason = (typeof DEVICE_REVOKE_REASONS)[number];

export const USER_REVOKE_REASONS = ['lost', 'stolen', 'retired', 'compromised', 'superseded'] as const;
export type UserRevokeReason = (typeof USER_REVOKE_REASONS)[number];

const encoder = new TextEncoder();
const B64_32_RE = /^[A-Za-z0-9_-]{43}$/;
const B64_64_RE = /^[A-Za-z0-9_-]{86}$/;
const CID_RE = /^sha256-[A-Za-z0-9_-]{43}$/;
const UTC_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const FINGERPRINT_RE = /^[1-9A-HJ-NP-Za-km-z]{16}$/;

function prefixBytes(prefix: string, body: unknown): Uint8Array {
  return encoder.encode(`${prefix}:${jcs(body)}`);
}

function contentCid(unsigned: unknown): string {
  return `sha256-${sha256Base64url(encoder.encode(jcs(unsigned)))}`;
}

/** Possession challenge bytes signed by the device key itself: classrup-device-link:v1:<did>:<publicKey>:<nonce>. */
export function possessionChallengeBytes(did: string, devicePublicKey: string, nonce: string): Uint8Array {
  return encoder.encode(`${DEVICE_LINK_POSSESSION_PREFIX}:${did}:${devicePublicKey}:${nonce}`);
}

export function verifyPossessionSignature(
  did: string,
  devicePublicKey: string,
  nonce: string,
  possessionSig: string,
): boolean {
  try {
    const pub = decodeBase64url(devicePublicKey, 32);
    const sig = decodeBase64url(possessionSig, 64);
    if (pub.length !== 32 || sig.length !== 64) return false;
    return ed25519VerifyStrict(sig, possessionChallengeBytes(did, devicePublicKey, nonce), pub);
  } catch {
    return false;
  }
}

export const deviceLinkStatementSchema = z.strictObject({
  type: z.literal(DEVICE_LINK_TYPE),
  author: decodableDid(),
  payload: z.strictObject({
    did: decodableDid(),
    newPublicKey: z.string().regex(B64_32_RE),
    label: boundedString({ min: 1, max: MAX_DEVICE_LABEL_CODE_POINTS }),
    offerNonce: z.string().min(1).max(256),
    possessionSig: z.string().regex(B64_64_RE),
    linkedBy: z.enum(['device_link', 'recovery']),
    issuedAt: timestamp(),
  }),
  cid: z.string().regex(CID_RE),
  sig: z.string().regex(B64_64_RE),
});
export type DeviceLinkStatement = z.output<typeof deviceLinkStatementSchema>;

export const keyRevocationStatementSchema = z.strictObject({
  type: z.literal(KEY_REVOCATION_TYPE),
  author: decodableDid(),
  signerKey: z.string().regex(B64_32_RE),
  payload: z.strictObject({
    did: decodableDid(),
    targetPublicKey: z.string().regex(B64_32_RE),
    reason: z.enum(DEVICE_REVOKE_REASONS),
    finalCids: z.array(z.string().regex(CID_RE)).max(MAX_FINAL_CIDS).optional(),
    revokedAt: timestamp(),
  }),
  cid: z.string().regex(CID_RE),
  sig: z.string().regex(B64_64_RE),
});
export type KeyRevocationStatement = z.output<typeof keyRevocationStatementSchema>;

export const handleClaimStatementSchema = z.strictObject({
  type: z.literal(HANDLE_CLAIM_TYPE),
  author: decodableDid(),
  ext: z.strictObject({
    signerKey: z.string().regex(B64_32_RE),
  }),
  payload: z.strictObject({
    handle: z.string().min(1).max(128),
    did: decodableDid(),
    relayId: z.string().min(1).max(255),
    claimedAt: timestamp(),
  }),
  cid: z.string().regex(CID_RE),
  sig: z.string().regex(B64_64_RE),
});
export type HandleClaimStatement = z.output<typeof handleClaimStatementSchema>;

export const handleReleaseStatementSchema = z.strictObject({
  type: z.literal(HANDLE_RELEASE_TYPE),
  author: decodableDid(),
  ext: z.strictObject({
    signerKey: z.string().regex(B64_32_RE),
  }),
  payload: z.strictObject({
    registrationId: uuidv7String(),
    revision: z.int().min(1),
    relayId: z.string().min(1).max(255),
    releasedAt: timestamp(),
  }),
  cid: z.string().regex(CID_RE),
  sig: z.string().regex(B64_64_RE),
});
export type HandleReleaseStatement = z.output<typeof handleReleaseStatementSchema>;

export async function signDeviceLinkStatement(
  rootDid: string,
  signRoot: (bytes: Uint8Array) => Promise<Uint8Array> | Uint8Array,
  payloadInput: DeviceLinkStatement['payload'],
): Promise<DeviceLinkStatement> {
  const unsigned = {
    type: DEVICE_LINK_TYPE as typeof DEVICE_LINK_TYPE,
    author: rootDid,
    payload: payloadInput,
  };
  const cid = contentCid(unsigned);
  const sig = encodeBase64url(await signRoot(prefixBytes(DEVICE_LINK_AUTH_PREFIX, { ...unsigned, cid })));
  return Object.freeze({ ...unsigned, cid, sig });
}

export function verifyDeviceLinkStatement(
  input: unknown,
  options: { readonly expectedDid?: string; readonly nowMs?: number } = {},
): Result<DeviceLinkStatement, AppError> {
  const parsed = deviceLinkStatementSchema.safeParse(input);
  if (!parsed.success) return err(pseudonymErrors.make('IDENTITY_LINK_INVALID'));
  const stmt = parsed.data;
  if (stmt.author !== stmt.payload.did) {
    return err(pseudonymErrors.make('IDENTITY_LINK_INVALID'));
  }
  if (options.expectedDid !== undefined && stmt.payload.did !== options.expectedDid) {
    return err(pseudonymErrors.make('IDENTITY_LINK_INVALID'));
  }
  if (options.nowMs !== undefined) {
    const issuedMs = Date.parse(stmt.payload.issuedAt);
    if (!Number.isFinite(issuedMs) || options.nowMs - issuedMs > LINK_OFFER_TTL_MS || issuedMs - options.nowMs > LINK_OFFER_TTL_MS) {
      return err(pseudonymErrors.make('IDENTITY_LINK_INVALID'));
    }
  }
  if (!verifyPossessionSignature(stmt.payload.did, stmt.payload.newPublicKey, stmt.payload.offerNonce, stmt.payload.possessionSig)) {
    return err(pseudonymErrors.make('IDENTITY_LINK_INVALID'));
  }
  try {
    const rootPub = publicKeyFromDid(stmt.author);
    const { cid: _cid, sig, ...unsigned } = stmt;
    if (contentCid(unsigned) !== stmt.cid) {
      return err(pseudonymErrors.make('IDENTITY_LINK_INVALID'));
    }
    const valid = ed25519VerifyStrict(
      decodeBase64url(sig, 64),
      prefixBytes(DEVICE_LINK_AUTH_PREFIX, { ...unsigned, cid: stmt.cid }),
      rootPub,
    );
    if (!valid) return err(pseudonymErrors.make('IDENTITY_LINK_INVALID'));
  } catch {
    return err(pseudonymErrors.make('IDENTITY_LINK_INVALID'));
  }
  return ok(stmt);
}

export async function signKeyRevocationStatement(
  authorDid: string,
  signerKeyPublic: string,
  signFn: (bytes: Uint8Array) => Promise<Uint8Array> | Uint8Array,
  payloadInput: KeyRevocationStatement['payload'],
): Promise<KeyRevocationStatement> {
  const unsigned = {
    type: KEY_REVOCATION_TYPE as typeof KEY_REVOCATION_TYPE,
    author: authorDid,
    signerKey: signerKeyPublic,
    payload: payloadInput,
  };
  const cid = contentCid(unsigned);
  const sig = encodeBase64url(await signFn(prefixBytes(KEY_REVOCATION_PREFIX, { ...unsigned, cid })));
  return Object.freeze({ ...unsigned, cid, sig });
}

export function verifyKeyRevocationStatement(
  input: unknown,
  expectedDid?: string,
): Result<KeyRevocationStatement, AppError> {
  const parsed = keyRevocationStatementSchema.safeParse(input);
  if (!parsed.success) return err(pseudonymErrors.make('SECURITY_KEY_UNAUTHORIZED'));
  const stmt = parsed.data;
  if (stmt.author !== stmt.payload.did || (expectedDid !== undefined && stmt.payload.did !== expectedDid)) {
    return err(pseudonymErrors.make('SECURITY_KEY_UNAUTHORIZED'));
  }
  if (stmt.payload.finalCids !== undefined && stmt.payload.reason !== 'account_deleted') {
    return err(appError('VALIDATION_FAILED'));
  }
  try {
    const pub = decodeBase64url(stmt.signerKey, 32);
    if (pub.length !== 32) return err(pseudonymErrors.make('SECURITY_KEY_UNAUTHORIZED'));
    const { cid: _cid, sig, ...unsigned } = stmt;
    if (contentCid(unsigned) !== stmt.cid) {
      return err(pseudonymErrors.make('SECURITY_KEY_UNAUTHORIZED'));
    }
    const valid = ed25519VerifyStrict(
      decodeBase64url(sig, 64),
      prefixBytes(KEY_REVOCATION_PREFIX, { ...unsigned, cid: stmt.cid }),
      pub,
    );
    if (!valid) return err(pseudonymErrors.make('SECURITY_KEY_UNAUTHORIZED'));
  } catch {
    return err(pseudonymErrors.make('SECURITY_KEY_UNAUTHORIZED'));
  }
  return ok(stmt);
}

export async function signHandleClaim(
  authorDid: string,
  signerKeyPublic: string,
  signDevice: (bytes: Uint8Array) => Promise<Uint8Array> | Uint8Array,
  payloadInput: HandleClaimStatement['payload'],
): Promise<HandleClaimStatement> {
  const unsigned = {
    type: HANDLE_CLAIM_TYPE as typeof HANDLE_CLAIM_TYPE,
    author: authorDid,
    ext: { signerKey: signerKeyPublic },
    payload: payloadInput,
  };
  const cid = contentCid(unsigned);
  const sig = encodeBase64url(await signDevice(prefixBytes(HANDLE_STATEMENT_PREFIX, { ...unsigned, cid })));
  return Object.freeze({ ...unsigned, cid, sig });
}

export async function signHandleRelease(
  authorDid: string,
  signerKeyPublic: string,
  signDevice: (bytes: Uint8Array) => Promise<Uint8Array> | Uint8Array,
  payloadInput: HandleReleaseStatement['payload'],
): Promise<HandleReleaseStatement> {
  const unsigned = {
    type: HANDLE_RELEASE_TYPE as typeof HANDLE_RELEASE_TYPE,
    author: authorDid,
    ext: { signerKey: signerKeyPublic },
    payload: payloadInput,
  };
  const cid = contentCid(unsigned);
  const sig = encodeBase64url(await signDevice(prefixBytes(HANDLE_STATEMENT_PREFIX, { ...unsigned, cid })));
  return Object.freeze({ ...unsigned, cid, sig });
}

function verifyHandleStatementSignature(
  stmt: HandleClaimStatement | HandleReleaseStatement,
): boolean {
  try {
    const pub = decodeBase64url(stmt.ext.signerKey, 32);
    if (pub.length !== 32) return false;
    const { cid: _cid, sig, ...unsigned } = stmt;
    if (contentCid(unsigned) !== stmt.cid) return false;
    return ed25519VerifyStrict(
      decodeBase64url(sig, 64),
      prefixBytes(HANDLE_STATEMENT_PREFIX, { ...unsigned, cid: stmt.cid }),
      pub,
    );
  } catch {
    return false;
  }
}

// Repos
export const accountRecordSchema = z.strictObject({
  did: decodableDid(),
  signingPublicKey: z.string().regex(B64_32_RE),
  fingerprint: z.string().regex(FINGERPRINT_RE),
  rootDevice: z.boolean(),
  rootKeyRef: z.string().min(1).max(256).optional(),
  pseudonym: boundedString({ min: MIN_PSEUDONYM_CODE_POINTS, max: MAX_PSEUDONYM_CODE_POINTS }),
  pseudonymSkeleton: z.string().min(1).max(128),
  skeletonVersion: z.string().min(1).max(32),
  pseudonymChangedAt: timestamp().optional(),
  origin: z.enum(['created', 'recovered']),
  status: z.enum(['active', 'erased']),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type AccountData = z.output<typeof accountRecordSchema>;

export const accountRepo = defineRepo({
  type: 'identity.account',
  schema: accountRecordSchema,
  indexes: {
    did: d => d.did,
    status: d => d.status,
  },
});

export const deviceKeyRecordSchema = z.strictObject({
  accountId: uuidv7String(),
  publicKey: z.string().regex(B64_32_RE),
  fingerprint: z.string().regex(FINGERPRINT_RE),
  keyRef: z.string().min(1).max(256).optional(),
  label: boundedString({ min: 1, max: MAX_DEVICE_LABEL_CODE_POINTS }),
  status: z.enum(['active', 'revocation_pending', 'contested', 'revoked']),
  linkedBy: z.enum(['signup', 'device_link', 'recovery']),
  linkNonce: z.string().min(1).max(256),
  possessionSig: z.string().regex(B64_64_RE),
  linkStatementCid: z.string().regex(CID_RE).optional(),
  revocationStatementCid: z.string().regex(CID_RE).optional(),
  revokedByKey: z.string().regex(B64_32_RE).optional(),
  revokeReason: z.enum(DEVICE_REVOKE_REASONS).optional(),
  finalCids: z.array(z.string().regex(CID_RE)).max(MAX_FINAL_CIDS).optional(),
  pendingUntil: timestamp().optional(),
  lastUsedDay: z.string().regex(UTC_DAY_RE).optional(),
  addedAt: timestamp(),
  revokedAt: timestamp().optional(),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type DeviceKeyData = z.output<typeof deviceKeyRecordSchema>;

export const deviceKeyRepo = defineRepo({
  type: 'identity.device_key',
  schema: deviceKeyRecordSchema,
  indexes: {
    accountId: d => d.accountId,
    publicKey: d => d.publicKey,
    status: d => d.status,
  },
});

export const handleRegistrationRecordSchema = z.strictObject({
  relayId: z.string().min(1).max(255),
  handle: boundedString({ min: MIN_PSEUDONYM_CODE_POINTS, max: MAX_PSEUDONYM_CODE_POINTS }),
  skeleton: z.string().min(1).max(128),
  did: decodableDid(),
  claimCid: z.string().regex(CID_RE),
  claimSignerKey: z.string().regex(B64_32_RE),
  claimedAt: timestamp(),
  registeredAt: timestamp(),
  statementCids: z.array(z.string().regex(CID_RE)).max(256),
  status: z.enum(['active', 'released', 'purged']),
  releasedAt: timestamp().optional(),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type HandleRegistrationData = z.output<typeof handleRegistrationRecordSchema>;

export const handleRegistrationRepo = defineRepo({
  type: 'identity.handle_registration',
  schema: handleRegistrationRecordSchema,
  indexes: {
    skeleton: d => d.skeleton,
    did: d => d.did,
    status: d => d.status,
  },
});

export const handleStatementRepo = defineRepo({
  type: 'identity.handle_statement',
  schema: z.strictObject({
    registrationId: uuidv7String(),
    kind: z.enum(['claim', 'release']),
    seenAt: timestamp(),
  }),
  indexes: {
    registrationId: d => d.registrationId,
  },
});

export const usedLinkNonceRepo = defineRepo({
  type: 'identity.link_nonce',
  schema: z.strictObject({
    usedAt: timestamp(),
  }),
  indexes: {},
});

// Events
export const accountCreatedEvent = defineEvent(
  'identity.account.created',
  1,
  'P0',
  z.strictObject({
    accountId: uuidv7String(),
    did: decodableDid(),
    pseudonym: z.string().min(1).max(64),
    origin: z.enum(['created', 'recovered']),
    createdAt: timestamp(),
  }),
);

export const pseudonymChangedEvent = defineEvent(
  'identity.pseudonym.changed',
  1,
  'P0',
  z.strictObject({
    accountId: uuidv7String(),
    did: decodableDid(),
    pseudonym: z.string().min(1).max(64),
    skeletonVersion: z.string().min(1).max(32),
    revision: z.int().min(1),
  }),
);

export const deviceKeyAddedEvent = defineEvent(
  'identity.device_key.added',
  1,
  'P3',
  z.strictObject({
    accountId: uuidv7String(),
    did: decodableDid(),
    deviceKeyId: uuidv7String(),
    publicKey: z.string().regex(B64_32_RE),
    linkedBy: z.enum(['signup', 'device_link', 'recovery']),
    linkStatementCid: z.string().regex(CID_RE).optional(),
    origin: z.enum(['this_device', 'other_device']),
  }),
);

export const deviceKeyRevokedEvent = defineEvent(
  'identity.device_key.revoked',
  1,
  'P3',
  z.strictObject({
    accountId: uuidv7String(),
    did: decodableDid(),
    deviceKeyId: uuidv7String(),
    publicKey: z.string().regex(B64_32_RE),
    revokedAt: timestamp(),
    revokeReason: z.enum(DEVICE_REVOKE_REASONS),
    statementCid: z.string().regex(CID_RE),
    origin: z.enum(['this_device', 'other_device']),
  }),
);

// Injected & provided ports
export interface RecoveryKitStatusPort {
  hasVerifiedKit(): Promise<boolean> | boolean;
}

export interface AccountKeyStatusPort {
  isActive(did: string, publicKey: string, at?: string): Promise<boolean> | boolean;
}

export interface ConsentCheckPort {
  isGranted(purpose: 'federation_publish', relayId: string): Promise<boolean> | boolean;
}

export interface KnownContactEntry {
  readonly contactDid: string;
  readonly displayPseudonym: string;
}

export interface VerifiedLatestDocSnapshot {
  readonly did: string;
  readonly pseudonym: string;
  readonly deviceKeys: readonly {
    readonly publicKey: string;
    readonly status: 'active' | 'revoked';
    readonly addedAt: string;
    readonly linkNonce: string;
    readonly possessionSig?: string;
    readonly revokedAt?: string;
    readonly revokeReason?: DeviceRevokeReason;
  }[];
}

export interface RegisterRecoveredKeyInput {
  readonly accountSeed: Uint8Array;
  readonly newDevicePublicKey: string;
  readonly possessionSig: string;
  readonly linkNonce: string;
  readonly label: string;
  readonly verifiedLatestDoc?: VerifiedLatestDocSnapshot;
  readonly rootKeyRef?: string;
  readonly deviceKeyRef?: string;
}

export interface RegisterRecoveredKeyOutput {
  readonly accountId: string;
  readonly did: string;
  readonly deviceKeyId: string;
  readonly linkStatement: DeviceLinkStatement;
  readonly knownOtherActiveKeys: readonly string[];
}

export interface RegisterRecoveredKeyPort {
  registerRecoveredKey(
    ctx: Pick<CommandContext, 'tx' | 'clock' | 'ids' | 'emit'>,
    input: RegisterRecoveredKeyInput,
  ): Promise<Result<RegisterRecoveredKeyOutput, AppError>>;
}

export interface PseudonymOptions {
  /** Relay ID when running relay handle registry commands. */
  readonly relayId?: string;
  /** Signs bytes with the local account root key (available only on root device). */
  readonly signWithRoot?: (bytes: Uint8Array) => Promise<Uint8Array> | Uint8Array;
  /** Signs bytes with the current device key and identifies its public key. */
  readonly currentDeviceKey?: () => { readonly publicKey: string; readonly sign: (bytes: Uint8Array) => Promise<Uint8Array> | Uint8Array } | undefined;
  /** Optional opaque keystore handle for newly created root/device keys. */
  readonly rootKeyRef?: () => string | undefined;
  readonly deviceKeyRef?: () => string | undefined;
  /** Injected F07.S01.M03 port: true if a verified recovery kit exists. */
  readonly recoveryKitStatus?: RecoveryKitStatusPort;
  /** Injected F07.S02.M01 port for relay handle claim/release signer verification. */
  readonly keyStatus?: AccountKeyStatusPort;
  /** Injected F10.S01.M01 consent port before queuing revocations to relays. */
  readonly consent?: ConsentCheckPort;
  /** Relays listed in the principal's identity document for queuing key revocations. */
  readonly listedRelays?: () => readonly string[];
  /** Known contacts for local confusable warning on identity.pseudonym.check. */
  readonly knownContacts?: () => readonly KnownContactEntry[];
}

function listAll<T>(
  repo: { query(q?: { readonly limit?: number; readonly cursor?: string }): Result<{ readonly items: readonly StoredRecord<T>[]; readonly nextCursor?: string }, AppError> },
): StoredRecord<T>[] {
  const out: StoredRecord<T>[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = repo.query({ limit: 500, ...(cursor ? { cursor } : {}) });
    if (!page.ok) break;
    out.push(...page.value.items);
    if (!page.value.nextCursor) break;
    cursor = page.value.nextCursor;
  }
  return out;
}

function getOwnAccount(tx: ReadScope): StoredRecord<AccountData> | undefined {
  const all = listAll(tx.repo(accountRepo));
  return all.find(r => r.data.status === 'active') ?? all[0];
}

function getAccountDevices(tx: ReadScope, accountId: string): StoredRecord<DeviceKeyData>[] {
  const page = tx.repo(deviceKeyRepo).query({ where: { accountId }, limit: 500 });
  return page.ok ? [...page.value.items] : [];
}

/**
 * Port exposed to F07.S01.M03 (Account Recovery): rebuilds Account from root seed + optional verified latest doc,
 * signs a recovery device_link, marks this vault as rootDevice, and enforces the 10-active-device cap.
 */
export async function registerRecoveredKey(
  ctx: Pick<CommandContext, 'tx' | 'clock' | 'ids' | 'emit'>,
  input: RegisterRecoveredKeyInput,
): Promise<Result<RegisterRecoveredKeyOutput, AppError>> {
  if (!(input.accountSeed instanceof Uint8Array) || input.accountSeed.length !== 32) {
    return err(appError('VALIDATION_FAILED'));
  }
  if (!B64_32_RE.test(input.newDevicePublicKey) || !B64_64_RE.test(input.possessionSig)) {
    return err(pseudonymErrors.make('IDENTITY_LINK_INVALID'));
  }
  const labelLen = codePointLength(input.label);
  if (labelLen < 1 || labelLen > MAX_DEVICE_LABEL_CODE_POINTS) {
    return err(appError('VALIDATION_FAILED'));
  }

  const rootPub = ed25519GetPublicKey(input.accountSeed);
  const rootPubB64 = encodeBase64url(rootPub);
  const did = didFromPublicKey(rootPub);
  if (input.verifiedLatestDoc && input.verifiedLatestDoc.did !== did) {
    return err(pseudonymErrors.make('IDENTITY_LINK_INVALID'));
  }
  if (!verifyPossessionSignature(did, input.newDevicePublicKey, input.linkNonce, input.possessionSig)) {
    return err(pseudonymErrors.make('IDENTITY_LINK_INVALID'));
  }

  const nowIso = ctx.clock.iso();
  const accounts = ctx.tx.repo(accountRepo);
  const devices = ctx.tx.repo(deviceKeyRepo);
  let accountRec = getOwnAccount(ctx.tx);
  const existingDevices = accountRec ? getAccountDevices(ctx.tx, accountRec.id) : [];

  // Count active keys from local state + verifiedLatestDoc
  const activeSet = new Set<string>();
  const knownOtherActive = new Set<string>();
  for (const d of existingDevices) {
    if (d.data.status === 'active') activeSet.add(d.data.publicKey);
  }
  if (input.verifiedLatestDoc) {
    for (const dk of input.verifiedLatestDoc.deviceKeys) {
      if (dk.status === 'active') {
        activeSet.add(dk.publicKey);
        if (dk.publicKey !== input.newDevicePublicKey) {
          knownOtherActive.add(dk.publicKey);
        }
      }
    }
  }
  if (!activeSet.has(input.newDevicePublicKey) && activeSet.size >= MAX_ACTIVE_DEVICES) {
    return err(pseudonymErrors.make('IDENTITY_DEVICE_LIMIT'));
  }

  // Ensure revoked key is never reactivated
  const existingTarget = existingDevices.find(d => d.data.publicKey === input.newDevicePublicKey);
  if (existingTarget && existingTarget.data.status === 'revoked') {
    return err(pseudonymErrors.make('IDENTITY_LINK_INVALID'));
  }

  const linkStatement = await signDeviceLinkStatement(
    did,
    bytes => ed25519Sign(bytes, input.accountSeed),
    {
      did,
      newPublicKey: input.newDevicePublicKey,
      label: input.label,
      offerNonce: input.linkNonce,
      possessionSig: input.possessionSig,
      linkedBy: 'recovery',
      issuedAt: nowIso,
    },
  );

  if (!accountRec) {
    const rawPseudo = input.verifiedLatestDoc?.pseudonym ?? `user_${fingerprintOf(rootPub).slice(0, 8)}`;
    const validated = validatePseudonym(rawPseudo);
    const normalized = validated.ok ? validated.value.normalized : `user_${fingerprintOf(rootPub).slice(0, 8)}`;
    const skeleton = validated.ok ? validated.value.skeleton : pseudonymSkeleton(normalized);
    const accountId = ctx.ids.next();
    const savedAcc = accounts.put(
      accountId,
      {
        did,
        signingPublicKey: rootPubB64,
        fingerprint: fingerprintOf(rootPub),
        rootDevice: true,
        rootKeyRef: input.rootKeyRef ?? `keystore:root:${accountId}`,
        pseudonym: normalized,
        pseudonymSkeleton: skeleton,
        skeletonVersion: SKELETON_VERSION,
        origin: 'recovered',
        status: 'active',
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      { expectedRevision: 0 },
    );
    if (!savedAcc.ok) return savedAcc;
    accountRec = savedAcc.value;
    ctx.emit(accountCreatedEvent, {
      aggregate: { type: 'identity.account', id: accountRec.id },
      revision: accountRec.revision,
      payload: {
        accountId: accountRec.id,
        did,
        pseudonym: normalized,
        origin: 'recovered',
        createdAt: nowIso,
      },
    });
  } else if (!accountRec.data.rootDevice) {
    const updatedAcc = accounts.put(
      accountRec.id,
      {
        ...accountRec.data,
        rootDevice: true,
        rootKeyRef: input.rootKeyRef ?? accountRec.data.rootKeyRef ?? `keystore:root:${accountRec.id}`,
        updatedAt: nowIso,
      },
      { expectedRevision: accountRec.revision },
    );
    if (!updatedAcc.ok) return updatedAcc;
    accountRec = updatedAcc.value;
  }

  // Import known devices from verifiedLatestDoc if not already tracked
  if (input.verifiedLatestDoc) {
    for (const dk of input.verifiedLatestDoc.deviceKeys) {
      if (dk.publicKey === input.newDevicePublicKey) continue;
      if (existingDevices.some(e => e.data.publicKey === dk.publicKey)) continue;
      const otherId = ctx.ids.next();
      const savedOther = devices.put(
        otherId,
        {
          accountId: accountRec.id,
          publicKey: dk.publicKey,
          fingerprint: fingerprintOf(dk.publicKey),
          label: `Device ${fingerprintOf(dk.publicKey).slice(0, 4)}`,
          status: dk.status,
          linkedBy: 'device_link',
          linkNonce: dk.linkNonce,
          possessionSig: dk.possessionSig ?? input.possessionSig,
          ...(dk.revokedAt ? { revokedAt: dk.revokedAt } : {}),
          ...(dk.revokeReason ? { revokeReason: dk.revokeReason } : {}),
          addedAt: dk.addedAt,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        { expectedRevision: 0 },
      );
      if (!savedOther.ok) return savedOther;
    }
  }

  let deviceKeyId: string;
  let deviceRev: number;
  if (existingTarget) {
    deviceKeyId = existingTarget.id;
    deviceRev = existingTarget.revision;
  } else {
    deviceKeyId = ctx.ids.next();
    const savedDev = devices.put(
      deviceKeyId,
      {
        accountId: accountRec.id,
        publicKey: input.newDevicePublicKey,
        fingerprint: fingerprintOf(input.newDevicePublicKey),
        ...(input.deviceKeyRef ? { keyRef: input.deviceKeyRef } : {}),
        label: input.label,
        status: 'active',
        linkedBy: 'recovery',
        linkNonce: input.linkNonce,
        possessionSig: input.possessionSig,
        linkStatementCid: linkStatement.cid,
        addedAt: nowIso,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      { expectedRevision: 0 },
    );
    if (!savedDev.ok) return savedDev;
    deviceRev = savedDev.value.revision;
    ctx.emit(deviceKeyAddedEvent, {
      aggregate: { type: 'identity.device_key', id: deviceKeyId },
      revision: deviceRev,
      payload: {
        accountId: accountRec.id,
        did,
        deviceKeyId,
        publicKey: input.newDevicePublicKey,
        linkedBy: 'recovery',
        linkStatementCid: linkStatement.cid,
        origin: 'this_device',
      },
    });
  }

  return ok({
    accountId: accountRec.id,
    did,
    deviceKeyId,
    linkStatement,
    knownOtherActiveKeys: [...knownOtherActive],
  });
}

/** Finalizes revocation_pending device keys whose 7-day pendingUntil has passed without contest. */
export function advancePendingRevocations(
  tx: WriteScope,
  nowMs: number,
  emit?: CommandContext['emit'],
): Result<readonly string[], AppError> {
  const account = getOwnAccount(tx);
  if (!account) return ok([]);
  const devices = getAccountDevices(tx, account.id);
  const finalized: string[] = [];
  const nowIso = new Date(nowMs).toISOString();
  for (const rec of devices) {
    if (rec.data.status !== 'revocation_pending' || !rec.data.pendingUntil) continue;
    if (nowMs < Date.parse(rec.data.pendingUntil)) continue;
    const saved = tx.repo(deviceKeyRepo).put(
      rec.id,
      {
        ...rec.data,
        status: 'revoked',
        revokedAt: rec.data.revokedAt ?? nowIso,
        updatedAt: nowIso,
      },
      { expectedRevision: rec.revision },
    );
    if (!saved.ok) return saved;
    finalized.push(rec.id);
    if (emit && rec.data.revocationStatementCid && rec.data.revokeReason) {
      emit(deviceKeyRevokedEvent, {
        aggregate: { type: 'identity.device_key', id: rec.id },
        revision: saved.value.revision,
        payload: {
          accountId: account.id,
          did: account.data.did,
          deviceKeyId: rec.id,
          publicKey: rec.data.publicKey,
          revokedAt: saved.value.data.revokedAt ?? nowIso,
          revokeReason: rec.data.revokeReason,
          statementCid: rec.data.revocationStatementCid,
          origin: 'this_device',
        },
      });
    }
  }
  return ok(finalized);
}

/** Relay purge sweep: marks released handle registrations older than 30 days as purged. */
export function purgeReleasedHandles(tx: WriteScope, nowMs: number): Result<number, AppError> {
  const repo = tx.repo(handleRegistrationRepo);
  const all = listAll(repo);
  const nowIso = new Date(nowMs).toISOString();
  let purged = 0;
  for (const rec of all) {
    if (rec.data.status !== 'released' || !rec.data.releasedAt) continue;
    if (nowMs - Date.parse(rec.data.releasedAt) < HANDLE_RESERVATION_MS) continue;
    const saved = repo.put(
      rec.id,
      { ...rec.data, status: 'purged', updatedAt: nowIso },
      { expectedRevision: rec.revision },
    );
    if (!saved.ok) return saved;
    purged++;
  }
  return ok(purged);
}

export function pseudonymDefinitions(options: PseudonymOptions = {}) {
  const createAccount = defineCommand({
    name: 'identity.account.create',
    module: PSEUDONYMS_MODULE,
    capability: 'identity.account.create',
    idempotent: true,
    surface: 'vault',
    auth: 'public',
    input: z.strictObject({
      pseudonym: z.string().min(1).max(128),
      deviceLabel: boundedString({ min: 1, max: MAX_DEVICE_LABEL_CODE_POINTS }),
      signingPublicKey: z.string().regex(B64_32_RE),
      devicePublicKey: z.string().regex(B64_32_RE),
      signupNonce: z.string().min(1).max(256),
      proof: z.strictObject({
        signingKeySig: z.string().regex(B64_64_RE),
        deviceKeySig: z.string().regex(B64_64_RE),
      }),
    }),
    handler(ctx, input) {
      const existing = getOwnAccount(ctx.tx);
      if (existing && existing.data.status === 'active') {
        return err(appError('CONFLICT_STATE'));
      }
      const validated = validatePseudonym(input.pseudonym);
      if (!validated.ok) return validated;

      let rootPub: Uint8Array;
      let did: string;
      try {
        rootPub = decodeBase64url(input.signingPublicKey, 32);
        if (rootPub.length !== 32) return err(pseudonymErrors.make('IDENTITY_LINK_INVALID'));
        did = didFromPublicKey(rootPub);
      } catch {
        return err(pseudonymErrors.make('IDENTITY_LINK_INVALID'));
      }

      // Verify device key possession signature and root key binding signature
      const linkMsg = possessionChallengeBytes(did, input.devicePublicKey, input.signupNonce);
      if (!verifyPossessionSignature(did, input.devicePublicKey, input.signupNonce, input.proof.deviceKeySig)) {
        return err(pseudonymErrors.make('IDENTITY_LINK_INVALID'));
      }
      try {
        const rootSig = decodeBase64url(input.proof.signingKeySig, 64);
        if (!ed25519VerifyStrict(rootSig, linkMsg, rootPub)) {
          return err(pseudonymErrors.make('IDENTITY_LINK_INVALID'));
        }
      } catch {
        return err(pseudonymErrors.make('IDENTITY_LINK_INVALID'));
      }

      const nowIso = ctx.clock.iso();
      const accountId = ctx.ids.next();
      const deviceKeyId = ctx.ids.next();
      const fp = fingerprintOf(rootPub);
      const devFp = fingerprintOf(input.devicePublicKey);

      const savedAccount = ctx.tx.repo(accountRepo).put(
        accountId,
        {
          did,
          signingPublicKey: input.signingPublicKey,
          fingerprint: fp,
          rootDevice: true,
          rootKeyRef: options.rootKeyRef?.() ?? `keystore:root:${accountId}`,
          pseudonym: validated.value.normalized,
          pseudonymSkeleton: validated.value.skeleton,
          skeletonVersion: validated.value.skeletonVersion,
          origin: 'created',
          status: 'active',
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        { expectedRevision: 0 },
      );
      if (!savedAccount.ok) return savedAccount;

      const savedDevice = ctx.tx.repo(deviceKeyRepo).put(
        deviceKeyId,
        {
          accountId,
          publicKey: input.devicePublicKey,
          fingerprint: devFp,
          keyRef: options.deviceKeyRef?.() ?? `keystore:device:${deviceKeyId}`,
          label: input.deviceLabel,
          status: 'active',
          linkedBy: 'signup',
          linkNonce: input.signupNonce,
          possessionSig: input.proof.deviceKeySig,
          addedAt: nowIso,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        { expectedRevision: 0 },
      );
      if (!savedDevice.ok) return savedDevice;

      ctx.emit(accountCreatedEvent, {
        aggregate: { type: 'identity.account', id: accountId },
        revision: savedAccount.value.revision,
        payload: {
          accountId,
          did,
          pseudonym: validated.value.normalized,
          origin: 'created',
          createdAt: nowIso,
        },
      });
      ctx.emit(deviceKeyAddedEvent, {
        aggregate: { type: 'identity.device_key', id: deviceKeyId },
        revision: savedDevice.value.revision,
        payload: {
          accountId,
          did,
          deviceKeyId,
          publicKey: input.devicePublicKey,
          linkedBy: 'signup',
          origin: 'this_device',
        },
      });

      return ok({
        accountId,
        did,
        fingerprint: formatFingerprint(fp),
        deviceKeyId,
        revision: savedAccount.value.revision,
      });
    },
  });

  const changePseudonym = defineCommand({
    name: 'identity.pseudonym.change',
    module: PSEUDONYMS_MODULE,
    capability: 'identity.account.update_pseudonym',
    idempotent: true,
    surface: 'vault',
    auth: 'required',
    input: z.strictObject({
      pseudonym: z.string().min(1).max(128),
      expectedRevision: z.int().min(1),
      confirmCooldownOverride: z.boolean().optional(),
    }),
    handler(ctx, input) {
      const account = getOwnAccount(ctx.tx);
      if (!account || account.data.status !== 'active') return err(appError('NOT_FOUND'));
      if (account.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: account.revision } }));
      }
      const validated = validatePseudonym(input.pseudonym);
      if (!validated.ok) return validated;

      const nowMs = ctx.clock.now();
      if (
        account.data.pseudonymChangedAt &&
        nowMs - Date.parse(account.data.pseudonymChangedAt) < HANDLE_COOLDOWN_MS &&
        !input.confirmCooldownOverride
      ) {
        return err(pseudonymErrors.make('IDENTITY_PSEUDONYM_COOLDOWN'));
      }

      const nowIso = ctx.clock.iso();
      const saved = ctx.tx.repo(accountRepo).put(
        account.id,
        {
          ...account.data,
          pseudonym: validated.value.normalized,
          pseudonymSkeleton: validated.value.skeleton,
          skeletonVersion: validated.value.skeletonVersion,
          pseudonymChangedAt: nowIso,
          updatedAt: nowIso,
        },
        { expectedRevision: input.expectedRevision },
      );
      if (!saved.ok) return saved;

      ctx.emit(pseudonymChangedEvent, {
        aggregate: { type: 'identity.account', id: account.id },
        revision: saved.value.revision,
        payload: {
          accountId: account.id,
          did: account.data.did,
          pseudonym: validated.value.normalized,
          skeletonVersion: validated.value.skeletonVersion,
          revision: saved.value.revision,
        },
      });

      return ok({
        accountId: account.id,
        revision: saved.value.revision,
        pseudonym: validated.value.normalized,
        skeleton: validated.value.skeleton,
      });
    },
  });

  const addDeviceKey = defineCommand({
    name: 'identity.device_key.add',
    module: PSEUDONYMS_MODULE,
    capability: 'identity.device_key.add',
    idempotent: true,
    surface: 'vault',
    auth: 'required',
    deliveryEligible: true,
    input: z.strictObject({
      newPublicKey: z.string().regex(B64_32_RE),
      label: boundedString({ min: 1, max: MAX_DEVICE_LABEL_CODE_POINTS }),
      linkOffer: z.strictObject({
        offerNonce: z.string().min(1).max(256),
        possessionSig: z.string().regex(B64_64_RE),
        issuedAt: timestamp().optional(),
      }),
      expectedRevision: z.int().min(1),
    }),
    async handler(ctx, input) {
      const account = getOwnAccount(ctx.tx);
      if (!account || account.data.status !== 'active') return err(appError('NOT_FOUND'));
      if (!account.data.rootDevice || !options.signWithRoot) {
        return err(pseudonymErrors.make('IDENTITY_ROOT_KEY_REQUIRED'));
      }
      if (account.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: account.revision } }));
      }

      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      if (input.linkOffer.issuedAt) {
        const offerMs = Date.parse(input.linkOffer.issuedAt);
        if (!Number.isFinite(offerMs) || nowMs - offerMs > LINK_OFFER_TTL_MS || offerMs - nowMs > LINK_OFFER_TTL_MS) {
          return err(pseudonymErrors.make('IDENTITY_LINK_INVALID'));
        }
      }

      // Check nonce single-use (V07)
      const nonces = ctx.tx.repo(usedLinkNonceRepo);
      if (nonces.get(input.linkOffer.offerNonce)) {
        return err(pseudonymErrors.make('IDENTITY_LINK_INVALID'));
      }

      // Verify possession signature by new key over DID-bound message (V07)
      if (!verifyPossessionSignature(account.data.did, input.newPublicKey, input.linkOffer.offerNonce, input.linkOffer.possessionSig)) {
        return err(pseudonymErrors.make('IDENTITY_LINK_INVALID'));
      }

      const devices = getAccountDevices(ctx.tx, account.id);
      if (devices.some(d => d.data.publicKey === input.newPublicKey)) {
        return err(pseudonymErrors.make('IDENTITY_LINK_INVALID'));
      }
      const activeCount = devices.filter(d => d.data.status === 'active').length;
      if (activeCount >= MAX_ACTIVE_DEVICES) {
        return err(pseudonymErrors.make('IDENTITY_DEVICE_LIMIT'));
      }

      const linkStatement = await signDeviceLinkStatement(
        account.data.did,
        options.signWithRoot,
        {
          did: account.data.did,
          newPublicKey: input.newPublicKey,
          label: input.label,
          offerNonce: input.linkOffer.offerNonce,
          possessionSig: input.linkOffer.possessionSig,
          linkedBy: 'device_link',
          issuedAt: nowIso,
        },
      );

      // Verify root signature matches account DID (rejects misconfigured non-root signer)
      const verified = verifyDeviceLinkStatement(linkStatement, { expectedDid: account.data.did, nowMs });
      if (!verified.ok) return verified;

      const nonceSaved = nonces.put(input.linkOffer.offerNonce, { usedAt: nowIso }, { expectedRevision: 0 });
      if (!nonceSaved.ok) return nonceSaved;

      const updatedAccount = ctx.tx.repo(accountRepo).put(
        account.id,
        { ...account.data, updatedAt: nowIso },
        { expectedRevision: input.expectedRevision },
      );
      if (!updatedAccount.ok) return updatedAccount;

      const deviceKeyId = ctx.ids.next();
      const savedDevice = ctx.tx.repo(deviceKeyRepo).put(
        deviceKeyId,
        {
          accountId: account.id,
          publicKey: input.newPublicKey,
          fingerprint: fingerprintOf(input.newPublicKey),
          label: input.label,
          status: 'active',
          linkedBy: 'device_link',
          linkNonce: input.linkOffer.offerNonce,
          possessionSig: input.linkOffer.possessionSig,
          linkStatementCid: linkStatement.cid,
          addedAt: nowIso,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        { expectedRevision: 0 },
      );
      if (!savedDevice.ok) return savedDevice;

      ctx.emit(deviceKeyAddedEvent, {
        aggregate: { type: 'identity.device_key', id: deviceKeyId },
        revision: savedDevice.value.revision,
        payload: {
          accountId: account.id,
          did: account.data.did,
          deviceKeyId,
          publicKey: input.newPublicKey,
          linkedBy: 'device_link',
          linkStatementCid: linkStatement.cid,
          origin: 'this_device',
        },
      });

      return ok({
        deviceKeyId,
        revision: updatedAccount.value.revision,
        linkStatement,
        statementCid: linkStatement.cid,
      });
    },
  });

  const revokeDeviceKey = defineCommand({
    name: 'identity.device_key.revoke',
    module: PSEUDONYMS_MODULE,
    capability: 'identity.device_key.revoke',
    idempotent: true,
    surface: 'vault',
    auth: 'required',
    deliveryEligible: true,
    input: z.strictObject({
      deviceKeyId: uuidv7String(),
      reason: z.enum(DEVICE_REVOKE_REASONS),
      expectedRevision: z.int().min(1),
      finalCids: z.array(z.string().regex(CID_RE)).max(MAX_FINAL_CIDS).optional(),
    }),
    async handler(ctx, input) {
      const account = getOwnAccount(ctx.tx);
      if (!account || account.data.status !== 'active') return err(appError('NOT_FOUND'));
      if (input.finalCids !== undefined && input.reason !== 'account_deleted') {
        return err(appError('VALIDATION_FAILED'));
      }
      const devicesRepo = ctx.tx.repo(deviceKeyRepo);
      const target = devicesRepo.get(input.deviceKeyId);
      if (!target || target.data.accountId !== account.id) return err(appError('NOT_FOUND'));
      if (target.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: target.revision } }));
      }
      if (target.data.status === 'revoked') {
        return err(appError('CONFLICT_STATE'));
      }

      const allDevices = getAccountDevices(ctx.tx, account.id);
      const currentDev = options.currentDeviceKey?.();
      const isRootSigning = account.data.rootDevice && options.signWithRoot !== undefined;

      // Determine signer role (V10/V11)
      let signerPub: string;
      let signFn: (bytes: Uint8Array) => Promise<Uint8Array> | Uint8Array;
      let immediate = false;
      let actingDeviceRecord: StoredRecord<DeviceKeyData> | undefined;

      if (isRootSigning && options.signWithRoot) {
        signerPub = account.data.signingPublicKey;
        signFn = options.signWithRoot;
        immediate = true;
      } else if (currentDev) {
        actingDeviceRecord = allDevices.find(d => d.data.publicKey === currentDev.publicKey);
        if (!actingDeviceRecord || actingDeviceRecord.data.status !== 'active') {
          return err(pseudonymErrors.make('SECURITY_KEY_UNAUTHORIZED'));
        }
        // Confirming a pending revocation or resolving contested requires root key (V10)
        if (target.data.status === 'revocation_pending' && target.data.revokedByKey !== currentDev.publicKey && target.data.publicKey !== currentDev.publicKey) {
          return err(pseudonymErrors.make('IDENTITY_ROOT_KEY_REQUIRED'));
        }
        if (target.data.status === 'contested') {
          return err(pseudonymErrors.make('IDENTITY_ROOT_KEY_REQUIRED'));
        }
        signerPub = currentDev.publicKey;
        signFn = currentDev.sign;
        immediate = currentDev.publicKey === target.data.publicKey;
      } else {
        return err(pseudonymErrors.make('SECURITY_KEY_UNAUTHORIZED'));
      }

      // V09: Cannot revoke last active device key unless verified recovery kit exists (or account_deleted)
      const activeCount = allDevices.filter(d => d.data.status === 'active').length;
      if (target.data.status === 'active' && activeCount <= 1 && input.reason !== 'account_deleted') {
        const hasKit = (await options.recoveryKitStatus?.hasVerifiedKit()) ?? false;
        if (!hasKit) {
          return err(pseudonymErrors.make('IDENTITY_LAST_DEVICE_KEY'));
        }
      }

      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const statement = await signKeyRevocationStatement(account.data.did, signerPub, signFn, {
        did: account.data.did,
        targetPublicKey: target.data.publicKey,
        reason: input.reason,
        ...(input.finalCids ? { finalCids: input.finalCids } : {}),
        revokedAt: nowIso,
      });

      // Check for mutual revocation -> both freeze as contested
      let nextStatus: 'revoked' | 'revocation_pending' | 'contested';
      let mutualPartner: StoredRecord<DeviceKeyData> | undefined;
      if (immediate) {
        nextStatus = 'revoked';
      } else if (
        actingDeviceRecord &&
        actingDeviceRecord.data.status === 'active' &&
        allDevices.some(d => d.data.publicKey === actingDeviceRecord!.data.publicKey && d.data.revokedByKey === target.data.publicKey)
      ) {
        nextStatus = 'contested';
      } else if (
        actingDeviceRecord &&
        allDevices.some(
          d =>
            d.data.publicKey === actingDeviceRecord!.data.publicKey &&
            d.data.status === 'revocation_pending' &&
            d.data.revokedByKey === target.data.publicKey,
        )
      ) {
        nextStatus = 'contested';
        mutualPartner = actingDeviceRecord;
      } else if (target.data.revokedByKey === undefined) {
        // Also check if target already started a pending revocation against signerPub
        const reversePending = allDevices.find(
          d => d.data.publicKey === signerPub && d.data.status === 'revocation_pending' && d.data.revokedByKey === target.data.publicKey,
        );
        if (reversePending) {
          nextStatus = 'contested';
          mutualPartner = reversePending;
        } else {
          nextStatus = 'revocation_pending';
        }
      } else {
        nextStatus = 'revocation_pending';
      }

      const pendingUntil =
        nextStatus === 'revocation_pending' ? new Date(nowMs + PENDING_REVOCATION_MS).toISOString() : undefined;

      const savedTarget = devicesRepo.put(
        target.id,
        {
          ...target.data,
          status: nextStatus,
          revocationStatementCid: statement.cid,
          revokedByKey: signerPub,
          revokeReason: input.reason,
          ...(input.finalCids ? { finalCids: input.finalCids } : {}),
          ...(pendingUntil ? { pendingUntil } : {}),
          ...(nextStatus === 'revoked' ? { revokedAt: nowIso } : {}),
          updatedAt: nowIso,
        },
        { expectedRevision: input.expectedRevision },
      );
      if (!savedTarget.ok) return savedTarget;

      if (mutualPartner) {
        const savedPartner = devicesRepo.put(
          mutualPartner.id,
          { ...mutualPartner.data, status: 'contested', updatedAt: nowIso },
          { expectedRevision: mutualPartner.revision },
        );
        if (!savedPartner.ok) return savedPartner;
      }

      // Queue revocation to consented listed relays
      if (nextStatus === 'revoked' && options.listedRelays) {
        for (const relayId of options.listedRelays()) {
          const granted = options.consent ? await options.consent.isGranted('federation_publish', relayId) : true;
          if (granted) {
            ctx.tx.sync.enqueue(relayId, statement);
          }
        }
      }

      if (nextStatus === 'revoked') {
        ctx.emit(deviceKeyRevokedEvent, {
          aggregate: { type: 'identity.device_key', id: target.id },
          revision: savedTarget.value.revision,
          payload: {
            accountId: account.id,
            did: account.data.did,
            deviceKeyId: target.id,
            publicKey: target.data.publicKey,
            revokedAt: nowIso,
            revokeReason: input.reason,
            statementCid: statement.cid,
            origin: 'this_device',
          },
        });
      }

      return ok({
        deviceKeyId: target.id,
        revision: savedTarget.value.revision,
        status: nextStatus,
        statementCid: statement.cid,
        ...(nextStatus === 'revoked' ? { revokedAt: nowIso } : {}),
      });
    },
  });

  const receiveDeviceKey = defineCommand({
    name: 'identity.device_key.receive',
    module: PSEUDONYMS_MODULE,
    capability: 'identity.device_key.receive',
    idempotent: true,
    surface: 'vault',
    auth: 'required',
    input: z.strictObject({
      statement: z.union([deviceLinkStatementSchema, keyRevocationStatementSchema]),
      provenance: z.strictObject({
        originRelay: z.string().max(255).optional(),
        receivedAt: timestamp(),
      }),
    }),
    handler(ctx, input) {
      const account = getOwnAccount(ctx.tx);
      if (!account || account.data.status !== 'active') return err(appError('NOT_FOUND'));
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const devicesRepo = ctx.tx.repo(deviceKeyRepo);
      const allDevices = getAccountDevices(ctx.tx, account.id);

      if (input.statement.type === DEVICE_LINK_TYPE) {
        const verified = verifyDeviceLinkStatement(input.statement, { expectedDid: account.data.did, nowMs });
        if (!verified.ok) return verified;
        const stmt = verified.value;

        const existing = allDevices.find(d => d.data.publicKey === stmt.payload.newPublicKey);
        if (existing) {
          if (existing.data.linkStatementCid === stmt.cid) {
            return ok({ deviceKeyId: existing.id, status: existing.data.status });
          }
          return err(pseudonymErrors.make('IDENTITY_LINK_INVALID'));
        }

        const nonces = ctx.tx.repo(usedLinkNonceRepo);
        if (nonces.get(stmt.payload.offerNonce)) {
          return err(pseudonymErrors.make('IDENTITY_LINK_INVALID'));
        }

        const activeCount = allDevices.filter(d => d.data.status === 'active').length;
        if (activeCount >= MAX_ACTIVE_DEVICES) {
          return err(pseudonymErrors.make('IDENTITY_DEVICE_LIMIT'));
        }

        const nonceSaved = nonces.put(stmt.payload.offerNonce, { usedAt: nowIso }, { expectedRevision: 0 });
        if (!nonceSaved.ok) return nonceSaved;

        const deviceKeyId = ctx.ids.next();
        const saved = devicesRepo.put(
          deviceKeyId,
          {
            accountId: account.id,
            publicKey: stmt.payload.newPublicKey,
            fingerprint: fingerprintOf(stmt.payload.newPublicKey),
            label: stmt.payload.label,
            status: 'active',
            linkedBy: stmt.payload.linkedBy,
            linkNonce: stmt.payload.offerNonce,
            possessionSig: stmt.payload.possessionSig,
            linkStatementCid: stmt.cid,
            addedAt: stmt.payload.issuedAt,
            createdAt: nowIso,
            updatedAt: nowIso,
          },
          { expectedRevision: 0 },
        );
        if (!saved.ok) return saved;

        ctx.emit(deviceKeyAddedEvent, {
          aggregate: { type: 'identity.device_key', id: deviceKeyId },
          revision: saved.value.revision,
          federated: { author: stmt.author, sig: stmt.sig },
          payload: {
            accountId: account.id,
            did: account.data.did,
            deviceKeyId,
            publicKey: stmt.payload.newPublicKey,
            linkedBy: stmt.payload.linkedBy,
            linkStatementCid: stmt.cid,
            origin: 'other_device',
          },
        });
        return ok({ deviceKeyId, status: 'active' as const });
      }

      // Key revocation statement
      const verified = verifyKeyRevocationStatement(input.statement, account.data.did);
      if (!verified.ok) return verified;
      const stmt = verified.value;

      const target = allDevices.find(d => d.data.publicKey === stmt.payload.targetPublicKey);
      if (!target) return err(appError('VALIDATION_FAILED'));

      if (target.data.revocationStatementCid === stmt.cid) {
        return ok({ deviceKeyId: target.id, status: target.data.status });
      }
      if (target.data.status === 'revoked') {
        return ok({ deviceKeyId: target.id, status: 'revoked' as const });
      }

      const signerIsRoot = stmt.signerKey === account.data.signingPublicKey;
      const signerIsSelf = stmt.signerKey === target.data.publicKey;
      const signerRecord = allDevices.find(d => d.data.publicKey === stmt.signerKey);

      if (!signerIsRoot && !signerIsSelf) {
        // Must be another active device key; revoked/pending/contested cannot revoke (V11)
        if (!signerRecord || signerRecord.data.status !== 'active') {
          // Wait: allow counter-revocation from a key that is revocation_pending specifically targeting its revoker!
          const isCounterRevocation =
            signerRecord !== undefined &&
            signerRecord.data.status === 'revocation_pending' &&
            signerRecord.data.revokedByKey === target.data.publicKey;
          if (!isCounterRevocation) {
            return err(pseudonymErrors.make('SECURITY_KEY_UNAUTHORIZED'));
          }
        }
      }

      let nextStatus: 'revoked' | 'revocation_pending' | 'contested';
      let mutualPartner: StoredRecord<DeviceKeyData> | undefined;

      if (signerIsRoot || signerIsSelf) {
        nextStatus = 'revoked';
      } else if (
        signerRecord &&
        signerRecord.data.status === 'revocation_pending' &&
        signerRecord.data.revokedByKey === target.data.publicKey
      ) {
        nextStatus = 'contested';
        mutualPartner = signerRecord;
      } else {
        nextStatus = 'revocation_pending';
      }

      const pendingUntil =
        nextStatus === 'revocation_pending' ? new Date(nowMs + PENDING_REVOCATION_MS).toISOString() : undefined;

      const saved = devicesRepo.put(
        target.id,
        {
          ...target.data,
          status: nextStatus,
          revocationStatementCid: stmt.cid,
          revokedByKey: stmt.signerKey,
          revokeReason: stmt.payload.reason,
          ...(stmt.payload.finalCids ? { finalCids: stmt.payload.finalCids } : {}),
          ...(pendingUntil ? { pendingUntil } : {}),
          ...(nextStatus === 'revoked' ? { revokedAt: stmt.payload.revokedAt } : {}),
          updatedAt: nowIso,
        },
        { expectedRevision: target.revision },
      );
      if (!saved.ok) return saved;

      if (mutualPartner) {
        const savedPartner = devicesRepo.put(
          mutualPartner.id,
          { ...mutualPartner.data, status: 'contested', updatedAt: nowIso },
          { expectedRevision: mutualPartner.revision },
        );
        if (!savedPartner.ok) return savedPartner;
      }

      if (nextStatus === 'revoked') {
        ctx.emit(deviceKeyRevokedEvent, {
          aggregate: { type: 'identity.device_key', id: target.id },
          revision: saved.value.revision,
          federated: { author: stmt.author, sig: stmt.sig },
          payload: {
            accountId: account.id,
            did: account.data.did,
            deviceKeyId: target.id,
            publicKey: target.data.publicKey,
            revokedAt: stmt.payload.revokedAt,
            revokeReason: stmt.payload.reason,
            statementCid: stmt.cid,
            origin: 'other_device',
          },
        });
      }

      return ok({ deviceKeyId: target.id, status: nextStatus });
    },
  });

  const claimHandle = defineCommand({
    name: 'identity.handle.claim',
    module: PSEUDONYMS_MODULE,
    capability: 'identity.handle_registration.claim',
    idempotent: true,
    surface: 'relay',
    auth: 'public',
    input: z.strictObject({
      claim: handleClaimStatementSchema,
    }),
    async handler(ctx, input) {
      const relayId = options.relayId;
      if (!relayId) return err(appError('VALIDATION_FAILED'));

      const { claim } = input;
      // V12: relay binding, author === did, signature verifies, active device key
      if (claim.payload.relayId !== relayId || claim.author !== claim.payload.did) {
        return err(appError('UNAUTHENTICATED'));
      }
      if (!verifyHandleStatementSignature(claim)) {
        return err(appError('UNAUTHENTICATED'));
      }

      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const claimedMs = Date.parse(claim.payload.claimedAt);
      if (!Number.isFinite(claimedMs) || Math.abs(nowMs - claimedMs) > HANDLE_SKEW_MS) {
        return err(appError('EXPIRED'));
      }

      // Check replay / idempotent statement cid (V13)
      const stmtRepo = ctx.tx.repo(handleStatementRepo);
      const regsRepo = ctx.tx.repo(handleRegistrationRepo);
      const seen = stmtRepo.get(claim.cid);
      if (seen) {
        if (seen.data.kind !== 'claim') return err(appError('EXPIRED'));
        const existingReg = regsRepo.get(seen.data.registrationId);
        if (existingReg && existingReg.data.claimCid === claim.cid) {
          return ok({
            registrationId: existingReg.id,
            handle: existingReg.data.handle,
            revision: existingReg.revision,
            registeredAt: existingReg.data.registeredAt,
          });
        }
        return err(appError('EXPIRED'));
      }

      const keyActive = options.keyStatus
        ? await options.keyStatus.isActive(claim.payload.did, claim.ext.signerKey, nowIso)
        : true;
      if (!keyActive) return err(appError('UNAUTHENTICATED'));

      const validated = validatePseudonym(claim.payload.handle);
      if (!validated.ok) return validated;

      // Purge expired released handles before checking availability
      const purged = purgeReleasedHandles(ctx.tx, nowMs);
      if (!purged.ok) return purged;

      const bySkeleton = regsRepo.query({ where: { skeleton: validated.value.skeleton }, limit: 50 });
      if (!bySkeleton.ok) return bySkeleton;
      const occupying = bySkeleton.value.items.find(r => r.data.status === 'active' || r.data.status === 'released');

      if (occupying && occupying.data.did !== claim.payload.did) {
        const sameNormalized = occupying.data.handle.toLowerCase() === validated.value.normalized.toLowerCase();
        return err(
          pseudonymErrors.make(sameNormalized ? 'IDENTITY_PSEUDONYM_TAKEN' : 'IDENTITY_PSEUDONYM_CONFUSABLE'),
        );
      }

      // Check DID's existing registrations & 30-day change cooldown (V06)
      const byDid = regsRepo.query({ where: { did: claim.payload.did }, limit: 50 });
      if (!byDid.ok) return byDid;
      const currentActive = byDid.value.items.find(r => r.data.status === 'active');

      if (currentActive && currentActive.data.skeleton !== validated.value.skeleton) {
        if (nowMs - Date.parse(currentActive.data.registeredAt) < HANDLE_COOLDOWN_MS) {
          return err(pseudonymErrors.make('IDENTITY_PSEUDONYM_COOLDOWN'));
        }
        // Release previous active handle for this DID
        const releasedPrev = regsRepo.put(
          currentActive.id,
          { ...currentActive.data, status: 'released', releasedAt: nowIso, updatedAt: nowIso },
          { expectedRevision: currentActive.revision },
        );
        if (!releasedPrev.ok) return releasedPrev;
      }

      // Reclaim own released registration within 30 days
      if (occupying && occupying.data.did === claim.payload.did) {
        const saved = regsRepo.put(
          occupying.id,
          {
            ...occupying.data,
            handle: validated.value.normalized,
            claimCid: claim.cid,
            claimSignerKey: claim.ext.signerKey,
            claimedAt: claim.payload.claimedAt,
            registeredAt: nowIso,
            statementCids: [...occupying.data.statementCids, claim.cid],
            status: 'active',
            updatedAt: nowIso,
          },
          { expectedRevision: occupying.revision },
        );
        if (!saved.ok) return saved;
        const stmtSaved = stmtRepo.put(claim.cid, { registrationId: occupying.id, kind: 'claim', seenAt: nowIso }, { expectedRevision: 0 });
        if (!stmtSaved.ok) return stmtSaved;
        return ok({
          registrationId: occupying.id,
          handle: saved.value.data.handle,
          revision: saved.value.revision,
          registeredAt: nowIso,
        });
      }

      const registrationId = ctx.ids.next();
      const saved = regsRepo.put(
        registrationId,
        {
          relayId,
          handle: validated.value.normalized,
          skeleton: validated.value.skeleton,
          did: claim.payload.did,
          claimCid: claim.cid,
          claimSignerKey: claim.ext.signerKey,
          claimedAt: claim.payload.claimedAt,
          registeredAt: nowIso,
          statementCids: [claim.cid],
          status: 'active',
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        { expectedRevision: 0 },
      );
      if (!saved.ok) return saved;

      const stmtSaved = stmtRepo.put(claim.cid, { registrationId, kind: 'claim', seenAt: nowIso }, { expectedRevision: 0 });
      if (!stmtSaved.ok) return stmtSaved;

      return ok({
        registrationId,
        handle: saved.value.data.handle,
        revision: saved.value.revision,
        registeredAt: nowIso,
      });
    },
  });

  const releaseHandle = defineCommand({
    name: 'identity.handle.release',
    module: PSEUDONYMS_MODULE,
    capability: 'identity.handle_registration.release',
    idempotent: true,
    surface: 'relay',
    auth: 'required',
    input: z.strictObject({
      registrationId: uuidv7String(),
      release: handleReleaseStatementSchema,
    }),
    async handler(ctx, input) {
      const relayId = options.relayId;
      if (!relayId) return err(appError('VALIDATION_FAILED'));

      const { registrationId, release } = input;
      if (release.payload.relayId !== relayId || release.payload.registrationId !== registrationId) {
        return err(appError('UNAUTHENTICATED'));
      }
      if (!verifyHandleStatementSignature(release)) {
        return err(appError('UNAUTHENTICATED'));
      }

      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const releasedMs = Date.parse(release.payload.releasedAt);
      if (!Number.isFinite(releasedMs) || Math.abs(nowMs - releasedMs) > HANDLE_SKEW_MS) {
        return err(appError('EXPIRED'));
      }

      const regsRepo = ctx.tx.repo(handleRegistrationRepo);
      const reg = regsRepo.get(registrationId);
      if (!reg) return err(appError('NOT_FOUND'));
      if (reg.data.did !== release.author) return err(appError('UNAUTHENTICATED'));

      const stmtRepo = ctx.tx.repo(handleStatementRepo);
      if (stmtRepo.get(release.cid)) {
        return err(appError('EXPIRED'));
      }

      const keyActive = options.keyStatus
        ? await options.keyStatus.isActive(reg.data.did, release.ext.signerKey, nowIso)
        : true;
      if (!keyActive) return err(appError('UNAUTHENTICATED'));

      // V14: revision binding prevents replaying old releases after reclaim
      if (reg.revision !== release.payload.revision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: reg.revision } }));
      }
      if (reg.data.status !== 'active') {
        return err(appError('CONFLICT_STATE'));
      }

      const saved = regsRepo.put(
        reg.id,
        {
          ...reg.data,
          statementCids: [...reg.data.statementCids, release.cid],
          status: 'released',
          releasedAt: nowIso,
          updatedAt: nowIso,
        },
        { expectedRevision: release.payload.revision },
      );
      if (!saved.ok) return saved;

      const stmtSaved = stmtRepo.put(release.cid, { registrationId: reg.id, kind: 'release', seenAt: nowIso }, { expectedRevision: 0 });
      if (!stmtSaved.ok) return stmtSaved;

      return ok({
        registrationId: reg.id,
        revision: saved.value.revision,
        releasedAt: nowIso,
      });
    },
  });

  const checkPseudonym = defineQuery({
    name: 'identity.pseudonym.check',
    module: PSEUDONYMS_MODULE,
    capability: 'identity.account.check_pseudonym',
    surface: 'both',
    auth: 'public',
    input: z.strictObject({
      pseudonym: z.string().min(1).max(128),
      scope: z.enum(['local', 'relay']),
    }),
    handler(ctx, input): Result<{
      readonly valid: boolean;
      readonly normalized: string;
      readonly skeleton: string;
      readonly reasons: readonly PseudonymReasonCode[];
      readonly taken?: boolean;
      readonly confusableWithContact?: KnownContactEntry;
    }, AppError> {
      const analysis = analyzePseudonym(input.pseudonym);
      const reasons: PseudonymReasonCode[] = [...analysis.reasons];

      if (input.scope === 'relay') {
        let taken = false;
        if (analysis.skeleton.length > 0) {
          const regs = ctx.tx.repo(handleRegistrationRepo).query({ where: { skeleton: analysis.skeleton }, limit: 10 });
          if (regs.ok) {
            const nowMs = ctx.clock.now();
            const occupying = regs.value.items.find(
              r =>
                r.data.status === 'active' ||
                (r.data.status === 'released' &&
                  r.data.releasedAt !== undefined &&
                  nowMs - Date.parse(r.data.releasedAt) < HANDLE_RESERVATION_MS),
            );
            if (occupying) {
              taken = true;
              const sameNormalized = occupying.data.handle.toLowerCase() === analysis.normalized.toLowerCase();
              reasons.push(sameNormalized ? 'TAKEN' : 'CONFUSABLE');
            }
          }
        }
        // Privacy T22: relay output carries ONLY reason codes and taken flag, never the colliding handle/DID/registrationId
        return ok({
          valid: analysis.valid && !taken,
          normalized: analysis.normalized,
          skeleton: analysis.skeleton,
          reasons,
          taken,
        });
      }

      // Local scope: warn if confusable with a known contact (without rejecting locally)
      let confusableWithContact: KnownContactEntry | undefined;
      if (analysis.skeleton.length > 0 && options.knownContacts) {
        for (const contact of options.knownContacts()) {
          if (pseudonymSkeleton(contact.displayPseudonym) === analysis.skeleton) {
            confusableWithContact = contact;
            break;
          }
        }
      }

      return ok({
        valid: analysis.valid,
        normalized: analysis.normalized,
        skeleton: analysis.skeleton,
        reasons,
        ...(confusableWithContact ? { confusableWithContact } : {}),
      });
    },
  });

  const getOwnAccountQuery = defineQuery({
    name: 'identity.account.get_own',
    module: PSEUDONYMS_MODULE,
    capability: 'identity.account.read_own',
    surface: 'vault',
    auth: 'required',
    input: z.strictObject({
      includeDevices: z.boolean().optional(),
    }),
    handler(ctx, input) {
      const account = getOwnAccount(ctx.tx);
      if (!account) return err(appError('NOT_FOUND'));
      const accountView = {
        id: account.id,
        tenantId: account.tenantId,
        revision: account.revision,
        ...account.data,
      };
      if (!input.includeDevices) {
        return ok({ account: accountView });
      }
      const devices = getAccountDevices(ctx.tx, account.id).map(d => ({
        id: d.id,
        tenantId: d.tenantId,
        revision: d.revision,
        ...d.data,
      }));
      return ok({ account: accountView, devices });
    },
  });

  return {
    createAccount,
    changePseudonym,
    addDeviceKey,
    revokeDeviceKey,
    receiveDeviceKey,
    claimHandle,
    releaseHandle,
    checkPseudonym,
    getOwnAccount: getOwnAccountQuery,
    registerRecoveredKeyPort: { registerRecoveredKey } satisfies RegisterRecoveredKeyPort,
    all: [
      createAccount,
      changePseudonym,
      addDeviceKey,
      revokeDeviceKey,
      receiveDeviceKey,
      claimHandle,
      releaseHandle,
      checkPseudonym,
      getOwnAccountQuery,
    ] as const,
  };
}
