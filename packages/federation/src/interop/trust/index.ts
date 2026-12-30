// F11.S03.M01 Peer Allowlist, Quotas & Health (PS-091): all 11 commands/queries + health/quota/expiry helpers.
import {
  appError,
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
  type StoredRecord,
  type WriteScope,
} from '@classrup/kernel';
import {
  federationSignatureErrors,
  verifyProtocolEnvelope,
  type ProtocolEnvelope,
} from '../../protocol/signatures/index.ts';
import { FEDERATION_TRUST_ERRORS, trustErr, trustError, type FederationTrustErrorCode } from './errors.ts';
import {
  DEFAULT_BATCHES_PER_MINUTE,
  DEFAULT_STORED_BYTES,
  INITIAL_PEER_HEALTH,
  KEY_ROTATION_OVERLAP_MS,
  MAX_INBOUND_OFFERS_PER_DAY,
  MAX_LISTED_RELAYS_PER_VAULT,
  MAX_OUTBOUND_PROPOSALS_PER_HOUR,
  MAX_PEER_HANDSHAKE_BYTES,
  MAX_PEERS_PER_TENANT,
  MIN_ACTIVE_PEER_HEALTH,
  OFFER_EXPIRY_MS,
  PEER_DIRECTIONS,
  PEER_KINDS,
  PEER_ORIGINS,
  PEER_STATUSES,
  SUSPEND_REASONS,
  TRUST_LEVELS,
  TRUST_MODULE,
  collectAllPeers,
  defaultEnvelopesPerHour,
  isNonPublicAddress,
  isValidRelayKey,
  peerAddedEvent,
  peerKeyFingerprint,
  peerKeyRotatedEvent,
  peerMachine,
  peerQuotaUseRepo,
  peerQuotasSchema,
  peerRateRepo,
  peerRecordSchema,
  peerRemovedEvent,
  peerReinstatedEvent,
  peerRepo,
  peerSuspendedEvent,
  validatePeerBaseUrl,
  type PeerDirection,
  type PeerKind,
  type PeerOrigin,
  type PeerQuotas,
  type PeerQuotaUseRecord,
  type PeerRecord,
  type PeerStatus,
  type PeerSuspendReason,
  type PeerUrlCheckOptions,
  type TrustLevel,
} from './model.ts';

export {
  FEDERATION_TRUST_ERRORS,
  trustErr,
  trustError,
  type FederationTrustErrorCode,
  DEFAULT_BATCHES_PER_MINUTE,
  DEFAULT_STORED_BYTES,
  INITIAL_PEER_HEALTH,
  KEY_ROTATION_OVERLAP_MS,
  MAX_INBOUND_OFFERS_PER_DAY,
  MAX_LISTED_RELAYS_PER_VAULT,
  MAX_OUTBOUND_PROPOSALS_PER_HOUR,
  MAX_PEER_HANDSHAKE_BYTES,
  MAX_PEERS_PER_TENANT,
  MIN_ACTIVE_PEER_HEALTH,
  OFFER_EXPIRY_MS,
  PEER_DIRECTIONS,
  PEER_KINDS,
  PEER_ORIGINS,
  PEER_STATUSES,
  SUSPEND_REASONS,
  TRUST_LEVELS,
  TRUST_MODULE,
  defaultEnvelopesPerHour,
  isNonPublicAddress,
  isValidRelayKey,
  peerAddedEvent,
  peerKeyFingerprint,
  peerKeyRotatedEvent,
  peerMachine,
  peerQuotaUseRepo,
  peerQuotasSchema,
  peerRateRepo,
  peerRecordSchema,
  peerRemovedEvent,
  peerReinstatedEvent,
  peerRepo,
  peerSuspendedEvent,
  validatePeerBaseUrl,
  type PeerDirection,
  type PeerKind,
  type PeerOrigin,
  type PeerQuotas,
  type PeerQuotaUseRecord,
  type PeerRecord,
  type PeerStatus,
  type PeerSuspendReason,
  type PeerUrlCheckOptions,
  type TrustLevel,
};

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const UTF8_ENCODER = new TextEncoder();

export interface ResolvedPeerIdentity {
  readonly relayId: string;
  readonly relayKey: string;
  readonly statement?: ProtocolEnvelope;
}

export interface TrustOptions {
  /** Local relay identifier (relay mode) or vault identifier. */
  readonly localRelayId: string;
  /** Optional feature flag check for relay-to-relay federation (F11). Defaults to true when omitted. */
  readonly isFederationEnabled?: () => boolean | Promise<boolean>;
  /** Optional DNS resolver for V01 SSRF protection. */
  readonly resolveHost?: PeerUrlCheckOptions['resolveHost'];
  /** Optional identity fetcher for V02 when proposing a peer without an explicit identity statement. */
  readonly fetchRelayIdentity?: (baseUrl: string) => Promise<ResolvedPeerIdentity | null> | ResolvedPeerIdentity | null;
  /** Optional publisher callback used to sign `peer_offer` / `peer_accept` via F11.S01.M02 StatementPublisherPort. */
  readonly publishStatement?: (input: {
    readonly type: 'classrup.federation.peer_offer/v1' | 'classrup.federation.peer_accept/v1';
    readonly payload: Record<string, unknown>;
  }) => Promise<Result<{ readonly cid: string; readonly envelope?: ProtocolEnvelope }, AppError>>;
}

function byteSizeOf(value: unknown): number {
  return UTF8_ENCODER.encode(typeof value === 'string' ? value : JSON.stringify(value)).byteLength;
}

function verifyStatementEnvelope(raw: unknown, expectedType: string): Result<ProtocolEnvelope, AppError> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return err(federationSignatureErrors.make('FED_SIGNATURE_INVALID'));
  }
  const serialized = JSON.stringify(raw);
  const verified = verifyProtocolEnvelope(serialized);
  if (!verified.ok) return verified;
  const env = raw as ProtocolEnvelope;
  if (env.type !== expectedType) {
    return err(federationSignatureErrors.make('FED_SIGNATURE_INVALID'));
  }
  return ok(env);
}

