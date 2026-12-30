// F04.S01.M03 Auction close: 10 commands, 2 queries, 7 subscribers, and sibling void helper (PS-034).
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
  type QueryContext,
  type ReadScope,
  type Result,
  type StoredRecord,
  type WriteScope,
} from '@classrup/kernel';
import { jcs, sha256Base64url } from '@classrup/security';
import { cidOf, parseStrict, verifyProtocolEnvelope, type ProtocolEnvelopeDraft } from '@classrup/federation';
import {
  GENESIS_LEDGER_HASH,
  buildActiveBidderStates,
  loadAuctionBidRecords,
  loadLedgerEntries,
  resolveProxyV1,
  verifyBidLedgerChain,
} from '../bids/index.ts';
import {
  auctionRepo,
  freezeAuction,
  markAuctionClosed,
  protocolEnvelopeBaseSchema,
  verifyReserveCommitment,
  type StoredProtocolEnvelope,
} from '../reserve/index.ts';
import {
  CAP_RESULT_DETERMINE,
  CAP_RESULT_FREEZE,
  CAP_RESULT_NOMINATE,
  CAP_RESULT_OFFER_SECOND_CHANCE,
  CAP_RESULT_READOPT,
  CAP_RESULT_READ_OWN,
  CAP_RESULT_READ_PUBLIC,
  CAP_RESULT_RECEIVE,
  CAP_RESULT_RECORD_NON_PAYMENT,
  CAP_RESULT_REPORT_NON_PAYMENT,
  CAP_RESULT_RESPOND_SECOND_CHANCE,
  CLOSE_LEASE_TTL_MS,
  CLOSE_MODULE_ID,
  MAX_RESULT_ENVELOPE_BYTES,
  NON_PAYMENT_MAX_AGE_MS,
  NON_PAYMENT_MIN_AGE_MS,
  NON_PAYMENT_REPORT_STATEMENT_TYPE,
  RESULT_DISCLOSURE_STATEMENT_TYPE,
  RESULT_QUARANTINE_CAP,
  RESULT_STATEMENT_TYPE,
  SECOND_CHANCE_CANDIDATES_STATEMENT_TYPE,
  SECOND_CHANCE_OFFER_STATEMENT_TYPE,
  SECOND_CHANCE_OFFER_TTL_MS,
  SECOND_CHANCE_RESPONSE_GRACE_MS,
  SECOND_CHANCE_RESPONSE_STATEMENT_TYPE,
  resultErrors,
  resultStreamOf,
} from './constants.ts';
import {
  CLOSE_PORTS,
  type CloseBlockCheckPort,
  type CloseEnvelopeSignerPort,
  type CloseNotifyPort,
  type DealOpenerPort,
  type DealPaymentStatePort,
  type ReadoptTransportPort,
} from './ports.ts';
import {
  computeWinnerCommitment,
  generateWinnerSalt,
  rankSecondChanceCandidates,
  resultMachine,
  secondChanceContextId,
  verifyWinnerCommitment,
} from './rules.ts';
import {
  auctionClosedEvent,
  auctionUnsoldEvent,
  auctionWonEvent,
  closeAuctionFrozenView,
  closeDealCancelledView,
  closeDealCompletedView,
  closeDealOpenedView,
  closeDeletionCompletedView,
  closePaymentExpiredView,
  closeResultVoidedView,
  determineResultInput,
  determineResultOutput,
  freezeClosesInput,
  freezeClosesOutput,
  getResultInput,
  getResultOutput,
  nominateSecondChanceInput,
  nominateSecondChanceOutput,
  nonPaymentReportPayloadSchema,
  offerSecondChanceInput,
  offerSecondChanceOutput,
  readoptResultInput,
  readoptResultOutput,
  receiveResultInput,
  receiveResultOutput,
  receiveStatementInput,
  receiveStatementOutput,
  recordNonPaymentInput,
  recordNonPaymentOutput,
  reportNonPaymentInput,
  reportNonPaymentOutput,
  respondSecondChanceInput,
  respondSecondChanceOutput,
  resultDisclosurePayloadSchema,
  resultNonPaymentEvent,
  resultQuarantineRepo,
  resultRepo,
  resultSecondChanceOfferedEvent,
  resultStatementPayloadSchema,
  secondChanceCandidatesPayloadSchema,
  secondChanceOfferPayloadSchema,
  secondChanceResponsePayloadSchema,
  verifyResultInput,
  verifyResultOutput,
  type AuctionResultData,
} from './schema.ts';

const ENCODER = new TextEncoder();
const RESULT_TYPE_VERSION_RE =
  /^classrup\.auctions\.(?:result|result_disclosure|non_payment_report|second_chance_candidates|second_chance_offer|second_chance_response)\/v(\d+)$/;

function leaseResourceOf(auctionId: string): string {
  return `auctions:lease:${auctionId}`;
}

export function findResultByAuction(scope: ReadScope, auctionId: string): StoredRecord<AuctionResultData> | undefined {
  const res = scope.repo(resultRepo).query({ where: { auction: auctionId }, limit: 1 });
  return res.ok ? res.value.items[0] : undefined;
}

function findResultByCid(scope: ReadScope, resultCid: string): StoredRecord<AuctionResultData> | undefined {
  const res = scope.repo(resultRepo).query({ limit: 500 });
  return res.ok ? res.value.items.find((r) => r.data.resultCid === resultCid) : undefined;
}

function parseResultEnvelope(
  input: string | Readonly<Record<string, unknown>>,
): Result<{ readonly strict: Record<string, unknown>; readonly envelope: StoredProtocolEnvelope }, AppError> {
  const text = typeof input === 'string' ? input : JSON.stringify(input);
  if (typeof text !== 'string' || ENCODER.encode(text).length > MAX_RESULT_ENVELOPE_BYTES) {
    return err(resultErrors.make('AUCTIONS_RESULT_INVALID', { params: { reason: 'oversized' } }));
  }
  const strict = parseStrict(text);
  if (!strict.ok) return err(resultErrors.make('AUCTIONS_RESULT_INVALID', { params: { reason: 'not_strict_json' } }));
  const raw = strict.value as Record<string, unknown>;
  if (raw['v'] !== undefined && raw['v'] !== 1) return err(appError('UNSUPPORTED_SCHEMA_VERSION'));
  if (typeof raw['type'] === 'string') {
    const m = RESULT_TYPE_VERSION_RE.exec(raw['type']);
    if (m && m[1] !== '1') return err(appError('UNSUPPORTED_SCHEMA_VERSION'));
  }
  const parsed = protocolEnvelopeBaseSchema.safeParse(raw);
  if (!parsed.success) return err(resultErrors.make('AUCTIONS_RESULT_INVALID', { params: { reason: 'schema' } }));
  return ok({ strict: strict.value, envelope: parsed.data });
}

function signOrSynthesize(
  signer: CloseEnvelopeSignerPort | undefined,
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
  const sigMat = sha256Base64url(ENCODER.encode(jcs({ cid: cidRes.value, author: draft.author, seq: draft.seq })));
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
    sig: `${sigMat}${sigMat}`.slice(0, 86),
  });
}

function quarantineResultStatement(
  ctx: CommandContext,
  auctionId: string,
  statementCid: string,
  statementType: string,
  reason: string,
  envelope: unknown,
): void {
  const existing = ctx.tx.repo(resultQuarantineRepo).query({ where: { auction: auctionId }, limit: RESULT_QUARANTINE_CAP });
  if (existing.ok && existing.value.items.length >= RESULT_QUARANTINE_CAP) return;
  const id = `${auctionId}:${statementCid.slice(0, 64)}`;
  if (ctx.tx.repo(resultQuarantineRepo).get(id)) return;
  ctx.tx.repo(resultQuarantineRepo).put(
    id,
    { auctionId, statementCid, statementType, reason, receivedAt: ctx.clock.iso(), envelope },
    { expectedRevision: 0 },
  );
}

/**
 * In-transaction helper called by F04.S02.M03 `auctions.review.confirm_void` to mark the host result row voided
 * in the same host transaction as the void statement.
 */
export function markHostResultVoided(
  tx: WriteScope,
  input: { readonly auctionId: string; readonly voidCid: string; readonly reason: string },
): Result<StoredRecord<AuctionResultData>, AppError> {
  const row = findResultByAuction(tx, input.auctionId);
  if (!row) return err(appError('NOT_FOUND'));
  if (row.data.state === 'voided' && row.data.hostVoid?.voidCid === input.voidCid) return ok(row);
  const put = tx.repo(resultRepo).put(
    row.id,
    {
      ...row.data,
      state: 'voided',
      hostVoid: {
        voidCid: input.voidCid,
        reason: input.reason,
        appliedAs: 'voided',
      },
    },
    { expectedRevision: row.revision },
  );
  return put;
}

// ------------------------------------------------------------------ Commands (10)

