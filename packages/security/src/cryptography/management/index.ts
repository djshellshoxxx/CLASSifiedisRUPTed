// Commands, queries, events, subscribers, and runtime bundle for F16.S02.M02 (PS-129) Key Registry & Revocation.
// Every defineCommand / defineQuery places literal `name` and `module: 'F16.S02.M02'` at the top
// within the first 800 characters for static recognition by tools/status/status.mjs.
import {
  defineCommand,
  defineEvent,
  defineQuery,
  defineSubscriber,
  ok,
  z,
  type Emit,
} from '@classrup/kernel';
import { securityKeyManagementErrors, type SecurityKeyManagementErrorCode } from './errors.ts';
import {
  createKeyManagementService,
  type IngestRevocationListOutput,
  type KeyManagementService,
  type KeyManagementServiceOptions,
  type RecordRevocationOutput,
  type RegisterKeyOutput,
  type RevokeKeyOutput,
} from './service.ts';
import {
  CID_PATTERN,
  DAILY_RELAY_KEY_REGISTER_LIMIT,
  DAILY_REVOCATION_RECORD_LIMIT_PER_SOURCE,
  DEVICE_REVOCATION_REASONS,
  EFFECTIVE_FROM_MAX_BACKDATE_MS,
  EFFECTIVE_FROM_MAX_FUTURE_MS,
  FRESHNESS_FRESH_MAX_AGE_MS,
  FRESHNESS_STALE_MAX_AGE_MS,
  HIGH_STAKES_MIN_SOURCES,
  KEY_ALGORITHMS,
  KEY_AUTHORITIES,
  KEY_MANAGEMENT_MODULE_ID,
  KEY_PURPOSES,
  KEY_RECORD_SCHEMA_ID,
  KEY_RECORD_STATUSES,
  KEY_RELATIONSHIPS,
  KEY_REVOCATION_SCHEMA_ID,
  KEY_THUMBPRINT_PATTERN,
  LIST_HEAD_MAX_NEXT_UPDATE_MS,
  MAX_ACTIVE_DEVICE_KEYS_PER_PRINCIPAL,
  MAX_ACTIVE_RELAY_OWNED_KEYS,
  MAX_FINAL_CIDS,
  MAX_LIST_ENTRIES_PER_CALL,
  MAX_REVOCATION_STATEMENT_BYTES,
  RECOVERY_WAIT_MS,
  RELAY_OWNED_REVOCATION_REASONS,
  REVOCATION_LIST_CONTEXT,
  REVOCATION_PENDING_MS,
  REVOCATION_REASONS,
  buildKeyRevocationSigningBytes,
  computeContentId,
  computeKeyFingerprint,
  computeKeyThumbprint,
  computeRevocationStatementCid,
  decodeAndValidatePublicKey,
  formatKeyFingerprint,
  getKeyRecordInputSchema,
  getKeyStatusInputSchema,
  ingestRevocationListInputSchema,
  isValidAlgorithmPublicKey,
  keyMgmtMetaRepo,
  keyMgmtMetaSchema,
  keyRecordMachine,
  keyRecordRepo,
  keyRecordSchema,
  keyRevocationStatementSchema,
  listOwnKeysInputSchema,
  listRevocationsInputSchema,
  recordRevocationInputSchema,
  registerKeyRecordInputSchema,
  revocationListEntryInputSchema,
  revocationListEntryRepo,
  revocationListEntrySchema,
  revocationListHeadPayloadSchema,
  revocationListHeadRepo,
  revokeKeyRecordInputSchema,
  revokedKeyEntrySchema,
  revokedKeyRepo,
  signKeyRevocationStatement,
  storedRevocationListHeadSchema,
  verifyKeyRevocationStatementSignature,
  type ExternalKeyStatusPort,
  type ExternalUserKeyStatus,
  type GetKeyRecordInput,
  type GetKeyStatusInput,
  type IdentityRefreshPort,
  type IngestRevocationListInput,
  type KeyAlgorithm,
  type KeyAuthority,
  type KeyGetResult,
  type KeyManagementMutationResult,
  type KeyManagementRelaySigner,
  type KeyManagementResult,
  type KeyMgmtMeta,
  type KeyPurpose,
  type KeyRecord,
  type KeyRecordStatus,
  type KeyRegisteredEventPayload,
  type KeyRelationship,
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
  type RevokedKeyEntry,
  type StoredRevocationListHead,
} from './types.ts';

