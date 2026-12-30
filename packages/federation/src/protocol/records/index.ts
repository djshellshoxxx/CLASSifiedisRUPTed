// F11.S01.M02 Federated Record Store & Verification Pipeline (PS-084): all 11 commands/queries.
import {
  appError,
  codePointLength,
  defineCommand,
  defineQuery,
  err,
  ok,
  toIso,
  z,
  type AppError,
  type CommandContext,
  type QueryContext,
  type Result,
  type WriteScope,
} from '@classrup/kernel';
import {
  MAX_PROTOCOL_ENVELOPE_BYTES,
  canonicalizeBytes,
  didKeyDecode,
  federationSignatureErrors,
  sha256Base64url,
  signProtocolEnvelope,
  verifyProtocolEnvelope,
  type ProtocolEnvelope,
  type ProtocolEnvelopeDraft,
} from '../signatures/index.ts';
import {
  conflictsWith,
  entryFor,
  maxAgeOf,
  portableErr,
  subjectKeyOf,
  toMirrorView,
  validateInbound,
} from '../portable/index.ts';
import { blockRuleRepo, evaluateBlockRules, type BlockRuleRecord } from '../../interop/blocklists/index.ts';
import {
  FEDERATION_RECORDS_ERRORS,
  recordsErr,
  recordsError,
  type FederationRecordsErrorCode,
} from './errors.ts';
import {
  ADVISORY_REMOVAL_REASONS,
  ALL_TOMBSTONE_REASONS,
  AUTHOR_TOMBSTONE_REASONS,
  RECORDS_MAX_BATCH_BYTES,
  RECORDS_MAX_BATCH_ENVELOPES,
  RECORDS_MAX_FUTURE_SKEW_MS,
  RECORDS_MAX_PARTICIPANTS_BYTES,
  RECORDS_MAX_PENDING_SUBJECT_PER_AUTHOR,
  RECORDS_MAX_REJECTIONS_EMITTED_PER_BATCH,
  RECORDS_MAX_STATEMENT_OF_REASONS_CP,
  RECORDS_MAX_VIA_RELAYS,
  RECORDS_MODULE,
  RECORDS_PENDING_SUBJECT_TTL_MS,
  RECORDS_PENDING_TOMBSTONE_ISSUER_CAP,
  RECORDS_PENDING_TOMBSTONE_TENANT_CAP,
  RECORDS_QUARANTINE_TTL_MS,
  RECORDS_SIGNER_DOC_BUFFER_MS,
  RECORDS_TOMBSTONE_MIN_RETENTION_MS,
  RECORD_AUDIENCES,
  RECORD_SOURCE_KINDS,
  RECORD_STATUSES,
  RECORD_STATUS_REASONS,
  TOMBSTONE_ISSUER_KINDS,
  TOMBSTONE_KINDS,
  TOMBSTONE_STATUSES,
  chainHeadId,
  chainHeadRecordSchema,
  chainHeadRepo,
  collectAllRecords,
  collectAllTombstones,
  createStatementIngestRegistry,
  federatedRecordRepo,
  federatedRecordSchema,
  recordAcceptedEvent,
  recordMachine,
  recordRecipientSchema,
  recordRejectedEvent,
  recordVerificationSchema,
  rejectionLogRepo,
  rejectionLogSchema,
  relayReceiptSchema,
  tombstoneAppliedEvent,
  tombstoneMachine,
  tombstoneRecordSchema,
  tombstoneRepo,
  type ChainHeadRecord,
  type FederatedRecord,
  type FederatedRecordStatus,
  type FederatedRecordStatusReason,
  type RecordAudience,
  type RecordRecipient,
  type RecordSourceKind,
  type RecordVerificationFact,
  type RejectionLogEntry,
  type RelayReceipt,
  type StatementIngestPort,
  type StatementIngestProvenance,
  type StatementIngestRegistry,
  type StatementIngestResult,
  type TombstoneIssuerKind,
  type TombstoneKind,
  type TombstoneReason,
  type TombstoneRecord,
  type TombstoneStatus,
} from './model.ts';

export {
  FEDERATION_RECORDS_ERRORS,
  recordsErr,
  recordsError,
  type FederationRecordsErrorCode,
  ADVISORY_REMOVAL_REASONS,
  ALL_TOMBSTONE_REASONS,
  AUTHOR_TOMBSTONE_REASONS,
  RECORDS_MAX_BATCH_BYTES,
  RECORDS_MAX_BATCH_ENVELOPES,
  RECORDS_MAX_FUTURE_SKEW_MS,
  RECORDS_MAX_PARTICIPANTS_BYTES,
  RECORDS_MAX_PENDING_SUBJECT_PER_AUTHOR,
  RECORDS_MAX_REJECTIONS_EMITTED_PER_BATCH,
  RECORDS_MAX_STATEMENT_OF_REASONS_CP,
  RECORDS_MAX_VIA_RELAYS,
  RECORDS_MODULE,
  RECORDS_PENDING_SUBJECT_TTL_MS,
  RECORDS_PENDING_TOMBSTONE_ISSUER_CAP,
  RECORDS_PENDING_TOMBSTONE_TENANT_CAP,
  RECORDS_QUARANTINE_TTL_MS,
  RECORDS_SIGNER_DOC_BUFFER_MS,
  RECORDS_TOMBSTONE_MIN_RETENTION_MS,
  RECORD_AUDIENCES,
  RECORD_SOURCE_KINDS,
  RECORD_STATUSES,
  RECORD_STATUS_REASONS,
  TOMBSTONE_ISSUER_KINDS,
  TOMBSTONE_KINDS,
  TOMBSTONE_STATUSES,
  chainHeadId,
  chainHeadRecordSchema,
  chainHeadRepo,
  createStatementIngestRegistry,
  federatedRecordRepo,
  federatedRecordSchema,
  recordAcceptedEvent,
  recordMachine,
  recordRecipientSchema,
  recordRejectedEvent,
  recordVerificationSchema,
  rejectionLogRepo,
  rejectionLogSchema,
  relayReceiptSchema,
  tombstoneAppliedEvent,
  tombstoneMachine,
  tombstoneRecordSchema,
  tombstoneRepo,
  type ChainHeadRecord,
  type FederatedRecord,
  type FederatedRecordStatus,
  type FederatedRecordStatusReason,
  type RecordAudience,
  type RecordRecipient,
  type RecordSourceKind,
  type RecordVerificationFact,
  type RejectionLogEntry,
  type RelayReceipt,
  type StatementIngestPort,
  type StatementIngestProvenance,
  type StatementIngestRegistry,
  type StatementIngestResult,
  type TombstoneIssuerKind,
  type TombstoneKind,
  type TombstoneReason,
  type TombstoneRecord,
  type TombstoneStatus,
};

const TOMBSTONE_TYPE = 'classrup.federation.tombstone/v1';
const REMOVAL_TYPE = 'classrup.federation.relay_removal/v1';
const ACK_TYPE = 'classrup.federation.ack/v1';
const LISTING_TYPE = 'classrup.bazaar.listing/v1';
const UTF8_ENCODER = new TextEncoder();

export interface RecordsOptions {
  /** 'vault' or 'relay'. */
  readonly mode?: 'vault' | 'relay';
  /** Local principal DID (vault mode) or local relay DID (relay mode). */
  readonly localPrincipal?: string;
  /** Local signing key DID (defaults to localPrincipal). */
  readonly localSignerKey?: string;
  /** Local relay identifier (relay mode). */
  readonly localRelayId?: string;
  /** Optional raw Ed25519 private key for signing statements via `signProtocolEnvelope`. */
  readonly signingPrivateKey?: Uint8Array;
  /** Custom envelope signer callback (used if `signingPrivateKey` is omitted). */
  readonly signEnvelope?: (draft: ProtocolEnvelopeDraft) => Promise<Result<ProtocolEnvelope, AppError>> | Result<ProtocolEnvelope, AppError>;
  /** Optional feature flag check for F11 federation. Defaults to true. */
  readonly isFederationEnabled?: () => boolean | Promise<boolean>;
  /** Optional containment sentinel `federation_off` (F16.S03.M03). */
  readonly isFederationKilled?: () => boolean | Promise<boolean>;
  /** Optional consent check for publishing public statements (V13). */
  readonly checkPublishConsent?: (authorDid: string, type: string) => boolean | Promise<boolean>;
  /** Optional blocked-party check (V16, vault receive). */
  readonly isBlockedEither?: (authorDid: string) => boolean | Promise<boolean>;
  /** Optional signer authorization / key status predicate (V14/V15). */
  readonly authorizeSigner?: (
    envelope: ProtocolEnvelope,
  ) =>
    | Promise<
        | { readonly outcome: 'accept'; readonly signerRole: string; readonly keyStatus?: 'active' }
        | { readonly outcome: 'quarantine'; readonly reason: 'signer_role_invalid' | 'signer_key_revoked' }
        | { readonly outcome: 'doc_unknown' }
      >
    | { readonly outcome: 'accept'; readonly signerRole: string; readonly keyStatus?: 'active' }
    | { readonly outcome: 'quarantine'; readonly reason: 'signer_role_invalid' | 'signer_key_revoked' }
    | { readonly outcome: 'doc_unknown' };
  /** Optional relay intake admission hook for hosted vault keys (V18-V23). */
  readonly admitHostedRecord?: (envelope: ProtocolEnvelope) => Promise<Result<void, AppError>> | Result<void, AppError>;
  /** Optional relay receipt issuer for accepted envelopes at relay ingest. */
  readonly issueReceipt?: (input: {
    readonly cid: string;
    readonly digest: string;
    readonly receivedAt: string;
  }) => Promise<RelayReceipt | undefined> | RelayReceipt | undefined;
  /** Optional commitment/fork conflict notifier (F11.S02.M03). */
  readonly onConflictDetected?: (input: {
    readonly kind: 'fork_seq' | 'commitment_conflict';
    readonly author: string;
    readonly statementClass: 'public_projection' | 'commitment';
    readonly chainKey?: { readonly signerKey: string; readonly stream: string };
    readonly seq?: number;
    readonly subjectRef?: string;
    readonly candidates: readonly ProtocolEnvelope[];
  }) => Promise<void> | void;
  /** Optional in-process StatementIngestPort registry (N26). */
  readonly ingestRegistry?: StatementIngestRegistry;
  /** Optional hook called inside publish/tombstone transaction to queue outbox entries (N25). */
  readonly onPublished?: (record: FederatedRecord) => Promise<void> | void;
}

