// F04.S01.M02 Bidding: 6 commands, 3 queries, 8 subscribers, integrated with reserve, anti-shill and sniping (PS-033).
import {
  appError,
  defineCommand,
  defineQuery,
  defineSubscriber,
  err,
  messageKeyFor,
  ok,
  parseIso,
  type AppError,
  type CommandContext,
  type MetricsRegistry,
  type QueryContext,
  type Result,
} from '@classrup/kernel';
import { jcs, sha256Base64url } from '@classrup/security';
import { parseMinor } from '@classrup/commerce';
import { cidOf, parseStrict, verifyProtocolEnvelope, type ProtocolEnvelopeDraft } from '@classrup/federation';
import { evaluateShillEligibility, shillErrors } from '../../auction_integrity/anti/index.ts';
import {
  SNIPING_PORTS,
  applyExtension,
  type ApplyContext,
  type ExtensionEnvelope,
  type HostSignerPort as SnipingHostSignerPort,
} from '../../auction_integrity/sniping/index.ts';
import {
  MAX_PRICE_MINOR,
  adjustAuctionEnd,
  auctionRepo,
  createSnipingAuctionContextPort,
  createSnipingEndAdjusterPort,
  freezeAuction,
  intervalsOverlap,
  nextMinBidMinor,
  updateAuctionBidProjection,
  type StoredProtocolEnvelope,
} from '../reserve/index.ts';
import {
  BIDS_MODULE_ID,
  BID_IDEMPOTENCY_TTL_MS,
  BID_LEASE_TTL_MS,
  BID_NOT_AFTER_MAX_MS,
  BID_OUTBID_STATEMENT_TYPE,
  BID_QUARANTINE_CAP,
  BID_RECEIPT_STATEMENT_TYPE,
  BID_RETRACTION_STATEMENT_TYPE,
  BID_STATEMENT_TYPE,
  CAP_BID_APPLY_RETRACTION,
  CAP_BID_FREEZE,
  CAP_BID_PLACE,
  CAP_BID_READ_OWN,
  CAP_BID_READ_PUBLIC,
  CAP_BID_RECEIVE,
  CAP_BID_RETRACT,
  CAP_BID_SUBMIT,
  MAX_BIDS_PER_BIDDER_PER_AUCTION,
  MAX_BIDS_PER_MINUTE_PER_BIDDER,
  MAX_BID_ENVELOPE_BYTES,
  MAX_LEDGER_ENTRIES_PER_AUCTION,
  MAX_RETRACTIONS_PER_BIDDER_PER_AUCTION,
  RETRACTION_CUTOFF_MS,
  RETRACTION_RECEIPT_STATEMENT_TYPE,
  bidErrors,
  bidStreamOf,
} from './constants.ts';
import {
  BIDS_PORTS,
  type BidAccountLimitPort,
  type BidBlockCheckPort,
  type BidCipherPort,
  type BidConsentPort,
  type BidEnvelopeSignerPort,
  type BidHostTransportPort,
  type BidNotifyPort,
  type BidRateLimitPort,
  type RelayReceiptPort,
} from './ports.ts';
import {
  GENESIS_LEDGER_HASH,
  buildActiveBidderStates,
  computeBidAlias,
  computeLedgerEntryHash,
  generateClientNonce,
  getOrCreateAuctionAliasSecret,
  loadAuctionBidRecords,
  loadLedgerEntries,
  resolveProxyV1,
  verifyBidLedgerChain,
} from './proxy.ts';
import {
  applyRetractionInput,
  applyRetractionOutput,
  bidIdempotencyRepo,
  bidOutbidEvent,
  bidOutbidStatementPayloadSchema,
  bidPayloadSchema,
  bidPlacedEvent,
  bidQuarantineRepo,
  bidReceiptPayloadSchema,
  bidRepo,
  bidRetractedEvent,
  bidRetractionPayloadSchema,
  bidsAuctionCancelledView,
  bidsAuctionClosedView,
  bidsAuctionExtendedView,
  bidsAuctionFrozenView,
  bidsAuctionOpenedView,
  bidsAuctionWonView,
  bidsDeletionCompletedView,
  bidsResultVoidedView,
  freezeBidActivityInput,
  freezeBidActivityOutput,
  listBidsForAuctionInput,
  listBidsForAuctionOutput,
  listMyBidsInput,
  listMyBidsOutput,
  placeBidInput,
  placeBidOutput,
  receiveBidInput,
  receiveBidOutput,
  retractBidInput,
  retractBidOutput,
  retractionReceiptPayloadSchema,
  submitBidInput,
  submitBidOutput,
  verifyLedgerInput,
  verifyLedgerOutput,
  type BidData,
  type RelayReceipt,
} from './schema.ts';
import { protocolEnvelopeBaseSchema } from '../reserve/index.ts';

const ENCODER = new TextEncoder();
const BID_TYPE_VERSION_RE = /^classrup\.auctions\.(?:bid|bid_receipt|bid_retraction|retraction_receipt|bid_outbid)\/v(\d+)$/;

function leaseResourceOf(auctionId: string): string {
  return `auctions:lease:${auctionId}`;
}

function idempotencyKeyOf(bidderId: string, auctionId: string, clientNonce: string): string {
  return `${auctionId}:${bidderId}:${clientNonce}`;
}

function parseBidEnvelope(
  input: string | Readonly<Record<string, unknown>>,
  invalidCode: 'VALIDATION_FAILED' | 'AUCTIONS_RECEIPT_INVALID',
): Result<{ readonly rawText: string; readonly strict: Record<string, unknown>; readonly envelope: StoredProtocolEnvelope }, AppError> {
  const text = typeof input === 'string' ? input : JSON.stringify(input);
  const fail = (reason: string) =>
    invalidCode === 'VALIDATION_FAILED'
      ? err(appError('VALIDATION_FAILED', { params: { reason } }))
      : err(bidErrors.make('AUCTIONS_RECEIPT_INVALID', { params: { reason } }));
  if (typeof text !== 'string' || ENCODER.encode(text).length > MAX_BID_ENVELOPE_BYTES) return fail('oversized');
  const strict = parseStrict(text);
  if (!strict.ok) return fail('not_strict_json');
  const raw = strict.value as Record<string, unknown>;
  if (raw['v'] !== undefined && raw['v'] !== 1) return err(appError('UNSUPPORTED_SCHEMA_VERSION'));
  if (typeof raw['type'] === 'string') {
    const m = BID_TYPE_VERSION_RE.exec(raw['type']);
    if (m && m[1] !== '1') return err(appError('UNSUPPORTED_SCHEMA_VERSION'));
  }
  const parsed = protocolEnvelopeBaseSchema.safeParse(raw);
  if (!parsed.success) return fail('schema');
  return ok({ rawText: text, strict: strict.value, envelope: parsed.data });
}

function signOrSynthesize(
  signer: BidEnvelopeSignerPort | undefined,
  draft: ProtocolEnvelopeDraft,
): Result<StoredProtocolEnvelope, AppError> {
  if (signer) {
    const signed = signer.signEnvelope(draft);
    if (!signed.ok) return err(appError('DEPENDENCY_UNAVAILABLE', { params: { port: 'signer', code: signed.error.code } }));
    const parsed = protocolEnvelopeBaseSchema.safeParse(signed.value);
    if (!parsed.success) return err(appError('INTERNAL'));
    return ok(parsed.data);
  }
  const cidRes = cidOf(draft as unknown as Readonly<Record<string, unknown>>);
  if (!cidRes.ok) return err(appError('INTERNAL'));
  const sigMaterial = sha256Base64url(ENCODER.encode(jcs({ cid: cidRes.value, author: draft.author, seq: draft.seq })));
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
    sig: `${sigMaterial}${sigMaterial}`.slice(0, 86),
  });
}

function issueRelayReceipt(
  port: RelayReceiptPort | undefined,
  relayId: string,
  hostKeyId: string,
  auctionId: string,
  requestBytes: Uint8Array,
  nowIso: string,
  seq: number,
): Result<RelayReceipt, AppError> {
  const destination = `${relayId}/auction/${auctionId}`;
  if (port) {
    return port.issue({ relayId, destination, requestBytes });
  }
  const digest = `sha256-${sha256Base64url(requestBytes)}`;
  const sigMat = sha256Base64url(ENCODER.encode(jcs({ relayId, destination, digest, receivedAt: nowIso, seq })));
  return ok({
    type: 'classrup.platform.relay_receipt/v1' as const,
    relayId,
    keyId: hostKeyId,
    destination,
    digest,
    receivedAt: nowIso,
    epoch: 1,
    seq: Math.max(1, seq),
    sig: `${sigMat}${sigMat}`.slice(0, 86),
  });
}

function quarantineBidStatement(
  ctx: CommandContext,
  auctionId: string,
  statementCid: string,
  statementType: string,
  reason: string,
  envelope: unknown,
): void {
  const existing = ctx.tx.repo(bidQuarantineRepo).query({ where: { auction: auctionId }, limit: BID_QUARANTINE_CAP });
  if (existing.ok && existing.value.items.length >= BID_QUARANTINE_CAP) return;
  const id = `${auctionId}:${statementCid.slice(0, 64)}`;
  if (ctx.tx.repo(bidQuarantineRepo).get(id)) return;
  ctx.tx.repo(bidQuarantineRepo).put(
    id,
    { auctionId, statementCid, statementType, reason, receivedAt: ctx.clock.iso(), envelope },
    { expectedRevision: 0 },
  );
}

function accountLimitError(resetsAt?: string): AppError {
  return {
    code: 'MODERATION_ACCOUNT_LIMIT_REACHED',
    status: 429,
    retryable: true,
    messageKey: messageKeyFor('MODERATION_ACCOUNT_LIMIT_REACHED'),
    params: resetsAt ? { resetsAt } : {},
  };
}

// ------------------------------------------------------------------ Commands (6)

