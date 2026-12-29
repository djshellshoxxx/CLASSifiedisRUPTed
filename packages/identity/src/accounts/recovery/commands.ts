// F07.S01.M03 Account recovery commands, queries, events, repos, and RecoveryKitStatusPort.
import {
  appError,
  boundedString,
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
  type StatementSigner,
} from '@classrup/security';
import {
  registerRecoveredKey as defaultRegisterRecoveredKey,
  type ConsentCheckPort,
  type RecoveryKitStatusPort,
  type RegisterRecoveredKeyPort,
} from '../pseudonyms/index.ts';
import {
  verifyPortableDoc,
  type PortableIdentityEnvelope,
} from '../../profiles/portable/index.ts';
import {
  assertCanCompleteRecovery,
  computeKitCoreChecksum,
  createRecoveryBackoff,
  recoveryDisputeSchema,
  recoveryErrors,
  recoveryNoticeSchema,
  signRecoveryDispute,
  signRecoveryNotice,
  validateRecoveryKitCore,
  verifyRecoveryDispute,
  verifyRecoveryNotice,
  type RecoveryDisputeStatement,
  type RecoveryKitCore,
  type RecoveryNoticeStatement,
} from './index.ts';
import {
  decryptRecoveryKitCore,
  validateRecoveryWords,
} from './mnemonic.ts';

export const RECOVERY_MODULE = 'F07.S01.M03';
export const RECOVERY_KIT_NOTICE_TYPE = 'classrup.identity.recovery_kit_notice/v1';
export const RECOVERY_KIT_NOTICE_PREFIX = 'classrup-recovery-kit-notice:v1';
export const PENDING_RECOVERY_EXPIRY_MS = 7 * 86_400_000;
export const CONTESTED_RECOVERY_EXPIRY_MS = 14 * 86_400_000;
export const OBSERVED_NOTICE_EXPIRY_MS = 14 * 86_400_000;
export const VERIFY_REMINDER_MS = 365 * 86_400_000;
export const NOTICE_RATE_WINDOW_MS = 24 * 3_600_000;

const encoder = new TextEncoder();
const B64_32_RE = /^[A-Za-z0-9_-]{43}$/;
const B64_64_RE = /^[A-Za-z0-9_-]{86}$/;
const CID_RE = /^sha256-[A-Za-z0-9_-]{43}$/;
const HEX_64_RE = /^[a-f0-9]{64}$/;

export const recoveryKitNoticePayloadSchema = z.strictObject({
  did: decodableDid(),
  kitId: uuidv7String(),
  supersededKitId: uuidv7String().optional(),
  createdAtClaim: timestamp(),
});
export type RecoveryKitNoticePayload = z.output<typeof recoveryKitNoticePayloadSchema>;

export const recoveryKitNoticeSchema = z.strictObject({
  type: z.literal(RECOVERY_KIT_NOTICE_TYPE),
  author: decodableDid(),
  ext: z.strictObject({
    signerKey: z.string().regex(B64_32_RE),
  }),
  payload: recoveryKitNoticePayloadSchema,
  cid: z.string().regex(CID_RE),
  sig: z.string().regex(B64_64_RE),
});
export type RecoveryKitNoticeStatement = z.output<typeof recoveryKitNoticeSchema>;

export async function signRecoveryKitNotice(
  authorDid: string,
  signerKeyPublic: string,
  signDevice: (bytes: Uint8Array) => Promise<Uint8Array> | Uint8Array,
  payloadInput: RecoveryKitNoticePayload,
): Promise<RecoveryKitNoticeStatement> {
  const payload = recoveryKitNoticePayloadSchema.parse(payloadInput);
  const unsigned = {
    type: RECOVERY_KIT_NOTICE_TYPE as typeof RECOVERY_KIT_NOTICE_TYPE,
    author: authorDid,
    ext: { signerKey: signerKeyPublic },
    payload,
  };
  const cid = `sha256-${sha256Base64url(encoder.encode(jcs(unsigned)))}`;
  const sig = encodeBase64url(
    await signDevice(encoder.encode(`${RECOVERY_KIT_NOTICE_PREFIX}:${jcs({ ...unsigned, cid })}`)),
  );
  return Object.freeze({ ...unsigned, cid, sig });
}

export function verifyRecoveryKitNotice(
  input: unknown,
  expectedDid?: string,
): Result<RecoveryKitNoticeStatement, AppError> {
  const parsed = recoveryKitNoticeSchema.safeParse(input);
  if (!parsed.success) return err(recoveryErrors.make('IDENTITY_RECOVERY_STATEMENT_INVALID'));
  const stmt = parsed.data;
  if (stmt.author !== stmt.payload.did || (expectedDid !== undefined && stmt.payload.did !== expectedDid)) {
    return err(recoveryErrors.make('IDENTITY_RECOVERY_STATEMENT_INVALID'));
  }
  try {
    const pub = decodeBase64url(stmt.ext.signerKey, 32);
    if (pub.length !== 32) return err(recoveryErrors.make('IDENTITY_RECOVERY_STATEMENT_INVALID'));
    const { cid: _cid, sig, ...unsigned } = stmt;
    if (`sha256-${sha256Base64url(encoder.encode(jcs(unsigned)))}` !== stmt.cid) {
      return err(recoveryErrors.make('IDENTITY_RECOVERY_STATEMENT_INVALID'));
    }
    const valid = ed25519VerifyStrict(
      decodeBase64url(sig, 64),
      encoder.encode(`${RECOVERY_KIT_NOTICE_PREFIX}:${jcs({ ...unsigned, cid: stmt.cid })}`),
      pub,
    );
    if (!valid) return err(recoveryErrors.make('IDENTITY_RECOVERY_STATEMENT_INVALID'));
  } catch {
    return err(recoveryErrors.make('IDENTITY_RECOVERY_STATEMENT_INVALID'));
  }
  return ok(stmt);
}

const docHintSchema = z.strictObject({
  did: decodableDid(),
  seq: z.int().min(1),
  cid: z.string().regex(CID_RE),
  relays: z.array(z.string().min(1).max(255)).max(5),
});

const kitCoreSchema = z.strictObject({
  kdf: z.strictObject({
    name: z.string().min(1).max(32),
    N: z.int().min(1),
    r: z.int().min(1),
    p: z.int().min(1),
    saltB64: z.string().min(1).max(64),
  }),
  cipher: z.strictObject({
    name: z.string().min(1).max(32),
    nonceB64: z.string().min(1).max(64),
  }),
  encryptedAccountKey: z.string().min(1).max(128),
  verifierPublicKey: z.string().regex(B64_32_RE),
  docHint: docHintSchema,
});

