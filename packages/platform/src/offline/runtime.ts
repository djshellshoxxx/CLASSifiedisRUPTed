// F15.S01.M01 Offline sync outbox runtime: registries, V01-V17 validation helpers, transactional enqueue,
// key-history equivocation (V15), receipt/restore verification (V14/V16), retention purge, and F10 privacy ports.
import {
  appError,
  AppErrorException,
  bytesToBase64url,
  canonicalJson,
  createSystemClock,
  digestBytes,
  err,
  isDecodableDid,
  isUuidV7,
  ok,
  sha256Hex,
  type AppError,
  type Clock,
  type IdGen,
  type Ports,
  type ReadScope,
  type Result,
  type Storage,
  type StoredRecord,
  type WriteScope,
} from '@classrup/kernel';
import {
  LOCAL_SETTINGS_RECORD_ID,
  localSettingsRepo,
} from '../configuration/tenants/index.ts';
import {
  OUTBOX_PORTS,
  type OutboxDeletionPort,
  type OutboxEnqueueContext,
  type OutboxExportLine,
  type OutboxExportSectionInfo,
  type OutboxExportSectionPort,
  type OutboxFieldClassifierPort,
  type OutboxLocalLimitsPort,
  type OutboxPort,
  type OutboxRetentionPurgePort,
  type OutboxSelectedRelaysPort,
  type ReceiptVerifierPort,
  type RecipientMailboxKeysPort,
  type RelayCommandRegistration,
  type RelayCommandRegistryPort,
  type StatementRegistryEntry,
  type StatementRegistryPort,
} from './ports.ts';
import {
  OUTBOX_DIAGNOSTIC_LOG_CAP,
  OUTBOX_ENTRY_FIELD_CLASSIFICATION,
  OUTBOX_ENTRY_SCHEMA_ID,
  OUTBOX_EXPIRED_STUB_TTL_MS,
  OUTBOX_MAX_ENTRIES,
  OUTBOX_MAX_LIFETIME_MS,
  OUTBOX_MAX_PAYLOAD_BYTES,
  OUTBOX_MAX_TOTAL_BYTES,
  OUTBOX_META_KEYS,
  OUTBOX_MODULE_ID,
  OUTBOX_PEER_ACCEPTED_TTL_MS,
  OUTBOX_TERMINAL_STATES,
  OUTBOX_UNSENT_EXPIRY_MS,
  canonicalDestinationForDescriptor,
  extractRelayIdFromDestination,
  isCanonicalDestination,
  isDirectDestination,
  isMailboxDestination,
  isRelayDestination,
  outboxEntryMachine,
  outboxEntryRepo,
  outboxErrors,
  outboxMetaRepo,
  type EnqueueOutboxInput,
  type EnqueueOutboxOutput,
  type OutboxAcknowledger,
  type OutboxEntry,
  type OutboxMetaRecord,
  type OutboxPrivacyClass,
  type OutboxReplaySafety,
  type RelayKeyEntry,
  type RelayKeyHistory,
  type RelayReceipt,
  type RelayRestoreAnnouncement,
} from './schema.ts';

const textEncoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return textEncoder.encode(text).length;
}

/** Computes content digest `sha256-<base64url>` over RFC 8785 canonical JSON using @classrup/kernel primitives. */
export async function computeOutboxDigest(value: unknown): Promise<string> {
  const bytes = await digestBytes(canonicalJson(value));
  return `sha256-${bytesToBase64url(bytes)}`;
}

// ------------------------------------------------------------------ Built-in Statement & Relay Command Registries

const BUILTIN_STATEMENTS: readonly StatementRegistryEntry[] = [
  { schema: 'classrup.bazaar.listing/v1', audience: 'public', privacyClass: 'P0' },
  { schema: 'classrup.bazaar.offer/v1', audience: 'participants', privacyClass: 'P2' },
  { schema: 'classrup.comms.consent/v1', audience: 'participants', privacyClass: 'P2' },
  { schema: 'classrup.comms.message/v1', audience: 'participants', privacyClass: 'P2' },
  { schema: 'classrup.mutiny.proposal/v1', audience: 'participants', privacyClass: 'P2' },
  { schema: 'classrup.commerce.deal_completion/v1', audience: 'participants', privacyClass: 'P2' },
];

export function createStatementRegistry(entries: readonly StatementRegistryEntry[] = BUILTIN_STATEMENTS): StatementRegistryPort {
  const map = new Map<string, StatementRegistryEntry>();
  for (const e of entries) map.set(e.schema, e);
  return {
    entryFor: (schema) => map.get(schema),
  };
}

export interface MutableRelayCommandRegistry extends RelayCommandRegistryPort {
  register(reg: RelayCommandRegistration): Result<void, AppError>;
}

const VALID_RELAY_REPLAY_SAFETIES = new Set<string>(['expected_revision', 'deterministic_id', 'read_back']);

/**
 * Registry of deliveryEligible relay commands (V12): refuses any deliveryEligible registration
 * that does not declare replaySafety (expected_revision | deterministic_id | read_back).
 */
export function createRelayCommandRegistry(initial: readonly RelayCommandRegistration[] = []): MutableRelayCommandRegistry {
  const map = new Map<string, RelayCommandRegistration>();
  const register = (reg: RelayCommandRegistration): Result<void, AppError> => {
    if (reg.deliveryEligible && (!reg.replaySafety || !VALID_RELAY_REPLAY_SAFETIES.has(reg.replaySafety))) {
      return err(outboxErrors.make('PLATFORM_OUTBOX_NOT_DELIVERABLE', {
        params: { command: reg.command, reason: 'missing_replay_safety' },
      }));
    }
    map.set(reg.command, reg);
    return ok(undefined);
  };
  for (const item of initial) {
    const res = register(item);
    if (!res.ok) throw new AppErrorException(res.error);
  }
  return {
    register,
    get: (command) => map.get(command),
  };
}

// ------------------------------------------------------------------ Local Diagnostics & Runtime