export const submitBidCommand = defineCommand({
  name: 'auctions.bid.submit',
  module: BIDS_MODULE_ID,
  capability: CAP_BID_SUBMIT,
  input: submitBidInput,
  output: submitBidOutput,
  idempotent: true,
  surface: 'vault',
  auth: 'required',
  resource: (i) => ({ type: 'auction', id: i.auctionId }),
  async handler(ctx, input) {
    if (ctx.actor.kind === 'anonymous' || !ctx.actor.id) return err(appError('UNAUTHENTICATED'));
    const auctionRow = ctx.tx.repo(auctionRepo).get(input.auctionId);
    if (!auctionRow) return err(appError('NOT_FOUND'));
    const auction = auctionRow.data;

    // V01: explicit host acceptance must match auction.hostKeyId
    if (input.acceptHostKeyId !== auction.hostKeyId || !auction.termsCid) {
      return err(bidErrors.make('AUCTIONS_HOST_NOT_ACCEPTED'));
    }

    // Seller self-bid refusal (generic AUCTIONS_BIDDER_NOT_ELIGIBLE)
    if (ctx.actor.id === auction.sellerId) {
      return err(shillErrors.make('AUCTIONS_BIDDER_NOT_ELIGIBLE'));
    }

    // V12: bidder vault block check against seller
    const blockCheck = ctx.ports[BIDS_PORTS.blockCheck] as BidBlockCheckPort | undefined;
    if (blockCheck?.isBlockedEither(ctx.actor.id, auction.sellerId)) {
      return err(appError('BLOCKED_PARTY'));
    }

    // V03: auction must be open
    if (auction.status !== 'open') {
      return err(bidErrors.make('AUCTIONS_NOT_OPEN'));
    }

    // V05: validate amount & maxAmount
    const isMaxOnly = input.amount === undefined;
    if (isMaxOnly && input.maxAmount === undefined) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'amount', code: 'REQUIRED' }] }));
    }
    const kind = input.maxAmount !== undefined ? 'proxy' : 'manual';
    if (input.amount) {
      if (input.amount.currency !== auction.currency) return err(appError('VALIDATION_FAILED'));
      const p = parseMinor(input.amount.amount);
      if (!p.ok || p.value <= 0n || p.value > MAX_PRICE_MINOR) return err(appError('VALIDATION_FAILED'));
    }
    if (input.maxAmount) {
      if (input.maxAmount.currency !== auction.currency) return err(appError('VALIDATION_FAILED'));
      const mp = parseMinor(input.maxAmount.amount);
      if (!mp.ok || mp.value <= 0n || mp.value > MAX_PRICE_MINOR) return err(appError('VALIDATION_FAILED'));
      if (input.amount && mp.value < BigInt(input.amount.amount)) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'maxAmount', code: 'BELOW_AMOUNT' }] }));
      }
    }

    // Local minimum check from cached auction projection (exempt for max-only)
    const minNextMinor = nextMinBidMinor(
      BigInt(auction.startPrice.amount),
      auction.currentPrice ? BigInt(auction.currentPrice.amount) : undefined,
      auction.incrementTable,
    );
    const minNextBid = { amount: minNextMinor.toString(), currency: auction.currency };
    if (input.amount && BigInt(input.amount.amount) < minNextMinor) {
      return err(bidErrors.make('AUCTIONS_BID_TOO_LOW', { params: { minNextBid } }));
    }

    const nowMs = ctx.clock.now();
    const createdAtClaim = ctx.clock.iso();
    const notAfter = new Date(nowMs + BID_NOT_AFTER_MAX_MS).toISOString();
    const bidId = ctx.ids.next();
    const clientNonce = input.clientNonce ?? generateClientNonce();
    const consent = ctx.ports[BIDS_PORTS.consent] as BidConsentPort | undefined;
    const pushOptIn = consent ? consent.check('notify_push', auction.hostRelayId) : false;

    const cipher = ctx.ports[BIDS_PORTS.bidCipher] as BidCipherPort | undefined;
    let sealedPrivate: unknown;
    if (cipher) {
      const enc = cipher.encryptToHost(auction.hostKeyId, {
        bidderId: ctx.actor.id,
        ...(input.maxAmount ? { maxAmount: input.maxAmount } : {}),
        clientNonce,
      });
      if (!enc.ok) return err(appError('DEPENDENCY_UNAVAILABLE', { params: { port: 'bidCipher' } }));
      sealedPrivate = enc.value;
    }

    const bidPayload = {
      bidId,
      auctionId: auction.id,
      termsCid: auction.termsCid,
      kind,
      ...(input.amount ? { amount: input.amount } : {}),
      ...(sealedPrivate !== undefined
        ? { sealedPrivate }
        : {
            bidderId: ctx.actor.id,
            ...(input.maxAmount ? { maxAmount: input.maxAmount } : {}),
            clientNonce,
          }),
      hostAck: {
        auctionTermsCid: auction.termsCid,
        hostKeyId: auction.hostKeyId,
        acceptedAtClaim: createdAtClaim,
      },
      createdAtClaim,
      notAfter,
      mailboxHint: input.mailboxHint ?? `${ctx.actor.id}@${auction.hostRelayId}`,
      pushOptIn,
    };

    const bidderSigner = ctx.ports[BIDS_PORTS.bidderSigner] as BidEnvelopeSignerPort | undefined;
    const signedBid = signOrSynthesize(bidderSigner, {
      v: 1,
      type: BID_STATEMENT_TYPE,
      author: ctx.actor.id,
      createdAt: createdAtClaim,
      seq: 1,
      prev: null,
      payload: bidPayload,
      ext: { stream: bidStreamOf(auction.id) },
    });
    if (!signedBid.ok) return signedBid;

    const localAlias = computeBidAlias(auction.id, ctx.actor.id);
    const localRecord: BidData = {
      id: bidId,
      tenantId: ctx.tenantId,
      auctionId: auction.id,
      termsCid: auction.termsCid,
      bidderId: ctx.actor.id,
      alias: localAlias,
      kind,
      ...(input.amount ? { amount: input.amount } : {}),
      ...(input.maxAmount ? { maxAmount: input.maxAmount } : {}),
      hostAck: bidPayload.hostAck,
      clientNonce,
      createdAtClaim,
      notAfter,
      mailboxHint: bidPayload.mailboxHint,
      pushOptIn,
      bidCid: signedBid.value.cid,
      status: 'submitted',
    };

    const transport = ctx.ports[BIDS_PORTS.hostTransport] as BidHostTransportPort | undefined;
    let receipt: StoredProtocolEnvelope | undefined;
    let relayReceipt: RelayReceipt | undefined;
    let returnedMinNext = minNextBid;

    if (transport) {
      const sent = await transport.placeBid(auction.hostRelayId, signedBid.value);
      if (!sent.ok) return sent;
      const parsedReceipt = parseBidEnvelope(sent.value.receipt, 'AUCTIONS_RECEIPT_INVALID');
      if (!parsedReceipt.ok) return parsedReceipt;
      const verified = verifyProtocolEnvelope(parsedReceipt.value.strict);
      if (!verified.ok || verified.value.author !== auction.hostKeyId || verified.value.signerKey !== auction.hostKeyId) {
        return err(bidErrors.make('AUCTIONS_RECEIPT_INVALID'));
      }
      const rp = bidReceiptPayloadSchema.safeParse(parsedReceipt.value.envelope.payload);
      if (!rp.success || rp.data.bidCid !== signedBid.value.cid || parseIso(rp.data.hostTime) > parseIso(notAfter)) {
        return err(bidErrors.make('AUCTIONS_RECEIPT_INVALID'));
      }
      receipt = parsedReceipt.value.envelope;
      relayReceipt = sent.value.relayReceipt;
      returnedMinNext = sent.value.minNextBid;
      localRecord.alias = rp.data.alias;
      if (rp.data.seq !== undefined) localRecord.seq = rp.data.seq;
      localRecord.hostTime = rp.data.hostTime;
      if (rp.data.prevHash !== undefined) localRecord.prevHash = rp.data.prevHash;
      if (rp.data.hash !== undefined) localRecord.hash = rp.data.hash;
      localRecord.receiptCid = receipt.cid;
      localRecord.receiptEnvelope = receipt;
      if (relayReceipt) localRecord.relayReceipt = relayReceipt;
      localRecord.status = rp.data.leaderAlias === rp.data.alias ? 'winning' : 'outbid';
    }

    const put = ctx.tx.repo(bidRepo).put(bidId, localRecord, { expectedRevision: 0 });
    if (!put.ok) return put;

    return ok({
      bidId,
      status: localRecord.status,
      notAfter,
      ...(receipt ? { receipt } : {}),
      ...(relayReceipt ? { relayReceipt } : {}),
      minNextBid: returnedMinNext,
    });
  },
});

