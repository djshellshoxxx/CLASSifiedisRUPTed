// F04.S02.M02 vault side: ingest host-signed extensions (auctions.extension.receive), list the cached history and
// preview the soft close. Vaults never create extensions (PS-038-05.R03); everything is verified against the terms held.
import {
  appError,
  err,
  isTimestamp,
  ok,
  parseIso,
  type AppError,
  type CommandContext,
  type MetricsRegistry,
  type QueryContext,
  type ReadScope,
  type Result,
  type WriteScope,
} from '@classrup/kernel';
import { QUARANTINE_CAP_PER_AUCTION, rulesFor, SOFT_CLOSE_RULES_VERSION, type SoftCloseRules } from './constants.ts';
import { SNIPING_PORTS, type AuctionContextPort, type AuctionExtensionContext } from './ports.ts';
import { chainStateOf, decideExtension, extensionsLeft, invalidExtension, type ChainState } from './rules.ts';
import {
  auctionExtendedEvent,
  extensionQuarantineRepo,
  extensionRecordId,
  extensionRepo,
  quarantineRecordId,
  type ExtensionData,
  type ExtensionView,
  type ListExtensionsOutput,
  type PreviewExtensionOutput,
  type ReceiveExtensionInput,
  type ReceiveExtensionOutput,
} from './schema.ts';
import { emptyMeta, floorUuidV7ToHour, loadExtensions, loadMeta, saveMeta } from './store.ts';
import { parseExtensionEnvelope, sameEnvelope, verifyExtension, type ParsedExtension, type Rejection } from './verify.ts';

export type ReceiveContext = Pick<CommandContext, 'actor' | 'tenantId' | 'tx' | 'ports' | 'emit' | 'clock' | 'ids' | 'log' | 'correlationId'>;

function contextPortOf(ports: CommandContext['ports']): Result<AuctionContextPort, AppError> {
  const p = ports[SNIPING_PORTS.auctions] as AuctionContextPort | undefined;
  return p ? ok(p) : err(appError('DEPENDENCY_UNAVAILABLE', { params: { port: 'auctions' } }));
}

function quarantineCounter(ports: CommandContext['ports']): void {
  // Vault-local counter only: nothing is exported or sent from a vault (OBS-7).
  (ports[SNIPING_PORTS.metrics] as MetricsRegistry | undefined)
    ?.counter({ name: 'classrup_auctions_extension_quarantined_total', help: 'Extensions quarantined by this vault.' })
    .inc();
}

/** Last verified state of one auction's extension chain, from stored verified rows (a vault never trusts a projection). */
function chainOf(scope: ReadScope, terms: AuctionExtensionContext): Result<{ chain: ChainState; rows: ExtensionData[] }, AppError> {
  const loaded = loadExtensions(scope, terms.auctionId);
  if (!loaded.ok) return loaded;
  const rows = loaded.value.map((r) => r.data);
  return ok({ chain: chainStateOf(terms.scheduledEndsAt, rows), rows });
}

function rejectionOutput(chain: ChainState, code = 'AUCTIONS_EXTENSION_INVALID'): ReceiveExtensionOutput {
  return { accepted: false, quarantined: true, code, currentEndsAt: chain.endsAt };
}

function retain(tx: WriteScope, terms: AuctionExtensionContext, parsed: ParsedExtension, reason: string, nowIso: string): Result<void, AppError> {
  const repo = tx.repo(extensionQuarantineRepo);
  const id = quarantineRecordId(terms.auctionId, parsed.envelope.cid);
  if (repo.get(id)) return ok(undefined);
  const page = repo.query({ where: { auction: terms.auctionId }, limit: QUARANTINE_CAP_PER_AUCTION + 1 });
  if (!page.ok) return page;
  if (page.value.items.length >= QUARANTINE_CAP_PER_AUCTION) return ok(undefined); // bounded: surplus evidence is dropped, never stored
  const put = repo.put(id, { auctionId: terms.auctionId, statementCid: parsed.envelope.cid, seq: parsed.envelope.seq, reason, receivedAt: nowIso, envelope: parsed.envelope }, { expectedRevision: 0 });
  if (!put.ok) return put;
  // Retained evidence needs a retention anchor of its own, otherwise an auction without any accepted extension would
  // keep its evidence forever (RET-EVIDENCE bound): the anchor is the receipt of the first evidence.
  if (!loadMeta(tx, terms.auctionId)) {
    const anchored = saveMeta(tx, emptyMeta(terms.auctionId, nowIso));
    if (!anchored.ok) return anchored;
  }
  return ok(undefined);
}