export interface OutboxDiagnosticLine {
  readonly at: string;
  readonly entryIdHash: string;
  readonly state: string;
  readonly attempts: number;
  readonly code?: string | undefined;
}

export interface OutboxRuntimeOptions {
  readonly statementRegistry?: StatementRegistryPort | undefined;
  readonly relayCommandRegistry?: RelayCommandRegistryPort | undefined;
  readonly random?: (() => number) | undefined;
}

export interface OutboxRuntime {
  readonly statementRegistry: StatementRegistryPort;
  readonly relayCommandRegistry: RelayCommandRegistryPort;
  readonly random: () => number;
  readonly counters: Record<string, number>;
  readonly ageSamplesMs: number[];
  readonly diagnosticLog: OutboxDiagnosticLine[];
  recordOutcome(outcome: string): void;
  recordAge(ageMs: number): void;
  logDelivery(at: string, entryId: string, state: string, attempts: number, code?: string): Promise<void>;
}

export function createOutboxRuntime(opts: OutboxRuntimeOptions = {}): OutboxRuntime {
  const statementRegistry = opts.statementRegistry ?? createStatementRegistry();
  const relayCommandRegistry = opts.relayCommandRegistry ?? createRelayCommandRegistry([
    { command: 'discovery.search_document.put', deliveryEligible: true, replaySafety: 'deterministic_id', privacyClass: 'P0' },
    { command: 'identity.profile.update', deliveryEligible: true, replaySafety: 'expected_revision', privacyClass: 'P1' },
  ]);
  const random = opts.random ?? Math.random;
  const counters: Record<string, number> = {};
  const ageSamplesMs: number[] = [];
  const diagnosticLog: OutboxDiagnosticLine[] = [];

  return {
    statementRegistry,
    relayCommandRegistry,
    random,
    counters,
    ageSamplesMs,
    diagnosticLog,
    recordOutcome(outcome) {
      counters[outcome] = (counters[outcome] ?? 0) + 1;
    },
    recordAge(ageMs) {
      ageSamplesMs.push(Math.max(0, Math.round(ageMs)));
      if (ageSamplesMs.length > OUTBOX_DIAGNOSTIC_LOG_CAP) {
        ageSamplesMs.splice(0, ageSamplesMs.length - OUTBOX_DIAGNOSTIC_LOG_CAP);
      }
    },
    async logDelivery(at, entryId, state, attempts, code) {
      let entryIdHash = 'unknown';
      try {
        entryIdHash = (await sha256Hex(entryId)).slice(0, 12);
      } catch {
        // Best-effort local diagnostic hash.
      }
      diagnosticLog.push({ at, entryIdHash, state, attempts, ...(code !== undefined ? { code } : {}) });
      if (diagnosticLog.length > OUTBOX_DIAGNOSTIC_LOG_CAP) {
        diagnosticLog.splice(0, diagnosticLog.length - OUTBOX_DIAGNOSTIC_LOG_CAP);
      }
    },
  };
}

const fallbackOutboxRuntime = createOutboxRuntime();

export function outboxRuntimeFromPorts(ports: Ports | undefined): OutboxRuntime {
  return (ports?.[OUTBOX_PORTS.runtime] as OutboxRuntime | undefined) ?? fallbackOutboxRuntime;
}

// ------------------------------------------------------------------ Meta & Sequence Helpers

export function readOutboxMeta(tx: ReadScope, key: string): StoredRecord<OutboxMetaRecord> | undefined {
  return tx.repo(outboxMetaRepo).get(key);
}

export function writeOutboxMeta(tx: WriteScope, clock: Clock, key: string, value: unknown): Result<StoredRecord<OutboxMetaRecord>, AppError> {
  const repo = tx.repo(outboxMetaRepo);
  const existing = repo.get(key);
  return repo.put(key, { key, value, updatedAt: clock.iso() }, { expectedRevision: existing?.revision ?? 0 });
}

export function allocateNextOutboxSeq(tx: WriteScope, clock: Clock): Result<number, AppError> {
  const repo = tx.repo(outboxMetaRepo);
  const existing = repo.get(OUTBOX_META_KEYS.seqCounter);
  const current = typeof existing?.data.value === 'number' && Number.isInteger(existing.data.value) ? existing.data.value : 0;
  const next = current + 1;
  const saved = repo.put(
    OUTBOX_META_KEYS.seqCounter,
    { key: OUTBOX_META_KEYS.seqCounter, value: next, updatedAt: clock.iso() },
    { expectedRevision: existing?.revision ?? 0 },
  );
  if (!saved.ok) return saved;
  return ok(next);
}

export function ensureStorageMarker(tx: WriteScope, clock: Clock, ids: IdGen): Result<string, AppError> {
  const existing = readOutboxMeta(tx, OUTBOX_META_KEYS.storageMarker);
  if (existing && typeof existing.data.value === 'string') {
    return ok(existing.data.value);
  }
  const marker = ids.next();
  const saved = writeOutboxMeta(tx, clock, OUTBOX_META_KEYS.storageMarker, marker);
  if (!saved.ok) return saved;
  return ok(marker);
}

export function collectAllOutboxEntries(tx: ReadScope): Result<StoredRecord<OutboxEntry>[], AppError> {
  const repo = tx.repo(outboxEntryRepo);
  const items: StoredRecord<OutboxEntry>[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = repo.query({ orderBy: 'seq', dir: 'asc', limit: 500, ...(cursor ? { cursor } : {}) });
    if (!page.ok) return page;
    items.push(...page.value.items);
    if (!page.value.nextCursor) break;
    cursor = page.value.nextCursor;
  }
  return ok(items);
}

// ------------------------------------------------------------------ Key History (V15), Receipt (V14) & Restore (V16)

export interface KeyHistoryCheck {
  readonly frozen: boolean;
  readonly reason?: 'equivocating_rotation' | 'no_active_key' | undefined;
}

