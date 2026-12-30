// F04.S01.M01 Auction setup and reserve: 10 commands, 3 queries, 5 subscribers, and internal sibling helpers (PS-035).
import {
  appError,
  defineCommand,
  defineQuery,
  defineSubscriber,
  err,
  ok,
  parseIso,
  type AppError,
  type CommandContext,
  type ConsumerContext,
  type QueryContext,
  type ReadScope,
  type Result,
  type StoredRecord,
  type WriteScope,
} from '@classrup/kernel';
import { jcs, sha256Base64url } from '@classrup/security';
import { cidOf, parseStrict, verifyProtocolEnvelope, type ProtocolEnvelope, type ProtocolEnvelopeDraft } from '@classrup/federation';
import { MAX_EXTENSIONS, type AdjustEndRequest, type AdjustEndResult } from '../../auction_integrity/sniping/index.ts';
import {
  AUCTION_CANCEL_STATEMENT_TYPE,
  AUCTION_MAX_EXTENSION_MS,
  AUCTION_OPENED_STATEMENT_TYPE,
  AUCTION_QUARANTINE_CAP,
  AUCTION_TERMS_STATEMENT_TYPE,
  CAP_AUCTION_CANCEL,
  CAP_AUCTION_CREATE,
  CAP_AUCTION_HOST_ACCEPT,
  CAP_AUCTION_HOST_CANCEL,
  CAP_AUCTION_READ_OWN,
  CAP_AUCTION_READ_PUBLIC,
  CAP_AUCTION_RECEIVE,
  CAP_AUCTION_RUN,
  CAP_AUCTION_SCHEDULE,
  DEFAULT_SOFT_CLOSE_RULES_VERSION,
  HOST_ACCEPTANCE_STATEMENT_TYPE,
  HOST_CANCEL_STATEMENT_TYPE,
  LIVE_AUCTION_STATUSES,
  MAX_AUCTION_ENVELOPE_BYTES,
  MAX_LIVE_AUCTIONS_PER_SELLER,
  RELAY_RESTORE_STATEMENT_TYPE,
  RESERVE_MODULE_ID,
  auctionStreamOf,
  reserveErrors,
  type AuctionCancelReason,
  type AuctionFreezeCause,
} from './constants.ts';
import {
  RESERVE_PORTS,
  type CurrencyDecimalsPort,
  type EnvelopeSignerPort,
  type HostDirectoryPort,
  type HostHostingPolicyPort,
  type ListingCheckPort,
  type RelayKeyHistoryPort,
  type ReserveCipherPort,
  type ReserveConsentPort,
  type ReserveNotifyPort,
  type SellerLimitPort,
} from './ports.ts';
import {
  auctionMachine,
  computeAcceptByIso,
  computeReserveCommitment,
  defaultIncrementTable,
  evaluateEditLock,
  generateReserveSalt,
  intervalsOverlap,
  resolveCurrencyDecimals,
  toPublicProjection,
  validateIncrementTable,
  validatePricesAndReserve,
  validateScheduleBounds,
  verifyReserveCommitment,
} from './rules.ts';
import {
  acceptHostingInput,
  acceptHostingOutput,
  adjustEndInput,
  adjustEndOutput,
  applyCancelInput,
  applyCancelOutput,
  auctionCancelPayloadSchema,
  auctionCancelledEvent,
  auctionClosedReserveView,
  auctionFrozenEvent,
  auctionOpenedEvent,
  auctionOpenedPayloadSchema,
  auctionQuarantineRepo,
  auctionRepo,
  auctionScheduledEvent,
  auctionTermsPayloadSchema,
  bidPlacedReserveView,
  cancelAuctionInput,
  cancelAuctionOutput,
  createAuctionInput,
  createAuctionOutput,
  deletionCompletedReserveView,
  editLockInput,
  editLockOutput,
  freezeAuctionInput,
  freezeAuctionOutput,
  getPublicAuctionInput,
  getPublicAuctionOutput,
  hostAcceptancePayloadSchema,
  hostCancelPayloadSchema,
  listMineAuctionsInput,
  listMineAuctionsOutput,
  listingExpiredView,
  listingUnpublishedView,
  markClosedInput,
  markClosedOutput,
  openAuctionInput,
  openAuctionOutput,
  protocolEnvelopeBaseSchema,
  receiveAuctionInput,
  receiveAuctionOutput,
  scheduleAuctionInput,
  scheduleAuctionOutput,
  sealedReservePayloadSchema,
  type AuctionData,
  type SealedReservePayload,
  type StoredProtocolEnvelope,
} from './schema.ts';

const ENCODER = new TextEncoder();
const AUCTION_TYPE_VERSION_RE = /^classrup\.auctions\.(?:host_acceptance|auction_opened|host_cancel)\/v(\d+)$/;

function leaseResourceOf(auctionId: string): string {
  return `auctions:lease:${auctionId}`;
}

function activeListingAuction(scope: ReadScope, listingId: string, excludeAuctionId?: string): StoredRecord<AuctionData> | undefined {
  const res = scope.repo(auctionRepo).query({ where: { listing: listingId }, limit: 50 });
  if (!res.ok) return undefined;
  return res.value.items.find((r) => r.id !== excludeAuctionId && LIVE_AUCTION_STATUSES.has(r.data.status));
}

function countSellerLiveAuctions(scope: ReadScope, sellerId: string, hostRelayId: string): number {
  const res = scope.repo(auctionRepo).query({ where: { seller: sellerId, host: hostRelayId }, limit: 100 });
  if (!res.ok) return 0;
  return res.value.items.filter((r) => LIVE_AUCTION_STATUSES.has(r.data.status)).length;
}

function parseEnvelopeInput(input: string | Readonly<Record<string, unknown>>): Result<{ readonly strict: Record<string, unknown>; readonly envelope: StoredProtocolEnvelope }, AppError> {
  const text = typeof input === 'string' ? input : JSON.stringify(input);
  if (typeof text !== 'string' || ENCODER.encode(text).length > MAX_AUCTION_ENVELOPE_BYTES) {
    return err(reserveErrors.make('AUCTIONS_HOST_STATEMENT_INVALID', { params: { reason: 'oversized' } }));
  }
  const strict = parseStrict(text);
  if (!strict.ok) {
    return err(reserveErrors.make('AUCTIONS_HOST_STATEMENT_INVALID', { params: { reason: 'not_strict_json' } }));
  }
  const raw = strict.value as Record<string, unknown>;
  if (raw['v'] !== undefined && raw['v'] !== 1) {
    return err(appError('UNSUPPORTED_SCHEMA_VERSION'));
  }
  if (typeof raw['type'] === 'string') {
    const m = AUCTION_TYPE_VERSION_RE.exec(raw['type']);
    if (m && m[1] !== '1') return err(appError('UNSUPPORTED_SCHEMA_VERSION'));
  }
  const parsed = protocolEnvelopeBaseSchema.safeParse(raw);
  if (!parsed.success) {
    return err(reserveErrors.make('AUCTIONS_HOST_STATEMENT_INVALID', { params: { reason: 'schema' } }));
  }
  return ok({ strict: strict.value, envelope: parsed.data });
}

function signOrSynthesizeEnvelope(
  signer: EnvelopeSignerPort | undefined,
  draft: ProtocolEnvelopeDraft,
): Result<StoredProtocolEnvelope, AppError> {
  if (signer) {
    const signed = signer.signEnvelope(draft);
    if (!signed.ok) return err(appError('DEPENDENCY_UNAVAILABLE', { params: { port: 'signer', code: signed.error.code } }));
    const parsed = protocolEnvelopeBaseSchema.safeParse(signed.value);
    if (!parsed.success) return err(appError('INTERNAL'));
    return ok(parsed.data);
  }
  // When no live signing port is wired in unit composition, compute canonical CID and deterministic placeholder sig.
  const cidRes = cidOf(draft as unknown as Readonly<Record<string, unknown>>);
  if (!cidRes.ok) return err(appError('INTERNAL'));
  const sigMaterial = sha256Base64url(ENCODER.encode(jcs({ cid: cidRes.value, author: draft.author, seq: draft.seq })));
  const sig86 = `${sigMaterial}${sigMaterial}`.slice(0, 86);
  return ok({
    v: 1,
    type: draft.type,
    cid: cidRes.value,
    author: draft.author,
    createdAt: draft.createdAt,
    seq: draft.seq,
    prev: draft.prev,
    payload: draft.payload,
    ...(draft.ext ? { ext: draft.ext } : {}),
    sig: sig86,
  });
}

function quarantineStatement(
  ctx: CommandContext,
  auctionId: string,
  statementCid: string,
  statementType: string,
  reason: string,
  envelope: unknown,
): void {
  const existing = ctx.tx.repo(auctionQuarantineRepo).query({ where: { auction: auctionId }, limit: AUCTION_QUARANTINE_CAP });
  if (existing.ok && existing.value.items.length >= AUCTION_QUARANTINE_CAP) return;
  const id = `${auctionId}:${statementCid.slice(0, 64)}`;
  if (ctx.tx.repo(auctionQuarantineRepo).get(id)) return;
  ctx.tx.repo(auctionQuarantineRepo).put(
    id,
    {
      auctionId,
      statementCid,
      statementType,
      reason,
      receivedAt: ctx.clock.iso(),
      envelope,
    },
    { expectedRevision: 0 },
  );
}

function requireHostFence(tx: WriteScope, auctionId: string, fenceToken: number): Result<void, AppError> {
  const lease = tx.leases.get(leaseResourceOf(auctionId));
  if (lease && lease.fence !== fenceToken) {
    return err(appError('PRECONDITION_FAILED', { params: { reason: 'stale_fence_token' } }));
  }
  return ok(undefined);
}

// ------------------------------------------------------------------ In-process sibling helpers