export const recoveryKitRecordSchema = z.strictObject({
  accountId: uuidv7String(),
  did: decodableDid(),
  role: z.enum(['kit', 'observed', 'kit_observed']),
  kdf: kitCoreSchema.shape.kdf.optional(),
  cipher: kitCoreSchema.shape.cipher.optional(),
  encryptedAccountKey: z.string().min(1).max(128).optional(),
  verifierPublicKey: z.string().regex(B64_32_RE).optional(),
  blobChecksum: z.string().regex(HEX_64_RE).optional(),
  docHint: docHintSchema.optional(),
  status: z.enum(['active', 'recovery_pending', 'contested', 'used', 'superseded', 'received', 'disputed', 'accepted', 'expired', 'recorded']),
  observedKit: z.strictObject({
    kitNoticeCid: z.string().regex(CID_RE),
    kitId: uuidv7String(),
    supersededKitId: uuidv7String().optional(),
    createdAtClaim: timestamp(),
    signerKey: z.string().regex(B64_32_RE),
    firstSeenAt: timestamp(),
  }).optional(),
  kitNoticeCid: z.string().regex(CID_RE).optional(),
  lastVerifiedAt: timestamp().optional(),
  backupLabel: boundedString({ min: 1, max: 60 }).optional(),
  mode: z.enum(['full', 'device_list_unknown']).optional(),
  latestDocCid: z.string().regex(CID_RE).optional(),
  pendingDeviceKeyId: uuidv7String().optional(),
  pendingDeviceLabel: boundedString({ min: 1, max: 40 }).optional(),
  newDevicePublicKey: z.string().regex(B64_32_RE).optional(),
  requestedAt: timestamp().optional(),
  revokeOthersRequested: z.boolean().optional(),
  plannedRevocations: z.array(z.string().regex(B64_32_RE)).max(20).optional(),
  revokeOthersNotBefore: timestamp().optional(),
  noticeStatementCid: z.string().regex(CID_RE).optional(),
  disputeCids: z.array(z.string().regex(CID_RE)).max(8).optional(),
  contestedAt: timestamp().optional(),
  observed: z.strictObject({
    noticeCid: z.string().regex(CID_RE),
    newDevicePublicKey: z.string().regex(B64_32_RE),
    notBeforeClaim: timestamp(),
    firstSeenAt: timestamp(),
    disputeCid: z.string().regex(CID_RE).optional(),
    decidedAt: timestamp().optional(),
  }).optional(),
  usedAt: timestamp().optional(),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type RecoveryKitData = z.output<typeof recoveryKitRecordSchema>;

export const recoveryKitRepo = defineRepo({
  type: 'identity.recovery_kit',
  schema: recoveryKitRecordSchema,
  indexes: {
    role: d => d.role,
    did: d => d.did,
    status: d => d.status,
    noticeCid: d => d.observed?.noticeCid ?? d.noticeStatementCid ?? d.observedKit?.kitNoticeCid ?? null,
  },
});

// Events
export const recoveryKitCreatedEvent = defineEvent(
  'identity.recovery.kit_created',
  1,
  'P3',
  z.strictObject({
    accountId: uuidv7String(),
    did: decodableDid(),
    kitId: uuidv7String(),
    supersededKitId: uuidv7String().optional(),
    createdAt: timestamp(),
    origin: z.enum(['this_device', 'other_device']),
  }),
);

export const recoveryRequestedEvent = defineEvent(
  'identity.recovery.requested',
  1,
  'P3',
  z.strictObject({
    accountId: uuidv7String(),
    did: decodableDid(),
    kitId: uuidv7String().optional(),
    newDevicePublicKey: z.string().regex(B64_32_RE),
    noticeCid: z.string().regex(CID_RE),
    revokeOthersNotBefore: timestamp().optional(),
    requestedAt: timestamp(),
    origin: z.enum(['own', 'observed']),
  }),
);

export const recoveryCompletedEvent = defineEvent(
  'identity.recovery.completed',
  1,
  'P3',
  z.strictObject({
    accountId: uuidv7String(),
    did: decodableDid(),
    kitId: uuidv7String(),
    newDeviceKeyId: uuidv7String(),
    revokedDeviceKeyIds: z.array(z.string().min(1).max(128)).max(20),
    contested: z.boolean(),
    completedAt: timestamp(),
  }),
);

export const recoveryCancelledEvent = defineEvent(
  'identity.recovery.cancelled',
  1,
  'P3',
  z.strictObject({
    accountId: uuidv7String(),
    did: decodableDid(),
    kitId: uuidv7String(),
    keptDeviceKeyId: uuidv7String(),
    reason: z.enum(['user_cancelled', 'expired']),
  }),
);

export interface RecoveryPortablePort {
  recordRecoveryNotice(notice: {
    readonly did: string;
    readonly noticeCid: string;
    readonly newDevicePublicKey: string;
    readonly notBeforeClaim: string;
    readonly firstSeenAt: string;
  }): void;
  recordRecoveryDispute(params: {
    readonly did: string;
    readonly disputeCid: string;
    readonly signerKey: string;
    readonly noticeCid?: string;
  }): Result<void, AppError>;
  fetchLatestDocument?(did: string, relays: readonly string[]): Promise<PortableIdentityEnvelope | undefined> | PortableIdentityEnvelope | undefined;
  activeDeviceDidsFor?(did: string): Promise<ReadonlySet<string>> | ReadonlySet<string>;
  isDeviceKeyActive?(did: string, publicKey: string, at?: string): Promise<boolean> | boolean;
}

export interface RecoveryOptions {
  /** Local principal info (available when vault is unlocked). */
  readonly localAccount?: () => { readonly accountId: string; readonly did: string } | undefined;
  /** Active device signer on this device for kit notices and recovery disputes. */
  readonly currentDeviceSigner?: () => {
    readonly publicKey: string;
    readonly did: string;
    readonly sign: (bytes: Uint8Array) => Promise<Uint8Array> | Uint8Array;
  } | undefined;
  /** F07.S01.M01 registerRecoveredKey port. */
  readonly registerRecoveredKeyPort?: RegisterRecoveredKeyPort;
  /** Revokes planned device keys on complete (F07.S01.M01). */
  readonly revokeDeviceKeys?: (
    ctx: Pick<CommandContext, 'tx' | 'clock' | 'ids' | 'emit'>,
    params: { readonly did: string; readonly publicKeys: readonly string[]; readonly noticeCid: string; readonly disputeCids: readonly string[] },
  ) => Promise<Result<{ readonly revokedDeviceKeyIds: readonly string[]; readonly statementCids: readonly string[] }, AppError>>
    | Result<{ readonly revokedDeviceKeyIds: readonly string[]; readonly statementCids: readonly string[] }, AppError>;
  /** F07.S02.M01 portable document port. */
  readonly portablePort?: RecoveryPortablePort;
  /** F10.S01.M01 consent port. */
  readonly consent?: ConsentCheckPort;
  /** Optional override for kit decryption (defaults to real scrypt N=131072 + XChaCha20-Poly1305). */
  readonly decryptKit?: (
    core: RecoveryKitCore,
    expectedChecksumHex: string,
    words: readonly string[] | string,
  ) => Promise<Result<Uint8Array, AppError>>;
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

/** Implements RecoveryKitStatusPort for F07.S01.M01 V09: true when an active verified kit exists. */
export function hasVerifiedRecoveryKit(tx: ReadScope): boolean {
  const kits = listAll(tx.repo(recoveryKitRepo));
  return kits.some(k => k.data.role === 'kit' && k.data.status === 'active' && k.data.lastVerifiedAt !== undefined);
}

/** Sweeps expired pending/contested recoveries (7d / 14d) and expired observed notices (14d). */
export function sweepExpiredRecoveries(
  tx: WriteScope,
  nowMs: number,
  emit?: CommandContext['emit'],
): Result<{ readonly expiredRecoveries: number; readonly expiredNotices: number }, AppError> {
  const repo = tx.repo(recoveryKitRepo);
  const nowIso = new Date(nowMs).toISOString();
  let expiredRecoveries = 0;
  let expiredNotices = 0;

  for (const rec of listAll(repo)) {
    if (rec.data.role === 'kit' && (rec.data.status === 'recovery_pending' || rec.data.status === 'contested') && rec.data.requestedAt) {
      const ttl = rec.data.status === 'contested' ? CONTESTED_RECOVERY_EXPIRY_MS : PENDING_RECOVERY_EXPIRY_MS;
      if (nowMs - Date.parse(rec.data.requestedAt) >= ttl) {
        const keptDeviceKeyId = rec.data.pendingDeviceKeyId;
        const saved = repo.put(
          rec.id,
          {
            ...rec.data,
            status: 'active',
            plannedRevocations: [],
            revokeOthersRequested: false,
            updatedAt: nowIso,
          },
          { expectedRevision: rec.revision },
        );
        if (!saved.ok) return saved;
        expiredRecoveries++;
        if (emit && keptDeviceKeyId) {
          emit(recoveryCancelledEvent, {
            aggregate: { type: 'identity.recovery_kit', id: rec.id },
            revision: saved.value.revision,
            payload: {
              accountId: rec.data.accountId,
              did: rec.data.did,
              kitId: rec.id,
              keptDeviceKeyId,
              reason: 'expired',
            },
          });
        }
      }
    } else if (rec.data.role === 'observed' && rec.data.status === 'received' && rec.data.observed) {
      if (nowMs - Date.parse(rec.data.observed.firstSeenAt) >= OBSERVED_NOTICE_EXPIRY_MS) {
        const saved = repo.put(
          rec.id,
          { ...rec.data, status: 'expired', updatedAt: nowIso },
          { expectedRevision: rec.revision },
        );
        if (!saved.ok) return saved;
        expiredNotices++;
      }
    }
  }
  return ok({ expiredRecoveries, expiredNotices });
}

export function recoveryDefinitions(options: RecoveryOptions = {}) {
  const backoff = createRecoveryBackoff();
  const decryptFn = options.decryptKit ?? decryptRecoveryKitCore;
  const registerKeyPort: RegisterRecoveredKeyPort = options.registerRecoveredKeyPort ?? {
    registerRecoveredKey: defaultRegisterRecoveredKey,
  };

  // Rate-limit tracking (V10): 1 notice per DID per 24h, 1 dispute per signing key per 24h
  const lastNoticeByDid = new Map<string, number>();
  const lastDisputeBySigner = new Map<string, number>();

  const createKit = defineCommand({
    name: 'identity.recovery.create_kit',
    module: RECOVERY_MODULE,
    capability: 'identity.recovery_kit.create',
    idempotent: true,
    surface: 'vault',
    auth: 'required',
    deliveryEligible: true,
    input: z.strictObject({
      kdf: kitCoreSchema.shape.kdf,
      cipher: kitCoreSchema.shape.cipher,
      encryptedAccountKey: z.string().min(1).max(128),
      verifierPublicKey: z.string().regex(B64_32_RE),
      blobChecksum: z.string().regex(HEX_64_RE),
      docHint: docHintSchema,
      confirmedWordIndexes: z.array(z.int().min(0).max(23)).length(3),
      storedSeparately: z.boolean(),
      backupLabel: boundedString({ min: 1, max: 60 }).optional(),
    }),
    async handler(ctx, input) {
      // V02: 3 distinct confirmed word indexes + storedSeparately === true
      if (!input.storedSeparately || new Set(input.confirmedWordIndexes).size !== 3) {
        return err(appError('VALIDATION_FAILED'));
      }

      const core: RecoveryKitCore = {
        kdf: input.kdf,
        cipher: input.cipher,
        encryptedAccountKey: input.encryptedAccountKey,
        verifierPublicKey: input.verifierPublicKey,
        docHint: input.docHint,
      };
      const validCore = validateRecoveryKitCore(core, input.blobChecksum);
      if (!validCore.ok) return validCore;

      const repo = ctx.tx.repo(recoveryKitRepo);
      const existingKits = listAll(repo).filter(k => k.data.role === 'kit');

      // V05: cannot create a new kit while recovery is pending or contested in this vault
      if (existingKits.some(k => k.data.status === 'recovery_pending' || k.data.status === 'contested')) {
        return err(appError('CONFLICT_STATE'));
      }

      const nowIso = ctx.clock.iso();
      const account = options.localAccount?.();
      const accountId = account?.accountId ?? ctx.ids.next();
      const did = account?.did ?? input.docHint.did;
      if (did !== input.docHint.did) {
        return err(appError('VALIDATION_FAILED'));
      }

      const kitId = ctx.ids.next();
      let supersededKitId: string | undefined;

      // Supersede any existing active kit in the same transaction
      const previousActive = existingKits.find(k => k.data.status === 'active');
      if (previousActive) {
        supersededKitId = previousActive.id;
        const sup = repo.put(
          previousActive.id,
          { ...previousActive.data, status: 'superseded', updatedAt: nowIso },
          { expectedRevision: previousActive.revision },
        );
        if (!sup.ok) return sup;
      }

      // Sign recovery_kit_notice for the principal's other devices (no kit material)
      let kitNoticeCid: string;
      const devSigner = options.currentDeviceSigner?.();
      if (devSigner) {
        const notice = await signRecoveryKitNotice(did, devSigner.publicKey, devSigner.sign, {
          did,
          kitId,
          ...(supersededKitId ? { supersededKitId } : {}),
          createdAtClaim: nowIso,
        });
        kitNoticeCid = notice.cid;
      } else {
        kitNoticeCid = `sha256-${sha256Base64url(encoder.encode(jcs({ type: RECOVERY_KIT_NOTICE_TYPE, did, kitId, createdAtClaim: nowIso })))}`;
      }

      const saved = repo.put(
        kitId,
        {
          accountId,
          did,
          role: 'kit',
          kdf: input.kdf,
          cipher: input.cipher,
          encryptedAccountKey: input.encryptedAccountKey,
          verifierPublicKey: input.verifierPublicKey,
          blobChecksum: input.blobChecksum,
          docHint: input.docHint,
          status: 'active',
          kitNoticeCid,
          lastVerifiedAt: nowIso,
          ...(input.backupLabel ? { backupLabel: input.backupLabel } : {}),
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        { expectedRevision: 0 },
      );
      if (!saved.ok) return saved;

      ctx.emit(recoveryKitCreatedEvent, {
        aggregate: { type: 'identity.recovery_kit', id: kitId },
        revision: saved.value.revision,
        payload: {
          accountId,
          did,
          kitId,
          ...(supersededKitId ? { supersededKitId } : {}),
          createdAt: nowIso,
          origin: 'this_device',
        },
      });

      return ok({
        kitId,
        revision: saved.value.revision,
        ...(supersededKitId ? { supersededKitId } : {}),
        kitNoticeCid,
        printSheet: {
          grid: { rows: 4, columns: 6 },
          qrCore: core,
          blobChecksum: input.blobChecksum,
        },
      });
    },
  });

  const verifyKit = defineCommand({
    name: 'identity.recovery.verify_kit',
    module: RECOVERY_MODULE,
    capability: 'identity.recovery_kit.verify',
    idempotent: true,
    surface: 'vault',
    auth: 'required',
    input: z.strictObject({
      kitId: uuidv7String(),
      words: z.union([z.array(z.string().min(1).max(32)).length(24), z.string().min(1).max(1024)]),
      kitFileChecksum: z.string().regex(HEX_64_RE),
    }),
    async handler(ctx, input) {
      const rateOk = backoff.check();
      if (!rateOk.ok) return rateOk;

      const repo = ctx.tx.repo(recoveryKitRepo);
      const rec = repo.get(input.kitId);
      if (!rec || rec.data.role !== 'kit' || !rec.data.kdf || !rec.data.cipher || !rec.data.encryptedAccountKey || !rec.data.verifierPublicKey || !rec.data.docHint || !rec.data.blobChecksum) {
        return err(appError('NOT_FOUND'));
      }

      const wordsOk = validateRecoveryWords(input.words);
      if (!wordsOk.ok) {
        backoff.failed();
        return wordsOk;
      }
      wordsOk.value.fill(0);

      if (input.kitFileChecksum !== rec.data.blobChecksum) {
        backoff.failed();
        return err(recoveryErrors.make('IDENTITY_KIT_CORRUPT'));
      }

      const core: RecoveryKitCore = {
        kdf: rec.data.kdf,
        cipher: rec.data.cipher,
        encryptedAccountKey: rec.data.encryptedAccountKey,
        verifierPublicKey: rec.data.verifierPublicKey,
        docHint: rec.data.docHint,
      };
      const decrypted = await decryptFn(core, input.kitFileChecksum, input.words);
      if (!decrypted.ok) {
        backoff.failed();
        return decrypted;
      }
      decrypted.value.fill(0);
      backoff.succeeded();

      const nowIso = ctx.clock.iso();
      const saved = repo.put(
        rec.id,
        { ...rec.data, lastVerifiedAt: nowIso, updatedAt: nowIso },
        { expectedRevision: rec.revision },
      );
      if (!saved.ok) return saved;

      return ok({ kitId: rec.id, verifiedAt: nowIso });
    },
  });

  const beginRecovery = defineCommand({
    name: 'identity.recovery.begin',
    module: RECOVERY_MODULE,
    capability: 'identity.recovery_kit.begin',
    idempotent: true,
    surface: 'vault',
    auth: 'public',
    deliveryEligible: true,
    input: z.strictObject({
      kitFile: z.strictObject({ core: kitCoreSchema, blobChecksum: z.string().regex(HEX_64_RE), latestDoc: z.unknown().optional() }).optional(),
      kitQr: z.strictObject({ core: kitCoreSchema, blobChecksum: z.string().regex(HEX_64_RE) }).optional(),
      words: z.union([z.array(z.string().min(1).max(32)).length(24), z.string().min(1).max(1024)]),
      newDevicePublicKey: z.string().regex(B64_32_RE),
      possessionSig: z.string().regex(B64_64_RE),
      linkNonce: z.string().min(1).max(256).optional(),
      newDeviceLabel: boundedString({ min: 1, max: 40 }),
      revokeOthers: z.boolean(),
      latestDoc: z.unknown().optional(),
      allowUnknownDeviceList: z.boolean().optional(),
    }),
    async handler(ctx, input) {
      const rateOk = backoff.check();
      if (!rateOk.ok) return rateOk;

      const source = input.kitFile ?? input.kitQr;
      if (!source) return err(appError('VALIDATION_FAILED'));

      // Check existing recovery state (V05)
      const repo = ctx.tx.repo(recoveryKitRepo);
      const existingKits = listAll(repo).filter(k => k.data.role === 'kit');
      const existingPending = existingKits.find(
        k => k.data.status === 'recovery_pending' || k.data.status === 'contested',
      );
      if (existingPending) {
        // Idempotent replay keyed by (kitId, newDevicePublicKey)
        if (existingPending.data.newDevicePublicKey === input.newDevicePublicKey && existingPending.data.pendingDeviceKeyId && existingPending.data.noticeStatementCid) {
          return ok({
            kitId: existingPending.id,
            newDeviceKeyId: existingPending.data.pendingDeviceKeyId,
            mode: existingPending.data.mode ?? 'full',
            ...(existingPending.data.revokeOthersNotBefore ? { revokeOthersNotBefore: existingPending.data.revokeOthersNotBefore } : {}),
            noticeStatementCid: existingPending.data.noticeStatementCid,
          });
        }
        return err(appError('CONFLICT_STATE'));
      }

      // V03 + V01 + V04: validate 24 words, KDF/cipher params, checksum, and decrypt root seed
      const decrypted = await decryptFn(source.core, source.blobChecksum, input.words);
      if (!decrypted.ok) {
        backoff.failed();
        return decrypted;
      }
      const rootSeed = decrypted.value;
      try {
        backoff.succeeded();
        const rootPub = ed25519GetPublicKey(rootSeed);
        const did = didFromPublicKey(rootPub);
        if (did !== source.core.docHint.did) {
          return err(recoveryErrors.make('IDENTITY_KIT_CORRUPT'));
        }

        const nowMs = ctx.clock.now();
        const nowIso = ctx.clock.iso();

        // V08: obtain & verify latest identity document
        let verifiedDoc: PortableIdentityEnvelope | undefined;
        const candidateDoc = input.latestDoc ?? input.kitFile?.latestDoc;
        if (candidateDoc !== undefined) {
          const check = verifyPortableDoc(candidateDoc, { now: nowIso });
          if (check.ok && check.value.author === did) {
            verifiedDoc = check.value;
          }
        }
        if (!verifiedDoc && options.portablePort?.fetchLatestDocument) {
          const fetched = await options.portablePort.fetchLatestDocument(did, source.core.docHint.relays);
          if (fetched) {
            const check = verifyPortableDoc(fetched, { now: nowIso });
            if (check.ok && check.value.author === did) {
              verifiedDoc = check.value;
            }
          }
        }

        let mode: 'full' | 'device_list_unknown';
        if (verifiedDoc) {
          mode = 'full';
        } else if (input.allowUnknownDeviceList && !input.revokeOthers) {
          mode = 'device_list_unknown';
        } else {
          return err(appError('DEPENDENCY_UNAVAILABLE'));
        }

        const linkNonce = input.linkNonce ?? source.blobChecksum.slice(0, 22);
        const regResult = await registerKeyPort.registerRecoveredKey(ctx, {
          accountSeed: rootSeed,
          newDevicePublicKey: input.newDevicePublicKey,
          possessionSig: input.possessionSig,
          linkNonce,
          label: input.newDeviceLabel,
          ...(verifiedDoc
            ? {
                verifiedLatestDoc: {
                  did: verifiedDoc.author,
                  pseudonym: verifiedDoc.payload.pseudonym,
                  deviceKeys: verifiedDoc.payload.deviceKeys,
                },
              }
            : {}),
        });
        if (!regResult.ok) return regResult;

        const plannedRevocations =
          mode === 'full' && input.revokeOthers
            ? [...regResult.value.knownOtherActiveKeys]
            : [];
        const revokeOthersNotBefore =
          plannedRevocations.length > 0 || input.revokeOthers
            ? new Date(nowMs + 72 * 3_600_000).toISOString()
            : undefined;

        const rootSigner: StatementSigner = {
          principal: did,
          sign: async bytes => ed25519Sign(bytes, rootSeed),
          lock() {},
        };
        const notice = await signRecoveryNotice(rootSigner, {
          did,
          newDevicePublicKey: input.newDevicePublicKey,
          notBeforeClaim: revokeOthersNotBefore ?? nowIso,
          issuedAt: nowIso,
        });

        // Queue recovery notice to consented relays
        for (const relayId of source.core.docHint.relays) {
          const granted = options.consent ? await options.consent.isGranted('federation_publish', relayId) : true;
          if (granted) {
            ctx.tx.sync.enqueue(relayId, { ...notice, type: 'classrup.identity.recovery_notice/v1' });
          }
        }

        const activeKit = existingKits.find(k => k.data.status === 'active');
        const kitId = activeKit?.id ?? ctx.ids.next();
        const savedKit = repo.put(
          kitId,
          {
            accountId: regResult.value.accountId,
            did,
            role: 'kit',
            kdf: source.core.kdf,
            cipher: source.core.cipher,
            encryptedAccountKey: source.core.encryptedAccountKey,
            verifierPublicKey: source.core.verifierPublicKey,
            blobChecksum: computeKitCoreChecksum(source.core),
            docHint: source.core.docHint,
            status: 'recovery_pending',
            mode,
            ...(verifiedDoc ? { latestDocCid: verifiedDoc.cid } : {}),
            pendingDeviceKeyId: regResult.value.deviceKeyId,
            pendingDeviceLabel: input.newDeviceLabel,
            newDevicePublicKey: input.newDevicePublicKey,
            requestedAt: nowIso,
            revokeOthersRequested: mode === 'full' && input.revokeOthers,
            plannedRevocations,
            ...(revokeOthersNotBefore ? { revokeOthersNotBefore } : {}),
            noticeStatementCid: notice.cid,
            disputeCids: [],
            createdAt: activeKit?.data.createdAt ?? nowIso,
            updatedAt: nowIso,
          },
          { expectedRevision: activeKit?.revision ?? 0 },
        );
        if (!savedKit.ok) return savedKit;

        ctx.emit(recoveryRequestedEvent, {
          aggregate: { type: 'identity.recovery_kit', id: kitId },
          revision: savedKit.value.revision,
          payload: {
            accountId: regResult.value.accountId,
            did,
            kitId,
            newDevicePublicKey: input.newDevicePublicKey,
            noticeCid: notice.cid,
            ...(revokeOthersNotBefore ? { revokeOthersNotBefore } : {}),
            requestedAt: nowIso,
            origin: 'own',
          },
        });

        return ok({
          kitId,
          newDeviceKeyId: regResult.value.deviceKeyId,
          mode,
          ...(verifiedDoc ? { latestDocSeq: verifiedDoc.seq } : {}),
          ...(revokeOthersNotBefore ? { revokeOthersNotBefore } : {}),
          noticeStatementCid: notice.cid,
        });
      } finally {
        rootSeed.fill(0);
      }
    },
  });

  const completeRecovery = defineCommand({
    name: 'identity.recovery.complete',
    module: RECOVERY_MODULE,
    capability: 'identity.recovery_kit.complete',
    idempotent: true,
    surface: 'vault',
    auth: 'required',
    deliveryEligible: true,
    input: z.strictObject({
      kitId: uuidv7String(),
      expectedRevision: z.int().min(1),
    }),
    async handler(ctx, input) {
      const repo = ctx.tx.repo(recoveryKitRepo);
      const rec = repo.get(input.kitId);
      if (!rec || rec.data.role !== 'kit') return err(appError('NOT_FOUND'));
      if (rec.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: rec.revision } }));
      }
      if (rec.data.status !== 'recovery_pending' && rec.data.status !== 'contested') {
        return err(appError('CONFLICT_STATE'));
      }

      const contested = rec.data.status === 'contested';
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();

      // V06: Enforce 72h wait (or 7d when contested) if revoking others
      if (rec.data.revokeOthersRequested && rec.data.requestedAt) {
        if (rec.data.mode === 'device_list_unknown') {
          return err(appError('DEPENDENCY_UNAVAILABLE'));
        }
        const canComplete = assertCanCompleteRecovery(rec.data.requestedAt, nowMs, contested);
        if (!canComplete.ok) return canComplete;
      }

      let revokedDeviceKeyIds: readonly string[] = [];
      let statementCids: readonly string[] = [];
      const planned = rec.data.plannedRevocations ?? [];

      if (rec.data.revokeOthersRequested && planned.length > 0 && options.revokeDeviceKeys && rec.data.noticeStatementCid) {
        const revoked = await options.revokeDeviceKeys(ctx, {
          did: rec.data.did,
          publicKeys: planned,
          noticeCid: rec.data.noticeStatementCid,
          disputeCids: rec.data.disputeCids ?? [],
        });
        if (!revoked.ok) return revoked;
        revokedDeviceKeyIds = revoked.value.revokedDeviceKeyIds;
        statementCids = revoked.value.statementCids;
      }

      const saved = repo.put(
        rec.id,
        {
          ...rec.data,
          status: 'used',
          usedAt: nowIso,
          updatedAt: nowIso,
        },
        { expectedRevision: input.expectedRevision },
      );
      if (!saved.ok) return saved;

      ctx.emit(recoveryCompletedEvent, {
        aggregate: { type: 'identity.recovery_kit', id: rec.id },
        revision: saved.value.revision,
        payload: {
          accountId: rec.data.accountId,
          did: rec.data.did,
          kitId: rec.id,
          newDeviceKeyId: rec.data.pendingDeviceKeyId ?? rec.id,
          revokedDeviceKeyIds: [...revokedDeviceKeyIds],
          contested,
          completedAt: nowIso,
        },
      });

      return ok({
        kitId: rec.id,
        revision: saved.value.revision,
        revokedDeviceKeyIds: [...revokedDeviceKeyIds],
        statementCids: [...statementCids],
        contested,
      });
    },
  });

  const cancelRecovery = defineCommand({
    name: 'identity.recovery.cancel',
    module: RECOVERY_MODULE,
    capability: 'identity.recovery_kit.cancel',
    idempotent: true,
    surface: 'vault',
    auth: 'required',
    input: z.strictObject({
      kitId: uuidv7String(),
      expectedRevision: z.int().min(1),
    }),
    handler(ctx, input) {
      const repo = ctx.tx.repo(recoveryKitRepo);
      const rec = repo.get(input.kitId);
      if (!rec || rec.data.role !== 'kit') return err(appError('NOT_FOUND'));
      if (rec.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: rec.revision } }));
      }
      if (rec.data.status !== 'recovery_pending' && rec.data.status !== 'contested') {
        return err(appError('CONFLICT_STATE'));
      }

      const keptDeviceKeyId = rec.data.pendingDeviceKeyId ?? rec.id;
      const nowIso = ctx.clock.iso();
      const saved = repo.put(
        rec.id,
        {
          ...rec.data,
          status: 'active',
          revokeOthersRequested: false,
          plannedRevocations: [],
          updatedAt: nowIso,
        },
        { expectedRevision: input.expectedRevision },
      );
      if (!saved.ok) return saved;

      ctx.emit(recoveryCancelledEvent, {
        aggregate: { type: 'identity.recovery_kit', id: rec.id },
        revision: saved.value.revision,
        payload: {
          accountId: rec.data.accountId,
          did: rec.data.did,
          kitId: rec.id,
          keptDeviceKeyId,
          reason: 'user_cancelled',
        },
      });

      return ok({
        kitId: rec.id,
        revision: saved.value.revision,
        keptDeviceKeyId,
      });
    },
  });

  const receiveNotice = defineCommand({
    name: 'identity.recovery.receive_notice',
    module: RECOVERY_MODULE,
    capability: 'identity.recovery_kit.receive_notice',
    idempotent: true,
    surface: 'vault',
    auth: 'required',
    input: z.strictObject({
      statement: recoveryNoticeSchema,
      provenance: z.strictObject({
        originRelay: z.string().max(255).optional(),
        receivedAt: timestamp(),
      }),
    }),
    async handler(ctx, input): Promise<Result<{
      readonly did: string;
      readonly noticeCid: string;
      readonly status: 'recorded' | 'observed' | 'quarantined';
      readonly firstSeenAt: string;
    }, AppError>> {
      const verified = await verifyRecoveryNotice(input.statement);
      if (!verified.ok) return verified;
      const notice: RecoveryNoticeStatement = verified.value;
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();

      const repo = ctx.tx.repo(recoveryKitRepo);
      const existing = repo.query({ where: { noticeCid: notice.cid }, limit: 5 });
      if (existing.ok && existing.value.items.length > 0) {
        const hit = existing.value.items[0]!;
        return ok({
          did: notice.payload.did,
          noticeCid: notice.cid,
          status: hit.data.role === 'observed' ? ('observed' as const) : ('recorded' as const),
          firstSeenAt: hit.data.observed?.firstSeenAt ?? hit.data.createdAt,
        });
      }

      // V10: at most 1 recovery notice per DID per 24 hours; extra ones quarantined
      const prevTime = lastNoticeByDid.get(notice.payload.did);
      if (prevTime !== undefined && nowMs - prevTime < NOTICE_RATE_WINDOW_MS) {
        return ok({
          did: notice.payload.did,
          noticeCid: notice.cid,
          status: 'quarantined' as const,
          firstSeenAt: nowIso,
        });
      }
      lastNoticeByDid.set(notice.payload.did, nowMs);

      // Always notify F07.S02.M01 so receiver's own 72h wait starts at first sight
      options.portablePort?.recordRecoveryNotice({
        did: notice.payload.did,
        noticeCid: notice.cid,
        newDevicePublicKey: notice.payload.newDevicePublicKey,
        notBeforeClaim: notice.payload.notBeforeClaim,
        firstSeenAt: nowIso,
      });

      const own = options.localAccount?.();
      const isOwnDid = own !== undefined && own.did === notice.payload.did;
      const recordId = ctx.ids.next();
      const saved = repo.put(
        recordId,
        {
          accountId: own?.accountId ?? recordId,
          did: notice.payload.did,
          role: 'observed',
          status: 'received',
          observed: {
            noticeCid: notice.cid,
            newDevicePublicKey: notice.payload.newDevicePublicKey,
            notBeforeClaim: notice.payload.notBeforeClaim,
            firstSeenAt: nowIso,
          },
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        { expectedRevision: 0 },
      );
      if (!saved.ok) return saved;

      if (isOwnDid) {
        ctx.emit(recoveryRequestedEvent, {
          aggregate: { type: 'identity.recovery_kit', id: recordId },
          revision: saved.value.revision,
          federated: { author: notice.author, sig: notice.sig },
          payload: {
            accountId: own.accountId,
            did: notice.payload.did,
            newDevicePublicKey: notice.payload.newDevicePublicKey,
            noticeCid: notice.cid,
            revokeOthersNotBefore: notice.payload.notBeforeClaim,
            requestedAt: notice.payload.issuedAt,
            origin: 'observed',
          },
        });
      }

      return ok({
        did: notice.payload.did,
        noticeCid: notice.cid,
        status: isOwnDid ? ('observed' as const) : ('recorded' as const),
        firstSeenAt: nowIso,
      });
    },
  });

  const disputeRecovery = defineCommand({
    name: 'identity.recovery.dispute',
    module: RECOVERY_MODULE,
    capability: 'identity.recovery_kit.dispute',
    idempotent: true,
    surface: 'vault',
    auth: 'required',
    deliveryEligible: true,
    input: z.strictObject({
      noticeCid: z.string().regex(CID_RE),
      reason: z.enum(['not_me', 'lost_device_found']).optional(),
    }),
    async handler(ctx, input) {
      const repo = ctx.tx.repo(recoveryKitRepo);
      const found = repo.query({ where: { noticeCid: input.noticeCid }, limit: 10 });
      if (!found.ok) return found;
      const obs = found.value.items.find(r => r.data.role === 'observed' && r.data.observed?.noticeCid === input.noticeCid);
      if (!obs || !obs.data.observed) return err(appError('NOT_FOUND'));

      if (obs.data.status === 'disputed' && obs.data.observed.disputeCid) {
        return ok({
          noticeCid: input.noticeCid,
          disputeCid: obs.data.observed.disputeCid,
          syncState: 'local_committed' as const,
        });
      }
      if (obs.data.status !== 'received') return err(appError('CONFLICT_STATE'));

      const devSigner = options.currentDeviceSigner?.();
      if (!devSigner) return err(appError('FORBIDDEN'));

      const nowIso = ctx.clock.iso();
      const signer: StatementSigner = {
        principal: devSigner.did,
        sign: async bytes => devSigner.sign(bytes),
        lock() {},
      };
      const dispute = await signRecoveryDispute(signer, {
        did: obs.data.did,
        noticeCid: input.noticeCid,
        signerDid: devSigner.did,
        reason: input.reason ?? 'not_me',
        issuedAt: nowIso,
      });

      options.portablePort?.recordRecoveryDispute({
        did: obs.data.did,
        disputeCid: dispute.cid,
        signerKey: devSigner.publicKey,
        noticeCid: input.noticeCid,
      });

      const saved = repo.put(
        obs.id,
        {
          ...obs.data,
          status: 'disputed',
          observed: {
            ...obs.data.observed,
            disputeCid: dispute.cid,
            decidedAt: nowIso,
          },
          updatedAt: nowIso,
        },
        { expectedRevision: obs.revision },
      );
      if (!saved.ok) return saved;

      return ok({
        noticeCid: input.noticeCid,
        disputeCid: dispute.cid,
        syncState: 'local_committed' as const,
      });
    },
  });

  const acknowledgeRecovery = defineCommand({
    name: 'identity.recovery.acknowledge',
    module: RECOVERY_MODULE,
    capability: 'identity.recovery_kit.acknowledge',
    idempotent: true,
    surface: 'vault',
    auth: 'required',
    input: z.strictObject({
      noticeCid: z.string().regex(CID_RE),
    }),
    handler(ctx, input) {
      const repo = ctx.tx.repo(recoveryKitRepo);
      const found = repo.query({ where: { noticeCid: input.noticeCid }, limit: 10 });
      if (!found.ok) return found;
      const obs = found.value.items.find(r => r.data.role === 'observed' && r.data.observed?.noticeCid === input.noticeCid);
      if (!obs || !obs.data.observed) return err(appError('NOT_FOUND'));
      if (obs.data.status === 'accepted') {
        return ok({ noticeCid: input.noticeCid, status: 'accepted' as const });
      }
      if (obs.data.status !== 'received') return err(appError('CONFLICT_STATE'));

      const nowIso = ctx.clock.iso();
      const saved = repo.put(
        obs.id,
        {
          ...obs.data,
          status: 'accepted',
          observed: { ...obs.data.observed, decidedAt: nowIso },
          updatedAt: nowIso,
        },
        { expectedRevision: obs.revision },
      );
      if (!saved.ok) return saved;
      return ok({ noticeCid: input.noticeCid, status: 'accepted' as const });
    },
  });

  const receiveKitNotice = defineCommand({
    name: 'identity.recovery.receive_kit_notice',
    module: RECOVERY_MODULE,
    capability: 'identity.recovery_kit.receive_kit_notice',
    idempotent: true,
    surface: 'vault',
    auth: 'required',
    input: z.strictObject({
      statement: recoveryKitNoticeSchema,
      provenance: z.strictObject({
        originRelay: z.string().max(255).optional(),
        receivedAt: timestamp(),
      }),
    }),
    async handler(ctx, input) {
      const own = options.localAccount?.();
      const verified = verifyRecoveryKitNotice(input.statement, own?.did);
      if (!verified.ok) return verified;
      const stmt = verified.value;
      const nowIso = ctx.clock.iso();

      // V12: signerKey must be another device key not revoked at receipt
      if (options.portablePort?.isDeviceKeyActive) {
        const active = await options.portablePort.isDeviceKeyActive(stmt.payload.did, stmt.ext.signerKey, nowIso);
        if (!active) {
          return err(recoveryErrors.make('IDENTITY_RECOVERY_STATEMENT_INVALID'));
        }
      }

      const repo = ctx.tx.repo(recoveryKitRepo);
      const dup = repo.query({ where: { noticeCid: stmt.cid }, limit: 5 });
      if (dup.ok && dup.value.items.length > 0) {
        const hit = dup.value.items[0]!;
        return ok({
          did: stmt.payload.did,
          kitId: stmt.payload.kitId,
          status: 'recorded' as const,
          firstSeenAt: hit.data.observedKit?.firstSeenAt ?? hit.data.createdAt,
        });
      }

      const recordId = ctx.ids.next();
      const accountId = own?.accountId ?? recordId;
      const saved = repo.put(
        recordId,
        {
          accountId,
          did: stmt.payload.did,
          role: 'kit_observed',
          status: 'recorded',
          observedKit: {
            kitNoticeCid: stmt.cid,
            kitId: stmt.payload.kitId,
            ...(stmt.payload.supersededKitId ? { supersededKitId: stmt.payload.supersededKitId } : {}),
            createdAtClaim: stmt.payload.createdAtClaim,
            signerKey: stmt.ext.signerKey,
            firstSeenAt: nowIso,
          },
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        { expectedRevision: 0 },
      );
      if (!saved.ok) return saved;

      ctx.emit(recoveryKitCreatedEvent, {
        aggregate: { type: 'identity.recovery_kit', id: recordId },
        revision: saved.value.revision,
        federated: { author: stmt.author, sig: stmt.sig },
        payload: {
          accountId,
          did: stmt.payload.did,
          kitId: stmt.payload.kitId,
          ...(stmt.payload.supersededKitId ? { supersededKitId: stmt.payload.supersededKitId } : {}),
          createdAt: stmt.payload.createdAtClaim,
          origin: 'other_device',
        },
      });

      return ok({
        did: stmt.payload.did,
        kitId: stmt.payload.kitId,
        status: 'recorded' as const,
        firstSeenAt: nowIso,
      });
    },
  });

  const receiveDispute = defineCommand({
    name: 'identity.recovery.receive_dispute',
    module: RECOVERY_MODULE,
    capability: 'identity.recovery_kit.receive_dispute',
    idempotent: true,
    surface: 'vault',
    auth: 'required',
    input: z.strictObject({
      statement: recoveryDisputeSchema,
      provenance: z.strictObject({
        originRelay: z.string().max(255).optional(),
        receivedAt: timestamp(),
      }),
    }),
    async handler(ctx, input): Promise<Result<{
      readonly did: string;
      readonly disputeCid: string;
      readonly effect: 'kit_contested' | 'did_contested' | 'quarantined';
    }, AppError>> {
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const repo = ctx.tx.repo(recoveryKitRepo);

      const kitsForDid = repo.query({ where: { did: input.statement.payload.did }, limit: 50 });
      const kitRec = kitsForDid.ok
        ? kitsForDid.value.items.find(
            k =>
              k.data.role === 'kit' &&
              (k.data.status === 'recovery_pending' || k.data.status === 'contested' || k.data.status === 'used') &&
              k.data.noticeStatementCid === input.statement.payload.noticeCid,
          )
        : undefined;

      const newDeviceDid = kitRec?.data.newDevicePublicKey
        ? didFromPublicKey(decodeBase64url(kitRec.data.newDevicePublicKey, 32))
        : '';

      const activeDeviceDids = options.portablePort?.activeDeviceDidsFor
        ? await options.portablePort.activeDeviceDidsFor(input.statement.payload.did)
        : new Set([input.statement.author]);

      const verified = await verifyRecoveryDispute(input.statement, {
        activeDeviceDids,
        newDeviceDid,
        expectedDid: input.statement.payload.did,
      });
      if (!verified.ok) return verified;
      const dispute: RecoveryDisputeStatement = verified.value;

      // V10: 1 dispute per signing key per 24 hours; extra ones quarantined
      const lastDisputeMs = lastDisputeBySigner.get(dispute.author);
      if (lastDisputeMs !== undefined && nowMs - lastDisputeMs < NOTICE_RATE_WINDOW_MS) {
        return ok({
          did: dispute.payload.did,
          disputeCid: dispute.cid,
          effect: 'quarantined' as const,
        });
      }
      lastDisputeBySigner.set(dispute.author, nowMs);

      if (kitRec) {
        const existingCids = kitRec.data.disputeCids ?? [];
        const nextCids = existingCids.includes(dispute.cid) || existingCids.length >= 8
          ? existingCids
          : [...existingCids, dispute.cid];

        if (kitRec.data.status === 'recovery_pending' || kitRec.data.status === 'contested') {
          const requestedMs = kitRec.data.requestedAt ? Date.parse(kitRec.data.requestedAt) : nowMs;
          const extendedNotBefore = new Date(requestedMs + 7 * 86_400_000).toISOString();
          const saved = repo.put(
            kitRec.id,
            {
              ...kitRec.data,
              status: 'contested',
              contestedAt: kitRec.data.contestedAt ?? nowIso,
              revokeOthersNotBefore: extendedNotBefore,
              disputeCids: nextCids,
              updatedAt: nowIso,
            },
            { expectedRevision: kitRec.revision },
          );
          if (!saved.ok) return saved;
        } else {
          // Arrived after completion: keep used, store dispute as evidence
          const saved = repo.put(
            kitRec.id,
            { ...kitRec.data, disputeCids: nextCids, updatedAt: nowIso },
            { expectedRevision: kitRec.revision },
          );
          if (!saved.ok) return saved;
        }
        return ok({
          did: dispute.payload.did,
          disputeCid: dispute.cid,
          effect: 'kit_contested' as const,
        });
      }

      // Peer vault: pass dispute to F07.S02.M01 so DID shows as contested
      const authorKeyB64 = encodeBase64url(publicKeyFromDid(dispute.author));
      options.portablePort?.recordRecoveryDispute({
        did: dispute.payload.did,
        disputeCid: dispute.cid,
        signerKey: authorKeyB64,
        noticeCid: dispute.payload.noticeCid,
      });

      return ok({
        did: dispute.payload.did,
        disputeCid: dispute.cid,
        effect: 'did_contested' as const,
      });
    },
  });

  const getRecoveryStatus = defineQuery({
    name: 'identity.recovery.get_status',
    module: RECOVERY_MODULE,
    capability: 'identity.recovery_kit.read_own',
    surface: 'vault',
    auth: 'required',
    input: z.strictObject({
      includeHistory: z.boolean().optional(),
    }),
    handler(ctx, _input) {
      const all = listAll(ctx.tx.repo(recoveryKitRepo));
      if (all.length === 0) return err(appError('NOT_FOUND'));

      const activeKit =
        all.find(k => k.data.role === 'kit' && (k.data.status === 'recovery_pending' || k.data.status === 'contested')) ??
        all.find(k => k.data.role === 'kit' && k.data.status === 'active') ??
        all.find(k => k.data.role === 'kit');

      const observed = all
        .filter(k => k.data.role === 'observed' && k.data.observed !== undefined)
        .map(k => ({
          noticeCid: k.data.observed!.noticeCid,
          firstSeenAt: k.data.observed!.firstSeenAt,
          status: k.data.status,
        }));

      const nowMs = ctx.clock.now();
      const lastVerifiedAt = activeKit?.data.lastVerifiedAt;
      const verifyDue =
        activeKit !== undefined &&
        (lastVerifiedAt === undefined || nowMs - Date.parse(lastVerifiedAt) >= VERIFY_REMINDER_MS);

      // Strip encrypted blob from query output per spec: "kit?: RecoveryKit (without blob)"
      let kitView: Record<string, unknown> | undefined;
      if (activeKit) {
        const { encryptedAccountKey: _blob, ...meta } = activeKit.data;
        kitView = { id: activeKit.id, revision: activeKit.revision, ...meta };
      }

      const pending =
        activeKit && (activeKit.data.status === 'recovery_pending' || activeKit.data.status === 'contested') && activeKit.data.requestedAt
          ? {
              requestedAt: activeKit.data.requestedAt,
              revokeOthersNotBefore: activeKit.data.revokeOthersNotBefore,
              newDeviceLabel: activeKit.data.pendingDeviceLabel ?? '',
              mode: activeKit.data.mode ?? 'full',
              contested: activeKit.data.status === 'contested',
            }
          : undefined;

      return ok({
        ...(kitView ? { kit: kitView } : {}),
        ...(pending ? { pending } : {}),
        ...(observed.length > 0 ? { observed } : {}),
        ...(lastVerifiedAt ? { lastVerifiedAt } : {}),
        verifyDue,
      });
    },
  });

  function recoveryKitStatusPort(txProvider: () => ReadScope): RecoveryKitStatusPort {
    return {
      hasVerifiedKit: () => hasVerifiedRecoveryKit(txProvider()),
    };
  }

  return {
    createKit,
    verifyKit,
    beginRecovery,
    completeRecovery,
    cancelRecovery,
    receiveNotice,
    disputeRecovery,
    acknowledgeRecovery,
    receiveKitNotice,
    receiveDispute,
    getRecoveryStatus,
    recoveryKitStatusPort,
    all: [
      createKit,
      verifyKit,
      beginRecovery,
      completeRecovery,
      cancelRecovery,
      receiveNotice,
      disputeRecovery,
      acknowledgeRecovery,
      receiveKitNotice,
      receiveDispute,
      getRecoveryStatus,
    ] as const,
  };
}