/** V15: two rotations with the same prevKeyId or revocation of every published key freezes delivery. */
export function checkRelayKeyHistory(history: RelayKeyHistory): KeyHistoryCheck {
  const seenPrev = new Map<string, string>();
  for (const rot of history.rotations ?? []) {
    const priorNext = seenPrev.get(rot.prevKeyId);
    if (priorNext !== undefined && priorNext !== rot.nextKeyId) {
      return { frozen: true, reason: 'equivocating_rotation' };
    }
    seenPrev.set(rot.prevKeyId, rot.nextKeyId);
  }
  const hasNonRevoked = history.keys.some((k) => k.status === 'active' || k.status === 'retired');
  if (history.keys.length === 0 || !hasNonRevoked) {
    return { frozen: true, reason: 'no_active_key' };
  }
  return { frozen: false };
}

/** V14: verifies a relay receipt against the entry's destination, sentDigest, relay key history, and signature verifier. */
export async function verifyRelayReceiptV14(opts: {
  readonly receipt: RelayReceipt;
  readonly expectedRelayId: string;
  readonly expectedDestination: string;
  readonly expectedDigest: string;
  readonly storedAtMs: number;
  readonly keyHistory?: RelayKeyHistory | undefined;
  readonly verifier?: ReceiptVerifierPort | undefined;
}): Promise<Result<void, AppError>> {
  const { receipt, expectedRelayId, expectedDestination, expectedDigest, storedAtMs, keyHistory, verifier } = opts;
  if (receipt.relayId !== expectedRelayId) {
    return err(outboxErrors.make('PLATFORM_OUTBOX_RECEIPT_INVALID', { params: { reason: 'relay_id_mismatch' } }));
  }
  if (receipt.destination !== expectedDestination) {
    return err(outboxErrors.make('PLATFORM_OUTBOX_RECEIPT_INVALID', { params: { reason: 'destination_mismatch' } }));
  }
  if (receipt.digest !== expectedDigest) {
    return err(outboxErrors.make('PLATFORM_OUTBOX_RECEIPT_INVALID', { params: { reason: 'digest_mismatch' } }));
  }

  let matchedKey: RelayKeyEntry | undefined;
  if (keyHistory) {
    const histCheck = checkRelayKeyHistory(keyHistory);
    if (histCheck.frozen) {
      return err(outboxErrors.make('PLATFORM_OUTBOX_RELAY_FROZEN', { params: { relayId: expectedRelayId, reason: histCheck.reason } }));
    }
    matchedKey = keyHistory.keys.find((k) => k.keyId === receipt.keyId);
    if (!matchedKey) {
      return err(outboxErrors.make('PLATFORM_OUTBOX_RECEIPT_INVALID', { params: { reason: 'unknown_key' } }));
    }
    if (matchedKey.status === 'revoked') {
      const revokedAtMs = matchedKey.revokedAt ? Date.parse(matchedKey.revokedAt) : Number.NEGATIVE_INFINITY;
      if (!Number.isFinite(revokedAtMs) || storedAtMs >= revokedAtMs) {
        return err(outboxErrors.make('PLATFORM_OUTBOX_RECEIPT_INVALID', { params: { reason: 'revoked_key' } }));
      }
    }
  }

  if (verifier) {
    const keyForVerify: RelayKeyEntry = matchedKey ?? { keyId: receipt.keyId, status: 'active' };
    const sigOk = await verifier.verifyReceipt(receipt, keyForVerify);
    if (!sigOk) {
      return err(outboxErrors.make('PLATFORM_OUTBOX_RECEIPT_INVALID', { params: { reason: 'invalid_signature' } }));
    }
  }
  return ok(undefined);
}

/** V16: verifies a relay restore announcement against non-revoked keys of the same relayId. */
export async function verifyRestoreAnnouncementV16(opts: {
  readonly announcement: RelayRestoreAnnouncement;
  readonly keyHistory: RelayKeyHistory;
  readonly verifier?: ReceiptVerifierPort | undefined;
}): Promise<Result<void, AppError>> {
  const { announcement, keyHistory, verifier } = opts;
  if (announcement.relayId !== keyHistory.relayId) {
    return err(outboxErrors.make('PLATFORM_OUTBOX_RECEIPT_INVALID', { params: { reason: 'relay_id_mismatch' } }));
  }
  const key = keyHistory.keys.find((k) => k.keyId === announcement.keyId);
  if (!key || key.status === 'revoked') {
    return err(outboxErrors.make('PLATFORM_OUTBOX_RECEIPT_INVALID', { params: { reason: 'invalid_restore_key' } }));
  }
  if (verifier?.verifyRestoreAnnouncement) {
    const sigOk = await verifier.verifyRestoreAnnouncement(announcement, key);
    if (!sigOk) {
      return err(outboxErrors.make('PLATFORM_OUTBOX_RECEIPT_INVALID', { params: { reason: 'invalid_signature' } }));
    }
  }
  return ok(undefined);
}

/** Determines whether a stored relay receipt is covered (lost) by a verified restore announcement. */
export function isReceiptCoveredByRestore(receipt: RelayReceipt, announcement: RelayRestoreAnnouncement): boolean {
  if (receipt.relayId !== announcement.relayId) return false;
  if (receipt.epoch >= announcement.newEpoch) return false;
  if (receipt.seq > announcement.lastReceiptSeq) return true;
  if (announcement.lostWindow) {
    const recvMs = Date.parse(receipt.receivedAt);
    const fromMs = Date.parse(announcement.lostWindow.from);
    const toMs = Date.parse(announcement.lostWindow.to);
    if (Number.isFinite(recvMs) && recvMs >= fromMs && recvMs <= toMs) return true;
  }
  return false;
}

// ------------------------------------------------------------------ Transactional Enqueue Engine (V01-V07, V10-V12, V17)

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isEncryptedP2Envelope(payload: unknown): { readonly ok: boolean; readonly recipients?: readonly string[] | undefined } {
  if (!isPlainObject(payload)) return { ok: false };
  if (payload['plaintext'] === true) return { ok: false };
  const hasCipher = payload['encrypted'] === true || (typeof payload['ciphertext'] === 'string' && payload['ciphertext'].length > 0);
  if (!hasCipher) return { ok: false };
  const rawRecipients = payload['recipients'] ?? payload['recipientKeys'];
  if (Array.isArray(rawRecipients)) {
    const keys = rawRecipients.filter((k): k is string => typeof k === 'string');
    return { ok: true, recipients: keys };
  }
  return { ok: true };
}