/**
 * In-transaction core of `auctions.auction.adjust_end` (called by F04.S02.M02 `sniping` inside the bid transaction).
 */
export function adjustAuctionEnd(tx: WriteScope, request: AdjustEndRequest): Result<AdjustEndResult, AppError> {
  const fenceOk = requireHostFence(tx, request.auctionId, request.fenceToken);
  if (!fenceOk.ok) return fenceOk;

  const repo = tx.repo(auctionRepo);
  const row = repo.get(request.auctionId);
  if (!row) return err(appError('NOT_FOUND'));
  const d = row.data;

  // Idempotent repeat if this exact extension was already persisted
  if (d.extensionCount === request.expectedExtensionCount + 1 && d.currentEndsAt === request.newEndsAt) {
    return ok({ auctionId: d.id, currentEndsAt: d.currentEndsAt, extensionCount: d.extensionCount, revision: row.revision });
  }
  if (d.status !== 'open') return err(appError('CONFLICT_STATE', { params: { state: d.status } }));
  if (d.extensionCount !== request.expectedExtensionCount) return err(appError('CONFLICT_REVISION'));
  if (d.extensionCount >= MAX_EXTENSIONS) return err(appError('PRECONDITION_FAILED', { params: { reason: 'max_extensions' } }));

  const schedMs = parseIso(d.scheduledEndsAt);
  const currentMs = parseIso(d.currentEndsAt);
  const nextMs = parseIso(request.newEndsAt);
  if (nextMs <= currentMs || nextMs > schedMs + AUCTION_MAX_EXTENSION_MS) {
    return err(appError('PRECONDITION_FAILED', { params: { reason: 'end_out_of_bounds' } }));
  }

  const nextCount = d.extensionCount + 1;
  const put = repo.put(
    d.id,
    { ...d, currentEndsAt: request.newEndsAt, extensionCount: nextCount },
    { expectedRevision: row.revision },
  );
  if (!put.ok) return put;
  return ok({
    auctionId: d.id,
    currentEndsAt: request.newEndsAt,
    extensionCount: nextCount,
    revision: put.value.revision,
  });
}

/**
 * In-transaction core of `auctions.auction.mark_closed` (called by F04.S01.M03 `determine` or `readopt`).
 */
export function markAuctionClosed(
  tx: WriteScope,
  input: { readonly auctionId: string; readonly fenceToken: number; readonly readoptedResultCid?: string },
): Result<{ readonly auctionId: string; readonly revision: number }, AppError> {
  const fenceOk = requireHostFence(tx, input.auctionId, input.fenceToken);
  if (!fenceOk.ok) return fenceOk;

  const repo = tx.repo(auctionRepo);
  const row = repo.get(input.auctionId);
  if (!row) return err(appError('NOT_FOUND'));
  const d = row.data;
  if (d.status === 'closed') return ok({ auctionId: d.id, revision: row.revision });

  if (d.status === 'open') {
    const moved = auctionMachine.next(d.status, 'close');
    if (!moved.ok) return moved;
  } else if (d.status === 'frozen' && input.readoptedResultCid !== undefined) {
    const moved = auctionMachine.next(d.status, 'readopt_close');
    if (!moved.ok) return moved;
  } else {
    return err(appError('CONFLICT_STATE', { params: { state: d.status } }));
  }

  const put = repo.put(
    d.id,
    {
      ...d,
      status: 'closed',
      ...(input.readoptedResultCid !== undefined ? { readoptedResultCid: input.readoptedResultCid } : {}),
    },
    { expectedRevision: row.revision },
  );
  if (!put.ok) return put;
  return ok({ auctionId: d.id, revision: put.value.revision });
}

/**
 * In-transaction core of `auctions.auction.freeze` (called by F04.S01.M02 `freeze_activity` & F04.S01.M03 `freeze_closes`).
 */
export function freezeAuction(
  ctx: Pick<CommandContext, 'tx' | 'clock' | 'emit' | 'ports'>,
  input: { readonly auctionId: string; readonly lostWindow: { readonly from: string; readonly to: string }; readonly cause: AuctionFreezeCause },
): Result<{ readonly auctionId: string; readonly status: 'frozen'; readonly frozenAt: string; readonly causes: AuctionFreezeCause[] }, AppError> {
  const repo = ctx.tx.repo(auctionRepo);
  const row = repo.get(input.auctionId);
  if (!row) return err(appError('NOT_FOUND'));
  const d = row.data;

  if (d.status === 'frozen' && d.freeze) {
    const mergedCauses: AuctionFreezeCause[] = [...new Set([...d.freeze.causes, input.cause])];
    const from = d.freeze.lostWindow.from < input.lostWindow.from ? d.freeze.lostWindow.from : input.lostWindow.from;
    const to = d.freeze.lostWindow.to > input.lostWindow.to ? d.freeze.lostWindow.to : input.lostWindow.to;
    const nextFreeze = { ...d.freeze, lostWindow: { from, to }, causes: mergedCauses };
    const put = repo.put(d.id, { ...d, freeze: nextFreeze }, { expectedRevision: row.revision });
    if (!put.ok) return put;
    return ok({ auctionId: d.id, status: 'frozen', frozenAt: nextFreeze.frozenAt, causes: mergedCauses });
  }

  if (d.status !== 'scheduled' && d.status !== 'open') {
    return err(appError('CONFLICT_STATE', { params: { state: d.status } }));
  }
  const moved = auctionMachine.next(d.status, 'freeze');
  if (!moved.ok) return moved;

  const frozenAt = ctx.clock.iso();
  const causes: AuctionFreezeCause[] = [input.cause];
  const freeze = { lostWindow: input.lostWindow, causes, frozenAt };
  const put = repo.put(d.id, { ...d, status: 'frozen', freeze }, { expectedRevision: row.revision });
  if (!put.ok) return put;

  ctx.emit(auctionFrozenEvent, {
    aggregate: { type: 'auction', id: d.id },
    revision: put.value.revision,
    payload: {
      auctionId: d.id,
      ...(d.listingId ? { listingId: d.listingId } : {}),
      sellerId: d.sellerId,
      hostRelayId: d.hostRelayId,
      lostWindow: input.lostWindow,
      causes,
      frozenAt,
    },
  });

  if (d.pushOptIn) {
    const notify = ctx.ports[RESERVE_PORTS.notify] as ReserveNotifyPort | undefined;
    notify?.dispatch({
      userDid: d.sellerId,
      channel: 'push',
      category: 'auctions',
      templateKey: 'notify.tpl.auctions.frozen',
      ref: { type: 'auction', id: d.id },
      collapseKey: d.id,
      hookSource: 'auction_host',
    });
  }

  return ok({ auctionId: d.id, status: 'frozen', frozenAt, causes });
}

/**
 * In-transaction projection update called by F04.S01.M02 when a host bid or retraction updates price/count/reserveMet.
 */
export function updateAuctionBidProjection(
  tx: WriteScope,
  input: {
    readonly auctionId: string;
    readonly currentPrice?: { readonly amount: string; readonly currency: string };
    readonly bidCount: number;
    readonly lastBidSeq: number;
    readonly reserveMet: boolean;
    readonly lastKnownAt: string;
  },
): Result<StoredRecord<AuctionData>, AppError> {
  const repo = tx.repo(auctionRepo);
  const row = repo.get(input.auctionId);
  if (!row) return err(appError('NOT_FOUND'));
  const d = row.data;
  const next: AuctionData = {
    ...d,
    bidCount: input.bidCount,
    lastBidSeq: Math.max(d.lastBidSeq, input.lastBidSeq),
    reserveMet: input.reserveMet,
    lastKnownAt: input.lastKnownAt,
    ...(input.currentPrice !== undefined ? { currentPrice: input.currentPrice } : {}),
  };
  if (input.currentPrice === undefined) {
    delete next.currentPrice;
  }
  return repo.put(d.id, next, { expectedRevision: row.revision });
}

/**
 * In-transaction host cancel core (used by `auctions.auction.apply_cancel` and F04.S02.M03 `auctions.review.cancel_auction`).
 */