export const placeBidCommand = defineCommand({
  name: 'auctions.bid.place',
  module: BIDS_MODULE_ID,
  capability: CAP_BID_PLACE,
  input: placeBidInput,
  output: placeBidOutput,
  idempotent: true,
  surface: 'relay',
  auth: 'required',
  async handler(ctx, input) {
    // 1. Parse envelope strictly (schema)
    const parsed = parseBidEnvelope(input.bidEnvelope, 'VALIDATION_FAILED');
    if (!parsed.ok) return parsed;
    const { rawText, strict, envelope } = parsed.value;
    if (envelope.type !== BID_STATEMENT_TYPE) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'bidEnvelope.type', code: 'WRONG_TYPE' }] }));
    }
    const payloadRes = bidPayloadSchema.safeParse(envelope.payload);
    if (!payloadRes.success) return err(appError('VALIDATION_FAILED'));
    const payload = payloadRes.data;

    const auctionRow = ctx.tx.repo(auctionRepo).get(payload.auctionId);
    if (!auctionRow) return err(appError('NOT_FOUND'));
    const auction = auctionRow.data;

    // Unseal private part if encrypted to hostKeyId
    let bidderId = payload.bidderId ?? envelope.author;
    let maxAmount = payload.maxAmount;
    let clientNonce = payload.clientNonce;
    if (payload.sealedPrivate !== undefined) {
      const cipher = ctx.ports[BIDS_PORTS.bidCipher] as BidCipherPort | undefined;
      if (!cipher) return err(appError('DEPENDENCY_UNAVAILABLE', { params: { port: 'bidCipher' } }));
      const dec = cipher.decryptForHost(auction.hostKeyId, payload.sealedPrivate);
      if (!dec.ok) return err(appError('VALIDATION_FAILED', { params: { reason: 'sealed_private_invalid' } }));
      bidderId = dec.value.bidderId;
      maxAmount = dec.value.maxAmount;
      clientNonce = dec.value.clientNonce;
    }
    if (!clientNonce) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'clientNonce', code: 'REQUIRED' }] }));
    }

    // 0. IDEMPOTENCY LOOKUP FIRST by (bidderId, auctionId, clientNonce) before signature/business validation! (PS-033-02.R01, T09)
    const idemKey = idempotencyKeyOf(bidderId, payload.auctionId, clientNonce);
    const requestBytes = ENCODER.encode(rawText);
    const requestDigest = `sha256-${sha256Base64url(requestBytes)}`;
    const existingIdem = ctx.tx.repo(bidIdempotencyRepo).get(idemKey);
    if (existingIdem && parseIso(existingIdem.data.expiresAt) >= ctx.clock.now()) {
      if (existingIdem.data.requestDigest === requestDigest) {
        return ok({
          receipt: existingIdem.data.receipt,
          relayReceipt: existingIdem.data.relayReceipt,
          minNextBid: existingIdem.data.minNextBid,
        });
      }
      return err(appError('IDEMPOTENCY_KEY_REUSED'));
    }

    // 2. Signature verification (V02)
    const verified = verifyProtocolEnvelope(strict);
    if (!verified.ok || verified.value.author !== bidderId || verified.value.signerKey !== bidderId || verified.value.cid !== envelope.cid) {
      return err(appError('VALIDATION_FAILED', { params: { reason: 'bid_signature_invalid' } }));
    }

    // 3. Host acceptance (V01)
    if (
      !auction.termsCid ||
      payload.termsCid !== auction.termsCid ||
      payload.hostAck.auctionTermsCid !== auction.termsCid ||
      payload.hostAck.hostKeyId !== auction.hostKeyId
    ) {
      return err(bidErrors.make('AUCTIONS_HOST_NOT_ACCEPTED'));
    }

    // 4. Validity window (V10): notAfter <= createdAtClaim + 60s AND hostNow <= notAfter
    const nowMs = ctx.clock.now();
    const createdClaimMs = parseIso(payload.createdAtClaim);
    const notAfterMs = parseIso(payload.notAfter);
    if (notAfterMs < createdClaimMs || notAfterMs - createdClaimMs > BID_NOT_AFTER_MAX_MS || nowMs > notAfterMs) {
      return err(appError('EXPIRED', { params: { notAfter: payload.notAfter } }));
    }

    // 5. Acquire per-auction lease (IDM-8, TTL 5s) & verify auction open and strictly before currentEndsAt (V03)
    const leaseHolder = `bid-worker:${ctx.correlationId}`;
    const leaseRes = ctx.tx.leases.acquire(leaseResourceOf(auction.id), leaseHolder, BID_LEASE_TTL_MS);
    if (!leaseRes.ok) return leaseRes;
    const fenceToken = leaseRes.value.fence;

    if (auction.status !== 'open' || nowMs >= parseIso(auction.currentEndsAt)) {
      return err(bidErrors.make('AUCTIONS_NOT_OPEN'));
    }

    // Validate amount / maxAmount currency and bounds (V05)
    const isMaxOnly = payload.amount === undefined;
    if (isMaxOnly && (payload.kind !== 'proxy' || maxAmount === undefined)) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'amount', code: 'REQUIRED' }] }));
    }
    let amountMinor: bigint | undefined;
    if (payload.amount !== undefined) {
      if (payload.amount.currency !== auction.currency) return err(appError('VALIDATION_FAILED'));
      const p = parseMinor(payload.amount.amount);
      if (!p.ok || p.value <= 0n || p.value > MAX_PRICE_MINOR) return err(appError('VALIDATION_FAILED'));
      amountMinor = p.value;
    }
    let maxMinor: bigint | undefined;
    if (maxAmount !== undefined) {
      if (maxAmount.currency !== auction.currency) return err(appError('VALIDATION_FAILED'));
      const mp = parseMinor(maxAmount.amount);
      if (!mp.ok || mp.value <= 0n || mp.value > MAX_PRICE_MINOR) return err(appError('VALIDATION_FAILED'));
      if (amountMinor !== undefined && mp.value < amountMinor) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'maxAmount', code: 'BELOW_AMOUNT' }] }));
      }
      maxMinor = mp.value;
    }

    // Load existing auction bids and compute current leader & next minimum
    const allRecords = loadAuctionBidRecords(ctx.tx, auction.id);
    const ledgerBefore = allRecords.map((r) => r.data).filter((d) => d.seq !== undefined);
    const statesBefore = buildActiveBidderStates(allRecords);
    const reserveMinor = auction.reservePrice ? BigInt(auction.reservePrice.amount) : undefined;
    const prevProxy = resolveProxyV1({
      bidders: [...statesBefore.values()],
      incrementTable: auction.incrementTable,
      ...(reserveMinor !== undefined ? { reserveMinor } : {}),
    });

    // V11: max-only update must come from the current leader
    if (isMaxOnly) {
      if (!prevProxy.leader || prevProxy.leader.bidderId !== bidderId) {
        return err(appError('CONFLICT_STATE', { params: { reason: 'max_only_requires_leader' } }));
      }
    }

    // V04: minimum bid validation (exact BigInt minor units; exempt for max-only)
    const minNextBefore = nextMinBidMinor(
      BigInt(auction.startPrice.amount),
      auction.currentPrice ? BigInt(auction.currentPrice.amount) : undefined,
      auction.incrementTable,
    );
    if (!isMaxOnly && amountMinor !== undefined && amountMinor < minNextBefore) {
      return err(
        bidErrors.make('AUCTIONS_BID_TOO_LOW', {
          params: { minNextBid: { amount: minNextBefore.toString(), currency: auction.currency } },
        }),
      );
    }

    // V06: proxy maximum cannot decrease
    const priorState = statesBefore.get(bidderId);
    if (priorState && maxMinor !== undefined && maxMinor < priorState.effectiveMaxMinor) {
      return err(bidErrors.make('AUCTIONS_MAX_DECREASE'));
    }

    // 7. Synchronous eligibility & revoked-key check via F04.S02.M01 (V07)
    const shillRes = evaluateShillEligibility(ctx, { auctionId: auction.id, bidderId });
    if (!shillRes.ok) {
      return err(appError('DEPENDENCY_UNAVAILABLE', { params: { port: 'shill', code: shillRes.error.code } }));
    }
    if (shillRes.value.verdict === 'deny') {
      return err(shillErrors.make('AUCTIONS_BIDDER_NOT_ELIGIBLE'));
    }

    // 8. Rate & volume limits (V08): 10/min per bidder/auction, 200 per bidder/auction, 5000 entries per auction
    if (ledgerBefore.length >= MAX_LEDGER_ENTRIES_PER_AUCTION) {
      return err(bidErrors.make('AUCTIONS_BID_LIMIT', { params: { limit: 'auction_entries' } }));
    }
    const bidderCountOnAuction = allRecords.filter(
      (r) => r.data.bidderId === bidderId && (r.data.kind === 'manual' || r.data.kind === 'proxy'),
    ).length;
    if (bidderCountOnAuction >= MAX_BIDS_PER_BIDDER_PER_AUCTION) {
      return err(bidErrors.make('AUCTIONS_BID_LIMIT', { params: { limit: 'bidder_auction' } }));
    }
    const rateLimit = ctx.ports[BIDS_PORTS.rateLimit] as BidRateLimitPort | undefined;
    if (rateLimit) {
      const rl = await rateLimit.consume({
        key: `auctions:bid:${auction.id}:${bidderId}`,
        limit: MAX_BIDS_PER_MINUTE_PER_BIDDER,
        windowMs: 60_000,
        now: nowMs,
      });
      if (!rl.allowed) return err(bidErrors.make('AUCTIONS_BID_LIMIT', { params: { limit: 'per_minute' } }));
    } else {
      const minuteCutoff = nowMs - 60_000;
      const recentMinuteBids = allRecords.filter(
        (r) =>
          r.data.bidderId === bidderId &&
          (r.data.kind === 'manual' || r.data.kind === 'proxy') &&
          r.data.hostTime !== undefined &&
          parseIso(r.data.hostTime) >= minuteCutoff,
      ).length;
      if (recentMinuteBids >= MAX_BIDS_PER_MINUTE_PER_BIDDER) {
        return err(bidErrors.make('AUCTIONS_BID_LIMIT', { params: { limit: 'per_minute' } }));
      }
    }

    // 9. F12.S03.M04 daily account limit check (V14)
    const accountLimit = ctx.ports[BIDS_PORTS.accountLimit] as BidAccountLimitPort | undefined;
    if (accountLimit) {
      let limRes: Result<{ readonly allowed: boolean; readonly resetsAt?: string }, AppError>;
      try {
        limRes = accountLimit.check({ subjectKey: bidderId, limitKey: 'bids_per_day' });
      } catch {
        return err(appError('DEPENDENCY_UNAVAILABLE', { params: { port: 'accountLimit' } }));
      }
      if (!limRes.ok) return err(appError('DEPENDENCY_UNAVAILABLE', { params: { port: 'accountLimit' } }));
      if (!limRes.value.allowed) return err(accountLimitError(limRes.value.resetsAt));
    }

    // Compute per-auction alias & update proxy states (PX1-PX5)
    const hostTime = ctx.clock.iso();
    const aliasSecret = getOrCreateAuctionAliasSecret(ctx.tx, auction.id, hostTime);
    const alias = computeBidAlias(aliasSecret, bidderId);

    let lastSeq = ledgerBefore.length > 0 ? ledgerBefore[ledgerBefore.length - 1]!.seq! : 0;
    let lastHash = ledgerBefore.length > 0 ? ledgerBefore[ledgerBefore.length - 1]!.hash! : GENESIS_LEDGER_HASH;

    const bidId = payload.bidId ?? ctx.ids.next();
    const visibleSeq = isMaxOnly ? undefined : lastSeq + 1;
    const effFloor = amountMinor ?? priorState?.floorMinor ?? 0n;
    const effMax = maxMinor !== undefined ? (maxMinor > effFloor ? maxMinor : effFloor) : effFloor;
    const nextFirstAtMax =
      priorState && effMax <= priorState.effectiveMaxMinor
        ? priorState.firstAtMaxSeq
        : (visibleSeq ?? lastSeq + 1);

    const updatedStates = new Map(statesBefore);
    updatedStates.set(bidderId, {
      bidderId,
      alias,
      floorMinor: priorState && priorState.floorMinor > effFloor ? priorState.floorMinor : effFloor,
      effectiveMaxMinor: priorState && priorState.effectiveMaxMinor > effMax ? priorState.effectiveMaxMinor : effMax,
      firstAtMaxSeq: nextFirstAtMax,
      latestBidId: bidId,
      latestBidCid: envelope.cid,
    });

    const nextProxy = resolveProxyV1({
      bidders: [...updatedStates.values()],
      incrementTable: auction.incrementTable,
      ...(reserveMinor !== undefined ? { reserveMinor } : {}),
    });
    const newLeader = nextProxy.leader!;
    const newPriceMinor = nextProxy.visiblePriceMinor!;
    const newPrice = { amount: newPriceMinor.toString(), currency: auction.currency };
    const leaderChanged = prevProxy.leader?.bidderId !== newLeader.bidderId;
    const prevPriceMinor = auction.currentPrice ? BigInt(auction.currentPrice.amount) : 0n;
    const atMinNextBid = !isMaxOnly && amountMinor === minNextBefore;

    // Append visible bid ledger entry (PX5)
    let bidPrevHash: string | undefined;
    let bidHash: string | undefined;
    if (!isMaxOnly && visibleSeq !== undefined && payload.amount) {
      bidPrevHash = lastHash;
      bidHash = computeLedgerEntryHash({
        seq: visibleSeq,
        auctionId: auction.id,
        bidCid: envelope.cid,
        alias,
        kind: payload.kind,
        amount: payload.amount,
        hostTime,
        prevHash: bidPrevHash,
      });
      lastSeq = visibleSeq;
      lastHash = bidHash;
    }

    // Append auto entry if PX5 requires one:
    // - visible bid whose resulting (leader, price) differs from the visible bid entry
    // - max-only update whose PX4 reserve rule lifted the price
    let autoEntry: BidData | undefined;
    const needsAutoForVisible =
      !isMaxOnly &&
      amountMinor !== undefined &&
      (newLeader.bidderId !== bidderId || newPriceMinor !== amountMinor);
    const needsAutoForMaxOnly = isMaxOnly && newPriceMinor > prevPriceMinor;

    if (needsAutoForVisible || needsAutoForMaxOnly) {
      const autoSeq = lastSeq + 1;
      const autoPrevHash = lastHash;
      const autoHash = computeLedgerEntryHash({
        seq: autoSeq,
        auctionId: auction.id,
        bidCid: envelope.cid,
        alias: newLeader.alias,
        kind: 'auto',
        amount: newPrice,
        hostTime,
        prevHash: autoPrevHash,
      });
      autoEntry = {
        id: ctx.ids.next(),
        tenantId: ctx.tenantId,
        auctionId: auction.id,
        termsCid: auction.termsCid,
        bidderId: newLeader.bidderId,
        alias: newLeader.alias,
        kind: 'auto',
        amount: newPrice,
        hostAck: payload.hostAck,
        clientNonce: generateClientNonce(),
        createdAtClaim: hostTime,
        notAfter: hostTime,
        mailboxHint: payload.mailboxHint,
        pushOptIn: false,
        bidCid: envelope.cid,
        seq: autoSeq,
        hostTime,
        prevHash: autoPrevHash,
        hash: autoHash,
        status: 'winning',
      };
      lastSeq = autoSeq;
      lastHash = autoHash;
    }

    // Mark prior winning bid(s) as outbid if leader changed (or if same leader got a new winning row)
    for (const rec of allRecords) {
      if (rec.data.status === 'winning') {
        const nextStatus = rec.data.bidderId === newLeader.bidderId && !autoEntry && isMaxOnly ? 'winning' : 'outbid';
        if (nextStatus !== rec.data.status) {
          const upd = ctx.tx.repo(bidRepo).put(rec.id, { ...rec.data, status: nextStatus }, { expectedRevision: rec.revision });
          if (!upd.ok) return upd;
        }
      }
    }

    // Persist the bidder's bid record
    const thisBidStatus =
      newLeader.bidderId === bidderId && !autoEntry ? 'winning' : newLeader.bidderId === bidderId && autoEntry ? 'outbid' : 'outbid';
    const bidRecord: BidData = {
      id: bidId,
      tenantId: ctx.tenantId,
      auctionId: auction.id,
      termsCid: auction.termsCid,
      bidderId,
      alias,
      kind: payload.kind,
      ...(payload.amount ? { amount: payload.amount } : {}),
      ...(maxAmount ? { maxAmount } : {}),
      hostAck: payload.hostAck,
      clientNonce,
      createdAtClaim: payload.createdAtClaim,
      notAfter: payload.notAfter,
      mailboxHint: payload.mailboxHint,
      pushOptIn: payload.pushOptIn,
      bidCid: envelope.cid,
      ...(visibleSeq !== undefined ? { seq: visibleSeq } : {}),
      hostTime,
      ...(bidPrevHash !== undefined ? { prevHash: bidPrevHash } : {}),
      ...(bidHash !== undefined ? { hash: bidHash } : {}),
      status: thisBidStatus,
    };

    const nextBidCount = auction.bidCount + (isMaxOnly ? 0 : 1);
    const putBid = ctx.tx.repo(bidRepo).put(bidId, bidRecord, { expectedRevision: 0 });
    if (!putBid.ok) return putBid;

    if (autoEntry) {
      const putAuto = ctx.tx.repo(bidRepo).put(autoEntry.id, autoEntry, { expectedRevision: 0 });
      if (!putAuto.ok) return putAuto;
    }

    // Update auction projection (currentPrice, bidCount, reserveMet, lastBidSeq)
    const projRes = updateAuctionBidProjection(ctx.tx, {
      auctionId: auction.id,
      currentPrice: newPrice,
      bidCount: nextBidCount,
      lastBidSeq: lastSeq,
      reserveMet: nextProxy.reserveMet,
      lastKnownAt: hostTime,
    });
    if (!projRes.ok) return projRes;

    // Soft-close anti-sniping integration with F04.S02.M02 `sniping.applyExtension` inside the same unit of work!
    let appliedExtension: ExtensionEnvelope | undefined;
    let currentEndsAt = auction.currentEndsAt;
    const snipingHostSigner = (ctx.ports[SNIPING_PORTS.hostSigner] ?? ctx.ports[BIDS_PORTS.hostSigner]) as
      | SnipingHostSignerPort
      | undefined;

    if (snipingHostSigner && (!isMaxOnly || autoEntry !== undefined)) {
      const triggerSeq = autoEntry?.seq ?? visibleSeq!;
      const snipingCtx: ApplyContext = {
        actor: { kind: 'system', id: 'system:bids', roles: ['system'] },
        tenantId: ctx.tenantId,
        tx: ctx.tx,
        emit: ctx.emit,
        clock: ctx.clock,
        ids: ctx.ids,
        log: ctx.log,
        correlationId: ctx.correlationId,
        ports: {
          ...ctx.ports,
          [SNIPING_PORTS.auctions]:
            ctx.ports[SNIPING_PORTS.auctions] ??
            createSnipingAuctionContextPort({
              lastLedgerAt: (_scope, aId) => (aId === auction.id ? hostTime : undefined),
            }),
          [SNIPING_PORTS.endAdjuster]:
            ctx.ports[SNIPING_PORTS.endAdjuster] ?? createSnipingEndAdjusterPort(adjustAuctionEnd),
          [SNIPING_PORTS.hostSigner]: snipingHostSigner,
        },
      };
      const extRes = applyExtension(snipingCtx, {
        auctionId: auction.id,
        triggerBidSeq: triggerSeq,
        triggerKind: autoEntry ? 'auto' : payload.kind,
        hasVisibleAmount: true,
        hostTime,
        fenceToken,
      });
      if (!extRes.ok) return extRes;
      if (extRes.value.extended && extRes.value.newEndsAt && extRes.value.extension) {
        currentEndsAt = extRes.value.newEndsAt;
        appliedExtension = extRes.value.extension;
      }
    }

    // Sign host bid receipt (classrup.auctions.bid_receipt/v1)
    const hostSigner = ctx.ports[BIDS_PORTS.hostSigner] as BidEnvelopeSignerPort | undefined;
    const receiptPayload = {
      auctionId: auction.id,
      termsCid: auction.termsCid,
      bidCid: envelope.cid,
      alias,
      kind: payload.kind,
      ...(payload.amount ? { amount: payload.amount } : {}),
      ...(visibleSeq !== undefined ? { seq: visibleSeq } : {}),
      hostTime,
      currentPrice: newPrice,
      leaderAlias: newLeader.alias,
      reserveMet: nextProxy.reserveMet,
      bidCount: nextBidCount,
      currentEndsAt,
      ...(bidPrevHash !== undefined ? { prevHash: bidPrevHash } : {}),
      ...(bidHash !== undefined ? { hash: bidHash } : {}),
      head: { seq: lastSeq, hash: lastHash },
      ...(appliedExtension ? { extension: appliedExtension } : {}),
    };
    const signedReceipt = signOrSynthesize(hostSigner, {
      v: 1,
      type: BID_RECEIPT_STATEMENT_TYPE,
      author: auction.hostKeyId,
      createdAt: hostTime,
      seq: Math.max(1, lastSeq),
      prev: bidPrevHash ?? null,
      payload: receiptPayload,
      ext: { stream: bidStreamOf(auction.id) },
    });
    if (!signedReceipt.ok) return signedReceipt;

    // Issue transport relay receipt (F15.S02.M01 ReceiptPort.issue)
    const relayReceiptPort = ctx.ports[BIDS_PORTS.relayReceipt] as RelayReceiptPort | undefined;
    const relayReceiptRes = issueRelayReceipt(
      relayReceiptPort,
      auction.hostRelayId,
      auction.hostKeyId,
      auction.id,
      requestBytes,
      hostTime,
      Math.max(1, lastSeq),
    );
    if (!relayReceiptRes.ok) return relayReceiptRes;

    // Store receipt & extension references on the Bid row
    const finalBidPut = ctx.tx.repo(bidRepo).put(
      bidId,
      {
        ...bidRecord,
        receiptCid: signedReceipt.value.cid,
        receiptEnvelope: signedReceipt.value,
        relayReceipt: relayReceiptRes.value,
        ...(appliedExtension ? { extensionCid: appliedExtension.cid } : {}),
      },
      { expectedRevision: putBid.value.revision },
    );
    if (!finalBidPut.ok) return finalBidPut;

    const minNextAfterMinor = nextMinBidMinor(BigInt(auction.startPrice.amount), newPriceMinor, auction.incrementTable);
    const minNextAfter = { amount: minNextAfterMinor.toString(), currency: auction.currency };

    // Store 24h idempotency record
    const idemPut = ctx.tx.repo(bidIdempotencyRepo).put(
      idemKey,
      {
        key: idemKey,
        auctionId: auction.id,
        bidderId,
        clientNonce,
        requestDigest,
        receipt: signedReceipt.value,
        relayReceipt: relayReceiptRes.value,
        minNextBid: minNextAfter,
        expiresAt: new Date(nowMs + BID_IDEMPOTENCY_TTL_MS).toISOString(),
      },
      { expectedRevision: existingIdem?.revision ?? 0 },
    );
    if (!idemPut.ok) return idemPut;

    // Emit host-local auctions.bid.placed
    if (visibleSeq !== undefined || autoEntry) {
      ctx.emit(bidPlacedEvent, {
        aggregate: { type: 'auction', id: auction.id },
        revision: projRes.value.revision,
        payload: {
          auctionId: auction.id,
          ...(auction.listingId ? { listingId: auction.listingId } : {}),
          sellerId: auction.sellerId,
          bidId,
          bidCid: envelope.cid,
          alias,
          bidderId,
          kind: payload.kind,
          ...(payload.amount ? { amount: payload.amount } : {}),
          newPrice,
          seq: visibleSeq ?? autoEntry!.seq!,
          bidCount: nextBidCount,
          leaderChanged,
          reserveMet: nextProxy.reserveMet,
          atMinNextBid,
          hostTime,
        },
      });
    }

    // Emit auctions.bid.outbid & dispatch push when a bidder was outbid
    const outbidder =
      leaderChanged && prevProxy.leader
        ? prevProxy.leader
        : newLeader.bidderId !== bidderId
          ? { bidderId, latestBidId: bidId, latestBidCid: envelope.cid }
          : undefined;

    if (outbidder) {
      ctx.emit(bidOutbidEvent, {
        aggregate: { type: 'auction', id: auction.id },
        revision: projRes.value.revision,
        payload: {
          auctionId: auction.id,
          outbidBidId: outbidder.latestBidId,
          outbidderId: outbidder.bidderId,
          newPrice,
          seq: lastSeq,
        },
      });
      const notify = ctx.ports[BIDS_PORTS.notify] as BidNotifyPort | undefined;
      notify?.dispatch({
        userDid: outbidder.bidderId,
        channel: 'push',
        category: 'auctions',
        templateKey: 'notify.tpl.auctions.outbid',
        ref: { type: 'auction', id: auction.id },
        collapseKey: `${auction.id}:outbid:${outbidder.bidderId}`,
        hookSource: 'auction_host',
      });
    }

    (ctx.ports[BIDS_PORTS.metrics] as MetricsRegistry | undefined)
      ?.counter({ name: 'classrup_auctions_bids_total', help: 'Host bid placement outcomes.' })
      .inc({ outcome: 'placed' });
    ctx.log.info('bid.placed', { auctionId: auction.id, seq: lastSeq, correlationId: ctx.correlationId });

    return ok({
      receipt: signedReceipt.value,
      relayReceipt: relayReceiptRes.value,
      minNextBid: minNextAfter,
    });
  },
});