function equalKeySets(a: readonly string[], b: readonly string[]): boolean {
  const sa = [...new Set(a)].sort();
  const sb = [...new Set(b)].sort();
  return sa.length === sb.length && sa.every((v, i) => v === sb[i]);
}

function resolvePrincipalMaxEntries(tx: ReadScope, ports: Ports | undefined): Promise<number> | number {
  const localLimitsPort = ports?.[OUTBOX_PORTS.localLimits] as OutboxLocalLimitsPort | undefined;
  if (localLimitsPort) return localLimitsPort.maxOutboxEntries();
  const localSettings = tx.repo(localSettingsRepo).get(LOCAL_SETTINGS_RECORD_ID);
  const configured = localSettings?.data.localLimits.maxOutboxEntries;
  return configured !== undefined ? Math.min(OUTBOX_MAX_ENTRIES, configured) : OUTBOX_MAX_ENTRIES;
}

export interface EnqueueInternalOptions {
  readonly supersedes?: { readonly entryId: string; readonly cid: string } | undefined;
  readonly ignoreEntryIdForDedupe?: string | undefined;
}

/**
 * Core transactional enqueue primitive shared by OutboxPort.enqueue, platform.outbox.enqueue,
 * and platform.outbox.resolve (rebase/reroute). Runs inside the caller's WriteScope transaction so
 * any violation rolls back together with the producing domain record.
 */