export const determineResultCommand = defineCommand({
  name: 'auctions.result.determine',
  module: CLOSE_MODULE_ID,
  capability: CAP_RESULT_DETERMINE,
  input: determineResultInput,
  output: determineResultOutput,
  idempotent: true,
  surface: 'relay',
  auth: 'required',
  resource: (i) => ({ type: 'auction', id: i.auctionId }),
  handler(ctx, input) {
    // Authorization: host close scheduler (system) only; no operator or moderator grant! (PS-034-05)
    if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
    if (ctx.actor.kind !== 'system') return err(appError('FORBIDDEN'));

    // Idempotent: if a result already exists for this auction, return the stored result!
    const existing = findResultByAuction(ctx.tx, input.auctionId);
    if (existing) {
      return ok({
        resultId: existing.id,
        outcome: existing.data.outcome,
        ledgerHeadSeq: existing.data.ledgerHeadSeq,
        ledgerHeadHash: existing.data.ledgerHeadHash,
        result: existing.data.resultEnvelope,
        ...(existing.data.disclosureEnvelope ? { disclosure: existing.data.disclosureEnvelope } : {}),
      });
    }

    // V02: check close lease fencing token
    const existingLease = ctx.tx.leases.get(leaseResourceOf(input.auctionId));
    if (existingLease && existingLease.fence !== input.fenceToken) {
      return err(appError('PRECONDITION_FAILED', { params: { reason: 'stale_fence_token' } }));
    }

    const auctionRow = ctx.tx.repo(auctionRepo).get(input.auctionId);
    if (!auctionRow) return err(appError('NOT_FOUND'));
    const auction = auctionRow.data;

    // V01: auction must be open and host clock >= currentEndsAt re-read under lease
    const nowMs = ctx.clock.now();
    if (auction.status !== 'open' || nowMs < parseIso(auction.currentEndsAt) || !auction.termsCid) {
      return err(resultErrors.make('AUCTIONS_NOT_CLOSABLE'));
    }

    // Verify reserve reveal against commitment hash before deciding outcome!
    let reserveReveal: { readonly reservePrice: { readonly amount: string; readonly currency: string }; readonly salt: string } | undefined;
    let reserveMinor: bigint | undefined;
    if (auction.reserveCommitment) {
      if (
        !auction.reservePrice ||
        !auction.reserveSalt ||
        !verifyReserveCommitment(auction.reservePrice.amount, auction.currency, auction.reserveSalt, auction.reserveCommitment)
      ) {
        return err(resultErrors.make('AUCTIONS_RESULT_INVALID', { params: { reason: 'reserve_commitment_mismatch' } }));
      }
      reserveMinor = BigInt(auction.reservePrice.amount);
      reserveReveal = { reservePrice: auction.reservePrice, salt: auction.reserveSalt };
    }

    const allBids = loadAuctionBidRecords(ctx.tx, auction.id);
    const ledger = loadLedgerEntries(ctx.tx, auction.id);
    const headEntry = ledger[ledger.length - 1];
    const ledgerHeadSeq = headEntry?.seq ?? 0;
    const ledgerHeadHash = headEntry?.hash ?? GENESIS_LEDGER_HASH;

    // Determine outcome strictly from the ledger head & deterministic proxy-v1 leader (never recompute a different price!)
    const activeStates = buildActiveBidderStates(allBids);
    const resolved = resolveProxyV1({
      bidders: [...activeStates.values()],
      incrementTable: auction.incrementTable,
      ...(reserveMinor !== undefined ? { reserveMinor } : {}),
    });

    const finalPrice = headEntry?.amount ?? auction.currentPrice;
    const closedAtHost = ctx.clock.iso();
    const resultId = ctx.ids.next();
    const hostSigner = ctx.ports[CLOSE_PORTS.hostSigner] as CloseEnvelopeSignerPort | undefined;

    let outcome: 'won' | 'unsold';
    let unsoldReason: 'no_bids' | 'reserve_not_met' | undefined;
    let reserveCheck: 'none' | 'met' | 'not_met';
    let winnerId: string | undefined;
    let winnerAlias: string | undefined;
    let winnerSalt: string | undefined;
    let winnerCommitment: string | undefined;
    let winningBidId: string | undefined;
    let winningBidCid: string | undefined;

    if (!resolved.leader || !finalPrice) {
      outcome = 'unsold';
      unsoldReason = 'no_bids';
      reserveCheck = reserveMinor !== undefined ? 'not_met' : 'none';
    } else if (reserveMinor !== undefined && BigInt(finalPrice.amount) < reserveMinor) {
      outcome = 'unsold';
      unsoldReason = 'reserve_not_met';
      reserveCheck = 'not_met';
    } else {
      outcome = 'won';
      reserveCheck = reserveMinor !== undefined ? 'met' : 'none';
      winnerId = resolved.leader.bidderId;
      winnerAlias = resolved.leader.alias;
      winningBidId = resolved.leader.latestBidId;
      winningBidCid = resolved.leader.latestBidCid;
      winnerSalt = generateWinnerSalt();
      winnerCommitment = computeWinnerCommitment(winnerId, winnerSalt);
    }

    // Public result statement (P0): NEVER includes winnerId; includes reserveReveal ONLY when unsold due to reserve_not_met
    const publicPayload = {
      resultId,
      auctionId: auction.id,
      termsCid: auction.termsCid,
      outcome,
      ...(unsoldReason ? { unsoldReason } : {}),
      ...(outcome === 'won' && finalPrice ? { finalPrice } : {}),
      ...(winnerAlias ? { winnerAlias } : {}),
      ...(winnerCommitment ? { winnerCommitment } : {}),
      reserveCheck,
      ...(unsoldReason === 'reserve_not_met' && reserveReveal ? { reserveReveal } : {}),
      ledgerHeadSeq,
      ledgerHeadHash,
      closedAtHost,
    };

    const signedResult = signOrSynthesize(hostSigner, {
      v: 1,
      type: RESULT_STATEMENT_TYPE,
      author: auction.hostKeyId,
      createdAt: closedAtHost,
      seq: 1,
      prev: auction.termsCid,
      payload: publicPayload,
      ext: { stream: resultStreamOf(auction.id) },
    });
    if (!signedResult.ok) return signedResult;

    // P2 disclosure statement (E2E to seller and winner): carries winnerId, salt, winningBidCid, and reserveReveal when won
    let signedDisclosure: StoredProtocolEnvelope | undefined;
    if (outcome === 'won' && winnerId && winnerSalt && winningBidCid) {
      const discRes = signOrSynthesize(hostSigner, {
        v: 1,
        type: RESULT_DISCLOSURE_STATEMENT_TYPE,
        author: auction.hostKeyId,
        createdAt: closedAtHost,
        seq: 2,
        prev: signedResult.value.cid,
        payload: {
          resultCid: signedResult.value.cid,
          auctionId: auction.id,
          winnerId,
          salt: winnerSalt,
          winningBidCid,
          ...(winningBidId ? { winningBidId } : {}),
          ...(reserveReveal ? { reserveReveal } : {}),
        },
        ext: { stream: resultStreamOf(auction.id) },
      });
      if (!discRes.ok) return discRes;
      signedDisclosure = discRes.value;
    }

    // Atomically mark auction closed under the close lease in the same transaction
    const closedRes = markAuctionClosed(ctx.tx, { auctionId: auction.id, fenceToken: input.fenceToken });
    if (!closedRes.ok) return closedRes;

    const record: AuctionResultData = {
      id: resultId,
      tenantId: ctx.tenantId,
      auctionId: auction.id,
      termsCid: auction.termsCid,
      sellerId: auction.sellerId,
      ...(auction.listingId ? { listingId: auction.listingId } : {}),
      outcome,
      ...(unsoldReason ? { unsoldReason } : {}),
      ...(winningBidId ? { winningBidId } : {}),
      ...(winningBidCid ? { winningBidCid } : {}),
      ...(winnerAlias ? { winnerAlias } : {}),
      ...(winnerCommitment ? { winnerCommitment } : {}),
      ...(winnerId ? { winnerId } : {}),
      ...(winnerSalt ? { winnerSalt } : {}),
      ...(outcome === 'won' && finalPrice ? { finalPrice } : {}),
      reserveCheck,
      ...(reserveReveal ? { reserveReveal } : {}),
      ledgerHeadSeq,
      ledgerHeadHash,
      closedAtHost,
      resultCid: signedResult.value.cid,
      ...(signedDisclosure ? { disclosureCid: signedDisclosure.cid } : {}),
      resultEnvelope: signedResult.value,
      ...(signedDisclosure ? { disclosureEnvelope: signedDisclosure } : {}),
      role: 'host',
      state: outcome === 'won' ? 'recorded' : 'unsold',
      deals: [],
    };
    const put = ctx.tx.repo(resultRepo).put(resultId, record, { expectedRevision: 0 });
    if (!put.ok) return put;

    ctx.emit(auctionClosedEvent, {
      aggregate: { type: 'auction', id: auction.id },
      revision: closedRes.value.revision,
      payload: {
        auctionId: auction.id,
        resultId,
        sellerId: auction.sellerId,
        outcome,
        closedAtHost,
        ledgerHeadSeq,
        ledgerHeadHash,
      },
    });

    const notify = ctx.ports[CLOSE_PORTS.notify] as CloseNotifyPort | undefined;
    if (outcome === 'won' && winnerAlias && finalPrice) {
      ctx.emit(auctionWonEvent, {
        aggregate: { type: 'auction', id: auction.id },
        revision: put.value.revision,
        payload: {
          auctionId: auction.id,
          resultId,
          sellerId: auction.sellerId,
          ...(winnerId ? { winnerId } : {}),
          winnerAlias,
          finalPrice,
          ...(winningBidId ? { winningBidId } : {}),
        },
      });
      if (auction.pushOptIn) {
        notify?.dispatch({
          userDid: auction.sellerId,
          channel: 'push',
          category: 'auctions',
          templateKey: 'notify.tpl.auctions.won',
          ref: { type: 'auction', id: auction.id },
          collapseKey: `${auction.id}:won`,
          hookSource: 'auction_host',
        });
      }
      if (winnerId) {
        notify?.dispatch({
          userDid: winnerId,
          channel: 'push',
          category: 'auctions',
          templateKey: 'notify.tpl.auctions.won',
          ref: { type: 'auction', id: auction.id },
          collapseKey: `${auction.id}:won`,
          hookSource: 'auction_host',
        });
      }
    } else if (unsoldReason) {
      ctx.emit(auctionUnsoldEvent, {
        aggregate: { type: 'auction', id: auction.id },
        revision: put.value.revision,
        payload: {
          auctionId: auction.id,
          ...(auction.listingId ? { listingId: auction.listingId } : {}),
          resultId,
          sellerId: auction.sellerId,
          reason: unsoldReason,
        },
      });
      if (auction.pushOptIn) {
        notify?.dispatch({
          userDid: auction.sellerId,
          channel: 'push',
          category: 'auctions',
          templateKey: 'notify.tpl.auctions.unsold',
          ref: { type: 'auction', id: auction.id },
          collapseKey: `${auction.id}:unsold`,
          hookSource: 'auction_host',
        });
      }
    }

    return ok({
      resultId,
      outcome,
      ledgerHeadSeq,
      ledgerHeadHash,
      result: signedResult.value,
      ...(signedDisclosure ? { disclosure: signedDisclosure } : {}),
    });
  },
});