export function applyCancelInternal(
  ctx: Pick<CommandContext, 'actor' | 'tx' | 'clock' | 'emit' | 'ports'>,
  input: {
    readonly auctionId: string;
    readonly cancelEnvelope?: string | Readonly<Record<string, unknown>>;
    readonly moderatorReason?: AuctionCancelReason;
    readonly detail?: string;
  },
): Result<{ readonly auctionId: string; readonly revision: number; readonly hostCancel: StoredProtocolEnvelope }, AppError> {
  const repo = ctx.tx.repo(auctionRepo);
  const row = repo.get(input.auctionId);
  if (!row) return err(appError('NOT_FOUND'));
  const d = row.data;

  // Idempotent return if already cancelled
  if (d.status === 'cancelled' && d.hostCancelEnvelope) {
    return ok({ auctionId: d.id, revision: row.revision, hostCancel: d.hostCancelEnvelope });
  }
  if (d.status === 'closed') {
    return err(appError('CONFLICT_STATE', { params: { state: 'closed' } }));
  }

  let reason: AuctionCancelReason;
  if (input.cancelEnvelope !== undefined) {
    const parsed = parseEnvelopeInput(input.cancelEnvelope);
    if (!parsed.ok) return parsed;
    const { strict, envelope } = parsed.value;
    if (envelope.type !== AUCTION_CANCEL_STATEMENT_TYPE) {
      return err(reserveErrors.make('AUCTIONS_HOST_STATEMENT_INVALID', { params: { reason: 'wrong_type' } }));
    }
    const verified = verifyProtocolEnvelope(strict);
    if (!verified.ok || verified.value.author !== d.sellerId || verified.value.signerKey !== d.sellerId) {
      return err(reserveErrors.make('AUCTIONS_HOST_STATEMENT_INVALID', { params: { reason: 'seller_sig_invalid' } }));
    }
    const payload = auctionCancelPayloadSchema.safeParse(envelope.payload);
    if (!payload.success || payload.data.auctionId !== d.id || (d.termsCid && payload.data.termsCid !== d.termsCid)) {
      return err(reserveErrors.make('AUCTIONS_HOST_STATEMENT_INVALID', { params: { reason: 'payload_mismatch' } }));
    }
    // V08: seller cancel refused if bidCount > 0 unless frozen with host_restore
    if (d.bidCount > 0 && !(d.status === 'frozen' && payload.data.reason === 'host_restore')) {
      return err(
        reserveErrors.make('AUCTIONS_HAS_BIDS', {
          params: {
            bidCount: d.bidCount,
            ...(d.hostAcceptanceEnvelope ? { hostAcceptance: d.hostAcceptanceEnvelope } : {}),
            ...(d.openedEnvelope ? { auctionOpened: d.openedEnvelope } : {}),
          },
        }),
      );
    }
    reason = payload.data.reason;
  } else if (input.moderatorReason !== undefined) {
    if (
      ctx.actor.kind === 'anonymous' ||
      (ctx.actor.kind !== 'system' && !ctx.actor.roles.includes('moderator') && !ctx.actor.roles.includes('operator'))
    ) {
      return err(appError('FORBIDDEN'));
    }
    reason = input.moderatorReason;
  } else {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'cancelEnvelope', code: 'REQUIRED' }] }));
  }

  const hostTime = ctx.clock.iso();
  const hostSigner = ctx.ports[RESERVE_PORTS.hostSigner] as EnvelopeSignerPort | undefined;
  const hostCancelPayload = {
    auctionId: d.id,
    termsCid: d.termsCid ?? `sha256-${sha256Base64url(ENCODER.encode(d.id))}`,
    reason,
    bidCount: d.bidCount,
    hostTime,
    ...(input.detail ? { detail: input.detail } : {}),
  };
  const signed = signOrSynthesizeEnvelope(hostSigner, {
    v: 1,
    type: HOST_CANCEL_STATEMENT_TYPE,
    author: d.hostKeyId,
    createdAt: hostTime,
    seq: (d.openedCid ? 3 : d.hostAcceptanceCid ? 2 : 1),
    prev: d.openedCid ?? d.hostAcceptanceCid ?? d.termsCid ?? null,
    payload: hostCancelPayload,
    ext: { stream: auctionStreamOf(d.id) },
  });
  if (!signed.ok) return signed;

  const put = repo.put(
    d.id,
    {
      ...d,
      status: 'cancelled',
      cancelReason: reason,
      hostCancelCid: signed.value.cid,
      hostCancelEnvelope: signed.value,
      syncState: { host: 'peer_accepted' },
    },
    { expectedRevision: row.revision },
  );
  if (!put.ok) return put;

  ctx.emit(auctionCancelledEvent, {
    aggregate: { type: 'auction', id: d.id },
    revision: put.value.revision,
    payload: {
      auctionId: d.id,
      ...(d.listingId ? { listingId: d.listingId } : {}),
      sellerId: d.sellerId,
      reason,
      bidCount: d.bidCount,
      hostCancelCid: signed.value.cid,
    },
  });

  if (d.pushOptIn) {
    const notify = ctx.ports[RESERVE_PORTS.notify] as ReserveNotifyPort | undefined;
    notify?.dispatch({
      userDid: d.sellerId,
      channel: 'push',
      category: 'auctions',
      templateKey: 'notify.tpl.auctions.cancelled',
      ref: { type: 'auction', id: d.id },
      collapseKey: d.id,
      hookSource: 'auction_host',
    });
  }

  return ok({ auctionId: d.id, revision: put.value.revision, hostCancel: signed.value });
}

// ------------------------------------------------------------------ Commands (10)

export const createAuctionCommand = defineCommand({
  name: 'auctions.auction.create',
  module: RESERVE_MODULE_ID,
  capability: CAP_AUCTION_CREATE,
  input: createAuctionInput,
  output: createAuctionOutput,
  idempotent: true,
  surface: 'vault',
  auth: 'required',
  handler(ctx, input) {
    if (ctx.actor.kind === 'anonymous' || !ctx.actor.id) return err(appError('UNAUTHENTICATED'));

    // V01: host relay must be selected and carry a hostKeyId
    const hostDir = ctx.ports[RESERVE_PORTS.hostDirectory] as HostDirectoryPort | undefined;
    const selectedHost = hostDir?.getSelectedHost(input.hostRelayId);
    const hostKeyId = selectedHost?.hostKeyId ?? input.hostKeyId;
    if ((hostDir && !selectedHost) || !hostKeyId) {
      return err(reserveErrors.make('AUCTIONS_HOST_REQUIRED'));
    }

    // V02: registered currency + valid start price; V03: reserve >= startPrice
    const decimalsPort = ctx.ports[RESERVE_PORTS.currencyDecimals] as CurrencyDecimalsPort | undefined;
    const decimals = resolveCurrencyDecimals(ctx.tx, input.currency, decimalsPort);
    if (decimals === undefined) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'currency', code: 'UNKNOWN_CURRENCY' }] }));
    }

    const priceRes = validatePricesAndReserve({
      currency: input.currency,
      startPrice: input.startPrice,
      ...(input.reservePrice ? { reservePrice: input.reservePrice } : {}),
    });
    if (!priceRes.ok) return priceRes;

    // V04 + V09: schedule bounds & softCloseRulesVersion
    const startsAtMs = parseIso(input.startsAt);
    const scheduledEndsAt = new Date(startsAtMs + input.durationMs).toISOString();
    const softCloseRulesVersion = input.softCloseRulesVersion ?? DEFAULT_SOFT_CLOSE_RULES_VERSION;
    const schedRes = validateScheduleBounds({
      startsAt: input.startsAt,
      scheduledEndsAt,
      nowMs: ctx.clock.now(),
      softCloseRulesVersion,
    });
    if (!schedRes.ok) return schedRes;

    // V05: increment table
    const incrementTable = input.incrementTable ?? defaultIncrementTable(priceRes.value.startMinor, decimals);
    const incRes = validateIncrementTable(incrementTable, priceRes.value.startMinor);
    if (!incRes.ok) return incRes;

    // V06 (at create): supplied listingId only has to be owned by seller (published check is at schedule only!)
    if (input.listingId) {
      const listings = ctx.ports[RESERVE_PORTS.listingCheck] as ListingCheckPort | undefined;
      if (listings) {
        const listing = listings.get(ctx.tx, input.listingId);
        if (!listing || listing.ownerId !== ctx.actor.id) {
          return err(reserveErrors.make('AUCTIONS_LISTING_NOT_ELIGIBLE'));
        }
      }
    }

    const auctionId = ctx.ids.next();
    let reserveSalt: string | undefined;
    let reserveCommitment: string | undefined;
    if (input.reservePrice) {
      reserveSalt = generateReserveSalt();
      reserveCommitment = computeReserveCommitment(input.reservePrice.amount, input.currency, reserveSalt);
    }

    const nowIso = ctx.clock.iso();
    const record: AuctionData = {
      id: auctionId,
      tenantId: ctx.tenantId,
      ...(input.listingId ? { listingId: input.listingId } : {}),
      listingCidHistory: [],
      sellerId: ctx.actor.id,
      hostRelayId: input.hostRelayId,
      hostKeyId,
      currency: input.currency,
      startPrice: input.startPrice,
      ...(reserveCommitment ? { reserveCommitment } : {}),
      ...(input.reservePrice ? { reservePrice: input.reservePrice } : {}),
      ...(reserveSalt ? { reserveSalt } : {}),
      incrementTable,
      softCloseRulesVersion,
      startsAt: input.startsAt,
      scheduledEndsAt,
      currentEndsAt: scheduledEndsAt,
      extensionCount: 0,
      bidCount: 0,
      lastBidSeq: 0,
      reserveMet: input.reservePrice === undefined,
      pushOptIn: false,
      status: 'draft',
      syncState: { host: 'prepared' },
      createdAt: nowIso,
    };

    const put = ctx.tx.repo(auctionRepo).put(auctionId, record, { expectedRevision: 0 });
    if (!put.ok) return put;

    return ok({
      auctionId,
      revision: 1 as const,
      status: 'draft' as const,
      ...(reserveCommitment ? { reserveCommitment } : {}),
      subtypeRef: { slug: 'auctions' as const, entity: 'Auction' as const, id: auctionId },
    });
  },
});