export async function enqueueOutboxEntry(
  tx: WriteScope,
  ctx: OutboxEnqueueContext,
  input: EnqueueOutboxInput,
  opts: EnqueueInternalOptions = {},
): Promise<Result<EnqueueOutboxOutput, AppError>> {
  // V06: vault must be unlocked with a principal DID.
  if (ctx.actor.kind === 'anonymous') {
    return err(appError('UNAUTHENTICATED'));
  }
  const principal = 'id' in ctx.actor ? ctx.actor.id : undefined;
  if (!principal || !isDecodableDid(principal)) {
    return err(appError('UNAUTHENTICATED'));
  }

  // V05: canonical destination string (relay destination or direct:<did>).
  if (!isCanonicalDestination(input.destination)) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'destination', code: 'INVALID_DESTINATION' }] }));
  }

  const runtime = outboxRuntimeFromPorts(ctx.ports);
  const statementRegistry = (ctx.ports?.[OUTBOX_PORTS.statementRegistry] as StatementRegistryPort | undefined) ?? runtime.statementRegistry;
  const relayCommandRegistry = (ctx.ports?.[OUTBOX_PORTS.relayCommandRegistry] as RelayCommandRegistryPort | undefined) ?? runtime.relayCommandRegistry;
  const fieldClassifier = ctx.ports?.[OUTBOX_PORTS.fieldClassifier] as OutboxFieldClassifierPort | undefined;
  const selectedRelays = ctx.ports?.[OUTBOX_PORTS.selectedRelays] as OutboxSelectedRelaysPort | undefined;
  const recipientMailboxKeys = ctx.ports?.[OUTBOX_PORTS.recipientMailboxKeys] as RecipientMailboxKeysPort | undefined;

  const relayDest = isRelayDestination(input.destination);
  const directDest = isDirectDestination(input.destination);
  if (relayDest && selectedRelays) {
    const relayId = extractRelayIdFromDestination(input.destination);
    if (!relayId || !(await selectedRelays.isSelected(relayId))) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'destination', code: 'RELAY_NOT_SELECTED' }] }));
    }
  }

  // V02: payload serialized size <= 262,144 bytes.
  let serializedPayload: string;
  try {
    const s = JSON.stringify(input.payload);
    if (s === undefined) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'payload', code: 'NOT_SERIALIZABLE' }] }));
    }
    serializedPayload = s;
  } catch {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'payload', code: 'NOT_SERIALIZABLE' }] }));
  }
  const payloadBytes = utf8ByteLength(serializedPayload);
  if (payloadBytes > OUTBOX_MAX_PAYLOAD_BYTES) {
    return err(appError('PAYLOAD_TOO_LARGE', { params: { limitBytes: OUTBOX_MAX_PAYLOAD_BYTES, actualBytes: payloadBytes } }));
  }

  let acknowledger: OutboxAcknowledger;
  let privacyClass: OutboxPrivacyClass;
  let replaySafety: OutboxReplaySafety;
  let cid: string;
  let schemaOrCommand: string;

  if (input.kind === 'statement') {
    // V01: registered statement schema + locally signed CTR-FED-001 envelope.
    if (!input.statementSchema) {
      return err(outboxErrors.make('PLATFORM_OUTBOX_NOT_DELIVERABLE', { params: { reason: 'missing_statement_schema' } }));
    }
    const reg = statementRegistry.entryFor(input.statementSchema);
    if (!reg) {
      return err(outboxErrors.make('PLATFORM_OUTBOX_NOT_DELIVERABLE', { params: { reason: 'unregistered_schema', schema: input.statementSchema } }));
    }
    if (!isPlainObject(input.payload) || typeof input.payload['sig'] !== 'string' || input.payload['sig'].length === 0) {
      return err(outboxErrors.make('PLATFORM_OUTBOX_NOT_DELIVERABLE', { params: { reason: 'missing_signature' } }));
    }
    const envSigner = input.payload['author'] ?? input.payload['signer'];
    if (typeof envSigner === 'string' && envSigner !== principal) {
      return err(outboxErrors.make('PLATFORM_OUTBOX_NOT_DELIVERABLE', { params: { reason: 'signer_mismatch' } }));
    }

    // V11: P3/P4 schemas are never queued.
    if (reg.privacyClass === 'P3' || reg.privacyClass === 'P4') {
      return err(outboxErrors.make('PLATFORM_OUTBOX_CLASS_FORBIDDEN', { params: { privacyClass: reg.privacyClass } }));
    }

    privacyClass = reg.privacyClass;
    acknowledger = reg.audience === 'participants' ? 'counterparty' : 'none';
    replaySafety = 'statement_cid';
    schemaOrCommand = input.statementSchema;

    // V17: caller-supplied needsPeerAck must agree with registry audience.
    const expectedNeedsPeerAck = acknowledger === 'counterparty';
    if (input.needsPeerAck !== undefined && input.needsPeerAck !== expectedNeedsPeerAck) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'needsPeerAck', code: 'AUDIENCE_MISMATCH' }] }));
    }

    if (acknowledger === 'counterparty' && !input.recipientDid) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'recipientDid', code: 'REQUIRED' }] }));
    }

    // V17: destinationDescriptor consistency check when supplied.
    if (input.destinationDescriptor !== undefined) {
      const desc = input.destinationDescriptor;
      if (reg.audience === 'public' && desc.kind !== 'selected_relay') {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'destinationDescriptor.kind', code: 'EXPECTED_SELECTED_RELAY' }] }));
      }
      if (reg.audience === 'participants' && desc.kind !== 'recipient_mailbox') {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'destinationDescriptor.kind', code: 'EXPECTED_RECIPIENT_MAILBOX' }] }));
      }
      const canonical = canonicalDestinationForDescriptor(desc);
      if (canonical !== input.destination) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'destination', code: 'DESCRIPTOR_MISMATCH' }] }));
      }
      if (desc.kind === 'recipient_mailbox' && input.recipientDid !== desc.recipientDid) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'recipientDid', code: 'DESCRIPTOR_RECIPIENT_MISMATCH' }] }));
      }
    }

    // Derive or read envelope cid (CTR-FED-001 FED-7).
    if (typeof input.payload['cid'] === 'string' && input.payload['cid'].length > 0) {
      cid = input.payload['cid'];
    } else {
      const { sig: _sig, cid: _cid, ...unsigned } = input.payload;
      cid = await computeOutboxDigest(unsigned);
    }
  } else {
    // kind === 'relay_command'
    if (directDest) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'destination', code: 'RELAY_COMMAND_REQUIRES_RELAY' }] }));
    }
    if (!isPlainObject(input.payload) || typeof input.payload['command'] !== 'string' || input.payload['command'].length === 0) {
      return err(outboxErrors.make('PLATFORM_OUTBOX_NOT_DELIVERABLE', { params: { reason: 'missing_command' } }));
    }
    const commandName = input.payload['command'];
    const reg = relayCommandRegistry.get(commandName);
    if (!reg || !reg.deliveryEligible || !reg.replaySafety) {
      return err(outboxErrors.make('PLATFORM_OUTBOX_NOT_DELIVERABLE', { params: { reason: 'command_not_deliverable', command: commandName } }));
    }
    if (reg.privacyClass === 'P3' || reg.privacyClass === 'P4') {
      return err(outboxErrors.make('PLATFORM_OUTBOX_CLASS_FORBIDDEN', { params: { privacyClass: reg.privacyClass } }));
    }
    // V12: verify required fields for declared replaySafety.
    if (reg.replaySafety === 'expected_revision' && input.expectedRevision === undefined) {
      return err(outboxErrors.make('PLATFORM_OUTBOX_NOT_DELIVERABLE', { params: { reason: 'expected_revision_required' } }));
    }
    if (reg.replaySafety === 'deterministic_id' && !input.resourceId) {
      return err(outboxErrors.make('PLATFORM_OUTBOX_NOT_DELIVERABLE', { params: { reason: 'resource_id_required' } }));
    }
    // V04: relay_command requires UUIDv7 idempotencyKey.
    if (!input.idempotencyKey || !isUuidV7(input.idempotencyKey)) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'idempotencyKey', code: 'INVALID_UUIDV7' }] }));
    }

    privacyClass = reg.privacyClass;
    acknowledger = 'none';
    replaySafety = reg.replaySafety;
    schemaOrCommand = commandName;
    cid = await computeOutboxDigest({ command: commandName, input: input.payload['input'] ?? null, idempotencyKey: input.idempotencyKey });
  }

  // V11: field-level privacy classification check (P3/P4 or unclassified forbidden).
  if (fieldClassifier) {
    const classified = fieldClassifier.classifyPayload(schemaOrCommand, input.payload);
    if (!classified.allowed || classified.effectiveClass === 'P3' || classified.effectiveClass === 'P4') {
      return err(outboxErrors.make('PLATFORM_OUTBOX_CLASS_FORBIDDEN', {
        params: { ...(classified.forbiddenFields ? { fields: classified.forbiddenFields } : {}) },
      }));
    }
  } else if (isPlainObject(input.payload)) {
    // Built-in guard against explicit P3/P4 markers or home address fields in plaintext envelopes.
    const body = isPlainObject(input.payload['body']) ? input.payload['body'] : input.payload;
    if (body['privacyClass'] === 'P3' || body['privacyClass'] === 'P4' || body['exactHomeAddress'] !== undefined || body['homeAddress'] !== undefined) {
      return err(outboxErrors.make('PLATFORM_OUTBOX_CLASS_FORBIDDEN', { params: { reason: 'forbidden_p3_p4_field' } }));
    }
  }

  // V10: P2 statements/commands to a relay destination MUST be E2EE envelopes addressed to recipient's mailbox keys.
  if (privacyClass === 'P2' && relayDest) {
    if (!isMailboxDestination(input.destination)) {
      return err(outboxErrors.make('PLATFORM_OUTBOX_NOT_DELIVERABLE', { params: { reason: 'p2_requires_mailbox_destination' } }));
    }
    const enc = isEncryptedP2Envelope(input.payload);
    if (!enc.ok) {
      return err(outboxErrors.make('PLATFORM_OUTBOX_NOT_DELIVERABLE', { params: { reason: 'p2_plaintext_forbidden_on_relay' } }));
    }
    if (recipientMailboxKeys && input.recipientDid) {
      const expectedKeys = await recipientMailboxKeys.keysFor(input.recipientDid);
      if (!expectedKeys || expectedKeys.length === 0 || !enc.recipients || !equalKeySets(enc.recipients, expectedKeys)) {
        return err(outboxErrors.make('PLATFORM_OUTBOX_NOT_DELIVERABLE', { params: { reason: 'p2_recipient_keys_mismatch' } }));
      }
    }
  }

  // Load existing entries for V03 (quota) & V04 (dedupe).
  const allRes = collectAllOutboxEntries(tx);
  if (!allRes.ok) return allRes;

  const maxEntries = Math.min(OUTBOX_MAX_ENTRIES, await resolvePrincipalMaxEntries(tx, ctx.ports));
  let principalActiveCount = 0;
  let principalActiveBytes = 0;

  for (const row of allRes.value) {
    const d = row.data;
    if (opts.ignoreEntryIdForDedupe && row.id === opts.ignoreEntryIdForDedupe) continue;

    // V04: relay_command idempotencyKey unique in store.
    if (input.kind === 'relay_command' && input.idempotencyKey && d.idempotencyKey === input.idempotencyKey) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'idempotencyKey', code: 'DUPLICATE_IDEMPOTENCY_KEY' }] }));
    }

    const isTerminal = OUTBOX_TERMINAL_STATES.has(d.state);
    // V04: statement cid unique per destination among non-terminal entries.
    if (input.kind === 'statement' && !isTerminal && d.destination === input.destination && d.cid === cid) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'cid', code: 'DUPLICATE_CID_FOR_DESTINATION' }] }));
    }

    if (d.principal === principal && !isTerminal) {
      principalActiveCount += 1;
      principalActiveBytes += d.payloadBytes;
    }
  }

  // V03: per-principal entry count and total payload byte cap.
  if (principalActiveCount >= maxEntries || principalActiveBytes + payloadBytes > OUTBOX_MAX_TOTAL_BYTES) {
    return err(outboxErrors.make('PLATFORM_OUTBOX_FULL', {
      params: {
        maxEntries,
        currentEntries: principalActiveCount,
        maxTotalBytes: OUTBOX_MAX_TOTAL_BYTES,
        currentBytes: principalActiveBytes,
      },
    }));
  }

  const seqRes = allocateNextOutboxSeq(tx, ctx.clock);
  if (!seqRes.ok) return seqRes;

  const markerRes = ensureStorageMarker(tx, ctx.clock, ctx.ids);
  if (!markerRes.ok) return markerRes;

  const entryId = ctx.ids.next();
  const nowMs = ctx.clock.now();
  const nowIso = ctx.clock.iso();
  const expiresAt = new Date(nowMs + OUTBOX_UNSENT_EXPIRY_MS).toISOString();

  const entry: OutboxEntry = {
    id: entryId,
    tenantId: ctx.tenantId,
    principal,
    destination: input.destination,
    ...(input.destinationDescriptor !== undefined ? { destinationDescriptor: input.destinationDescriptor } : {}),
    seq: seqRes.value,
    kind: input.kind,
    ...(input.statementSchema !== undefined ? { statementSchema: input.statementSchema } : {}),
    privacyClass,
    acknowledger,
    ...(input.recipientDid !== undefined ? { recipientDid: input.recipientDid } : {}),
    cid,
    payload: input.payload,
    payloadBytes,
    ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
    ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
    ...(input.resourceId !== undefined ? { resourceId: input.resourceId } : {}),
    replaySafety,
    aggregateKey: input.aggregateKey,
    state: 'prepared',
    attempts: 0,
    ...(opts.supersedes !== undefined ? { supersedes: opts.supersedes } : {}),
    createdAt: nowIso,
    expiresAt,
    updatedAt: nowIso,
  };

  let saved: Result<StoredRecord<OutboxEntry>, AppError>;
  try {
    saved = tx.repo(outboxEntryRepo).put(entryId, entry, { expectedRevision: 0 });
  } catch {
    return err(outboxErrors.make('PLATFORM_OUTBOX_STORAGE_UNAVAILABLE'));
  }
  if (!saved.ok) return saved;

  return ok({
    entryId,
    seq: seqRes.value,
    cid,
    expiresAt,
  });
}