export const receiveResultCommand = defineCommand({
  name: 'auctions.result.receive',
  module: CLOSE_MODULE_ID,
  capability: CAP_RESULT_RECEIVE,
  input: receiveResultInput,
  output: receiveResultOutput,
  idempotent: true,
  surface: 'vault',
  auth: 'required',
  handler(ctx, input) {
    if (ctx.actor.kind === 'anonymous' || !ctx.actor.id) return err(appError('UNAUTHENTICATED'));
    const parsed = parseResultEnvelope(input.envelope);
    if (!parsed.ok) return parsed;
    const { strict, envelope } = parsed.value;
    if (envelope.type !== RESULT_STATEMENT_TYPE) {
      return err(resultErrors.make('AUCTIONS_RESULT_INVALID', { params: { reason: 'wrong_type' } }));
    }
    const rp = resultStatementPayloadSchema.safeParse(envelope.payload);
    if (!rp.success) return err(resultErrors.make('AUCTIONS_RESULT_INVALID', { params: { reason: 'payload' } }));
    const p = rp.data;

    const auctionRow = ctx.tx.repo(auctionRepo).get(p.auctionId);
    if (!auctionRow) return err(appError('NOT_FOUND'));
    const auction = auctionRow.data;

    // V03: verify host signature against auction.hostKeyId and bind termsCid
    const verified = verifyProtocolEnvelope(strict);
    if (
      !verified.ok ||
      verified.value.author !== auction.hostKeyId ||
      verified.value.signerKey !== auction.hostKeyId ||
      verified.value.cid !== envelope.cid ||
      (auction.termsCid && p.termsCid !== auction.termsCid)
    ) {
      quarantineResultStatement(ctx, auction.id, envelope.cid, envelope.type, 'host_sig_invalid', envelope);
      return err(resultErrors.make('AUCTIONS_RESULT_INVALID', { params: { reason: 'host_sig_invalid' } }));
    }

    // Verify public reserve reveal commitment if present
    if (p.reserveReveal && auction.reserveCommitment) {
      if (
        !verifyReserveCommitment(
          p.reserveReveal.reservePrice.amount,
          p.reserveReveal.reservePrice.currency,
          p.reserveReveal.salt,
          auction.reserveCommitment,
        )
      ) {
        quarantineResultStatement(ctx, auction.id, envelope.cid, envelope.type, 'reserve_reveal_mismatch', envelope);
        return err(resultErrors.make('AUCTIONS_RESULT_INVALID', { params: { reason: 'reserve_reveal_mismatch' } }));
      }
    }

    // Verify optional disclosure (V03: host-signed + winnerCommitment match)
    let discEnv: StoredProtocolEnvelope | undefined;
    let discPayload: {
      readonly winnerId: string;
      readonly salt: string;
      readonly winningBidCid: string;
      readonly winningBidId?: string;
      readonly reserveReveal?: { readonly reservePrice: { readonly amount: string; readonly currency: string }; readonly salt: string };
    } | undefined;

    if (input.disclosure !== undefined) {
      const dp = parseResultEnvelope(input.disclosure);
      if (!dp.ok) return dp;
      if (dp.value.envelope.type !== RESULT_DISCLOSURE_STATEMENT_TYPE) {
        return err(resultErrors.make('AUCTIONS_RESULT_INVALID', { params: { reason: 'wrong_disclosure_type' } }));
      }
      const dv = verifyProtocolEnvelope(dp.value.strict);
      if (!dv.ok || dv.value.author !== auction.hostKeyId || dv.value.signerKey !== auction.hostKeyId) {
        quarantineResultStatement(ctx, auction.id, dp.value.envelope.cid, dp.value.envelope.type, 'disclosure_sig_invalid', dp.value.envelope);
        return err(resultErrors.make('AUCTIONS_RESULT_INVALID', { params: { reason: 'disclosure_sig_invalid' } }));
      }
      const parsedDisc = resultDisclosurePayloadSchema.safeParse(dp.value.envelope.payload);
      if (
        !parsedDisc.success ||
        parsedDisc.data.resultCid !== envelope.cid ||
        parsedDisc.data.auctionId !== auction.id ||
        !p.winnerCommitment ||
        !verifyWinnerCommitment(parsedDisc.data.winnerId, parsedDisc.data.salt, p.winnerCommitment)
      ) {
        quarantineResultStatement(ctx, auction.id, dp.value.envelope.cid, dp.value.envelope.type, 'winner_commitment_mismatch', dp.value.envelope);
        return err(resultErrors.make('AUCTIONS_RESULT_INVALID', { params: { reason: 'winner_commitment_mismatch' } }));
      }
      if (parsedDisc.data.reserveReveal && auction.reserveCommitment) {
        if (
          !verifyReserveCommitment(
            parsedDisc.data.reserveReveal.reservePrice.amount,
            parsedDisc.data.reserveReveal.reservePrice.currency,
            parsedDisc.data.reserveReveal.salt,
            auction.reserveCommitment,
          )
        ) {
          return err(resultErrors.make('AUCTIONS_RESULT_INVALID', { params: { reason: 'reserve_reveal_mismatch' } }));
        }
      }
      discEnv = dp.value.envelope;
      discPayload = parsedDisc.data;
    }

    // Idempotent dedupe on resultCid
    const existing = findResultByAuction(ctx.tx, auction.id);
    if (existing && existing.data.resultCid === envelope.cid) {
      return ok({
        resultId: existing.id,
        role: existing.data.role,
        accepted: true,
        ...(existing.data.deals[0]?.dealId ? { dealId: existing.data.deals[0].dealId } : {}),
      });
    }

    const principal = ctx.actor.id;
    const isSeller = principal === auction.sellerId;
    const isWinner = discPayload !== undefined && principal === discPayload.winnerId;
    const role: AuctionResultData['role'] = isSeller ? 'seller' : isWinner ? 'winner' : 'bidder';
    const resultId = p.resultId ?? ctx.ids.next();

    let state: AuctionResultData['state'];
    let failReason: AuctionResultData['failReason'];
    const deals: AuctionResultData['deals'] = [];
    let dealId: string | undefined;

    if (p.outcome === 'unsold') {
      state = 'unsold';
    } else if ((isSeller || isWinner) && discPayload && p.finalPrice) {
      // V09: check block either way before opening noncustodial Deal
      const blockCheck = ctx.ports[CLOSE_PORTS.blockCheck] as CloseBlockCheckPort | undefined;
      if (blockCheck?.isBlockedEither(auction.sellerId, discPayload.winnerId)) {
        state = 'failed';
        failReason = 'blocked';
      } else {
        state = 'pending_deal';
        const dealOpener = ctx.ports[CLOSE_PORTS.dealOpener] as DealOpenerPort | undefined;
        if (dealOpener) {
          const opened = dealOpener.openDeal(ctx.tx, {
            contextRef: { type: 'auction_result', id: resultId },
            contextCid: envelope.cid,
            sellerId: auction.sellerId,
            buyerId: discPayload.winnerId,
            price: p.finalPrice,
          });
          if (opened.ok) {
            dealId = opened.value.dealId;
            state = 'awaiting_payment';
            deals.push({
              buyerId: discPayload.winnerId,
              dealId,
              contextRef: { type: 'auction_result', id: resultId },
              kind: 'original',
              status: 'opened',
            });
          }
        }
      }
    } else {
      state = 'recorded';
    }

    const record: AuctionResultData = {
      id: resultId,
      tenantId: ctx.tenantId,
      auctionId: auction.id,
      termsCid: p.termsCid,
      sellerId: auction.sellerId,
      ...(auction.listingId ? { listingId: auction.listingId } : {}),
      outcome: p.outcome,
      ...(p.unsoldReason ? { unsoldReason: p.unsoldReason } : {}),
      ...(discPayload?.winningBidId ? { winningBidId: discPayload.winningBidId } : {}),
      ...(discPayload?.winningBidCid ? { winningBidCid: discPayload.winningBidCid } : {}),
      ...(p.winnerAlias ? { winnerAlias: p.winnerAlias } : {}),
      ...(p.winnerCommitment ? { winnerCommitment: p.winnerCommitment } : {}),
      ...(discPayload ? { winnerId: discPayload.winnerId, winnerSalt: discPayload.salt } : {}),
      ...(p.finalPrice ? { finalPrice: p.finalPrice } : {}),
      reserveCheck: p.reserveCheck ?? (auction.reserveCommitment ? (p.outcome === 'won' ? 'met' : 'not_met') : 'none'),
      ...(p.reserveReveal ? { reserveReveal: p.reserveReveal } : discPayload?.reserveReveal ? { reserveReveal: discPayload.reserveReveal } : {}),
      ledgerHeadSeq: p.ledgerHeadSeq,
      ledgerHeadHash: p.ledgerHeadHash,
      closedAtHost: p.closedAtHost,
      resultCid: envelope.cid,
      ...(discEnv ? { disclosureCid: discEnv.cid } : {}),
      resultEnvelope: envelope,
      ...(discEnv ? { disclosureEnvelope: discEnv } : {}),
      role,
      state,
      ...(failReason ? { failReason } : {}),
      deals,
    };

    const put = ctx.tx.repo(resultRepo).put(resultId, record, { expectedRevision: existing?.revision ?? 0 });
    if (!put.ok) return put;

    ctx.emit(auctionClosedEvent, {
      aggregate: { type: 'auction', id: auction.id },
      revision: put.value.revision,
      payload: {
        auctionId: auction.id,
        resultId,
        sellerId: auction.sellerId,
        outcome: p.outcome,
        closedAtHost: p.closedAtHost,
        ledgerHeadSeq: p.ledgerHeadSeq,
        ledgerHeadHash: p.ledgerHeadHash,
      },
    });

    if (p.outcome === 'won' && p.winnerAlias && p.finalPrice) {
      ctx.emit(auctionWonEvent, {
        aggregate: { type: 'auction', id: auction.id },
        revision: put.value.revision,
        payload: {
          auctionId: auction.id,
          resultId,
          sellerId: auction.sellerId,
          ...(discPayload ? { winnerId: discPayload.winnerId } : {}),
          winnerAlias: p.winnerAlias,
          finalPrice: p.finalPrice,
          ...(discPayload?.winningBidId ? { winningBidId: discPayload.winningBidId } : {}),
        },
      });
    } else if (p.outcome === 'unsold' && p.unsoldReason) {
      ctx.emit(auctionUnsoldEvent, {
        aggregate: { type: 'auction', id: auction.id },
        revision: put.value.revision,
        payload: {
          auctionId: auction.id,
          ...(auction.listingId ? { listingId: auction.listingId } : {}),
          resultId,
          sellerId: auction.sellerId,
          reason: p.unsoldReason,
        },
      });
    }

    return ok({
      resultId,
      role,
      accepted: true,
      ...(dealId ? { dealId } : {}),
    });
  },
});