function consumeRateWindow(
  tx: WriteScope,
  key: string,
  limit: number,
  windowMs: number,
  nowMs: number,
): Result<void, AppError> {
  const repo = tx.repo(peerRateRepo);
  const row = repo.get(key);
  const open = row !== undefined && nowMs - row.data.windowStartMs < windowMs;
  const used = open ? row.data.count : 0;
  if (used >= limit) {
    const retryAfterMs = open ? Math.max(1000, windowMs - (nowMs - row.data.windowStartMs)) : windowMs;
    return err(appError('RATE_LIMITED', { retryAfterMs }));
  }
  const saved = repo.put(
    key,
    { count: used + 1, windowStartMs: open ? row.data.windowStartMs : nowMs },
    { expectedRevision: row?.revision ?? 0 },
  );
  return saved.ok ? ok(undefined) : saved;
}

function freshQuotaUse(peerId: string, nowMs: number, existing?: PeerQuotaUseRecord): PeerQuotaUseRecord {
  if (!existing) {
    return {
      peerId,
      envelopesLastHour: 0,
      hourWindowStartMs: nowMs,
      batchesLastMinute: 0,
      minuteWindowStartMs: nowMs,
      storedBytes: 0,
      sigPenaltyThisHour: 0,
      reqPenaltyThisHour: 0,
      transportPenaltyThisHour: 0,
      penaltyWindowStartMs: nowMs,
      quotaBreaches: 0,
      equivocationTimestampsMs: [],
    };
  }
  const hourOpen = nowMs - existing.hourWindowStartMs < HOUR_MS;
  const minuteOpen = nowMs - existing.minuteWindowStartMs < MINUTE_MS;
  const penaltyOpen = nowMs - existing.penaltyWindowStartMs < HOUR_MS;
  return {
    ...existing,
    envelopesLastHour: hourOpen ? existing.envelopesLastHour : 0,
    hourWindowStartMs: hourOpen ? existing.hourWindowStartMs : nowMs,
    batchesLastMinute: minuteOpen ? existing.batchesLastMinute : 0,
    minuteWindowStartMs: minuteOpen ? existing.minuteWindowStartMs : nowMs,
    sigPenaltyThisHour: penaltyOpen ? existing.sigPenaltyThisHour : 0,
    reqPenaltyThisHour: penaltyOpen ? existing.reqPenaltyThisHour : 0,
    transportPenaltyThisHour: penaltyOpen ? existing.transportPenaltyThisHour : 0,
    penaltyWindowStartMs: penaltyOpen ? existing.penaltyWindowStartMs : nowMs,
  };
}

function countListedSelectedRelays(peers: readonly StoredRecord<PeerRecord>[], excludePeerId?: string): number {
  return peers.filter(
    (r) =>
      r.id !== excludePeerId &&
      r.data.kind === 'selected_relay' &&
      r.data.status !== 'removed' &&
      r.data.status !== 'expired' &&
      r.data.listInIdentityDoc,
  ).length;
}

/**
 * Relay-attributable health fault categories per F11.S03.M01.
 * Author forks and local-policy rejections are NOT peer faults and never lower a peer's health.
 */
export type PeerFaultKind =
  | 'invalid_envelope_signature'
  | 'invalid_request_or_origin'
  | 'transport_failure'
  | 'receipt_equivocation'
  | 'relay_key_equivocation'
  | 'quota_breach';

/**
 * Applies a relay-attributable fault to an active peer's health score, automatically suspending the peer
 * when health drops below 40 or on the second relay-key equivocation within 24 h.
 */
export function applyPeerFault(
  tx: WriteScope,
  peerId: string,
  fault: PeerFaultKind,
  nowMs: number,
  emitSuspended?: (payload: { peerId: string; relayId: string; reason: PeerSuspendReason }) => void,
): Result<{ readonly healthScore: number; readonly suspended: boolean; readonly reason?: PeerSuspendReason }, AppError> {
  const repo = tx.repo(peerRepo);
  const row = repo.get(peerId);
  if (!row) return err(appError('NOT_FOUND'));
  if (row.data.status !== 'active') {
    return ok({ healthScore: row.data.healthScore, suspended: row.data.status === 'suspended' });
  }
  const qRepo = tx.repo(peerQuotaUseRepo);
  const qRow = qRepo.get(peerId);
  const q = freshQuotaUse(peerId, nowMs, qRow?.data);

  let delta = 0;
  let sigPenalty = q.sigPenaltyThisHour;
  let reqPenalty = q.reqPenaltyThisHour;
  let transportPenalty = q.transportPenaltyThisHour;
  let quotaBreaches = q.quotaBreaches;
  let equivocations = q.equivocationTimestampsMs.filter((t) => nowMs - t < DAY_MS);
  let forceSuspendReason: PeerSuspendReason | undefined;

  switch (fault) {
    case 'invalid_envelope_signature': {
      const room = Math.max(0, 25 - sigPenalty);
      delta = Math.min(5, room);
      sigPenalty += delta;
      break;
    }
    case 'invalid_request_or_origin': {
      const room = Math.max(0, 10 - reqPenalty);
      delta = Math.min(2, room);
      reqPenalty += delta;
      break;
    }
    case 'transport_failure': {
      const room = Math.max(0, 10 - transportPenalty);
      delta = Math.min(1, room);
      transportPenalty += delta;
      break;
    }
    case 'receipt_equivocation':
      delta = 20;
      break;
    case 'relay_key_equivocation':
      delta = 20;
      equivocations = [...equivocations, nowMs];
      if (equivocations.length >= 2) forceSuspendReason = 'equivocation';
      break;
    case 'quota_breach':
      quotaBreaches += 1;
      if (quotaBreaches % 10 === 0) delta = 2;
      break;
  }

  const nextHealth = Math.max(0, Math.min(100, row.data.healthScore - delta));
  const shouldSuspend = forceSuspendReason !== undefined || nextHealth < MIN_ACTIVE_PEER_HEALTH;
  const suspendReason: PeerSuspendReason | undefined = forceSuspendReason ?? (shouldSuspend ? 'health' : undefined);

  const savedQuota = qRepo.put(
    peerId,
    {
      ...q,
      sigPenaltyThisHour: sigPenalty,
      reqPenaltyThisHour: reqPenalty,
      transportPenaltyThisHour: transportPenalty,
      quotaBreaches,
      equivocationTimestampsMs: equivocations,
    },
    { expectedRevision: qRow?.revision ?? 0 },
  );
  if (!savedQuota.ok) return savedQuota;

  const updated: PeerRecord = {
    ...row.data,
    healthScore: nextHealth,
    ...(shouldSuspend && suspendReason !== undefined ? { status: 'suspended' as const, suspendReason } : {}),
    updatedAt: toIso(nowMs),
  };
  const savedPeer = repo.put(peerId, updated, { expectedRevision: row.revision });
  if (!savedPeer.ok) return savedPeer;
  if (shouldSuspend && suspendReason !== undefined) {
    emitSuspended?.({ peerId, relayId: row.data.relayId, reason: suspendReason });
  }
  return ok({ healthScore: nextHealth, suspended: shouldSuspend, ...(suspendReason ? { reason: suspendReason } : {}) });
}