/** Creates the OutboxPort injected into domain modules for atomic transactional enqueue inside storage.transaction(fn). */
export function createOutboxPort(): OutboxPort {
  return {
    enqueue: (tx, ctx, input) => enqueueOutboxEntry(tx, ctx, input),
  };
}

/** Reports a forked conflicting signed promise or peer rejection on a transport_acknowledged entry (T16). */
export function reportOutboxConflict(
  tx: WriteScope,
  clock: Clock,
  entryId: string,
  error: { readonly code: string; readonly status?: number | undefined; readonly currentRevision?: number | undefined },
): Result<StoredRecord<OutboxEntry>, AppError> {
  const repo = tx.repo(outboxEntryRepo);
  const rec = repo.get(entryId);
  if (!rec) return err(appError('NOT_FOUND'));
  const to = outboxEntryMachine.next(rec.data.state, 'conflict');
  if (!to.ok) return to;

  const next: OutboxEntry = {
    ...rec.data,
    state: 'conflict',
    lastError: {
      code: error.code,
      status: error.status ?? 409,
      retryable: false,
      ...(error.currentRevision !== undefined ? { currentRevision: error.currentRevision } : {}),
    },
    updatedAt: clock.iso(),
  };
  return repo.put(rec.id, next, { expectedRevision: rec.revision });
}

// ------------------------------------------------------------------ Retention Purge & Pure F10 Privacy Ports (N6)

export interface OutboxPurgeStats {
  readonly expiredEntries: number;
  readonly erasedPayloads: number;
  readonly deletedRows: number;
}

/**
 * Applies F15.S01.M01 retention rules in-place inside a WriteScope transaction (T22, T32):
 * - peer_accepted: deleted 60 s after peerAcceptedAt
 * - completed: deleted at createdAt + 30 d
 * - discarded: deleted immediately
 * - expired: payload erased at expiresAt, stub deleted 24 h later
 * - unsent/transport_acknowledged past expiresAt: moved to expired with payload erased
 */