export const receiveStatementCommand = defineCommand({
  name: 'auctions.result.receive_statement',
  module: CLOSE_MODULE_ID,
  capability: CAP_RESULT_RECEIVE,
  input: receiveStatementInput,
  output: receiveStatementOutput,
  idempotent: true,
  surface: 'vault',
  auth: 'required',
  handler(ctx, input) {
    if (ctx.actor.kind === 'anonymous' || !ctx.actor.id) return err(appError('UNAUTHENTICATED'));
    const parsed = parseResultEnvelope(input.envelope);
    if (!parsed.ok) return parsed;
    const { strict, envelope } = parsed.value;
    const verified = verifyProtocolEnvelope(strict);
    if (!verified.ok) return err(resultErrors.make('AUCTIONS_RESULT_INVALID', { params: { reason: 'sig_invalid' } }));

    const blockCheck = ctx.ports[CLOSE_PORTS.blockCheck] as CloseBlockCheckPort | undefined;

    if (envelope.type === NON_PAYMENT_REPORT_STATEMENT_TYPE) {
      const rp = nonPaymentReportPayloadSchema.safeParse(envelope.payload);
      if (!rp.success) return err(resultErrors.make('AUCTIONS_RESULT_INVALID'));
      const row = (rp.data.resultId ? ctx.tx.repo(resultRepo).get(rp.data.resultId) : undefined) ?? findResultByCid(ctx.tx, rp.data.resultCid);
      if (!row) return err(appError('NOT_FOUND'));
      if (verified.value.author !== row.data.sellerId || verified.value.signerKey !== row.data.sellerId) {
        quarantineResultStatement(ctx, row.data.auctionId, envelope.cid, envelope.type, 'signer_not_seller', envelope);
        return err(resultErrors.make('AUCTIONS_RESULT_INVALID', { params: { reason: 'signer_not_seller' } }));
      }
      if (row.data.nonPaymentReportCid === envelope.cid) {
        return ok({ resultId: row.id, accepted: true, state: row.data.state });
      }
      const nextState = row.data.state === 'awaiting_payment' ? 'non_payment' : row.data.state;
      const put = ctx.tx.repo(resultRepo).put(
        row.id,
        { ...row.data, state: nextState, nonPaymentReportCid: envelope.cid },
        { expectedRevision: row.revision },
      );
      if (!put.ok) return put;
      if (row.data.winnerId) {
        ctx.emit(resultNonPaymentEvent, {
          aggregate: { type: 'auction_result', id: row.id },
          revision: put.value.revision,
          payload: {
            resultId: row.id,
            auctionId: row.data.auctionId,
            sellerId: row.data.sellerId,
            winnerId: row.data.winnerId,
            reportCid: envelope.cid,
          },
        });
      }
      return ok({ resultId: row.id, accepted: true, state: nextState });
    }

    if (envelope.type === SECOND_CHANCE_CANDIDATES_STATEMENT_TYPE) {
      const rp = secondChanceCandidatesPayloadSchema.safeParse(envelope.payload);
      if (!rp.success) return err(resultErrors.make('AUCTIONS_RESULT_INVALID'));
      const row = (rp.data.resultId ? ctx.tx.repo(resultRepo).get(rp.data.resultId) : undefined) ?? findResultByCid(ctx.tx, rp.data.resultCid);
      if (!row) return err(appError('NOT_FOUND'));
      const auction = ctx.tx.repo(auctionRepo).get(row.data.auctionId)?.data;
      if (!auction || verified.value.author !== auction.hostKeyId || verified.value.signerKey !== auction.hostKeyId) {
        quarantineResultStatement(ctx, row.data.auctionId, envelope.cid, envelope.type, 'signer_not_host', envelope);
        return err(resultErrors.make('AUCTIONS_RESULT_INVALID'));
      }
      const put = ctx.tx.repo(resultRepo).put(
        row.id,
        {
          ...row.data,
          candidatesEnvelope: envelope,
          secondChance: {
            ...(row.data.secondChance ?? { candidatesCid: envelope.cid, candidates: rp.data.entries }),
            candidatesCid: envelope.cid,
            candidates: rp.data.entries,
          },
        },
        { expectedRevision: row.revision },
      );
      if (!put.ok) return put;
      return ok({ resultId: row.id, accepted: true, state: row.data.state });
    }

    if (envelope.type === SECOND_CHANCE_OFFER_STATEMENT_TYPE) {
      const rp = secondChanceOfferPayloadSchema.safeParse(envelope.payload);
      if (!rp.success) return err(resultErrors.make('AUCTIONS_RESULT_INVALID'));
      const row = (rp.data.resultId ? ctx.tx.repo(resultRepo).get(rp.data.resultId) : undefined) ?? findResultByCid(ctx.tx, rp.data.resultCid);
      if (!row) return err(appError('NOT_FOUND'));
      if (verified.value.author !== row.data.sellerId || verified.value.signerKey !== row.data.sellerId) {
        quarantineResultStatement(ctx, row.data.auctionId, envelope.cid, envelope.type, 'signer_not_seller', envelope);
        return err(resultErrors.make('AUCTIONS_RESULT_INVALID'));
      }
      // V09: candidate vault drops offers from a blocked seller
      if (blockCheck?.isBlockedEither(ctx.actor.id, row.data.sellerId)) {
        return err(appError('BLOCKED_PARTY'));
      }
      if (rp.data.candidateId !== ctx.actor.id) {
        return err(resultErrors.make('AUCTIONS_RESULT_INVALID', { params: { reason: 'candidate_mismatch' } }));
      }
      const put = ctx.tx.repo(resultRepo).put(
        row.id,
        {
          ...row.data,
          role: 'candidate',
          state: 'second_chance_offered',
          secondChance: {
            candidatesCid: rp.data.candidatesCid,
            candidates: [{ candidateId: rp.data.candidateId, lastVisibleBid: rp.data.price }],
            candidateId: rp.data.candidateId,
            price: rp.data.price,
            offerCid: envelope.cid,
            expiresAt: rp.data.expiresAt,
            status: 'offered',
          },
        },
        { expectedRevision: row.revision },
      );
      if (!put.ok) return put;
      ctx.emit(resultSecondChanceOfferedEvent, {
        aggregate: { type: 'auction_result', id: row.id },
        revision: put.value.revision,
        payload: {
          resultId: row.id,
          auctionId: row.data.auctionId,
          sellerId: row.data.sellerId,
          candidateId: rp.data.candidateId,
          price: rp.data.price,
          offerCid: envelope.cid,
          expiresAt: rp.data.expiresAt,
        },
      });
      return ok({ resultId: row.id, accepted: true, state: 'second_chance_offered' as const });
    }

    if (envelope.type === SECOND_CHANCE_RESPONSE_STATEMENT_TYPE) {
      const rp = secondChanceResponsePayloadSchema.safeParse(envelope.payload);
      if (!rp.success) return err(resultErrors.make('AUCTIONS_RESULT_INVALID'));
      const all = ctx.tx.repo(resultRepo).query({ limit: 500 });
      const row = rp.data.resultId
        ? ctx.tx.repo(resultRepo).get(rp.data.resultId)
        : all.ok
          ? all.value.items.find((r) => r.data.secondChance?.offerCid === rp.data.offerCid)
          : undefined;
      if (!row || !row.data.secondChance || row.data.secondChance.offerCid !== rp.data.offerCid) {
        return err(appError('NOT_FOUND'));
      }
      const sc = row.data.secondChance;
      if (!sc.candidateId || verified.value.author !== sc.candidateId || verified.value.signerKey !== sc.candidateId) {
        quarantineResultStatement(ctx, row.data.auctionId, envelope.cid, envelope.type, 'signer_not_candidate', envelope);
        return err(resultErrors.make('AUCTIONS_RESULT_INVALID'));
      }
      // V06: response must arrive within 48h + 5m by seller clock
      if (sc.expiresAt && ctx.clock.now() > parseIso(sc.expiresAt) + SECOND_CHANCE_RESPONSE_GRACE_MS) {
        return err(appError('EXPIRED'));
      }

      if (rp.data.accept && sc.price) {
        const ctxId = secondChanceContextId(rp.data.offerCid);
        const deals = [...row.data.deals];
        let nextState: AuctionResultData['state'] = 'pending_deal';
        const dealOpener = ctx.ports[CLOSE_PORTS.dealOpener] as DealOpenerPort | undefined;
        if (dealOpener) {
          const opened = dealOpener.openDeal(ctx.tx, {
            contextRef: { type: 'auction_result', id: ctxId },
            contextCid: envelope.cid,
            sellerId: row.data.sellerId,
            buyerId: sc.candidateId,
            price: sc.price,
          });
          if (opened.ok) {
            nextState = 'awaiting_payment';
            deals.push({
              buyerId: sc.candidateId,
              dealId: opened.value.dealId,
              contextRef: { type: 'auction_result', id: ctxId },
              kind: 'second_chance',
              status: 'opened',
            });
          }
        }
        const put = ctx.tx.repo(resultRepo).put(
          row.id,
          {
            ...row.data,
            state: nextState,
            deals,
            secondChance: { ...sc, responseCid: envelope.cid, status: 'accepted' },
          },
          { expectedRevision: row.revision },
        );
        if (!put.ok) return put;
        return ok({ resultId: row.id, accepted: true, state: nextState });
      }

      const put = ctx.tx.repo(resultRepo).put(
        row.id,
        {
          ...row.data,
          state: 'failed',
          failReason: 'declined',
          secondChance: { ...sc, responseCid: envelope.cid, status: 'declined' },
        },
        { expectedRevision: row.revision },
      );
      if (!put.ok) return put;
      return ok({ resultId: row.id, accepted: true, state: 'failed' as const });
    }

    return err(resultErrors.make('AUCTIONS_RESULT_INVALID', { params: { reason: 'unknown_statement_type' } }));
  },
});