export {
  securityKeyManagementErrors,
  type SecurityKeyManagementErrorCode,
  createKeyManagementService,
  type IngestRevocationListOutput,
  type KeyManagementService,
  type KeyManagementServiceOptions,
  type RecordRevocationOutput,
  type RegisterKeyOutput,
  type RevokeKeyOutput,
  CID_PATTERN,
  DAILY_RELAY_KEY_REGISTER_LIMIT,
  DAILY_REVOCATION_RECORD_LIMIT_PER_SOURCE,
  DEVICE_REVOCATION_REASONS,
  EFFECTIVE_FROM_MAX_BACKDATE_MS,
  EFFECTIVE_FROM_MAX_FUTURE_MS,
  FRESHNESS_FRESH_MAX_AGE_MS,
  FRESHNESS_STALE_MAX_AGE_MS,
  HIGH_STAKES_MIN_SOURCES,
  KEY_ALGORITHMS,
  KEY_AUTHORITIES,
  KEY_MANAGEMENT_MODULE_ID,
  KEY_PURPOSES,
  KEY_RECORD_SCHEMA_ID,
  KEY_RECORD_STATUSES,
  KEY_RELATIONSHIPS,
  KEY_REVOCATION_SCHEMA_ID,
  KEY_THUMBPRINT_PATTERN,
  LIST_HEAD_MAX_NEXT_UPDATE_MS,
  MAX_ACTIVE_DEVICE_KEYS_PER_PRINCIPAL,
  MAX_ACTIVE_RELAY_OWNED_KEYS,
  MAX_FINAL_CIDS,
  MAX_LIST_ENTRIES_PER_CALL,
  MAX_REVOCATION_STATEMENT_BYTES,
  RECOVERY_WAIT_MS,
  RELAY_OWNED_REVOCATION_REASONS,
  REVOCATION_LIST_CONTEXT,
  REVOCATION_PENDING_MS,
  REVOCATION_REASONS,
  buildKeyRevocationSigningBytes,
  computeContentId,
  computeKeyFingerprint,
  computeKeyThumbprint,
  computeRevocationStatementCid,
  decodeAndValidatePublicKey,
  formatKeyFingerprint,
  getKeyRecordInputSchema,
  getKeyStatusInputSchema,
  ingestRevocationListInputSchema,
  isValidAlgorithmPublicKey,
  keyMgmtMetaRepo,
  keyMgmtMetaSchema,
  keyRecordMachine,
  keyRecordRepo,
  keyRecordSchema,
  keyRevocationStatementSchema,
  listOwnKeysInputSchema,
  listRevocationsInputSchema,
  recordRevocationInputSchema,
  registerKeyRecordInputSchema,
  revocationListEntryInputSchema,
  revocationListEntryRepo,
  revocationListEntrySchema,
  revocationListHeadPayloadSchema,
  revocationListHeadRepo,
  revokeKeyRecordInputSchema,
  revokedKeyEntrySchema,
  revokedKeyRepo,
  signKeyRevocationStatement,
  storedRevocationListHeadSchema,
  verifyKeyRevocationStatementSignature,
  type ExternalKeyStatusPort,
  type ExternalUserKeyStatus,
  type GetKeyRecordInput,
  type GetKeyStatusInput,
  type IdentityRefreshPort,
  type IngestRevocationListInput,
  type KeyAlgorithm,
  type KeyAuthority,
  type KeyGetResult,
  type KeyManagementMutationResult,
  type KeyManagementRelaySigner,
  type KeyManagementResult,
  type KeyMgmtMeta,
  type KeyPurpose,
  type KeyRecord,
  type KeyRecordStatus,
  type KeyRegisteredEventPayload,
  type KeyRelationship,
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
  type RevokedKeyEntry,
  type StoredRevocationListHead,
};

export const keyRegisteredEventSchema = z.strictObject({
  keyRecordId: z.string().min(1).max(128),
  keyId: z.string().min(1).max(128),
  publicKey: z.string().min(1).max(256),
  algorithm: z.enum(KEY_ALGORITHMS),
  purpose: z.enum(KEY_PURPOSES),
  ownerPrincipal: z.string().min(1).max(256),
  relationship: z.enum(KEY_RELATIONSHIPS),
  authority: z.enum(KEY_AUTHORITIES),
  docSeq: z.int().min(0).optional(),
});