export const scheduleAuctionCommand = defineCommand({
  name: 'auctions.auction.schedule',
  module: RESERVE_MODULE_ID,
  capability: CAP_AUCTION_SCHEDULE,
  input: scheduleAuctionInput,
  output: scheduleAuctionOutput,
  idempotent: true,
  deliveryEligible: true,
  surface: 'vault',
  auth: 'required',
  resource: (i) => ({ type: 'auction', id: i.auctionId }),
  handler(ctx, input) {
    if (ctx.actor.kind === 'anonymous' || !ctx.actor.id) return err(appError('UNAUTHENTICATED'));
    const repo = ctx.tx.repo(auctionRepo);
    const row = repo.get(input.auctionId);
    if (!row) return err(appError('NOT_FOUND'));
    const d = row.data;
    if (d.sellerId !== ctx.actor.id) return err(appError('FORBIDDEN'));
    if (row.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION'));

    // Idempotent if already proposed with same termsCid
    if (d.status === 'proposed' && d.termsCid && d.listingCid && d.acceptBy) {
      return ok({
        auctionId: d.id,
        revision: row.revision,
        termsCid: d.termsCid,
        listingCid: d.listingCid,
        acceptBy: d.acceptBy,
        syncState: d.syncState,
      });
    }
    const moved = auctionMachine.next(d.status, 'schedule');
    if (!moved.ok) return moved;

    // V01: host relay still selected
    const hostDir = ctx.ports[RESERVE_PORTS.hostDirectory] as HostDirectoryPort | undefined;
    if (hostDir && !hostDir.getSelectedHost(d.hostRelayId)) {
      return err(reserveErrors.make('AUCTIONS_HOST_REQUIRED'));
    }

    // V11: federation_publish consent required before sending terms
    const consent = ctx.ports[RESERVE_PORTS.consent] as ReserveConsentPort | undefined;
    if (consent && !consent.check('federation_publish', d.hostRelayId)) {
      return err(appError('PRECONDITION_FAILED', { params: { consent: 'federation_publish' } }));
    }
    const pushOptIn = consent ? consent.check('notify_push', d.hostRelayId) : false;

    // V06: listing must be linked, published, auction kind, subtypeRef === auctionId, owned by seller, no other live auction
    const listingId = input.listingId ?? d.listingId;
    if (!listingId) return err(reserveErrors.make('AUCTIONS_LISTING_NOT_ELIGIBLE'));
    const listings = ctx.ports[RESERVE_PORTS.listingCheck] as ListingCheckPort | undefined;
    let listingCid = input.listingCid ?? d.listingCid;
    if (listings) {
      const listing = listings.get(ctx.tx, listingId);
      if (
        !listing ||
        !listing.published ||
        listing.ownerId !== d.sellerId ||
        listing.kind !== 'auction' ||
        listing.subtypeRef?.slug !== 'auctions' ||
        listing.subtypeRef?.entity !== 'Auction' ||
        listing.subtypeRef?.id !== d.id ||
        !listing.projectionCid
      ) {
        return err(reserveErrors.make('AUCTIONS_LISTING_NOT_ELIGIBLE'));
      }
      if (listingCid && listingCid !== listing.projectionCid) {
        return err(reserveErrors.make('AUCTIONS_LISTING_NOT_ELIGIBLE'));
      }
      listingCid = listing.projectionCid;
    }
    if (!listingCid) return err(reserveErrors.make('AUCTIONS_LISTING_NOT_ELIGIBLE'));
    if (activeListingAuction(ctx.tx, listingId, d.id)) {
      return err(reserveErrors.make('AUCTIONS_LISTING_NOT_ELIGIBLE'));
    }

    // Re-validate prices, reserve commitment, schedule bounds, increment table before signing
    const priceRes = validatePricesAndReserve({
      currency: d.currency,
      startPrice: d.startPrice,
      ...(d.reservePrice ? { reservePrice: d.reservePrice } : {}),
      ...(d.reserveSalt ? { reserveSalt: d.reserveSalt } : {}),
      ...(d.reserveCommitment ? { reserveCommitment: d.reserveCommitment } : {}),
    });
    if (!priceRes.ok) return priceRes;

    const nowMs = ctx.clock.now();
    const schedRes = validateScheduleBounds({
      startsAt: d.startsAt,
      scheduledEndsAt: d.scheduledEndsAt,
      nowMs,
      softCloseRulesVersion: d.softCloseRulesVersion,
    });
    if (!schedRes.ok) return schedRes;

    const incRes = validateIncrementTable(d.incrementTable, priceRes.value.startMinor);
    if (!incRes.ok) return incRes;

    const acceptBy = computeAcceptByIso(nowMs, schedRes.value.startsAtMs);
    const termsPayload = {
      auctionId: d.id,
      listingId,
      listingCid,
      sellerId: d.sellerId,
      hostRelayId: d.hostRelayId,
      hostKeyId: d.hostKeyId,
      currency: d.currency,
      startPrice: d.startPrice,
      ...(d.reserveCommitment ? { reserveCommitment: d.reserveCommitment } : {}),
      incrementTable: d.incrementTable,
      softCloseRulesVersion: d.softCloseRulesVersion,
      startsAt: d.startsAt,
      scheduledEndsAt: d.scheduledEndsAt,
      acceptBy,
      pushOptIn,
    };

    const sellerSigner = ctx.ports[RESERVE_PORTS.sellerSigner] as EnvelopeSignerPort | undefined;
    const signedTerms = signOrSynthesizeEnvelope(sellerSigner, {
      v: 1,
      type: AUCTION_TERMS_STATEMENT_TYPE,
      author: d.sellerId,
      createdAt: ctx.clock.iso(),
      seq: 1,
      prev: null,
      payload: termsPayload,
      ext: { stream: auctionStreamOf(d.id) },
    });
    if (!signedTerms.ok) return signedTerms;

    // Encrypt reserve envelope to hostKeyId if a reserve exists and a cipher port is provided
    let sealedReserve: unknown;
    if (d.reservePrice && d.reserveSalt) {
      const cipher = ctx.ports[RESERVE_PORTS.reserveCipher] as ReserveCipherPort | undefined;
      if (cipher) {
        const enc = cipher.encryptToHost(d.hostKeyId, {
          auctionId: d.id,
          reservePrice: d.reservePrice,
          reserveSalt: d.reserveSalt,
        });
        if (!enc.ok) return err(appError('DEPENDENCY_UNAVAILABLE', { params: { port: 'reserveCipher' } }));
        sealedReserve = enc.value;
      }
    }

    const syncState = { host: 'prepared' as const };
    const next: AuctionData = {
      ...d,
      listingId,
      listingCid,
      acceptBy,
      pushOptIn,
      termsCid: signedTerms.value.cid,
      termsEnvelope: signedTerms.value,
      status: 'proposed',
      syncState,
    };
    const put = repo.put(d.id, next, { expectedRevision: row.revision });
    if (!put.ok) return put;

    ctx.tx.sync.enqueue(d.hostRelayId, {
      cid: signedTerms.value.cid,
      type: AUCTION_TERMS_STATEMENT_TYPE,
      ref: signedTerms.value.cid,
      body: { termsEnvelope: signedTerms.value, ...(sealedReserve !== undefined ? { reserveEnvelope: sealedReserve } : {}) },
      sig: signedTerms.value.sig,
    });

    return ok({
      auctionId: d.id,
      revision: put.value.revision,
      termsCid: signedTerms.value.cid,
      listingCid,
      acceptBy,
      syncState,
    });
  },
});

export const acceptHostingCommand = defineCommand({
  name: 'auctions.auction.accept_hosting',
  module: RESERVE_MODULE_ID,
  capability: CAP_AUCTION_HOST_ACCEPT,
  input: acceptHostingInput,
  output: acceptHostingOutput,
  idempotent: true,
  surface: 'relay',
  auth: 'required',
  handler(ctx, input) {
    const parsed = parseEnvelopeInput(input.termsEnvelope);
    if (!parsed.ok) return err(appError('VALIDATION_FAILED'));
    const { strict, envelope } = parsed.value;
    if (envelope.type !== AUCTION_TERMS_STATEMENT_TYPE) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'termsEnvelope.type', code: 'WRONG_TYPE' }] }));
    }
    const verified = verifyProtocolEnvelope(strict);
    if (!verified.ok) return err(appError('VALIDATION_FAILED', { params: { reason: 'terms_sig_invalid' } }));

    const termsParsed = auctionTermsPayloadSchema.safeParse(envelope.payload);
    if (!termsParsed.success) return err(appError('VALIDATION_FAILED'));
    const terms = termsParsed.data;
    if (verified.value.author !== terms.sellerId || verified.value.signerKey !== terms.sellerId) {
      return err(appError('FORBIDDEN'));
    }

    const repo = ctx.tx.repo(auctionRepo);
    const existing = repo.get(terms.auctionId);
    if (existing) {
      if (existing.data.termsCid === envelope.cid) {
        if (existing.data.hostAcceptanceEnvelope) {
          return ok({ hostAcceptance: existing.data.hostAcceptanceEnvelope, hostTime: existing.data.hostAcceptanceEnvelope.createdAt });
        }
        if (existing.data.hostCancelEnvelope) {
          return ok({ hostCancel: existing.data.hostCancelEnvelope });
        }
      }
      return err(reserveErrors.make('AUCTIONS_LISTING_NOT_ELIGIBLE'));
    }

    // V10: acceptBy = min(terms.createdAt + 24h, startsAt + 5m) and host clock <= acceptBy
    const nowMs = ctx.clock.now();
    const expectedAcceptBy = computeAcceptByIso(parseIso(envelope.createdAt), parseIso(terms.startsAt));
    if (terms.acceptBy !== expectedAcceptBy || nowMs > parseIso(terms.acceptBy)) {
      return err(appError('EXPIRED', { params: { acceptBy: terms.acceptBy } }));
    }

    // V04 + V09: schedule bounds & known softCloseRulesVersion
    const schedRes = validateScheduleBounds({
      startsAt: terms.startsAt,
      scheduledEndsAt: terms.scheduledEndsAt,
      nowMs,
      softCloseRulesVersion: terms.softCloseRulesVersion,
    });
    if (!schedRes.ok) return schedRes;

    // V02 + V03: currency, startPrice, reserve envelope verification against reserveCommitment
    const decimalsPort = ctx.ports[RESERVE_PORTS.currencyDecimals] as CurrencyDecimalsPort | undefined;
    if (resolveCurrencyDecimals(ctx.tx, terms.currency, decimalsPort) === undefined) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'currency', code: 'UNKNOWN_CURRENCY' }] }));
    }

    let reserveData: SealedReservePayload | undefined;
    if (terms.reserveCommitment) {
      if (input.reserveEnvelope === undefined) {
        return err(reserveErrors.make('AUCTIONS_RESERVE_INVALID'));
      }
      const cipher = ctx.ports[RESERVE_PORTS.reserveCipher] as ReserveCipherPort | undefined;
      if (cipher) {
        const dec = cipher.decryptForHost(terms.hostKeyId, input.reserveEnvelope);
        if (!dec.ok) return err(reserveErrors.make('AUCTIONS_RESERVE_INVALID'));
        reserveData = dec.value;
      } else {
        const rawReserve = typeof input.reserveEnvelope === 'string' ? JSON.parse(input.reserveEnvelope) : input.reserveEnvelope;
        const parsedReserve = sealedReservePayloadSchema.safeParse(rawReserve);
        if (!parsedReserve.success) return err(reserveErrors.make('AUCTIONS_RESERVE_INVALID'));
        reserveData = parsedReserve.data;
      }
      if (
        reserveData.auctionId !== terms.auctionId ||
        !verifyReserveCommitment(reserveData.reservePrice.amount, terms.currency, reserveData.reserveSalt, terms.reserveCommitment)
      ) {
        return err(reserveErrors.make('AUCTIONS_RESERVE_INVALID'));
      }
    }

    const priceRes = validatePricesAndReserve({
      currency: terms.currency,
      startPrice: terms.startPrice,
      ...(reserveData ? { reservePrice: reserveData.reservePrice, reserveSalt: reserveData.reserveSalt } : {}),
      ...(terms.reserveCommitment ? { reserveCommitment: terms.reserveCommitment } : {}),
    });
    if (!priceRes.ok) return priceRes;

    // V05: increment table
    const incRes = validateIncrementTable(terms.incrementTable, priceRes.value.startMinor);
    if (!incRes.ok) return incRes;

    // V06: unique live auction on listing & optional listing verification
    if (activeListingAuction(ctx.tx, terms.listingId, terms.auctionId)) {
      return err(reserveErrors.make('AUCTIONS_LISTING_NOT_ELIGIBLE'));
    }
    const listings = ctx.ports[RESERVE_PORTS.listingCheck] as ListingCheckPort | undefined;
    if (listings) {
      const listing = listings.get(ctx.tx, terms.listingId);
      if (
        !listing ||
        !listing.published ||
        listing.ownerId !== terms.sellerId ||
        listing.kind !== 'auction' ||
        listing.subtypeRef?.id !== terms.auctionId ||
        listing.projectionCid !== terms.listingCid
      ) {
        return err(reserveErrors.make('AUCTIONS_LISTING_NOT_ELIGIBLE'));
      }
    }

    // V07: seller live auction cap (< 20), F12 limits, host policy
    if (countSellerLiveAuctions(ctx.tx, terms.sellerId, terms.hostRelayId) >= MAX_LIVE_AUCTIONS_PER_SELLER) {
      return err(reserveErrors.make('AUCTIONS_SELLER_LIMIT'));
    }
    const sellerLimits = ctx.ports[RESERVE_PORTS.sellerLimits] as SellerLimitPort | undefined;
    if (sellerLimits) {
      const lim = sellerLimits.checkAuctionLimit(terms.sellerId, terms.hostRelayId);
      if (!lim.ok) return lim;
      if (!lim.value.allowed) return err(reserveErrors.make('AUCTIONS_SELLER_LIMIT'));
    }

    const hostSigner = ctx.ports[RESERVE_PORTS.hostSigner] as EnvelopeSignerPort | undefined;
    if (hostSigner && hostSigner.keyId !== terms.hostKeyId) {
      return err(appError('FORBIDDEN', { params: { reason: 'host_key_mismatch' } }));
    }

    const hostTime = ctx.clock.iso();
    const policy = ctx.ports[RESERVE_PORTS.hostPolicy] as HostHostingPolicyPort | undefined;
    const policyDecision = policy?.acceptsSeller(terms.sellerId, terms.auctionId);
    if (policyDecision && !policyDecision.accepted) {
      const refusal = signOrSynthesizeEnvelope(hostSigner, {
        v: 1,
        type: HOST_CANCEL_STATEMENT_TYPE,
        author: terms.hostKeyId,
        createdAt: hostTime,
        seq: 1,
        prev: envelope.cid,
        payload: {
          auctionId: terms.auctionId,
          termsCid: envelope.cid,
          reason: 'host_refused',
          bidCount: 0,
          hostTime,
          ...(policyDecision.detail ? { detail: policyDecision.detail } : {}),
        },
        ext: { stream: auctionStreamOf(terms.auctionId) },
      });
      if (!refusal.ok) return refusal;

      const putRefused = repo.put(
        terms.auctionId,
        {
          id: terms.auctionId,
          tenantId: ctx.tenantId,
          listingId: terms.listingId,
          listingCid: terms.listingCid,
          listingCidHistory: [],
          sellerId: terms.sellerId,
          hostRelayId: terms.hostRelayId,
          hostKeyId: terms.hostKeyId,
          currency: terms.currency,
          startPrice: terms.startPrice,
          ...(terms.reserveCommitment ? { reserveCommitment: terms.reserveCommitment } : {}),
          incrementTable: terms.incrementTable,
          softCloseRulesVersion: terms.softCloseRulesVersion,
          startsAt: terms.startsAt,
          scheduledEndsAt: terms.scheduledEndsAt,
          acceptBy: terms.acceptBy,
          currentEndsAt: terms.scheduledEndsAt,
          extensionCount: 0,
          bidCount: 0,
          lastBidSeq: 0,
          reserveMet: !terms.reserveCommitment,
          termsCid: envelope.cid,
          hostCancelCid: refusal.value.cid,
          termsEnvelope: envelope,
          hostCancelEnvelope: refusal.value,
          pushOptIn: terms.pushOptIn,
          status: 'cancelled',
          cancelReason: 'host_refused',
          syncState: { host: 'peer_accepted' },
          createdAt: hostTime,
        },
        { expectedRevision: 0 },
      );
      if (!putRefused.ok) return putRefused;

      ctx.emit(auctionCancelledEvent, {
        aggregate: { type: 'auction', id: terms.auctionId },
        revision: putRefused.value.revision,
        payload: {
          auctionId: terms.auctionId,
          listingId: terms.listingId,
          sellerId: terms.sellerId,
          reason: 'host_refused',
          bidCount: 0,
          hostCancelCid: refusal.value.cid,
        },
      });
      return ok({ hostCancel: refusal.value });
    }

    const signedAcceptance = signOrSynthesizeEnvelope(hostSigner, {
      v: 1,
      type: HOST_ACCEPTANCE_STATEMENT_TYPE,
      author: terms.hostKeyId,
      createdAt: hostTime,
      seq: 1,
      prev: envelope.cid,
      payload: {
        auctionId: terms.auctionId,
        termsCid: envelope.cid,
        softCloseRulesVersion: terms.softCloseRulesVersion,
        hostTime,
      },
      ext: { stream: auctionStreamOf(terms.auctionId) },
    });
    if (!signedAcceptance.ok) return signedAcceptance;

    const record: AuctionData = {
      id: terms.auctionId,
      tenantId: ctx.tenantId,
      listingId: terms.listingId,
      listingCid: terms.listingCid,
      listingCidHistory: [],
      sellerId: terms.sellerId,
      hostRelayId: terms.hostRelayId,
      hostKeyId: terms.hostKeyId,
      currency: terms.currency,
      startPrice: terms.startPrice,
      ...(terms.reserveCommitment ? { reserveCommitment: terms.reserveCommitment } : {}),
      ...(reserveData ? { reservePrice: reserveData.reservePrice, reserveSalt: reserveData.reserveSalt } : {}),
      incrementTable: terms.incrementTable,
      softCloseRulesVersion: terms.softCloseRulesVersion,
      startsAt: terms.startsAt,
      scheduledEndsAt: terms.scheduledEndsAt,
      acceptBy: terms.acceptBy,
      currentEndsAt: terms.scheduledEndsAt,
      extensionCount: 0,
      bidCount: 0,
      lastBidSeq: 0,
      lastKnownAt: hostTime,
      reserveMet: !terms.reserveCommitment,
      termsCid: envelope.cid,
      hostAcceptanceCid: signedAcceptance.value.cid,
      termsEnvelope: envelope,
      hostAcceptanceEnvelope: signedAcceptance.value,
      pushOptIn: terms.pushOptIn,
      status: 'scheduled',
      syncState: { host: 'peer_accepted' },
      createdAt: hostTime,
    };

    const put = repo.put(terms.auctionId, record, { expectedRevision: 0 });
    if (!put.ok) return put;

    ctx.emit(auctionScheduledEvent, {
      aggregate: { type: 'auction', id: terms.auctionId },
      revision: put.value.revision,
      payload: {
        auctionId: terms.auctionId,
        listingId: terms.listingId,
        listingCid: terms.listingCid,
        sellerId: terms.sellerId,
        hostRelayId: terms.hostRelayId,
        startsAt: terms.startsAt,
        scheduledEndsAt: terms.scheduledEndsAt,
        currency: terms.currency,
        startPrice: terms.startPrice,
        ...(terms.reserveCommitment ? { reserveCommitment: terms.reserveCommitment } : {}),
        softCloseRulesVersion: terms.softCloseRulesVersion,
        termsCid: envelope.cid,
      },
    });

    return ok({ hostAcceptance: signedAcceptance.value, hostTime });
  },
});