function acceptVerified(ctx: ReceiveContext, terms: AuctionExtensionContext, rules: SoftCloseRules, parsed: ParsedExtension): Result<ExtensionData, AppError> {
  const { envelope } = parsed;
  const p = envelope.payload;
  const row: ExtensionData = {
    id: floorUuidV7ToHour(ctx.ids.next()),
    tenantId: ctx.tenantId,
    auctionId: terms.auctionId,
    termsCid: terms.termsCid,
    seq: p.seq,
    triggerBidSeq: p.triggerBidSeq,
    previousEndsAt: p.previousEndsAt,
    newEndsAt: p.newEndsAt,
    hostTime: p.hostTime,
    rulesVersion: p.rulesVersion,
    hostSignature: envelope.sig,
    statementCid: envelope.cid,
    envelope,
  };
  const put = ctx.tx.repo(extensionRepo).put(extensionRecordId(terms.auctionId, p.seq), row, { expectedRevision: 0 });
  if (!put.ok) return put;
  const meta = loadMeta(ctx.tx, terms.auctionId);
  const saved = saveMeta(ctx.tx, { ...(meta ?? emptyMeta(terms.auctionId, p.hostTime)), extensionCount: p.seq, readOnlyImport: false, anchorAt: meta?.finalizedAt && meta.finalizedAt > p.hostTime ? meta.finalizedAt : p.hostTime });
  if (!saved.ok) return saved;
  // The local event is derived from the verified statement (N17); the vault never emits one from an unverified envelope.
  ctx.emit(auctionExtendedEvent, {
    aggregate: { type: 'auction', id: terms.auctionId },
    revision: put.value.revision,
    payload: {
      auctionId: terms.auctionId,
      seq: p.seq,
      triggerBidSeq: p.triggerBidSeq,
      previousEndsAt: p.previousEndsAt,
      newEndsAt: p.newEndsAt,
      extensionsLeft: extensionsLeft(rules, p.seq),
      hostTime: p.hostTime,
    },
  });
  return ok(row);
}

/**
 * auctions.extension.receive: verify a host-signed extension from a bid receipt or the history and apply it to the
 * cache, or quarantine it and keep the last verified end (V06). Duplicates (same statement cid) are idempotent.
 * Unattributable input is an error and never stored; attributable-but-invalid input is a successful quarantine outcome
 * so that the quarantine record and local counter commit.
 */
export function receiveExtension(ctx: ReceiveContext, input: ReceiveExtensionInput): Result<ReceiveExtensionOutput, AppError> {
  if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
  const parsedRes = parseExtensionEnvelope(input.envelope);
  if (!parsedRes.ok) return parsedRes;
  const parsed = parsedRes.value;
  const portRes = contextPortOf(ctx.ports);
  if (!portRes.ok) return portRes;
  // ERR-4: an auction this vault holds no terms for is indistinguishable from a missing one.
  const terms = portRes.value.get(ctx.tx, parsed.envelope.payload.auctionId);
  if (!terms) return err(appError('NOT_FOUND'));

  const state = chainOf(ctx.tx, terms);
  if (!state.ok) return state;
  // A redelivery is accepted only when it is the very statement already stored; a different body that merely copies a
  // stored cid has not been verified and falls through to full verification (and quarantine).
  const dup = state.value.rows.find((r) => r.statementCid === parsed.envelope.cid);
  if (dup && sameEnvelope(dup.envelope, parsed.envelope)) return ok({ accepted: true, currentEndsAt: state.value.chain.endsAt });

  const nowIso = ctx.clock.iso();
  const verdict = verifyExtension(parsed, terms, state.value.chain);
  if (!verdict.ok) return quarantine(ctx, terms, parsed, verdict.error, state.value.chain, nowIso);

  const rules = rulesFor(terms.softCloseRulesVersion) as SoftCloseRules; // verifyExtension already refused unknown rules
  const accepted = acceptVerified(ctx, terms, rules, parsed);
  if (!accepted.ok) return accepted;
  const removed = ctx.tx.repo(extensionQuarantineRepo).get(quarantineRecordId(terms.auctionId, parsed.envelope.cid));
  if (removed) {
    const rm = ctx.tx.repo(extensionQuarantineRepo).remove(removed.id, { expectedRevision: removed.revision });
    if (!rm.ok) return rm;
  }
  const promoted = promoteRetained(ctx, terms, rules);
  if (!promoted.ok) return promoted;
  return ok({ accepted: true, currentEndsAt: promoted.value });
}

function quarantine(ctx: ReceiveContext, terms: AuctionExtensionContext, parsed: ParsedExtension, rej: Rejection, chain: ChainState, nowIso: string): Result<ReceiveExtensionOutput, AppError> {
  quarantineCounter(ctx.ports);
  ctx.log.warn('auction.extension.quarantined', { auctionId: terms.auctionId, reason: rej.reason, correlationId: ctx.correlationId });
  if (rej.hostSigned) {
    const kept = retain(ctx.tx, terms, parsed, rej.reason, nowIso);
    if (!kept.ok) return kept;
  }
  return ok(rejectionOutput(chain));
}