export const keyRevokedEventSchema = z.strictObject({
  keyRecordId: z.string().min(1).max(128),
  keyId: z.string().min(1).max(128),
  ownerPrincipal: z.string().min(1).max(256),
  purpose: z.enum(KEY_PURPOSES),
  relationship: z.enum(KEY_RELATIONSHIPS),
  reason: z.enum(REVOCATION_REASONS),
  revokedAt: z.string().min(10).max(64),
  revocationEffectiveFrom: z.string().min(10).max(64),
  effectiveFromClamped: z.boolean(),
  source: z.string().min(1).max(256),
});

export const securityKeyRegisteredEvent = defineEvent(
  'security.key.registered',
  1,
  'P1',
  keyRegisteredEventSchema,
);

export const securityKeyRevokedEvent = defineEvent(
  'security.key.revoked',
  1,
  'P1',
  keyRevokedEventSchema,
);

// Consumed event declarations for F16.S02.M02 subscribers
const consumedDeviceKeyAddedEvent = defineEvent(
  'identity.device_key.added',
  1,
  'P1',
  z.object({
    did: z.string().min(1).max(256),
    publicKey: z.string().min(1).max(256),
    notBefore: z.string().max(64).optional(),
    docSeq: z.int().min(0).optional(),
    docCid: z.string().max(128).optional(),
  }),
);

const consumedDeviceKeyRevokedEvent = defineEvent(
  'identity.device_key.revoked',
  1,
  'P1',
  z.object({
    did: z.string().min(1).max(256),
    publicKey: z.string().max(256).optional(),
    keyId: z.string().max(128).optional(),
    reason: z.enum(REVOCATION_REASONS),
    revokedAt: z.string().max(64).optional(),
    effectiveFrom: z.string().max(64).optional(),
    status: z.enum(['revoked', 'revocation_pending', 'contested']).optional(),
    statementCid: z.string().max(128).optional(),
    finalCids: z.array(z.string().max(128)).max(MAX_FINAL_CIDS).optional(),
  }),
);

const consumedPortableDocPublishedEvent = defineEvent(
  'identity.portable_doc.published',
  1,
  'P1',
  z.object({
    did: z.string().min(1).max(256),
    origin: z.enum(['own', 'received', 'relay_stored']).default('received'),
    status: z.enum(['active', 'contested', 'erased']).optional(),
    docSeq: z.int().min(0).default(1),
    docCid: z.string().min(1).max(128).default('sha256-doc'),
    sourceRelayId: z.string().max(256).optional(),
    issuedAt: z.string().max(64).optional(),
    addedKeys: z
      .array(
        z.object({
          publicKey: z.string().min(1).max(256),
          algorithm: z.string().max(64).optional(),
          purpose: z.string().max(64).optional(),
          notBefore: z.string().max(64).optional(),
        }),
      )
      .max(64)
      .optional(),
    revokedKeys: z
      .array(
        z.object({
          publicKey: z.string().max(256).optional(),
          keyId: z.string().max(128).optional(),
          reason: z.enum(REVOCATION_REASONS).optional(),
          revokesEffectiveAt: z.string().max(64).optional(),
          statementCid: z.string().max(128).optional(),
          finalCids: z.array(z.string().max(128)).max(MAX_FINAL_CIDS).optional(),
        }),
      )
      .max(64)
      .optional(),
  }),
);

const consumedPeerAddedEvent = defineEvent(
  'federation.peer.added',
  1,
  'P1',
  z.object({
    peerId: z.string().min(1).max(256),
    publicKey: z.string().max(256).optional(),
    ownerPrincipal: z.string().max(256).optional(),
  }),
);

const consumedPeerRemovedEvent = defineEvent(
  'federation.peer.removed',
  1,
  'P1',
  z.object({
    peerId: z.string().min(1).max(256),
    keyId: z.string().max(128).optional(),
  }),
);

const consumedRelayIdentityRotatedEvent = defineEvent(
  'platform.relay_identity.rotated',
  1,
  'P0',
  z.object({
    relayId: z.string().min(1).max(256),
    change: z.enum(['rotated', 'revoked']),
    newKeyId: z.string().max(256).optional(),
    newPublicKey: z.string().max(256).optional(),
    retiredKeyId: z.string().max(256).optional(),
    revokedKeyId: z.string().max(256).optional(),
    revokedPublicKey: z.string().max(256).optional(),
    reason: z.enum(REVOCATION_REASONS).optional(),
    at: z.string().min(10).max(64),
    statementCid: z.string().max(128).optional(),
  }),
);