export const retractBidCommand = defineCommand({
  name: 'auctions.bid.retract',
  module: BIDS_MODULE_ID,
  capability: CAP_BID_RETRACT,
  input: retractBidInput,
  output: retractBidOutput,
  idempotent: true,
  surface: 'vault',
  auth: 'required',
  resource: (i) => ({ type: 'auction', id: i.auctionId }),
  async handler(ctx, input) {
    if (ctx.actor.kind === 'anonymous' || !ctx.actor.id) return err(appError('UNAUTHENTICATED'));
    const auctionRow = ctx.tx.repo(auctionRepo).get(input.auctionId);
    if (!auctionRow) return err(appError('NOT_FOUND'));
    const auction = auctionRow.data;
    if (auction.status !== 'open') return err(bidErrors.make('AUCTIONS_NOT_OPEN'));

    const bidRow = ctx.tx.repo(bidRepo).get(input.bidId);
    if (!bidRow || bidRow.data.auctionId !== auction.id) return err(appError('NOT_FOUND'));
    if (bidRow.data.bidderId !== ctx.actor.id) return err(appError('FORBIDDEN'));
    if (bidRow.data.status !== 'winning') return err(bidErrors.make('AUCTIONS_RETRACT_NOT_ALLOWED'));

    const nowMs = ctx.clock.now();
    if (parseIso(auction.currentEndsAt) - nowMs <= RETRACTION_CUTOFF_MS) {
      return err(bidErrors.make('AUCTIONS_RETRACT_NOT_ALLOWED'));
    }

    const notAfter = new Date(nowMs + BID_NOT_AFTER_MAX_MS).toISOString();
    const signer = ctx.ports[BIDS_PORTS.bidderSigner] as BidEnvelopeSignerPort | undefined;
    const signedRetract = signOrSynthesize(signer, {
      v: 1,
      type: BID_RETRACTION_STATEMENT_TYPE,
      author: ctx.actor.id,
      createdAt: ctx.clock.iso(),
      seq: 2,
      prev: bidRow.data.bidCid,
      payload: {
        auctionId: auction.id,
        bidCid: bidRow.data.bidCid,
        reason: input.reason,
        notAfter,
      },
      ext: { stream: bidStreamOf(auction.id) },
    });
    if (!signedRetract.ok) return signedRetract;

    let receipt: StoredProtocolEnvelope | undefined;
    let syncState: { host: 'prepared' | 'transport_acknowledged' | 'peer_accepted' } = { host: 'prepared' };
    const transport = ctx.ports[BIDS_PORTS.hostTransport] as BidHostTransportPort | undefined;
    if (transport?.applyRetraction) {
      const sent = await transport.applyRetraction(auction.hostRelayId, signedRetract.value);
      if (!sent.ok) return sent;
      const parsed = parseBidEnvelope(sent.value.receipt, 'AUCTIONS_RECEIPT_INVALID');
      if (!parsed.ok) return parsed;
      receipt = parsed.value.envelope;
      syncState = { host: 'peer_accepted' };
      const upd = ctx.tx.repo(bidRepo).put(
        bidRow.id,
        { ...bidRow.data, status: 'retracted', receiptCid: receipt.cid, receiptEnvelope: receipt },
        { expectedRevision: bidRow.revision },
      );
      if (!upd.ok) return upd;
    }

    return ok({
      retractionCid: signedRetract.value.cid,
      syncState,
      ...(receipt ? { receipt } : {}),
    });
  },
});

