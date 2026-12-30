// Core service for F16.S02.M02 (PS-129) Key Registry & Revocation.
// 100% isomorphic: zero node: imports. Enforces permanent revocation set, F07 delegation,
// freshness classification, monotonic signed revocation list heads, and strict Ed25519 via ../primitives.ts.
import {
  appError,
  createSystemClock,
  createUuidV7Generator,
  err,
  ok,
  toIso,
  type Actor,
  type AppError,
  type Clock,
  type Logger,
  type MetricsRegistry,
  type ReadScope,
  type Result,
  type WriteScope,
} from '@classrup/kernel';
import {
  canonicalizeBytes,
  decodeBase64url,
  ed25519Sign,
  encodeBase64url,
  publicKeyFromDid,
} from '../primitives.ts';
import {
  securitySignatureErrors,
  sign as signEnvelope,
  verify as verifyEnvelope,
  type FreshnessClass,
  type KeyHandle,
  type SecurityEnvelope,
} from '../signatures/index.ts';
import { securityKeyManagementErrors } from './errors.ts';
import {
  CID_PATTERN,
  DAILY_RELAY_KEY_REGISTER_LIMIT,
  DAILY_REVOCATION_RECORD_LIMIT_PER_SOURCE,
  DAY_MS,
  EFFECTIVE_FROM_MAX_BACKDATE_MS,
  EFFECTIVE_FROM_MAX_FUTURE_MS,
  FRESHNESS_FRESH_MAX_AGE_MS,
  FRESHNESS_STALE_MAX_AGE_MS,
  HIGH_STAKES_MIN_SOURCES,
  KEY_REVOCATION_SCHEMA_ID,
  LIST_HEAD_MAX_NEXT_UPDATE_MS,
  MAX_ACTIVE_DEVICE_KEYS_PER_PRINCIPAL,
  MAX_ACTIVE_RELAY_OWNED_KEYS,
  MAX_FINAL_CIDS,
  MAX_LIST_ENTRIES_PER_CALL,
  MAX_REVOCATION_STATEMENT_BYTES,
  RELAY_OWNED_REVOCATION_REASONS,
  REVOCATION_LIST_CONTEXT,
  REVOCATION_PENDING_MS,
  buildKeyRevocationSigningBytes,
  computeContentId,
  computeKeyThumbprint,
  computeRevocationStatementCid,
  decodeAndValidatePublicKey,
  keyMgmtMetaRepo,
  keyRecordMachine,
  keyRecordRepo,
  keyRevocationStatementSchema,
  revocationListEntryRepo,
  revocationListHeadPayloadSchema,
  revocationListHeadRepo,
  revokedKeyRepo,
  verifyKeyRevocationStatementSignature,
  type ExternalKeyStatusPort,
  type GetKeyRecordInput,
  type GetKeyStatusInput,
  type IdentityRefreshPort,
  type IngestRevocationListInput,
  type KeyAlgorithm,
  type KeyGetResult,
  type KeyManagementMutationResult,
  type KeyManagementRelaySigner,
  type KeyPurpose,
  type KeyRecord,
  type KeyRecordStatus,
  type KeyRegisteredEventPayload,
  type KeyRevocationStatement,
  type KeyRevokedEventPayload,
  type KeyStatusResult,
  type ListOwnKeysInput,
  type ListRevocationsInput,
  type ListRevocationsResult,
  type PeerKeyPort,
  type PublicRevocationListItem,
  type RecordRevocationInput,
  type RegisterKeyRecordInput,
  type RevocationListEntry,
  type RevocationListHeadPayload,
  type RevocationReason,
  type RevokeKeyRecordInput,
  type StoredRevocationListHead,
} from './types.ts';

const TEXT_ENCODER = new TextEncoder();

export interface KeyManagementServiceOptions {
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly metrics?: MetricsRegistry;
  readonly nextId?: () => string;
  readonly relayId?: string;
  readonly relayDid?: string;
  readonly relaySigner?: KeyManagementRelaySigner;
  readonly keyStatusPort?: ExternalKeyStatusPort;
  readonly identityRefreshPort?: IdentityRefreshPort;
  readonly peerKeyPort?: PeerKeyPort;
  /** Optional peer/relay public key resolver for verifying list heads when PeerKeyPort is absent. */
  readonly resolveRelayPublicKey?: (relayId: string, kid: string) => Promise<Uint8Array | null> | Uint8Array | null;
}

export interface RegisterKeyOutput {
  readonly keyRecordId: string;
  readonly keyId: string;
  readonly status: 'active';
  readonly revision: number;
}

export interface RevokeKeyOutput {
  readonly keyRecordId: string;
  readonly revision: number;
  readonly revocationStatementCid: string;
  readonly listSeq: number;
}

export interface RecordRevocationOutput {
  readonly keyRecordId?: string;
  readonly applied: boolean;
  readonly inRevokedSet: boolean;
  readonly refreshHint: boolean;
  readonly effectiveFromClamped: boolean;
  readonly finalCidsRecorded: number;
}

export interface IngestRevocationListOutput {
  readonly accepted: boolean;
  readonly listSeq: number;
  readonly replayDetected: boolean;
  readonly applied: number;
  readonly refreshHints: number;
}

export interface KeyManagementService {
  register(
    tx: WriteScope,
    tenantId: string,
    actor: Actor,
    input: RegisterKeyRecordInput,
  ): Promise<Result<KeyManagementMutationResult<RegisterKeyOutput>, AppError>>;
  revoke(
    tx: WriteScope,
    tenantId: string,
    actor: Actor,
    input: RevokeKeyRecordInput,
  ): Promise<Result<KeyManagementMutationResult<RevokeKeyOutput>, AppError>>;
  recordRevocation(
    tx: WriteScope,
    tenantId: string,
    actor: Actor,
    input: RecordRevocationInput,
  ): Promise<Result<KeyManagementMutationResult<RecordRevocationOutput>, AppError>>;
  ingestList(
    tx: WriteScope,
    tenantId: string,
    actor: Actor,
    input: IngestRevocationListInput,
    options?: { readonly onReplay?: (write: (tx: WriteScope) => void) => void },
  ): Promise<Result<KeyManagementMutationResult<IngestRevocationListOutput>, AppError>>;
  getStatus(scope: ReadScope, input: GetKeyStatusInput): Promise<Result<KeyStatusResult, AppError>>;
  get(scope: ReadScope, input: GetKeyRecordInput): Result<KeyGetResult, AppError>;
  listRevocations(scope: ReadScope, input: ListRevocationsInput): Promise<Result<ListRevocationsResult, AppError>>;
  listOwn(scope: ReadScope, actor: Actor, input: ListOwnKeysInput): Result<{ readonly items: readonly KeyRecord[] }, AppError>;
  // Consumed event handlers (also wired via subscribers)
  onDeviceKeyAdded(
    tx: WriteScope,
    tenantId: string,
    payload: {
      readonly did: string;
      readonly publicKey: string;
      readonly notBefore?: string;
      readonly docSeq?: number;
      readonly docCid?: string;
    },
  ): Result<KeyManagementMutationResult<KeyRecord>, AppError>;
  onDeviceKeyRevoked(
    tx: WriteScope,
    tenantId: string,
    payload: {
      readonly did: string;
      readonly publicKey?: string;
      readonly keyId?: string;
      readonly reason: RevocationReason;
      readonly revokedAt?: string;
      readonly effectiveFrom?: string;
      readonly status?: 'revoked' | 'revocation_pending' | 'contested';
      readonly statementCid?: string;
      readonly finalCids?: readonly string[];
    },
  ): Result<KeyManagementMutationResult<KeyRecord | null>, AppError>;
  onPortableDocPublished(
    tx: WriteScope,
    tenantId: string,
    payload: {
      readonly did: string;
      readonly origin: 'own' | 'received' | 'relay_stored';
      readonly status?: 'active' | 'contested' | 'erased';
      readonly docSeq: number;
      readonly docCid: string;
      readonly sourceRelayId?: string;
      readonly issuedAt?: string;
      readonly addedKeys?: readonly { readonly publicKey: string; readonly algorithm?: string; readonly purpose?: string; readonly notBefore?: string }[];
      readonly revokedKeys?: readonly {
        readonly publicKey?: string;
        readonly keyId?: string;
        readonly reason?: RevocationReason;
        readonly revokesEffectiveAt?: string;
        readonly statementCid?: string;
        readonly finalCids?: readonly string[];
      }[];
    },
  ): Result<KeyManagementMutationResult<{ readonly updated: number }>, AppError>;
  onPeerAdded(
    tx: WriteScope,
    tenantId: string,
    payload: { readonly peerId: string; readonly publicKey?: string; readonly ownerPrincipal?: string },
  ): Promise<Result<KeyManagementMutationResult<KeyRecord>, AppError>>;
  onPeerRemoved(
    tx: WriteScope,
    tenantId: string,
    payload: { readonly peerId: string; readonly keyId?: string },
  ): Result<{ readonly expired: number }, AppError>;
  onRelayIdentityRotated(
    tx: WriteScope,
    tenantId: string,
    payload: {
      readonly relayId: string;
      readonly change: 'rotated' | 'revoked';
      readonly newKeyId?: string;
      readonly newPublicKey?: string;
      readonly retiredKeyId?: string;
      readonly revokedKeyId?: string;
      readonly revokedPublicKey?: string;
      readonly reason?: RevocationReason;
      readonly at: string;
      readonly statementCid?: string;
    },
  ): Result<KeyManagementMutationResult<{ readonly changed: boolean }>, AppError>;
  /** Evaluates notAfter expiry across active keys; revoked/expired records remain unchanged. */
  sweepExpiredKeys(tx: WriteScope): Result<{ readonly expiredCount: number }, AppError>;
  /** RET-EVIDENCE purge of aged KeyRecords that NEVER deletes permanent revoked-key set entries. */
  purgeAgedKeyRecords(tx: WriteScope, olderThanIso: string): Result<{ readonly purged: number }, AppError>;
  /** Export helper (T15) preserving permanent revoked set and resetting imported counterparty freshness. */
  exportKeyState(scope: ReadScope): Result<{
    readonly records: readonly KeyRecord[];
    readonly revokedKeys: readonly ReturnType<typeof revokedKeyRepo.schema.parse>[];
  }, AppError>;
  importKeyState(
    tx: WriteScope,
    tenantId: string,
    snapshot: {
      readonly records: readonly KeyRecord[];
      readonly revokedKeys: readonly ReturnType<typeof revokedKeyRepo.schema.parse>[];
    },
  ): Result<{ readonly importedRecords: number; readonly importedRevoked: number }, AppError>;
}

function hasRelayOperatorRole(actor: Actor): boolean {
  if (actor.kind === 'system') return true;
  if (actor.kind === 'anonymous') return false;
  return actor.roles.includes('relay_operator') || actor.roles.includes('admin');
}

function padSeq(seq: number): string {
  return String(seq).padStart(12, '0');
}

function clampEffectiveFrom(
  claimedEffectiveFrom: string | undefined,
  receiptAtMs: number,
  earliestEvidenceMs: number,
): Result<{ readonly effectiveFrom: string; readonly clamped: boolean }, AppError> {
  if (claimedEffectiveFrom === undefined) {
    return ok({ effectiveFrom: toIso(Math.min(earliestEvidenceMs, receiptAtMs)), clamped: false });
  }
  const claimedMs = Date.parse(claimedEffectiveFrom);
  if (!Number.isFinite(claimedMs)) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'effectiveFrom', code: 'INVALID_TIMESTAMP' }] }));
  }
  if (claimedMs > receiptAtMs + EFFECTIVE_FROM_MAX_FUTURE_MS) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'effectiveFrom', code: 'EFFECTIVE_FROM_TOO_FUTURE' }] }));
  }
  const floorMs = earliestEvidenceMs - EFFECTIVE_FROM_MAX_BACKDATE_MS;
  if (claimedMs < floorMs) {
    return ok({ effectiveFrom: toIso(floorMs), clamped: true });
  }
  if (claimedMs > receiptAtMs) {
    return ok({ effectiveFrom: toIso(receiptAtMs), clamped: false });
  }
  return ok({ effectiveFrom: toIso(claimedMs), clamped: false });
}