export function purgeOutboxRetention(tx: WriteScope, clock: Clock): Result<OutboxPurgeStats, AppError> {
  const nowMs = clock.now();
  const nowIso = clock.iso();
  const allRes = collectAllOutboxEntries(tx);
  if (!allRes.ok) return allRes;

  const repo = tx.repo(outboxEntryRepo);
  let expiredEntries = 0;
  let erasedPayloads = 0;
  let deletedRows = 0;

  for (const rec of allRes.value) {
    const d = rec.data;

    if (d.state === 'discarded') {
      const rem = repo.remove(rec.id, { expectedRevision: rec.revision });
      if (!rem.ok) return rem;
      deletedRows += 1;
      continue;
    }

    if (d.state === 'peer_accepted') {
      const acceptedAt = Date.parse(d.peerAcceptedAt ?? d.updatedAt);
      if (nowMs - acceptedAt >= OUTBOX_PEER_ACCEPTED_TTL_MS) {
        const rem = repo.remove(rec.id, { expectedRevision: rec.revision });
        if (!rem.ok) return rem;
        deletedRows += 1;
      }
      continue;
    }

    if (d.state === 'completed') {
      const createdMs = Date.parse(d.createdAt);
      if (nowMs >= createdMs + OUTBOX_MAX_LIFETIME_MS) {
        const rem = repo.remove(rec.id, { expectedRevision: rec.revision });
        if (!rem.ok) return rem;
        deletedRows += 1;
      }
      continue;
    }

    if (d.state === 'expired') {
      const expMs = Date.parse(d.expiresAt);
      if (nowMs >= expMs + OUTBOX_EXPIRED_STUB_TTL_MS) {
        const rem = repo.remove(rec.id, { expectedRevision: rec.revision });
        if (!rem.ok) return rem;
        deletedRows += 1;
      } else if (d.payload !== null) {
        const updated: OutboxEntry = { ...d, payload: null, payloadBytes: 0, updatedAt: nowIso };
        const put = repo.put(rec.id, updated, { expectedRevision: rec.revision });
        if (!put.ok) return put;
        erasedPayloads += 1;
      }
      continue;
    }

    // Active states (prepared | sending | transport_acknowledged | conflict | failed): check expiresAt.
    const expMs = Date.parse(d.expiresAt);
    if (nowMs >= expMs) {
      const outcome = d.state === 'transport_acknowledged' ? 'unconfirmed' : 'unsent';
      if (nowMs >= expMs + OUTBOX_EXPIRED_STUB_TTL_MS) {
        const rem = repo.remove(rec.id, { expectedRevision: rec.revision });
        if (!rem.ok) return rem;
        expiredEntries += 1;
        erasedPayloads += 1;
        deletedRows += 1;
      } else {
        const updated: OutboxEntry = {
          ...d,
          state: 'expired',
          expiredOutcome: outcome,
          payload: null,
          payloadBytes: 0,
          updatedAt: nowIso,
        };
        const put = repo.put(rec.id, updated, { expectedRevision: rec.revision });
        if (!put.ok) return put;
        expiredEntries += 1;
        erasedPayloads += 1;
      }
    }
  }

  return ok({ expiredEntries, erasedPayloads, deletedRows });
}

export function createOutboxExportSectionPort(opts: { readonly storage: Storage }): OutboxExportSectionPort {
  const readSummary = async (tenantId: string, ownerDid?: string) => {
    const rows = await opts.storage.read((tx) =>
      tx.records.query<OutboxEntry>({
        tenant: tenantId,
        type: outboxEntryRepo.type,
        filters: [],
        orderSlot: 0,
        dir: 'asc',
        limit: 500,
      }),
    );
    const filtered = ownerDid ? rows.filter((r) => r.data.principal === ownerDid) : rows;
    const countsByState: Record<string, number> = {};
    const countsByDestination: Record<string, number> = {};
    for (const r of filtered) {
      countsByState[r.data.state] = (countsByState[r.data.state] ?? 0) + 1;
      countsByDestination[r.data.destination] = (countsByDestination[r.data.destination] ?? 0) + 1;
    }
    return { countsByState, countsByDestination, total: filtered.length };
  };

  return {
    section(): OutboxExportSectionInfo {
      return {
        name: 'platform.outbox',
        moduleId: OUTBOX_MODULE_ID,
        schemas: [OUTBOX_ENTRY_SCHEMA_ID],
        media: false,
        classifications: { [OUTBOX_ENTRY_SCHEMA_ID]: OUTBOX_ENTRY_FIELD_CLASSIFICATION },
      };
    },
    async count(snapshot) {
      const summary = await readSummary(snapshot.tenantId);
      return summary.total > 0 ? 1 : 0;
    },
    async *lines(snapshot, ctx): AsyncIterable<OutboxExportLine> {
      const summary = await readSummary(snapshot.tenantId, ctx.ownerDid);
      if (summary.total > 0) {
        // Export counts per state and destination ONLY — never payloads (T20, T32).
        yield { schema: OUTBOX_ENTRY_SCHEMA_ID, record: summary };
      }
    },
    async importLines(lines) {
      let skippedInformational = 0;
      for await (const _line of lines) {
        // Outbox entries are never imported; imported platform.outbox section is informational only.
        skippedInformational += 1;
      }
      return { imported: 0, skippedInformational };
    },
  };
}

