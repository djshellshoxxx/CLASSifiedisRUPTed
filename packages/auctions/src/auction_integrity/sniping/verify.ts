// F04.S02.M02 vault-side verification (V06, PS-038-02.R04, PS-038-05.R03): strict parse, host-key signature through the
// F11.S01.M03 federation exports, rules version, terms binding, sequence, previous end and window. No custom crypto.
import { appError, err, ok, parseIso, type AppError, type Result } from '@classrup/kernel';
import { parseStrict, verifyProtocolEnvelope, type StrictParsedEnvelope } from '@classrup/federation';
import { jsonWithinBudget } from './bounds.ts';
import { EXTENSION_SCHEMA_ID, MAX_EXTENSION_ENVELOPE_BYTES, extensionStreamOf, rulesFor } from './constants.ts';
import type { AuctionExtensionContext } from './ports.ts';
import { invalidExtension, type ChainState } from './rules.ts';
import { extensionEnvelopeSchema, type ExtensionData, type ExtensionEnvelope } from './schema.ts';

const ENCODER = new TextEncoder();
const EXTENSION_TYPE_FAMILY = /^classrup\.auctions\.extension\/v(\d+)$/;

export interface ParsedExtension {
  readonly strict: StrictParsedEnvelope;
  readonly envelope: ExtensionEnvelope;
}

/**
 * Parses an envelope given as object or JSON text. Unattributable input (not JSON, oversized, wrong shape or another
 * statement type) is an error and is never stored; an unknown schema version maps to UNSUPPORTED_SCHEMA_VERSION.
 */
export function parseExtensionEnvelope(input: string | Readonly<Record<string, unknown>>): Result<ParsedExtension, AppError> {
  let text: string;
  if (typeof input === 'string') {
    text = input;
  } else {
    // bound the object BEFORE serializing it: huge, deep or cyclic input must not cost more than the budget
    if (!jsonWithinBudget(input, MAX_EXTENSION_ENVELOPE_BYTES)) return err(invalidExtension('oversized'));
    try {
      const s = JSON.stringify(input);
      if (typeof s !== 'string') return err(invalidExtension('not_serializable'));
      text = s;
    } catch {
      return err(invalidExtension('not_serializable'));
    }
  }
  if (ENCODER.encode(text).length > MAX_EXTENSION_ENVELOPE_BYTES) return err(invalidExtension('oversized'));
  const strict = parseStrict(text);
  if (!strict.ok) return err(invalidExtension('not_strict_json'));
  const raw = strict.value as Record<string, unknown>;
  const type = raw['type'];
  if (typeof type === 'string' && type !== EXTENSION_SCHEMA_ID) {
    const m = EXTENSION_TYPE_FAMILY.exec(type);
    if (m) return err(appError('UNSUPPORTED_SCHEMA_VERSION', { params: { type } }));
    return err(invalidExtension('wrong_statement_type'));
  }
  if (raw['v'] !== undefined && raw['v'] !== 1) return err(appError('UNSUPPORTED_SCHEMA_VERSION', { params: { v: String(raw['v']).slice(0, 8) } }));
  const parsed = extensionEnvelopeSchema.safeParse(raw);
  if (!parsed.success) return err(invalidExtension('schema'));
  return ok({ strict: strict.value, envelope: parsed.data });
}

export type RejectReason =
  | 'host_key_mismatch'
  | 'signature_invalid'
  | 'auction_mismatch'
  | 'rules_unknown'
  | 'rules_version_mismatch'
  | 'terms_mismatch'
  | 'envelope_inconsistent'
  | 'duration_invalid'
  | 'window_invalid'
  | 'seq_gap'
  | 'seq_conflict'
  | 'previous_end_mismatch'
  | 'chain_mismatch'
  | 'trigger_regression'
  | 'time_regression';

export interface Rejection {
  readonly reason: RejectReason;
  /** True when the host signature verified: the envelope is host-signed evidence worth retaining (bounded). */
  readonly hostSigned: boolean;
}

export interface VerifiedExtension {
  readonly envelope: ExtensionEnvelope;
}

/** Terms as a vault holds them (F04.S01.M01 verified terms); only these fields are read. */
export type VerifyTerms = Pick<AuctionExtensionContext, 'auctionId' | 'hostKeyId' | 'termsCid' | 'softCloseRulesVersion'>;

function reject(reason: RejectReason, hostSigned: boolean): Result<never, Rejection> {
  return err({ reason, hostSigned });
}

/**
 * V06: signature verifies against hostKeyId, rules version equals the terms' softCloseRulesVersion, seq is the next
 * expected, previousEndsAt equals the last verified end and newEndsAt is previousEndsAt plus the fixed extension.
 * Signature and host key are checked first so that only host-signed envelopes are ever retained as evidence.
 */