function validateFinalCids(
  reason: RevocationReason,
  finalCids: readonly string[] | undefined,
): Result<readonly string[] | undefined, AppError> {
  if (finalCids === undefined) return ok(undefined);
  if (reason !== 'account_deleted') {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'finalCids', code: 'FINAL_CIDS_ONLY_FOR_ACCOUNT_DELETED' }] }));
  }
  if (finalCids.length > MAX_FINAL_CIDS) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'finalCids', code: 'FINAL_CIDS_LIMIT_EXCEEDED' }] }));
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const cid of finalCids) {
    if (!CID_PATTERN.test(cid)) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'finalCids', code: 'INVALID_CID' }] }));
    }
    if (seen.has(cid)) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'finalCids', code: 'DUPLICATE_FINAL_CID' }] }));
    }
    seen.add(cid);
    out.push(cid);
  }
  return ok(out);
}

function collectAllKeyRecords(scope: ReadScope): Result<KeyRecord[], AppError> {
  const out: KeyRecord[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = scope.repo(keyRecordRepo).query({ cursor, limit: 500 });
    if (!page.ok) return page;
    for (const item of page.value.items) out.push(item.data);
    if (!page.value.nextCursor) break;
    cursor = page.value.nextCursor;
  }
  return ok(out);
}

function findKeyRecordByKeyId(scope: ReadScope, keyId: string): Result<{ readonly id: string; readonly revision: number; readonly data: KeyRecord } | undefined, AppError> {
  const page = scope.repo(keyRecordRepo).query({ where: { keyId }, limit: 10 });
  if (!page.ok) return page;
  // Prefer non-expired live record if multiple historical records exist.
  const active = page.value.items.find((r) => r.data.status !== 'expired');
  const first = active ?? page.value.items[0];
  return ok(first ? { id: first.id, revision: first.revision, data: first.data } : undefined);
}

function evaluateEffectiveStatus(record: KeyRecord, nowMs: number): KeyRecordStatus {
  if (record.status === 'revoked' || record.status === 'expired') return record.status;
  if (record.notAfter !== undefined) {
    const expMs = Date.parse(record.notAfter);
    if (Number.isFinite(expMs) && expMs <= nowMs) return 'expired';
  }
  if (record.status === 'revocation_pending' && record.pendingUntil !== undefined) {
    const pendingMs = Date.parse(record.pendingUntil);
    if (Number.isFinite(pendingMs) && pendingMs <= nowMs) return 'revoked';
  }
  return record.status;
}

function computeFreshness(
  scope: ReadScope,
  record: Pick<KeyRecord, 'relationship' | 'freshnessSources' | 'freshnessIssuedAt'>,
  nowMs: number,
  highStakes: boolean,
): {
  readonly freshnessIssuedAt?: string;
  readonly freshnessAgeMs: number;
  readonly independentSources: number;
  readonly freshnessClass: FreshnessClass;
} {
  if (record.relationship === 'own') {
    const issuedAt = record.freshnessIssuedAt ?? toIso(nowMs);
    return {
      freshnessIssuedAt: issuedAt,
      freshnessAgeMs: 0,
      independentSources: 1,
      freshnessClass: 'fresh',
    };
  }

  const uniqueSources = new Set<string>();
  let newestIssuedMs = record.freshnessIssuedAt ? Date.parse(record.freshnessIssuedAt) : Number.NaN;

  for (const src of record.freshnessSources) {
    if (!src) continue;
    uniqueSources.add(src);
    const head = scope.repo(revocationListHeadRepo).get(src);
    if (head) {
      const headIssuedMs = Date.parse(head.data.issuedAt);
      if (Number.isFinite(headIssuedMs) && (!Number.isFinite(newestIssuedMs) || headIssuedMs > newestIssuedMs)) {
        newestIssuedMs = headIssuedMs;
      }
    }
  }

  const independentSources = uniqueSources.size;
  if (!Number.isFinite(newestIssuedMs) || independentSources === 0) {
    return {
      freshnessAgeMs: 0,
      independentSources,
      freshnessClass: 'unknown',
    };
  }

  const freshnessAgeMs = Math.max(0, nowMs - newestIssuedMs);
  let freshnessClass: FreshnessClass;
  if (freshnessAgeMs > FRESHNESS_STALE_MAX_AGE_MS) {
    freshnessClass = 'unknown';
  } else if (freshnessAgeMs > FRESHNESS_FRESH_MAX_AGE_MS) {
    freshnessClass = 'stale';
  } else if (highStakes && independentSources < HIGH_STAKES_MIN_SOURCES) {
    freshnessClass = 'stale';
  } else {
    freshnessClass = 'fresh';
  }

  return {
    freshnessIssuedAt: toIso(newestIssuedMs),
    freshnessAgeMs,
    independentSources,
    freshnessClass,
  };
}