export function createOutboxDeletionPort(opts: { readonly storage: Storage }): OutboxDeletionPort {
  return {
    plan() {
      return {
        moduleId: OUTBOX_MODULE_ID,
        willDelete: ['platform.outbox_entry', 'platform.outbox_meta'],
        willPseudonymize: [],
        blockers: [],
        steps: ['purge'],
      };
    },
    async execute(ctx) {
      if (ctx.step !== 'purge') return { done: true, counts: {} };
      const res = await opts.storage.transaction((tx) => {
        let deletedEntries = 0;
        let deletedMeta = 0;
        const rows = tx.records.query<OutboxEntry>({
          tenant: ctx.tenantId,
          type: outboxEntryRepo.type,
          filters: [],
          orderSlot: 0,
          dir: 'asc',
          limit: 500,
        });
        for (const r of rows) {
          if (ctx.did && r.data.principal !== ctx.did) continue;
          const rem = tx.records.remove(ctx.tenantId, outboxEntryRepo.type, r.id, r.revision);
          if (!rem.ok) return rem;
          deletedEntries += 1;
        }
        const metaRows = tx.records.query<OutboxMetaRecord>({
          tenant: ctx.tenantId,
          type: outboxMetaRepo.type,
          filters: [],
          orderSlot: 0,
          dir: 'asc',
          limit: 500,
        });
        for (const m of metaRows) {
          const rem = tx.records.remove(ctx.tenantId, outboxMetaRepo.type, m.id, m.revision);
          if (!rem.ok) return rem;
          deletedMeta += 1;
        }
        return ok({ deletedEntries, deletedMeta });
      });
      if (!res.ok) throw new AppErrorException(res.error);
      return { done: true, counts: res.value };
    },
    pseudonymize() {
      return { count: 0 };
    },
  };
}

export function createOutboxRetentionPurgePort(opts: {
  readonly storage: Storage;
  readonly tenantId: string;
  readonly clock?: Clock | undefined;
}): OutboxRetentionPurgePort {
  const clock = opts.clock ?? createSystemClock();

  return {
    kinds() {
      return [{ kind: 'platform.outbox_entry', class: 'RET-SHORT', anchorField: 'expiresAt' }];
    },
    async purge(q) {
      if (q.kind !== 'platform.outbox_entry') {
        throw new AppErrorException(appError('VALIDATION_FAILED', { fields: [{ path: 'kind', code: 'UNKNOWN_KIND' }] }));
      }
      const nowMs = Date.parse(q.olderThan);
      const effectiveNowMs = Number.isFinite(nowMs) ? Math.max(nowMs, clock.now()) : clock.now();
      const effectiveClock: Clock = {
        now: () => effectiveNowMs,
        iso: () => new Date(effectiveNowMs).toISOString(),
      };
      const res = await opts.storage.transaction((tx) => {
        const rows = tx.records.query<OutboxEntry>({
          tenant: opts.tenantId,
          type: outboxEntryRepo.type,
          filters: [],
          orderSlot: 0,
          dir: 'asc',
          limit: q.limit ?? 500,
        });
        let purged = 0;
        let erasedPayloads = 0;
        for (const rec of rows) {
          const d = rec.data;
          if (d.state === 'discarded') {
            const rem = tx.records.remove(opts.tenantId, outboxEntryRepo.type, rec.id, rec.revision);
            if (!rem.ok) return rem;
            purged += 1;
          } else if (d.state === 'peer_accepted' && effectiveNowMs - Date.parse(d.peerAcceptedAt ?? d.updatedAt) >= OUTBOX_PEER_ACCEPTED_TTL_MS) {
            const rem = tx.records.remove(opts.tenantId, outboxEntryRepo.type, rec.id, rec.revision);
            if (!rem.ok) return rem;
            purged += 1;
          } else if (d.state === 'completed' && effectiveNowMs >= Date.parse(d.createdAt) + OUTBOX_MAX_LIFETIME_MS) {
            const rem = tx.records.remove(opts.tenantId, outboxEntryRepo.type, rec.id, rec.revision);
            if (!rem.ok) return rem;
            purged += 1;
          } else if (d.state === 'expired' && effectiveNowMs >= Date.parse(d.expiresAt) + OUTBOX_EXPIRED_STUB_TTL_MS) {
            const rem = tx.records.remove(opts.tenantId, outboxEntryRepo.type, rec.id, rec.revision);
            if (!rem.ok) return rem;
            purged += 1;
          } else if (!OUTBOX_TERMINAL_STATES.has(d.state) && effectiveNowMs >= Date.parse(d.expiresAt)) {
            const outcome = d.state === 'transport_acknowledged' ? 'unconfirmed' : 'unsent';
            const updated: OutboxEntry = {
              ...d,
              state: 'expired',
              expiredOutcome: outcome,
              payload: null,
              payloadBytes: 0,
              updatedAt: effectiveClock.iso(),
            };
            const put = tx.records.put({
              tenant: opts.tenantId,
              type: outboxEntryRepo.type,
              id: rec.id,
              data: updated,
              idx: [
                String(updated.seq).padStart(12, '0'),
                `${updated.destination}\u0001${updated.state}\u0001${String(updated.seq).padStart(12, '0')}`,
                `${updated.principal}\u0001${updated.state}`,
                `${updated.aggregateKey}\u0001${String(updated.seq).padStart(12, '0')}`,
              ],
              expectedRevision: rec.revision,
              now: effectiveNowMs,
            });
            if (!put.ok) return put;
            erasedPayloads += 1;
          }
        }
        return ok({ purged, erasedPayloads });
      });
      if (!res.ok) throw new AppErrorException(res.error);
      return { purged: res.value.purged, erasedPayloads: res.value.erasedPayloads, rolledUp: 0, skippedHeld: 0 };
    },
    async purgeSubject(q) {
      const res = await opts.storage.transaction((tx) => {
        const rows = tx.records.query<OutboxEntry>({
          tenant: opts.tenantId,
          type: outboxEntryRepo.type,
          filters: [],
          orderSlot: 0,
          dir: 'asc',
          limit: q.limit ?? 500,
        });
        let purged = 0;
        for (const rec of rows) {
          if (q.subject.kind === 'author' && rec.data.principal !== q.subject.ref) continue;
          if (q.subject.kind === 'record' && rec.id !== q.subject.ref) continue;
          if (q.subject.kind === 'mailbox' && !rec.data.destination.includes(q.subject.ref)) continue;
          const rem = tx.records.remove(opts.tenantId, outboxEntryRepo.type, rec.id, rec.revision);
          if (!rem.ok) return rem;
          purged += 1;
        }
        return ok(purged);
      });
      if (!res.ok) throw new AppErrorException(res.error);
      return { purged: res.value, sealed: 0 };
    },
  };
}