function emitKeyEvents(
  emit: Emit,
  registered: readonly KeyRegisteredEventPayload[],
  revoked: readonly KeyRevokedEventPayload[],
): void {
  for (const ev of registered) {
    emit(securityKeyRegisteredEvent, {
      aggregate: { type: 'security.key_record', id: ev.keyRecordId },
      revision: 1,
      payload: ev,
    });
  }
  for (const ev of revoked) {
    emit(securityKeyRevokedEvent, {
      aggregate: { type: 'security.key_record', id: ev.keyRecordId },
      revision: 2,
      payload: ev,
    });
  }
}

export interface KeyManagementBundle {
  readonly service: KeyManagementService;
  readonly commands: readonly [
    ReturnType<typeof defineCommand>,
    ReturnType<typeof defineCommand>,
    ReturnType<typeof defineCommand>,
    ReturnType<typeof defineCommand>,
  ];
  readonly queries: readonly [
    ReturnType<typeof defineQuery>,
    ReturnType<typeof defineQuery>,
    ReturnType<typeof defineQuery>,
    ReturnType<typeof defineQuery>,
  ];
  readonly events: readonly [typeof securityKeyRegisteredEvent, typeof securityKeyRevokedEvent];
  readonly subscribers: readonly [
    ReturnType<typeof defineSubscriber>,
    ReturnType<typeof defineSubscriber>,
    ReturnType<typeof defineSubscriber>,
    ReturnType<typeof defineSubscriber>,
    ReturnType<typeof defineSubscriber>,
    ReturnType<typeof defineSubscriber>,
  ];
}