/** Health recovery job: adds +1 point per 100 clean envelopes processed, clamped to 100. */
export function recoverPeerHealth(tx: WriteScope, peerId: string, cleanEnvelopes: number, nowMs: number): Result<number, AppError> {
  const repo = tx.repo(peerRepo);
  const row = repo.get(peerId);
  if (!row) return err(appError('NOT_FOUND'));
  if (row.data.status !== 'active' || cleanEnvelopes < 100) return ok(row.data.healthScore);
  const gain = Math.floor(cleanEnvelopes / 100);
  const nextHealth = Math.min(100, row.data.healthScore + gain);
  if (nextHealth === row.data.healthScore) return ok(nextHealth);
  const saved = repo.put(peerId, { ...row.data, healthScore: nextHealth, updatedAt: toIso(nowMs) }, { expectedRevision: row.revision });
  return saved.ok ? ok(nextHealth) : saved;
}

/** Moves proposed peers whose 14-day offerExpiresAt has elapsed to terminal `expired`. */
export function expireProposedPeers(tx: WriteScope, nowMs: number): Result<string[], AppError> {
  const repo = tx.repo(peerRepo);
  const expiredIds: string[] = [];
  for (const row of collectAllPeers(repo)) {
    if (row.data.status !== 'proposed' || !row.data.offerExpiresAt) continue;
    if (Date.parse(row.data.offerExpiresAt) > nowMs) continue;
    const saved = repo.put(row.id, { ...row.data, status: 'expired', updatedAt: toIso(nowMs) }, { expectedRevision: row.revision });
    if (!saved.ok) return saved;
    expiredIds.push(row.id);
  }
  return ok(expiredIds);
}

/** Atomically checks and consumes envelope/batch quota for an active peer. */
export function consumePeerQuota(
  tx: WriteScope,
  peerId: string,
  envelopes: number,
  nowMs: number,
): Result<{ readonly envelopesRemaining: number; readonly batchesRemaining: number; readonly bytesRemaining: number }, AppError> {
  const peer = tx.repo(peerRepo).get(peerId);
  if (!peer || peer.data.status !== 'active') return trustErr('FEDERATION_PEER_NOT_ALLOWED');
  const qRepo = tx.repo(peerQuotaUseRepo);
  const qRow = qRepo.get(peerId);
  const q = freshQuotaUse(peerId, nowMs, qRow?.data);
  if (
    q.envelopesLastHour + envelopes > peer.data.quotaEnvelopesPerHour ||
    q.batchesLastMinute + 1 > peer.data.quotaBatchesPerMinute ||
    q.storedBytes >= peer.data.quotaStoredBytes
  ) {
    const retryAfterMs =
      q.batchesLastMinute + 1 > peer.data.quotaBatchesPerMinute
        ? Math.max(1000, MINUTE_MS - (nowMs - q.minuteWindowStartMs))
        : Math.max(1000, HOUR_MS - (nowMs - q.hourWindowStartMs));
    return trustErr('FEDERATION_QUOTA_EXCEEDED', { retryAfterMs });
  }
  const next: PeerQuotaUseRecord = {
    ...q,
    envelopesLastHour: q.envelopesLastHour + envelopes,
    batchesLastMinute: q.batchesLastMinute + 1,
  };
  const saved = qRepo.put(peerId, next, { expectedRevision: qRow?.revision ?? 0 });
  if (!saved.ok) return saved;
  return ok({
    envelopesRemaining: Math.max(0, peer.data.quotaEnvelopesPerHour - next.envelopesLastHour),
    batchesRemaining: Math.max(0, peer.data.quotaBatchesPerMinute - next.batchesLastMinute),
    bytesRemaining: Math.max(0, peer.data.quotaStoredBytes - next.storedBytes),
  });
}

