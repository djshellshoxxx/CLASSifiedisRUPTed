// F04.S02.M02 host side: decide and record an extension inside the bid transaction (PS-038-02, -03, -04.R01, -06).
// The caller (F04.S01.M02 bid path) owns the unit of work and the per-auction lease; any Err returned here means the
// whole bid transaction must roll back, so a bid is never accepted without its extension decision (PS-038-06.R02/partial).
import { verifyProtocolEnvelope } from '@classrup/federation';
import {
  appError,
  err,
  isTimestamp,
  ok,
  parseIso,
  type AppError,
  type CommandContext,
  type Result,
} from '@classrup/kernel';
import { rulesFor, extensionStreamOf, EXTENSION_STATEMENT_TYPE, MAX_EXTENSION_ENVELOPE_BYTES, type SoftCloseRules } from './constants.ts';
import {
  SNIPING_PORTS,
  type AuctionContextPort,
  type AuctionEndAdjusterPort,
  type AuctionExtensionContext,
  type HostSignerPort,
} from './ports.ts';
import {
  checkHistoryShape,
  chainStateOf,
  decideExtension,
  effectiveHostTimeMs,
  extensionsLeft,
} from './rules.ts';
import {
  auctionExtendedEvent,
  extensionCapReachedEvent,
  extensionEnvelopeSchema,
  extensionRecordId,
  extensionRepo,
  type ApplyExtensionOutput,
  type ExtensionData,
  type ExtensionEnvelope,
  type ExtensionMeta,
  type TriggerKind,
} from './schema.ts';
import { emptyMeta, floorUuidV7ToHour, loadExtensions, loadMeta, saveMeta } from './store.ts';

const ENCODER = new TextEncoder();

export interface ApplyExtensionCommandInput {
  readonly auctionId: string;
  readonly triggerBidSeq: number;
  readonly triggerKind: TriggerKind;
  readonly hasVisibleAmount: boolean;
  readonly hostTime: string;
  readonly fenceToken: number;
}

/** The slice of CommandContext this module needs, so the bid transaction can call apply with its own context. */
export type ApplyContext = Pick<CommandContext, 'actor' | 'tenantId' | 'tx' | 'ports' | 'emit' | 'clock' | 'ids' | 'log' | 'correlationId'>;

export interface HostPorts {
  readonly auctions: AuctionContextPort;
  readonly endAdjuster: AuctionEndAdjusterPort;
  readonly signer: HostSignerPort;
}

function unavailable(port: string): AppError {
  return appError('DEPENDENCY_UNAVAILABLE', { params: { port } });
}

function precondition(reason: string, extra: Readonly<Record<string, unknown>> = {}): AppError {
  return appError('PRECONDITION_FAILED', { params: { reason, ...extra } });
}

export function hostPortsOf(ports: CommandContext['ports']): Result<HostPorts, AppError> {
  const auctions = ports[SNIPING_PORTS.auctions] as AuctionContextPort | undefined;
  const endAdjuster = ports[SNIPING_PORTS.endAdjuster] as AuctionEndAdjusterPort | undefined;
  const signer = ports[SNIPING_PORTS.hostSigner] as HostSignerPort | undefined;
  if (!auctions) return err(unavailable('auctions'));
  if (!endAdjuster) return err(unavailable('endAdjuster'));
  if (!signer) return err(unavailable('hostSigner'));
  return ok({
    auctions,
    endAdjuster,
    signer,
  });
}

function msOf(iso: string | undefined): number | undefined {
  if (iso === undefined || !isTimestamp(iso)) return undefined;
  return parseIso(iso);
}

function replay(row: ExtensionData, rules: SoftCloseRules): ApplyExtensionOutput {
  return { extended: true, seq: row.seq, newEndsAt: row.newEndsAt, extensionsLeft: extensionsLeft(rules, row.seq), extension: row.envelope };
}

function hasExactDraftExt(ext: ExtensionEnvelope['ext'], expectedStream: string): boolean {
  const keys = Object.keys(ext);
  return keys.length === 1 && keys[0] === 'stream' && ext.stream === expectedStream;
}

function envelopeMatchesDraft(signed: ExtensionEnvelope, expected: { author: string; seq: number; prev: string | null; createdAt: string; stream: string; payload: ExtensionEnvelope['payload'] }): boolean {
  const a = signed.payload;
  const b = expected.payload;
  return (
    signed.author === expected.author &&
    signed.seq === expected.seq &&
    signed.prev === expected.prev &&
    signed.createdAt === expected.createdAt &&
    signed.type === EXTENSION_STATEMENT_TYPE &&
    hasExactDraftExt(signed.ext, expected.stream) &&
    a.auctionId === b.auctionId &&
    a.termsCid === b.termsCid &&
    a.seq === b.seq &&
    a.triggerBidSeq === b.triggerBidSeq &&
    a.previousEndsAt === b.previousEndsAt &&
    a.newEndsAt === b.newEndsAt &&
    a.hostTime === b.hostTime &&
    a.rulesVersion === b.rulesVersion
  );
}