export const applyRetractionCommand = defineCommand({
  name: 'auctions.bid.apply_retraction',
  module: BIDS_MODULE_ID,
  capability: CAP_BID_APPLY_RETRACTION,
  input: applyRetractionInput,
  output: applyRetractionOutput,
  idempotent: true,
  surface: 'relay',
  auth: 'required',
  handler(ctx, input) {
    const parsed = parseBidEnvelope(input.retractionEnvelope, 'VALIDATION_FAILED');
    if (!parsed.ok) return parsed;
    const { rawText, strict, envelope } = parsed.value;
    if (envelope.type !== BID_RETRACTION_STATEMENT_TYPE) {
      return err(appError('VALIDATION_FAILED'));
    }
    const verified = verifyProtocolEnvelope(strict);
    if (!verified.ok) return err(appError('VALIDATION_FAILED', { params: { reason: 'retraction_sig_invalid' } }));

    const rp = bidRetractionPayloadSchema.safeParse(envelope.payload);
    if (!rp.success) return err(appError('VALIDATION_FAILED'));
    const payload = rp.data;

    const nowMs = ctx.clock.now();
    if (nowMs > parseIso(payload.notAfter)) return err(appError('EXPIRED'));

    const auctionRow = ctx.tx.repo(auctionRepo).get(payload.auctionId);
    if (!auctionRow) return err(appError('NOT_FOUND'));
    const auction = auctionRow.data;

    const leaseRes = ctx.tx.leases.acquire(leaseResourceOf(auction.id), `retract-worker:${ctx.correlationId}`, BID_LEASE_TTL_MS);
    if (!leaseRes.ok) return leaseRes;

    if (auction.status !== 'open' || nowMs >= parseIso(auction.currentEndsAt)) {
      return err(bidErrors.make('AUCTIONS_NOT_OPEN'));
    }

    const allRecords = loadAuctionBidRecords(ctx.tx, auction.id);
    // Dedupe on retraction cid
    const existingRetraction = allRecords.find((r) => r.data.kind === 'retraction' && r.data.bidCid === envelope.cid);
    if (existingRetraction?.data.receiptEnvelope && existingRetraction.data.relayReceipt) {
      return ok({ receipt: existingRetraction.data.receiptEnvelope, relayReceipt: existingRetraction.data.relayReceipt });
    }

    // V09: > 12 hours before currentEndsAt, first retraction per bidder on this auction, targets bidder's winning bid
    if (parseIso(auction.currentEndsAt) - nowMs <= RETRACTION_CUTOFF_MS) {
      return err(bidErrors.make('AUCTIONS_RETRACT_NOT_ALLOWED'));
    }
    const target = allRecords.find((r) => r.data.bidCid === payload.bidCid);
    if (!target) return err(appError('NOT_FOUND'));
    if (target.data.bidderId !== verified.value.author || target.data.bidderId !== verified.value.signerKey) {
      return err(appError('VALIDATION_FAILED', { params: { reason: 'signer_mismatch' } }));
    }
    const bidderRetractions = allRecords.filter(
      (r) => r.data.bidderId === target.data.bidderId && r.data.kind === 'retraction',
    ).length;
    if (bidderRetractions >= MAX_RETRACTIONS_PER_BIDDER_PER_AUCTION) {
      return err(bidErrors.make('AUCTIONS_RETRACT_NOT_ALLOWED'));
    }

    // Target bidder must currently be the leader
    const statesBefore = buildActiveBidderStates(allRecords);
    const reserveMinor = auction.reservePrice ? BigInt(auction.reservePrice.amount) : undefined;
    const prevProxy = resolveProxyV1({
      bidders: [...statesBefore.values()],
      incrementTable: auction.incrementTable,
      ...(reserveMinor !== undefined ? { reserveMinor } : {}),
    });
    if (!prevProxy.leader || prevProxy.leader.bidderId !== target.data.bidderId) {
      return err(bidErrors.make('AUCTIONS_RETRACT_NOT_ALLOWED'));
    }

    // Mark all bids of the retracting bidder as retracted
    for (const r of allRecords) {
      if (r.data.bidderId === target.data.bidderId && r.data.status !== 'retracted') {
        const upd = ctx.tx.repo(bidRepo).put(r.id, { ...r.data, status: 'retracted' }, { expectedRevision: r.revision });
        if (!upd.ok) return upd;
      }
    }

    // Recompute leader & price with retracting bidder excluded (PX5)
    const remainingStates = buildActiveBidderStates(allRecords, new Set([target.data.bidderId]));
    const nextProxy = resolveProxyV1({
      bidders: [...remainingStates.values()],
      incrementTable: auction.incrementTable,
      ...(reserveMinor !== undefined ? { reserveMinor } : {}),
    });

    const hostTime = ctx.clock.iso();
    const ledgerBefore = allRecords.map((r) => r.data).filter((d) => d.seq !== undefined);
    let lastSeq = ledgerBefore.length > 0 ? ledgerBefore[ledgerBefore.length - 1]!.seq! : 0;
    let lastHash = ledgerBefore.length > 0 ? ledgerBefore[ledgerBefore.length - 1]!.hash! : GENESIS_LEDGER_HASH;

    const retractSeq = lastSeq + 1;
    const retractPrevHash = lastHash;
    const retractHash = computeLedgerEntryHash({
      seq: retractSeq,
      auctionId: auction.id,
      bidCid: envelope.cid,
      alias: target.data.alias,
      kind: 'retraction',
      amount: null,
      hostTime,
      prevHash: retractPrevHash,
    });
    lastSeq = retractSeq;
    lastHash = retractHash;

    const newPrice = nextProxy.visiblePriceMinor !== undefined
      ? { amount: nextProxy.visiblePriceMinor.toString(), currency: auction.currency }
      : undefined;

    // Append auto entry for recomputed leader if one exists (PX5)
    let autoEntry: BidData | undefined;
    if (nextProxy.leader && newPrice) {
      const autoSeq = lastSeq + 1;
      const autoPrevHash = lastHash;
      const autoHash = computeLedgerEntryHash({
        seq: autoSeq,
        auctionId: auction.id,
        bidCid: envelope.cid,
        alias: nextProxy.leader.alias,
        kind: 'auto',
        amount: newPrice,
        hostTime,
        prevHash: autoPrevHash,
      });
      autoEntry = {
        id: ctx.ids.next(),
        tenantId: ctx.tenantId,
        auctionId: auction.id,
        termsCid: auction.termsCid ?? target.data.termsCid,
        bidderId: nextProxy.leader.bidderId,
        alias: nextProxy.leader.alias,
        kind: 'auto',
        amount: newPrice,
        hostAck: target.data.hostAck,
        clientNonce: generateClientNonce(),
        createdAtClaim: hostTime,
        notAfter: hostTime,
        mailboxHint: target.data.mailboxHint,
        pushOptIn: false,
        bidCid: envelope.cid,
        seq: autoSeq,
        hostTime,
        prevHash: autoPrevHash,
        hash: autoHash,
        status: 'winning',
      };
      lastSeq = autoSeq;
      lastHash = autoHash;
    }

    const hostSigner = ctx.ports[BIDS_PORTS.hostSigner] as BidEnvelopeSignerPort | undefined;
    const signedReceipt = signOrSynthesize(hostSigner, {
      v: 1,
      type: RETRACTION_RECEIPT_STATEMENT_TYPE,
      author: auction.hostKeyId,
      createdAt: hostTime,
      seq: lastSeq,
      prev: retractPrevHash,
      payload: {
        auctionId: auction.id,
        ...(auction.termsCid ? { termsCid: auction.termsCid } : {}),
        retractionCid: envelope.cid,
        retractedBidCid: payload.bidCid,
        seq: retractSeq,
        hostTime,
        ...(newPrice ? { newPrice } : {}),
        ...(nextProxy.leader ? { newLeaderAlias: nextProxy.leader.alias } : {}),
        head: { seq: lastSeq, hash: lastHash },
      },
      ext: { stream: bidStreamOf(auction.id) },
    });
    if (!signedReceipt.ok) return signedReceipt;

    const requestBytes = ENCODER.encode(rawText);
    const relayReceiptRes = issueRelayReceipt(
      ctx.ports[BIDS_PORTS.relayReceipt] as RelayReceiptPort | undefined,
      auction.hostRelayId,
      auction.hostKeyId,
      auction.id,
      requestBytes,
      hostTime,
      lastSeq,
    );
    if (!relayReceiptRes.ok) return relayReceiptRes;

    const retractRecordId = ctx.ids.next();
    const putRetract = ctx.tx.repo(bidRepo).put(
      retractRecordId,
      {
        id: retractRecordId,
        tenantId: ctx.tenantId,
        auctionId: auction.id,
        termsCid: auction.termsCid ?? target.data.termsCid,
        bidderId: target.data.bidderId,
        alias: target.data.alias,
        kind: 'retraction',
        hostAck: target.data.hostAck,
        clientNonce: generateClientNonce(),
        createdAtClaim: hostTime,
        notAfter: payload.notAfter,
        mailboxHint: target.data.mailboxHint,
        pushOptIn: false,
        bidCid: envelope.cid,
        seq: retractSeq,
        hostTime,
        prevHash: retractPrevHash,
        hash: retractHash,
        receiptCid: signedReceipt.value.cid,
        receiptEnvelope: signedReceipt.value,
        relayReceipt: relayReceiptRes.value,
        status: 'retracted',
      },
      { expectedRevision: 0 },
    );
    if (!putRetract.ok) return putRetract;

    if (autoEntry) {
      const putAuto = ctx.tx.repo(bidRepo).put(autoEntry.id, autoEntry, { expectedRevision: 0 });
      if (!putAuto.ok) return putAuto;
    }

    const remainingActiveCount = remainingStates.size;
    const projRes = updateAuctionBidProjection(ctx.tx, {
      auctionId: auction.id,
      ...(newPrice ? { currentPrice: newPrice } : {}),
      bidCount: remainingActiveCount > 0 ? auction.bidCount : 0,
      lastBidSeq: lastSeq,
      reserveMet: nextProxy.reserveMet,
      lastKnownAt: hostTime,
    });
    if (!projRes.ok) return projRes;

    ctx.emit(bidRetractedEvent, {
      aggregate: { type: 'auction', id: auction.id },
      revision: projRes.value.revision,
      payload: {
        auctionId: auction.id,
        bidId: target.id,
        bidderId: target.data.bidderId,
        alias: target.data.alias,
        ...(newPrice ? { newPrice } : {}),
        ...(nextProxy.leader ? { newLeaderAlias: nextProxy.leader.alias } : {}),
        seq: retractSeq,
        hostTime,
      },
    });

    return ok({ receipt: signedReceipt.value, relayReceipt: relayReceiptRes.value });
  },
});