export const reportNonPaymentCommand = defineCommand({
  name: 'auctions.result.report_non_payment',
  module: CLOSE_MODULE_ID,
  capability: CAP_RESULT_REPORT_NON_PAYMENT,
  input: reportNonPaymentInput,
  output: reportNonPaymentOutput,
  idempotent: true,
  deliveryEligible: true,
  surface: 'vault',
  auth: 'required',
  resource: (i) => ({ type: 'auction_result', id: i.resultId }),
  handler(ctx, input) {
    if (ctx.actor.kind === 'anonymous' || !ctx.actor.id) return err(appError('UNAUTHENTICATED'));
    const repo = ctx.tx.repo(resultRepo);
    const row = repo.get(input.resultId);
    if (!row) return err(appError('NOT_FOUND'));
    const d = row.data;
    if (d.sellerId !== ctx.actor.id) return err(appError('FORBIDDEN'));
    if (row.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION'));

    // Idempotent if already reported
    if (d.state === 'non_payment' && d.nonPaymentReportCid) {
      return ok({
        resultId: d.id,
        revision: row.revision,
        reportCid: d.nonPaymentReportCid,
        syncState: { host: 'prepared' as const },
      });
    }
    if (d.state !== 'awaiting_payment' || !d.winnerId) {
      return err(resultErrors.make('AUCTIONS_NONPAYMENT_NOT_ALLOWED'));
    }

    // V04: day 3 to day 30 after closedAtHost, no acknowledged or final PaymentClaim on original Deal
    const ageMs = ctx.clock.now() - parseIso(d.closedAtHost);
    if (ageMs < NON_PAYMENT_MIN_AGE_MS || ageMs > NON_PAYMENT_MAX_AGE_MS) {
      return err(resultErrors.make('AUCTIONS_NONPAYMENT_NOT_ALLOWED'));
    }
    const origDeal = d.deals.find((dl) => dl.kind === 'original');
    const paymentPort = ctx.ports[CLOSE_PORTS.dealPaymentState] as DealPaymentStatePort | undefined;
    if (origDeal && paymentPort?.hasAcknowledgedOrFinalClaim(origDeal.dealId)) {
      return err(resultErrors.make('AUCTIONS_NONPAYMENT_NOT_ALLOWED'));
    }

    const moved = resultMachine.next(d.state, 'report_non_payment');
    if (!moved.ok) return moved;

    const signer = ctx.ports[CLOSE_PORTS.vaultSigner] as CloseEnvelopeSignerPort | undefined;
    const signedReport = signOrSynthesize(signer, {
      v: 1,
      type: NON_PAYMENT_REPORT_STATEMENT_TYPE,
      author: d.sellerId,
      createdAt: ctx.clock.iso(),
      seq: 1,
      prev: d.resultCid,
      payload: {
        resultCid: d.resultCid,
        resultId: d.id,
        ...(origDeal ? { dealId: origDeal.dealId } : {}),
        reportedAt: ctx.clock.iso(),
      },
      ext: { stream: resultStreamOf(d.auctionId) },
    });
    if (!signedReport.ok) return signedReport;

    const put = repo.put(
      d.id,
      { ...d, state: 'non_payment', nonPaymentReportCid: signedReport.value.cid },
      { expectedRevision: row.revision },
    );
    if (!put.ok) return put;

    const auction = ctx.tx.repo(auctionRepo).get(d.auctionId)?.data;
    if (auction) {
      ctx.tx.sync.enqueue(auction.hostRelayId, {
        cid: signedReport.value.cid,
        type: NON_PAYMENT_REPORT_STATEMENT_TYPE,
        ref: signedReport.value.cid,
        body: { reportEnvelope: signedReport.value },
        sig: signedReport.value.sig,
      });
    }

    ctx.emit(resultNonPaymentEvent, {
      aggregate: { type: 'auction_result', id: d.id },
      revision: put.value.revision,
      payload: {
        resultId: d.id,
        auctionId: d.auctionId,
        sellerId: d.sellerId,
        winnerId: d.winnerId,
        reportCid: signedReport.value.cid,
      },
    });

    return ok({
      resultId: d.id,
      revision: put.value.revision,
      reportCid: signedReport.value.cid,
      syncState: { host: 'prepared' as const },
    });
  },
});

export const recordNonPaymentCommand = defineCommand({
  name: 'auctions.result.record_non_payment',
  module: CLOSE_MODULE_ID,
  capability: CAP_RESULT_RECORD_NON_PAYMENT,
  input: recordNonPaymentInput,
  output: recordNonPaymentOutput,
  idempotent: true,
  surface: 'relay',
  auth: 'required',
  handler(ctx, input) {
    const parsed = parseResultEnvelope(input.reportEnvelope);
    if (!parsed.ok) return parsed;
    const { strict, envelope } = parsed.value;
    if (envelope.type !== NON_PAYMENT_REPORT_STATEMENT_TYPE) {
      return err(resultErrors.make('AUCTIONS_RESULT_INVALID'));
    }
    const rp = nonPaymentReportPayloadSchema.safeParse(envelope.payload);
    if (!rp.success) return err(resultErrors.make('AUCTIONS_RESULT_INVALID'));

    const row = (rp.data.resultId ? ctx.tx.repo(resultRepo).get(rp.data.resultId) : undefined) ?? findResultByCid(ctx.tx, rp.data.resultCid);
    if (!row) return err(appError('NOT_FOUND'));
    const d = row.data;

    // V10: signed by sellerId, names this resultCid, host time day 3..30 after closedAtHost
    const verified = verifyProtocolEnvelope(strict);
    if (!verified.ok || verified.value.author !== d.sellerId || verified.value.signerKey !== d.sellerId || rp.data.resultCid !== d.resultCid) {
      return err(resultErrors.make('AUCTIONS_RESULT_INVALID'));
    }
    if (d.nonPaymentReportCid === envelope.cid && d.nonPaymentRecordedAt) {
      return ok({ resultId: d.id, recordedAt: d.nonPaymentRecordedAt });
    }
    if (d.outcome !== 'won' || d.state === 'voided' || !d.winnerId) {
      return err(resultErrors.make('AUCTIONS_NONPAYMENT_NOT_ALLOWED'));
    }
    const ageMs = ctx.clock.now() - parseIso(d.closedAtHost);
    if (ageMs < NON_PAYMENT_MIN_AGE_MS || ageMs > NON_PAYMENT_MAX_AGE_MS) {
      return err(resultErrors.make('AUCTIONS_NONPAYMENT_NOT_ALLOWED'));
    }

    const recordedAt = ctx.clock.iso();
    const put = ctx.tx.repo(resultRepo).put(
      d.id,
      { ...d, nonPaymentReportCid: envelope.cid, nonPaymentRecordedAt: recordedAt },
      { expectedRevision: row.revision },
    );
    if (!put.ok) return put;

    ctx.emit(resultNonPaymentEvent, {
      aggregate: { type: 'auction_result', id: d.id },
      revision: put.value.revision,
      payload: {
        resultId: d.id,
        auctionId: d.auctionId,
        sellerId: d.sellerId,
        winnerId: d.winnerId,
        reportCid: envelope.cid,
      },
    });

    return ok({ resultId: d.id, recordedAt });
  },
});

export const nominateSecondChanceCommand = defineCommand({
  name: 'auctions.result.nominate_second_chance',
  module: CLOSE_MODULE_ID,
  capability: CAP_RESULT_NOMINATE,
  input: nominateSecondChanceInput,
  output: nominateSecondChanceOutput,
  idempotent: true,
  surface: 'relay',
  auth: 'required',
  resource: (i) => ({ type: 'auction_result', id: i.resultId }),
  handler(ctx, input) {
    if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
    if (ctx.actor.kind !== 'system') return err(appError('FORBIDDEN'));

    const row = ctx.tx.repo(resultRepo).get(input.resultId);
    if (!row) return err(appError('NOT_FOUND'));
    const d = row.data;

    // Idempotent if already nominated for this reportCid
    if (d.candidatesEnvelope && d.nonPaymentReportCid === input.reportCid) {
      return ok({ candidates: d.candidatesEnvelope });
    }
    // V05: won, not voided, seller-signed non-payment report recorded, no earlier nomination
    if (d.outcome !== 'won' || d.state === 'voided' || !d.winnerId || d.nonPaymentReportCid !== input.reportCid || d.candidatesEnvelope) {
      return err(resultErrors.make('AUCTIONS_SECOND_CHANCE_NOT_ALLOWED'));
    }

    const auction = ctx.tx.repo(auctionRepo).get(d.auctionId)?.data;
    if (!auction) return err(appError('NOT_FOUND'));
    const allBids = loadAuctionBidRecords(ctx.tx, d.auctionId).map((r) => r.data);
    const reserveMinor = auction.reservePrice ? BigInt(auction.reservePrice.amount) : undefined;
    const entries = rankSecondChanceCandidates({
      bids: allBids,
      winnerId: d.winnerId,
      currency: auction.currency,
      ...(reserveMinor !== undefined ? { reserveMinor } : {}),
    });

    const hostSigner = ctx.ports[CLOSE_PORTS.hostSigner] as CloseEnvelopeSignerPort | undefined;
    const signedCandidates = signOrSynthesize(hostSigner, {
      v: 1,
      type: SECOND_CHANCE_CANDIDATES_STATEMENT_TYPE,
      author: auction.hostKeyId,
      createdAt: ctx.clock.iso(),
      seq: 3,
      prev: d.disclosureCid ?? d.resultCid,
      payload: {
        resultCid: d.resultCid,
        resultId: d.id,
        reportCid: input.reportCid,
        entries,
      },
      ext: { stream: resultStreamOf(d.auctionId) },
    });
    if (!signedCandidates.ok) return signedCandidates;

    const put = ctx.tx.repo(resultRepo).put(
      d.id,
      {
        ...d,
        candidatesEnvelope: signedCandidates.value,
        secondChance: {
          candidatesCid: signedCandidates.value.cid,
          candidates: entries,
        },
      },
      { expectedRevision: row.revision },
    );
    if (!put.ok) return put;

    return ok({ candidates: signedCandidates.value });
  },
});

export const offerSecondChanceCommand = defineCommand({
  name: 'auctions.result.offer_second_chance',
  module: CLOSE_MODULE_ID,
  capability: CAP_RESULT_OFFER_SECOND_CHANCE,
  input: offerSecondChanceInput,
  output: offerSecondChanceOutput,
  idempotent: true,
  deliveryEligible: true,
  surface: 'vault',
  auth: 'required',
  resource: (i) => ({ type: 'auction_result', id: i.resultId }),
  handler(ctx, input) {
    if (ctx.actor.kind === 'anonymous' || !ctx.actor.id) return err(appError('UNAUTHENTICATED'));
    const repo = ctx.tx.repo(resultRepo);
    const row = repo.get(input.resultId);
    if (!row) return err(appError('NOT_FOUND'));
    const d = row.data;
    if (d.sellerId !== ctx.actor.id) return err(appError('FORBIDDEN'));
    if (row.revision !== input.expectedRevision) return err(appError('CONFLICT_REVISION'));

    // Idempotent if same offer already recorded
    if (d.state === 'second_chance_offered' && d.secondChance?.offerCid && d.secondChance.candidateId === input.candidateId && d.secondChance.expiresAt) {
      return ok({
        resultId: d.id,
        revision: row.revision,
        offerCid: d.secondChance.offerCid,
        expiresAt: d.secondChance.expiresAt,
        syncState: { host: 'prepared' as const },
      });
    }

    // V08: state non_payment, candidate list present, no earlier offer, no active claim on original Deal
    if (d.state !== 'non_payment' || !d.secondChance || d.secondChance.candidatesCid !== input.candidatesCid || d.secondChance.offerCid) {
      return err(resultErrors.make('AUCTIONS_SECOND_CHANCE_NOT_ALLOWED'));
    }
    const origDeal = d.deals.find((dl) => dl.kind === 'original');
    const paymentPort = ctx.ports[CLOSE_PORTS.dealPaymentState] as DealPaymentStatePort | undefined;
    if (origDeal && paymentPort?.hasAnyActiveClaim(origDeal.dealId)) {
      return err(resultErrors.make('AUCTIONS_SECOND_CHANCE_NOT_ALLOWED'));
    }

    // Seller vault filters host-signed candidate list by its own blocks (F07.S02.M02)
    const blockCheck = ctx.ports[CLOSE_PORTS.blockCheck] as CloseBlockCheckPort | undefined;
    const unblocked = d.secondChance.candidates.filter((c) => !blockCheck?.isBlockedEither(d.sellerId, c.candidateId));
    const firstEligible = unblocked[0];
    if (!firstEligible) {
      // No candidate remains after block filter -> failed(no_candidate)
      repo.put(d.id, { ...d, state: 'failed', failReason: 'no_candidate' }, { expectedRevision: row.revision });
      return err(resultErrors.make('AUCTIONS_SECOND_CHANCE_NOT_ALLOWED', { params: { reason: 'no_candidate' } }));
    }
    if (blockCheck?.isBlockedEither(d.sellerId, input.candidateId)) {
      return err(appError('BLOCKED_PARTY'));
    }
    if (firstEligible.candidateId !== input.candidateId) {
      return err(resultErrors.make('AUCTIONS_SECOND_CHANCE_NOT_ALLOWED', { params: { reason: 'must_offer_first_unblocked' } }));
    }

    const expiresAt = new Date(ctx.clock.now() + SECOND_CHANCE_OFFER_TTL_MS).toISOString();
    const signer = ctx.ports[CLOSE_PORTS.vaultSigner] as CloseEnvelopeSignerPort | undefined;
    const signedOffer = signOrSynthesize(signer, {
      v: 1,
      type: SECOND_CHANCE_OFFER_STATEMENT_TYPE,
      author: d.sellerId,
      createdAt: ctx.clock.iso(),
      seq: 2,
      prev: d.nonPaymentReportCid ?? d.resultCid,
      payload: {
        resultCid: d.resultCid,
        resultId: d.id,
        candidatesCid: input.candidatesCid,
        candidateId: firstEligible.candidateId,
        price: firstEligible.lastVisibleBid,
        expiresAt,
      },
      ext: { stream: resultStreamOf(d.auctionId) },
    });
    if (!signedOffer.ok) return signedOffer;

    const put = repo.put(
      d.id,
      {
        ...d,
        state: 'second_chance_offered',
        secondChance: {
          ...d.secondChance,
          candidateId: firstEligible.candidateId,
          price: firstEligible.lastVisibleBid,
          offerCid: signedOffer.value.cid,
          expiresAt,
          status: 'offered',
        },
      },
      { expectedRevision: row.revision },
    );
    if (!put.ok) return put;

    const auction = ctx.tx.repo(auctionRepo).get(d.auctionId)?.data;
    if (auction) {
      ctx.tx.sync.enqueue(auction.hostRelayId, {
        cid: signedOffer.value.cid,
        type: SECOND_CHANCE_OFFER_STATEMENT_TYPE,
        ref: signedOffer.value.cid,
        body: { offerEnvelope: signedOffer.value },
        sig: signedOffer.value.sig,
      });
    }

    ctx.emit(resultSecondChanceOfferedEvent, {
      aggregate: { type: 'auction_result', id: d.id },
      revision: put.value.revision,
      payload: {
        resultId: d.id,
        auctionId: d.auctionId,
        sellerId: d.sellerId,
        candidateId: firstEligible.candidateId,
        price: firstEligible.lastVisibleBid,
        offerCid: signedOffer.value.cid,
        expiresAt,
      },
    });

    (ctx.ports[CLOSE_PORTS.notify] as CloseNotifyPort | undefined)?.dispatch({
      userDid: firstEligible.candidateId,
      channel: 'push',
      category: 'auctions',
      templateKey: 'notify.tpl.auctions.second_chance',
      ref: { type: 'auction', id: d.auctionId },
      collapseKey: `${d.auctionId}:sc`,
      hookSource: 'auction_host',
    });

    return ok({
      resultId: d.id,
      revision: put.value.revision,
      offerCid: signedOffer.value.cid,
      expiresAt,
      syncState: { host: 'prepared' as const },
    });
  },
});

export const respondSecondChanceCommand = defineCommand({
  name: 'auctions.result.respond_second_chance',
  module: CLOSE_MODULE_ID,
  capability: CAP_RESULT_RESPOND_SECOND_CHANCE,
  input: respondSecondChanceInput,
  output: respondSecondChanceOutput,
  idempotent: true,
  deliveryEligible: true,
  surface: 'vault',
  auth: 'required',
  resource: (i) => ({ type: 'auction_result', id: i.resultId }),
  handler(ctx, input) {
    if (ctx.actor.kind === 'anonymous' || !ctx.actor.id) return err(appError('UNAUTHENTICATED'));
    const repo = ctx.tx.repo(resultRepo);
    const row = repo.get(input.resultId);
    if (!row) return err(appError('NOT_FOUND'));
    const d = row.data;
    const sc = d.secondChance;
    if (!sc || sc.offerCid !== input.offerCid) return err(appError('NOT_FOUND'));
    if (sc.candidateId !== ctx.actor.id) return err(appError('FORBIDDEN'));

    // Idempotent if already responded
    if (sc.responseCid) {
      const scDeal = d.deals.find((dl) => dl.kind === 'second_chance');
      return ok({
        resultId: d.id,
        accepted: sc.status === 'accepted',
        responseCid: sc.responseCid,
        ...(scDeal ? { dealId: scDeal.dealId } : {}),
        syncState: { host: 'prepared' as const },
      });
    }
    if (d.state !== 'second_chance_offered') return err(appError('CONFLICT_STATE', { params: { state: d.state } }));

    // Block check
    const blockCheck = ctx.ports[CLOSE_PORTS.blockCheck] as CloseBlockCheckPort | undefined;
    if (blockCheck?.isBlockedEither(ctx.actor.id, d.sellerId)) {
      return err(appError('BLOCKED_PARTY'));
    }

    // V06: within 48h + 5m
    if (sc.expiresAt && ctx.clock.now() > parseIso(sc.expiresAt) + SECOND_CHANCE_RESPONSE_GRACE_MS) {
      return err(appError('EXPIRED'));
    }

    const signer = ctx.ports[CLOSE_PORTS.vaultSigner] as CloseEnvelopeSignerPort | undefined;
    const signedResp = signOrSynthesize(signer, {
      v: 1,
      type: SECOND_CHANCE_RESPONSE_STATEMENT_TYPE,
      author: ctx.actor.id,
      createdAt: ctx.clock.iso(),
      seq: 1,
      prev: input.offerCid,
      payload: {
        offerCid: input.offerCid,
        resultId: d.id,
        accept: input.accept,
      },
      ext: { stream: resultStreamOf(d.auctionId) },
    });
    if (!signedResp.ok) return signedResp;

    let dealId: string | undefined;
    let nextState: AuctionResultData['state'] = d.role === 'candidate' ? 'recorded' : 'failed';
    let nextRole = d.role;
    const deals = [...d.deals];

    if (input.accept && sc.price) {
      const ctxId = secondChanceContextId(input.offerCid);
      nextState = 'pending_deal';
      const dealOpener = ctx.ports[CLOSE_PORTS.dealOpener] as DealOpenerPort | undefined;
      if (dealOpener) {
        const opened = dealOpener.openDeal(ctx.tx, {
          contextRef: { type: 'auction_result', id: ctxId },
          contextCid: signedResp.value.cid,
          sellerId: d.sellerId,
          buyerId: ctx.actor.id,
          price: sc.price,
        });
        if (opened.ok) {
          dealId = opened.value.dealId;
          nextState = 'awaiting_payment';
          deals.push({
            buyerId: ctx.actor.id,
            dealId,
            contextRef: { type: 'auction_result', id: ctxId },
            kind: 'second_chance',
            status: 'opened',
          });
        }
      }
    } else if (d.role === 'candidate') {
      nextRole = 'bidder';
    }

    const put = repo.put(
      d.id,
      {
        ...d,
        role: nextRole,
        state: nextState,
        deals,
        secondChance: { ...sc, responseCid: signedResp.value.cid, status: input.accept ? 'accepted' : 'declined' },
      },
      { expectedRevision: row.revision },
    );
    if (!put.ok) return put;

    const auction = ctx.tx.repo(auctionRepo).get(d.auctionId)?.data;
    if (auction) {
      ctx.tx.sync.enqueue(auction.hostRelayId, {
        cid: signedResp.value.cid,
        type: SECOND_CHANCE_RESPONSE_STATEMENT_TYPE,
        ref: signedResp.value.cid,
        body: { responseEnvelope: signedResp.value },
        sig: signedResp.value.sig,
      });
    }

    return ok({
      resultId: d.id,
      accepted: input.accept,
      responseCid: signedResp.value.cid,
      ...(dealId ? { dealId } : {}),
      syncState: { host: 'prepared' as const },
    });
  },
});

export const freezeClosesCommand = defineCommand({
  name: 'auctions.result.freeze_closes',
  module: CLOSE_MODULE_ID,
  capability: CAP_RESULT_FREEZE,
  input: freezeClosesInput,
  output: freezeClosesOutput,
  idempotent: true,
  surface: 'relay',
  auth: 'required',
  handler(ctx, input) {
    if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
    if (ctx.actor.kind !== 'system') return err(appError('FORBIDDEN'));

    const page = ctx.tx.repo(auctionRepo).query({ limit: 500 });
    if (!page.ok) return page;
    const toMs = parseIso(input.lostWindow.to);
    const frozenAuctionIds: string[] = [];

    for (const row of page.value.items) {
      const d = row.data;
      if (d.status !== 'open' && d.status !== 'frozen') continue;
      if (parseIso(d.currentEndsAt) > toMs) continue;
      if (findResultByAuction(ctx.tx, d.id)) continue;
      const fr = freezeAuction(ctx, { auctionId: d.id, lostWindow: input.lostWindow, cause: 'close_possibly_lost' });
      if (!fr.ok) return fr;
      frozenAuctionIds.push(d.id);
    }
    return ok({ frozenAuctionIds });
  },
});

export const readoptResultCommand = defineCommand({
  name: 'auctions.result.readopt',
  module: CLOSE_MODULE_ID,
  capability: CAP_RESULT_READOPT,
  input: readoptResultInput,
  output: readoptResultOutput,
  idempotent: true,
  surface: 'relay',
  auth: 'required',
  handler(ctx, input) {
    const parsed = parseResultEnvelope(input.resultEnvelope);
    if (!parsed.ok) return parsed;
    const { strict, envelope } = parsed.value;
    if (envelope.type !== RESULT_STATEMENT_TYPE) {
      return err(resultErrors.make('AUCTIONS_RESULT_INVALID'));
    }
    const rp = resultStatementPayloadSchema.safeParse(envelope.payload);
    if (!rp.success) return err(resultErrors.make('AUCTIONS_RESULT_INVALID'));
    const p = rp.data;

    const auctionRow = ctx.tx.repo(auctionRepo).get(p.auctionId);
    if (!auctionRow) return err(appError('NOT_FOUND'));
    const auction = auctionRow.data;

    // V11: verify host's OWN signature against auction.hostKeyId and termsCid
    const verified = verifyProtocolEnvelope(strict);
    if (
      !verified.ok ||
      verified.value.author !== auction.hostKeyId ||
      verified.value.signerKey !== auction.hostKeyId ||
      verified.value.cid !== envelope.cid ||
      (auction.termsCid && p.termsCid !== auction.termsCid)
    ) {
      return err(resultErrors.make('AUCTIONS_RESULT_INVALID'));
    }

    // Parse & verify optional disclosure
    let discEnv: StoredProtocolEnvelope | undefined;
    let discPayload: { readonly winnerId: string; readonly salt: string; readonly winningBidCid: string; readonly winningBidId?: string } | undefined;
    if (input.disclosureEnvelope !== undefined) {
      const dp = parseResultEnvelope(input.disclosureEnvelope);
      if (!dp.ok) return dp;
      const dv = verifyProtocolEnvelope(dp.value.strict);
      if (!dv.ok || dv.value.author !== auction.hostKeyId || dv.value.signerKey !== auction.hostKeyId) {
        return err(resultErrors.make('AUCTIONS_RESULT_INVALID'));
      }
      const parsedDisc = resultDisclosurePayloadSchema.safeParse(dp.value.envelope.payload);
      if (
        !parsedDisc.success ||
        parsedDisc.data.resultCid !== envelope.cid ||
        parsedDisc.data.auctionId !== auction.id ||
        !p.winnerCommitment ||
        !verifyWinnerCommitment(parsedDisc.data.winnerId, parsedDisc.data.salt, p.winnerCommitment)
      ) {
        return err(resultErrors.make('AUCTIONS_RESULT_INVALID'));
      }
      discEnv = dp.value.envelope;
      discPayload = parsedDisc.data;
    }

    // Idempotent if already readopted (or enrich stored host row with disclosure when seller returns it after bidder!)
    const existing = findResultByAuction(ctx.tx, auction.id);
    if (existing) {
      if (existing.data.resultCid !== envelope.cid) {
        return err(resultErrors.make('AUCTIONS_RESULT_INVALID', { params: { reason: 'conflicting_result' } }));
      }
      if (discEnv && discPayload && !existing.data.disclosureCid) {
        const upd = ctx.tx.repo(resultRepo).put(
          existing.id,
          {
            ...existing.data,
            winnerId: discPayload.winnerId,
            winnerSalt: discPayload.salt,
            winningBidCid: discPayload.winningBidCid,
            ...(discPayload.winningBidId ? { winningBidId: discPayload.winningBidId } : {}),
            disclosureCid: discEnv.cid,
            disclosureEnvelope: discEnv,
          },
          { expectedRevision: existing.revision },
        );
        if (!upd.ok) return upd;
      }
      return ok({ resultId: existing.id, readopted: true, auctionStatus: 'closed' as const });
    }

    // V11: auction MUST be frozen on this host, and closedAtHost inside freeze.lostWindow
    if (auction.status !== 'frozen' || !auction.freeze) {
      return err(appError('CONFLICT_STATE', { params: { state: auction.status } }));
    }
    const closedMs = parseIso(p.closedAtHost);
    const winFrom = parseIso(auction.freeze.lostWindow.from);
    const winTo = parseIso(auction.freeze.lostWindow.to);
    if (closedMs < winFrom || closedMs > winTo) {
      return err(resultErrors.make('AUCTIONS_RESULT_INVALID', { params: { reason: 'outside_lost_window' } }));
    }

    const leaseRes = ctx.tx.leases.acquire(leaseResourceOf(auction.id), `readopt:${ctx.correlationId}`, CLOSE_LEASE_TTL_MS);
    if (!leaseRes.ok) return leaseRes;

    const closedRes = markAuctionClosed(ctx.tx, {
      auctionId: auction.id,
      fenceToken: leaseRes.value.fence,
      readoptedResultCid: envelope.cid,
    });
    if (!closedRes.ok) return closedRes;

    const resultId = p.resultId ?? ctx.ids.next();
    const record: AuctionResultData = {
      id: resultId,
      tenantId: ctx.tenantId,
      auctionId: auction.id,
      termsCid: p.termsCid,
      sellerId: auction.sellerId,
      ...(auction.listingId ? { listingId: auction.listingId } : {}),
      outcome: p.outcome,
      ...(p.unsoldReason ? { unsoldReason: p.unsoldReason } : {}),
      ...(discPayload?.winningBidId ? { winningBidId: discPayload.winningBidId } : {}),
      ...(discPayload?.winningBidCid ? { winningBidCid: discPayload.winningBidCid } : {}),
      ...(p.winnerAlias ? { winnerAlias: p.winnerAlias } : {}),
      ...(p.winnerCommitment ? { winnerCommitment: p.winnerCommitment } : {}),
      ...(discPayload ? { winnerId: discPayload.winnerId, winnerSalt: discPayload.salt } : {}),
      ...(p.finalPrice ? { finalPrice: p.finalPrice } : {}),
      reserveCheck: p.reserveCheck ?? (p.outcome === 'won' ? 'met' : 'not_met'),
      ...(p.reserveReveal ? { reserveReveal: p.reserveReveal } : {}),
      ledgerHeadSeq: p.ledgerHeadSeq,
      ledgerHeadHash: p.ledgerHeadHash,
      closedAtHost: p.closedAtHost,
      resultCid: envelope.cid,
      ...(discEnv ? { disclosureCid: discEnv.cid } : {}),
      resultEnvelope: envelope,
      ...(discEnv ? { disclosureEnvelope: discEnv } : {}),
      role: 'host',
      state: p.outcome === 'won' ? 'recorded' : 'unsold',
      deals: [],
      readoptedAt: ctx.clock.iso(),
    };

    const put = ctx.tx.repo(resultRepo).put(resultId, record, { expectedRevision: 0 });
    if (!put.ok) return put;

    ctx.emit(auctionClosedEvent, {
      aggregate: { type: 'auction', id: auction.id },
      revision: closedRes.value.revision,
      payload: {
        auctionId: auction.id,
        resultId,
        sellerId: auction.sellerId,
        outcome: p.outcome,
        closedAtHost: p.closedAtHost,
        ledgerHeadSeq: p.ledgerHeadSeq,
        ledgerHeadHash: p.ledgerHeadHash,
      },
    });
    if (p.outcome === 'won' && p.winnerAlias && p.finalPrice) {
      ctx.emit(auctionWonEvent, {
        aggregate: { type: 'auction', id: auction.id },
        revision: put.value.revision,
        payload: {
          auctionId: auction.id,
          resultId,
          sellerId: auction.sellerId,
          ...(discPayload ? { winnerId: discPayload.winnerId } : {}),
          winnerAlias: p.winnerAlias,
          finalPrice: p.finalPrice,
          ...(discPayload?.winningBidId ? { winningBidId: discPayload.winningBidId } : {}),
        },
      });
    } else if (p.outcome === 'unsold' && p.unsoldReason) {
      ctx.emit(auctionUnsoldEvent, {
        aggregate: { type: 'auction', id: auction.id },
        revision: put.value.revision,
        payload: {
          auctionId: auction.id,
          ...(auction.listingId ? { listingId: auction.listingId } : {}),
          resultId,
          sellerId: auction.sellerId,
          reason: p.unsoldReason,
        },
      });
    }

    return ok({ resultId, readopted: true, auctionStatus: 'closed' as const });
  },
});

// ------------------------------------------------------------------ Queries (2)

export const getResultQuery = defineQuery({
  name: 'auctions.result.get',
  module: CLOSE_MODULE_ID,
  capability: CAP_RESULT_READ_PUBLIC,
  input: getResultInput,
  output: getResultOutput,
  surface: 'both',
  auth: 'public',
  handler(ctx: QueryContext, input) {
    const row = findResultByAuction(ctx.tx, input.auctionId);
    if (!row) return err(appError('NOT_FOUND'));
    const d = row.data;
    const isParty =
      ctx.actor.kind !== 'anonymous' &&
      ctx.actor.id !== undefined &&
      (ctx.actor.id === d.sellerId || (d.winnerId !== undefined && ctx.actor.id === d.winnerId));

    return ok({
      result: {
        id: d.id,
        auctionId: d.auctionId,
        termsCid: d.termsCid,
        outcome: d.outcome,
        ...(d.unsoldReason ? { unsoldReason: d.unsoldReason } : {}),
        ...(d.finalPrice ? { finalPrice: d.finalPrice } : {}),
        ...(d.winnerAlias ? { winnerAlias: d.winnerAlias } : {}),
        ...(d.winnerCommitment ? { winnerCommitment: d.winnerCommitment } : {}),
        reserveCheck: d.reserveCheck,
        ...(d.unsoldReason === 'reserve_not_met' && d.reserveReveal ? { reserveReveal: d.reserveReveal } : {}),
        ledgerHeadSeq: d.ledgerHeadSeq,
        ledgerHeadHash: d.ledgerHeadHash,
        closedAtHost: d.closedAtHost,
        resultCid: d.resultCid,
        ...(isParty && d.winnerId ? { winnerId: d.winnerId } : {}),
        ...(isParty ? { deals: d.deals, state: d.state } : {}),
        ...(isParty && d.hostVoid ? { hostVoid: d.hostVoid } : {}),
      },
    });
  },
});

export const verifyResultQuery = defineQuery({
  name: 'auctions.result.verify',
  module: CLOSE_MODULE_ID,
  capability: CAP_RESULT_READ_OWN,
  input: verifyResultInput,
  output: verifyResultOutput,
  surface: 'vault',
  auth: 'required',
  handler(ctx: QueryContext, input) {
    if (ctx.actor.kind === 'anonymous' || !ctx.actor.id) return err(appError('UNAUTHENTICATED'));
    const principal = ctx.actor.id;
    const row = findResultByAuction(ctx.tx, input.auctionId);
    if (!row) return err(appError('NOT_FOUND'));
    const d = row.data;
    const auction = ctx.tx.repo(auctionRepo).get(d.auctionId)?.data;

    // 1. Verify host signature over public result
    let signatureOk = false;
    const parsedRes = parseResultEnvelope(d.resultEnvelope);
    if (parsedRes.ok) {
      const v = verifyProtocolEnvelope(parsedRes.value.strict);
      signatureOk =
        v.ok &&
        v.value.cid === d.resultCid &&
        (!auction || (v.value.author === auction.hostKeyId && v.value.signerKey === auction.hostKeyId));
    }

    // 2. Verify optional disclosure signature + winnerCommitment + reserveReveal commitment
    let disclosureOk: boolean | undefined;
    if (d.disclosureEnvelope && d.winnerId && d.winnerSalt && d.winnerCommitment) {
      const parsedDisc = parseResultEnvelope(d.disclosureEnvelope);
      if (parsedDisc.ok) {
        const dv = verifyProtocolEnvelope(parsedDisc.value.strict);
        const sigMatch =
          dv.ok && (!auction || (dv.value.author === auction.hostKeyId && dv.value.signerKey === auction.hostKeyId));
        const commitMatch = verifyWinnerCommitment(d.winnerId, d.winnerSalt, d.winnerCommitment);
        const reserveMatch =
          !d.reserveReveal ||
          !auction?.reserveCommitment ||
          verifyReserveCommitment(
            d.reserveReveal.reservePrice.amount,
            d.reserveReveal.reservePrice.currency,
            d.reserveReveal.salt,
            auction.reserveCommitment,
          );
        disclosureOk = sigMatch && commitMatch && reserveMatch;
      } else {
        disclosureOk = false;
      }
    }

    // 3. Check ledger head & own receipts consistency
    const allBids = loadAuctionBidRecords(ctx.tx, d.auctionId).map((r) => r.data);
    const ledger = allBids.filter((b) => b.seq !== undefined);
    const ownReceipts = allBids.filter((b) => b.bidderId === principal && b.receiptCid !== undefined);
    const chainCheck = verifyBidLedgerChain(ledger, ownReceipts);

    let ledgerHeadConsistentWithMyReceipts = chainCheck.consistentWithReceipts;
    let mismatchSeq = chainCheck.firstBrokenSeq;
    if (ledgerHeadConsistentWithMyReceipts && ledger.length > 0) {
      const last = ledger[ledger.length - 1]!;
      if (last.seq !== d.ledgerHeadSeq || last.hash !== d.ledgerHeadHash) {
        ledgerHeadConsistentWithMyReceipts = false;
        mismatchSeq = last.seq;
      }
    }
    for (const r of ownReceipts) {
      if (r.seq !== undefined && r.seq > d.ledgerHeadSeq) {
        ledgerHeadConsistentWithMyReceipts = false;
        mismatchSeq = mismatchSeq === undefined ? r.seq : Math.min(mismatchSeq, r.seq);
      }
    }

    return ok({
      signatureOk,
      ...(disclosureOk !== undefined ? { disclosureOk } : {}),
      ledgerHeadConsistentWithMyReceipts,
      ...(mismatchSeq !== undefined ? { mismatchSeq } : {}),
    });
  },
});

// ------------------------------------------------------------------ Subscribers (7)

function findResultForDealContext(scope: ReadScope, contextId: string): StoredRecord<AuctionResultData> | undefined {
  const direct = scope.repo(resultRepo).get(contextId);
  if (direct) return direct;
  const page = scope.repo(resultRepo).query({ limit: 500 });
  if (!page.ok) return undefined;
  return page.value.items.find(
    (r) =>
      r.data.deals.some((dl) => dl.contextRef.id === contextId) ||
      (r.data.secondChance?.offerCid !== undefined && secondChanceContextId(r.data.secondChance.offerCid) === contextId),
  );
}

export const onDealOpenedCloseSubscriber = defineSubscriber({
  name: 'auctions.close_deal_opened',
  module: CLOSE_MODULE_ID,
  events: [closeDealOpenedView],
  handler(ctx, env) {
    if (env.payload.contextRef.type !== 'auction_result') return ok(undefined);
    const row = findResultForDealContext(ctx.tx, env.payload.contextRef.id);
    if (!row) return ok(undefined);
    const d = row.data;
    const isSecondChance = d.id !== env.payload.contextRef.id;
    const exists = d.deals.some((dl) => dl.dealId === env.payload.dealId);
    const deals = exists
      ? d.deals
      : [
          ...d.deals,
          {
            buyerId: env.payload.buyerId ?? (isSecondChance ? d.secondChance?.candidateId : d.winnerId) ?? d.sellerId,
            dealId: env.payload.dealId,
            contextRef: { type: 'auction_result' as const, id: env.payload.contextRef.id },
            kind: isSecondChance ? ('second_chance' as const) : ('original' as const),
            status: 'opened' as const,
          },
        ];
    const nextState = d.state === 'pending_deal' ? 'awaiting_payment' : d.state;
    const put = ctx.tx.repo(resultRepo).put(row.id, { ...d, deals, state: nextState }, { expectedRevision: row.revision });
    return put.ok ? ok(undefined) : put;
  },
});

export const onDealCompletedCloseSubscriber = defineSubscriber({
  name: 'auctions.close_deal_completed',
  module: CLOSE_MODULE_ID,
  events: [closeDealCompletedView],
  handler(ctx, env) {
    if (env.payload.contextRef.type !== 'auction_result') return ok(undefined);
    const row = findResultForDealContext(ctx.tx, env.payload.contextRef.id);
    if (!row) return ok(undefined);
    const d = row.data;
    const deals = d.deals.map((dl) => (dl.dealId === env.payload.dealId ? { ...dl, status: 'completed' as const } : dl));
    // On a voided result, record Deal completion without changing terminal voided state!
    const nextState = d.state === 'awaiting_payment' || d.state === 'non_payment' ? 'completed' : d.state;
    const put = ctx.tx.repo(resultRepo).put(row.id, { ...d, deals, state: nextState }, { expectedRevision: row.revision });
    return put.ok ? ok(undefined) : put;
  },
});

export const onDealCancelledCloseSubscriber = defineSubscriber({
  name: 'auctions.close_deal_cancelled',
  module: CLOSE_MODULE_ID,
  events: [closeDealCancelledView],
  handler(ctx, env) {
    if (env.payload.contextRef.type !== 'auction_result') return ok(undefined);
    const row = findResultForDealContext(ctx.tx, env.payload.contextRef.id);
    if (!row) return ok(undefined);
    const deals = row.data.deals.map((dl) => (dl.dealId === env.payload.dealId ? { ...dl, status: 'cancelled' as const } : dl));
    const put = ctx.tx.repo(resultRepo).put(row.id, { ...row.data, deals }, { expectedRevision: row.revision });
    return put.ok ? ok(undefined) : put;
  },
});

export const onPaymentExpiredCloseSubscriber = defineSubscriber({
  name: 'auctions.close_payment_expired',
  module: CLOSE_MODULE_ID,
  events: [closePaymentExpiredView],
  handler(ctx, env) {
    const page = ctx.tx.repo(resultRepo).query({ limit: 500 });
    if (!page.ok) return page;
    const row = page.value.items.find((r) => r.data.deals.some((dl) => dl.dealId === env.payload.dealId));
    if (!row) return ok(undefined);
    const deals = row.data.deals.map((dl) =>
      dl.dealId === env.payload.dealId ? { ...dl, status: 'payment_expired' as const } : dl,
    );
    const put = ctx.tx.repo(resultRepo).put(row.id, { ...row.data, deals }, { expectedRevision: row.revision });
    return put.ok ? ok(undefined) : put;
  },
});

export const onAuctionFrozenCloseSubscriber = defineSubscriber({
  name: 'auctions.close_auction_frozen',
  module: CLOSE_MODULE_ID,
  events: [closeAuctionFrozenView],
  handler(ctx, env) {
    const row = findResultByAuction(ctx.tx, env.payload.auctionId);
    if (!row || row.data.role === 'host') return ok(undefined);
    const closedMs = parseIso(row.data.closedAtHost);
    if (closedMs < parseIso(env.payload.lostWindow.from) || closedMs > parseIso(env.payload.lostWindow.to)) {
      return ok(undefined);
    }
    const auction = ctx.tx.repo(auctionRepo).get(env.payload.auctionId)?.data;
    const transport = ctx.ports[CLOSE_PORTS.readoptTransport] as ReadoptTransportPort | undefined;
    if (auction && transport) {
      transport.sendReadopt(auction.hostRelayId, {
        resultEnvelope: row.data.resultEnvelope,
        ...(row.data.disclosureEnvelope ? { disclosureEnvelope: row.data.disclosureEnvelope } : {}),
      });
    }
    return ok(undefined);
  },
});

export const onResultVoidedCloseSubscriber = defineSubscriber({
  name: 'auctions.close_result_voided',
  module: CLOSE_MODULE_ID,
  events: [closeResultVoidedView],
  handler(ctx, env) {
    const row = findResultByAuction(ctx.tx, env.payload.auctionId);
    if (!row) return ok(undefined);
    const d = row.data;
    if (d.hostVoid?.voidCid === env.payload.voidCid) return ok(undefined);

    // Crucial invariant: NO vault applies a void over an acknowledged or final payment, and a void NEVER cancels a Deal!
    const paymentPort = ctx.ports[CLOSE_PORTS.dealPaymentState] as DealPaymentStatePort | undefined;
    const hasPaidDeal =
      d.state === 'completed' ||
      d.deals.some((dl) => dl.status === 'completed' || paymentPort?.hasAcknowledgedOrFinalClaim(dl.dealId) === true);

    if (hasPaidDeal) {
      const put = ctx.tx.repo(resultRepo).put(
        row.id,
        {
          ...d,
          hostVoid: {
            voidCid: env.payload.voidCid,
            reason: env.payload.reason,
            appliedAs: 'void_after_payment',
          },
        },
        { expectedRevision: row.revision },
      );
      return put.ok ? ok(undefined) : put;
    }

    // Withdraw any outstanding second-chance offer when voided
    const nextSecondChance =
      d.secondChance && d.secondChance.status === 'offered'
        ? { ...d.secondChance, status: 'withdrawn' as const }
        : d.secondChance;

    const put = ctx.tx.repo(resultRepo).put(
      row.id,
      {
        ...d,
        state: 'voided',
        ...(nextSecondChance ? { secondChance: nextSecondChance } : {}),
        hostVoid: {
          voidCid: env.payload.voidCid,
          reason: env.payload.reason,
          appliedAs: 'voided',
        },
      },
      { expectedRevision: row.revision },
    );
    return put.ok ? ok(undefined) : put;
  },
});

export const onDeletionCompletedCloseSubscriber = defineSubscriber({
  name: 'auctions.close_deletion_completed',
  module: CLOSE_MODULE_ID,
  events: [closeDeletionCompletedView],
  handler(ctx, env) {
    const did = env.payload.did;
    const pseudonym = env.payload.pseudonym ?? `deleted:${env.payload.requestId ?? 'erased'}`;
    if (!did) return ok(undefined);
    const repo = ctx.tx.repo(resultRepo);
    const page = repo.query({ limit: 500 });
    if (!page.ok) return page;
    for (const row of page.value.items) {
      const d = row.data;
      const touched =
        d.sellerId === did ||
        d.winnerId === did ||
        d.deals.some((dl) => dl.buyerId === did) ||
        d.secondChance?.candidateId === did ||
        d.secondChance?.candidates.some((c) => c.candidateId === did) === true;
      if (!touched) continue;
      const put = repo.put(
        row.id,
        {
          ...d,
          sellerId: d.sellerId === did ? pseudonym : d.sellerId,
          ...(d.winnerId ? { winnerId: d.winnerId === did ? pseudonym : d.winnerId } : {}),
          deals: d.deals.map((dl) => (dl.buyerId === did ? { ...dl, buyerId: pseudonym } : dl)),
          ...(d.secondChance
            ? {
                secondChance: {
                  ...d.secondChance,
                  ...(d.secondChance.candidateId
                    ? { candidateId: d.secondChance.candidateId === did ? pseudonym : d.secondChance.candidateId }
                    : {}),
                  candidates: d.secondChance.candidates.map((c) =>
                    c.candidateId === did ? { ...c, candidateId: pseudonym } : c,
                  ),
                },
              }
            : {}),
          pseudonymized: true,
        },
        { expectedRevision: row.revision },
      );
      if (!put.ok) return put;
    }
    return ok(undefined);
  },
});

export const closeCommands = [
  determineResultCommand,
  receiveResultCommand,
  receiveStatementCommand,
  reportNonPaymentCommand,
  recordNonPaymentCommand,
  nominateSecondChanceCommand,
  offerSecondChanceCommand,
  respondSecondChanceCommand,
  freezeClosesCommand,
  readoptResultCommand,
] as const;

export const closeQueries = [getResultQuery, verifyResultQuery] as const;

export const closeSubscribers = [
  onDealOpenedCloseSubscriber,
  onDealCompletedCloseSubscriber,
  onDealCancelledCloseSubscriber,
  onPaymentExpiredCloseSubscriber,
  onAuctionFrozenCloseSubscriber,
  onResultVoidedCloseSubscriber,
  onDeletionCompletedCloseSubscriber,
] as const;

export const closeDefinitions = [...closeCommands, ...closeQueries, ...closeSubscribers] as const;