/** Builds all 11 F11.S03.M01 commands and queries for registration on the kernel Bus. */
export function trustDefinitions(options: TrustOptions) {
  const checkFlag = async (kind: PeerKind): Promise<Result<void, AppError>> => {
    if (kind === 'peer_relay' && options.isFederationEnabled && !(await options.isFederationEnabled())) {
      return err(appError('FEATURE_DISABLED', { params: { flag: 'F11' } }));
    }
    return ok(undefined);
  };

  const propose = defineCommand({
    name: 'federation.peer.propose',
    module: TRUST_MODULE,
    capability: 'federation.peer.propose',
    idempotent: true,
    input: z.strictObject({
      baseUrl: z.string().min(1).max(200),
      kind: z.enum(PEER_KINDS),
      direction: z.enum(PEER_DIRECTIONS),
      trustLevel: z.enum(TRUST_LEVELS).default('standard'),
      relayId: z.string().min(1).max(200).optional(),
      relayKey: z.string().min(8).max(200).optional(),
      identityStatement: z.unknown().optional(),
    }),
    async handler(ctx: CommandContext, input) {
      const flag = await checkFlag(input.kind);
      if (!flag.ok) return flag;

      const validUrl = await validatePeerBaseUrl(input.baseUrl, { resolveHost: options.resolveHost });
      if (!validUrl.ok) return validUrl;
      const baseUrl = validUrl.value;

      const nowMs = ctx.clock.now();
      const now = toIso(nowMs);
      const repo = ctx.tx.repo(peerRepo);

      let relayId = input.relayId;
      let relayKey = input.relayKey;
      let verifiedIdentity: ProtocolEnvelope | undefined;

      if (input.identityStatement !== undefined) {
        const verified = verifyStatementEnvelope(input.identityStatement, 'classrup.federation.relay_identity/v1');
        if (!verified.ok) return trustErr('FEDERATION_KEY_MISMATCH');
        const payload = verified.value.payload as Record<string, unknown>;
        const stmtKey = typeof payload['relayKey'] === 'string' ? payload['relayKey'] : verified.value.author;
        if (stmtKey !== verified.value.author || !isValidRelayKey(stmtKey)) {
          return trustErr('FEDERATION_KEY_MISMATCH');
        }
        if (relayKey !== undefined && relayKey !== stmtKey) {
          return trustErr('FEDERATION_KEY_MISMATCH');
        }
        relayKey = stmtKey;
        relayId = relayId ?? (typeof payload['relayId'] === 'string' ? payload['relayId'] : undefined);
        verifiedIdentity = verified.value;
      } else if (options.fetchRelayIdentity) {
        const fetched = await options.fetchRelayIdentity(baseUrl);
        if (!fetched) return trustErr('FEDERATION_KEY_MISMATCH');
        if (fetched.statement !== undefined) {
          const verified = verifyStatementEnvelope(fetched.statement, 'classrup.federation.relay_identity/v1');
          if (!verified.ok || verified.value.author !== fetched.relayKey) {
            return trustErr('FEDERATION_KEY_MISMATCH');
          }
          verifiedIdentity = verified.value;
        }
        if (relayKey !== undefined && relayKey !== fetched.relayKey) {
          return trustErr('FEDERATION_KEY_MISMATCH');
        }
        relayId = relayId ?? fetched.relayId;
        relayKey = fetched.relayKey;
      }

      if (!relayId || !relayKey || !isValidRelayKey(relayKey)) {
        return trustErr('FEDERATION_KEY_MISMATCH');
      }

      const allPeers = collectAllPeers(repo);
      const existing = allPeers.find((r) => r.data.relayId === relayId && r.data.status !== 'removed' && r.data.status !== 'expired');
      if (existing) {
        // Idempotent replay of proposal with same baseUrl and key returns existing proposed peer.
        if (existing.data.status === 'proposed' && existing.data.baseUrl === baseUrl && existing.data.relayKey === relayKey) {
          return ok({
            peerId: existing.id,
            status: 'proposed' as const,
            ...(existing.data.offerStatementCid ? { offerStatementCid: existing.data.offerStatementCid } : {}),
            fingerprint: peerKeyFingerprint(existing.data.relayKey),
          });
        }
        return trustErr('FEDERATION_PEER_LIMIT', { params: { reason: 'duplicate_relay' } });
      }
      if (allPeers.filter((r) => r.data.status !== 'removed' && r.data.status !== 'expired').length >= MAX_PEERS_PER_TENANT) {
        return trustErr('FEDERATION_PEER_LIMIT', { params: { limit: MAX_PEERS_PER_TENANT } });
      }

      const rate = consumeRateWindow(ctx.tx, `outbound:${ctx.tenantId}`, MAX_OUTBOUND_PROPOSALS_PER_HOUR, HOUR_MS, nowMs);
      if (!rate.ok) return rate;

      let offerStatementCid: string | undefined;
      if (input.kind === 'peer_relay' && options.publishStatement) {
        const pub = await options.publishStatement({
          type: 'classrup.federation.peer_offer/v1',
          payload: { targetRelayId: relayId, baseUrl, direction: input.direction },
        });
        if (!pub.ok) return pub;
        offerStatementCid = pub.value.cid;
      }

      const peerId = ctx.ids.next();
      const record: PeerRecord = {
        id: peerId,
        tenantId: ctx.tenantId,
        relayId,
        kind: input.kind,
        origin: 'outbound',
        baseUrl,
        relayKey,
        localOptIn: true,
        remoteOptIn: input.kind === 'selected_relay' && verifiedIdentity !== undefined,
        direction: input.direction,
        trustLevel: input.trustLevel,
        quotaEnvelopesPerHour: defaultEnvelopesPerHour(input.trustLevel),
        quotaBatchesPerMinute: DEFAULT_BATCHES_PER_MINUTE,
        quotaStoredBytes: DEFAULT_STORED_BYTES,
        healthScore: INITIAL_PEER_HEALTH,
        status: 'proposed',
        ...(offerStatementCid ? { offerStatementCid } : {}),
        ...(verifiedIdentity ? { peerStatement: verifiedIdentity } : {}),
        offerExpiresAt: toIso(nowMs + OFFER_EXPIRY_MS),
        listInIdentityDoc: false,
        createdAt: now,
        updatedAt: now,
      };
      const saved = repo.put(peerId, record, { expectedRevision: 0 });
      if (!saved.ok) return saved;
      return ok({
        peerId,
        status: 'proposed' as const,
        ...(offerStatementCid ? { offerStatementCid } : {}),
        fingerprint: peerKeyFingerprint(relayKey),
      });
    },
  });

  const receiveOffer = defineCommand({
    name: 'federation.peer.receive_offer',
    module: TRUST_MODULE,
    capability: 'federation.peer.receive_offer',
    idempotent: true,
    input: z.strictObject({
      offer: z.unknown(),
      sourceIpPrefix: z.string().min(1).max(64).optional(),
    }),
    async handler(ctx: CommandContext, input) {
      const flag = await checkFlag('peer_relay');
      if (!flag.ok) return flag;

      // V08: <= 8192 bytes before signature verification.
      if (byteSizeOf(input.offer) > MAX_PEER_HANDSHAKE_BYTES) {
        return err(appError('PAYLOAD_TOO_LARGE', { params: { maxBytes: MAX_PEER_HANDSHAKE_BYTES } }));
      }
      const verified = verifyStatementEnvelope(input.offer, 'classrup.federation.peer_offer/v1');
      if (!verified.ok) return verified;
      const env = verified.value;
      const payload = (env.payload ?? {}) as Record<string, unknown>;
      const offeringRelayId = typeof payload['relayId'] === 'string' ? payload['relayId'] : undefined;
      const targetRelayId = typeof payload['targetRelayId'] === 'string' ? payload['targetRelayId'] : undefined;
      const offeringBaseUrl = typeof payload['baseUrl'] === 'string' ? payload['baseUrl'] : undefined;
      const declaredKey = typeof payload['relayKey'] === 'string' ? payload['relayKey'] : env.author;
      const direction = (typeof payload['direction'] === 'string' && PEER_DIRECTIONS.includes(payload['direction'] as PeerDirection)
        ? (payload['direction'] as PeerDirection)
        : 'both');

      // V10: self-signed by relayKey, targets this relay, and baseUrl passes V01.
      if (!offeringRelayId || targetRelayId !== options.localRelayId || declaredKey !== env.author || !isValidRelayKey(declaredKey)) {
        return err(federationSignatureErrors.make('FED_SIGNATURE_INVALID'));
      }
      const validUrl = await validatePeerBaseUrl(offeringBaseUrl ?? '', { resolveHost: options.resolveHost });
      if (!validUrl.ok) return validUrl;

      const nowMs = ctx.clock.now();
      const now = toIso(nowMs);
      const repo = ctx.tx.repo(peerRepo);
      const allPeers = collectAllPeers(repo);

      // Idempotent by offer statement cid.
      const byCid = allPeers.find((r) => r.data.offerStatementCid === env.cid);
      if (byCid) {
        return ok({
          peerId: byCid.id,
          status: 'proposed' as const,
          origin: byCid.data.origin === 'outbound' ? ('merged' as const) : ('inbound' as const),
          offerExpiresAt: byCid.data.offerExpiresAt ?? toIso(nowMs + OFFER_EXPIRY_MS),
        });
      }

      // V09: max 5 inbound offers per day per IP prefix and per offering relayId.
      if (input.sourceIpPrefix) {
        const ipRate = consumeRateWindow(ctx.tx, `offer:ip:${input.sourceIpPrefix}`, MAX_INBOUND_OFFERS_PER_DAY, DAY_MS, nowMs);
        if (!ipRate.ok) return ipRate;
      }
      const relayRate = consumeRateWindow(ctx.tx, `offer:relay:${offeringRelayId}`, MAX_INBOUND_OFFERS_PER_DAY, DAY_MS, nowMs);
      if (!relayRate.ok) return relayRate;

      const existing = allPeers.find(
        (r) => r.data.relayId === offeringRelayId && r.data.status !== 'removed' && r.data.status !== 'expired',
      );
      if (existing) {
        // Simultaneous outbound + inbound proposal merges into one proposed Peer.
        if (existing.data.status === 'proposed' && existing.data.origin === 'outbound') {
          if (existing.data.relayKey !== declaredKey) return trustErr('FEDERATION_KEY_MISMATCH');
          const offerExpiresAt = existing.data.offerExpiresAt ?? toIso(nowMs + OFFER_EXPIRY_MS);
          const saved = repo.put(
            existing.id,
            {
              ...existing.data,
              remoteOptIn: true,
              peerStatement: env,
              offerExpiresAt,
              updatedAt: now,
            },
            { expectedRevision: existing.revision },
          );
          if (!saved.ok) return saved;
          return ok({ peerId: existing.id, status: 'proposed' as const, origin: 'merged' as const, offerExpiresAt });
        }
        return trustErr('FEDERATION_PEER_LIMIT', { params: { reason: 'duplicate_relay' } });
      }

      if (allPeers.filter((r) => r.data.status !== 'removed' && r.data.status !== 'expired').length >= MAX_PEERS_PER_TENANT) {
        return trustErr('FEDERATION_PEER_LIMIT', { params: { limit: MAX_PEERS_PER_TENANT } });
      }

      const peerId = ctx.ids.next();
      const offerExpiresAt = toIso(nowMs + OFFER_EXPIRY_MS);
      const record: PeerRecord = {
        id: peerId,
        tenantId: ctx.tenantId,
        relayId: offeringRelayId,
        kind: 'peer_relay',
        origin: 'inbound',
        baseUrl: validUrl.value,
        relayKey: declaredKey,
        localOptIn: false,
        remoteOptIn: true,
        direction,
        trustLevel: 'standard',
        quotaEnvelopesPerHour: defaultEnvelopesPerHour('standard'),
        quotaBatchesPerMinute: DEFAULT_BATCHES_PER_MINUTE,
        quotaStoredBytes: DEFAULT_STORED_BYTES,
        healthScore: INITIAL_PEER_HEALTH,
        status: 'proposed',
        offerStatementCid: env.cid,
        peerStatement: env,
        offerExpiresAt,
        listInIdentityDoc: false,
        createdAt: now,
        updatedAt: now,
      };
      const saved = repo.put(peerId, record, { expectedRevision: 0 });
      if (!saved.ok) return saved;
      return ok({ peerId, status: 'proposed' as const, origin: 'inbound' as const, offerExpiresAt });
    },
  });

  const accept = defineCommand({
    name: 'federation.peer.accept',
    module: TRUST_MODULE,
    capability: 'federation.peer.accept',
    idempotent: true,
    input: z.strictObject({
      peerId: z.string().min(1).max(128),
      expectedRevision: z.int().min(1),
      fingerprintConfirmed: z.boolean(),
      listInIdentityDoc: z.boolean().optional(),
    }),
    async handler(ctx: CommandContext, input) {
      if (input.fingerprintConfirmed !== true) {
        return err(appError('PRECONDITION_FAILED', { params: { reason: 'fingerprint_not_confirmed' } }));
      }
      const repo = ctx.tx.repo(peerRepo);
      const row = repo.get(input.peerId);
      if (!row) return err(appError('NOT_FOUND'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      const flag = await checkFlag(row.data.kind);
      if (!flag.ok) return flag;

      const nextStatus = peerMachine.next(row.data.status, 'activate');
      if (!nextStatus.ok) return nextStatus;

      const now = toIso(ctx.clock.now());
      const wantListed = input.listInIdentityDoc ?? row.data.listInIdentityDoc;
      if (wantListed) {
        if (row.data.kind !== 'selected_relay') {
          return err(appError('VALIDATION_FAILED', { fields: [{ path: 'listInIdentityDoc', code: 'selected_relay_only' }] }));
        }
        if (countListedSelectedRelays(collectAllPeers(repo), row.id) >= MAX_LISTED_RELAYS_PER_VAULT) {
          return err(appError('VALIDATION_FAILED', { fields: [{ path: 'listInIdentityDoc', code: 'max_listed_exceeded' }] }));
        }
      }

      // Outbound peer_relay without remoteOptIn records fingerprint confirmation and stays proposed until receive_accept.
      if (row.data.kind === 'peer_relay' && !row.data.remoteOptIn) {
        return err(appError('CONFLICT_STATE', { params: { reason: 'remote_opt_in_missing' } }));
      }

      if (row.data.kind === 'peer_relay' && options.publishStatement) {
        const pub = await options.publishStatement({
          type: 'classrup.federation.peer_accept/v1',
          payload: {
            offerStatementCid: row.data.offerStatementCid ?? '',
            targetRelayId: row.data.relayId,
            relayId: options.localRelayId,
          },
        });
        if (!pub.ok) return pub;
      }

      const updated: PeerRecord = {
        ...row.data,
        localOptIn: true,
        remoteOptIn: true,
        fingerprintConfirmedAt: now,
        listInIdentityDoc: wantListed,
        status: nextStatus.value,
        updatedAt: now,
      };
      const saved = repo.put(row.id, updated, { expectedRevision: input.expectedRevision });
      if (!saved.ok) return saved;
      ctx.emit(peerAddedEvent, {
        aggregate: { type: 'peer', id: row.id },
        revision: saved.value.revision,
        payload: {
          peerId: row.id,
          relayId: updated.relayId,
          relayKey: updated.relayKey,
          kind: updated.kind,
          direction: updated.direction,
          trustLevel: updated.trustLevel,
        },
      });
      return ok({ peerId: row.id, revision: saved.value.revision, status: 'active' as const });
    },
  });

  const receiveAccept = defineCommand({
    name: 'federation.peer.receive_accept',
    module: TRUST_MODULE,
    capability: 'federation.peer.receive_accept',
    idempotent: true,
    input: z.strictObject({
      accept: z.unknown(),
      fingerprintConfirmed: z.boolean().optional(),
    }),
    async handler(ctx: CommandContext, input) {
      if (byteSizeOf(input.accept) > MAX_PEER_HANDSHAKE_BYTES) {
        return err(appError('PAYLOAD_TOO_LARGE', { params: { maxBytes: MAX_PEER_HANDSHAKE_BYTES } }));
      }
      const verified = verifyStatementEnvelope(input.accept, 'classrup.federation.peer_accept/v1');
      if (!verified.ok) return verified;
      const env = verified.value;
      const payload = (env.payload ?? {}) as Record<string, unknown>;
      const offerCid = typeof payload['offerStatementCid'] === 'string' ? payload['offerStatementCid'] : undefined;
      if (!offerCid) return err(federationSignatureErrors.make('FED_SIGNATURE_INVALID'));

      const repo = ctx.tx.repo(peerRepo);
      const row = collectAllPeers(repo).find((r) => r.data.offerStatementCid === offerCid && r.data.origin === 'outbound');
      if (!row) return err(appError('NOT_FOUND'));
      if (row.data.status === 'active') {
        return ok({ peerId: row.id, status: 'active' as const, awaitingFingerprint: false });
      }
      if (row.data.status !== 'proposed') return err(appError('CONFLICT_STATE'));

      // V04: signed by pinned relayKey of the accepting relay.
      if (env.author !== row.data.relayKey) {
        return err(federationSignatureErrors.make('FED_SIGNATURE_INVALID'));
      }

      const now = toIso(ctx.clock.now());
      const fpConfirmedAt = row.data.fingerprintConfirmedAt ?? (input.fingerprintConfirmed === true ? now : undefined);
      const canActivate = fpConfirmedAt !== undefined;
      const updated: PeerRecord = {
        ...row.data,
        remoteOptIn: true,
        peerStatement: env,
        ...(fpConfirmedAt ? { fingerprintConfirmedAt: fpConfirmedAt } : {}),
        status: canActivate ? 'active' : 'proposed',
        updatedAt: now,
      };
      const saved = repo.put(row.id, updated, { expectedRevision: row.revision });
      if (!saved.ok) return saved;
      if (canActivate) {
        ctx.emit(peerAddedEvent, {
          aggregate: { type: 'peer', id: row.id },
          revision: saved.value.revision,
          payload: {
            peerId: row.id,
            relayId: updated.relayId,
            relayKey: updated.relayKey,
            kind: updated.kind,
            direction: updated.direction,
            trustLevel: updated.trustLevel,
          },
        });
      }
      return ok({
        peerId: row.id,
        status: updated.status as 'proposed' | 'active',
        awaitingFingerprint: !canActivate,
      });
    },
  });

  const suspend = defineCommand({
    name: 'federation.peer.suspend',
    module: TRUST_MODULE,
    capability: 'federation.peer.suspend',
    idempotent: true,
    input: z.strictObject({
      peerId: z.string().min(1).max(128),
      expectedRevision: z.int().min(1),
      reason: z.enum(SUSPEND_REASONS),
    }),
    handler(ctx: CommandContext, input) {
      const repo = ctx.tx.repo(peerRepo);
      const row = repo.get(input.peerId);
      if (!row) return err(appError('NOT_FOUND'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      const nextStatus = peerMachine.next(row.data.status, 'suspend');
      if (!nextStatus.ok) return nextStatus;
      const updated: PeerRecord = {
        ...row.data,
        status: nextStatus.value,
        suspendReason: input.reason,
        updatedAt: toIso(ctx.clock.now()),
      };
      const saved = repo.put(row.id, updated, { expectedRevision: input.expectedRevision });
      if (!saved.ok) return saved;
      ctx.emit(peerSuspendedEvent, {
        aggregate: { type: 'peer', id: row.id },
        revision: saved.value.revision,
        payload: { peerId: row.id, relayId: updated.relayId, reason: input.reason },
      });
      return ok({ peerId: row.id, revision: saved.value.revision, status: 'suspended' as const });
    },
  });

  const reinstate = defineCommand({
    name: 'federation.peer.reinstate',
    module: TRUST_MODULE,
    capability: 'federation.peer.reinstate',
    idempotent: true,
    input: z.strictObject({
      peerId: z.string().min(1).max(128),
      expectedRevision: z.int().min(1),
      fingerprintConfirmed: z.boolean(),
    }),
    handler(ctx: CommandContext, input) {
      if (input.fingerprintConfirmed !== true) {
        return err(appError('PRECONDITION_FAILED', { params: { reason: 'fingerprint_not_confirmed' } }));
      }
      const repo = ctx.tx.repo(peerRepo);
      const row = repo.get(input.peerId);
      if (!row) return err(appError('NOT_FOUND'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      const nextStatus = peerMachine.next(row.data.status, 'reinstate');
      if (!nextStatus.ok) return nextStatus;
      const now = toIso(ctx.clock.now());
      const { suspendReason: _cleared, ...rest } = row.data;
      const updated: PeerRecord = {
        ...rest,
        status: nextStatus.value,
        healthScore: Math.max(row.data.healthScore, INITIAL_PEER_HEALTH),
        fingerprintConfirmedAt: now,
        updatedAt: now,
      };
      const saved = repo.put(row.id, updated, { expectedRevision: input.expectedRevision });
      if (!saved.ok) return saved;
      ctx.emit(peerReinstatedEvent, {
        aggregate: { type: 'peer', id: row.id },
        revision: saved.value.revision,
        payload: { peerId: row.id, relayId: updated.relayId },
      });
      return ok({ peerId: row.id, revision: saved.value.revision, status: 'active' as const });
    },
  });

  const remove = defineCommand({
    name: 'federation.peer.remove',
    module: TRUST_MODULE,
    capability: 'federation.peer.remove',
    idempotent: true,
    input: z.strictObject({
      peerId: z.string().min(1).max(128),
      expectedRevision: z.int().min(1),
    }),
    handler(ctx: CommandContext, input) {
      const repo = ctx.tx.repo(peerRepo);
      const row = repo.get(input.peerId);
      if (!row) return err(appError('NOT_FOUND'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      const nextStatus = peerMachine.next(row.data.status, 'remove');
      if (!nextStatus.ok) return nextStatus;
      const wasActiveOrSuspended = row.data.status === 'active' || row.data.status === 'suspended';
      const updated: PeerRecord = {
        ...row.data,
        status: nextStatus.value,
        listInIdentityDoc: false,
        updatedAt: toIso(ctx.clock.now()),
      };
      const saved = repo.put(row.id, updated, { expectedRevision: input.expectedRevision });
      if (!saved.ok) return saved;
      if (wasActiveOrSuspended) {
        ctx.emit(peerRemovedEvent, {
          aggregate: { type: 'peer', id: row.id },
          revision: saved.value.revision,
          payload: { peerId: row.id, relayId: updated.relayId },
        });
      }
      return ok({ peerId: row.id, revision: saved.value.revision, status: 'removed' as const });
    },
  });

  const update = defineCommand({
    name: 'federation.peer.update',
    module: TRUST_MODULE,
    capability: 'federation.peer.update',
    idempotent: true,
    input: z.strictObject({
      peerId: z.string().min(1).max(128),
      expectedRevision: z.int().min(1),
      trustLevel: z.enum(TRUST_LEVELS).optional(),
      quotas: peerQuotasSchema.partial().optional(),
      listInIdentityDoc: z.boolean().optional(),
      rotation: z.unknown().optional(),
    }),
    handler(ctx: CommandContext, input) {
      const repo = ctx.tx.repo(peerRepo);
      const row = repo.get(input.peerId);
      if (!row) return err(appError('NOT_FOUND'));
      if (row.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: row.revision } }));
      }
      if (peerMachine.isTerminal(row.data.status)) {
        return err(appError('CONFLICT_STATE'));
      }

      const nowMs = ctx.clock.now();
      const now = toIso(nowMs);
      let next: PeerRecord = { ...row.data, updatedAt: now };

      if (input.trustLevel !== undefined) {
        next = {
          ...next,
          trustLevel: input.trustLevel,
          quotaEnvelopesPerHour: input.quotas?.quotaEnvelopesPerHour ?? defaultEnvelopesPerHour(input.trustLevel),
        };
      }
      if (input.quotas !== undefined) {
        const merged = peerQuotasSchema.safeParse({
          quotaEnvelopesPerHour: input.quotas.quotaEnvelopesPerHour ?? next.quotaEnvelopesPerHour,
          quotaBatchesPerMinute: input.quotas.quotaBatchesPerMinute ?? next.quotaBatchesPerMinute,
          quotaStoredBytes: input.quotas.quotaStoredBytes ?? next.quotaStoredBytes,
        });
        if (!merged.success) {
          return err(appError('VALIDATION_FAILED', { fields: [{ path: 'quotas', code: 'out_of_range' }] }));
        }
        next = { ...next, ...merged.data };
      }
      if (input.listInIdentityDoc !== undefined) {
        if (input.listInIdentityDoc && next.kind !== 'selected_relay') {
          return err(appError('VALIDATION_FAILED', { fields: [{ path: 'listInIdentityDoc', code: 'selected_relay_only' }] }));
        }
        if (input.listInIdentityDoc && countListedSelectedRelays(collectAllPeers(repo), row.id) >= MAX_LISTED_RELAYS_PER_VAULT) {
          return err(appError('VALIDATION_FAILED', { fields: [{ path: 'listInIdentityDoc', code: 'max_listed_exceeded' }] }));
        }
        next = { ...next, listInIdentityDoc: input.listInIdentityDoc };
      }

      let rotationEventPayload:
        | {
            peerId: string;
            relayId: string;
            kind: PeerKind;
            oldRelayKey: string;
            newRelayKey: string;
            effectiveAt: string;
            previousKeyUntil: string;
            rotationCid: string;
          }
        | undefined;

      if (input.rotation !== undefined) {
        // V07: rotation statement signed by the current pinned relayKey with valid newKey and effectiveAt within 7 days.
        const verified = verifyStatementEnvelope(input.rotation, 'classrup.federation.key_rotation/v1');
        if (!verified.ok || verified.value.author !== row.data.relayKey) {
          return trustErr('FEDERATION_KEY_MISMATCH');
        }
        const payload = (verified.value.payload ?? {}) as Record<string, unknown>;
        const newKey = typeof payload['newKey'] === 'string' ? payload['newKey'] : undefined;
        const effectiveAt = typeof payload['effectiveAt'] === 'string' ? payload['effectiveAt'] : now;
        const effectiveMs = Date.parse(effectiveAt);
        if (
          !newKey ||
          newKey === row.data.relayKey ||
          !isValidRelayKey(newKey) ||
          Number.isNaN(effectiveMs) ||
          Math.abs(effectiveMs - nowMs) > KEY_ROTATION_OVERLAP_MS
        ) {
          return trustErr('FEDERATION_KEY_MISMATCH');
        }
        const previousKeyUntil = toIso(nowMs + KEY_ROTATION_OVERLAP_MS);
        const oldRelayKey = row.data.relayKey;
        next = {
          ...next,
          relayKey: newKey,
          previousKey: oldRelayKey,
          previousKeyUntil,
        };
        rotationEventPayload = {
          peerId: row.id,
          relayId: next.relayId,
          kind: next.kind,
          oldRelayKey,
          newRelayKey: newKey,
          effectiveAt: toIso(effectiveMs),
          previousKeyUntil,
          rotationCid: verified.value.cid,
        };
      }

      const saved = repo.put(row.id, next, { expectedRevision: input.expectedRevision });
      if (!saved.ok) return saved;
      if (rotationEventPayload) {
        ctx.emit(peerKeyRotatedEvent, {
          aggregate: { type: 'peer', id: row.id },
          revision: saved.value.revision,
          payload: rotationEventPayload,
        });
      }
      return ok({ peerId: row.id, revision: saved.value.revision });
    },
  });

  const list = defineQuery({
    name: 'federation.peer.list',
    module: TRUST_MODULE,
    capability: 'federation.peer.read',
    input: z.strictObject({
      status: z.enum(PEER_STATUSES).optional(),
      kind: z.enum(PEER_KINDS).optional(),
      origin: z.enum(PEER_ORIGINS).optional(),
      cursor: z.string().max(2000).optional(),
      limit: z.int().min(1).max(50).default(50),
    }),
    handler(ctx: QueryContext, input) {
      const repo = ctx.tx.repo(peerRepo);
      const where: Partial<Record<'status' | 'kind', string>> = {};
      if (input.status !== undefined) where.status = input.status;
      if (input.kind !== undefined) where.kind = input.kind;
      const page = repo.query({
        where,
        limit: input.origin !== undefined ? 500 : input.limit,
        ...(input.cursor && input.origin === undefined ? { cursor: input.cursor } : {}),
      });
      if (!page.ok) return page;
      const filtered =
        input.origin !== undefined
          ? page.value.items.filter((r) => r.data.origin === input.origin).slice(0, input.limit)
          : page.value.items;
      return ok({
        items: filtered.map((r) => ({ ...r.data, revision: r.revision })),
        ...(input.origin === undefined && page.value.nextCursor ? { nextCursor: page.value.nextCursor } : {}),
      });
    },
  });

  const get = defineQuery({
    name: 'federation.peer.get',
    module: TRUST_MODULE,
    capability: 'federation.peer.read',
    input: z.strictObject({
      peerId: z.string().min(1).max(128),
    }),
    handler(ctx: QueryContext, input) {
      const row = ctx.tx.repo(peerRepo).get(input.peerId);
      if (!row) return err(appError('NOT_FOUND'));
      const q = freshQuotaUse(row.id, ctx.clock.now(), ctx.tx.repo(peerQuotaUseRepo).get(row.id)?.data);
      return ok({
        peer: { ...row.data, revision: row.revision },
        quotaUse: {
          envelopesLastHour: q.envelopesLastHour,
          batchesLastMinute: q.batchesLastMinute,
          storedBytes: q.storedBytes,
        },
      });
    },
  });

  const resolveKey = defineQuery({
    name: 'federation.peer.resolve_key',
    module: TRUST_MODULE,
    capability: 'federation.peer.resolve',
    input: z.strictObject({
      keyId: z.string().min(1).max(200),
    }),
    handler(ctx: QueryContext, input) {
      const nowMs = ctx.clock.now();
      const repo = ctx.tx.repo(peerRepo);
      const all = collectAllPeers(repo);
      const keyCandidate = input.keyId.includes('#') ? input.keyId.slice(0, input.keyId.indexOf('#')) : input.keyId;

      for (const row of all) {
        const p = row.data;
        const matchesCurrent = p.relayKey === input.keyId || p.relayKey === keyCandidate || `${p.relayId}#` === input.keyId.slice(0, p.relayId.length + 1);
        const matchesPrevious =
          p.previousKey !== undefined && (p.previousKey === input.keyId || p.previousKey === keyCandidate);

        if (matchesPrevious && p.previousKeyUntil !== undefined && nowMs >= Date.parse(p.previousKeyUntil)) {
          return trustErr('FEDERATION_KEY_MISMATCH', { params: { reason: 'rotation_overlap_expired' } });
        }
        if (!matchesCurrent && !matchesPrevious) continue;
        if (p.status !== 'active') {
          return trustErr('FEDERATION_PEER_NOT_ALLOWED', { params: { status: p.status } });
        }

        const q = freshQuotaUse(row.id, nowMs, ctx.tx.repo(peerQuotaUseRepo).get(row.id)?.data);
        const envelopesRemaining = Math.max(0, p.quotaEnvelopesPerHour - q.envelopesLastHour);
        const batchesRemaining = Math.max(0, p.quotaBatchesPerMinute - q.batchesLastMinute);
        const bytesRemaining = Math.max(0, p.quotaStoredBytes - q.storedBytes);
        if (envelopesRemaining === 0 || batchesRemaining === 0 || bytesRemaining === 0) {
          const retryAfterMs = batchesRemaining === 0 ? MINUTE_MS : HOUR_MS;
          return trustErr('FEDERATION_QUOTA_EXCEEDED', { retryAfterMs });
        }
        return ok({
          peerId: row.id,
          relayId: p.relayId,
          relayKey: matchesPrevious && p.previousKey ? p.previousKey : p.relayKey,
          status: p.status,
          trustLevel: p.trustLevel,
          quotaRemaining: { envelopesRemaining, batchesRemaining, bytesRemaining },
        });
      }
      return trustErr('FEDERATION_PEER_NOT_ALLOWED');
    },
  });

  return {
    propose,
    receiveOffer,
    accept,
    receiveAccept,
    suspend,
    reinstate,
    remove,
    update,
    list,
    get,
    resolveKey,
    all: [propose, receiveOffer, accept, receiveAccept, suspend, reinstate, remove, update, list, get, resolveKey] as const,
  };
}
