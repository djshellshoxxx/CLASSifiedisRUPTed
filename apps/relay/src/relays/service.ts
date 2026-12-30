// Core service for F15.S02.M01 (PS-118) Relay Service: self-certifying Ed25519 relay identity,
// key rotation chain, CLI-only revocation with compromise successor linkage, well-known document
// with inverted WellKnownSectionPort registration, signed receipts, and process lifecycle status.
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
  type Origin,
  type ReadScope,
  type Result,
  type WriteScope,
} from '@classrup/kernel';
import {
  decodeBase64url,
  ed25519GetPublicKey,
  ed25519Sign,
  encodeBase64url,
  sha256Base64url,
  type Secret,
} from '@classrup/security';
import { platformRelayErrors } from './errors.ts';
import {
  MAX_RESTORE_ANNOUNCEMENTS_SERVED,
  MAX_WELL_KNOWN_SECTION_BYTES,
  ROTATION_COOLDOWN_MS,
  createMemoryRelayKeyMaterialPort,
  deriveRelayId,
  formatRelayKeyId,
  relayIdentityMachine,
  relayIdentityMetaRepo,
  relayIdentityRepo,
  relayProcessMachine,
  signRelayReceipt,
  signRelayRevocationStatement,
  signRelayRotationStatement,
  statementCidOf,
  type GetRelayIdentityInput,
  type NewIdentityHook,
  type ReceiptPort,
  type RelayIdentityDocument,
  type RelayIdentityMeta,
  type RelayIdentityRecord,
  type RelayIdentityRotatedEventPayload,
  type RelayKeyMaterialPort,
  type RelayProcessState,
  type RelayReceipt,
  type RelayRestoreAnnouncement,
  type RelaySignerPort,
  type RelayStatusOutput,
  type RevokeRelayIdentityInput,
  type RevokeRelayIdentityOutput,
  type RotateRelayIdentityInput,
  type RotateRelayIdentityOutput,
  type WellKnownSectionPort,
} from './types.ts';

const META_ID = 'relay_identity_meta';
const TEXT_ENCODER = new TextEncoder();

export interface DispatcherStatusSnapshot {
  readonly lagMs: number;
  readonly deadLetters: number;
  readonly lastBatchAt: string | null;
}

export interface RelayServiceOptions {
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly metrics?: MetricsRegistry;
  readonly nextId?: () => string;
  readonly keyMaterial?: RelayKeyMaterialPort;
  readonly displayName?: string;
  readonly publicUrl?: string;
  readonly softwareName?: string;
  readonly softwareVersion?: string;
  readonly features?: readonly string[];
  readonly getDispatcherStatus?: () => Promise<DispatcherStatusSnapshot> | DispatcherStatusSnapshot;
  /** Optional explicit check for local CLI access (required for platform.relay_identity.revoke). */
  readonly isLocalCliAccess?: (actor: Actor, origin?: Origin) => boolean;
}

export interface RelayServiceMutation<T> {
  readonly data: T;
  readonly rotatedEvent?: RelayIdentityRotatedEventPayload;
}