function payloadDigestOf(payload: unknown): string {
  return `sha256-${sha256Base64url(canonicalizeBytes(payload))}`;
}

function byteLengthOf(value: unknown): number {
  return UTF8_ENCODER.encode(typeof value === 'string' ? value : JSON.stringify(value)).byteLength;
}

function versionFieldOf(type: string, payload: unknown, seq: number): number {
  const entry = entryFor(type, { followAlias: true });
  const field = entry?.versionField;
  if (field && field !== 'seq' && payload !== null && typeof payload === 'object' && !Array.isArray(payload)) {
    const val = (payload as Record<string, unknown>)[field];
    if (typeof val === 'number' && Number.isInteger(val) && val >= 0) return val;
  }
  return seq;
}

function retentionMsFor(type: string | undefined): number {
  const age = type !== undefined ? (maxAgeOf(type) ?? 0) : 0;
  return Math.max(RECORDS_TOMBSTONE_MIN_RETENTION_MS, age);
}

function normalizeTombstoneReason(raw: unknown, kind: TombstoneKind): TombstoneReason | null {
  if (typeof raw !== 'string') return null;
  if (kind === 'tombstone') {
    if (raw === 'owner') return 'owner_withdrawn';
    return (AUTHOR_TOMBSTONE_REASONS as readonly string[]).includes(raw) ? (raw as TombstoneReason) : null;
  }
  return (ADVISORY_REMOVAL_REASONS as readonly string[]).includes(raw) ? (raw as TombstoneReason) : null;
}

function buildMirrorOutput(rec: FederatedRecord, revision: number) {
  const env = rec.envelope as ProtocolEnvelope | undefined;
  let mirror: unknown = env?.payload ?? null;
  if (env) {
    const validated = validateInbound(env);
    if (validated.ok) {
      const view = toMirrorView(validated.value);
      if (view.ok) mirror = view.value;
    }
  }
  return {
    recordId: rec.id,
    cid: rec.cid,
    type: rec.type,
    author: rec.author,
    seq: rec.seq,
    revision,
    mirror,
    provenance: {
      ...(rec.receivedFromRelay !== undefined ? { receivedFromRelay: rec.receivedFromRelay } : {}),
      via: rec.via,
      receivedAt: rec.receivedAt,
      verifiedAt: rec.verifiedAt,
      claimedAt: rec.claimedAt,
      ...(rec.relayReceipts?.[0] ? { relayReceipt: rec.relayReceipts[0] } : {}),
      ...(rec.relayRemovals && rec.relayRemovals.length > 0 ? { relayRemovals: rec.relayRemovals } : {}),
    },
  };
}

/** Releases buffered records waiting on `(type, subjectRef)` once the subject-creating statement is accepted (N28). */
export async function releasePendingSubjectRecords(
  tx: WriteScope,
  type: string,
  subjectRef: string,
  ingestRegistry: StatementIngestRegistry,
  nowMs: number,
): Promise<Result<string[], AppError>> {
  const repo = tx.repo(federatedRecordRepo);
  const waiting = collectAllRecords(repo)
    .filter(
      (r) =>
        r.data.status === 'buffered' &&
        r.data.statusReason === 'subject_unknown' &&
        r.data.type === type &&
        r.data.subjectRef === subjectRef,
    )
    .sort((a, b) => a.data.seq - b.data.seq);

  const owner = ingestRegistry.lookup(type);
  if (!owner) return ok([]);

  const now = toIso(nowMs);
  const released: string[] = [];
  for (const row of waiting) {
    const env = row.data.envelope as ProtocolEnvelope | undefined;
    if (!env) continue;
    const verification: RecordVerificationFact = row.data.verification ?? {
      signerDid: row.data.author,
      keyId: row.data.signerKey,
      keyStatus: 'active',
      checkedAt: row.data.verifiedAt,
    };
    const res = await owner.ingest(env, {
      recordId: row.id,
      cid: row.data.cid,
      receivedAt: row.data.receivedAt,
      sourceKind: row.data.sourceKind,
      ...(row.data.receivedFromRelay ? { receivedFromRelay: row.data.receivedFromRelay } : {}),
      ...(row.data.relayReceipts ? { relayReceipts: row.data.relayReceipts } : {}),
      verification,
    });
    if (res.kind === 'ok') {
      const { statusReason: _r, bufferedUntil: _b, subjectRef: _s, ...rest } = row.data;
      const saved = repo.put(
        row.id,
        { ...rest, status: 'accepted', ingestedAt: now, updatedAt: now },
        { expectedRevision: row.revision },
      );
      if (!saved.ok) return saved;
      released.push(row.data.cid);
    }
  }
  return ok(released);
}