export function createKeyManagementBundle(options: KeyManagementServiceOptions = {}): KeyManagementBundle {
  const service = createKeyManagementService(options);

  const registerCmd = defineCommand({
    name: 'security.keyrecord.register',
    module: 'F16.S02.M02',
    capability: 'security.keyrecord.register',
    input: registerKeyRecordInputSchema,
    idempotent: true,
    surface: 'relay',
    handler: async (ctx, input) => {
      const res = await service.register(ctx.tx, ctx.tenantId, ctx.actor, input);
      if (!res.ok) return res;
      emitKeyEvents(ctx.emit, res.value.registeredEvents, res.value.revokedEvents);
      return ok(res.value.data);
    },
  });

  const revokeCmd = defineCommand({
    name: 'security.keyrecord.revoke',
    module: 'F16.S02.M02',
    capability: 'security.keyrecord.revoke',
    input: revokeKeyRecordInputSchema,
    idempotent: true,
    surface: 'relay',
    handler: async (ctx, input) => {
      const res = await service.revoke(ctx.tx, ctx.tenantId, ctx.actor, input);
      if (!res.ok) return res;
      emitKeyEvents(ctx.emit, res.value.registeredEvents, res.value.revokedEvents);
      return ok(res.value.data);
    },
  });

  const recordRevocationCmd = defineCommand({
    name: 'security.keyrecord.record_revocation',
    module: 'F16.S02.M02',
    capability: 'security.keyrecord.record_revocation',
    input: recordRevocationInputSchema,
    idempotent: true,
    surface: 'both',
    auth: 'public',
    handler: async (ctx, input) => {
      const res = await service.recordRevocation(ctx.tx, ctx.tenantId, ctx.actor, input);
      if (!res.ok) return res;
      emitKeyEvents(ctx.emit, res.value.registeredEvents, res.value.revokedEvents);
      return ok(res.value.data);
    },
  });

  const ingestListCmd = defineCommand({
    name: 'security.keyrecord.ingest_list',
    module: 'F16.S02.M02',
    capability: 'security.keyrecord.ingest_list',
    input: ingestRevocationListInputSchema,
    idempotent: true,
    surface: 'both',
    auth: 'public',
    handler: async (ctx, input) => {
      const res = await service.ingestList(ctx.tx, ctx.tenantId, ctx.actor, input, {
        onReplay: ctx.afterRefusal,
      });
      if (!res.ok) return res;
      emitKeyEvents(ctx.emit, res.value.registeredEvents, res.value.revokedEvents);
      return ok(res.value.data);
    },
  });

  const getStatusQuery = defineQuery({
    name: 'security.keyrecord.get_status',
    module: 'F16.S02.M02',
    capability: 'security.keyrecord.read_public_status',
    input: getKeyStatusInputSchema,
    surface: 'both',
    auth: 'public',
    handler: async (ctx, input) => service.getStatus(ctx.tx, input),
  });

  const getQuery = defineQuery({
    name: 'security.keyrecord.get',
    module: 'F16.S02.M02',
    capability: 'security.keyrecord.read_public_status',
    input: getKeyRecordInputSchema,
    surface: 'both',
    auth: 'public',
    handler: async (ctx, input) => service.get(ctx.tx, input),
  });

  const listRevocationsQuery = defineQuery({
    name: 'security.keyrecord.list_revocations',
    module: 'F16.S02.M02',
    capability: 'security.keyrecord.read_public',
    input: listRevocationsInputSchema,
    surface: 'both',
    auth: 'public',
    handler: async (ctx, input) => service.listRevocations(ctx.tx, input),
  });

  const listOwnQuery = defineQuery({
    name: 'security.keyrecord.list_own',
    module: 'F16.S02.M02',
    capability: 'security.keyrecord.read_own',
    input: listOwnKeysInputSchema,
    surface: 'vault',
    handler: async (ctx, input) => service.listOwn(ctx.tx, ctx.actor, input),
  });

  const subDeviceAdded = defineSubscriber({
    name: 'security.key_device_added',
    module: 'F16.S02.M02',
    events: [consumedDeviceKeyAddedEvent],
    handler: async (ctx, envelope) => {
      const res = service.onDeviceKeyAdded(ctx.tx, ctx.tenantId, envelope.payload);
      if (!res.ok) return res;
      emitKeyEvents(ctx.emit, res.value.registeredEvents, res.value.revokedEvents);
      return ok(undefined);
    },
  });

  const subDeviceRevoked = defineSubscriber({
    name: 'security.key_device_revoked',
    module: 'F16.S02.M02',
    events: [consumedDeviceKeyRevokedEvent],
    handler: async (ctx, envelope) => {
      const res = service.onDeviceKeyRevoked(ctx.tx, ctx.tenantId, envelope.payload);
      if (!res.ok) return res;
      emitKeyEvents(ctx.emit, res.value.registeredEvents, res.value.revokedEvents);
      return ok(undefined);
    },
  });

  const subPortableDoc = defineSubscriber({
    name: 'security.key_portable_doc',
    module: 'F16.S02.M02',
    events: [consumedPortableDocPublishedEvent],
    handler: async (ctx, envelope) => {
      const res = service.onPortableDocPublished(ctx.tx, ctx.tenantId, envelope.payload);
      if (!res.ok) return res;
      emitKeyEvents(ctx.emit, res.value.registeredEvents, res.value.revokedEvents);
      return ok(undefined);
    },
  });

  const subPeerAdded = defineSubscriber({
    name: 'security.key_peer_added',
    module: 'F16.S02.M02',
    events: [consumedPeerAddedEvent],
    handler: async (ctx, envelope) => {
      const res = await service.onPeerAdded(ctx.tx, ctx.tenantId, envelope.payload);
      if (!res.ok) return res;
      emitKeyEvents(ctx.emit, res.value.registeredEvents, res.value.revokedEvents);
      return ok(undefined);
    },
  });

  const subPeerRemoved = defineSubscriber({
    name: 'security.key_peer_removed',
    module: 'F16.S02.M02',
    events: [consumedPeerRemovedEvent],
    handler: async (ctx, envelope) => {
      const res = service.onPeerRemoved(ctx.tx, ctx.tenantId, envelope.payload);
      return res.ok ? ok(undefined) : res;
    },
  });

  const subRelayRotated = defineSubscriber({
    name: 'security.key_relay_rotated',
    module: 'F16.S02.M02',
    events: [consumedRelayIdentityRotatedEvent],
    handler: async (ctx, envelope) => {
      const res = service.onRelayIdentityRotated(ctx.tx, ctx.tenantId, envelope.payload);
      if (!res.ok) return res;
      emitKeyEvents(ctx.emit, res.value.registeredEvents, res.value.revokedEvents);
      return ok(undefined);
    },
  });

  return {
    service,
    commands: [registerCmd, revokeCmd, recordRevocationCmd, ingestListCmd],
    queries: [getStatusQuery, getQuery, listRevocationsQuery, listOwnQuery],
    events: [securityKeyRegisteredEvent, securityKeyRevokedEvent],
    subscribers: [subDeviceAdded, subDeviceRevoked, subPortableDoc, subPeerAdded, subPeerRemoved, subRelayRotated],
  };
}