export function verifyExtension(parsed: ParsedExtension, terms: VerifyTerms, chain: ChainState): Result<VerifiedExtension, Rejection> {
  const { envelope, strict } = parsed;
  if (envelope.author !== terms.hostKeyId) return reject('host_key_mismatch', false);
  const sig = verifyProtocolEnvelope(strict);
  if (!sig.ok) return reject('signature_invalid', false);
  if (sig.value.author !== terms.hostKeyId || sig.value.signerKey !== terms.hostKeyId) return reject('host_key_mismatch', false);
  if (sig.value.cid !== envelope.cid) return reject('signature_invalid', false);

  const p = envelope.payload;
  if (p.auctionId !== terms.auctionId) return reject('auction_mismatch', true);
  const rules = rulesFor(terms.softCloseRulesVersion);
  if (!rules) return reject('rules_unknown', true);
  if (p.rulesVersion !== terms.softCloseRulesVersion) return reject('rules_version_mismatch', true);
  if (p.termsCid !== terms.termsCid) return reject('terms_mismatch', true);
  if (envelope.ext.stream !== extensionStreamOf(p.auctionId) || envelope.seq !== p.seq || envelope.createdAt !== p.hostTime) {
    return reject('envelope_inconsistent', true);
  }
  if (p.seq > rules.maxExtensions) return reject('seq_gap', true);
  const prevEnd = parseIso(p.previousEndsAt);
  const newEnd = parseIso(p.newEndsAt);
  if (newEnd - prevEnd !== rules.extensionMs) return reject('duration_invalid', true);
  const remaining = prevEnd - parseIso(p.hostTime);
  if (remaining <= 0 || remaining > rules.windowMs) return reject('window_invalid', true);

  const expected = chain.lastSeq + 1;
  if (p.seq > expected) return reject('seq_gap', true);
  if (p.seq < expected) return reject('seq_conflict', true);
  if (p.previousEndsAt !== chain.endsAt) return reject('previous_end_mismatch', true);
  if (envelope.prev !== chain.lastCid) return reject('chain_mismatch', true);
  // The host numbers its bids: every extension is triggered by a strictly later bid than the previous extension.
  if (chain.lastTriggerBidSeq !== null && p.triggerBidSeq <= chain.lastTriggerBidSeq) return reject('trigger_regression', true);
  // Defence in depth only: the window and previous-end checks above already make this unreachable for softclose-v1.
  if (chain.lastHostTime !== null && parseIso(p.hostTime) < parseIso(chain.lastHostTime)) return reject('time_regression', true);
  return ok({ envelope });
}

/** Structural equality of two parsed envelopes (same members, same values, order ignored); used to tell a redelivery from a forgery. */
export function sameEnvelope(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a as object).sort();
  const kb = Object.keys(b as object).sort();
  if (ka.length !== kb.length || ka.some((k, i) => k !== kb[i])) return false;
  return ka.every((k) => sameEnvelope((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

/** True when every stored column equals the signed envelope it claims to cache (a row can never say more than the host signed). */
export function rowMatchesEnvelope(row: ExtensionData): boolean {
  const e = row.envelope;
  const p = e.payload;
  return (
    row.auctionId === p.auctionId &&
    row.termsCid === p.termsCid &&
    row.seq === p.seq &&
    row.triggerBidSeq === p.triggerBidSeq &&
    row.previousEndsAt === p.previousEndsAt &&
    row.newEndsAt === p.newEndsAt &&
    row.hostTime === p.hostTime &&
    row.rulesVersion === p.rulesVersion &&
    row.hostSignature === e.sig &&
    row.statementCid === e.cid
  );
}

export interface RejectedRow {
  readonly row: ExtensionData;
  readonly reason: RejectReason | 'row_mismatch' | 'unparseable';
  readonly hostSigned: boolean;
}

export interface HistoryVerification {
  readonly accepted: readonly ExtensionData[];
  readonly rejected: readonly RejectedRow[];
  /** Chain state after the accepted rows. */
  readonly chain: ChainState;
}

/**
 * Verifies stored or imported rows (any order) against terms, continuing from `start`: each row must carry a valid host
 * signature, match its envelope column by column and extend the running chain. Rows that fail never move the chain, so a
 * broken history can never change the verified end time (PS-038-10.R02, T14, host restore contiguity check).
 */
export function verifyHistory(terms: VerifyTerms, start: ChainState, rows: readonly ExtensionData[]): HistoryVerification {
  const ordered = [...rows].sort((a, b) => a.seq - b.seq);
  const accepted: ExtensionData[] = [];
  const rejected: RejectedRow[] = [];
  let chain = start;
  for (const row of ordered) {
    if (!rowMatchesEnvelope(row)) {
      rejected.push({ row, reason: 'row_mismatch', hostSigned: false });
      continue;
    }
    const parsed = parseExtensionEnvelope(row.envelope as unknown as Record<string, unknown>);
    if (!parsed.ok) {
      rejected.push({ row, reason: 'unparseable', hostSigned: false });
      continue;
    }
    const verdict = verifyExtension(parsed.value, terms, chain);
    if (!verdict.ok) {
      rejected.push({ row, reason: verdict.error.reason, hostSigned: verdict.error.hostSigned });
      continue;
    }
    const p = parsed.value.envelope.payload;
    chain = { lastSeq: p.seq, lastCid: parsed.value.envelope.cid, endsAt: p.newEndsAt, lastHostTime: p.hostTime, lastTriggerBidSeq: p.triggerBidSeq };
    accepted.push(row);
  }
  return { accepted, rejected, chain };
}