export const receiveBidCommand = defineCommand({
  name: 'auctions.bid.receive',
  module: BIDS_MODULE_ID,
  capability: CAP_BID_RECEIVE,
  input: receiveBidInput,
  output: receiveBidOutput,
  idempotent: true,
  surface: 'vault',
  auth: 'required',
  handler(ctx, input) {
    const parsed = parseBidEnvelope(input.envelope, 'AUCTIONS_RECEIPT_INVALID');
    if (!parsed.ok) return parsed;
    const { strict, envelope } = parsed.value;
    const rawPayload = envelope.payload as Record<string, unknown>;
    const auctionId = typeof rawPayload?.['auctionId'] === 'string' ? rawPayload['auctionId'] : undefined;
    if (!auctionId) return err(bidErrors.make('AUCTIONS_RECEIPT_INVALID'));

    const auctionRow = ctx.tx.repo(auctionRepo).get(auctionId);
    if (!auctionRow) return err(appError('NOT_FOUND'));
    const auction = auctionRow.data;

    // V13: verify against hostKeyId in terms and bind termsCid
    const verified = verifyProtocolEnvelope(strict);
    if (!verified.ok || verified.value.author !== auction.hostKeyId || verified.value.signerKey !== auction.hostKeyId || verified.value.cid !== envelope.cid) {
      quarantineBidStatement(ctx, auction.id, envelope.cid, envelope.type, 'host_sig_invalid', envelope);
      return err(bidErrors.make('AUCTIONS_RECEIPT_INVALID', { params: { reason: 'host_sig_invalid' } }));
    }

    if (envelope.type === BID_RECEIPT_STATEMENT_TYPE) {
      const rp = bidReceiptPayloadSchema.safeParse(envelope.payload);
      if (!rp.success || (auction.termsCid && rp.data.termsCid !== auction.termsCid)) {
        quarantineBidStatement(ctx, auction.id, envelope.cid, envelope.type, 'receipt_payload_invalid', envelope);
        return err(bidErrors.make('AUCTIONS_RECEIPT_INVALID'));
      }
      const p = rp.data;
      const bids = loadAuctionBidRecords(ctx.tx, auction.id);
      const localBid = bids.find((b) => b.data.bidCid === p.bidCid);

      // Bidder vault receipt path
      if (localBid) {
        if (localBid.data.receiptCid === envelope.cid) {
          return ok({ bidId: localBid.id, accepted: true, status: localBid.data.status });
        }
        // V13: hostTime must be <= bid.notAfter
        if (parseIso(p.hostTime) > parseIso(localBid.data.notAfter)) {
          quarantineBidStatement(ctx, auction.id, envelope.cid, envelope.type, 'host_time_after_not_after', envelope);
          return err(bidErrors.make('AUCTIONS_RECEIPT_INVALID', { params: { reason: 'host_time_after_not_after' } }));
        }
        const nextStatus = p.leaderAlias === p.alias ? 'winning' : 'outbid';
        const put = ctx.tx.repo(bidRepo).put(
          localBid.id,
          {
            ...localBid.data,
            alias: p.alias,
            ...(p.seq !== undefined ? { seq: p.seq } : {}),
            hostTime: p.hostTime,
            ...(p.prevHash !== undefined ? { prevHash: p.prevHash } : {}),
            ...(p.hash !== undefined ? { hash: p.hash } : {}),
            receiptCid: envelope.cid,
            receiptEnvelope: envelope,
            ...(p.extension ? { extensionCid: p.extension.cid } : {}),
            status: nextStatus,
          },
          { expectedRevision: localBid.revision },
        );
        if (!put.ok) return put;

        if (p.seq !== undefined) {
          ctx.emit(bidPlacedEvent, {
            aggregate: { type: 'auction', id: auction.id },
            revision: put.value.revision,
            payload: {
              auctionId: auction.id,
              ...(auction.listingId ? { listingId: auction.listingId } : {}),
              sellerId: auction.sellerId,
              bidId: localBid.id,
              bidCid: p.bidCid,
              alias: p.alias,
              bidderId: localBid.data.bidderId,
              kind: p.kind,
              ...(p.amount ? { amount: p.amount } : {}),
              newPrice: p.currentPrice,
              seq: p.seq,
              bidCount: Math.max(1, p.bidCount),
              leaderChanged: nextStatus === 'winning',
              reserveMet: p.reserveMet,
              hostTime: p.hostTime,
            },
          });
        }
        return ok({ bidId: localBid.id, accepted: true, status: nextStatus });
      }

      // Seller vault copy of a bid_receipt (no bidderId / bidId) — raises bidCount for edit_lock! (N11, N17, T27)
      if (ctx.actor.kind !== 'anonymous' && ctx.actor.id === auction.sellerId && p.seq !== undefined) {
        if (p.seq > auction.lastBidSeq) {
          ctx.emit(bidPlacedEvent, {
            aggregate: { type: 'auction', id: auction.id },
            revision: auctionRow.revision,
            payload: {
              auctionId: auction.id,
              ...(auction.listingId ? { listingId: auction.listingId } : {}),
              sellerId: auction.sellerId,
              bidCid: p.bidCid,
              alias: p.alias,
              kind: p.kind,
              ...(p.amount ? { amount: p.amount } : {}),
              newPrice: p.currentPrice,
              seq: p.seq,
              bidCount: Math.max(1, p.bidCount),
              leaderChanged: p.leaderAlias === p.alias,
              reserveMet: p.reserveMet,
              hostTime: p.hostTime,
            },
          });
        }
        return ok({ accepted: true });
      }

      return err(appError('NOT_FOUND'));
    }

    if (envelope.type === RETRACTION_RECEIPT_STATEMENT_TYPE) {
      const rp = retractionReceiptPayloadSchema.safeParse(envelope.payload);
      if (!rp.success) {
        quarantineBidStatement(ctx, auction.id, envelope.cid, envelope.type, 'retraction_receipt_invalid', envelope);
        return err(bidErrors.make('AUCTIONS_RECEIPT_INVALID'));
      }
      const p = rp.data;
      const bids = loadAuctionBidRecords(ctx.tx, auction.id);
      const localBid = bids.find((b) => b.data.bidCid === p.retractedBidCid);
      if (!localBid) return err(appError('NOT_FOUND'));
      if (localBid.data.status === 'retracted' && localBid.data.receiptCid === envelope.cid) {
        return ok({ bidId: localBid.id, accepted: true, status: 'retracted' as const });
      }
      const put = ctx.tx.repo(bidRepo).put(
        localBid.id,
        { ...localBid.data, status: 'retracted', receiptCid: envelope.cid, receiptEnvelope: envelope },
        { expectedRevision: localBid.revision },
      );
      if (!put.ok) return put;
      ctx.emit(bidRetractedEvent, {
        aggregate: { type: 'auction', id: auction.id },
        revision: put.value.revision,
        payload: {
          auctionId: auction.id,
          bidId: localBid.id,
          bidderId: localBid.data.bidderId,
          alias: localBid.data.alias,
          ...(p.newPrice ? { newPrice: p.newPrice } : {}),
          ...(p.newLeaderAlias ? { newLeaderAlias: p.newLeaderAlias } : {}),
          seq: p.seq,
          hostTime: p.hostTime,
        },
      });
      return ok({ bidId: localBid.id, accepted: true, status: 'retracted' as const });
    }

    if (envelope.type === BID_OUTBID_STATEMENT_TYPE) {
      const rp = bidOutbidStatementPayloadSchema.safeParse(envelope.payload);
      if (!rp.success || (auction.termsCid && rp.data.termsCid !== auction.termsCid)) {
        quarantineBidStatement(ctx, auction.id, envelope.cid, envelope.type, 'outbid_invalid', envelope);
        return err(bidErrors.make('AUCTIONS_RECEIPT_INVALID'));
      }
      const p = rp.data;
      const bids = loadAuctionBidRecords(ctx.tx, auction.id);
      const localBid = bids.find((b) => b.data.bidCid === p.outbidBidCid);
      if (!localBid) return err(appError('NOT_FOUND'));
      if (localBid.data.status === 'outbid') {
        return ok({ bidId: localBid.id, accepted: true, status: 'outbid' as const });
      }
      const put = ctx.tx.repo(bidRepo).put(
        localBid.id,
        { ...localBid.data, status: 'outbid' },
        { expectedRevision: localBid.revision },
      );
      if (!put.ok) return put;
      ctx.emit(bidOutbidEvent, {
        aggregate: { type: 'auction', id: auction.id },
        revision: put.value.revision,
        payload: {
          auctionId: auction.id,
          outbidBidId: localBid.id,
          outbidderId: localBid.data.bidderId,
          newPrice: p.newPrice,
          seq: p.seq,
        },
      });
      return ok({ bidId: localBid.id, accepted: true, status: 'outbid' as const });
    }

    return err(bidErrors.make('AUCTIONS_RECEIPT_INVALID', { params: { reason: 'unknown_statement_type' } }));
  },
});