export function createKeyManagementService(options: KeyManagementServiceOptions = {}): KeyManagementService {
  const clock = options.clock ?? createSystemClock();
  const idGen = createUuidV7Generator({ now: () => clock.now() });
  const nextId = options.nextId ?? (() => idGen.next());
  const relayId = options.relaySigner?.relayId ?? options.relayId ?? 'relay:local';
  const relayDid = options.relaySigner?.relayDid ?? options.relayDid ?? 'did:key:zRelayLocal';

  const checkDailyRateLimit = (
    tx: WriteScope,
    bucketKey: string,
    limit: number,
  ): Result<void, AppError> => {
    const nowMs = clock.now();
    const repo = tx.repo(keyMgmtMetaRepo);
    const existing = repo.get(bucketKey);
    if (!existing) {
      const put = repo.put(bucketKey, { id: bucketKey, count: 1, windowStartMs: nowMs }, { expectedRevision: 0 });
      return put.ok ? ok(undefined) : put;
    }
    const startMs = existing.data.windowStartMs ?? nowMs;
    const count = existing.data.count ?? 0;
    if (nowMs - startMs >= DAY_MS) {
      const put = repo.put(bucketKey, { id: bucketKey, count: 1, windowStartMs: nowMs }, { expectedRevision: existing.revision });
      return put.ok ? ok(undefined) : put;
    }
    if (count >= limit) {
      return err(appError('RATE_LIMITED', { params: { bucket: bucketKey, limit } }));
    }
    const put = repo.put(
      bucketKey,
      { id: bucketKey, count: count + 1, windowStartMs: startMs },
      { expectedRevision: existing.revision },
    );
    return put.ok ? ok(undefined) : put;
  };

  const nextListSeq = (tx: WriteScope): Result<number, AppError> => {
    const repo = tx.repo(keyMgmtMetaRepo);
    const key = `list_seq:${relayId}`;
    const existing = repo.get(key);
    const next = (existing?.data.listSeq ?? 0) + 1;
    const put = repo.put(
      key,
      { id: key, listSeq: next },
      { expectedRevision: existing?.revision ?? 0 },
    );
    return put.ok ? ok(next) : put;
  };

  const currentListSeq = (scope: ReadScope): number => {
    return scope.repo(keyMgmtMetaRepo).get(`list_seq:${relayId}`)?.data.listSeq ?? 0;
  };

  const recordPermanentRevocation = (
    tx: WriteScope,
    entry: {
      readonly keyHash: string;
      readonly revokedAt: string;
      readonly revocationStatementCid: string;
      readonly reason?: RevocationReason;
      readonly ownerPrincipal?: string;
      readonly revocationEffectiveFrom?: string;
      readonly earliestEvidenceAt?: string;
      readonly effectiveFromClamped?: boolean;
      readonly finalCids?: readonly string[];
    },
  ): Result<void, AppError> => {
    const repo = tx.repo(revokedKeyRepo);
    const existing = repo.get(entry.keyHash);
    if (!existing) {
      const put = repo.put(
        entry.keyHash,
        {
          keyHash: entry.keyHash,
          revokedAt: entry.revokedAt,
          revocationStatementCid: entry.revocationStatementCid,
          ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
          ...(entry.ownerPrincipal !== undefined ? { ownerPrincipal: entry.ownerPrincipal } : {}),
          ...(entry.revocationEffectiveFrom !== undefined ? { revocationEffectiveFrom: entry.revocationEffectiveFrom } : {}),
          ...(entry.earliestEvidenceAt !== undefined ? { earliestEvidenceAt: entry.earliestEvidenceAt } : {}),
          ...(entry.effectiveFromClamped !== undefined ? { effectiveFromClamped: entry.effectiveFromClamped } : {}),
          ...(entry.finalCids !== undefined ? { finalCids: [...entry.finalCids] } : {}),
        },
        { expectedRevision: 0 },
      );
      return put.ok ? ok(undefined) : put;
    }
    // Two simultaneous revocations converge on the earliest revokedAt; compromise clears account_deleted finalCids.
    const earlierRevokedAt =
      Date.parse(entry.revokedAt) < Date.parse(existing.data.revokedAt) ? entry.revokedAt : existing.data.revokedAt;
    const mergedReason = entry.reason === 'compromised' ? 'compromised' : (existing.data.reason ?? entry.reason);
    const mergedFinalCids =
      mergedReason === 'account_deleted' ? (entry.finalCids ?? existing.data.finalCids) : undefined;
    const put = repo.put(
      entry.keyHash,
      {
        ...existing.data,
        revokedAt: earlierRevokedAt,
        ...(mergedReason !== undefined ? { reason: mergedReason } : {}),
        ...(mergedFinalCids !== undefined ? { finalCids: [...mergedFinalCids] } : { finalCids: undefined }),
      },
      { expectedRevision: existing.revision },
    );
    return put.ok ? ok(undefined) : put;
  };

  const appendRevocationListEntry = (
    tx: WriteScope,
    seq: number,
    entry: Omit<RevocationListEntry, 'seq' | 'seqKey'>,
  ): Result<RevocationListEntry, AppError> => {
    const seqKey = padSeq(seq);
    const full: RevocationListEntry = { ...entry, seq, seqKey };
    const id = `${entry.relayId ?? relayId}:${seqKey}:${entry.keyHash}`;
    const repo = tx.repo(revocationListEntryRepo);
    const existing = repo.get(id);
    if (existing) return ok(existing.data);
    const put = repo.put(id, full, { expectedRevision: 0 });
    return put.ok ? ok(full) : put;
  };

  const resolveSignerPublicKey = async (
    scope: ReadScope,
    revokedByKey: string,
    statement: KeyRevocationStatement,
  ): Promise<Uint8Array | null> => {
    if (revokedByKey.startsWith('did:key:')) {
      return decodeAndValidatePublicKey('ed25519', revokedByKey);
    }
    if (options.relaySigner && (revokedByKey === options.relaySigner.keyId || revokedByKey === options.relaySigner.relayDid)) {
      return options.relaySigner.publicKey;
    }
    // Check if revokedByKey is the raw base64url public key itself
    const directPub = decodeAndValidatePublicKey('ed25519', revokedByKey);
    if (directPub) return directPub;
    // Check if revokedByKey is a keyId in the registry
    const found = findKeyRecordByKeyId(scope, revokedByKey);
    if (found.ok && found.value && found.value.data.algorithm === 'ed25519') {
      return decodeAndValidatePublicKey('ed25519', found.value.data.publicKey);
    }
    if (revokedByKey === statement.keyId) {
      return decodeAndValidatePublicKey('ed25519', statement.publicKey);
    }
    return null;
  };

  const register: KeyManagementService['register'] = async (tx, tenantId, actor, input) => {
    if (!hasRelayOperatorRole(actor)) {
      return err(appError('FORBIDDEN', { params: { reason: 'relay_operator_or_admin_required' } }));
    }
    // V02: only relay_owned VAPID keys (ecdsa_p256) may be registered via this command; never user or agreement keys.
    if (input.purpose === 'agreement' || input.algorithm === 'x25519') {
      return err(securityKeyManagementErrors.make('SECURITY_KEY_UNAUTHORIZED', { params: { reason: 'agreement_key_forbidden' } }));
    }
    if (input.purpose !== 'vapid') {
      return err(securityKeyManagementErrors.make('SECURITY_KEY_UNAUTHORIZED', { params: { reason: 'only_vapid_registered_here' } }));
    }
    if (input.algorithm !== 'ecdsa_p256') {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'algorithm', code: 'VAPID_REQUIRES_ECDSA_P256' }] }));
    }
    const rawPub = decodeAndValidatePublicKey('ecdsa_p256', input.publicKey);
    if (!rawPub) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'publicKey', code: 'INVALID_PUBLIC_KEY_POINT' }] }));
    }

    const keyId = computeKeyThumbprint(rawPub);
    // V06: permanently revoked key can never be registered again, even after KeyRecord purge.
    if (tx.repo(revokedKeyRepo).get(keyId)) {
      return err(appError('CONFLICT_STATE', { params: { reason: 'key_permanently_revoked', keyId } }));
    }

    const existingRes = findKeyRecordByKeyId(tx, keyId);
    if (!existingRes.ok) return existingRes;
    if (existingRes.value) {
      if (existingRes.value.data.status === 'revoked') {
        return err(appError('CONFLICT_STATE', { params: { reason: 'key_permanently_revoked', keyId } }));
      }
      if (existingRes.value.data.status !== 'expired') {
        return ok({
          data: {
            keyRecordId: existingRes.value.data.id,
            keyId,
            status: 'active',
            revision: existingRes.value.revision,
          },
          registeredEvents: [],
          revokedEvents: [],
        });
      }
    }

    // V05: at most 20 active relay_owned keys per relay
    const nowMs = clock.now();
    const nowIso = toIso(nowMs);
    if (input.notAfter !== undefined && Date.parse(input.notAfter) <= nowMs) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'notAfter', code: 'NOT_AFTER_IN_PAST' }] }));
    }

    const relayKeysPage = tx.repo(keyRecordRepo).query({ where: { relationship: 'relay_owned', status: 'active' }, limit: 100 });
    if (!relayKeysPage.ok) return relayKeysPage;
    const activeRelayOwned = relayKeysPage.value.items.filter((r) => evaluateEffectiveStatus(r.data, nowMs) === 'active');
    if (activeRelayOwned.length >= MAX_ACTIVE_RELAY_OWNED_KEYS) {
      return err(securityKeyManagementErrors.make('SECURITY_KEY_LIMIT', { params: { limit: MAX_ACTIVE_RELAY_OWNED_KEYS, relationship: 'relay_owned' } }));
    }

    const rateRes = checkDailyRateLimit(tx, `rate:register:${relayId}`, DAILY_RELAY_KEY_REGISTER_LIMIT);
    if (!rateRes.ok) return rateRes;

    const id = nextId();
    const ownerPrincipal = input.ownerPrincipal ?? relayDid;
    const record: KeyRecord = {
      id,
      tenantId,
      keyId,
      publicKey: input.publicKey,
      algorithm: 'ecdsa_p256',
      purpose: 'vapid',
      ownerPrincipal,
      relationship: 'relay_owned',
      authority: 'relay_config',
      status: 'active',
      notBefore: nowIso,
      ...(input.notAfter !== undefined ? { notAfter: input.notAfter } : {}),
      firstSeenAt: nowIso,
      freshnessCheckedAt: nowIso,
      freshnessIssuedAt: nowIso,
      freshnessSources: [relayId],
      revision: 1,
    };

    const put = tx.repo(keyRecordRepo).put(id, record, { expectedRevision: 0 });
    if (!put.ok) return put;

    options.metrics?.gauge({ name: 'classrup_security_key_registry_keys', help: 'Key registry count.', labels: ['module', 'outcome'] }).set({ module: 'F16.S02.M02', outcome: 'active_relay_owned' }, activeRelayOwned.length + 1);

    const registeredEvent: KeyRegisteredEventPayload = {
      keyRecordId: id,
      keyId,
      publicKey: record.publicKey,
      algorithm: record.algorithm,
      purpose: record.purpose,
      ownerPrincipal: record.ownerPrincipal,
      relationship: record.relationship,
      authority: record.authority,
    };
    return ok({
      data: { keyRecordId: id, keyId, status: 'active', revision: put.value.revision },
      registeredEvents: [registeredEvent],
      revokedEvents: [],
    });
  };

  const revoke: KeyManagementService['revoke'] = async (tx, _tenantId, actor, input) => {
    // T08: vault principal or unauthorized user calling security.keyrecord.revoke -> FORBIDDEN
    const foundRes = findKeyRecordByKeyId(tx, input.keyId);
    if (!foundRes.ok) return foundRes;
    const found = foundRes.value;
    if (found && (found.data.relationship === 'own' || found.data.relationship === 'counterparty' || found.data.relationship === 'relay_hosted')) {
      return err(appError('FORBIDDEN', { params: { reason: 'use_f07_identity_device_key_revoke' } }));
    }
    if (!hasRelayOperatorRole(actor)) {
      return err(appError('FORBIDDEN', { params: { reason: 'relay_operator_or_admin_required' } }));
    }
    if (!found) {
      return err(appError('NOT_FOUND', { params: { keyId: input.keyId } }));
    }
    const current = found.data;
    if (current.relationship !== 'relay_owned' || current.purpose !== 'vapid') {
      return err(securityKeyManagementErrors.make('SECURITY_KEY_UNAUTHORIZED', { params: { reason: 'only_relay_owned_vapid_keys' } }));
    }
    // V07: expectedRevision check
    if (found.revision !== input.expectedRevision) {
      return err(appError('CONFLICT_REVISION', { params: { expected: input.expectedRevision, currentRevision: found.revision } }));
    }
    // Validate reason for relay_owned VAPID keys
    if (!(RELAY_OWNED_REVOCATION_REASONS as readonly string[]).includes(input.reason)) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'reason', code: 'INVALID_RELAY_KEY_REVOCATION_REASON' }] }));
    }
    const finalCidsRes = validateFinalCids(input.reason, input.finalCids);
    if (!finalCidsRes.ok) return finalCidsRes;

    const nowMs = clock.now();
    const nowIso = toIso(nowMs);
    const effectiveStatus = evaluateEffectiveStatus(current, nowMs);
    const transition = keyRecordMachine.next(effectiveStatus, 'revoke');
    if (!transition.ok) return transition;

    const clamped = clampEffectiveFrom(input.effectiveFrom, nowMs, nowMs);
    if (!clamped.ok) return clamped;

    const statement: KeyRevocationStatement = {
      schema: KEY_REVOCATION_SCHEMA_ID,
      keyId: current.keyId,
      publicKey: current.publicKey,
      ownerPrincipal: current.ownerPrincipal,
      reason: input.reason,
      effectiveFrom: clamped.value.effectiveFrom,
      revokedByKey: options.relaySigner?.keyId ?? relayDid,
    };
    const signingBytes = buildKeyRevocationSigningBytes(statement);
    let sigStr: string;
    if (options.relaySigner) {
      const sigBytes = await options.relaySigner.sign(signingBytes);
      sigStr = encodeBase64url(sigBytes);
    } else {
      sigStr = encodeBase64url(new Uint8Array(64));
    }
    const revocationStatementCid = computeRevocationStatementCid(statement, sigStr);

    const nextRevision = found.revision + 1;
    const updated: KeyRecord = {
      ...current,
      status: 'revoked',
      revokedAt: nowIso,
      revocationEffectiveFrom: clamped.value.effectiveFrom,
      earliestEvidenceAt: nowIso,
      effectiveFromClamped: clamped.value.clamped,
      revocationReason: input.reason,
      revocationStatementCid,
      freshnessCheckedAt: nowIso,
      freshnessIssuedAt: nowIso,
      revision: nextRevision,
    };

    const put = tx.repo(keyRecordRepo).put(found.id, updated, { expectedRevision: found.revision });
    if (!put.ok) return put;

    const permRes = recordPermanentRevocation(tx, {
      keyHash: current.keyId,
      revokedAt: nowIso,
      revocationStatementCid,
      reason: input.reason,
      ownerPrincipal: current.ownerPrincipal,
      revocationEffectiveFrom: clamped.value.effectiveFrom,
      earliestEvidenceAt: nowIso,
      effectiveFromClamped: clamped.value.clamped,
    });
    if (!permRes.ok) return permRes;

    const seqRes = nextListSeq(tx);
    if (!seqRes.ok) return seqRes;
    const listSeq = seqRes.value;
    const entryRes = appendRevocationListEntry(tx, listSeq, {
      keyHash: current.keyId,
      revocationStatementCid,
      reason: input.reason,
      revokedAt: nowIso,
      effectiveFrom: clamped.value.effectiveFrom,
      relayId,
    });
    if (!entryRes.ok) return entryRes;

    options.logger?.info('key.revoked', { keyRecordId: found.id, reason: input.reason });
    options.metrics?.counter({ name: 'classrup_security_key_revocations_total', help: 'Key revocations.', labels: ['code', 'outcome'] }).inc({ code: input.reason, outcome: clamped.value.clamped ? 'clamped' : 'exact' });

    const revokedEvent: KeyRevokedEventPayload = {
      keyRecordId: found.id,
      keyId: current.keyId,
      ownerPrincipal: current.ownerPrincipal,
      purpose: current.purpose,
      relationship: current.relationship,
      reason: input.reason,
      revokedAt: nowIso,
      revocationEffectiveFrom: clamped.value.effectiveFrom,
      effectiveFromClamped: clamped.value.clamped,
      source: relayId,
    };
    return ok({
      data: {
        keyRecordId: found.id,
        revision: put.value.revision,
        revocationStatementCid,
        listSeq,
      },
      registeredEvents: [],
      revokedEvents: [revokedEvent],
    });
  };

  const recordRevocation: KeyManagementService['recordRevocation'] = async (tx, _tenantId, _actor, input) => {
    // Abuse control: reject statements > 8 KiB
    const rawBytes = TEXT_ENCODER.encode(JSON.stringify(input.revocationStatement));
    if (rawBytes.length > MAX_REVOCATION_STATEMENT_BYTES) {
      return err(appError('PAYLOAD_TOO_LARGE', { params: { maxBytes: MAX_REVOCATION_STATEMENT_BYTES } }));
    }

    const parsedStmt = keyRevocationStatementSchema.safeParse(input.revocationStatement);
    if (!parsedStmt.success) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'revocationStatement', code: 'INVALID_SCHEMA' }] }));
    }
    const stmt = parsedStmt.data;

    // V09: finalCids validation
    const finalCidsRes = validateFinalCids(stmt.reason, stmt.finalCids);
    if (!finalCidsRes.ok) return finalCidsRes;
    const validFinalCids = finalCidsRes.value;

    // Validate publicKey matches declared keyId (thumbprint) and is a valid curve point (ed25519 or ecdsa_p256)
    const edPub = decodeAndValidatePublicKey('ed25519', stmt.publicKey);
    const p256Pub = edPub ? null : decodeAndValidatePublicKey('ecdsa_p256', stmt.publicKey);
    const rawPub = edPub ?? p256Pub;
    if (!rawPub) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'revocationStatement.publicKey', code: 'INVALID_PUBLIC_KEY' }] }));
    }
    const computedKeyId = computeKeyThumbprint(rawPub);
    if (computedKeyId !== stmt.keyId) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'revocationStatement.keyId', code: 'THUMBPRINT_MISMATCH' }] }));
    }

    // Check rate limit per source (50/day)
    const rateRes = checkDailyRateLimit(tx, `rate:revoke_src:${input.source}`, DAILY_REVOCATION_RECORD_LIMIT_PER_SOURCE);
    if (!rateRes.ok) return rateRes;

    // Dedup by statementCid
    const statementCid = computeRevocationStatementCid(stmt, input.signature);
    const dedupKey = `rev_stmt:${statementCid}`;
    const existingDedup = tx.repo(keyMgmtMetaRepo).get(dedupKey);
    if (existingDedup) {
      return ok({
        data: {
          ...(existingDedup.data.keyRecordId !== undefined ? { keyRecordId: existingDedup.data.keyRecordId } : {}),
          applied: false,
          inRevokedSet: Boolean(tx.repo(revokedKeyRepo).get(stmt.keyId)),
          refreshHint: false,
          effectiveFromClamped: false,
          finalCidsRecorded: existingDedup.data.finalCids?.length ?? 0,
        },
        registeredEvents: [],
        revokedEvents: [],
      });
    }

    // V01 / V03: Strict Ed25519 signature verification via ../primitives.ts
    const signerPub = await resolveSignerPublicKey(tx, stmt.revokedByKey, stmt);
    if (!signerPub || !verifyKeyRevocationStatementSignature(stmt, input.signature, signerPub)) {
      return err(securityKeyManagementErrors.make('SECURITY_KEY_UNAUTHORIZED', { params: { reason: 'invalid_revocation_signature' } }));
    }

    // V03: A revoked, pending, or contested signer key cannot revoke
    const signerKeyId = computeKeyThumbprint(signerPub);
    const signerRecordRes = findKeyRecordByKeyId(tx, signerKeyId);
    if (!signerRecordRes.ok) return signerRecordRes;
    const nowMs = clock.now();
    const nowIso = toIso(nowMs);
    if (signerRecordRes.value) {
      const signerStatus = evaluateEffectiveStatus(signerRecordRes.value.data, nowMs);
      if (signerStatus === 'revoked' || signerStatus === 'revocation_pending' || signerStatus === 'contested' || signerStatus === 'expired') {
        if (signerKeyId !== stmt.keyId) {
          return err(securityKeyManagementErrors.make('SECURITY_KEY_UNAUTHORIZED', { params: { reason: 'signer_key_not_active' } }));
        }
      }
    } else if (tx.repo(revokedKeyRepo).get(signerKeyId) && signerKeyId !== stmt.keyId) {
      return err(securityKeyManagementErrors.make('SECURITY_KEY_UNAUTHORIZED', { params: { reason: 'signer_key_revoked' } }));
    }

    // V04: effectiveFrom clamping against earliestEvidenceAt (verified relay receipt else receipt time)
    const earliestEvidenceMs = input.relayReceipt ? Date.parse(input.relayReceipt.receivedAt) : nowMs;
    const clamped = clampEffectiveFrom(stmt.effectiveFrom, nowMs, earliestEvidenceMs);
    if (!clamped.ok) return clamped;

    const targetRes = findKeyRecordByKeyId(tx, stmt.keyId);
    if (!targetRes.ok) return targetRes;
    const target = targetRes.value;

    const isUserKey =
      target !== undefined
        ? target.data.relationship === 'own' || target.data.relationship === 'counterparty' || target.data.relationship === 'relay_hosted'
        : stmt.reason === 'account_deleted' ||
          stmt.reason === 'lost' ||
          stmt.reason === 'stolen' ||
          stmt.reason === 'recovery' ||
          stmt.reason === 'superseded';

    if (isUserKey) {
      // User device key: F07 is the single authority for status. Record refresh hint and (for account_deleted) verified finalCids.
      if (options.identityRefreshPort) {
        await options.identityRefreshPort.refresh(stmt.ownerPrincipal, [input.source]);
      }
      let finalCidsRecorded = 0;
      if (stmt.reason === 'account_deleted' && validFinalCids && validFinalCids.length > 0) {
        finalCidsRecorded = validFinalCids.length;
        if (target) {
          const updated: KeyRecord = {
            ...target.data,
            finalCids: [...validFinalCids],
            revocationStatementCid: statementCid,
            revocationEffectiveFrom: clamped.value.effectiveFrom,
            earliestEvidenceAt: toIso(earliestEvidenceMs),
            effectiveFromClamped: clamped.value.clamped,
            freshnessCheckedAt: nowIso,
            revision: target.revision + 1,
          };
          const put = tx.repo(keyRecordRepo).put(target.id, updated, { expectedRevision: target.revision });
          if (!put.ok) return put;
        }
        // Persist pending finalCids metadata even if KeyRecord arrives later
        const metaKey = `final_cids:${stmt.keyId}`;
        const existingMeta = tx.repo(keyMgmtMetaRepo).get(metaKey);
        const putMeta = tx.repo(keyMgmtMetaRepo).put(
          metaKey,
          { id: metaKey, keyId: stmt.keyId, statementCid, finalCids: [...validFinalCids] },
          { expectedRevision: existingMeta?.revision ?? 0 },
        );
        if (!putMeta.ok) return putMeta;
      }

      const saveDedup = tx.repo(keyMgmtMetaRepo).put(
        dedupKey,
        {
          id: dedupKey,
          statementCid,
          ...(target ? { keyRecordId: target.id } : {}),
          ...(validFinalCids ? { finalCids: [...validFinalCids] } : {}),
        },
        { expectedRevision: 0 },
      );
      if (!saveDedup.ok) return saveDedup;

      return ok({
        data: {
          ...(target ? { keyRecordId: target.id } : {}),
          applied: false,
          inRevokedSet: Boolean(tx.repo(revokedKeyRepo).get(stmt.keyId)),
          refreshHint: true,
          effectiveFromClamped: clamped.value.clamped,
          finalCidsRecorded,
        },
        registeredEvents: [],
        revokedEvents: [],
      });
    }

    // Relay-owned or peer_relay key path: verify signer authority (key itself or relay key)
    const isSelfSigned = signerKeyId === stmt.keyId;
    const isRelayKeySigned =
      options.relaySigner !== undefined &&
      (stmt.revokedByKey === options.relaySigner.keyId ||
        stmt.revokedByKey === options.relaySigner.relayDid ||
        signerKeyId === computeKeyThumbprint(options.relaySigner.publicKey));
    const isOwnerSigned =
      stmt.ownerPrincipal.startsWith('did:key:') &&
      (() => {
        const ownerPub = decodeAndValidatePublicKey('ed25519', stmt.ownerPrincipal);
        return ownerPub !== null && computeKeyThumbprint(ownerPub) === signerKeyId;
      })();

    if (!isSelfSigned && !isRelayKeySigned && !isOwnerSigned) {
      return err(securityKeyManagementErrors.make('SECURITY_KEY_UNAUTHORIZED', { params: { reason: 'signer_not_authorized_for_key' } }));
    }

    // Always write to permanent revoked-key set immediately, even if KeyRecord has not arrived yet (T04!)
    const permRes = recordPermanentRevocation(tx, {
      keyHash: stmt.keyId,
      revokedAt: nowIso,
      revocationStatementCid: statementCid,
      reason: stmt.reason,
      ownerPrincipal: stmt.ownerPrincipal,
      revocationEffectiveFrom: clamped.value.effectiveFrom,
      earliestEvidenceAt: toIso(earliestEvidenceMs),
      effectiveFromClamped: clamped.value.clamped,
    });
    if (!permRes.ok) return permRes;

    const revokedEvents: KeyRevokedEventPayload[] = [];
    let applied = false;

    if (target) {
      const current = target.data;
      if (current.status !== 'revoked') {
        const updated: KeyRecord = {
          ...current,
          status: 'revoked',
          revokedAt: nowIso,
          revocationEffectiveFrom: clamped.value.effectiveFrom,
          earliestEvidenceAt: toIso(earliestEvidenceMs),
          effectiveFromClamped: clamped.value.clamped,
          revocationReason: stmt.reason,
          revocationStatementCid: statementCid,
          freshnessCheckedAt: nowIso,
          freshnessIssuedAt: nowIso,
          freshnessSources: [...new Set([...current.freshnessSources, input.source])],
          revision: target.revision + 1,
        };
        const put = tx.repo(keyRecordRepo).put(target.id, updated, { expectedRevision: target.revision });
        if (!put.ok) return put;
        applied = true;
        revokedEvents.push({
          keyRecordId: target.id,
          keyId: current.keyId,
          ownerPrincipal: current.ownerPrincipal,
          purpose: current.purpose,
          relationship: current.relationship,
          reason: stmt.reason,
          revokedAt: nowIso,
          revocationEffectiveFrom: clamped.value.effectiveFrom,
          effectiveFromClamped: clamped.value.clamped,
          source: input.source,
        });
      }
    }

    const seqRes = nextListSeq(tx);
    if (!seqRes.ok) return seqRes;
    const entryRes = appendRevocationListEntry(tx, seqRes.value, {
      keyHash: stmt.keyId,
      revocationStatementCid: statementCid,
      reason: stmt.reason,
      revokedAt: nowIso,
      effectiveFrom: clamped.value.effectiveFrom,
      relayId: input.source,
    });
    if (!entryRes.ok) return entryRes;

    const saveDedup = tx.repo(keyMgmtMetaRepo).put(
      dedupKey,
      { id: dedupKey, statementCid, ...(target ? { keyRecordId: target.id } : {}) },
      { expectedRevision: 0 },
    );
    if (!saveDedup.ok) return saveDedup;

    return ok({
      data: {
        ...(target ? { keyRecordId: target.id } : {}),
        applied,
        inRevokedSet: true,
        refreshHint: false,
        effectiveFromClamped: clamped.value.clamped,
        finalCidsRecorded: 0,
      },
      registeredEvents: [],
      revokedEvents,
    });
  };

  const ingestList: KeyManagementService['ingestList'] = async (tx, _tenantId, _actor, input, opts) => {
    if (input.entries.length > MAX_LIST_ENTRIES_PER_CALL) {
      return err(appError('PAYLOAD_TOO_LARGE', { params: { maxEntries: MAX_LIST_ENTRIES_PER_CALL } }));
    }

    // Parse & validate head envelope under classrup/revocation-list/v1
    const headObj = input.head as Partial<SecurityEnvelope> | undefined;
    if (!headObj || typeof headObj !== 'object' || headObj.payload === undefined) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'head', code: 'MISSING_HEAD_PAYLOAD' }] }));
    }
    const parsedPayload = revocationListHeadPayloadSchema.safeParse(headObj.payload);
    if (!parsedPayload.success) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'head.payload', code: 'INVALID_LIST_HEAD' }] }));
    }
    const headPayload = parsedPayload.data;
    if (headPayload.relayId !== input.relayId) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'head.payload.relayId', code: 'RELAY_ID_MISMATCH' }] }));
    }

    // V08: nextUpdateBy <= issuedAt + 24h
    const issuedMs = Date.parse(headPayload.issuedAt);
    const nextUpdateMs = Date.parse(headPayload.nextUpdateBy);
    if (!Number.isFinite(issuedMs) || !Number.isFinite(nextUpdateMs) || nextUpdateMs < issuedMs || nextUpdateMs - issuedMs > LIST_HEAD_MAX_NEXT_UPDATE_MS) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'head.payload.nextUpdateBy', code: 'NEXT_UPDATE_OUT_OF_RANGE' }] }));
    }

    // Resolve publishing relay public key
    const kid = typeof headObj.kid === 'string' ? headObj.kid : '';
    let relayPubKey: Uint8Array | null = null;
    if (options.resolveRelayPublicKey) {
      relayPubKey = await options.resolveRelayPublicKey(input.relayId, kid);
    }
    if (!relayPubKey && options.peerKeyPort) {
      const peerResolved = await options.peerKeyPort.resolveKey(input.relayId);
      if (peerResolved) {
        relayPubKey = decodeAndValidatePublicKey('ed25519', peerResolved.publicKey);
      }
    }
    if (!relayPubKey && options.relaySigner && input.relayId === options.relaySigner.relayId) {
      relayPubKey = options.relaySigner.publicKey;
    }
    if (!relayPubKey && kid) {
      const storedKey = findKeyRecordByKeyId(tx, kid);
      if (storedKey.ok && storedKey.value && storedKey.value.data.algorithm === 'ed25519') {
        relayPubKey = decodeAndValidatePublicKey('ed25519', storedKey.value.data.publicKey);
      } else if (kid.startsWith('did:key:')) {
        relayPubKey = decodeAndValidatePublicKey('ed25519', kid);
      }
    }

    const nowMs = clock.now();
    const nowIso = toIso(nowMs);
    const verifyRes = await verifyEnvelope(
      input.head,
      { expectedContext: REVOCATION_LIST_CONTEXT },
      relayPubKey ? { status: 'active', publicKey: relayPubKey, freshnessClass: 'fresh' } : { status: 'unknown', freshnessClass: 'unknown' },
      undefined,
      { now: nowMs },
    );
    if (!verifyRes.accepted) {
      return err(securitySignatureErrors.make('SECURITY_SIGNATURE_INVALID', { params: { reason: verifyRes.reason ?? 'signature_invalid' } }));
    }

    // V08: Monotonic listSeq and non-regressing issuedAt per relay
    const headRepo = tx.repo(revocationListHeadRepo);
    const storedHeadRec = headRepo.get(input.relayId);
    if (storedHeadRec) {
      const stored = storedHeadRec.data;
      // Idempotent duplicate of exact same head
      if (
        headPayload.listSeq === stored.listSeq &&
        headPayload.headHash === stored.headHash &&
        headPayload.issuedAt === stored.issuedAt
      ) {
        return ok({
          data: {
            accepted: true,
            listSeq: stored.listSeq,
            replayDetected: false,
            applied: 0,
            refreshHints: 0,
          },
          registeredEvents: [],
          revokedEvents: [],
        });
      }

      const isReplay =
        headPayload.listSeq < stored.listSeq ||
        (headPayload.listSeq === stored.listSeq && (headPayload.headHash !== stored.headHash || headPayload.issuedAt !== stored.issuedAt)) ||
        issuedMs < Date.parse(stored.issuedAt);

      if (isReplay) {
        options.metrics?.counter({ name: 'classrup_security_revocation_list_replays_total', help: 'Detected revocation list replays.' }).inc();
        options.logger?.warn('revocation_list.replay', { storedSeq: stored.listSeq, receivedSeq: headPayload.listSeq });
        const recordReplay = (refusalTx: WriteScope): void => {
          const r = refusalTx.repo(revocationListHeadRepo);
          const cur = r.get(input.relayId);
          if (!cur) return;
          r.put(
            input.relayId,
            {
              ...cur.data,
              replayCount: cur.data.replayCount + 1,
              lastReplaySeq: headPayload.listSeq,
              lastReplayAt: nowIso,
            },
            { expectedRevision: cur.revision },
          );
        };
        if (opts?.onReplay) {
          opts.onReplay(recordReplay);
        } else {
          recordReplay(tx);
        }
        return err(
          securityKeyManagementErrors.make('SECURITY_REVOCATION_LIST_STALE', {
            params: {
              relayId: input.relayId,
              storedSeq: stored.listSeq,
              receivedSeq: headPayload.listSeq,
              replayDetected: true,
            },
          }),
        );
      }
    }

    const newStoredHead: StoredRevocationListHead = {
      relayId: input.relayId,
      listSeq: headPayload.listSeq,
      issuedAt: headPayload.issuedAt,
      nextUpdateBy: headPayload.nextUpdateBy,
      headHash: headPayload.headHash,
      entryCount: headPayload.entryCount,
      signature: String(headObj.sig ?? ''),
      kid,
      signedAt: String(headObj.signedAt ?? nowIso),
      payloadHash: String(headObj.payloadHash ?? ''),
      fetchedAt: nowIso,
      replayCount: storedHeadRec?.data.replayCount ?? 0,
      ...(storedHeadRec?.data.lastReplaySeq !== undefined ? { lastReplaySeq: storedHeadRec.data.lastReplaySeq } : {}),
      ...(storedHeadRec?.data.lastReplayAt !== undefined ? { lastReplayAt: storedHeadRec.data.lastReplayAt } : {}),
    };
    const putHead = headRepo.put(input.relayId, newStoredHead, { expectedRevision: storedHeadRec?.revision ?? 0 });
    if (!putHead.ok) return putHead;

    let applied = 0;
    let refreshHints = 0;
    const revokedEvents: KeyRevokedEventPayload[] = [];

    for (const item of input.entries) {
      if (item.did) {
        // User key entry points to identity doc; relay signature is never authority for user keys -> refresh hint.
        if (options.identityRefreshPort) {
          await options.identityRefreshPort.refresh(item.did, [input.relayId]);
        }
        refreshHints += 1;
        continue;
      }

      const stmtCid = item.revocationStatementCid ?? computeContentId(canonicalizeBytes(item));
      const permRes = recordPermanentRevocation(tx, {
        keyHash: item.keyHash,
        revokedAt: item.revokedAt,
        revocationStatementCid: stmtCid,
        reason: item.reason,
        revocationEffectiveFrom: item.effectiveFrom,
      });
      if (!permRes.ok) return permRes;

      const targetRes = findKeyRecordByKeyId(tx, item.keyHash);
      if (!targetRes.ok) return targetRes;
      if (targetRes.value && targetRes.value.data.status !== 'revoked') {
        const cur = targetRes.value.data;
        if (cur.relationship === 'relay_owned' || cur.relationship === 'peer_relay') {
          const updated: KeyRecord = {
            ...cur,
            status: 'revoked',
            revokedAt: item.revokedAt,
            revocationEffectiveFrom: item.effectiveFrom,
            revocationReason: item.reason,
            revocationStatementCid: stmtCid,
            freshnessCheckedAt: nowIso,
            freshnessIssuedAt: headPayload.issuedAt,
            freshnessSources: [...new Set([...cur.freshnessSources, input.relayId])],
            revision: targetRes.value.revision + 1,
          };
          const put = tx.repo(keyRecordRepo).put(targetRes.value.id, updated, { expectedRevision: targetRes.value.revision });
          if (!put.ok) return put;
          applied += 1;
          revokedEvents.push({
            keyRecordId: targetRes.value.id,
            keyId: cur.keyId,
            ownerPrincipal: cur.ownerPrincipal,
            purpose: cur.purpose,
            relationship: cur.relationship,
            reason: item.reason,
            revokedAt: item.revokedAt,
            revocationEffectiveFrom: item.effectiveFrom,
            effectiveFromClamped: false,
            source: input.relayId,
          });
        }
      }
    }

    // Refresh freshness sources on cached keys confirmed by this relay
    const allRes = collectAllKeyRecords(tx);
    if (!allRes.ok) return allRes;
    for (const rec of allRes.value) {
      if (rec.relationship === 'counterparty' || rec.relationship === 'relay_hosted' || rec.relationship === 'peer_relay') {
        const storedRec = tx.repo(keyRecordRepo).get(rec.id);
        if (!storedRec) continue;
        const nextSources = [...new Set([...storedRec.data.freshnessSources, input.relayId])];
        const curIssuedMs = storedRec.data.freshnessIssuedAt ? Date.parse(storedRec.data.freshnessIssuedAt) : 0;
        const nextIssuedAt = issuedMs >= curIssuedMs ? headPayload.issuedAt : storedRec.data.freshnessIssuedAt;
        const put = tx.repo(keyRecordRepo).put(
          rec.id,
          {
            ...storedRec.data,
            freshnessCheckedAt: nowIso,
            ...(nextIssuedAt !== undefined ? { freshnessIssuedAt: nextIssuedAt } : {}),
            freshnessSources: nextSources,
            revision: storedRec.revision + 1,
          },
          { expectedRevision: storedRec.revision },
        );
        if (!put.ok) return put;
      }
    }

    return ok({
      data: {
        accepted: true,
        listSeq: headPayload.listSeq,
        replayDetected: false,
        applied,
        refreshHints,
      },
      registeredEvents: [],
      revokedEvents,
    });
  };

  const getStatus: KeyManagementService['getStatus'] = async (scope, input) => {
    const nowMs = clock.now();
    const nowIso = toIso(nowMs);
    const highStakes = input.highStakes === true;

    let resolvedKeyId = input.keyId;
    if (!resolvedKeyId && input.publicKey) {
      const raw =
        decodeAndValidatePublicKey('ed25519', input.publicKey) ??
        decodeAndValidatePublicKey('ecdsa_p256', input.publicKey);
      if (!raw) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'publicKey', code: 'INVALID_PUBLIC_KEY' }] }));
      }
      resolvedKeyId = computeKeyThumbprint(raw);
    }

    if (!resolvedKeyId) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'keyId', code: 'KEY_ID_OR_PUBLIC_KEY_REQUIRED' }] }));
    }

    const foundRes = findKeyRecordByKeyId(scope, resolvedKeyId);
    if (!foundRes.ok) return foundRes;
    const record = foundRes.value?.data;
    const permRevoked = scope.repo(revokedKeyRepo).get(resolvedKeyId)?.data;

    // User key delegation: single call to F07 KeyStatusPort.keyStatus(did, publicKey, at) + freshness overlay
    const isUserLookup =
      (record !== undefined && (record.relationship === 'own' || record.relationship === 'counterparty' || record.relationship === 'relay_hosted')) ||
      (record === undefined && input.did !== undefined && input.publicKey !== undefined);

    if (isUserLookup && options.keyStatusPort) {
      const did = input.did ?? record?.ownerPrincipal;
      const pubKey = input.publicKey ?? record?.publicKey;
      if (did && pubKey) {
        const external = await options.keyStatusPort.keyStatus(did, pubKey, input.at);
        if (external) {
          const freshness = computeFreshness(
            scope,
            record ?? { relationship: 'counterparty', freshnessSources: [], freshnessIssuedAt: undefined },
            nowMs,
            highStakes,
          );
          // Permanent revocation set guard: if permanently revoked locally, never report active
          const status: KeyRecordStatus =
            permRevoked && external.status === 'active' ? 'revoked' : external.status;
          const revocationReason = external.revocationReason ?? (status === 'revoked' ? (record?.revocationReason ?? permRevoked?.reason) : undefined);
          const pendingFinalCids = scope.repo(keyMgmtMetaRepo).get(`final_cids:${resolvedKeyId}`)?.data.finalCids;
          const candidateFinalCids = external.finalCids ?? record?.finalCids ?? pendingFinalCids;
          // finalCids honoured ONLY while authority reports revoked with reason account_deleted
          const finalListed =
            status === 'revoked' &&
            revocationReason === 'account_deleted' &&
            input.statementCid !== undefined &&
            candidateFinalCids !== undefined &&
            candidateFinalCids.includes(input.statementCid);

          options.metrics?.counter({ name: 'classrup_security_key_status_queries_total', help: 'Key status queries.', labels: ['outcome'] }).inc({ outcome: freshness.freshnessClass });

          return ok({
            status,
            algorithm: external.algorithm ?? record?.algorithm ?? 'ed25519',
            purpose: external.purpose ?? record?.purpose ?? 'device_signing',
            relationship: record?.relationship ?? 'counterparty',
            authority: 'f07_identity',
            ...(external.revokedAt ?? record?.revokedAt ?? permRevoked?.revokedAt
              ? { revokedAt: external.revokedAt ?? record?.revokedAt ?? permRevoked?.revokedAt }
              : {}),
            ...(revocationReason !== undefined ? { revocationReason } : {}),
            ...(external.revocationEffectiveFrom ?? record?.revocationEffectiveFrom ?? permRevoked?.revocationEffectiveFrom
              ? { revocationEffectiveFrom: external.revocationEffectiveFrom ?? record?.revocationEffectiveFrom ?? permRevoked?.revocationEffectiveFrom }
              : {}),
            effectiveFromClamped: external.effectiveFromClamped ?? record?.effectiveFromClamped ?? permRevoked?.effectiveFromClamped ?? false,
            finalListed,
            freshnessCheckedAt: nowIso,
            ...(freshness.freshnessIssuedAt !== undefined ? { freshnessIssuedAt: freshness.freshnessIssuedAt } : {}),
            freshnessAgeMs: freshness.freshnessAgeMs,
            independentSources: freshness.independentSources,
            freshnessClass: freshness.freshnessClass,
          });
        }
      }
    }

    if (!record) {
      if (permRevoked) {
        const finalListed =
          permRevoked.reason === 'account_deleted' &&
          input.statementCid !== undefined &&
          permRevoked.finalCids !== undefined &&
          permRevoked.finalCids.includes(input.statementCid);
        return ok({
          status: 'revoked',
          algorithm: 'ed25519',
          purpose: 'peer_relay',
          relationship: 'peer_relay',
          authority: 'f11_peer_pin',
          revokedAt: permRevoked.revokedAt,
          ...(permRevoked.reason !== undefined ? { revocationReason: permRevoked.reason } : {}),
          ...(permRevoked.revocationEffectiveFrom !== undefined ? { revocationEffectiveFrom: permRevoked.revocationEffectiveFrom } : {}),
          effectiveFromClamped: permRevoked.effectiveFromClamped ?? false,
          finalListed,
          freshnessCheckedAt: nowIso,
          freshnessIssuedAt: permRevoked.revokedAt,
          freshnessAgeMs: Math.max(0, nowMs - Date.parse(permRevoked.revokedAt)),
          independentSources: 1,
          freshnessClass: 'unknown',
        });
      }
      return err(appError('NOT_FOUND', { params: { keyId: resolvedKeyId } }));
    }

    let status = evaluateEffectiveStatus(record, nowMs);
    if (permRevoked) status = 'revoked';

    const freshness = computeFreshness(scope, record, nowMs, highStakes);
    const revocationReason = record.revocationReason ?? permRevoked?.reason;
    const pendingFinalCids = scope.repo(keyMgmtMetaRepo).get(`final_cids:${resolvedKeyId}`)?.data.finalCids;
    const candidateFinalCids = record.finalCids ?? pendingFinalCids;
    const finalListed =
      status === 'revoked' &&
      revocationReason === 'account_deleted' &&
      input.statementCid !== undefined &&
      candidateFinalCids !== undefined &&
      candidateFinalCids.includes(input.statementCid);

    options.metrics?.counter({ name: 'classrup_security_key_status_queries_total', help: 'Key status queries.', labels: ['outcome'] }).inc({ outcome: freshness.freshnessClass });

    return ok({
      status,
      algorithm: record.algorithm,
      purpose: record.purpose,
      relationship: record.relationship,
      authority: record.authority,
      ...(record.revokedAt ?? permRevoked?.revokedAt ? { revokedAt: record.revokedAt ?? permRevoked?.revokedAt } : {}),
      ...(revocationReason !== undefined ? { revocationReason } : {}),
      ...(record.revocationEffectiveFrom ?? permRevoked?.revocationEffectiveFrom
        ? { revocationEffectiveFrom: record.revocationEffectiveFrom ?? permRevoked?.revocationEffectiveFrom }
        : {}),
      effectiveFromClamped: record.effectiveFromClamped ?? permRevoked?.effectiveFromClamped ?? false,
      finalListed,
      freshnessCheckedAt: nowIso,
      ...(freshness.freshnessIssuedAt !== undefined ? { freshnessIssuedAt: freshness.freshnessIssuedAt } : {}),
      freshnessAgeMs: freshness.freshnessAgeMs,
      independentSources: freshness.independentSources,
      freshnessClass: freshness.freshnessClass,
    });
  };

  const get: KeyManagementService['get'] = (scope, input) => {
    const foundRes = findKeyRecordByKeyId(scope, input.keyId);
    if (!foundRes.ok) return foundRes;
    if (!foundRes.value) return err(appError('NOT_FOUND', { params: { keyId: input.keyId } }));
    const rec = foundRes.value.data;
    const nowMs = clock.now();
    const status = scope.repo(revokedKeyRepo).get(rec.keyId) ? 'revoked' : evaluateEffectiveStatus(rec, nowMs);
    return ok({
      keyId: rec.keyId,
      publicKey: rec.publicKey,
      algorithm: rec.algorithm,
      purpose: rec.purpose,
      ownerPrincipal: rec.ownerPrincipal,
      relationship: rec.relationship,
      status,
    });
  };

  const listRevocations: KeyManagementService['listRevocations'] = async (scope, input) => {
    const limit = input.limit ?? MAX_LIST_ENTRIES_PER_CALL;
    const page = scope.repo(revocationListEntryRepo).query({
      ...(input.sinceSeq !== undefined ? { where: { seqKey: { gt: padSeq(input.sinceSeq) } } } : {}),
      orderBy: 'seqKey',
      dir: 'asc',
      cursor: input.cursor,
      limit,
    });
    if (!page.ok) return page;

    // P0 public fields only — never IPs, handles, labels, or notes (T17)
    const items: PublicRevocationListItem[] = page.value.items.map(({ data }) => ({
      keyHash: data.keyHash,
      ...(data.did !== undefined ? { did: data.did } : {}),
      ...(data.docSeq !== undefined ? { docSeq: data.docSeq } : {}),
      ...(data.docCid !== undefined ? { docCid: data.docCid } : {}),
      ...(data.revocationStatementCid !== undefined ? { revocationStatementCid: data.revocationStatementCid } : {}),
      reason: data.reason,
      revokedAt: data.revokedAt,
      effectiveFrom: data.effectiveFrom,
    }));

    const nowMs = clock.now();
    const issuedAt = toIso(nowMs);
    const nextUpdateBy = toIso(nowMs + 6 * 3_600_000);
    const listSeq = currentListSeq(scope);
    const headHash = computeContentId(canonicalizeBytes({ relayId, listSeq, count: items.length, keys: items.map((i) => i.keyHash) }));
    const headPayload: RevocationListHeadPayload = {
      relayId,
      listSeq,
      issuedAt,
      nextUpdateBy,
      headHash,
      entryCount: items.length,
    };

    let head: ListRevocationsResult['head'];
    if (options.relaySigner) {
      const handle: KeyHandle = {
        kid: options.relaySigner.keyId,
        role: 'relay',
        publicKey: options.relaySigner.publicKey,
        sign: (bytes) => options.relaySigner!.sign(bytes),
      };
      const signed = await signEnvelope(REVOCATION_LIST_CONTEXT, headPayload, handle, { inline: true, now: nowMs });
      head = signed.ok ? signed.value : { ...headPayload, signed: false };
    } else {
      head = { ...headPayload, signed: false };
    }

    return ok({
      head,
      items,
      ...(page.value.nextCursor !== undefined ? { nextCursor: page.value.nextCursor } : {}),
    });
  };

  const listOwn: KeyManagementService['listOwn'] = (scope, actor, input) => {
    if (actor.kind === 'anonymous') {
      return err(appError('UNAUTHENTICATED'));
    }
    const page = scope.repo(keyRecordRepo).query({ where: { relationship: 'own' }, limit: 100 });
    if (!page.ok) return page;
    const nowMs = clock.now();
    const includeRevoked = input.includeRevoked === true;
    const items = page.value.items
      .map((r) => {
        const eff = scope.repo(revokedKeyRepo).get(r.data.keyId) ? 'revoked' : evaluateEffectiveStatus(r.data, nowMs);
        return eff === r.data.status ? r.data : { ...r.data, status: eff };
      })
      .filter((r) => includeRevoked || r.status !== 'revoked');
    return ok({ items });
  };

  const onDeviceKeyAdded: KeyManagementService['onDeviceKeyAdded'] = (tx, tenantId, payload) => {
    const rawPub = decodeAndValidatePublicKey('ed25519', payload.publicKey);
    if (!rawPub) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'publicKey', code: 'INVALID_ED25519_KEY' }] }));
    }
    const keyId = computeKeyThumbprint(rawPub);
    const nowIso = clock.iso();

    // V06: permanently revoked key can never become active again
    const permRevoked = tx.repo(revokedKeyRepo).get(keyId);
    if (permRevoked) {
      return err(appError('CONFLICT_STATE', { params: { reason: 'key_permanently_revoked', keyId } }));
    }

    const existingRes = findKeyRecordByKeyId(tx, keyId);
    if (!existingRes.ok) return existingRes;
    if (existingRes.value) {
      return ok({ data: existingRes.value.data, registeredEvents: [], revokedEvents: [] });
    }

    // V05: max 10 active device keys per principal
    const ownerKeys = tx.repo(keyRecordRepo).query({ where: { ownerPrincipal: payload.did, status: 'active' }, limit: 50 });
    if (!ownerKeys.ok) return ownerKeys;
    const activeDeviceKeys = ownerKeys.value.items.filter((r) => r.data.purpose === 'device_signing');
    if (activeDeviceKeys.length >= MAX_ACTIVE_DEVICE_KEYS_PER_PRINCIPAL) {
      return err(securityKeyManagementErrors.make('SECURITY_KEY_LIMIT', { params: { limit: MAX_ACTIVE_DEVICE_KEYS_PER_PRINCIPAL, ownerPrincipal: payload.did } }));
    }

    const id = nextId();
    const record: KeyRecord = {
      id,
      tenantId,
      keyId,
      publicKey: payload.publicKey,
      algorithm: 'ed25519',
      purpose: 'device_signing',
      ownerPrincipal: payload.did,
      relationship: 'own',
      authority: 'f07_identity',
      status: 'active',
      ...(payload.docSeq !== undefined ? { docSeq: payload.docSeq } : {}),
      ...(payload.docCid !== undefined ? { docCid: payload.docCid } : {}),
      notBefore: payload.notBefore ?? nowIso,
      firstSeenAt: nowIso,
      freshnessCheckedAt: nowIso,
      freshnessIssuedAt: nowIso,
      freshnessSources: ['own'],
      revision: 1,
    };
    const put = tx.repo(keyRecordRepo).put(id, record, { expectedRevision: 0 });
    if (!put.ok) return put;

    return ok({
      data: record,
      registeredEvents: [
        {
          keyRecordId: id,
          keyId,
          publicKey: record.publicKey,
          algorithm: record.algorithm,
          purpose: record.purpose,
          ownerPrincipal: record.ownerPrincipal,
          relationship: record.relationship,
          authority: record.authority,
          ...(record.docSeq !== undefined ? { docSeq: record.docSeq } : {}),
        },
      ],
      revokedEvents: [],
    });
  };

  const onDeviceKeyRevoked: KeyManagementService['onDeviceKeyRevoked'] = (tx, _tenantId, payload) => {
    const nowMs = clock.now();
    const nowIso = toIso(nowMs);
    let keyId = payload.keyId;
    if (!keyId && payload.publicKey) {
      const raw = decodeAndValidatePublicKey('ed25519', payload.publicKey);
      if (!raw) return err(appError('VALIDATION_FAILED', { fields: [{ path: 'publicKey', code: 'INVALID_ED25519_KEY' }] }));
      keyId = computeKeyThumbprint(raw);
    }
    if (!keyId) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'keyId', code: 'MISSING_KEY_ID' }] }));
    }
    const finalCidsRes = validateFinalCids(payload.reason, payload.finalCids);
    if (!finalCidsRes.ok) return finalCidsRes;

    const clamped = clampEffectiveFrom(payload.effectiveFrom, nowMs, nowMs);
    if (!clamped.ok) return clamped;

    const targetStatus = payload.status ?? 'revoked';
    const stmtCid = payload.statementCid ?? computeContentId(canonicalizeBytes({ did: payload.did, keyId, reason: payload.reason, at: nowIso }));

    if (targetStatus === 'revoked') {
      const permRes = recordPermanentRevocation(tx, {
        keyHash: keyId,
        revokedAt: payload.revokedAt ?? nowIso,
        revocationStatementCid: stmtCid,
        reason: payload.reason,
        ownerPrincipal: payload.did,
        revocationEffectiveFrom: clamped.value.effectiveFrom,
        earliestEvidenceAt: nowIso,
        effectiveFromClamped: clamped.value.clamped,
        ...(finalCidsRes.value !== undefined ? { finalCids: finalCidsRes.value } : {}),
      });
      if (!permRes.ok) return permRes;
    }

    const foundRes = findKeyRecordByKeyId(tx, keyId);
    if (!foundRes.ok) return foundRes;
    if (!foundRes.value) {
      return ok({ data: null, registeredEvents: [], revokedEvents: [] });
    }

    const current = foundRes.value.data;
    if (current.status === 'revoked') {
      return ok({ data: current, registeredEvents: [], revokedEvents: [] });
    }

    const updated: KeyRecord = {
      ...current,
      status: targetStatus,
      ...(targetStatus === 'revocation_pending' ? { pendingUntil: toIso(nowMs + REVOCATION_PENDING_MS) } : {}),
      ...(targetStatus === 'revoked' ? { revokedAt: payload.revokedAt ?? nowIso } : {}),
      revocationEffectiveFrom: clamped.value.effectiveFrom,
      earliestEvidenceAt: nowIso,
      effectiveFromClamped: clamped.value.clamped,
      revocationReason: payload.reason,
      revocationStatementCid: stmtCid,
      ...(finalCidsRes.value !== undefined ? { finalCids: [...finalCidsRes.value] } : {}),
      freshnessCheckedAt: nowIso,
      freshnessIssuedAt: nowIso,
      revision: foundRes.value.revision + 1,
    };
    const put = tx.repo(keyRecordRepo).put(foundRes.value.id, updated, { expectedRevision: foundRes.value.revision });
    if (!put.ok) return put;

    const revokedEvents: KeyRevokedEventPayload[] =
      targetStatus === 'revoked'
        ? [
            {
              keyRecordId: foundRes.value.id,
              keyId: current.keyId,
              ownerPrincipal: current.ownerPrincipal,
              purpose: current.purpose,
              relationship: current.relationship,
              reason: payload.reason,
              revokedAt: updated.revokedAt ?? nowIso,
              revocationEffectiveFrom: clamped.value.effectiveFrom,
              effectiveFromClamped: clamped.value.clamped,
              source: 'own',
            },
          ]
        : [];
    return ok({ data: updated, registeredEvents: [], revokedEvents });
  };

  const onPortableDocPublished: KeyManagementService['onPortableDocPublished'] = (tx, tenantId, payload) => {
    // origin own is ignored (handled by identity.device_key.*)
    if (payload.origin === 'own') {
      return ok({ data: { updated: 0 }, registeredEvents: [], revokedEvents: [] });
    }

    const nowMs = clock.now();
    const nowIso = toIso(nowMs);
    const relationship = payload.origin === 'relay_stored' ? 'relay_hosted' : 'counterparty';
    const source = payload.sourceRelayId ?? relayId;
    const issuedAt = payload.issuedAt ?? nowIso;
    const registeredEvents: KeyRegisteredEventPayload[] = [];
    const revokedEvents: KeyRevokedEventPayload[] = [];
    let updatedCount = 0;

    if (payload.addedKeys) {
      for (const added of payload.addedKeys) {
        // V02: never register agreement / X25519 keys
        if (added.algorithm === 'x25519' || added.purpose === 'agreement') {
          return err(securityKeyManagementErrors.make('SECURITY_KEY_UNAUTHORIZED', { params: { reason: 'agreement_key_forbidden' } }));
        }
        const rawPub = decodeAndValidatePublicKey('ed25519', added.publicKey);
        if (!rawPub) {
          return err(appError('VALIDATION_FAILED', { fields: [{ path: 'addedKeys.publicKey', code: 'INVALID_ED25519_KEY' }] }));
        }
        const keyId = computeKeyThumbprint(rawPub);
        const existingRes = findKeyRecordByKeyId(tx, keyId);
        if (!existingRes.ok) return existingRes;
        if (existingRes.value) {
          const cur = existingRes.value.data;
          const nextSources = [...new Set([...cur.freshnessSources, source])];
          const put = tx.repo(keyRecordRepo).put(
            existingRes.value.id,
            {
              ...cur,
              docSeq: Math.max(cur.docSeq ?? 0, payload.docSeq),
              docCid: payload.docCid,
              freshnessCheckedAt: nowIso,
              freshnessIssuedAt: issuedAt,
              freshnessSources: nextSources,
              revision: existingRes.value.revision + 1,
            },
            { expectedRevision: existingRes.value.revision },
          );
          if (!put.ok) return put;
          continue;
        }

        // V05: max 10 active device keys per principal
        const ownerKeys = tx.repo(keyRecordRepo).query({ where: { ownerPrincipal: payload.did, status: 'active' }, limit: 50 });
        if (!ownerKeys.ok) return ownerKeys;
        const activeDeviceKeys = ownerKeys.value.items.filter((r) => r.data.purpose === 'device_signing');
        if (activeDeviceKeys.length >= MAX_ACTIVE_DEVICE_KEYS_PER_PRINCIPAL) {
          return err(securityKeyManagementErrors.make('SECURITY_KEY_LIMIT', { params: { limit: MAX_ACTIVE_DEVICE_KEYS_PER_PRINCIPAL, ownerPrincipal: payload.did } }));
        }

        const permRevoked = tx.repo(revokedKeyRepo).get(keyId)?.data;
        const pendingFinalCids = tx.repo(keyMgmtMetaRepo).get(`final_cids:${keyId}`)?.data.finalCids;
        const id = nextId();
        const record: KeyRecord = {
          id,
          tenantId,
          keyId,
          publicKey: added.publicKey,
          algorithm: 'ed25519',
          purpose: 'device_signing',
          ownerPrincipal: payload.did,
          relationship,
          authority: 'f07_identity',
          status: permRevoked ? 'revoked' : payload.status === 'contested' ? 'contested' : 'active',
          docSeq: payload.docSeq,
          docCid: payload.docCid,
          notBefore: added.notBefore ?? nowIso,
          firstSeenAt: nowIso,
          ...(permRevoked
            ? {
                revokedAt: permRevoked.revokedAt,
                revocationStatementCid: permRevoked.revocationStatementCid,
                ...(permRevoked.reason !== undefined ? { revocationReason: permRevoked.reason } : {}),
                ...(permRevoked.revocationEffectiveFrom !== undefined ? { revocationEffectiveFrom: permRevoked.revocationEffectiveFrom } : {}),
                ...(permRevoked.effectiveFromClamped !== undefined ? { effectiveFromClamped: permRevoked.effectiveFromClamped } : {}),
              }
            : {}),
          ...(pendingFinalCids !== undefined ? { finalCids: [...pendingFinalCids] } : {}),
          freshnessCheckedAt: nowIso,
          freshnessIssuedAt: issuedAt,
          freshnessSources: [source],
          revision: 1,
        };
        const put = tx.repo(keyRecordRepo).put(id, record, { expectedRevision: 0 });
        if (!put.ok) return put;
        updatedCount += 1;
        registeredEvents.push({
          keyRecordId: id,
          keyId,
          publicKey: record.publicKey,
          algorithm: record.algorithm,
          purpose: record.purpose,
          ownerPrincipal: record.ownerPrincipal,
          relationship: record.relationship,
          authority: record.authority,
          docSeq: payload.docSeq,
        });
      }
    }

    if (payload.revokedKeys) {
      for (const rk of payload.revokedKeys) {
        let keyId = rk.keyId;
        if (!keyId && rk.publicKey) {
          const raw = decodeAndValidatePublicKey('ed25519', rk.publicKey);
          if (raw) keyId = computeKeyThumbprint(raw);
        }
        if (!keyId) continue;
        const reason: RevocationReason = rk.reason ?? 'compromised';
        const clamped = clampEffectiveFrom(rk.revokesEffectiveAt, nowMs, nowMs);
        if (!clamped.ok) return clamped;
        const stmtCid = rk.statementCid ?? payload.docCid;
        const finalCidsRes = validateFinalCids(reason, rk.finalCids);
        if (!finalCidsRes.ok) return finalCidsRes;

        const permRes = recordPermanentRevocation(tx, {
          keyHash: keyId,
          revokedAt: nowIso,
          revocationStatementCid: stmtCid,
          reason,
          ownerPrincipal: payload.did,
          revocationEffectiveFrom: clamped.value.effectiveFrom,
          earliestEvidenceAt: nowIso,
          effectiveFromClamped: clamped.value.clamped,
          ...(finalCidsRes.value !== undefined ? { finalCids: finalCidsRes.value } : {}),
        });
        if (!permRes.ok) return permRes;

        const foundRes = findKeyRecordByKeyId(tx, keyId);
        if (!foundRes.ok) return foundRes;
        if (foundRes.value && foundRes.value.data.status !== 'revoked') {
          const cur = foundRes.value.data;
          const updated: KeyRecord = {
            ...cur,
            status: 'revoked',
            docSeq: Math.max(cur.docSeq ?? 0, payload.docSeq),
            docCid: payload.docCid,
            revokedAt: nowIso,
            revocationEffectiveFrom: clamped.value.effectiveFrom,
            earliestEvidenceAt: nowIso,
            effectiveFromClamped: clamped.value.clamped,
            revocationReason: reason,
            revocationStatementCid: stmtCid,
            ...(reason === 'account_deleted' && finalCidsRes.value !== undefined
              ? { finalCids: [...finalCidsRes.value] }
              : { finalCids: undefined }),
            freshnessCheckedAt: nowIso,
            freshnessIssuedAt: issuedAt,
            freshnessSources: [...new Set([...cur.freshnessSources, source])],
            revision: foundRes.value.revision + 1,
          };
          const put = tx.repo(keyRecordRepo).put(foundRes.value.id, updated, { expectedRevision: foundRes.value.revision });
          if (!put.ok) return put;
          updatedCount += 1;
          revokedEvents.push({
            keyRecordId: foundRes.value.id,
            keyId: cur.keyId,
            ownerPrincipal: cur.ownerPrincipal,
            purpose: cur.purpose,
            relationship: cur.relationship,
            reason,
            revokedAt: nowIso,
            revocationEffectiveFrom: clamped.value.effectiveFrom,
            effectiveFromClamped: clamped.value.clamped,
            source,
          });
        }
      }
    }

    if (payload.status === 'contested') {
      const ownerKeys = tx.repo(keyRecordRepo).query({ where: { ownerPrincipal: payload.did }, limit: 50 });
      if (!ownerKeys.ok) return ownerKeys;
      for (const item of ownerKeys.value.items) {
        if (item.data.status === 'active' || item.data.status === 'revocation_pending') {
          const put = tx.repo(keyRecordRepo).put(
            item.id,
            {
              ...item.data,
              status: 'contested',
              docSeq: Math.max(item.data.docSeq ?? 0, payload.docSeq),
              docCid: payload.docCid,
              freshnessCheckedAt: nowIso,
              freshnessIssuedAt: issuedAt,
              revision: item.revision + 1,
            },
            { expectedRevision: item.revision },
          );
          if (!put.ok) return put;
          updatedCount += 1;
        }
      }
    }

    return ok({ data: { updated: updatedCount }, registeredEvents, revokedEvents });
  };

  const onPeerAdded: KeyManagementService['onPeerAdded'] = async (tx, tenantId, payload) => {
    let publicKey = payload.publicKey;
    let ownerPrincipal = payload.ownerPrincipal ?? payload.peerId;
    if (options.peerKeyPort) {
      const resolved = await options.peerKeyPort.resolveKey(payload.peerId);
      if (resolved) {
        publicKey = resolved.publicKey;
        if (resolved.ownerPrincipal) ownerPrincipal = resolved.ownerPrincipal;
      }
    }
    if (!publicKey) {
      return err(appError('NOT_FOUND', { params: { peerId: payload.peerId } }));
    }
    const rawPub = decodeAndValidatePublicKey('ed25519', publicKey);
    if (!rawPub) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'publicKey', code: 'INVALID_ED25519_KEY' }] }));
    }
    const keyId = computeKeyThumbprint(rawPub);
    const nowIso = clock.iso();
    const existingRes = findKeyRecordByKeyId(tx, keyId);
    if (!existingRes.ok) return existingRes;
    if (existingRes.value) {
      return ok({ data: existingRes.value.data, registeredEvents: [], revokedEvents: [] });
    }

    // T04: If revocation arrived BEFORE peer was added, record it immediately as revoked!
    const permRevoked = tx.repo(revokedKeyRepo).get(keyId)?.data;
    const id = nextId();
    const record: KeyRecord = {
      id,
      tenantId,
      keyId,
      publicKey,
      algorithm: 'ed25519',
      purpose: 'peer_relay',
      ownerPrincipal,
      relationship: 'peer_relay',
      authority: 'f11_peer_pin',
      status: permRevoked ? 'revoked' : 'active',
      notBefore: nowIso,
      firstSeenAt: nowIso,
      ...(permRevoked
        ? {
            revokedAt: permRevoked.revokedAt,
            revocationStatementCid: permRevoked.revocationStatementCid,
            ...(permRevoked.reason !== undefined ? { revocationReason: permRevoked.reason } : {}),
            ...(permRevoked.revocationEffectiveFrom !== undefined ? { revocationEffectiveFrom: permRevoked.revocationEffectiveFrom } : {}),
            ...(permRevoked.effectiveFromClamped !== undefined ? { effectiveFromClamped: permRevoked.effectiveFromClamped } : {}),
          }
        : {}),
      freshnessCheckedAt: nowIso,
      freshnessIssuedAt: nowIso,
      freshnessSources: [payload.peerId],
      revision: 1,
    };
    const put = tx.repo(keyRecordRepo).put(id, record, { expectedRevision: 0 });
    if (!put.ok) return put;

    return ok({
      data: record,
      registeredEvents: [
        {
          keyRecordId: id,
          keyId,
          publicKey: record.publicKey,
          algorithm: record.algorithm,
          purpose: record.purpose,
          ownerPrincipal: record.ownerPrincipal,
          relationship: record.relationship,
          authority: record.authority,
        },
      ],
      revokedEvents: [],
    });
  };

  const onPeerRemoved: KeyManagementService['onPeerRemoved'] = (tx, _tenantId, payload) => {
    const nowIso = clock.iso();
    const allRes = collectAllKeyRecords(tx);
    if (!allRes.ok) return allRes;
    let expired = 0;
    for (const rec of allRes.value) {
      if (rec.relationship !== 'peer_relay') continue;
      if (payload.keyId && rec.keyId !== payload.keyId) continue;
      if (!payload.keyId && rec.ownerPrincipal !== payload.peerId && !rec.freshnessSources.includes(payload.peerId)) continue;
      if (rec.status === 'revoked' || rec.status === 'expired') continue;
      const stored = tx.repo(keyRecordRepo).get(rec.id);
      if (!stored) continue;
      const put = tx.repo(keyRecordRepo).put(
        rec.id,
        {
          ...stored.data,
          status: 'expired',
          notAfter: nowIso,
          freshnessCheckedAt: nowIso,
          revision: stored.revision + 1,
        },
        { expectedRevision: stored.revision },
      );
      if (!put.ok) return put;
      expired += 1;
    }
    return ok({ expired });
  };

  const onRelayIdentityRotated: KeyManagementService['onRelayIdentityRotated'] = (tx, tenantId, payload) => {
    const nowIso = payload.at ?? clock.iso();
    const registeredEvents: KeyRegisteredEventPayload[] = [];
    const revokedEvents: KeyRevokedEventPayload[] = [];
    let changed = false;

    if (payload.change === 'rotated') {
      if (payload.retiredKeyId) {
        const retiredRes = findKeyRecordByKeyId(tx, payload.retiredKeyId);
        if (!retiredRes.ok) return retiredRes;
        if (retiredRes.value && retiredRes.value.data.status === 'active') {
          const put = tx.repo(keyRecordRepo).put(
            retiredRes.value.id,
            {
              ...retiredRes.value.data,
              status: 'expired',
              notAfter: nowIso,
              freshnessCheckedAt: nowIso,
              revision: retiredRes.value.revision + 1,
            },
            { expectedRevision: retiredRes.value.revision },
          );
          if (!put.ok) return put;
          changed = true;
        }
      }
      if (payload.newPublicKey) {
        const rawPub = decodeAndValidatePublicKey('ed25519', payload.newPublicKey);
        if (!rawPub) {
          return err(appError('VALIDATION_FAILED', { fields: [{ path: 'newPublicKey', code: 'INVALID_ED25519_KEY' }] }));
        }
        const keyId = computeKeyThumbprint(rawPub);
        if (tx.repo(revokedKeyRepo).get(keyId)) {
          return err(appError('CONFLICT_STATE', { params: { reason: 'key_permanently_revoked', keyId } }));
        }
        const existing = findKeyRecordByKeyId(tx, keyId);
        if (!existing.ok) return existing;
        if (!existing.value) {
          const id = nextId();
          const record: KeyRecord = {
            id,
            tenantId,
            keyId,
            publicKey: payload.newPublicKey,
            algorithm: 'ed25519',
            purpose: 'relay_transport',
            ownerPrincipal: payload.relayId,
            relationship: 'relay_owned',
            authority: 'f15_relay_identity',
            status: 'active',
            notBefore: nowIso,
            firstSeenAt: nowIso,
            freshnessCheckedAt: nowIso,
            freshnessIssuedAt: nowIso,
            freshnessSources: [payload.relayId],
            revision: 1,
          };
          const put = tx.repo(keyRecordRepo).put(id, record, { expectedRevision: 0 });
          if (!put.ok) return put;
          changed = true;
          registeredEvents.push({
            keyRecordId: id,
            keyId,
            publicKey: record.publicKey,
            algorithm: record.algorithm,
            purpose: record.purpose,
            ownerPrincipal: record.ownerPrincipal,
            relationship: record.relationship,
            authority: record.authority,
          });
        }
      }
      return ok({ data: { changed }, registeredEvents, revokedEvents });
    }

    // change === 'revoked'
    let targetKeyId = payload.revokedKeyId;
    if (!targetKeyId && payload.revokedPublicKey) {
      const raw = decodeAndValidatePublicKey('ed25519', payload.revokedPublicKey);
      if (raw) targetKeyId = computeKeyThumbprint(raw);
    }
    if (targetKeyId) {
      const reason: RevocationReason = payload.reason ?? 'compromised';
      const stmtCid = payload.statementCid ?? computeContentId(canonicalizeBytes({ relayId: payload.relayId, keyId: targetKeyId, at: nowIso }));
      const permRes = recordPermanentRevocation(tx, {
        keyHash: targetKeyId,
        revokedAt: nowIso,
        revocationStatementCid: stmtCid,
        reason,
        ownerPrincipal: payload.relayId,
        revocationEffectiveFrom: nowIso,
      });
      if (!permRes.ok) return permRes;

      const foundRes = findKeyRecordByKeyId(tx, targetKeyId);
      if (!foundRes.ok) return foundRes;
      if (foundRes.value && foundRes.value.data.status !== 'revoked') {
        const cur = foundRes.value.data;
        const put = tx.repo(keyRecordRepo).put(
          foundRes.value.id,
          {
            ...cur,
            status: 'revoked',
            revokedAt: nowIso,
            revocationEffectiveFrom: nowIso,
            revocationReason: reason,
            revocationStatementCid: stmtCid,
            freshnessCheckedAt: nowIso,
            freshnessIssuedAt: nowIso,
            revision: foundRes.value.revision + 1,
          },
          { expectedRevision: foundRes.value.revision },
        );
        if (!put.ok) return put;
        changed = true;
        revokedEvents.push({
          keyRecordId: foundRes.value.id,
          keyId: cur.keyId,
          ownerPrincipal: cur.ownerPrincipal,
          purpose: cur.purpose,
          relationship: cur.relationship,
          reason,
          revokedAt: nowIso,
          revocationEffectiveFrom: nowIso,
          effectiveFromClamped: false,
          source: payload.relayId,
        });
      }
    }

    return ok({ data: { changed }, registeredEvents, revokedEvents });
  };

  const sweepExpiredKeys: KeyManagementService['sweepExpiredKeys'] = (tx) => {
    const nowMs = clock.now();
    const nowIso = toIso(nowMs);
    const allRes = collectAllKeyRecords(tx);
    if (!allRes.ok) return allRes;
    let expiredCount = 0;
    for (const rec of allRes.value) {
      if (rec.status !== 'active') continue;
      if (evaluateEffectiveStatus(rec, nowMs) === 'expired') {
        const stored = tx.repo(keyRecordRepo).get(rec.id);
        if (!stored) continue;
        const put = tx.repo(keyRecordRepo).put(
          rec.id,
          { ...stored.data, status: 'expired', freshnessCheckedAt: nowIso, revision: stored.revision + 1 },
          { expectedRevision: stored.revision },
        );
        if (!put.ok) return put;
        expiredCount += 1;
      }
    }
    return ok({ expiredCount });
  };

  const purgeAgedKeyRecords: KeyManagementService['purgeAgedKeyRecords'] = (tx, olderThanIso) => {
    const cutoffMs = Date.parse(olderThanIso);
    if (!Number.isFinite(cutoffMs)) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'olderThanIso', code: 'INVALID_TIMESTAMP' }] }));
    }
    const allRes = collectAllKeyRecords(tx);
    if (!allRes.ok) return allRes;
    let purged = 0;
    for (const rec of allRes.value) {
      if (rec.status !== 'revoked' && rec.status !== 'expired') continue;
      const lastChange = rec.revokedAt ?? rec.notAfter ?? rec.freshnessCheckedAt;
      if (Date.parse(lastChange) <= cutoffMs) {
        const stored = tx.repo(keyRecordRepo).get(rec.id);
        if (!stored) continue;
        // Permanent revoked-key set is NEVER touched (T18).
        const rem = tx.repo(keyRecordRepo).remove(rec.id, { expectedRevision: stored.revision });
        if (!rem.ok) return rem;
        purged += 1;
      }
    }
    return ok({ purged });
  };

  const exportKeyState: KeyManagementService['exportKeyState'] = (scope) => {
    const allRes = collectAllKeyRecords(scope);
    if (!allRes.ok) return allRes;
    const revPage = scope.repo(revokedKeyRepo).query({ limit: 500 });
    if (!revPage.ok) return revPage;
    return ok({
      records: allRes.value,
      revokedKeys: revPage.value.items.map((r) => r.data),
    });
  };

  const importKeyState: KeyManagementService['importKeyState'] = (tx, tenantId, snapshot) => {
    const nowIso = clock.iso();
    let importedRevoked = 0;
    for (const rk of snapshot.revokedKeys) {
      const res = recordPermanentRevocation(tx, rk);
      if (!res.ok) return res;
      importedRevoked += 1;
    }
    let importedRecords = 0;
    for (const rec of snapshot.records) {
      const existing = tx.repo(keyRecordRepo).get(rec.id);
      if (existing) continue;
      const isCounterparty = rec.relationship === 'counterparty';
      // T15: imported counterparty freshness resets to unknown
      const normalized: KeyRecord = {
        ...rec,
        tenantId,
        ...(isCounterparty
          ? { freshnessIssuedAt: undefined, freshnessSources: [], freshnessCheckedAt: nowIso }
          : {}),
        revision: 1,
      };
      const put = tx.repo(keyRecordRepo).put(rec.id, normalized, { expectedRevision: 0 });
      if (!put.ok) return put;
      importedRecords += 1;
    }
    return ok({ importedRecords, importedRevoked });
  };

  return {
    register,
    revoke,
    recordRevocation,
    ingestList,
    getStatus,
    get,
    listRevocations,
    listOwn,
    onDeviceKeyAdded,
    onDeviceKeyRevoked,
    onPortableDocPublished,
    onPeerAdded,
    onPeerRemoved,
    onRelayIdentityRotated,
    sweepExpiredKeys,
    purgeAgedKeyRecords,
    exportKeyState,
    importKeyState,
  };
}