/** Builds all 11 F11.S01.M02 commands and queries for registration on the kernel Bus. */
export function recordsDefinitions(options: RecordsOptions = {}) {
  const mode = options.mode ?? 'vault';

  async function signDraft(draft: ProtocolEnvelopeDraft): Promise<Result<ProtocolEnvelope, AppError>> {
    if (options.signEnvelope) return options.signEnvelope(draft);
    if (options.signingPrivateKey) {
      return signProtocolEnvelope(draft, options.signingPrivateKey, options.localSignerKey);
    }
    return err(appError('DEPENDENCY_UNAVAILABLE', { params: { dependency: 'statement_signer' } }));
  }

  function recordRejection(
    ctx: CommandContext,
    cid: string,
    sourceKind: RecordSourceKind,
    code: string,
    reason: string,
    peerId: string | undefined,
    emittedCounter: { count: number; suppressed: number },
  ): void {
    const cidPrefix = cid.slice(0, 12);
    const now = toIso(ctx.clock.now());
    const id = ctx.ids.next();
    ctx.tx.repo(rejectionLogRepo).put(
      id,
      { id, cidPrefix, sourceKind, ...(peerId ? { peerId } : {}), code, at: now },
      { expectedRevision: 0 },
    );
    if (emittedCounter.count < RECORDS_MAX_REJECTIONS_EMITTED_PER_BATCH) {
      emittedCounter.count += 1;
      ctx.emit(recordRejectedEvent, {
        aggregate: { type: 'record', id },
        revision: 1,
        payload: {
          cidPrefix,
          sourceKind,
          ...(peerId ? { peerId } : {}),
          code,
          reason,
        },
      });
    } else {
      emittedCounter.suppressed += 1;
    }
  }

  /** Drops impossible foreign pending_target tombstones when a valid non-tombstone record arrives at `cid`. */
  function evictForeignPendingTombstones(
    ctx: CommandContext,
    targetCid: string,
    realAuthor: string,
    sourceKind: RecordSourceKind,
    peerId: string | undefined,
    emittedCounter: { count: number; suppressed: number },
  ): void {
    const tRepo = ctx.tx.repo(tombstoneRepo);
    const now = toIso(ctx.clock.now());
    for (const row of collectAllTombstones(tRepo)) {
      if (row.data.status !== 'pending_target') continue;
      if (row.data.targetCid !== targetCid || row.data.author === realAuthor) continue;
      const nextStatus = tombstoneMachine.next(row.data.status, 'reject');
      if (!nextStatus.ok) continue;
      const saved = tRepo.put(
        row.id,
        { ...row.data, status: nextStatus.value, updatedAt: now },
        { expectedRevision: row.revision },
      );
      if (saved.ok) {
        recordRejection(ctx, row.data.cid, sourceKind, 'FEDERATION_TOMBSTONE_UNAUTHORIZED', 'foreign_pending_target_evicted', peerId, emittedCounter);
      }
    }
  }

  function evaluateStoredBlockRules(
    ctx: CommandContext,
    input: { peerRelayId?: string; author: string; cid: string; payload: unknown; type: string },
  ) {
    const bRepo = ctx.tx.repo(blockRuleRepo);
    const rules: BlockRuleRecord[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = bRepo.query({ where: { status: 'active' }, limit: 500, ...(cursor ? { cursor } : {}) });
      if (!page.ok) break;
      for (const r of page.value.items) rules.push(r.data);
      if (!page.value.nextCursor) break;
      cursor = page.value.nextCursor;
    }
    const contentHashes = [payloadDigestOf(input.payload)];
    return evaluateBlockRules(
      rules,
      {
        ...(input.peerRelayId ? { peerRelayId: input.peerRelayId } : {}),
        author: input.author,
        cid: input.cid,
        contentHashes,
        type: input.type,
      },
      ctx.clock.now(),
    );
  }

  async function processSingleEnvelope(
    ctx: CommandContext,
    raw: unknown,
    sourceKind: RecordSourceKind,
    peerId: string | undefined,
    emittedCounter: { count: number; suppressed: number },
  ): Promise<{
    cid: string;
    outcome: 'accepted' | 'duplicate' | 'buffered' | 'held' | 'hidden' | 'quarantined' | 'rejected';
    code?: string;
    receipt?: RelayReceipt;
    ackCid?: string;
  }> {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      recordRejection(ctx, '', sourceKind, 'VALIDATION_FAILED', 'invalid_envelope_shape', peerId, emittedCounter);
      return { cid: '', outcome: 'rejected', code: 'VALIDATION_FAILED' };
    }
    const envBytes = byteLengthOf(raw);
    if (envBytes > MAX_PROTOCOL_ENVELOPE_BYTES) {
      recordRejection(ctx, '', sourceKind, 'FEDERATION_BATCH_TOO_LARGE', 'envelope_too_large', peerId, emittedCounter);
      return { cid: '', outcome: 'rejected', code: 'FEDERATION_BATCH_TOO_LARGE' };
    }

    const serialized = JSON.stringify(raw);
    const verified = verifyProtocolEnvelope(serialized);
    if (!verified.ok) {
      const cidGuess = typeof (raw as { cid?: unknown }).cid === 'string' ? (raw as { cid: string }).cid : '';
      recordRejection(ctx, cidGuess, sourceKind, verified.error.code, 'signature_or_cid_invalid', peerId, emittedCounter);
      return { cid: cidGuess, outcome: 'rejected', code: verified.error.code };
    }

    const env = raw as ProtocolEnvelope;
    const { cid, author, signerKey } = verified.value;
    const { type } = env;
    const nowMs = ctx.clock.now();
    const now = toIso(nowMs);

    // V05: envelope shape (seq >= 1, prev iff seq > 1, stream).
    const extStream = typeof env.ext?.['stream'] === 'string' ? env.ext['stream'] : 'pub';
    if (!Number.isInteger(env.seq) || env.seq < 1 || (env.seq === 1 ? env.prev !== null : typeof env.prev !== 'string')) {
      recordRejection(ctx, cid, sourceKind, 'VALIDATION_FAILED', 'invalid_chain_shape', peerId, emittedCounter);
      return { cid, outcome: 'rejected', code: 'VALIDATION_FAILED' };
    }

    const entry = entryFor(type, { followAlias: true });
    if (!entry) {
      recordRejection(ctx, cid, sourceKind, 'FEDERATION_SIGNER_ROLE_INVALID', 'unregistered_type', peerId, emittedCounter);
      return { cid, outcome: 'rejected', code: 'FEDERATION_SIGNER_ROLE_INVALID' };
    }

    const audience: RecordAudience =
      entry.audience === 'participants' ? 'participants' : entry.audience === 'relay' ? 'relay' : 'public';

    // V03 participants <= 12288 bytes.
    if (audience === 'participants' && envBytes > RECORDS_MAX_PARTICIPANTS_BYTES) {
      recordRejection(ctx, cid, sourceKind, 'FEDERATION_BATCH_TOO_LARGE', 'participants_envelope_too_large', peerId, emittedCounter);
      return { cid, outcome: 'rejected', code: 'FEDERATION_BATCH_TOO_LARGE' };
    }
    // V10: relays never accept participants statements from peers.
    if (mode === 'relay' && audience === 'participants') {
      recordRejection(ctx, cid, sourceKind, 'FEDERATION_ORIGIN_MISMATCH', 'participants_not_allowed_on_relay', peerId, emittedCounter);
      return { cid, outcome: 'rejected', code: 'FEDERATION_ORIGIN_MISMATCH' };
    }

    // V16 (vault receive): blocked-party silent drop.
    if (mode === 'vault' && options.isBlockedEither && (await options.isBlockedEither(author))) {
      return { cid, outcome: 'rejected', code: 'BLOCKED_PARTY' };
    }

    // V06: block rules before storage.
    const blockEval = evaluateStoredBlockRules(ctx, {
      ...(peerId ? { peerRelayId: peerId } : {}),
      author,
      cid,
      payload: env.payload,
      type,
    });
    if (blockEval.decision === 'reject') {
      recordRejection(ctx, cid, sourceKind, 'FEDERATION_NOT_ACCEPTED', 'blocked', peerId, emittedCounter);
      return { cid, outcome: 'rejected', code: 'FEDERATION_NOT_ACCEPTED' };
    }

    // V08: age & future clock skew (vault import exempt from age limit).
    const createdAtMs = Date.parse(env.createdAt);
    const maxAge = maxAgeOf(type);
    if (
      Number.isNaN(createdAtMs) ||
      createdAtMs > nowMs + RECORDS_MAX_FUTURE_SKEW_MS ||
      (sourceKind !== 'import' && maxAge !== null && maxAge !== undefined && nowMs - createdAtMs > maxAge)
    ) {
      recordRejection(ctx, cid, sourceKind, 'FEDERATION_RECORD_TIME_INVALID', 'record_time_invalid', peerId, emittedCounter);
      return { cid, outcome: 'rejected', code: 'FEDERATION_RECORD_TIME_INVALID' };
    }

    // V11 / V22: inbound payload shape + opt-in.
    if (audience === 'public') {
      const shaped = validateInbound(env);
      if (!shaped.ok) {
        recordRejection(ctx, cid, sourceKind, shaped.error.code, 'payload_invalid', peerId, emittedCounter);
        return { cid, outcome: 'rejected', code: shaped.error.code };
      }
      const payloadObj = (env.payload ?? {}) as Record<string, unknown>;
      if (sourceKind === 'peer_relay' && entry.type === LISTING_TYPE && payloadObj['federationOptIn'] !== true) {
        recordRejection(ctx, cid, sourceKind, 'FEDERATION_NOT_OPTED_IN', 'not_opted_in', peerId, emittedCounter);
        return { cid, outcome: 'rejected', code: 'FEDERATION_NOT_OPTED_IN' };
      }
    }

    // V14 / V15: signer authorization & key status.
    let signerRole = entry.signerRole;
    let verificationFact: RecordVerificationFact = {
      signerDid: author,
      keyId: signerKey,
      keyStatus: 'active',
      checkedAt: now,
    };
    if (options.authorizeSigner) {
      const verdict = await options.authorizeSigner(env);
      if (verdict.outcome === 'quarantine') {
        const qId = ctx.ids.next();
        ctx.tx.repo(federatedRecordRepo).put(
          qId,
          {
            id: qId,
            tenantId: ctx.tenantId,
            cid,
            audience,
            type,
            author,
            signerKey,
            stream: extStream,
            seq: env.seq,
            ...(env.prev ? { prev: env.prev } : {}),
            chainAnchor: false,
            chainGap: false,
            sourceKind,
            ...(peerId ? { receivedFromRelay: peerId } : {}),
            receivedAt: now,
            via: peerId ? [peerId] : [],
            verifiedAt: now,
            claimedAt: env.createdAt,
            status: 'quarantined',
            statusReason: verdict.reason,
            createdAt: now,
            updatedAt: now,
          },
          { expectedRevision: 0 },
        );
        return { cid, outcome: 'quarantined', code: 'FEDERATION_SIGNER_ROLE_INVALID' };
      }
      if (verdict.outcome === 'doc_unknown' && audience === 'public') {
        const bId = ctx.ids.next();
        ctx.tx.repo(federatedRecordRepo).put(
          bId,
          {
            id: bId,
            tenantId: ctx.tenantId,
            cid,
            audience,
            type,
            author,
            signerKey,
            stream: extStream,
            seq: env.seq,
            ...(env.prev ? { prev: env.prev } : {}),
            chainAnchor: false,
            chainGap: false,
            envelope: env,
            sourceKind,
            ...(peerId ? { receivedFromRelay: peerId } : {}),
            receivedAt: now,
            via: peerId ? [peerId] : [],
            verifiedAt: now,
            claimedAt: env.createdAt,
            status: 'buffered',
            statusReason: 'signer_doc_unknown',
            bufferedUntil: toIso(nowMs + RECORDS_SIGNER_DOC_BUFFER_MS),
            createdAt: now,
            updatedAt: now,
          },
          { expectedRevision: 0 },
        );
        return { cid, outcome: 'buffered' };
      }
      if (verdict.outcome === 'accept') {
        signerRole = verdict.signerRole;
        verificationFact = { signerDid: author, keyId: signerKey, keyStatus: 'active', checkedAt: now };
      }
    }

    // Hosted intake admission hooks V18-V23 (exempt: tombstone, move, move_cancel).
    const admissionExempt =
      type === TOMBSTONE_TYPE || type === 'classrup.federation.move/v1' || type === 'classrup.federation.move_cancel/v1';
    if (mode === 'relay' && sourceKind === 'hosted_device' && !admissionExempt && options.admitHostedRecord) {
      const admitted = await options.admitHostedRecord(env);
      if (!admitted.ok) {
        recordRejection(ctx, cid, sourceKind, admitted.error.code, 'intake_admission_refused', peerId, emittedCounter);
        return { cid, outcome: 'rejected', code: admitted.error.code };
      }
    }

    const rRepo = ctx.tx.repo(federatedRecordRepo);
    const tRepo = ctx.tx.repo(tombstoneRepo);
    const allRecords = collectAllRecords(rRepo);
    const allTombstones = collectAllTombstones(tRepo);

    // Handle inbound tombstone / relay_removal statements.
    if (type === TOMBSTONE_TYPE || type === REMOVAL_TYPE) {
      const existingStone = allTombstones.find((t) => t.data.cid === cid);
      if (existingStone) return { cid, outcome: 'duplicate' };
      const payload = (env.payload ?? {}) as Record<string, unknown>;
      const kind: TombstoneKind = type === TOMBSTONE_TYPE ? 'tombstone' : 'relay_removal';
      const target = String(payload['target'] ?? payload['targetCid'] ?? payload['targetRecordKey'] ?? '');
      const isCidTarget = target.startsWith('sha256-');
      const reason = normalizeTombstoneReason(payload['reason'] ?? payload['reasonCode'], kind);
      if (!target || !reason) {
        recordRejection(ctx, cid, sourceKind, 'VALIDATION_FAILED', 'invalid_tombstone_payload', peerId, emittedCounter);
        return { cid, outcome: 'rejected', code: 'VALIDATION_FAILED' };
      }
      if (kind === 'relay_removal') {
        const statementOfReasons = typeof payload['statementOfReasons'] === 'string' ? payload['statementOfReasons'] : '';
        const tId = ctx.ids.next();
        const advisory: TombstoneRecord = {
          id: tId,
          tenantId: ctx.tenantId,
          cid,
          kind: 'relay_removal',
          ...(isCidTarget ? { targetCid: target } : { targetRecordKey: target }),
          author,
          signerKey,
          issuerKind: 'origin_relay',
          relayId: typeof payload['relayId'] === 'string' ? payload['relayId'] : peerId,
          reason,
          ...(statementOfReasons ? { statementOfReasons } : {}),
          envelope: env,
          status: 'advisory',
          stubUntil: toIso(nowMs + RECORDS_TOMBSTONE_MIN_RETENTION_MS),
          createdAt: now,
          updatedAt: now,
        };
        tRepo.put(tId, advisory, { expectedRevision: 0 });
        ctx.emit(tombstoneAppliedEvent, {
          aggregate: { type: 'tombstone', id: tId },
          revision: 1,
          payload: {
            tombstoneId: tId,
            tombstoneCid: cid,
            kind: 'relay_removal',
            issuerKind: 'origin_relay',
            advisory: true,
            ...(advisory.relayId ? { relayId: advisory.relayId } : {}),
            ...(advisory.targetCid ? { targetCid: advisory.targetCid } : {}),
            ...(advisory.targetRecordKey ? { targetRecordKey: advisory.targetRecordKey } : {}),
            author,
            signerKey,
            reason,
            ...(advisory.stubUntil ? { stubUntil: advisory.stubUntil } : {}),
          },
        });
        return { cid, outcome: 'accepted' };
      }

      // Author tombstone (V12): check target author ownership if target is stored.
      const direct = isCidTarget ? allRecords.find((r) => r.data.cid === target) : undefined;
      if (direct && direct.data.author !== author) {
        recordRejection(ctx, cid, sourceKind, 'FEDERATION_TOMBSTONE_UNAUTHORIZED', 'target_author_mismatch', peerId, emittedCounter);
        return { cid, outcome: 'rejected', code: 'FEDERATION_TOMBSTONE_UNAUTHORIZED' };
      }
      const matchedTargets = allRecords.filter(
        (r) =>
          r.data.author === author &&
          (r.data.cid === target || (!isCidTarget && r.data.recordKey === target && r.data.seq <= env.seq)),
      );
      const isPending = matchedTargets.length === 0;
      if (isPending) {
        const livePending = allTombstones.filter(
          (t) => t.data.status === 'pending_target' && (!t.data.pendingUntil || Date.parse(t.data.pendingUntil) > nowMs),
        );
        const issuerCount = livePending.filter((t) => t.data.author === author).length;
        if (issuerCount >= RECORDS_PENDING_TOMBSTONE_ISSUER_CAP || livePending.length >= RECORDS_PENDING_TOMBSTONE_TENANT_CAP) {
          recordRejection(ctx, cid, sourceKind, 'RATE_LIMITED', 'pending_tombstone_cap', peerId, emittedCounter);
          return { cid, outcome: 'rejected', code: 'RATE_LIMITED' };
        }
      }

      const tId = ctx.ids.next();
      const stubMs = Math.max(
        RECORDS_TOMBSTONE_MIN_RETENTION_MS,
        ...matchedTargets.map((t) => retentionMsFor(t.data.type)),
      );
      const stone: TombstoneRecord = {
        id: tId,
        tenantId: ctx.tenantId,
        cid,
        kind: 'tombstone',
        ...(isCidTarget ? { targetCid: target } : { targetRecordKey: target }),
        author,
        signerKey,
        issuerKind: 'author',
        ...(direct ? { targetAuthor: direct.data.author } : matchedTargets[0] ? { targetAuthor: matchedTargets[0].data.author } : {}),
        reason,
        envelope: env,
        status: isPending ? 'pending_target' : 'applied',
        ...(isPending ? { pendingUntil: toIso(nowMs + RECORDS_TOMBSTONE_MIN_RETENTION_MS) } : { appliedAt: now, stubUntil: toIso(nowMs + stubMs) }),
        createdAt: now,
        updatedAt: now,
      };
      tRepo.put(tId, stone, { expectedRevision: 0 });
      for (const targetRow of matchedTargets) {
        if (targetRow.data.status === 'tombstoned') continue;
        const { envelope: _purged, ...stub } = targetRow.data;
        rRepo.put(
          targetRow.id,
          { ...stub, status: 'tombstoned', statusReason: 'tombstoned', purgedAt: now, updatedAt: now },
          { expectedRevision: targetRow.revision },
        );
      }
      if (!isPending) {
        ctx.emit(tombstoneAppliedEvent, {
          aggregate: { type: 'tombstone', id: tId },
          revision: 1,
          payload: {
            tombstoneId: tId,
            tombstoneCid: cid,
            kind: 'tombstone',
            issuerKind: 'author',
            advisory: false,
            ...(stone.targetCid ? { targetCid: stone.targetCid } : {}),
            ...(stone.targetRecordKey ? { targetRecordKey: stone.targetRecordKey } : {}),
            targetAuthor: author,
            author,
            signerKey,
            reason,
            ...(stone.stubUntil ? { stubUntil: stone.stubUntil } : {}),
          },
        });
      }
      return { cid, outcome: 'accepted' };
    }

    // Regular record: check applied & pending tombstones first!
    const recordKey = entry.statementClass === 'control' ? undefined : subjectKeyOf(type, env);
    // Part A invariant: evict any impossible foreign pending_target tombstones waiting at this cid.
    evictForeignPendingTombstones(ctx, cid, author, sourceKind, peerId, emittedCounter);

    const blockingStones = allTombstones.filter(
      (t) =>
        t.data.kind === 'tombstone' &&
        t.data.author === author &&
        (t.data.status === 'applied' || t.data.status === 'pending_target') &&
        (t.data.targetCid === cid || (recordKey !== undefined && t.data.targetRecordKey === recordKey)),
    );
    if (blockingStones.length > 0) {
      for (const stoneRow of blockingStones) {
        if (stoneRow.data.status === 'pending_target') {
          const stubUntil = toIso(nowMs + retentionMsFor(type));
          tRepo.put(
            stoneRow.id,
            {
              ...stoneRow.data,
              targetAuthor: author,
              status: 'applied',
              appliedAt: now,
              stubUntil,
              updatedAt: now,
            },
            { expectedRevision: stoneRow.revision },
          );
          ctx.emit(tombstoneAppliedEvent, {
            aggregate: { type: 'tombstone', id: stoneRow.id },
            revision: stoneRow.revision + 1,
            payload: {
              tombstoneId: stoneRow.id,
              tombstoneCid: stoneRow.data.cid,
              kind: 'tombstone',
              issuerKind: 'author',
              advisory: false,
              ...(stoneRow.data.targetCid ? { targetCid: stoneRow.data.targetCid } : {}),
              ...(stoneRow.data.targetRecordKey ? { targetRecordKey: stoneRow.data.targetRecordKey } : {}),
              targetAuthor: author,
              author,
              signerKey: stoneRow.data.signerKey,
              reason: stoneRow.data.reason,
              stubUntil,
            },
          });
        }
      }
      recordRejection(ctx, cid, sourceKind, 'FEDERATION_TOMBSTONED', 'tombstoned', peerId, emittedCounter);
      return { cid, outcome: 'rejected', code: 'FEDERATION_TOMBSTONED' };
    }

    // Dedup by cid: duplicate adds sending relay to `via` (max 5) and emits no event.
    const existing = allRecords.find((r) => r.data.cid === cid && r.data.status !== 'dropped');
    if (existing) {
      if (peerId && !existing.data.via.includes(peerId) && existing.data.via.length < RECORDS_MAX_VIA_RELAYS) {
        rRepo.put(
          existing.id,
          { ...existing.data, via: [...existing.data.via, peerId], updatedAt: now },
          { expectedRevision: existing.revision },
        );
      }
      return { cid, outcome: 'duplicate' };
    }

    // Fork detection on (author, signerKey, stream, seq).
    const samePosition = allRecords.find(
      (r) =>
        r.data.author === author &&
        r.data.signerKey === signerKey &&
        r.data.stream === extStream &&
        r.data.seq === env.seq &&
        (r.data.status === 'accepted' || r.data.status === 'hidden'),
    );
    if (samePosition && samePosition.data.cid !== cid) {
      const qId = ctx.ids.next();
      rRepo.put(
        qId,
        {
          id: qId,
          tenantId: ctx.tenantId,
          cid,
          audience,
          type,
          author,
          signerKey,
          stream: extStream,
          seq: env.seq,
          ...(env.prev ? { prev: env.prev } : {}),
          chainAnchor: false,
          chainGap: false,
          envelope: env,
          sourceKind,
          ...(peerId ? { receivedFromRelay: peerId } : {}),
          receivedAt: now,
          via: peerId ? [peerId] : [],
          verifiedAt: now,
          claimedAt: env.createdAt,
          signerRole,
          verification: verificationFact,
          status: 'quarantined',
          statusReason: 'fork',
          createdAt: now,
          updatedAt: now,
        },
        { expectedRevision: 0 },
      );
      rRepo.put(
        samePosition.id,
        { ...samePosition.data, status: 'quarantined', statusReason: 'fork', updatedAt: now },
        { expectedRevision: samePosition.revision },
      );
      if (options.onConflictDetected && samePosition.data.envelope) {
        await options.onConflictDetected({
          kind: 'fork_seq',
          author,
          statementClass: entry.commitment ? 'commitment' : 'public_projection',
          chainKey: { signerKey, stream: extStream },
          seq: env.seq,
          candidates: [samePosition.data.envelope as ProtocolEnvelope, env],
        });
      }
      return { cid, outcome: 'quarantined', code: 'FEDERATION_CHAIN_FORK' };
    }

    // Promise index commitment conflict detection.
    const subjectKey = entry.commitment ? subjectKeyOf(type, env) : undefined;
    const promiseDigest = entry.commitment ? payloadDigestOf(env.payload) : undefined;
    if (entry.commitment && subjectKey !== undefined && promiseDigest !== undefined) {
      const rival = allRecords.find(
        (r) =>
          r.data.status === 'accepted' &&
          r.data.subjectKey === subjectKey &&
          r.data.promiseDigest !== undefined &&
          r.data.promiseDigest !== promiseDigest &&
          conflictsWith(
            {
              author: r.data.author,
              cid: r.data.cid,
              type: r.data.type,
              payload: ((r.data.envelope as ProtocolEnvelope | undefined)?.payload ?? {}) as Readonly<Record<string, unknown>>,
            },
            {
              author,
              cid,
              type,
              payload: (env.payload ?? {}) as Readonly<Record<string, unknown>>,
            },
            { nowMs },
          ),
      );
      if (rival) {
        const qId = ctx.ids.next();
        rRepo.put(
          qId,
          {
            id: qId,
            tenantId: ctx.tenantId,
            cid,
            audience,
            type,
            author,
            signerKey,
            stream: extStream,
            seq: env.seq,
            ...(env.prev ? { prev: env.prev } : {}),
            chainAnchor: false,
            chainGap: false,
            subjectKey,
            promiseDigest,
            envelope: env,
            sourceKind,
            ...(peerId ? { receivedFromRelay: peerId } : {}),
            receivedAt: now,
            via: peerId ? [peerId] : [],
            verifiedAt: now,
            claimedAt: env.createdAt,
            signerRole,
            verification: verificationFact,
            status: 'quarantined',
            statusReason: 'commitment_conflict',
            createdAt: now,
            updatedAt: now,
          },
          { expectedRevision: 0 },
        );
        rRepo.put(
          rival.id,
          { ...rival.data, status: 'quarantined', statusReason: 'commitment_conflict', updatedAt: now },
          { expectedRevision: rival.revision },
        );
        if (options.onConflictDetected && rival.data.envelope) {
          await options.onConflictDetected({
            kind: 'commitment_conflict',
            author,
            statementClass: 'commitment',
            subjectRef: subjectKey,
            candidates: [rival.data.envelope as ProtocolEnvelope, env],
          });
        }
        return { cid, outcome: 'quarantined', code: 'FEDERATION_COMMITMENT_CONFLICT' };
      }
    }

    // Chain anchor / gap computation.
    const hRepo = ctx.tx.repo(chainHeadRepo);
    const hId = chainHeadId(author, signerKey, extStream);
    const headRow = hRepo.get(hId);
    const isAnchor = headRow === undefined;
    let isGap = false;
    if (headRow) {
      if (env.seq > headRow.data.seq + 1 && env.seq <= headRow.data.seq + 100) {
        // Buffer gap of 1..100 for up to 24 h.
        const bId = ctx.ids.next();
        rRepo.put(
          bId,
          {
            id: bId,
            tenantId: ctx.tenantId,
            cid,
            audience,
            type,
            author,
            signerKey,
            stream: extStream,
            seq: env.seq,
            ...(env.prev ? { prev: env.prev } : {}),
            chainAnchor: false,
            chainGap: false,
            ...(recordKey ? { recordKey } : {}),
            envelope: env,
            sourceKind,
            ...(peerId ? { receivedFromRelay: peerId } : {}),
            receivedAt: now,
            via: peerId ? [peerId] : [],
            verifiedAt: now,
            claimedAt: env.createdAt,
            signerRole,
            verification: verificationFact,
            status: 'buffered',
            statusReason: 'chain_gap',
            bufferedUntil: toIso(nowMs + RECORDS_SIGNER_DOC_BUFFER_MS),
            createdAt: now,
            updatedAt: now,
          },
          { expectedRevision: 0 },
        );
        return { cid, outcome: 'buffered' };
      }
      if (env.seq > headRow.data.seq + 100) isGap = true;
    }

    const hiddenByRuleIds = blockEval.decision === 'hide' ? [...blockEval.matchedRuleIds] : undefined;
    const recordId = ctx.ids.next();
    const version = versionFieldOf(type, env.payload, env.seq);

    // StatementIngestPort dispatch (N26 / N28) in vault receive mode when registry is provided.
    let ingestedAt: string | undefined;
    if (options.ingestRegistry && !hiddenByRuleIds) {
      const ownerPort = options.ingestRegistry.lookup(type);
      if (ownerPort) {
        const res = await ownerPort.ingest(env, {
          recordId,
          cid,
          receivedAt: now,
          sourceKind,
          ...(peerId ? { receivedFromRelay: peerId } : {}),
          verification: verificationFact,
        });
        if (res.kind === 'pending') {
          const pendingForAuthor = allRecords.filter(
            (r) => r.data.status === 'buffered' && r.data.statusReason === 'subject_unknown' && r.data.author === author,
          ).length;
          if (pendingForAuthor >= RECORDS_MAX_PENDING_SUBJECT_PER_AUTHOR) {
            recordRejection(ctx, cid, sourceKind, 'RATE_LIMITED', 'pending_subject_cap', peerId, emittedCounter);
            return { cid, outcome: 'rejected', code: 'RATE_LIMITED' };
          }
          rRepo.put(
            recordId,
            {
              id: recordId,
              tenantId: ctx.tenantId,
              cid,
              audience,
              type,
              author,
              signerKey,
              stream: extStream,
              seq: env.seq,
              ...(env.prev ? { prev: env.prev } : {}),
              chainAnchor: isAnchor,
              ...(isAnchor ? { anchoredAt: now } : {}),
              chainGap: isGap,
              ...(recordKey ? { recordKey } : {}),
              version,
              envelope: env,
              sourceKind,
              ...(peerId ? { receivedFromRelay: peerId } : {}),
              receivedAt: now,
              via: peerId ? [peerId] : [],
              verifiedAt: now,
              claimedAt: env.createdAt,
              subjectRef: res.subjectRef,
              signerRole,
              verification: verificationFact,
              status: 'buffered',
              statusReason: 'subject_unknown',
              bufferedUntil: toIso(nowMs + RECORDS_PENDING_SUBJECT_TTL_MS),
              createdAt: now,
              updatedAt: now,
            },
            { expectedRevision: 0 },
          );
          return { cid, outcome: 'buffered' };
        }
        if (res.kind === 'refused') {
          rRepo.put(
            recordId,
            {
              id: recordId,
              tenantId: ctx.tenantId,
              cid,
              audience,
              type,
              author,
              signerKey,
              stream: extStream,
              seq: env.seq,
              ...(env.prev ? { prev: env.prev } : {}),
              chainAnchor: false,
              chainGap: false,
              sourceKind,
              ...(peerId ? { receivedFromRelay: peerId } : {}),
              receivedAt: now,
              via: peerId ? [peerId] : [],
              verifiedAt: now,
              claimedAt: env.createdAt,
              status: 'quarantined',
              statusReason: 'owner_refused',
              createdAt: now,
              updatedAt: now,
            },
            { expectedRevision: 0 },
          );
          return { cid, outcome: 'quarantined', code: res.code };
        }
        ingestedAt = now;
      }
    }

    // Issue relay receipt if relay ingest.
    let receipt: RelayReceipt | undefined;
    if (mode === 'relay' && options.issueReceipt) {
      receipt = await options.issueReceipt({ cid, digest: payloadDigestOf(env), receivedAt: now });
    }

    // Supersession by registry version member (never createdAt).
    let supersededRecordId: string | undefined;
    if (recordKey && !hiddenByRuleIds) {
      const older = allRecords.find(
        (r) =>
          r.data.author === author &&
          r.data.recordKey === recordKey &&
          r.data.status === 'accepted' &&
          !r.data.supersededBy &&
          (r.data.version ?? r.data.seq) < version,
      );
      if (older) {
        supersededRecordId = older.id;
        rRepo.put(older.id, { ...older.data, supersededBy: recordId, updatedAt: now }, { expectedRevision: older.revision });
      }
    }

    // Counterparty ack signing (vault receive: participants statement addressed to localPrincipal, acknowledger === 'counterparty').
    let ackCid: string | undefined;
    const rawRecipients = env.ext?.['recipients'];
    const parsedRecipients: RecordRecipient[] | undefined = Array.isArray(rawRecipients)
      ? rawRecipients
          .filter((item): item is Record<string, unknown> => item !== null && typeof item === 'object')
          .filter((item) => typeof item['did'] === 'string' && typeof item['relayId'] === 'string' && typeof item['mailboxId'] === 'string')
          .map((item) => ({ did: String(item['did']), relayId: String(item['relayId']), mailboxId: String(item['mailboxId']) }))
      : undefined;
    if (
      mode === 'vault' &&
      !hiddenByRuleIds &&
      audience === 'participants' &&
      entry.acknowledger === 'counterparty' &&
      options.localPrincipal !== undefined &&
      author !== options.localPrincipal &&
      parsedRecipients?.some((rec) => rec.did === options.localPrincipal) &&
      (options.signingPrivateKey !== undefined || options.signEnvelope !== undefined)
    ) {
      const ackSigner = options.localSignerKey ?? options.localPrincipal;
      const ackHeadId = chainHeadId(options.localPrincipal, ackSigner, extStream);
      const ackHead = hRepo.get(ackHeadId);
      const ackSeq = (ackHead?.data.seq ?? 0) + 1;
      const ackDraft: ProtocolEnvelopeDraft = {
        v: 1,
        type: ACK_TYPE,
        author: options.localPrincipal,
        createdAt: now,
        seq: ackSeq,
        prev: ackHead?.data.cid ?? null,
        payload: { ackedCid: cid },
        ext: { stream: extStream, audience: 'participants', signerKey: ackSigner },
      };
      const signedAck = await signDraft(ackDraft);
      if (signedAck.ok) {
        ackCid = signedAck.value.cid;
        hRepo.put(
          ackHeadId,
          {
            author: options.localPrincipal,
            signerKey: ackSigner,
            stream: extStream,
            seq: ackSeq,
            cid: ackCid,
            anchored: true,
            anchoredAt: ackHead?.data.anchoredAt ?? now,
            forkCids: ackHead?.data.forkCids ?? [],
            conflictSeqs: ackHead?.data.conflictSeqs ?? [],
          },
          { expectedRevision: ackHead?.revision ?? 0 },
        );
      }
    }

    const finalStatus: FederatedRecordStatus = hiddenByRuleIds ? 'hidden' : 'accepted';
    const record: FederatedRecord = {
      id: recordId,
      tenantId: ctx.tenantId,
      cid,
      audience,
      ...(parsedRecipients && parsedRecipients.length > 0 ? { recipients: parsedRecipients } : {}),
      type,
      author,
      signerKey,
      stream: extStream,
      seq: env.seq,
      ...(env.prev ? { prev: env.prev } : {}),
      chainAnchor: isAnchor,
      ...(isAnchor ? { anchoredAt: now } : {}),
      chainGap: isGap,
      ...(recordKey ? { recordKey } : {}),
      version,
      ...(subjectKey ? { subjectKey } : {}),
      ...(promiseDigest ? { promiseDigest } : {}),
      envelope: env,
      sourceKind,
      ...(peerId ? { receivedFromRelay: peerId } : {}),
      receivedAt: now,
      via: peerId ? [peerId] : [],
      verifiedAt: now,
      claimedAt: env.createdAt,
      ...(receipt ? { relayReceipts: [receipt] } : {}),
      ...(ingestedAt ? { ingestedAt } : {}),
      verification: verificationFact,
      signerRole,
      status: finalStatus,
      ...(hiddenByRuleIds ? { statusReason: 'hidden_by_rule' as const, hiddenByRuleIds } : {}),
      ...(ackCid ? { ackCid } : {}),
      createdAt: now,
      updatedAt: now,
    };
    rRepo.put(recordId, record, { expectedRevision: 0 });

    if (!headRow || env.seq > headRow.data.seq) {
      hRepo.put(
        hId,
        {
          author,
          signerKey,
          stream: extStream,
          seq: env.seq,
          cid,
          anchored: true,
          anchoredAt: headRow?.data.anchoredAt ?? now,
          forkCids: headRow?.data.forkCids ?? [],
          conflictSeqs: headRow?.data.conflictSeqs ?? [],
        },
        { expectedRevision: headRow?.revision ?? 0 },
      );
    }

    if (finalStatus === 'accepted') {
      ctx.emit(recordAcceptedEvent, {
        aggregate: { type: 'record', id: recordId },
        revision: 1,
        payload: {
          recordId,
          cid,
          type,
          author,
          signerKey,
          stream: extStream,
          seq: env.seq,
          audience,
          ...(parsedRecipients && parsedRecipients.length > 0 ? { recipients: parsedRecipients } : {}),
          sourceKind,
          ...(peerId ? { receivedFromRelay: peerId } : {}),
          local: sourceKind === 'local',
          chainGap: isGap,
          ...(recordKey ? { recordKey } : {}),
          version,
          ...(supersededRecordId ? { supersededRecordId } : {}),
          verification: verificationFact,
        },
      });
    }

    return {
      cid,
      outcome: finalStatus === 'hidden' ? 'hidden' : 'accepted',
      ...(receipt ? { receipt } : {}),
      ...(ackCid ? { ackCid } : {}),
    };
  }

  const ingest = defineCommand({
    name: 'federation.record.ingest',
    module: RECORDS_MODULE,
    capability: 'federation.record.ingest',
    idempotent: true,
    input: z.strictObject({
      batchId: z.string().min(1).max(128),
      envelopes: z.array(z.unknown()),
      senderKind: z.enum(['peer_relay', 'hosted_device']).default('peer_relay'),
      peerId: z.string().min(1).max(200).optional(),
    }),
    async handler(ctx: CommandContext, input) {
      // V01: containment sentinel & flag for peer_relay requests; hosted_device is never gated by sentinel.
      if (input.senderKind === 'peer_relay') {
        if (options.isFederationKilled && (await options.isFederationKilled())) {
          return err(appError('FEATURE_DISABLED', { params: { reason: 'federation_killed' } }));
        }
        if (options.isFederationEnabled && !(await options.isFederationEnabled())) {
          return err(appError('FEATURE_DISABLED', { params: { flag: 'F11' } }));
        }
      }
      // V03: 1..100 envelopes and body <= 4 MiB.
      if (input.envelopes.length === 0) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'envelopes', code: 'empty_batch' }] }));
      }
      if (input.envelopes.length > RECORDS_MAX_BATCH_ENVELOPES || byteLengthOf(input.envelopes) > RECORDS_MAX_BATCH_BYTES) {
        return recordsErr('FEDERATION_BATCH_TOO_LARGE', { maxEnvelopes: RECORDS_MAX_BATCH_ENVELOPES });
      }

      const sourceKind: RecordSourceKind = input.senderKind === 'hosted_device' ? 'hosted_device' : 'peer_relay';
      const emittedCounter = { count: 0, suppressed: 0 };
      const results = [];
      for (const envelope of input.envelopes) {
        results.push(await processSingleEnvelope(ctx, envelope, sourceKind, input.peerId, emittedCounter));
      }
      return ok({ batchId: input.batchId, results });
    },
  });

  const receive = defineCommand({
    name: 'federation.record.receive',
    module: RECORDS_MODULE,
    capability: 'federation.record.receive',
    idempotent: true,
    input: z.strictObject({
      envelopes: z.array(z.unknown()),
      source: z.strictObject({
        kind: z.enum(['relay', 'direct', 'mailbox', 'import']),
        relayId: z.string().min(1).max(200).optional(),
      }),
    }),
    async handler(ctx: CommandContext, input) {
      if (input.envelopes.length === 0) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'envelopes', code: 'empty_batch' }] }));
      }
      if (input.envelopes.length > RECORDS_MAX_BATCH_ENVELOPES || byteLengthOf(input.envelopes) > RECORDS_MAX_BATCH_BYTES) {
        return recordsErr('FEDERATION_BATCH_TOO_LARGE', { maxEnvelopes: RECORDS_MAX_BATCH_ENVELOPES });
      }
      const sourceKind: RecordSourceKind =
        input.source.kind === 'relay' ? 'peer_relay' : input.source.kind;
      const emittedCounter = { count: 0, suppressed: 0 };
      const results = [];
      for (const envelope of input.envelopes) {
        results.push(await processSingleEnvelope(ctx, envelope, sourceKind, input.source.relayId, emittedCounter));
      }
      return ok({ results });
    },
  });

  const publish = defineCommand({
    name: 'federation.record.publish',
    module: RECORDS_MODULE,
    capability: 'federation.record.publish',
    idempotent: true,
    input: z.strictObject({
      type: z.string().min(1).max(200),
      audience: z.enum(RECORD_AUDIENCES),
      payload: z.unknown(),
      recipients: z.array(recordRecipientSchema).min(1).max(20).optional(),
      stream: z.string().min(1).max(64).default('pub'),
      sourceRecordId: z.string().max(128).optional(),
      supersedes: z.array(z.string().min(1).max(200)).max(16).optional(),
      author: z.string().min(8).max(200).optional(),
    }),
    async handler(ctx: CommandContext, input) {
      const entry = entryFor(input.type, { followAlias: true });
      if (!entry) return portableErr('FEDERATION_SIGNER_ROLE_INVALID', { reason: 'unregistered_type' });

      const author = options.localPrincipal;
      if (!author || !didKeyDecode(author).ok) return recordsErr('FEDERATION_AUTHOR_NOT_OWNED');
      if (input.author !== undefined && input.author !== author) return recordsErr('FEDERATION_AUTHOR_NOT_OWNED');
      if (input.audience === 'participants' && (!input.recipients || input.recipients.length === 0)) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'recipients', code: 'required_for_participants' }] }));
      }
      if (input.audience === 'public' && options.checkPublishConsent) {
        let granted = false;
        try {
          granted = await options.checkPublishConsent(author, input.type);
        } catch {
          return err(appError('DEPENDENCY_UNAVAILABLE', { params: { dependency: 'privacy_consent' } }));
        }
        if (!granted) return portableErr('FEDERATION_NOT_OPTED_IN', { type: input.type });
      }

      const signerKey = options.localSignerKey ?? author;
      const nowMs = ctx.clock.now();
      const now = toIso(nowMs);
      const hRepo = ctx.tx.repo(chainHeadRepo);
      const hId = chainHeadId(author, signerKey, input.stream);
      const headRow = hRepo.get(hId);
      const seq = (headRow?.data.seq ?? 0) + 1;
      const prev = headRow?.data.cid ?? null;

      const ext: Record<string, unknown> = {
        stream: input.stream,
        audience: input.audience,
        signerKey,
        ...(input.recipients ? { recipients: input.recipients } : {}),
        ...(input.supersedes ? { supersedes: input.supersedes } : {}),
      };
      const draft: ProtocolEnvelopeDraft = {
        v: 1,
        type: input.type,
        author,
        createdAt: now,
        seq,
        prev,
        payload: input.payload,
        ext,
      };
      const signed = await signDraft(draft);
      if (!signed.ok) return signed;
      const env = signed.value;

      if (input.audience === 'public') {
        const shaped = validateInbound(env);
        if (!shaped.ok) return shaped;
      }

      const recordId = ctx.ids.next();
      const recordKey = entry.statementClass === 'control' ? undefined : subjectKeyOf(input.type, env);
      const version = versionFieldOf(input.type, env.payload, seq);
      const verification: RecordVerificationFact = { signerDid: author, keyId: signerKey, keyStatus: 'active', checkedAt: now };
      const record: FederatedRecord = {
        id: recordId,
        tenantId: ctx.tenantId,
        cid: env.cid,
        audience: input.audience,
        ...(input.recipients ? { recipients: input.recipients } : {}),
        type: input.type,
        author,
        signerKey,
        stream: input.stream,
        seq,
        ...(prev ? { prev } : {}),
        chainAnchor: headRow === undefined,
        ...(headRow === undefined ? { anchoredAt: now } : {}),
        chainGap: false,
        ...(recordKey ? { recordKey } : {}),
        version,
        ...(entry.commitment && recordKey ? { subjectKey: recordKey, promiseDigest: payloadDigestOf(env.payload) } : {}),
        envelope: env,
        sourceKind: 'local',
        receivedAt: now,
        via: [],
        verifiedAt: now,
        claimedAt: now,
        ingestedAt: now,
        verification,
        signerRole: entry.signerRole,
        status: 'accepted',
        createdAt: now,
        updatedAt: now,
      };
      const rSaved = ctx.tx.repo(federatedRecordRepo).put(recordId, record, { expectedRevision: 0 });
      if (!rSaved.ok) return rSaved;

      const hSaved = hRepo.put(
        hId,
        {
          author,
          signerKey,
          stream: input.stream,
          seq,
          cid: env.cid,
          anchored: true,
          anchoredAt: headRow?.data.anchoredAt ?? now,
          forkCids: headRow?.data.forkCids ?? [],
          conflictSeqs: headRow?.data.conflictSeqs ?? [],
        },
        { expectedRevision: headRow?.revision ?? 0 },
      );
      if (!hSaved.ok) return hSaved;

      if (options.onPublished) await options.onPublished(record);

      ctx.emit(recordAcceptedEvent, {
        aggregate: { type: 'record', id: recordId },
        revision: 1,
        payload: {
          recordId,
          cid: env.cid,
          type: input.type,
          author,
          signerKey,
          stream: input.stream,
          seq,
          audience: input.audience,
          ...(input.recipients ? { recipients: input.recipients } : {}),
          sourceKind: 'local',
          local: true,
          chainGap: false,
          ...(recordKey ? { recordKey } : {}),
          version,
          verification,
        },
      });

      return ok({
        cid: env.cid,
        seq,
        chainKey: { author, signerKey, stream: input.stream },
        syncState: 'local_committed' as const,
      });
    },
  });

  const issueTombstone = defineCommand({
    name: 'federation.tombstone.issue',
    module: RECORDS_MODULE,
    capability: 'federation.tombstone.issue',
    idempotent: true,
    input: z.strictObject({
      targetCid: z.string().min(1).max(200).optional(),
      targetRecordKey: z.string().min(1).max(200).optional(),
      reason: z.enum(ALL_TOMBSTONE_REASONS),
      statementOfReasons: z.string().max(8000).optional(),
    }),
    async handler(ctx: CommandContext, input) {
      const hasCid = input.targetCid !== undefined;
      const hasKey = input.targetRecordKey !== undefined;
      if (hasCid === hasKey) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'targetCid', code: 'exactly_one_target_required' }] }));
      }
      const author = options.localPrincipal;
      if (!author || !didKeyDecode(author).ok) return recordsErr('FEDERATION_TOMBSTONE_UNAUTHORIZED');

      const isAdvisory = (ADVISORY_REMOVAL_REASONS as readonly string[]).includes(input.reason);
      if (isAdvisory && mode !== 'relay') return recordsErr('FEDERATION_TOMBSTONE_UNAUTHORIZED');
      if (!isAdvisory && mode === 'relay') return recordsErr('FEDERATION_TOMBSTONE_UNAUTHORIZED');
      if (isAdvisory) {
        if (!input.statementOfReasons || codePointLength(input.statementOfReasons) > RECORDS_MAX_STATEMENT_OF_REASONS_CP) {
          return err(appError('VALIDATION_FAILED', { fields: [{ path: 'statementOfReasons', code: 'required_and_bounded' }] }));
        }
      }

      const target = input.targetCid ?? input.targetRecordKey!;
      const tRepo = ctx.tx.repo(tombstoneRepo);
      const rRepo = ctx.tx.repo(federatedRecordRepo);
      const existing = collectAllTombstones(tRepo).find(
        (t) =>
          t.data.author === author &&
          ((input.targetCid !== undefined && t.data.targetCid === input.targetCid) ||
            (input.targetRecordKey !== undefined && t.data.targetRecordKey === input.targetRecordKey)),
      );
      if (existing) {
        return ok({
          tombstoneCid: existing.data.cid,
          kind: existing.data.kind,
          ...(existing.data.appliedAt ? { appliedAt: existing.data.appliedAt } : {}),
          syncState: 'local_committed' as const,
        });
      }

      const allRecords = collectAllRecords(rRepo);
      const matched = allRecords.filter((r) =>
        isAdvisory
          ? (input.targetCid !== undefined && r.data.cid === input.targetCid) ||
            (input.targetRecordKey !== undefined && r.data.recordKey === input.targetRecordKey)
          : r.data.author === author &&
            ((input.targetCid !== undefined && r.data.cid === input.targetCid) ||
              (input.targetRecordKey !== undefined && r.data.recordKey === input.targetRecordKey)),
      );
      if (!isAdvisory && input.targetCid !== undefined) {
        const direct = allRecords.find((r) => r.data.cid === input.targetCid);
        if (direct && direct.data.author !== author) {
          return recordsErr('FEDERATION_TOMBSTONE_UNAUTHORIZED');
        }
      }

      const nowMs = ctx.clock.now();
      const now = toIso(nowMs);
      const signerKey = options.localSignerKey ?? author;
      const hRepo = ctx.tx.repo(chainHeadRepo);
      const hId = chainHeadId(author, signerKey, 'pub');
      const headRow = hRepo.get(hId);
      const seq = (headRow?.data.seq ?? 0) + 1;
      const prev = headRow?.data.cid ?? null;

      const stmtType = isAdvisory ? REMOVAL_TYPE : TOMBSTONE_TYPE;
      const payload = isAdvisory
        ? {
            target,
            relayId: options.localRelayId ?? author,
            reasonCode: input.reason,
            statementOfReasons: input.statementOfReasons,
          }
        : {
            target,
            reason: input.reason,
          };

      const signed = await signDraft({
        v: 1,
        type: stmtType,
        author,
        createdAt: now,
        seq,
        prev,
        payload,
        ext: { stream: 'pub', audience: 'public', signerKey },
      });
      if (!signed.ok) return signed;
      const env = signed.value;

      const tId = ctx.ids.next();
      const stubUntil = toIso(nowMs + Math.max(RECORDS_TOMBSTONE_MIN_RETENTION_MS, ...matched.map((m) => retentionMsFor(m.data.type))));
      const stone: TombstoneRecord = {
        id: tId,
        tenantId: ctx.tenantId,
        cid: env.cid,
        kind: isAdvisory ? 'relay_removal' : 'tombstone',
        ...(input.targetCid !== undefined ? { targetCid: input.targetCid } : {}),
        ...(input.targetRecordKey !== undefined ? { targetRecordKey: input.targetRecordKey } : {}),
        author,
        signerKey,
        issuerKind: isAdvisory ? 'origin_relay' : 'author',
        ...(!isAdvisory ? { targetAuthor: author } : {}),
        ...(isAdvisory && options.localRelayId ? { relayId: options.localRelayId } : {}),
        reason: input.reason,
        ...(input.statementOfReasons !== undefined ? { statementOfReasons: input.statementOfReasons } : {}),
        envelope: env,
        status: isAdvisory ? 'advisory' : 'applied',
        ...(!isAdvisory ? { appliedAt: now } : {}),
        stubUntil,
        createdAt: now,
        updatedAt: now,
      };
      const tSaved = tRepo.put(tId, stone, { expectedRevision: 0 });
      if (!tSaved.ok) return tSaved;

      hRepo.put(
        hId,
        {
          author,
          signerKey,
          stream: 'pub',
          seq,
          cid: env.cid,
          anchored: true,
          anchoredAt: headRow?.data.anchoredAt ?? now,
          forkCids: headRow?.data.forkCids ?? [],
          conflictSeqs: headRow?.data.conflictSeqs ?? [],
        },
        { expectedRevision: headRow?.revision ?? 0 },
      );

      for (const m of matched) {
        if (!isAdvisory) {
          const { envelope: _purged, ...stub } = m.data;
          rRepo.put(
            m.id,
            { ...stub, status: 'tombstoned', statusReason: 'tombstoned', purgedAt: now, updatedAt: now },
            { expectedRevision: m.revision },
          );
        } else {
          const removals = [...(m.data.relayRemovals ?? []), { relayId: options.localRelayId ?? author, tombstoneCid: env.cid, reasonCode: input.reason }];
          rRepo.put(m.id, { ...m.data, relayRemovals: removals, updatedAt: now }, { expectedRevision: m.revision });
        }
      }

      ctx.emit(tombstoneAppliedEvent, {
        aggregate: { type: 'tombstone', id: tId },
        revision: 1,
        payload: {
          tombstoneId: tId,
          tombstoneCid: env.cid,
          kind: stone.kind,
          issuerKind: stone.issuerKind,
          advisory: isAdvisory,
          ...(stone.relayId ? { relayId: stone.relayId } : {}),
          ...(stone.targetCid ? { targetCid: stone.targetCid } : {}),
          ...(stone.targetRecordKey ? { targetRecordKey: stone.targetRecordKey } : {}),
          ...(stone.targetAuthor ? { targetAuthor: stone.targetAuthor } : {}),
          author,
          signerKey,
          reason: input.reason,
          stubUntil,
        },
      });

      return ok({
        tombstoneCid: env.cid,
        kind: stone.kind,
        ...(!isAdvisory ? { appliedAt: now } : {}),
        syncState: 'local_committed' as const,
      });
    },
  });

  const discard = defineCommand({
    name: 'federation.record.discard',
    module: RECORDS_MODULE,
    capability: 'federation.record.discard',
    idempotent: true,
    input: z.strictObject({
      recordId: z.string().min(1).max(128),
      expectedRevision: z.int().min(1),
    }),
    handler(ctx: CommandContext, input) {
      const repo = ctx.tx.repo(federatedRecordRepo);
      const row = repo.get(input.recordId);
      if (!row) return err(appError('NOT_FOUND'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      const nextStatus = recordMachine.next(row.data.status, 'discard');
      if (!nextStatus.ok) return nextStatus;
      const now = toIso(ctx.clock.now());
      const { envelope: _purged, ...stub } = row.data;
      const saved = repo.put(
        row.id,
        { ...stub, status: nextStatus.value, statusReason: 'discarded', purgedAt: now, updatedAt: now },
        { expectedRevision: input.expectedRevision },
      );
      if (!saved.ok) return saved;
      ctx.emit(recordRejectedEvent, {
        aggregate: { type: 'record', id: row.id },
        revision: saved.value.revision,
        payload: {
          cidPrefix: row.data.cid.slice(0, 12),
          sourceKind: row.data.sourceKind,
          ...(row.data.receivedFromRelay ? { peerId: row.data.receivedFromRelay } : {}),
          code: 'DISCARDED',
          reason: 'discarded',
        },
      });
      return ok({ recordId: row.id, revision: saved.value.revision, status: 'dropped' as const });
    },
  });

  const release = defineCommand({
    name: 'federation.record.release',
    module: RECORDS_MODULE,
    capability: 'federation.record.release',
    idempotent: true,
    input: z.strictObject({
      recordId: z.string().min(1).max(128),
      expectedRevision: z.int().min(1),
    }),
    async handler(ctx: CommandContext, input) {
      const repo = ctx.tx.repo(federatedRecordRepo);
      const row = repo.get(input.recordId);
      if (!row) return err(appError('NOT_FOUND'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      if (row.data.status !== 'quarantined' || row.data.statusReason !== 'peer_suspended') {
        return err(appError('CONFLICT_STATE', { params: { status: row.data.status, reason: row.data.statusReason ?? '' } }));
      }
      const nextStatus = recordMachine.next(row.data.status, 'release');
      if (!nextStatus.ok) return nextStatus;

      // Re-verify signature (V07) and signer role (V14) before releasing.
      if (!row.data.envelope) return err(federationSignatureErrors.make('FED_SIGNATURE_INVALID'));
      const verified = verifyProtocolEnvelope(JSON.stringify(row.data.envelope));
      if (!verified.ok) return err(federationSignatureErrors.make('FED_SIGNATURE_INVALID'));
      if (options.authorizeSigner) {
        const verdict = await options.authorizeSigner(row.data.envelope as ProtocolEnvelope);
        if (verdict.outcome !== 'accept') {
          return portableErr('FEDERATION_SIGNER_ROLE_INVALID');
        }
      }

      const now = toIso(ctx.clock.now());
      const { statusReason: _cleared, ...rest } = row.data;
      const verification: RecordVerificationFact = {
        signerDid: row.data.author,
        keyId: row.data.signerKey,
        keyStatus: 'active',
        checkedAt: now,
      };
      const updated: FederatedRecord = {
        ...rest,
        status: nextStatus.value,
        verifiedAt: now,
        verification,
        updatedAt: now,
      };
      const saved = repo.put(row.id, updated, { expectedRevision: input.expectedRevision });
      if (!saved.ok) return saved;
      ctx.emit(recordAcceptedEvent, {
        aggregate: { type: 'record', id: row.id },
        revision: saved.value.revision,
        payload: {
          recordId: row.id,
          cid: updated.cid,
          type: updated.type,
          author: updated.author,
          signerKey: updated.signerKey,
          stream: updated.stream,
          seq: updated.seq,
          audience: updated.audience,
          sourceKind: updated.sourceKind,
          ...(updated.receivedFromRelay ? { receivedFromRelay: updated.receivedFromRelay } : {}),
          local: updated.sourceKind === 'local',
          chainGap: updated.chainGap,
          ...(updated.recordKey ? { recordKey: updated.recordKey } : {}),
          ...(updated.version !== undefined ? { version: updated.version } : {}),
          verification,
        },
      });
      return ok({ recordId: row.id, revision: saved.value.revision, status: 'accepted' as const });
    },
  });

  const get = defineQuery({
    name: 'federation.record.get',
    module: RECORDS_MODULE,
    capability: 'federation.record.read_public',
    input: z.strictObject({
      cid: z.string().min(1).max(200).optional(),
      author: z.string().min(8).max(200).optional(),
      recordKey: z.string().min(1).max(200).optional(),
    }),
    async handler(ctx: QueryContext, input) {
      if (options.isFederationEnabled && !(await options.isFederationEnabled())) {
        return err(appError('FEATURE_DISABLED', { params: { flag: 'F11' } }));
      }
      const repo = ctx.tx.repo(federatedRecordRepo);
      const all = collectAllRecords(repo).filter((r) => r.data.status === 'accepted');
      let found: (typeof all)[number] | undefined;
      if (input.cid !== undefined) {
        found = all.find((r) => r.data.cid === input.cid);
      } else if (input.author !== undefined && input.recordKey !== undefined) {
        found = all
          .filter((r) => r.data.author === input.author && r.data.recordKey === input.recordKey)
          .sort((a, b) => (b.data.version ?? b.data.seq) - (a.data.version ?? a.data.seq))[0];
      } else {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'cid', code: 'cid_or_author_record_key_required' }] }));
      }
      if (!found) return err(appError('NOT_FOUND'));
      return ok({ record: buildMirrorOutput(found.data, found.revision) });
    },
  });

  const listByAuthor = defineQuery({
    name: 'federation.record.list_by_author',
    module: RECORDS_MODULE,
    capability: 'federation.record.read_public',
    input: z.strictObject({
      author: z.string().min(8).max(200),
      type: z.string().min(1).max(200).optional(),
      cursor: z.string().max(2000).optional(),
      limit: z.int().min(1).max(50).default(50),
    }),
    async handler(ctx: QueryContext, input) {
      if (options.isFederationEnabled && !(await options.isFederationEnabled())) {
        return err(appError('FEATURE_DISABLED', { params: { flag: 'F11' } }));
      }
      const repo = ctx.tx.repo(federatedRecordRepo);
      const page = repo.query({
        where: { author: input.author, status: 'accepted' },
        limit: input.type !== undefined ? 500 : input.limit,
        ...(input.cursor !== undefined && input.type === undefined ? { cursor: input.cursor } : {}),
      });
      if (!page.ok) return page;
      const filtered =
        input.type !== undefined
          ? page.value.items.filter((r) => r.data.type === input.type).slice(0, input.limit)
          : page.value.items;
      return ok({
        items: filtered.map((r) => buildMirrorOutput(r.data, r.revision)),
        ...(input.type === undefined && page.value.nextCursor ? { nextCursor: page.value.nextCursor } : {}),
      });
    },
  });

  const head = defineQuery({
    name: 'federation.record.head',
    module: RECORDS_MODULE,
    capability: 'federation.record.read_head',
    input: z.strictObject({
      author: z.string().min(8).max(200),
      signerKey: z.string().min(8).max(200).optional(),
      stream: z.string().min(1).max(64).optional(),
    }),
    handler(ctx: QueryContext, input) {
      if (options.localPrincipal !== undefined && input.author !== options.localPrincipal && ctx.actor.kind === 'user') {
        return recordsErr('FEDERATION_AUTHOR_NOT_OWNED');
      }
      const page = ctx.tx.repo(chainHeadRepo).query({ where: { author: input.author }, limit: 500 });
      if (!page.ok) return page;
      const chains = page.value.items
        .map((r) => r.data)
        .filter((c) => (input.signerKey === undefined || c.signerKey === input.signerKey) && (input.stream === undefined || c.stream === input.stream))
        .map((c) => ({
          signerKey: c.signerKey,
          stream: c.stream,
          seq: c.seq,
          cid: c.cid,
          anchored: c.anchored,
        }));
      return ok({ chains });
    },
  });

  const listRejections = defineQuery({
    name: 'federation.record.list_rejections',
    module: RECORDS_MODULE,
    capability: 'federation.record.read_provenance',
    input: z.strictObject({
      peerId: z.string().min(1).max(200).optional(),
      code: z.string().min(1).max(128).optional(),
      since: z.string().optional(),
      cursor: z.string().max(2000).optional(),
      limit: z.int().min(1).max(100).default(100),
    }),
    handler(ctx: QueryContext, input) {
      const repo = ctx.tx.repo(rejectionLogRepo);
      const where: Partial<Record<'peerId' | 'code' | 'at', string | { gte: string }>> = {};
      if (input.peerId !== undefined) where.peerId = input.peerId;
      if (input.code !== undefined) where.code = input.code;
      if (input.since !== undefined) where.at = { gte: input.since };
      const page = repo.query({
        where,
        limit: input.limit,
        ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
      });
      if (!page.ok) return page;
      return ok({
        items: page.value.items.map((r) => ({
          cidPrefix: r.data.cidPrefix,
          sourceKind: r.data.sourceKind,
          ...(r.data.peerId ? { peerId: r.data.peerId } : {}),
          code: r.data.code,
          at: r.data.at,
        })),
        ...(page.value.nextCursor ? { nextCursor: page.value.nextCursor } : {}),
      });
    },
  });

  const listQuarantined = defineQuery({
    name: 'federation.record.list_quarantined',
    module: RECORDS_MODULE,
    capability: 'federation.record.read_provenance',
    input: z.strictObject({
      statusReason: z.enum(RECORD_STATUS_REASONS).optional(),
      cursor: z.string().max(2000).optional(),
      limit: z.int().min(1).max(100).default(100),
    }),
    handler(ctx: QueryContext, input) {
      const repo = ctx.tx.repo(federatedRecordRepo);
      const page = repo.query({
        where: { status: 'quarantined' },
        limit: input.statusReason !== undefined ? 500 : input.limit,
        ...(input.cursor !== undefined && input.statusReason === undefined ? { cursor: input.cursor } : {}),
      });
      if (!page.ok) return page;
      const filtered =
        input.statusReason !== undefined
          ? page.value.items.filter((r) => r.data.statusReason === input.statusReason).slice(0, input.limit)
          : page.value.items;
      return ok({
        items: filtered.map((r) => ({
          recordId: r.id,
          revision: r.revision,
          cidPrefix: r.data.cid.slice(0, 12),
          type: r.data.type,
          statusReason: r.data.statusReason ?? 'signer_role_invalid',
          quarantinedAt: r.data.updatedAt,
          dropsAt: toIso(Date.parse(r.data.updatedAt) + RECORDS_QUARANTINE_TTL_MS),
        })),
        ...(input.statusReason === undefined && page.value.nextCursor ? { nextCursor: page.value.nextCursor } : {}),
      });
    },
  });

  return {
    ingest,
    receive,
    publish,
    issueTombstone,
    discard,
    release,
    get,
    listByAuthor,
    head,
    listRejections,
    listQuarantined,
    all: [
      ingest,
      receive,
      publish,
      issueTombstone,
      discard,
      release,
      get,
      listByAuthor,
      head,
      listRejections,
      listQuarantined,
    ] as const,
  };
}