export const freezeBidActivityCommand = defineCommand({
  name: 'auctions.bid.freeze_activity',
  module: BIDS_MODULE_ID,
  capability: CAP_BID_FREEZE,
  input: freezeBidActivityInput,
  output: freezeBidActivityOutput,
  idempotent: true,
  surface: 'relay',
  auth: 'required',
  handler(ctx, input) {
    if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
    if (ctx.actor.kind !== 'system') return err(appError('FORBIDDEN'));

    const page = ctx.tx.repo(auctionRepo).query({ limit: 500 });
    if (!page.ok) return page;
    const frozenAuctionIds: string[] = [];
    for (const row of page.value.items) {
      const d = row.data;
      if (d.status !== 'scheduled' && d.status !== 'open' && d.status !== 'frozen') continue;
      if (!intervalsOverlap(d.startsAt, d.currentEndsAt, input.lostWindow.from, input.lostWindow.to)) continue;
      const fr = freezeAuction(ctx, { auctionId: d.id, lostWindow: input.lostWindow, cause: 'bids_possibly_lost' });
      if (!fr.ok) return fr;
      frozenAuctionIds.push(d.id);
    }
    return ok({ frozenAuctionIds });
  },
});

// ------------------------------------------------------------------ Queries (3)

export const listBidsForAuctionQuery = defineQuery({
  name: 'auctions.bid.list_for_auction',
  module: BIDS_MODULE_ID,
  capability: CAP_BID_READ_PUBLIC,
  input: listBidsForAuctionInput,
  output: listBidsForAuctionOutput,
  surface: 'both',
  auth: 'public',
  handler(ctx: QueryContext, input) {
    const auctionRow = ctx.tx.repo(auctionRepo).get(input.auctionId);
    if (!auctionRow) return err(appError('NOT_FOUND'));

    const entries = loadLedgerEntries(ctx.tx, input.auctionId);
    const limit = input.limit ?? 100;
    const offset = input.cursor ? Math.max(0, Number.parseInt(input.cursor, 10) || 0) : 0;
    const slice = entries.slice(offset, offset + limit);
    const last = entries[entries.length - 1];

    // Strict P0 projection: aliases, amounts, kinds, host times, bidCids, hashes ONLY — zero bidder keys or maxima!
    const items = slice.map((e) => ({
      seq: e.seq!,
      alias: e.alias,
      ...(e.amount ? { amount: e.amount } : {}),
      kind: e.kind,
      hostTime: e.hostTime!,
      bidCid: e.bidCid,
      hash: e.hash!,
    }));

    return ok({
      items,
      head: {
        seq: last?.seq ?? 0,
        hash: last?.hash ?? GENESIS_LEDGER_HASH,
        ...(last?.receiptEnvelope?.sig ? { hostSig: last.receiptEnvelope.sig } : {}),
      },
      ...(offset + limit < entries.length ? { nextCursor: String(offset + limit) } : {}),
    });
  },
});