/**
 * In-transaction core of auctions.extension.apply (PS-038-02, -06). The host bid transaction (F04.S01.M02) calls it with its
 * own context, holding the auction lease; it decides from host data only (PS-038-02.R01), signs the extension with the host
 * key, adjusts the end with compare-and-set and stores the immutable row in the same unit of work (PS-038-06.R02/R03).
 * Repeating it for the same trigger returns the stored extension (PS-038-06.R01). The caller is trusted code of the same
 * process; the command entry point (commands.ts) enforces the system-only capability for everything that goes through the bus.
 */
export function applyExtension(ctx: ApplyContext, input: ApplyExtensionCommandInput): Result<ApplyExtensionOutput, AppError> {
  const hp = hostPortsOf(ctx.ports);
  if (!hp.ok) return hp;
  const { auctions, endAdjuster, signer } = hp.value;

  const auction: AuctionExtensionContext | undefined = auctions.get(ctx.tx, input.auctionId);
  if (!auction) return err(appError('NOT_FOUND'));
  const rules = rulesFor(auction.softCloseRulesVersion);
  if (!rules) return err(precondition('unsupported_rules_version'));

  const loaded = loadExtensions(ctx.tx, input.auctionId);
  if (!loaded.ok) return loaded;
  const rows = loaded.value.map((r) => r.data);

  // PS-038-06.R01: repeated apply for one triggering bid returns the existing extension and never adds a second.
  const existing = rows.find((r) => r.triggerBidSeq === input.triggerBidSeq);
  if (existing) return ok(replay(existing, rules));

  if (auction.status !== 'open') return err(appError('CONFLICT_STATE', { params: { state: auction.status } }));
  const meta = loadMeta(ctx.tx, input.auctionId);
  if (meta?.final) return err(appError('CONFLICT_STATE', { params: { state: 'closed' } }));
  // A trigger is decided once, with the host time of its own bid. A replay of a trigger that was decided without an
  // extension, or a bid older than the newest decided one, must never be decided again later with a later host time.
  if (meta?.lastTriggerBidSeq !== undefined && input.triggerBidSeq <= meta.lastTriggerBidSeq) {
    return ok({ extended: false, extensionsLeft: extensionsLeft(rules, rows.length) });
  }
  if (signer.keyId !== auction.hostKeyId) return err(precondition('host_key_mismatch'));

  // Fail closed on any inconsistency between the F04.S01.M01 projection and the extension chain it must equal.
  const shape = checkHistoryShape(auction.scheduledEndsAt, rules, auction.termsCid, rows);
  if (!shape.ok) return err(precondition('history_inconsistent', { issue: shape.error.issue }));
  const chain = chainStateOf(auction.scheduledEndsAt, rows);
  if (auction.currentEndsAt === undefined || auction.extensionCount === undefined) return err(precondition('auction_state_incomplete'));
  if (auction.currentEndsAt !== chain.endsAt || auction.extensionCount !== rows.length) return err(precondition('auction_state_mismatch'));

  const endsAtMs = msOf(chain.endsAt);
  const inputHostMs = msOf(input.hostTime);
  if (endsAtMs === undefined || inputHostMs === undefined) return err(precondition('invalid_time'));
  const ledgerMs = auction.lastLedgerAt === undefined ? undefined : msOf(auction.lastLedgerAt);
  if (auction.lastLedgerAt !== undefined && ledgerMs === undefined) return err(precondition('invalid_time'));
  const lastExtMs = chain.lastHostTime === null ? undefined : msOf(chain.lastHostTime);
  // The ledger time is the clamp that matters (a step of the wall clock backwards). The last extension's host time is
  // defence in depth only: for softclose-v1 it can never exceed the ledger time and cannot change a decision (after an
  // extension at least 120001 ms remain), so tests do not count it as coverage.
  const hostTimeMs = effectiveHostTimeMs(inputHostMs, ledgerMs, lastExtMs);

  const decision = decideExtension({
    rules,
    triggerKind: input.triggerKind,
    hasVisibleAmount: input.hasVisibleAmount,
    hostTimeMs,
    currentEndsAtMs: endsAtMs,
    extensionCount: rows.length,
  });
  if (!decision.extend) {
    // Remember that this trigger was decided, so that a replay cannot decide it again (PS-038-06.R01).
    const decided = saveMeta(ctx.tx, { ...(meta ?? emptyMeta(input.auctionId, new Date(hostTimeMs).toISOString())), lastTriggerBidSeq: input.triggerBidSeq });
    if (!decided.ok) return decided;
    if (decision.code === 'AUCTIONS_EXTENSION_LIMIT') {
      // The counter is incremented after commit by auctions.extension_cap_observed, so a rolled back bid leaves no count.
      // Its own aggregate (the bookkeeping row) keeps the revision sequence of the auction aggregate untouched.
      ctx.emit(extensionCapReachedEvent, {
        aggregate: { type: 'auction_extension_meta', id: input.auctionId },
        revision: decided.value,
        payload: { auctionId: input.auctionId, triggerBidSeq: input.triggerBidSeq },
      });
    }
    return ok({ extended: false, extensionsLeft: extensionsLeft(rules, rows.length) });
  }

  const hostTime = new Date(hostTimeMs).toISOString();
  const previousEndsAt = chain.endsAt;
  const newEndsAt = new Date(decision.newEndsAtMs).toISOString();
  const payload: ExtensionEnvelope['payload'] = {
    auctionId: input.auctionId,
    termsCid: auction.termsCid,
    seq: decision.seq,
    triggerBidSeq: input.triggerBidSeq,
    previousEndsAt,
    newEndsAt,
    hostTime,
    rulesVersion: rules.version,
  };
  const draft = {
    v: 1,
    type: EXTENSION_STATEMENT_TYPE,
    author: auction.hostKeyId,
    createdAt: hostTime,
    seq: decision.seq,
    prev: chain.lastCid,
    payload,
    ext: { stream: extensionStreamOf(input.auctionId) },
  };
  const signedRes = signer.signEnvelope(draft);
  if (!signedRes.ok) return err(appError('DEPENDENCY_UNAVAILABLE', { params: { port: 'hostSigner', code: signedRes.error.code } }));
  const signedParsed = extensionEnvelopeSchema.safeParse(signedRes.value);
  if (!signedParsed.success || !envelopeMatchesDraft(signedParsed.data, { ...draft, stream: draft.ext.stream })) return err(appError('INTERNAL'));
  const envelope = signedParsed.data;
  const serialized = JSON.stringify(envelope);
  if (ENCODER.encode(serialized).length > MAX_EXTENSION_ENVELOPE_BYTES) return err(appError('INTERNAL'));
  // Defence in depth: a signature that vaults would quarantine must never be stored or returned in a receipt.
  const selfCheck = verifyProtocolEnvelope(serialized);
  if (!selfCheck.ok || selfCheck.value.author !== auction.hostKeyId || selfCheck.value.signerKey !== auction.hostKeyId || selfCheck.value.cid !== envelope.cid) {
    return err(appError('DEPENDENCY_UNAVAILABLE', { params: { port: 'hostSigner', code: 'FED_SIGNATURE_INVALID' } }));
  }

  // adjust_end is a compare-and-set on extensionCount and the fence token (V04, PS-038-02.R02).
  const adjusted = endAdjuster.adjustEnd(ctx.tx, {
    auctionId: input.auctionId,
    newEndsAt,
    expectedExtensionCount: rows.length,
    fenceToken: input.fenceToken,
  });
  if (!adjusted.ok) return adjusted;
  if (adjusted.value.auctionId !== input.auctionId || adjusted.value.currentEndsAt !== newEndsAt || adjusted.value.extensionCount !== decision.seq) {
    return err(appError('INTERNAL'));
  }

  const row: ExtensionData = {
    id: floorUuidV7ToHour(ctx.ids.next()),
    tenantId: ctx.tenantId,
    auctionId: input.auctionId,
    termsCid: auction.termsCid,
    seq: decision.seq,
    triggerBidSeq: input.triggerBidSeq,
    previousEndsAt,
    newEndsAt,
    hostTime,
    rulesVersion: rules.version,
    hostSignature: envelope.sig,
    statementCid: envelope.cid,
    envelope,
  };
  // Unique (tenant, auction, seq): the record id carries the sequence, so a concurrent writer gets CONFLICT_REVISION.
  const put = ctx.tx.repo(extensionRepo).put(extensionRecordId(input.auctionId, decision.seq), row, { expectedRevision: 0 });
  if (!put.ok) return put;

  const nextMeta: ExtensionMeta = { ...(meta ?? emptyMeta(input.auctionId, hostTime)), extensionCount: decision.seq, anchorAt: hostTime, lastTriggerBidSeq: input.triggerBidSeq };
  const saved = saveMeta(ctx.tx, nextMeta);
  if (!saved.ok) return saved;

  const left = extensionsLeft(rules, decision.seq);
  ctx.emit(auctionExtendedEvent, {
    aggregate: { type: 'auction', id: input.auctionId },
    revision: adjusted.value.revision ?? put.value.revision,
    payload: {
      auctionId: input.auctionId,
      seq: decision.seq,
      triggerBidSeq: input.triggerBidSeq,
      previousEndsAt,
      newEndsAt,
      extensionsLeft: left,
      hostTime,
    },
  });
  // The info log, alert and extension counter are emitted after commit by the auctions.extension_observed consumer, so a
  // rolled-back bid transaction never leaves a log line, an operator alert or a count behind.
  return ok({ extended: true, seq: decision.seq, newEndsAt, extensionsLeft: left, extension: envelope });
}