export const openAuctionCommand = defineCommand({
  name: 'auctions.auction.open',
  module: RESERVE_MODULE_ID,
  capability: CAP_AUCTION_RUN,
  input: openAuctionInput,
  output: openAuctionOutput,
  idempotent: true,
  surface: 'relay',
  auth: 'required',
  resource: (i) => ({ type: 'auction', id: i.auctionId }),
  handler(ctx, input) {
    if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
    if (ctx.actor.kind !== 'system') return err(appError('FORBIDDEN'));

    const repo = ctx.tx.repo(auctionRepo);
    const row = repo.get(input.auctionId);
    if (!row) return err(appError('NOT_FOUND'));
    const d = row.data;

    if (d.status === 'open' && d.openedEnvelope) {
      return ok({ auctionId: d.id, revision: row.revision, hostTime: d.openedEnvelope.createdAt, opened: d.openedEnvelope });
    }
    const moved = auctionMachine.next(d.status, 'open');
    if (!moved.ok) return moved;

    const nowMs = ctx.clock.now();
    if (nowMs < parseIso(d.startsAt)) {
      return err(appError('CONFLICT_STATE', { params: { reason: 'not_yet_started' } }));
    }

    const hostTime = ctx.clock.iso();
    const hostSigner = ctx.ports[RESERVE_PORTS.hostSigner] as EnvelopeSignerPort | undefined;
    const signedOpened = signOrSynthesizeEnvelope(hostSigner, {
      v: 1,
      type: AUCTION_OPENED_STATEMENT_TYPE,
      author: d.hostKeyId,
      createdAt: hostTime,
      seq: 2,
      prev: d.hostAcceptanceCid ?? d.termsCid ?? null,
      payload: {
        auctionId: d.id,
        termsCid: d.termsCid ?? `sha256-${sha256Base64url(ENCODER.encode(d.id))}`,
        openedAt: hostTime,
        currentEndsAt: d.currentEndsAt,
      },
      ext: { stream: auctionStreamOf(d.id) },
    });
    if (!signedOpened.ok) return signedOpened;

    const put = repo.put(
      d.id,
      {
        ...d,
        status: 'open',
        openedCid: signedOpened.value.cid,
        openedEnvelope: signedOpened.value,
        lastKnownAt: hostTime,
      },
      { expectedRevision: row.revision },
    );
    if (!put.ok) return put;

    ctx.emit(auctionOpenedEvent, {
      aggregate: { type: 'auction', id: d.id },
      revision: put.value.revision,
      payload: {
        auctionId: d.id,
        sellerId: d.sellerId,
        hostRelayId: d.hostRelayId,
        openedAt: hostTime,
        currentEndsAt: d.currentEndsAt,
        openedCid: signedOpened.value.cid,
      },
    });

    if (d.pushOptIn) {
      const notify = ctx.ports[RESERVE_PORTS.notify] as ReserveNotifyPort | undefined;
      notify?.dispatch({
        userDid: d.sellerId,
        channel: 'push',
        category: 'auctions',
        templateKey: 'notify.tpl.auctions.opened',
        ref: { type: 'auction', id: d.id },
        collapseKey: d.id,
        hookSource: 'auction_host',
      });
    }

    return ok({ auctionId: d.id, revision: put.value.revision, hostTime, opened: signedOpened.value });
  },
});