export interface RelayService {
  /** Idempotently initializes the genesis RelayIdentity if absent; verifies key material matches if present. */
  initGenesisIdentity(
    tx: WriteScope,
    params?: { readonly displayName?: string; readonly publicUrl?: string },
  ): Result<RelayIdentityRecord, AppError>;
  /** Rotates the active relay key, signing classrup.platform.relay_rotation/v1 with the previous key (V10, V11). */
  rotate(
    tx: WriteScope,
    actor: Actor,
    input: RotateRelayIdentityInput,
  ): Result<RelayServiceMutation<RotateRelayIdentityOutput>, AppError>;
  /** Revokes an active or retired relay key (local CLI only; exempt from 24h cooldown; generates pending successor on compromise). */
  revoke(
    tx: WriteScope,
    actor: Actor,
    input: RevokeRelayIdentityInput,
    origin?: Origin,
  ): Result<RelayServiceMutation<RevokeRelayIdentityOutput>, AppError>;
  /** Activates pending successor genesis key (or fresh key), links predecessorRelayId, and runs registered NewIdentityHooks. */
  initNewIdentity(
    tx: WriteScope,
    params?: { readonly displayName?: string; readonly publicUrl?: string },
  ): Promise<Result<{ readonly identity: RelayIdentityRecord; readonly announcement?: RelayRestoreAnnouncement }, AppError>>;
  /** Public identity document served at /.well-known/classrup-relay.json and platform.relay_identity.get. */
  getIdentity(scope: ReadScope, input?: GetRelayIdentityInput): Promise<Result<RelayIdentityDocument, AppError>>;
  /** Operator status query (relay_operator or admin only). */
  getStatus(scope: ReadScope, actor: Actor): Promise<Result<RelayStatusOutput, AppError>>;
  /** Appends a verified restore announcement (classrup.platform.relay_restore/v1) and optionally advances receipt epoch. */
  recordRestoreAnnouncement(
    tx: WriteScope,
    announcement: RelayRestoreAnnouncement,
    options?: { readonly incrementEpoch?: boolean },
  ): Result<RelayIdentityMeta, AppError>;
  /** Issues a signed classrup.platform.relay_receipt/v1 incrementing the transactional receipt sequence. */
  readonly receiptPort: ReceiptPort;
  /** Signs bytes with the active relay identity key under a context prefix without exposing the seed. */
  createSignerPort(scope: ReadScope): RelaySignerPort;
  /** Inverted registration for named well-known sections; duplicate section names are refused. */
  registerWellKnownSection(section: WellKnownSectionPort): Result<void, AppError>;
  /** Inverted registration for F15.S03.M03 NewIdentityHook. */
  registerNewIdentityHook(hook: NewIdentityHook): void;
  /** Process lifecycle transitions: starting -> ready -> draining -> stopped. */
  transitionState(event: 'ready' | 'fail_start' | 'drain' | 'stop'): Result<RelayProcessState, AppError>;
  readonly state: () => RelayProcessState;
  readonly keyMaterial: RelayKeyMaterialPort;
}

function hasRelayOperatorRole(actor: Actor): boolean {
  if (actor.kind === 'system') return true;
  if (actor.kind === 'anonymous') return false;
  return actor.roles.includes('relay_operator') || actor.roles.includes('admin');
}

function revealSeedBytes(seed: Secret): Uint8Array {
  return decodeBase64url(seed.reveal(), 32);
}

function defaultIsLocalCliAccess(actor: Actor, origin?: Origin): boolean {
  if (origin === 'remote') return false;
  if (actor.kind === 'system') return true;
  return origin === 'local' && hasRelayOperatorRole(actor);
}

function collectIdentityRows(scope: ReadScope): Result<RelayIdentityRecord[], AppError> {
  const out: RelayIdentityRecord[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = scope.repo(relayIdentityRepo).query({ cursor, limit: 200 });
    if (!page.ok) return page;
    for (const item of page.value.items) out.push(item.data);
    if (!page.value.nextCursor) break;
    cursor = page.value.nextCursor;
  }
  return ok(out);
}