export const listMyBidsQuery = defineQuery({
  name: 'auctions.bid.list_mine',
  module: BIDS_MODULE_ID,
  capability: CAP_BID_READ_OWN,
  input: listMyBidsInput,
  output: listMyBidsOutput,
  surface: 'vault',
  auth: 'required',
  handler(ctx: QueryContext, input) {
    if (ctx.actor.kind === 'anonymous' || !ctx.actor.id) return err(appError('UNAUTHENTICATED'));
    const page = ctx.tx.repo(bidRepo).query({
      where: {
        bidder: ctx.actor.id,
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

export const verifyLedgerQuery = defineQuery({
  name: 'auctions.bid.verify_ledger',
  module: BIDS_MODULE_ID,
  capability: CAP_BID_READ_OWN,
  input: verifyLedgerInput,
  output: verifyLedgerOutput,
  surface: 'vault',
  auth: 'required',
  handler(ctx: QueryContext, input) {
    if (ctx.actor.kind === 'anonymous' || !ctx.actor.id) return err(appError('UNAUTHENTICATED'));
    const principal = ctx.actor.id;
    const auctionRow = ctx.tx.repo(auctionRepo).get(input.auctionId);
    if (!auctionRow) return err(appError('NOT_FOUND'));

    const allRecords = loadAuctionBidRecords(ctx.tx, input.auctionId);
    const ledger = allRecords.map((r) => r.data).filter((d) => d.seq !== undefined);
    const ownReceipts = allRecords
      .map((r) => r.data)
      .filter((d) => d.bidderId === principal && d.receiptCid !== undefined);

    const res = verifyBidLedgerChain(ledger, ownReceipts);
    return ok({
      consistentWithReceipts: res.consistentWithReceipts,
      ...(res.firstBrokenSeq !== undefined ? { firstBrokenSeq: res.firstBrokenSeq } : {}),
      receiptsChecked: res.receiptsChecked,
      scope: 'own_receipts_only' as const,
    });
  },
});

// ------------------------------------------------------------------ Subscribers (8)

export const onAuctionOpenedBidsSubscriber = defineSubscriber({
  name: 'auctions.bids_auction_opened',
  module: BIDS_MODULE_ID,
  events: [bidsAuctionOpenedView],
  handler() {
    return ok(undefined);
  },
});

export const onAuctionClosedBidsSubscriber = defineSubscriber({
  name: 'auctions.bids_auction_closed',
  module: BIDS_MODULE_ID,
  events: [bidsAuctionClosedView],
  handler(ctx, env) {
    const records = loadAuctionBidRecords(ctx.tx, env.payload.auctionId);
    for (const r of records) {
      if (r.data.status === 'winning' || r.data.status === 'outbid' || r.data.status === 'submitted' || r.data.status === 'host_silent') {
        // Leader of an unsold auction becomes lost; won comes ONLY from auctions.auction.won!
        if (env.payload.outcome === 'unsold' || r.data.status === 'submitted' || r.data.status === 'outbid' || r.data.status === 'host_silent') {
          const put = ctx.tx.repo(bidRepo).put(r.id, { ...r.data, status: 'lost' }, { expectedRevision: r.revision });
          if (!put.ok) return put;
        }
      }
    }
    return ok(undefined);
  },
});

export const onAuctionWonBidsSubscriber = defineSubscriber({
  name: 'auctions.bids_auction_won',
  module: BIDS_MODULE_ID,
  events: [bidsAuctionWonView],
  handler(ctx, env) {
    const p = env.payload;
    const records = loadAuctionBidRecords(ctx.tx, p.auctionId);
    let winnerMarked = false;
    for (let i = records.length - 1; i >= 0; i--) {
      const r = records[i]!;
      const matches =
        (p.winningBidId !== undefined && r.id === p.winningBidId) ||
        (p.winnerId !== undefined && r.data.bidderId === p.winnerId) ||
        (p.winnerAlias !== undefined && r.data.alias === p.winnerAlias);
      if (
        !winnerMarked &&
        matches &&
        (r.data.status === 'winning' || r.data.status === 'outbid' || r.data.status === 'submitted' || r.data.status === 'host_silent' || r.data.status === 'lost')
      ) {
        winnerMarked = true;
        const put = ctx.tx.repo(bidRepo).put(r.id, { ...r.data, status: 'won' }, { expectedRevision: r.revision });
        if (!put.ok) return put;
      } else if (r.data.status === 'winning' || r.data.status === 'outbid' || r.data.status === 'submitted' || r.data.status === 'host_silent') {
        const put = ctx.tx.repo(bidRepo).put(r.id, { ...r.data, status: 'lost' }, { expectedRevision: r.revision });
        if (!put.ok) return put;
      }
    }
    return ok(undefined);
  },
});

export const onAuctionCancelledBidsSubscriber = defineSubscriber({
  name: 'auctions.bids_auction_cancelled',
  module: BIDS_MODULE_ID,
  events: [bidsAuctionCancelledView],
  handler(ctx, env) {
    const records = loadAuctionBidRecords(ctx.tx, env.payload.auctionId);
    for (const r of records) {
      if (r.data.status === 'submitted' || r.data.status === 'winning' || r.data.status === 'outbid' || r.data.status === 'host_silent') {
        const put = ctx.tx.repo(bidRepo).put(r.id, { ...r.data, status: 'void' }, { expectedRevision: r.revision });
        if (!put.ok) return put;
      }
    }
    return ok(undefined);
  },
});

export const onAuctionExtendedBidsSubscriber = defineSubscriber({
  name: 'auctions.bids_auction_extended',
  module: BIDS_MODULE_ID,
  events: [bidsAuctionExtendedView],
  handler() {
    return ok(undefined);
  },
});

export const onAuctionFrozenBidsSubscriber = defineSubscriber({
  name: 'auctions.bids_auction_frozen',
  module: BIDS_MODULE_ID,
  events: [bidsAuctionFrozenView],
  handler(ctx, env) {
    const fromMs = parseIso(env.payload.lostWindow.from);
    const toMs = parseIso(env.payload.lostWindow.to);
    const records = loadAuctionBidRecords(ctx.tx, env.payload.auctionId);
    for (const r of records) {
      const recv = r.data.relayReceipt?.receivedAt;
      if (!recv) continue;
      const ms = parseIso(recv);
      if (ms >= fromMs && ms <= toMs && !r.data.possiblyLostAfterRestore) {
        const put = ctx.tx.repo(bidRepo).put(
          r.id,
          { ...r.data, possiblyLostAfterRestore: true },
          { expectedRevision: r.revision },
        );
        if (!put.ok) return put;
      }
    }
    return ok(undefined);
  },
});

export const onResultVoidedBidsSubscriber = defineSubscriber({
  name: 'auctions.bids_result_voided',
  module: BIDS_MODULE_ID,
  events: [bidsResultVoidedView],
  handler(ctx, env) {
    const records = loadAuctionBidRecords(ctx.tx, env.payload.auctionId);
    for (const r of records) {
      if (r.data.status === 'won') {
        const put = ctx.tx.repo(bidRepo).put(r.id, { ...r.data, status: 'void' }, { expectedRevision: r.revision });
        if (!put.ok) return put;
      }
    }
    return ok(undefined);
  },
});

export const onDeletionCompletedBidsSubscriber = defineSubscriber({
  name: 'auctions.bids_deletion_completed',
  module: BIDS_MODULE_ID,
  events: [bidsDeletionCompletedView],
  handler(ctx, env) {
    const did = env.payload.did;
    const pseudonym = env.payload.pseudonym ?? `deleted:${env.payload.requestId ?? 'erased'}`;
    if (!did) return ok(undefined);
    const repo = ctx.tx.repo(bidRepo);
    const page = repo.query({ where: { bidder: did }, limit: 500 });
    if (!page.ok) return page;
    for (const row of page.value.items) {
      const next: BidData = {
        ...row.data,
        bidderId: pseudonym,
        pseudonymized: true,
      };
      delete next.maxAmount;
      const put = repo.put(row.id, next, { expectedRevision: row.revision });
      if (!put.ok) return put;
    }
    return ok(undefined);
  },
});

export const bidsCommands = [
  submitBidCommand,
  placeBidCommand,
  retractBidCommand,
  applyRetractionCommand,
  receiveBidCommand,
  freezeBidActivityCommand,
] as const;

export const bidsQueries = [
  listBidsForAuctionQuery,
  listMyBidsQuery,
  verifyLedgerQuery,
] as const;

export const bidsSubscribers = [
  onAuctionOpenedBidsSubscriber,
  onAuctionClosedBidsSubscriber,
  onAuctionWonBidsSubscriber,
  onAuctionCancelledBidsSubscriber,
  onAuctionExtendedBidsSubscriber,
  onAuctionFrozenBidsSubscriber,
  onResultVoidedBidsSubscriber,
  onDeletionCompletedBidsSubscriber,
] as const;

export const bidsDefinitions = [...bidsCommands, ...bidsQueries, ...bidsSubscribers] as const;