export const cancelAuctionCommand = defineCommand({
  name: 'auctions.auction.cancel',
  module: RESERVE_MODULE_ID,
  capability: CAP_AUCTION_CANCEL,
  input: cancelAuctionInput,
  output: cancelAuctionOutput,
  idempotent: true,
  deliveryEligible: true,
  surface: 'vault',
  auth: 'required',
  resource: (i) => ({ type: 'auction', id: i.auctionId }),
  handler(ctx, input) {
    if (ctx.actor.kind === 'anonymous' || !ctx.actor.id) return err(appError('UNAUTHENTICATED'));
    const repo = ctx.tx.repo(auctionRepo);
    const row = repo.get(input.auctionId);
    if (!row) return err(appError('NOT_FOUND'));
    const d = row.data;
    if (d.sellerId !== ctx.actor.id) return err(appError('FORBIDDEN'));
    if (row.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION'));

    if (d.status === 'cancelled') {
      return ok({ auctionId: d.id, revision: row.revision, status: 'cancelled' as const, syncState: d.syncState });
    }
    if (d.status === 'closed') {
      return err(appError('CONFLICT_STATE', { params: { state: 'closed' } }));
    }

    // Draft: local discard
    if (d.status === 'draft') {
      const put = repo.put(
        d.id,
        { ...d, status: 'cancelled', cancelReason: input.reason },
        { expectedRevision: row.revision },
      );
      if (!put.ok) return put;
      ctx.emit(auctionCancelledEvent, {
        aggregate: { type: 'auction', id: d.id },
        revision: put.value.revision,
        payload: {
          auctionId: d.id,
          ...(d.listingId ? { listingId: d.listingId } : {}),
          sellerId: d.sellerId,
          reason: input.reason,
          bidCount: 0,
        },
      });
      return ok({ auctionId: d.id, revision: put.value.revision, status: 'cancelled' as const, syncState: d.syncState });
    }

    // Explicit "Release anyway" from cancel_pending
    if (d.status === 'cancel_pending' && input.releaseAnyway) {
      const put = repo.put(
        d.id,
        { ...d, status: 'cancelled', cancelReason: 'host_unreachable' },
        { expectedRevision: row.revision },
      );
      if (!put.ok) return put;
      ctx.emit(auctionCancelledEvent, {
        aggregate: { type: 'auction', id: d.id },
        revision: put.value.revision,
        payload: {
          auctionId: d.id,
          ...(d.listingId ? { listingId: d.listingId } : {}),
          sellerId: d.sellerId,
          reason: 'host_unreachable',
          bidCount: d.bidCount,
        },
      });
      return ok({ auctionId: d.id, revision: put.value.revision, status: 'cancelled' as const, syncState: d.syncState });
    }

    // V08: refuse seller cancel once bids exist unless frozen with host_restore
    if (d.bidCount > 0 && !(d.status === 'frozen' && input.reason === 'host_restore')) {
      return err(reserveErrors.make('AUCTIONS_HAS_BIDS'));
    }

    const sellerSigner = ctx.ports[RESERVE_PORTS.sellerSigner] as EnvelopeSignerPort | undefined;
    const cancelEnvelope = signOrSynthesizeEnvelope(sellerSigner, {
      v: 1,
      type: AUCTION_CANCEL_STATEMENT_TYPE,
      author: d.sellerId,
      createdAt: ctx.clock.iso(),
      seq: 2,
      prev: d.termsCid ?? null,
      payload: {
        auctionId: d.id,
        termsCid: d.termsCid ?? `sha256-${sha256Base64url(ENCODER.encode(d.id))}`,
        reason: input.reason,
      },
      ext: { stream: auctionStreamOf(d.id) },
    });
    if (!cancelEnvelope.ok) return cancelEnvelope;

    const syncState = { host: 'prepared' as const };
    const put = repo.put(
      d.id,
      { ...d, status: 'cancel_pending', cancelReason: input.reason, syncState },
      { expectedRevision: row.revision },
    );
    if (!put.ok) return put;

    ctx.tx.sync.enqueue(d.hostRelayId, {
      cid: cancelEnvelope.value.cid,
      type: AUCTION_CANCEL_STATEMENT_TYPE,
      ref: cancelEnvelope.value.cid,
      body: { auctionId: d.id, cancelEnvelope: cancelEnvelope.value },
      sig: cancelEnvelope.value.sig,
    });

    return ok({ auctionId: d.id, revision: put.value.revision, status: 'cancel_pending' as const, syncState });
  },
});

export const applyCancelCommand = defineCommand({
  name: 'auctions.auction.apply_cancel',
  module: RESERVE_MODULE_ID,
  capability: CAP_AUCTION_HOST_CANCEL,
  input: applyCancelInput,
  output: applyCancelOutput,
  idempotent: true,
  surface: 'relay',
  auth: 'required',
  resource: (i) => ({ type: 'auction', id: i.auctionId }),
  handler(ctx, input) {
    return applyCancelInternal(ctx, input);
  },
});

export const receiveAuctionCommand = defineCommand({
  name: 'auctions.auction.receive',
  module: RESERVE_MODULE_ID,
  capability: CAP_AUCTION_RECEIVE,
  input: receiveAuctionInput,
  output: receiveAuctionOutput,
  idempotent: true,
  surface: 'vault',
  auth: 'required',
  handler(ctx, input) {
    const parsed = parseEnvelopeInput(input.envelope);
    if (!parsed.ok) return parsed;
    const { strict, envelope } = parsed.value;
    const repo = ctx.tx.repo(auctionRepo);

    // Handle relay restore announcement (V13)
    if (envelope.type === RELAY_RESTORE_STATEMENT_TYPE) {
      const payload = envelope.payload as {
        readonly relayId?: string;
        readonly lostWindow?: { readonly from?: string; readonly to?: string };
        readonly auctionId?: string;
      };
      const relayId = payload?.relayId;
      const from = payload?.lostWindow?.from;
      const to = payload?.lostWindow?.to;
      if (!relayId || !from || !to) {
        return err(reserveErrors.make('AUCTIONS_HOST_STATEMENT_INVALID', { params: { reason: 'restore_payload' } }));
      }
      const verified = verifyProtocolEnvelope(strict);
      const keyHistory = ctx.ports[RESERVE_PORTS.relayKeyHistory] as RelayKeyHistoryPort | undefined;
      if (
        !verified.ok ||
        (keyHistory && !keyHistory.isNonRevokedRelayKey(relayId, verified.value.signerKey, envelope.createdAt))
      ) {
        quarantineStatement(ctx, payload.auctionId ?? relayId, envelope.cid, envelope.type, 'restore_sig_invalid', envelope);
        return err(reserveErrors.make('AUCTIONS_HOST_STATEMENT_INVALID', { params: { reason: 'restore_sig_invalid' } }));
      }

      const auctions = repo.query({ where: { host: relayId }, limit: 200 });
      if (!auctions.ok) return auctions;
      let firstAffectedId: string | undefined;
      let firstStatus: AuctionData['status'] = 'frozen';
      for (const row of auctions.value.items) {
        const d = row.data;
        if (!intervalsOverlap(d.startsAt, d.currentEndsAt, from, to)) continue;
        firstAffectedId ??= d.id;
        // A vault already holding a closed auction stays closed (edge case)
        if (d.status === 'closed' || d.status === 'cancelled') {
          firstStatus = d.status;
          continue;
        }
        const frozenAt = ctx.clock.iso();
        const prevStatus = d.status;
        const nextFreeze = {
          lostWindow: { from, to },
          causes: d.freeze?.causes ?? (['bids_possibly_lost'] as AuctionFreezeCause[]),
          frozenAt: d.freeze?.frozenAt ?? frozenAt,
          announcementCid: envelope.cid,
        };
        const put = repo.put(d.id, { ...d, status: 'frozen', freeze: nextFreeze }, { expectedRevision: row.revision });
        if (!put.ok) return put;
        firstStatus = 'frozen';
        ctx.emit(auctionFrozenEvent, {
          aggregate: { type: 'auction', id: d.id },
          revision: put.value.revision,
          payload: {
            auctionId: d.id,
            ...(d.listingId ? { listingId: d.listingId } : {}),
            sellerId: d.sellerId,
            hostRelayId: d.hostRelayId,
            lostWindow: { from, to },
            frozenAt: nextFreeze.frozenAt,
            announcementCid: envelope.cid,
            localStatus: prevStatus,
          },
        });
      }
      if (!firstAffectedId) return err(appError('NOT_FOUND'));
      return ok({ auctionId: firstAffectedId, accepted: true, status: firstStatus });
    }

    // Host statements: host_acceptance, auction_opened, host_cancel
    const rawPayload = envelope.payload as Record<string, unknown>;
    const auctionIdHint = typeof rawPayload?.['auctionId'] === 'string' ? rawPayload['auctionId'] : undefined;
    const termsCidHint = typeof rawPayload?.['termsCid'] === 'string' ? rawPayload['termsCid'] : undefined;
    let row = auctionIdHint ? repo.get(auctionIdHint) : undefined;
    if (!row && termsCidHint) {
      const all = repo.query({ limit: 500 });
      if (all.ok) row = all.value.items.find((r) => r.data.termsCid === termsCidHint);
    }
    if (!row) return err(appError('NOT_FOUND'));
    const d = row.data;

    // V12: verify signature against hostKeyId in seller's own terms and bind termsCid
    const verified = verifyProtocolEnvelope(strict);
    if (!verified.ok || verified.value.author !== d.hostKeyId || verified.value.signerKey !== d.hostKeyId || verified.value.cid !== envelope.cid) {
      quarantineStatement(ctx, d.id, envelope.cid, envelope.type, 'host_sig_invalid', envelope);
      return err(reserveErrors.make('AUCTIONS_HOST_STATEMENT_INVALID', { params: { reason: 'host_sig_invalid' } }));
    }
    if (!d.termsCid || termsCidHint !== d.termsCid) {
      quarantineStatement(ctx, d.id, envelope.cid, envelope.type, 'terms_cid_mismatch', envelope);
      return err(reserveErrors.make('AUCTIONS_HOST_STATEMENT_INVALID', { params: { reason: 'terms_cid_mismatch' } }));
    }

    if (envelope.type === HOST_ACCEPTANCE_STATEMENT_TYPE) {
      const p = hostAcceptancePayloadSchema.safeParse(envelope.payload);
      if (!p.success || p.data.softCloseRulesVersion !== d.softCloseRulesVersion) {
        quarantineStatement(ctx, d.id, envelope.cid, envelope.type, 'acceptance_invalid', envelope);
        return err(reserveErrors.make('AUCTIONS_HOST_STATEMENT_INVALID', { params: { reason: 'acceptance_invalid' } }));
      }
      if (d.hostAcceptanceCid === envelope.cid) {
        return ok({ auctionId: d.id, accepted: true, status: d.status });
      }
      if (d.acceptBy && parseIso(p.data.hostTime) > parseIso(d.acceptBy)) {
        quarantineStatement(ctx, d.id, envelope.cid, envelope.type, 'accepted_after_accept_by', envelope);
        return err(reserveErrors.make('AUCTIONS_HOST_STATEMENT_INVALID', { params: { reason: 'accepted_after_accept_by' } }));
      }
      if (d.status === 'cancelled' || d.status === 'closed') {
        const evidence = [...(d.conflictingHostEvidence ?? []), envelope.cid].slice(0, 32);
        const put = repo.put(d.id, { ...d, conflictingHostEvidence: evidence }, { expectedRevision: row.revision });
        if (!put.ok) return put;
        return ok({ auctionId: d.id, accepted: false, quarantined: true, code: 'CONFLICT_STATE', status: d.status });
      }
      const nextStatus = d.status === 'open' ? 'open' : 'scheduled';
      const put = repo.put(
        d.id,
        {
          ...d,
          status: nextStatus,
          hostAcceptanceCid: envelope.cid,
          hostAcceptanceEnvelope: envelope,
          lastKnownAt: p.data.hostTime,
          syncState: { host: 'peer_accepted' },
        },
        { expectedRevision: row.revision },
      );
      if (!put.ok) return put;
      if (d.listingId && d.listingCid) {
        ctx.emit(auctionScheduledEvent, {
          aggregate: { type: 'auction', id: d.id },
          revision: put.value.revision,
          payload: {
            auctionId: d.id,
            listingId: d.listingId,
            listingCid: d.listingCid,
            sellerId: d.sellerId,
            hostRelayId: d.hostRelayId,
            startsAt: d.startsAt,
            scheduledEndsAt: d.scheduledEndsAt,
            currency: d.currency,
            startPrice: d.startPrice,
            ...(d.reserveCommitment ? { reserveCommitment: d.reserveCommitment } : {}),
            softCloseRulesVersion: d.softCloseRulesVersion,
            termsCid: d.termsCid,
          },
        });
      }
      return ok({ auctionId: d.id, accepted: true, status: nextStatus });
    }

    if (envelope.type === AUCTION_OPENED_STATEMENT_TYPE) {
      const p = auctionOpenedPayloadSchema.safeParse(envelope.payload);
      if (!p.success || p.data.auctionId !== d.id) {
        quarantineStatement(ctx, d.id, envelope.cid, envelope.type, 'opened_invalid', envelope);
        return err(reserveErrors.make('AUCTIONS_HOST_STATEMENT_INVALID', { params: { reason: 'opened_invalid' } }));
      }
      if (d.openedCid === envelope.cid) {
        return ok({ auctionId: d.id, accepted: true, status: d.status });
      }
      if (d.status === 'cancelled' || d.status === 'closed') {
        const evidence = [...(d.conflictingHostEvidence ?? []), envelope.cid].slice(0, 32);
        const put = repo.put(d.id, { ...d, conflictingHostEvidence: evidence }, { expectedRevision: row.revision });
        if (!put.ok) return put;
        return ok({ auctionId: d.id, accepted: false, quarantined: true, code: 'CONFLICT_STATE', status: d.status });
      }
      const put = repo.put(
        d.id,
        {
          ...d,
          status: 'open',
          openedCid: envelope.cid,
          openedEnvelope: envelope,
          currentEndsAt: p.data.currentEndsAt,
          lastKnownAt: p.data.openedAt,
          syncState: { host: 'peer_accepted' },
        },
        { expectedRevision: row.revision },
      );
      if (!put.ok) return put;
      ctx.emit(auctionOpenedEvent, {
        aggregate: { type: 'auction', id: d.id },
        revision: put.value.revision,
        payload: {
          auctionId: d.id,
          sellerId: d.sellerId,
          hostRelayId: d.hostRelayId,
          openedAt: p.data.openedAt,
          currentEndsAt: p.data.currentEndsAt,
          openedCid: envelope.cid,
        },
      });
      return ok({ auctionId: d.id, accepted: true, status: 'open' as const });
    }

    if (envelope.type === HOST_CANCEL_STATEMENT_TYPE) {
      const p = hostCancelPayloadSchema.safeParse(envelope.payload);
      if (!p.success || p.data.auctionId !== d.id) {
        quarantineStatement(ctx, d.id, envelope.cid, envelope.type, 'cancel_invalid', envelope);
        return err(reserveErrors.make('AUCTIONS_HOST_STATEMENT_INVALID', { params: { reason: 'cancel_invalid' } }));
      }
      if (d.hostCancelCid === envelope.cid) {
        return ok({ auctionId: d.id, accepted: true, status: d.status });
      }
      // A vault already holding a verified closed result keeps closed and retains host_cancel as conflicting evidence
      if (d.status === 'closed') {
        const evidence = [...(d.conflictingHostEvidence ?? []), envelope.cid].slice(0, 32);
        const put = repo.put(d.id, { ...d, conflictingHostEvidence: evidence }, { expectedRevision: row.revision });
        if (!put.ok) return put;
        return ok({ auctionId: d.id, accepted: false, quarantined: true, code: 'CONFLICT_STATE', status: 'closed' as const });
      }
      const put = repo.put(
        d.id,
        {
          ...d,
          status: 'cancelled',
          cancelReason: p.data.reason,
          bidCount: Math.max(d.bidCount, p.data.bidCount),
          hostCancelCid: envelope.cid,
          hostCancelEnvelope: envelope,
          lastKnownAt: p.data.hostTime,
          syncState: { host: 'peer_accepted' },
        },
        { expectedRevision: row.revision },
      );
      if (!put.ok) return put;
      ctx.emit(auctionCancelledEvent, {
        aggregate: { type: 'auction', id: d.id },
        revision: put.value.revision,
        payload: {
          auctionId: d.id,
          ...(d.listingId ? { listingId: d.listingId } : {}),
          sellerId: d.sellerId,
          reason: p.data.reason,
          bidCount: Math.max(d.bidCount, p.data.bidCount),
          hostCancelCid: envelope.cid,
        },
      });
      return ok({ auctionId: d.id, accepted: true, status: 'cancelled' as const });
    }

    return err(reserveErrors.make('AUCTIONS_HOST_STATEMENT_INVALID', { params: { reason: 'unknown_statement_type' } }));
  },
});

export const adjustEndCommand = defineCommand({
  name: 'auctions.auction.adjust_end',
  module: RESERVE_MODULE_ID,
  capability: CAP_AUCTION_RUN,
  input: adjustEndInput,
  output: adjustEndOutput,
  idempotent: true,
  surface: 'relay',
  auth: 'required',
  resource: (i) => ({ type: 'auction', id: i.auctionId }),
  handler(ctx, input) {
    if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
    if (ctx.actor.kind !== 'system') return err(appError('FORBIDDEN'));
    const res = adjustAuctionEnd(ctx.tx, input);
    if (!res.ok) return res;
    return ok({
      auctionId: res.value.auctionId,
      currentEndsAt: res.value.currentEndsAt,
      extensionCount: res.value.extensionCount,
    });
  },
});

export const markClosedCommand = defineCommand({
  name: 'auctions.auction.mark_closed',
  module: RESERVE_MODULE_ID,
  capability: CAP_AUCTION_RUN,
  input: markClosedInput,
  output: markClosedOutput,
  idempotent: true,
  surface: 'relay',
  auth: 'required',
  resource: (i) => ({ type: 'auction', id: i.auctionId }),
  handler(ctx, input) {
    if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
    if (ctx.actor.kind !== 'system') return err(appError('FORBIDDEN'));
    return markAuctionClosed(ctx.tx, input);
  },
});

export const freezeAuctionCommand = defineCommand({
  name: 'auctions.auction.freeze',
  module: RESERVE_MODULE_ID,
  capability: CAP_AUCTION_RUN,
  input: freezeAuctionInput,
  output: freezeAuctionOutput,
  idempotent: true,
  surface: 'relay',
  auth: 'required',
  resource: (i) => ({ type: 'auction', id: i.auctionId }),
  handler(ctx, input) {
    if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
    if (ctx.actor.kind !== 'system') return err(appError('FORBIDDEN'));
    return freezeAuction(ctx, input);
  },
});

// ------------------------------------------------------------------ Queries (3)

export const getPublicAuctionQuery = defineQuery({
  name: 'auctions.auction.get_public',
  module: RESERVE_MODULE_ID,
  capability: CAP_AUCTION_READ_PUBLIC,
  input: getPublicAuctionInput,
  output: getPublicAuctionOutput,
  surface: 'both',
  auth: 'public',
  handler(ctx: QueryContext, input) {
    const row = ctx.tx.repo(auctionRepo).get(input.auctionId);
    if (!row) return err(appError('NOT_FOUND'));
    const d = row.data;
    const hostDir = ctx.ports[RESERVE_PORTS.hostDirectory] as HostDirectoryPort | undefined;
    const hostInfo = hostDir?.getSelectedHost(d.hostRelayId);
    return ok({
      auction: toPublicProjection(d),
      softCloseRulesVersion: d.softCloseRulesVersion,
      ...(d.listingCid ? { listingCid: d.listingCid } : {}),
      listingEditedAfterBids: d.listingCidHistory.length > 0 && d.bidCount > 0,
      host: {
        relayId: d.hostRelayId,
        name: hostInfo?.name ?? d.hostRelayId,
        ...(hostInfo?.policyUrl ? { policyUrl: hostInfo.policyUrl } : {}),
      },
      hostTime: ctx.clock.iso(),
    });
  },
});

export const listMineAuctionsQuery = defineQuery({
  name: 'auctions.auction.list_mine',
  module: RESERVE_MODULE_ID,
  capability: CAP_AUCTION_READ_OWN,
  input: listMineAuctionsInput,
  output: listMineAuctionsOutput,
  surface: 'vault',
  auth: 'required',
  handler(ctx: QueryContext, input) {
    if (ctx.actor.kind === 'anonymous' || !ctx.actor.id) return err(appError('UNAUTHENTICATED'));
    const page = ctx.tx.repo(auctionRepo).query({
      where: {
        seller: ctx.actor.id,
        ...(input.status ? { status: input.status } : {}),
      },
      ...(input.cursor ? { cursor: input.cursor } : {}),
      limit: input.limit ?? 50,
    });
    if (!page.ok) return page;
    return ok({
      items: page.value.items.map((r) => ({ ...r.data, revision: r.revision })),
      ...(page.value.nextCursor ? { nextCursor: page.value.nextCursor } : {}),
    });
  },
});

export const editLockQuery = defineQuery({
  name: 'auctions.auction.edit_lock',
  module: RESERVE_MODULE_ID,
  capability: CAP_AUCTION_READ_OWN,
  input: editLockInput,
  output: editLockOutput,
  surface: 'vault',
  auth: 'required',
  handler(ctx: QueryContext, input) {
    const active = activeListingAuction(ctx.tx, input.listingId);
    return ok(evaluateEditLock(active?.data, ctx.clock.now()));
  },
});

// ------------------------------------------------------------------ Subscribers (5)

function handleListingUnavailable(ctx: ConsumerContext, listingId: string): Result<void, AppError> {
  const active = activeListingAuction(ctx.tx, listingId);
  if (!active) return ok(undefined);
  const d = active.data;
  // Scheduled or open with zero bids -> cancel_pending with listing_unavailable; with bids stays open
  if (d.status !== 'scheduled' && !(d.status === 'open' && d.bidCount === 0)) {
    return ok(undefined);
  }
  const put = ctx.tx.repo(auctionRepo).put(
    d.id,
    { ...d, status: 'cancel_pending', cancelReason: 'listing_unavailable', syncState: { host: 'prepared' } },
    { expectedRevision: active.revision },
  );
  return put.ok ? ok(undefined) : put;
}

export const onListingUnpublishedSubscriber = defineSubscriber({
  name: 'auctions.reserve_listing_unpublished',
  module: RESERVE_MODULE_ID,
  events: [listingUnpublishedView],
  handler(ctx, env) {
    return handleListingUnavailable(ctx, env.payload.listingId);
  },
});

export const onListingExpiredSubscriber = defineSubscriber({
  name: 'auctions.reserve_listing_expired',
  module: RESERVE_MODULE_ID,
  events: [listingExpiredView],
  handler(ctx, env) {
    return handleListingUnavailable(ctx, env.payload.listingId);
  },
});

export const onAuctionClosedReserveSubscriber = defineSubscriber({
  name: 'auctions.reserve_auction_closed',
  module: RESERVE_MODULE_ID,
  events: [auctionClosedReserveView],
  handler(ctx, env) {
    const repo = ctx.tx.repo(auctionRepo);
    const row = repo.get(env.payload.auctionId);
    if (!row || row.data.status === 'closed' || row.data.status === 'cancelled') return ok(undefined);
    const put = repo.put(row.id, { ...row.data, status: 'closed' }, { expectedRevision: row.revision });
    return put.ok ? ok(undefined) : put;
  },
});

export const onBidPlacedReserveSubscriber = defineSubscriber({
  name: 'auctions.reserve_bid_placed',
  module: RESERVE_MODULE_ID,
  events: [bidPlacedReserveView],
  handler(ctx, env) {
    const repo = ctx.tx.repo(auctionRepo);
    const row = repo.get(env.payload.auctionId);
    if (!row) return ok(undefined);
    const d = row.data;
    if (env.payload.seq <= d.lastBidSeq) return ok(undefined);
    const put = repo.put(
      d.id,
      {
        ...d,
        bidCount: Math.max(d.bidCount, env.payload.bidCount),
        lastBidSeq: env.payload.seq,
        currentPrice: env.payload.newPrice,
        reserveMet: env.payload.reserveMet,
        lastKnownAt: env.payload.hostTime,
      },
      { expectedRevision: row.revision },
    );
    return put.ok ? ok(undefined) : put;
  },
});

export const onDeletionCompletedReserveSubscriber = defineSubscriber({
  name: 'auctions.reserve_deletion_completed',
  module: RESERVE_MODULE_ID,
  events: [deletionCompletedReserveView],
  handler(ctx, env) {
    const did = env.payload.did;
    const pseudonym = env.payload.pseudonym ?? `deleted:${env.payload.requestId ?? 'erased'}`;
    if (!did) return ok(undefined);
    const repo = ctx.tx.repo(auctionRepo);
    const page = repo.query({ where: { seller: did }, limit: 500 });
    if (!page.ok) return page;
    for (const row of page.value.items) {
      if (row.data.status === 'draft') {
        const rm = repo.remove(row.id, { expectedRevision: row.revision });
        if (!rm.ok) return rm;
      } else {
        const next: AuctionData = {
          ...row.data,
          sellerId: pseudonym,
          pseudonymized: true,
        };
        delete next.reservePrice;
        delete next.reserveSalt;
        const put = repo.put(row.id, next, { expectedRevision: row.revision });
        if (!put.ok) return put;
      }
    }
    return ok(undefined);
  },
});

export const reserveCommands = [
  createAuctionCommand,
  scheduleAuctionCommand,
  acceptHostingCommand,
  openAuctionCommand,
  cancelAuctionCommand,
  applyCancelCommand,
  receiveAuctionCommand,
  adjustEndCommand,
  markClosedCommand,
  freezeAuctionCommand,
] as const;

export const reserveQueries = [
  getPublicAuctionQuery,
  listMineAuctionsQuery,
  editLockQuery,
] as const;

export const reserveSubscribers = [
  onListingUnpublishedSubscriber,
  onListingExpiredSubscriber,
  onAuctionClosedReserveSubscriber,
  onBidPlacedReserveSubscriber,
  onDeletionCompletedReserveSubscriber,
] as const;

export const reserveDefinitions = [...reserveCommands, ...reserveQueries, ...reserveSubscribers] as const;