/** After a seq is accepted, retained host-signed successors are re-evaluated; the loop is bounded by the cap of 30. */
function promoteRetained(ctx: ReceiveContext, terms: AuctionExtensionContext, rules: SoftCloseRules): Result<string, AppError> {
  const repo = ctx.tx.repo(extensionQuarantineRepo);
  for (let guard = 0; guard < rules.maxExtensions; guard++) {
    const state = chainOf(ctx.tx, terms);
    if (!state.ok) return state;
    const next = state.value.chain.lastSeq + 1;
    const page = repo.query({ where: { seq: `${terms.auctionId}\u0001${String(next).padStart(2, '0')}` }, limit: QUARANTINE_CAP_PER_AUCTION });
    if (!page.ok) return page;
    let advanced = false;
    for (const rec of page.value.items) {
      const reparsed = parseExtensionEnvelope(rec.data.envelope as unknown as Record<string, unknown>);
      if (!reparsed.ok) continue;
      const verdict = verifyExtension(reparsed.value, terms, state.value.chain);
      if (!verdict.ok) continue;
      const accepted = acceptVerified(ctx, terms, rules, reparsed.value);
      if (!accepted.ok) return accepted;
      const rm = repo.remove(rec.id, { expectedRevision: rec.revision });
      if (!rm.ok) return rm;
      advanced = true;
      break;
    }
    if (!advanced) return ok(state.value.chain.endsAt);
  }
  const final = chainOf(ctx.tx, terms);
  return final.ok ? ok(final.value.chain.endsAt) : final;
}

function viewOf(rec: { readonly data: ExtensionData; readonly revision: number }): ExtensionView {
  return { ...rec.data, revision: rec.revision };
}

/** auctions.extension.list: public read of the verified history (relay) or the vault cache; no personal data. */
export function listExtensions(ctx: Pick<QueryContext, 'tx' | 'ports'>, auctionId: string): Result<ListExtensionsOutput, AppError> {
  const portRes = contextPortOf(ctx.ports);
  if (!portRes.ok) return portRes;
  const terms = portRes.value.get(ctx.tx, auctionId);
  if (!terms) return err(appError('NOT_FOUND'));
  const loaded = loadExtensions(ctx.tx, auctionId);
  if (!loaded.ok) return loaded;
  const rules = rulesFor(terms.softCloseRulesVersion);
  const meta = loadMeta(ctx.tx, auctionId);
  return ok({
    items: loaded.value.map(viewOf),
    extensionsLeft: rules ? extensionsLeft(rules, loaded.value.length) : 0,
    rulesVersion: terms.softCloseRulesVersion || SOFT_CLOSE_RULES_VERSION,
    final: meta?.final === true || terms.status === 'closed',
    readOnly: meta?.readOnlyImport === true,
  });
}

/**
 * auctions.extension.preview: what a qualifying bid at `hostTime` would do. Informational only (the host decides from its
 * own clock in apply), so a caller-supplied hostTime is allowed here and never reaches a decision that is stored.
 */
export function previewExtension(ctx: Pick<QueryContext, 'tx' | 'ports' | 'clock'>, auctionId: string, hostTime: string | undefined): Result<PreviewExtensionOutput, AppError> {
  const portRes = contextPortOf(ctx.ports);
  if (!portRes.ok) return portRes;
  const terms = portRes.value.get(ctx.tx, auctionId);
  if (!terms) return err(appError('NOT_FOUND'));
  const rules = rulesFor(terms.softCloseRulesVersion);
  if (!rules) return err(invalidExtension('rules_unknown'));
  // the terms come from a port: a malformed scheduled end is a coded error, never a thrown RangeError (ERR-3)
  if (!isTimestamp(terms.scheduledEndsAt)) return err(appError('PRECONDITION_FAILED', { params: { reason: 'invalid_terms' } }));
  const state = chainOf(ctx.tx, terms);
  if (!state.ok) return state;
  const at = hostTime ?? ctx.clock.iso();
  if (!isTimestamp(at)) return err(appError('VALIDATION_FAILED', { fields: [{ path: 'hostTime', code: 'INVALID_TIMESTAMP' }] }));
  const hostMs = Math.max(parseIso(at), state.value.chain.lastHostTime === null ? Number.NEGATIVE_INFINITY : parseIso(state.value.chain.lastHostTime));
  const endMs = parseIso(state.value.chain.endsAt);
  const decision = decideExtension({ rules, triggerKind: 'manual', hasVisibleAmount: true, hostTimeMs: hostMs, currentEndsAtMs: endMs, extensionCount: state.value.rows.length });
  const remainingMs = Math.max(0, endMs - hostMs);
  const left = extensionsLeft(rules, state.value.rows.length);
  const inFinalWindow = remainingMs > 0 && remainingMs <= rules.windowMs;
  return ok({
    inFinalWindow,
    remainingMs,
    ...(decision.extend ? { wouldExtendTo: new Date(decision.newEndsAtMs).toISOString() } : {}),
    extensionsLeft: left,
  });
}