export function createRelayService(options: RelayServiceOptions = {}): RelayService {
  const clock = options.clock ?? createSystemClock();
  const idGen = createUuidV7Generator({ now: () => clock.now() });
  const nextId = options.nextId ?? (() => idGen.next());
  const keyMaterial = options.keyMaterial ?? createMemoryRelayKeyMaterialPort();
  const defaultDisplayName = options.displayName ?? 'ClassRupted Relay';
  const defaultPublicUrl = options.publicUrl ?? 'https://relay.local';
  const softwareName = options.softwareName ?? 'classrup-relay';
  const softwareVersion = options.softwareVersion ?? '0.1.0';
  const features = options.features ?? ['federation', 'backups', 'recovery', 'incidents'];
  const checkLocalCli = options.isLocalCliAccess ?? defaultIsLocalCliAccess;

  const startedAtMs = clock.now();
  let processState: RelayProcessState = 'starting';
  const wellKnownSections = new Map<string, WellKnownSectionPort>();
  const newIdentityHooks: NewIdentityHook[] = [];

  const createPreSignedCert = (
    relayId: string,
    keyId: string,
    seed: Secret,
    createdAt: string,
  ) =>
    signRelayRevocationStatement(
      {
        relayId,
        keyId,
        revokedAt: createdAt,
        reason: 'compromised',
      },
      revealSeedBytes(seed),
    );

  const findActiveKey = (scope: ReadScope): Result<{ readonly id: string; readonly revision: number; readonly data: RelayIdentityRecord } | undefined, AppError> => {
    const page = scope.repo(relayIdentityRepo).query({ where: { status: 'active' }, limit: 10 });
    if (!page.ok) return page;
    const active = page.value.items[0];
    return ok(active ? { id: active.id, revision: active.revision, data: active.data } : undefined);
  };

  const findByKeyId = (scope: ReadScope, keyId: string): Result<{ readonly id: string; readonly revision: number; readonly data: RelayIdentityRecord } | undefined, AppError> => {
    const page = scope.repo(relayIdentityRepo).query({ where: { keyId }, limit: 10 });
    if (!page.ok) return page;
    const hit = page.value.items[0];
    return ok(hit ? { id: hit.id, revision: hit.revision, data: hit.data } : undefined);
  };

  const initGenesisIdentity: RelayService['initGenesisIdentity'] = (tx, params = {}) => {
    const activeRes = findActiveKey(tx);
    if (!activeRes.ok) return activeRes;
    if (activeRes.value) {
      // V08: key file must exist and its public key must equal the stored active key
      const seed = keyMaterial.getSeed(activeRes.value.data.keyId);
      if (!seed) {
        return err(platformRelayErrors.make('PLATFORM_RELAY_IDENTITY_MISSING', { params: { keyId: activeRes.value.data.keyId } }));
      }
      const derivedB64 = encodeBase64url(ed25519GetPublicKey(revealSeedBytes(seed)));
      if (derivedB64 !== activeRes.value.data.publicKey) {
        return err(platformRelayErrors.make('PLATFORM_RELAY_IDENTITY_MISSING', { params: { reason: 'public_key_mismatch' } }));
      }
      return ok(activeRes.value.data);
    }

    // If identity rows exist (e.g. active key was revoked) refuse silent genesis creation!
    const existingRows = collectIdentityRows(tx);
    if (!existingRows.ok) return existingRows;
    if (existingRows.value.length > 0) {
      return err(platformRelayErrors.make('PLATFORM_RELAY_IDENTITY_MISSING', { params: { reason: 'no_active_key_use_new_identity' } }));
    }

    const nowIso = clock.iso();
    const pair = keyMaterial.generateKeyPair();
    const relayId = deriveRelayId(pair.publicKey);
    const keyId = formatRelayKeyId(relayId, 1);
    const cert = createPreSignedCert(relayId, keyId, pair.seed, nowIso);
    keyMaterial.storeKey(keyId, pair.seed, cert);

    const displayName = params.displayName ?? defaultDisplayName;
    const publicUrl = params.publicUrl ?? defaultPublicUrl;
    const id = nextId();
    const record: RelayIdentityRecord = {
      id,
      relayId,
      keyId,
      seq: 1,
      publicKey: pair.publicKeyB64,
      status: 'active',
      displayName,
      publicUrl,
      createdAt: nowIso,
      revision: 1,
    };

    const putRow = tx.repo(relayIdentityRepo).put(id, record, { expectedRevision: 0 });
    if (!putRow.ok) return putRow;

    const meta: RelayIdentityMeta = {
      id: META_ID,
      currentRelayId: relayId,
      displayName,
      publicUrl,
      receiptEpoch: 0,
      receiptSeq: 0,
      restoreAnnouncements: [],
    };
    const existingMeta = tx.repo(relayIdentityMetaRepo).get(META_ID);
    const putMeta = tx.repo(relayIdentityMetaRepo).put(META_ID, meta, { expectedRevision: existingMeta?.revision ?? 0 });
    if (!putMeta.ok) return putMeta;

    return ok(record);
  };

  const rotate: RelayService['rotate'] = (tx, actor, input) => {
    if (!hasRelayOperatorRole(actor)) {
      return err(appError('FORBIDDEN', { params: { reason: 'relay_operator_or_admin_required' } }));
    }

    const activeRes = findActiveKey(tx);
    if (!activeRes.ok) return activeRes;
    if (!activeRes.value) {
      return err(platformRelayErrors.make('PLATFORM_RELAY_IDENTITY_MISSING', { params: { reason: 'no_active_key' } }));
    }
    const active = activeRes.value;

    // V10: expectedRevision matches stored active key revision
    if (active.revision !== input.expectedRevision) {
      return err(appError('CONFLICT_REVISION', { params: { expected: input.expectedRevision, currentRevision: active.revision } }));
    }

    // V11: at most 1 rotation per 24 h (86,400,000 ms)
    const nowMs = clock.now();
    const nowIso = toIso(nowMs);
    const metaRec = tx.repo(relayIdentityMetaRepo).get(META_ID);
    if (metaRec?.data.lastRotatedAt) {
      const elapsed = nowMs - Date.parse(metaRec.data.lastRotatedAt);
      if (elapsed < ROTATION_COOLDOWN_MS) {
        return err(appError('RATE_LIMITED', { params: { retryAfterMs: ROTATION_COOLDOWN_MS - elapsed } }));
      }
    }

    const prevSeed = keyMaterial.getSeed(active.data.keyId);
    if (!prevSeed) {
      return err(platformRelayErrors.make('PLATFORM_RELAY_IDENTITY_MISSING', { params: { keyId: active.data.keyId } }));
    }

    // Check transition active -> retired
    const retireTrans = relayIdentityMachine.next(active.data.status, 'retire');
    if (!retireTrans.ok) return retireTrans;

    const nextSeq = active.data.seq + 1;
    const nextPair = keyMaterial.generateKeyPair();
    const newKeyId = formatRelayKeyId(active.data.relayId, nextSeq);
    const rotationStatement = signRelayRotationStatement(
      {
        relayId: active.data.relayId,
        prevKeyId: active.data.keyId,
        newKeyId,
        newPublicKey: nextPair.publicKeyB64,
        seq: nextSeq,
        rotatedAt: nowIso,
        reason: input.reason,
      },
      revealSeedBytes(prevSeed),
    );
    const rotationStatementCid = statementCidOf(rotationStatement);

    const newCert = createPreSignedCert(active.data.relayId, newKeyId, nextPair.seed, nowIso);
    keyMaterial.storeKey(newKeyId, nextPair.seed, newCert);

    // Retire old key
    const retiredRecord: RelayIdentityRecord = {
      ...active.data,
      status: 'retired',
      retiredAt: nowIso,
      revision: active.revision + 1,
    };
    const putRetired = tx.repo(relayIdentityRepo).put(active.id, retiredRecord, { expectedRevision: active.revision });
    if (!putRetired.ok) return putRetired;

    // Insert new active key
    const newId = nextId();
    const newRecord: RelayIdentityRecord = {
      id: newId,
      relayId: active.data.relayId,
      keyId: newKeyId,
      seq: nextSeq,
      publicKey: nextPair.publicKeyB64,
      status: 'active',
      prevKeyId: active.data.keyId,
      displayName: active.data.displayName,
      publicUrl: active.data.publicUrl,
      createdAt: nowIso,
      rotationStatement,
      revision: 1,
    };
    const putNew = tx.repo(relayIdentityRepo).put(newId, newRecord, { expectedRevision: 0 });
    if (!putNew.ok) return putNew;

    // Update meta lastRotatedAt
    const nextMeta: RelayIdentityMeta = metaRec
      ? { ...metaRec.data, lastRotatedAt: nowIso }
      : {
          id: META_ID,
          currentRelayId: active.data.relayId,
          displayName: active.data.displayName,
          publicUrl: active.data.publicUrl,
          receiptEpoch: 0,
          receiptSeq: 0,
          lastRotatedAt: nowIso,
          restoreAnnouncements: [],
        };
    const putMeta = tx.repo(relayIdentityMetaRepo).put(META_ID, nextMeta, { expectedRevision: metaRec?.revision ?? 0 });
    if (!putMeta.ok) return putMeta;

    return ok({
      data: {
        keyId: newKeyId,
        publicKey: nextPair.publicKeyB64,
        retiredKeyId: active.data.keyId,
        rotationStatementCid,
      },
      rotatedEvent: {
        relayId: active.data.relayId,
        change: 'rotated',
        newKeyId,
        retiredKeyId: active.data.keyId,
        reason: input.reason,
        at: nowIso,
      },
    });
  };

  const revoke: RelayService['revoke'] = (tx, actor, input, origin) => {
    // Local CLI with filesystem access ONLY; never callable over HTTP (remote).
    if (!checkLocalCli(actor, origin)) {
      return err(appError('FORBIDDEN', { params: { reason: 'local_cli_access_required' } }));
    }

    const foundRes = findByKeyId(tx, input.keyId);
    if (!foundRes.ok) return foundRes;
    if (!foundRes.value) {
      return err(appError('NOT_FOUND', { params: { keyId: input.keyId } }));
    }
    const target = foundRes.value;

    // V10: expectedRevision check
    if (target.revision !== input.expectedRevision) {
      return err(appError('CONFLICT_REVISION', { params: { expected: input.expectedRevision, currentRevision: target.revision } }));
    }

    // Idempotent when already revoked with matching revision
    if (target.data.status === 'revoked' && target.data.revocationStatement && target.data.revokedAt) {
      const activeRemRes = findActiveKey(tx);
      if (!activeRemRes.ok) return activeRemRes;
      return ok({
        data: {
          keyId: target.data.keyId,
          revokedAt: target.data.revokedAt,
          revocationStatementCid: statementCidOf(target.data.revocationStatement),
          activeKeyRemaining: activeRemRes.value !== undefined,
          ...(target.data.revocationStatement.successorRelayId !== undefined
            ? { successorRelayId: target.data.revocationStatement.successorRelayId }
            : {}),
        },
      });
    }

    const trans = relayIdentityMachine.next(target.data.status, 'revoke');
    if (!trans.ok) return trans;

    const nowIso = clock.iso();
    let successorRelayId: string | undefined;
    let revocationStatement;

    if (input.useCertificate === true) {
      const cert = keyMaterial.getRevocationCertificate(target.data.keyId);
      if (!cert) {
        return err(platformRelayErrors.make('PLATFORM_RELAY_IDENTITY_MISSING', { params: { reason: 'revocation_certificate_missing' } }));
      }
      revocationStatement = cert;
    } else {
      const seed = keyMaterial.getSeed(target.data.keyId);
      if (!seed) {
        return err(platformRelayErrors.make('PLATFORM_RELAY_IDENTITY_MISSING', { params: { reason: 'key_file_missing_use_certificate' } }));
      }
      if (input.reason === 'compromised') {
        // Generate pending successor genesis key first and name its successorRelayId in the revocation statement
        const successorPair = keyMaterial.generateKeyPair();
        successorRelayId = deriveRelayId(successorPair.publicKey);
        keyMaterial.setPendingSuccessor({
          relayId: successorRelayId,
          seed: successorPair.seed,
          publicKey: successorPair.publicKey,
          publicKeyB64: successorPair.publicKeyB64,
          predecessorRelayId: target.data.relayId,
        });
      }
      revocationStatement = signRelayRevocationStatement(
        {
          relayId: target.data.relayId,
          keyId: target.data.keyId,
          revokedAt: nowIso,
          reason: input.reason,
          ...(successorRelayId !== undefined ? { successorRelayId } : {}),
        },
        revealSeedBytes(seed),
      );
    }

    const revocationStatementCid = statementCidOf(revocationStatement);
    const revokedRecord: RelayIdentityRecord = {
      ...target.data,
      status: 'revoked',
      revokedAt: nowIso,
      revokeReason: input.reason,
      revocationStatement,
      revision: target.revision + 1,
    };
    const putRevoked = tx.repo(relayIdentityRepo).put(target.id, revokedRecord, { expectedRevision: target.revision });
    if (!putRevoked.ok) return putRevoked;

    // Destroy compromised/revoked key seed from live material
    keyMaterial.deleteSeed(target.data.keyId);

    const activeRemRes = findActiveKey(tx);
    if (!activeRemRes.ok) return activeRemRes;

    options.logger?.warn('identity.revoked', { keyId: target.data.keyId, reason: input.reason });

    return ok({
      data: {
        keyId: target.data.keyId,
        revokedAt: nowIso,
        revocationStatementCid,
        activeKeyRemaining: activeRemRes.value !== undefined,
        ...(successorRelayId !== undefined ? { successorRelayId } : {}),
      },
      rotatedEvent: {
        relayId: target.data.relayId,
        change: 'revoked',
        revokedKeyId: target.data.keyId,
        reason: input.reason,
        at: nowIso,
      },
    });
  };

  const initNewIdentity: RelayService['initNewIdentity'] = async (tx, params = {}) => {
    const nowIso = clock.iso();
    const prevMeta = tx.repo(relayIdentityMetaRepo).get(META_ID);
    const allRowsRes = collectIdentityRows(tx);
    if (!allRowsRes.ok) return allRowsRes;

    // Retire/revoke check: any still-active key of old identity must not stay active
    const oldActive = allRowsRes.value.find((r) => r.status === 'active');
    if (oldActive) {
      return err(appError('CONFLICT_STATE', { params: { reason: 'active_key_still_present', keyId: oldActive.keyId } }));
    }

    const pending = keyMaterial.consumePendingSuccessor();
    const predecessorRelayId =
      pending?.predecessorRelayId ?? prevMeta?.data.currentRelayId ?? allRowsRes.value[0]?.relayId;
    const predecessorRevokedAt = allRowsRes.value
      .filter((r) => r.relayId === predecessorRelayId && r.revokedAt !== undefined)
      .map((r) => r.revokedAt!)
      .sort()
      .at(-1);

    const pair = pending
      ? { seed: pending.seed, publicKey: pending.publicKey, publicKeyB64: pending.publicKeyB64 }
      : keyMaterial.generateKeyPair();
    const relayId = pending?.relayId ?? deriveRelayId(pair.publicKey);
    const keyId = formatRelayKeyId(relayId, 1);
    const cert = createPreSignedCert(relayId, keyId, pair.seed, nowIso);
    keyMaterial.storeKey(keyId, pair.seed, cert);

    const displayName = params.displayName ?? prevMeta?.data.displayName ?? defaultDisplayName;
    const publicUrl = params.publicUrl ?? prevMeta?.data.publicUrl ?? defaultPublicUrl;
    const id = nextId();
    const identity: RelayIdentityRecord = {
      id,
      relayId,
      keyId,
      seq: 1,
      publicKey: pair.publicKeyB64,
      status: 'active',
      displayName,
      publicUrl,
      createdAt: nowIso,
      ...(predecessorRelayId !== undefined ? { predecessorRelayId } : {}),
      revision: 1,
    };

    const putRow = tx.repo(relayIdentityRepo).put(id, identity, { expectedRevision: 0 });
    if (!putRow.ok) return putRow;

    const announcements: RelayRestoreAnnouncement[] = [];
    if (predecessorRelayId && newIdentityHooks.length > 0) {
      for (const hook of newIdentityHooks) {
        const ann = await hook({
          relayId,
          keyId,
          predecessorRelayId,
          ...(predecessorRevokedAt !== undefined ? { predecessorRevokedAt } : {}),
          announcedAt: nowIso,
          signWithGenesisKey: (bytes) => ed25519Sign(bytes, revealSeedBytes(pair.seed)),
        });
        announcements.push(ann);
      }
    }

    const nextMeta: RelayIdentityMeta = {
      id: META_ID,
      currentRelayId: relayId,
      displayName,
      publicUrl,
      ...(predecessorRelayId !== undefined ? { predecessorRelayId } : {}),
      receiptEpoch: 0,
      receiptSeq: 0,
      restoreAnnouncements: announcements.slice(-MAX_RESTORE_ANNOUNCEMENTS_SERVED),
    };
    const putMeta = tx.repo(relayIdentityMetaRepo).put(META_ID, nextMeta, { expectedRevision: prevMeta?.revision ?? 0 });
    if (!putMeta.ok) return putMeta;

    return ok({
      identity,
      ...(announcements[0] !== undefined ? { announcement: announcements[0] } : {}),
    });
  };

  const getIdentity: RelayService['getIdentity'] = async (scope, input = {}) => {
    const metaRec = scope.repo(relayIdentityMetaRepo).get(META_ID);
    const rowsRes = collectIdentityRows(scope);
    if (!rowsRes.ok) return rowsRes;

    const includeRetired = input.includeRetired !== false;
    const currentRelayId = metaRec?.data.currentRelayId ?? rowsRes.value.find((r) => r.status === 'active')?.relayId ?? rowsRes.value[0]?.relayId;
    if (!currentRelayId) {
      return err(platformRelayErrors.make('PLATFORM_RELAY_IDENTITY_MISSING', { params: { reason: 'not_initialized' } }));
    }

    const relayRows = rowsRes.value
      .filter((r) => r.relayId === currentRelayId)
      .filter((r) => includeRetired || r.status !== 'retired')
      // Only publish non-genesis keys together with their signed rotation statement (spec line 167)
      .filter((r) => r.seq === 1 || r.rotationStatement !== undefined)
      .sort((a, b) => b.seq - a.seq);

    const sections: Record<string, unknown> = {};
    for (const [name, provider] of wellKnownSections.entries()) {
      try {
        const value = await provider.read();
        const bytes = TEXT_ENCODER.encode(JSON.stringify(value));
        if (bytes.length <= MAX_WELL_KNOWN_SECTION_BYTES) {
          sections[name] = value;
        }
      } catch {
        // Failing or oversized section provider is omitted without breaking identity document (spec line 169)
      }
    }

    return ok({
      relayId: currentRelayId,
      displayName: metaRec?.data.displayName ?? defaultDisplayName,
      publicUrl: metaRec?.data.publicUrl ?? defaultPublicUrl,
      ...(metaRec?.data.predecessorRelayId !== undefined ? { predecessorRelayId: metaRec.data.predecessorRelayId } : {}),
      keys: relayRows.map((r) => ({
        keyId: r.keyId,
        seq: r.seq,
        publicKey: r.publicKey,
        status: r.status,
        ...(r.prevKeyId !== undefined ? { prevKeyId: r.prevKeyId } : {}),
        createdAt: r.createdAt,
        ...(r.retiredAt !== undefined ? { retiredAt: r.retiredAt } : {}),
        ...(r.revokedAt !== undefined ? { revokedAt: r.revokedAt } : {}),
        ...(r.rotationStatement !== undefined ? { rotationStatement: r.rotationStatement } : {}),
        ...(r.revocationStatement !== undefined ? { revocationStatement: r.revocationStatement } : {}),
      })),
      restoreAnnouncements: (metaRec?.data.restoreAnnouncements ?? []).slice(-MAX_RESTORE_ANNOUNCEMENTS_SERVED),
      receiptEpoch: metaRec?.data.receiptEpoch ?? 0,
      software: { name: softwareName, version: softwareVersion },
      features: [...features],
      sections,
    });
  };

  const getStatus: RelayService['getStatus'] = async (scope, actor) => {
    if (!hasRelayOperatorRole(actor)) {
      return err(appError('FORBIDDEN', { params: { reason: 'relay_operator_or_admin_required' } }));
    }
    const activeRes = findActiveKey(scope);
    if (!activeRes.ok) return activeRes;
    const dispatcher = options.getDispatcherStatus
      ? await options.getDispatcherStatus()
      : { lagMs: 0, deadLetters: 0, lastBatchAt: null };

    return ok({
      state: processState,
      uptimeMs: Math.max(0, clock.now() - startedAtMs),
      nodeVersion: process.versions.node,
      sqliteDriver: 'node:sqlite',
      dispatcher,
      draining: processState === 'draining',
      activeKeyId: activeRes.value?.data.keyId ?? null,
    });
  };

  const recordRestoreAnnouncement: RelayService['recordRestoreAnnouncement'] = (tx, announcement, opts = {}) => {
    const metaRec = tx.repo(relayIdentityMetaRepo).get(META_ID);
    if (!metaRec) {
      return err(platformRelayErrors.make('PLATFORM_RELAY_IDENTITY_MISSING'));
    }
    // Idempotent by (relayId, epoch)
    const exists = metaRec.data.restoreAnnouncements.some(
      (a) => a.relayId === announcement.relayId && a.epoch === announcement.epoch,
    );
    const nextAnnouncements = exists
      ? metaRec.data.restoreAnnouncements
      : [...metaRec.data.restoreAnnouncements, announcement].slice(-MAX_RESTORE_ANNOUNCEMENTS_SERVED);
    const nextEpoch = opts.incrementEpoch ? Math.max(metaRec.data.receiptEpoch + 1, announcement.epoch) : Math.max(metaRec.data.receiptEpoch, announcement.epoch);
    const nextMeta: RelayIdentityMeta = {
      ...metaRec.data,
      receiptEpoch: nextEpoch,
      restoreAnnouncements: nextAnnouncements,
    };
    const put = tx.repo(relayIdentityMetaRepo).put(META_ID, nextMeta, { expectedRevision: metaRec.revision });
    return put.ok ? ok(nextMeta) : put;
  };

  const receiptPort: ReceiptPort = {
    issue(tx, params) {
      const activeRes = findActiveKey(tx);
      if (!activeRes.ok) return activeRes;
      if (!activeRes.value) {
        return err(platformRelayErrors.make('PLATFORM_RELAY_IDENTITY_MISSING', { params: { reason: 'no_active_key' } }));
      }
      const seed = keyMaterial.getSeed(activeRes.value.data.keyId);
      if (!seed) {
        return err(platformRelayErrors.make('PLATFORM_RELAY_IDENTITY_MISSING', { params: { keyId: activeRes.value.data.keyId } }));
      }
      const metaRec = tx.repo(relayIdentityMetaRepo).get(META_ID);
      if (!metaRec) {
        return err(platformRelayErrors.make('PLATFORM_RELAY_IDENTITY_MISSING'));
      }
      const nextSeq = metaRec.data.receiptSeq + 1;
      const putMeta = tx.repo(relayIdentityMetaRepo).put(
        META_ID,
        { ...metaRec.data, receiptSeq: nextSeq },
        { expectedRevision: metaRec.revision },
      );
      if (!putMeta.ok) return putMeta;

      const receipt = signRelayReceipt(
        {
          relayId: activeRes.value!.data.relayId,
          keyId: activeRes.value!.data.keyId,
          destination: params.destination,
          digest: `sha256-${sha256Base64url(params.bodyBytes)}`,
          ...(params.cid !== undefined ? { cid: params.cid } : {}),
          receivedAt: clock.iso(),
          epoch: metaRec.data.receiptEpoch,
          seq: nextSeq,
        },
        revealSeedBytes(seed),
      );
      return ok(receipt);
    },
  };

  const createSignerPort: RelayService['createSignerPort'] = (scope) => ({
    async sign(context, bytes) {
      const activeRes = findActiveKey(scope);
      if (!activeRes.ok) return activeRes;
      if (!activeRes.value) return err(platformRelayErrors.make('PLATFORM_RELAY_IDENTITY_MISSING'));
      const seed = keyMaterial.getSeed(activeRes.value.data.keyId);
      if (!seed) return err(platformRelayErrors.make('PLATFORM_RELAY_IDENTITY_MISSING'));
      const prefix = TEXT_ENCODER.encode(`${context}\n`);
      const payload = new Uint8Array(prefix.length + bytes.length);
      payload.set(prefix, 0);
      payload.set(bytes, prefix.length);
      const sig = encodeBase64url(ed25519Sign(payload, revealSeedBytes(seed)));
      return ok({ keyId: activeRes.value.data.keyId, sig });
    },
  });

  const registerWellKnownSection: RelayService['registerWellKnownSection'] = (section) => {
    if (wellKnownSections.has(section.sectionName)) {
      return err(appError('CONFLICT_STATE', { params: { reason: 'duplicate_well_known_section', sectionName: section.sectionName } }));
    }
    wellKnownSections.set(section.sectionName, section);
    return ok(undefined);
  };

  const registerNewIdentityHook: RelayService['registerNewIdentityHook'] = (hook) => {
    newIdentityHooks.push(hook);
  };

  const transitionState: RelayService['transitionState'] = (event) => {
    const next = relayProcessMachine.next(processState, event);
    if (!next.ok) return next;
    processState = next.value;
    return ok(processState);
  };

  return {
    initGenesisIdentity,
    rotate,
    revoke,
    initNewIdentity,
    getIdentity,
    getStatus,
    recordRestoreAnnouncement,
    receiptPort,
    createSignerPort,
    registerWellKnownSection,
    registerNewIdentityHook,
    transitionState,
    state: () => processState,
    keyMaterial,
  };
}
