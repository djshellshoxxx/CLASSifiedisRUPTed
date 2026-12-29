// F09.S01.M02 Cash payments (ADR-0009, ADR-0015, ADR-0016).
// Cash claims are self-attested bilateral evidence only; the platform never holds funds or claims verification.
import {
  appError,
  defineCommand,
  defineErrors,
  defineEvent,
  defineMachine,
  defineQuery,
  defineRepo,
  defineSubscriber,
  err,
  isDecodableDid,
  isTimestamp,
  ok,
  parseIso,
  timestamp,
  uuidv7,
  z,
  type Actor,
  type AppError,
  type CommandContext,
  type Id,
  type ReadScope,
  type Result,
  type Storage,
  type StoredRecord,
  type Tx,
  type WriteScope,
} from '@classrup/kernel';
import { classification } from '@classrup/privacy';
import { jcs, sha256, sha256Base64url } from '@classrup/security';
import { assertSameCurrency } from '../../valuation/precision/index.ts';
import {
  UUID_ANY_RE,
  cleanPlainText,
  codePointLen,
  dealRepo,
  deriveDealStream,
  paymentClaimRepo,
  storedStatementEnvelopeSchema,
  type Deal,
  type DealObligation,
  type MethodRulePort,
  type NoncustodialBlockPort,
  type StatementHandlerPort,
  type StatementPublisherPort,
} from '../noncustodial/index.ts';

export const CASH_MODULE = 'F09.S01.M02' as const;
export const CASH_TERMS_SCHEMA = 'classrup.commerce.cash_terms/v1' as const;
export const CASH_TERMS_ACCEPT_SCHEMA = 'classrup.commerce.cash_terms_accept/v1' as const;
export const CASH_TERMS_DECLINE_SCHEMA = 'classrup.commerce.cash_terms_decline/v1' as const;
export const CASH_TERMS_EXPORT_SECTION = 'commerce.cash_terms' as const;

const ENCODER = new TextEncoder();
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
export const CASH_PROPOSAL_TTL_MS = 7 * DAY_MS;
export const MAX_HANDOVER_HINT_CODE_POINTS = 120;
export const MAX_CASH_PROPOSALS_PER_OBLIGATION_PER_HOUR = 1;
export const MAX_CASH_PROPOSALS_PER_DAY = 20;
export const MAX_CASH_INGEST_PER_HOUR_PER_PARTY = 20;

export const STANDARD_CASH_GUIDANCE_KEYS = Object.freeze([
  'meet_public_place',
  'count_together',
  'check_notes',
  'no_home_address',
] as const);

export const ELEVATED_CASH_GUIDANCE_KEYS = Object.freeze([
  'meet_public_place',
  'daytime_only',
  'count_together',
  'check_notes',
  'bring_companion',
  'no_home_address',
] as const);

export const cashErrors = defineErrors({
  COMMERCE_CASH_NOT_ALLOWED: { status: 422, retryable: false },
  COMMERCE_CASH_LIMIT_EXCEEDED: { status: 422, retryable: false },
  COMMERCE_CASH_TERMS_UNACCEPTED: { status: 409, retryable: false },
  COMMERCE_CASH_HINT_PRIVATE: { status: 422, retryable: false },
});

export const cashTermsStatusSchema = z.enum(['proposed', 'accepted', 'declined', 'superseded', 'expired']);
export type CashTermsStatus = z.output<typeof cashTermsStatusSchema>;

export const cashSafetyLevelSchema = z.enum(['standard', 'elevated']);
export type CashSafetyLevel = z.output<typeof cashSafetyLevelSchema>;

export const cashTermsMachine = defineMachine({
  initial: 'proposed',
  terminal: ['superseded', 'expired', 'declined'],
  transitions: [
    { from: 'proposed', on: 'accept', to: 'accepted' },
    { from: 'proposed', on: 'supersede', to: 'superseded' },
    { from: 'accepted', on: 'supersede', to: 'superseded' },
    { from: 'proposed', on: 'expire', to: 'expired' },
    { from: 'proposed', on: 'decline', to: 'declined' },
  ],
});

export function canTransitionCashTerms(from: CashTermsStatus, to: CashTermsStatus): boolean {
  return cashTermsMachine.transitions.some((t) => t.from === from && t.to === to);
}

const partySchema = z
  .string()
  .min(1)
  .max(200)
  .refine((v) => !v.startsWith('did:key:') || isDecodableDid(v), { params: { code: 'INVALID_DID_KEY' } });

export const handoverHintSchema = z
  .string()
  .min(1)
  .max(480)
  .refine((s) => codePointLen(s) <= MAX_HANDOVER_HINT_CODE_POINTS, { message: 'HINT_TOO_LONG' })
  .refine((s) => cleanPlainText(s), { message: 'HINT_INVALID' });

export const cashTermsSchema = z.strictObject({
  id: z.string().regex(UUID_ANY_RE),
  vaultId: uuidv7(),
  dealId: z.string().regex(UUID_ANY_RE),
  obligationId: z.string().min(1).max(64),
  /** ADR-0009: cash claims ALWAYS require payee acknowledgement; no verified state exists. */
  acknowledgementRequired: z.literal(true),
  receiptRequired: z.boolean(),
  handoverHint: handoverHintSchema.optional(),
  safetyLevel: cashSafetyLevelSchema,
  isDefault: z.boolean(),
  proposerId: partySchema,
  payerId: partySchema,
  status: cashTermsStatusSchema,
  termsCid: z.string().min(1).max(200),
  replacesTermsCid: z.string().min(1).max(200).optional(),
  acceptCid: z.string().min(1).max(200).optional(),
  declineCid: z.string().min(1).max(200).optional(),
  termsEnvelope: storedStatementEnvelopeSchema.optional(),
  acceptEnvelope: storedStatementEnvelopeSchema.optional(),
  declineEnvelope: storedStatementEnvelopeSchema.optional(),
  unverifiableAfterPseudonymization: z.boolean().optional(),
  expiresAt: timestamp(),
  revision: z.int().min(1),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type CashTerms = z.output<typeof cashTermsSchema>;

export const cashTermsStatementBodySchema = z.strictObject({
  termsId: z.string().regex(UUID_ANY_RE),
  dealId: z.string().regex(UUID_ANY_RE),
  obligationId: z.string().min(1).max(64),
  acknowledgementRequired: z.literal(true),
  receiptRequired: z.boolean(),
  handoverHint: handoverHintSchema.optional(),
  replacesTermsCid: z.string().min(1).max(200),
  expectedRevision: z.int().min(1),
  expiresAt: timestamp(),
  proposerId: partySchema,
  payerId: partySchema,
  createdAt: timestamp(),
});

export const cashTermsAcceptBodySchema = z.strictObject({
  termsId: z.string().regex(UUID_ANY_RE),
  dealId: z.string().regex(UUID_ANY_RE),
  obligationId: z.string().min(1).max(64),
  termsCid: z.string().min(1).max(200),
  acceptedAt: timestamp(),
});

export const cashTermsDeclineBodySchema = z.strictObject({
  termsId: z.string().regex(UUID_ANY_RE),
  dealId: z.string().regex(UUID_ANY_RE),
  obligationId: z.string().min(1).max(64),
  termsCid: z.string().min(1).max(200),
  declinedAt: timestamp(),
});

export const cashTermsRepo = defineRepo({
  type: 'commerce.cash_terms',
  schema: cashTermsSchema,
  indexes: {
    obligation: (t) => `${t.dealId}:${t.obligationId}`,
    dealId: (t) => t.dealId,
    status: (t) => t.status,
    termsCid: (t) => t.termsCid,
  },
});

const PUBLIC_CASH_FIELDS = /^(acknowledgementRequired|receiptRequired|safetyLevel|isDefault|status|revision)$/;
const INTERNAL_CASH_FIELDS = /^(id|vaultId|dealId|obligationId|expiresAt|createdAt|updatedAt|unverifiableAfterPseudonymization)$/;

const cashFieldClass = (path: string): 'P0' | 'P1' | 'P2' =>
  PUBLIC_CASH_FIELDS.test(path) ? 'P0' : INTERNAL_CASH_FIELDS.test(path) ? 'P1' : 'P2';

export const CASH_TERMS_CLASSIFICATION_MAP: classification.ClassificationMap = Object.freeze({
  schema: CASH_TERMS_SCHEMA,
  fields: Object.fromEntries(
    classification.fieldPathsOfZod(cashTermsSchema).map((path) => [path, { class: cashFieldClass(path) }]),
  ),
});

export function registerCashTermsClassifications(): void {
  try {
    classification.registerClassification(CASH_TERMS_CLASSIFICATION_MAP);
  } catch {
    // Idempotent across repeated test imports.
  }
}
registerCashTermsClassifications();

/** Deterministic default-terms CID: sha256-b64url of JCS {dealId, obligationId, defaults: 'v1'}. */
export function computeDefaultCashTermsCid(dealId: string, obligationId: string): string {
  const canonical = jcs({ dealId, obligationId, defaults: 'v1' });
  return `sha256-${sha256Base64url(ENCODER.encode(canonical))}`;
}

/** Deterministic UUIDv8 row ID for default cash terms so duplicate deal.opened events are idempotent. */
export function deriveDefaultCashTermsId(dealId: string, obligationId: string): string {
  const digest = sha256(ENCODER.encode(jcs({ kind: 'commerce.cash_terms.default', dealId, obligationId })));
  const b = Uint8Array.from(digest.slice(0, 16));
  b[6] = (b[6]! & 0x0f) | 0x80;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const hex = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** Exact integer safety threshold: >= 100 000 minor units of a 2-decimal currency equivalent (1000 * 10^decimals). */
export function computeCashSafetyLevel(amountMinor: string, decimals = 2): CashSafetyLevel {
  const safeDecimals = Number.isSafeInteger(decimals) && decimals >= 0 && decimals <= 36 ? decimals : 2;
  const threshold = 1000n * (10n ** BigInt(safeDecimals));
  return BigInt(amountMinor) >= threshold ? 'elevated' : 'standard';
}

export function cashGuidanceFor(level: CashSafetyLevel): { readonly level: CashSafetyLevel; readonly keys: readonly string[] } {
  return {
    level,
    keys: level === 'elevated' ? [...ELEVATED_CASH_GUIDANCE_KEYS] : [...STANDARD_CASH_GUIDANCE_KEYS],
  };
}

/** Honest cash claim labels: cash reaches at most acknowledged by payee, never confirmed or final. */
export function formatCashClaimLabel(status: 'claimed' | 'acknowledged' | 'disputed' | 'expired' | 'failed'): string {
  if (status === 'acknowledged') return 'acknowledged by payee';
  if (status === 'disputed') return 'disputed';
  if (status === 'expired') return 'expired';
  if (status === 'failed') return 'failed';
  return 'claimed (unverified)';
}

/** Non-blocking street-address heuristic for UI safety guidance warnings. */
export function looksLikeStreetAddressHint(hint: string): boolean {
  return /\b\d{1,5}\s+[A-Za-z0-9'.-]+\s+(?:st|street|ave|avenue|rd|road|blvd|boulevard|dr|drive|ln|lane|ct|court|way|pl|place|apt|unit)\b/i.test(hint);
}

export interface JurisdictionProfileRef {
  readonly publisherId: string;
  readonly code: string;
}

export interface JurisdictionCashLimitEntry {
  readonly amount: string;
  readonly currency: string;
  readonly profileRef?: JurisdictionProfileRef;
  readonly profileVersion?: number;
}

export interface JurisdictionCashLimitResolution {
  readonly cashLimits: readonly JurisdictionCashLimitEntry[];
  readonly profileRef?: JurisdictionProfileRef;
  readonly profileVersion?: number;
}

/** Port wrapping governance.jurisdiction_profile.resolve over the vault's selected ProfileRefs. */
export interface JurisdictionCashLimitPort {
  resolve(tx: ReadScope): JurisdictionCashLimitResolution;
}

/** Port checking whether a handover hint matches a user-stored private home-address pattern (V06). */
export interface PrivateAddressPatternPort {
  matchesPrivateAddress(hint: string): boolean;
}

/** Optional port providing minor-unit decimals for safety-threshold scaling. */
export interface CashCurrencyDecimalsPort {
  decimalsFor(tx: ReadScope, currency: string): number | undefined;
}

export interface CashTermsOptions {
  localPrincipal(): string;
  readonly vaultId: string;
  readonly statementPublisher: StatementPublisherPort;
  readonly cashLimits?: JurisdictionCashLimitPort;
  readonly privateAddress?: PrivateAddressPatternPort;
  readonly currencyDecimals?: CashCurrencyDecimalsPort;
  readonly blockPort?: NoncustodialBlockPort;
}

export interface CashDiagnosticsSnapshot {
  readonly termsTotal: Readonly<Record<CashTermsStatus, number>>;
  readonly limitRejections: number;
  readonly guidanceShown: { readonly standard: number; readonly elevated: number };
  readonly openReceiptPromptClaimIds: readonly string[];
}

/**
 * Evaluates effective.cashLimits in the obligation's own currency only (PS-067 V04, zero FX conversion).
 * Multiple entries in the same currency apply the minimum limit.
 */
export function evaluateJurisdictionCashLimit(
  obligationAmount: { readonly amount: string; readonly currency: string },
  resolution: JurisdictionCashLimitResolution | undefined,
): Result<void, AppError> {
  if (!resolution || resolution.cashLimits.length === 0) return ok(undefined);
  const matching = resolution.cashLimits.filter((entry) => entry.currency === obligationAmount.currency);
  if (matching.length === 0) return ok(undefined);
  let strictest = matching[0]!;
  for (let i = 1; i < matching.length; i++) {
    const candidate = matching[i]!;
    if (BigInt(candidate.amount) < BigInt(strictest.amount)) {
      strictest = candidate;
    }
  }
  assertSameCurrency(obligationAmount, strictest);
  if (BigInt(obligationAmount.amount) > BigInt(strictest.amount)) {
    const profileRef = strictest.profileRef ?? resolution.profileRef;
    const profileVersion = strictest.profileVersion ?? resolution.profileVersion;
    return err(
      cashErrors.make('COMMERCE_CASH_LIMIT_EXCEEDED', {
        params: {
          limit: { amount: strictest.amount, currency: strictest.currency },
          ...(profileRef ? { profileRef } : {}),
          ...(profileVersion !== undefined ? { profileVersion } : {}),
        },
      }),
    );
  }
  return ok(undefined);
}

function queryCashTerms(
  tx: ReadScope,
  where?: Partial<Record<'obligation' | 'dealId' | 'status' | 'termsCid', string>>,
): Result<StoredRecord<CashTerms>[], AppError> {
  const out: StoredRecord<CashTerms>[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = tx.repo(cashTermsRepo).query({
      ...(where ? { where } : {}),
      limit: 500,
      ...(cursor ? { cursor } : {}),
    });
    if (!page.ok) return page;
    out.push(...page.value.items);
    if (!page.value.nextCursor) return ok(out);
    cursor = page.value.nextCursor;
  }
}

function findInForceTerms(rows: readonly StoredRecord<CashTerms>[]): StoredRecord<CashTerms> | undefined {
  const accepted = rows.filter((r) => r.data.status === 'accepted');
  if (accepted.length === 0) return undefined;
  return accepted.sort((a, b) => Date.parse(b.data.updatedAt) - Date.parse(a.data.updatedAt))[0];
}

function makeDefaultCashTerms(
  vaultId: Id<string>,
  deal: Deal,
  obligation: DealObligation,
  nowIso: string,
  nowMs: number,
  decimals: number,
): CashTerms {
  return {
    id: deriveDefaultCashTermsId(deal.id, obligation.obligationId),
    vaultId,
    dealId: deal.id,
    obligationId: obligation.obligationId,
    acknowledgementRequired: true,
    receiptRequired: false,
    safetyLevel: computeCashSafetyLevel(obligation.amount.amount, decimals),
    isDefault: true,
    proposerId: obligation.payeeId,
    payerId: obligation.payerId,
    status: 'accepted',
    termsCid: computeDefaultCashTermsCid(deal.id, obligation.obligationId),
    expiresAt: new Date(nowMs + CASH_PROPOSAL_TTL_MS).toISOString(),
    revision: 1,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

/**
 * PS-067-04.R05: Cash MethodRulePort plugged into noncustodialDefinitions({ methodRule }).
 * Validates allowedMethods, jurisdiction cash limits (no FX conversion), and signs in-force termsCid into every cash claim.
 */
export function cashMethodRule(options: {
  readonly cashLimits?: JurisdictionCashLimitPort;
  readonly onLimitRejected?: () => void;
}): MethodRulePort {
  return {
    check(input) {
      if (input.method !== 'cash') return ok({ status: 'pass' });
      const { tx, nowMs } = input;
      if (!tx || nowMs === undefined) return err(appError('DEPENDENCY_UNAVAILABLE'));
      const deal = tx.repo(dealRepo).get(input.dealId)?.data;
      if (!deal || deal.status !== 'open' || deal.frozen || Date.parse(deal.expiresAt) <= nowMs) {
        return ok({ status: 'fail', code: 'COMMERCE_CASH_NOT_ALLOWED' });
      }
      const obligation = deal.obligations.find((o) => o.obligationId === input.obligationId);
      if (!obligation || !obligation.allowedMethods.includes('cash')) {
        return ok({ status: 'fail', code: 'COMMERCE_CASH_NOT_ALLOWED' });
      }
      const limitRes = evaluateJurisdictionCashLimit(obligation.amount, options.cashLimits?.resolve(tx));
      if (!limitRes.ok) {
        options.onLimitRejected?.();
        return ok({ status: 'fail', code: 'COMMERCE_CASH_LIMIT_EXCEEDED' });
      }
      const rows = queryCashTerms(tx, { obligation: `${deal.id}:${obligation.obligationId}` });
      if (!rows.ok) return rows;
      const inForce = findInForceTerms(rows.value);
      if (inForce) {
        if (inForce.data.receiptRequired && !inForce.data.isDefault && !inForce.data.acceptCid) {
          return ok({ status: 'fail', code: 'COMMERCE_CASH_TERMS_UNACCEPTED' });
        }
        return ok({ status: 'pass', methodRef: { termsCid: inForce.data.termsCid } });
      }
      return ok({ status: 'pass', methodRef: { termsCid: computeDefaultCashTermsCid(deal.id, obligation.obligationId) } });
    },
  };
}

/**
 * PS-067-04.R04: StatementHandlerPort for cash_terms/v1, cash_terms_accept/v1, and cash_terms_decline/v1.
 */
export function cashTermsStatementHandler(options: {
  readonly vaultId: string;
  readonly localPrincipal?: () => string;
  readonly blockPort?: NoncustodialBlockPort;
  readonly currencyDecimals?: CashCurrencyDecimalsPort;
}): StatementHandlerPort {
  const vault = uuidv7().parse(options.vaultId);
  const partyHourWindows = new Map<string, number[]>();
  const quarantined = (reason: string) => ok({ outcome: 'quarantined' as const, reason });
  const duplicate = ok({ outcome: 'duplicate' as const });
  const applied = ok({ outcome: 'applied' as const });

  return {
    types: [CASH_TERMS_SCHEMA, CASH_TERMS_ACCEPT_SCHEMA, CASH_TERMS_DECLINE_SCHEMA],
    signerRole(type) {
      return type === CASH_TERMS_SCHEMA ? 'payee' : 'payer';
    },
    apply(tx: WriteScope, envelope, deal: Deal) {
      const receiver = options.localPrincipal?.();
      if (receiver && options.blockPort?.isBlockedEither(receiver, envelope.author)) {
        // N7: blocked senders are dropped silently; return duplicate/applied no-op without mutating vault state.
        return duplicate;
      }

      const nowMs = Date.parse(envelope.createdAt) || 0;
      const bucket = (partyHourWindows.get(envelope.author) ?? []).filter((ts) => nowMs - ts < HOUR_MS);
      if (bucket.length >= MAX_CASH_INGEST_PER_HOUR_PER_PARTY) {
        return quarantined('rate_limited');
      }

      if (envelope.type === CASH_TERMS_SCHEMA) {
        const parsed = cashTermsStatementBodySchema.safeParse(envelope.payload);
        if (!parsed.success) return quarantined('COMMERCE_STATEMENT_INVALID');
        const body = parsed.data;
        if (body.dealId !== deal.id) return quarantined('deal_unknown');
        const obligation = deal.obligations.find((o) => o.obligationId === body.obligationId);
        if (!obligation || !obligation.allowedMethods.includes('cash')) return quarantined('COMMERCE_CASH_NOT_ALLOWED');
        if (envelope.author !== obligation.payeeId || body.proposerId !== obligation.payeeId || body.payerId !== obligation.payerId) {
          return quarantined('signer_not_payee');
        }
        const existingByCid = queryCashTerms(tx, { termsCid: envelope.cid });
        if (!existingByCid.ok) return existingByCid;
        if (existingByCid.value.length > 0) return duplicate;

        const existingForOb = queryCashTerms(tx, { obligation: `${deal.id}:${obligation.obligationId}` });
        if (!existingForOb.ok) return existingForOb;
        const inForce = findInForceTerms(existingForOb.value);
        if (inForce && body.expectedRevision < inForce.data.revision) {
          return quarantined('stale_revision');
        }
        // Supersede any prior unaccepted proposal; NEVER touch accepted terms here.
        for (const rec of existingForOb.value) {
          if (rec.data.status !== 'proposed') continue;
          const sup = tx.repo(cashTermsRepo).put(
            rec.id,
            { ...rec.data, status: 'superseded', updatedAt: envelope.createdAt, revision: rec.data.revision + 1 },
            { expectedRevision: rec.revision },
          );
          if (!sup.ok) return sup;
        }
        const decimals = options.currencyDecimals?.decimalsFor(tx, obligation.amount.currency) ?? 2;
        const row: CashTerms = {
          id: body.termsId,
          vaultId: vault,
          dealId: deal.id,
          obligationId: obligation.obligationId,
          acknowledgementRequired: true,
          receiptRequired: body.receiptRequired,
          ...(body.handoverHint !== undefined ? { handoverHint: body.handoverHint } : {}),
          safetyLevel: computeCashSafetyLevel(obligation.amount.amount, decimals),
          isDefault: false,
          proposerId: obligation.payeeId,
          payerId: obligation.payerId,
          status: 'proposed',
          termsCid: envelope.cid,
          replacesTermsCid: body.replacesTermsCid,
          termsEnvelope: envelope,
          expiresAt: body.expiresAt,
          revision: 1,
          createdAt: body.createdAt,
          updatedAt: envelope.createdAt,
        };
        const saved = tx.repo(cashTermsRepo).put(row.id, row, { expectedRevision: 0 });
        if (!saved.ok) return saved;
        partyHourWindows.set(envelope.author, [...bucket, nowMs]);
        return applied;
      }

      if (envelope.type === CASH_TERMS_ACCEPT_SCHEMA) {
        const parsed = cashTermsAcceptBodySchema.safeParse(envelope.payload);
        if (!parsed.success) return quarantined('COMMERCE_STATEMENT_INVALID');
        const body = parsed.data;
        if (body.dealId !== deal.id) return quarantined('deal_unknown');
        const obligation = deal.obligations.find((o) => o.obligationId === body.obligationId);
        if (!obligation) return quarantined('deal_unknown');
        if (envelope.author !== obligation.payerId) return quarantined('signer_not_payer');

        const targetRec = tx.repo(cashTermsRepo).get(body.termsId);
        if (!targetRec || targetRec.data.dealId !== deal.id || targetRec.data.termsCid !== body.termsCid) {
          return quarantined('proposal_unknown');
        }
        if (targetRec.data.acceptCid === envelope.cid) return duplicate;
        if (targetRec.data.status !== 'proposed') return quarantined('stale_revision');

        const obRows = queryCashTerms(tx, { obligation: `${deal.id}:${obligation.obligationId}` });
        if (!obRows.ok) return obRows;
        const inForce = findInForceTerms(obRows.value);
        if (inForce && inForce.id !== targetRec.id) {
          const sup = tx.repo(cashTermsRepo).put(
            inForce.id,
            { ...inForce.data, status: 'superseded', updatedAt: body.acceptedAt, revision: inForce.data.revision + 1 },
            { expectedRevision: inForce.revision },
          );
          if (!sup.ok) return sup;
        }
        const saved = tx.repo(cashTermsRepo).put(
          targetRec.id,
          {
            ...targetRec.data,
            status: 'accepted',
            acceptCid: envelope.cid,
            acceptEnvelope: envelope,
            updatedAt: body.acceptedAt,
            revision: targetRec.data.revision + 1,
          },
          { expectedRevision: targetRec.revision },
        );
        if (!saved.ok) return saved;
        partyHourWindows.set(envelope.author, [...bucket, nowMs]);
        return applied;
      }

      if (envelope.type === CASH_TERMS_DECLINE_SCHEMA) {
        const parsed = cashTermsDeclineBodySchema.safeParse(envelope.payload);
        if (!parsed.success) return quarantined('COMMERCE_STATEMENT_INVALID');
        const body = parsed.data;
        if (body.dealId !== deal.id) return quarantined('deal_unknown');
        const obligation = deal.obligations.find((o) => o.obligationId === body.obligationId);
        if (!obligation) return quarantined('deal_unknown');
        if (envelope.author !== obligation.payerId) return quarantined('signer_not_payer');

        const targetRec = tx.repo(cashTermsRepo).get(body.termsId);
        if (!targetRec || targetRec.data.dealId !== deal.id || targetRec.data.termsCid !== body.termsCid) {
          return quarantined('proposal_unknown');
        }
        if (targetRec.data.declineCid === envelope.cid) return duplicate;
        if (targetRec.data.status !== 'proposed') return quarantined('stale_revision');

        const saved = tx.repo(cashTermsRepo).put(
          targetRec.id,
          {
            ...targetRec.data,
            status: 'declined',
            declineCid: envelope.cid,
            declineEnvelope: envelope,
            updatedAt: body.declinedAt,
            revision: targetRec.data.revision + 1,
          },
          { expectedRevision: targetRec.revision },
        );
        if (!saved.ok) return saved;
        partyHourWindows.set(envelope.author, [...bucket, nowMs]);
        return applied;
      }

      return quarantined('COMMERCE_STATEMENT_INVALID');
    },
  };
}

const dealOpenedView = defineEvent('commerce.deal.opened', 1, 'P2', z.object({
  dealId: z.string().regex(UUID_ANY_RE),
}));
const dealCancelledView = defineEvent('commerce.deal.cancelled', 1, 'P2', z.object({
  dealId: z.string().regex(UUID_ANY_RE),
}));
const paymentClaimedView = defineEvent('commerce.payment.claimed', 1, 'P2', z.object({
  claimId: uuidv7(),
  dealId: z.string().regex(UUID_ANY_RE),
  obligationId: z.string().min(1).max(64),
  method: z.string().max(64),
}));
const paymentAcknowledgedView = defineEvent('commerce.payment.acknowledged', 1, 'P2', z.object({
  claimId: uuidv7(),
  dealId: z.string().regex(UUID_ANY_RE),
  obligationId: z.string().min(1).max(64),
  method: z.string().max(64),
}));
const paymentExpiredView = defineEvent('commerce.payment.expired', 1, 'P2', z.object({
  claimId: uuidv7(),
}));
const cashDeletionCompletedView = defineEvent('privacy.deletion.completed', 1, 'P1', z.object({
  principalDid: z.string().min(1).max(200).optional(),
  did: z.string().min(1).max(200).optional(),
  pseudonym: z.string().min(1).max(200),
}));

export function cashTermsDefinitions(options: CashTermsOptions) {
  const vaultId = uuidv7().parse(options.vaultId);
  const obligationProposalHour = new Map<string, number[]>();
  const vaultProposalDay: number[] = [];
  const openReceiptPrompts = new Set<string>();
  const diag = {
    limitRejections: 0,
    guidanceShown: { standard: 0, elevated: 0 },
  };

  const local = (ctx: { readonly actor: Actor; readonly tenantId: string }): string | undefined =>
    ctx.actor.kind === 'user' && ctx.actor.id === options.localPrincipal() && ctx.tenantId === vaultId
      ? ctx.actor.id
      : undefined;

  function ensureDefaultAccepted(
    tx: WriteScope,
    deal: Deal,
    obligation: DealObligation,
    nowIso: string,
    nowMs: number,
  ): Result<StoredRecord<CashTerms>, AppError> {
    const existing = queryCashTerms(tx, { obligation: `${deal.id}:${obligation.obligationId}` });
    if (!existing.ok) return existing;
    const inForce = findInForceTerms(existing.value);
    if (inForce) return ok(inForce);
    const defaultId = deriveDefaultCashTermsId(deal.id, obligation.obligationId);
    const existingById = tx.repo(cashTermsRepo).get(defaultId);
    if (existingById && existingById.data.status === 'accepted') return ok(existingById);
    const decimals = options.currencyDecimals?.decimalsFor(tx, obligation.amount.currency) ?? 2;
    const def = makeDefaultCashTerms(vaultId, deal, obligation, nowIso, nowMs, decimals);
    const saved = tx.repo(cashTermsRepo).put(def.id, def, { expectedRevision: existingById?.revision ?? 0 });
    return saved.ok ? ok(saved.value) : saved;
  }

  const set = defineCommand({
    name: 'commerce.cash_terms.set',
    module: CASH_MODULE,
    // Spec capability: commerce.cash_terms.set; uses registered F09.S01 write capability until domain-capabilities.ts adds it.
    capability: 'commerce.deal.open',
    idempotent: true,
    input: z.strictObject({
      dealId: z.string().regex(UUID_ANY_RE),
      obligationId: z.string().min(1).max(64),
      expectedRevision: z.int().min(1),
      receiptRequired: z.boolean(),
      handoverHint: handoverHintSchema.optional(),
    }),
    handler(ctx, input) {
      const actorId = local(ctx);
      if (!actorId) return err(appError('FORBIDDEN'));

      const deal = ctx.tx.repo(dealRepo).get(input.dealId)?.data;
      if (!deal || !deal.parties.some((p) => p.did === actorId)) return err(appError('NOT_FOUND'));
      const obligation = deal.obligations.find((o) => o.obligationId === input.obligationId);
      if (!obligation) return err(appError('NOT_FOUND'));
      // V03: payee proposes terms
      if (obligation.payeeId !== actorId) return err(appError('FORBIDDEN'));
      // V01: Deal open and cash allowed
      if (deal.status !== 'open' || deal.frozen || Date.parse(deal.expiresAt) <= ctx.clock.now() || !obligation.allowedMethods.includes('cash')) {
        return err(cashErrors.make('COMMERCE_CASH_NOT_ALLOWED'));
      }
      // V06: private address pattern rejection
      if (input.handoverHint !== undefined && options.privateAddress?.matchesPrivateAddress(input.handoverHint)) {
        return err(cashErrors.make('COMMERCE_CASH_HINT_PRIVATE'));
      }
      // V04: jurisdiction cash limit in obligation currency, zero FX conversion
      const limitCheck = evaluateJurisdictionCashLimit(obligation.amount, options.cashLimits?.resolve(ctx.tx));
      if (!limitCheck.ok) {
        diag.limitRejections += 1;
        return limitCheck;
      }

      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const inForceRes = ensureDefaultAccepted(ctx.tx, deal, obligation, nowIso, nowMs);
      if (!inForceRes.ok) return inForceRes;
      const inForce = inForceRes.value;

      // V08: expectedRevision equals revision of the in-force terms
      if (input.expectedRevision !== inForce.data.revision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: inForce.data.revision } }));
      }

      // V07: 1 proposal per obligation per hour and 20 per day per vault
      const obKey = `${deal.id}:${obligation.obligationId}`;
      const obRecent = (obligationProposalHour.get(obKey) ?? []).filter((ts) => nowMs - ts < HOUR_MS);
      if (obRecent.length >= MAX_CASH_PROPOSALS_PER_OBLIGATION_PER_HOUR) {
        return err(appError('RATE_LIMITED', { retryAfterMs: HOUR_MS - (nowMs - obRecent[0]!) }));
      }
      while (vaultProposalDay.length > 0 && nowMs - vaultProposalDay[0]! >= DAY_MS) vaultProposalDay.shift();
      if (vaultProposalDay.length >= MAX_CASH_PROPOSALS_PER_DAY) {
        return err(appError('RATE_LIMITED', { retryAfterMs: DAY_MS - (nowMs - vaultProposalDay[0]!) }));
      }

      // Supersede any existing unaccepted proposal; accepted in-force terms remain untouched.
      const existingRows = queryCashTerms(ctx.tx, { obligation: obKey });
      if (!existingRows.ok) return existingRows;
      for (const rec of existingRows.value) {
        if (rec.data.status !== 'proposed') continue;
        const sup = ctx.tx.repo(cashTermsRepo).put(
          rec.id,
          { ...rec.data, status: 'superseded', updatedAt: nowIso, revision: rec.data.revision + 1 },
          { expectedRevision: rec.revision },
        );
        if (!sup.ok) return sup;
      }

      const termsId = ctx.ids.next();
      const expiresAt = new Date(nowMs + CASH_PROPOSAL_TTL_MS).toISOString();
      const decimals = options.currencyDecimals?.decimalsFor(ctx.tx, obligation.amount.currency) ?? 2;
      const safetyLevel = computeCashSafetyLevel(obligation.amount.amount, decimals);
      const body = {
        termsId,
        dealId: deal.id,
        obligationId: obligation.obligationId,
        acknowledgementRequired: true as const,
        receiptRequired: input.receiptRequired,
        ...(input.handoverHint !== undefined ? { handoverHint: input.handoverHint } : {}),
        replacesTermsCid: inForce.data.termsCid,
        expectedRevision: inForce.data.revision,
        expiresAt,
        proposerId: actorId,
        payerId: obligation.payerId,
        createdAt: nowIso,
      };
      const published = options.statementPublisher.publish(ctx.tx, {
        type: CASH_TERMS_SCHEMA,
        body,
        audience: 'participants',
        recipients: deal.recipients,
        stream: deriveDealStream(deal.id),
        maxCiphertextBytes: 12288,
      });
      if (!published.ok) return published;
      if (published.value.ciphertextBytes > 12288) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'ciphertextBytes', code: 'PAYLOAD_TOO_LARGE' }] }));
      }

      const row: CashTerms = {
        id: termsId,
        vaultId,
        dealId: deal.id,
        obligationId: obligation.obligationId,
        acknowledgementRequired: true,
        receiptRequired: input.receiptRequired,
        ...(input.handoverHint !== undefined ? { handoverHint: input.handoverHint } : {}),
        safetyLevel,
        isDefault: false,
        proposerId: actorId,
        payerId: obligation.payerId,
        status: 'proposed',
        termsCid: published.value.cid,
        replacesTermsCid: inForce.data.termsCid,
        termsEnvelope: published.value.envelope,
        expiresAt,
        revision: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const saved = ctx.tx.repo(cashTermsRepo).put(termsId, row, { expectedRevision: 0 });
      if (!saved.ok) return saved;

      obligationProposalHour.set(obKey, [...obRecent, nowMs]);
      vaultProposalDay.push(nowMs);
      return ok({
        termsId,
        revision: 1,
        status: 'proposed' as const,
        expiresAt,
        replacesTermsCid: inForce.data.termsCid,
        peerSync: 'prepared' as const,
      });
    },
  });

  const accept = defineCommand({
    name: 'commerce.cash_terms.accept',
    module: CASH_MODULE,
    // Spec capability: commerce.cash_terms.accept; uses registered F09.S01 write capability until domain-capabilities.ts adds it.
    capability: 'commerce.payment.claim',
    idempotent: true,
    input: z.strictObject({
      termsId: uuidv7(),
      expectedRevision: z.int().min(1),
    }),
    handler(ctx, input) {
      const actorId = local(ctx);
      if (!actorId) return err(appError('FORBIDDEN'));

      const rec = ctx.tx.repo(cashTermsRepo).get(input.termsId);
      if (!rec) return err(appError('NOT_FOUND'));
      const terms = rec.data;
      const deal = ctx.tx.repo(dealRepo).get(terms.dealId)?.data;
      if (!deal || !deal.parties.some((p) => p.did === actorId)) return err(appError('NOT_FOUND'));
      const obligation = deal.obligations.find((o) => o.obligationId === terms.obligationId);
      if (!obligation) return err(appError('NOT_FOUND'));
      // V03: payer accepts
      if (obligation.payerId !== actorId) return err(appError('FORBIDDEN'));
      if (terms.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: terms.revision } }));
      }
      // V09: must be proposed and not expired
      if (terms.status !== 'proposed') return err(appError('CONFLICT_STATE'));
      const nowMs = ctx.clock.now();
      if (nowMs >= Date.parse(terms.expiresAt)) return err(appError('EXPIRED'));

      const obRows = queryCashTerms(ctx.tx, { obligation: `${terms.dealId}:${terms.obligationId}` });
      if (!obRows.ok) return obRows;
      const latestProposal = obRows.value
        .filter((r) => r.data.status === 'proposed')
        .sort((a, b) => Date.parse(b.data.createdAt) - Date.parse(a.data.createdAt))[0];
      if (!latestProposal || latestProposal.id !== terms.id) {
        return err(appError('CONFLICT_STATE'));
      }

      const nowIso = ctx.clock.iso();
      const published = options.statementPublisher.publish(ctx.tx, {
        type: CASH_TERMS_ACCEPT_SCHEMA,
        body: {
          termsId: terms.id,
          dealId: terms.dealId,
          obligationId: terms.obligationId,
          termsCid: terms.termsCid,
          acceptedAt: nowIso,
        },
        audience: 'participants',
        recipients: deal.recipients,
        stream: deriveDealStream(deal.id),
        maxCiphertextBytes: 12288,
      });
      if (!published.ok) return published;

      // Atomically supersede previously accepted terms in the same transaction.
      const priorInForce = findInForceTerms(obRows.value);
      let supersededTermsId: string | undefined;
      if (priorInForce && priorInForce.id !== terms.id) {
        const sup = ctx.tx.repo(cashTermsRepo).put(
          priorInForce.id,
          {
            ...priorInForce.data,
            status: 'superseded',
            updatedAt: nowIso,
            revision: priorInForce.data.revision + 1,
          },
          { expectedRevision: priorInForce.revision },
        );
        if (!sup.ok) return sup;
        supersededTermsId = priorInForce.id;
      }

      const nextRev = terms.revision + 1;
      const saved = ctx.tx.repo(cashTermsRepo).put(
        terms.id,
        {
          ...terms,
          status: 'accepted',
          acceptCid: published.value.cid,
          acceptEnvelope: published.value.envelope,
          updatedAt: nowIso,
          revision: nextRev,
        },
        { expectedRevision: rec.revision },
      );
      if (!saved.ok) return saved;
      return ok({
        termsId: terms.id,
        revision: nextRev,
        status: 'accepted' as const,
        ...(supersededTermsId ? { supersededTermsId } : {}),
      });
    },
  });

  const decline = defineCommand({
    name: 'commerce.cash_terms.decline',
    module: CASH_MODULE,
    // Spec capability: commerce.cash_terms.decline; uses registered F09.S01 write capability until domain-capabilities.ts adds it.
    capability: 'commerce.payment.claim',
    idempotent: true,
    input: z.strictObject({
      termsId: uuidv7(),
      expectedRevision: z.int().min(1),
    }),
    handler(ctx, input) {
      const actorId = local(ctx);
      if (!actorId) return err(appError('FORBIDDEN'));

      const rec = ctx.tx.repo(cashTermsRepo).get(input.termsId);
      if (!rec) return err(appError('NOT_FOUND'));
      const terms = rec.data;
      const deal = ctx.tx.repo(dealRepo).get(terms.dealId)?.data;
      if (!deal || !deal.parties.some((p) => p.did === actorId)) return err(appError('NOT_FOUND'));
      const obligation = deal.obligations.find((o) => o.obligationId === terms.obligationId);
      if (!obligation) return err(appError('NOT_FOUND'));
      // V03: payer declines
      if (obligation.payerId !== actorId) return err(appError('FORBIDDEN'));
      if (terms.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: terms.revision } }));
      }
      // V09: proposed and not expired
      if (terms.status !== 'proposed') return err(appError('CONFLICT_STATE'));
      const nowMs = ctx.clock.now();
      if (nowMs >= Date.parse(terms.expiresAt)) return err(appError('EXPIRED'));

      const nowIso = ctx.clock.iso();
      const inForceRes = ensureDefaultAccepted(ctx.tx, deal, obligation, nowIso, nowMs);
      if (!inForceRes.ok) return inForceRes;

      const published = options.statementPublisher.publish(ctx.tx, {
        type: CASH_TERMS_DECLINE_SCHEMA,
        body: {
          termsId: terms.id,
          dealId: terms.dealId,
          obligationId: terms.obligationId,
          termsCid: terms.termsCid,
          declinedAt: nowIso,
        },
        audience: 'participants',
        recipients: deal.recipients,
        stream: deriveDealStream(deal.id),
        maxCiphertextBytes: 12288,
      });
      if (!published.ok) return published;

      const nextRev = terms.revision + 1;
      const saved = ctx.tx.repo(cashTermsRepo).put(
        terms.id,
        {
          ...terms,
          status: 'declined',
          declineCid: published.value.cid,
          declineEnvelope: published.value.envelope,
          updatedAt: nowIso,
          revision: nextRev,
        },
        { expectedRevision: rec.revision },
      );
      if (!saved.ok) return saved;
      return ok({
        termsId: terms.id,
        revision: nextRev,
        status: 'declined' as const,
        inForceTermsId: inForceRes.value.id,
      });
    },
  });

  const get = defineQuery({
    name: 'commerce.cash_terms.get',
    module: CASH_MODULE,
    // Spec capability: commerce.cash_terms.read; uses registered F09.S01 read capability until domain-capabilities.ts adds it.
    capability: 'commerce.deal.read',
    input: z.strictObject({
      dealId: z.string().regex(UUID_ANY_RE),
      obligationId: z.string().min(1).max(64),
    }),
    handler(ctx, input) {
      const actorId = local(ctx);
      if (!actorId) return err(appError('FORBIDDEN'));

      const deal = ctx.tx.repo(dealRepo).get(input.dealId)?.data;
      if (!deal || !deal.parties.some((p) => p.did === actorId)) return err(appError('NOT_FOUND'));
      const obligation = deal.obligations.find((o) => o.obligationId === input.obligationId);
      if (!obligation) return err(appError('NOT_FOUND'));

      const rows = queryCashTerms(ctx.tx, { obligation: `${deal.id}:${obligation.obligationId}` });
      if (!rows.ok) return rows;
      if (rows.value.length === 0 && !obligation.allowedMethods.includes('cash')) {
        return err(appError('NOT_FOUND'));
      }

      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const decimals = options.currencyDecimals?.decimalsFor(ctx.tx, obligation.amount.currency) ?? 2;
      const inForceRec = findInForceTerms(rows.value);
      const inForce = inForceRec?.data ?? makeDefaultCashTerms(vaultId, deal, obligation, nowIso, nowMs, decimals);
      const pendingProposal = rows.value
        .map((r) => r.data)
        .filter((t) => t.status === 'proposed' && Date.parse(t.expiresAt) > nowMs)
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
      const history = rows.value
        .map((r) => r.data)
        .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));

      const safetyLevel = computeCashSafetyLevel(obligation.amount.amount, decimals);
      diag.guidanceShown[safetyLevel] += 1;
      const guidance = cashGuidanceFor(safetyLevel);

      return ok({
        inForce,
        ...(pendingProposal ? { pendingProposal } : {}),
        history: history.length > 0 ? history : [inForce],
        guidance,
      });
    },
  });

  const onDealOpened = defineSubscriber({
    name: 'commerce.cash_terms_deal_opened',
    module: CASH_MODULE,
    events: [dealOpenedView],
    handler(ctx, env) {
      const deal = ctx.tx.repo(dealRepo).get(env.payload.dealId)?.data;
      if (!deal) return ok(undefined);
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      for (const ob of deal.obligations) {
        if (!ob.allowedMethods.includes('cash')) continue;
        const created = ensureDefaultAccepted(ctx.tx, deal, ob, nowIso, nowMs);
        if (!created.ok) return created;
      }
      return ok(undefined);
    },
  });

  const onDealCancelled = defineSubscriber({
    name: 'commerce.cash_terms_deal_cancelled',
    module: CASH_MODULE,
    events: [dealCancelledView],
    handler(ctx, env) {
      const rows = queryCashTerms(ctx.tx, { dealId: env.payload.dealId });
      if (!rows.ok) return rows;
      const nowIso = ctx.clock.iso();
      for (const rec of rows.value) {
        if (rec.data.status !== 'proposed') continue;
        const saved = ctx.tx.repo(cashTermsRepo).put(
          rec.id,
          { ...rec.data, status: 'expired', updatedAt: nowIso, revision: rec.data.revision + 1 },
          { expectedRevision: rec.revision },
        );
        if (!saved.ok) return saved;
      }
      return ok(undefined);
    },
  });

  const onPaymentClaimed = defineSubscriber({
    name: 'commerce.cash_terms_payment_claimed',
    module: CASH_MODULE,
    events: [paymentClaimedView],
    handler(ctx, env) {
      if (env.payload.method !== 'cash') return ok(undefined);
      const deal = ctx.tx.repo(dealRepo).get(env.payload.dealId)?.data;
      const ob = deal?.obligations.find((o) => o.obligationId === env.payload.obligationId);
      if (ob) {
        const decimals = options.currencyDecimals?.decimalsFor(ctx.tx, ob.amount.currency) ?? 2;
        const level = computeCashSafetyLevel(ob.amount.amount, decimals);
        diag.guidanceShown[level] += 1;
      }
      return ok(undefined);
    },
  });

  const onPaymentAcknowledged = defineSubscriber({
    name: 'commerce.cash_terms_payment_acknowledged',
    module: CASH_MODULE,
    events: [paymentAcknowledgedView],
    handler(ctx, env) {
      if (env.payload.method !== 'cash') return ok(undefined);
      const claim = ctx.tx.repo(paymentClaimRepo).get(env.payload.claimId)?.data;
      const signedTermsCid = claim?.methodRef && 'termsCid' in claim.methodRef ? claim.methodRef.termsCid : undefined;
      if (!signedTermsCid) return ok(undefined);
      const terms = queryCashTerms(ctx.tx, { termsCid: signedTermsCid });
      if (terms.ok && terms.value.some((r) => r.data.receiptRequired)) {
        openReceiptPrompts.add(env.payload.claimId);
      }
      return ok(undefined);
    },
  });

  const onPaymentExpired = defineSubscriber({
    name: 'commerce.cash_terms_payment_expired',
    module: CASH_MODULE,
    events: [paymentExpiredView],
    handler(_ctx, env) {
      openReceiptPrompts.delete(env.payload.claimId);
      return ok(undefined);
    },
  });

  const onDeletionCompleted = defineSubscriber({
    name: 'commerce.cash_terms_deletion_completed',
    module: CASH_MODULE,
    events: [cashDeletionCompletedView],
    handler(ctx, env) {
      const targetDid = env.payload.principalDid ?? env.payload.did;
      if (!targetDid) return ok(undefined);
      const rows = queryCashTerms(ctx.tx, {});
      if (!rows.ok) return rows;
      const rename = (v: string) => (v === targetDid ? env.payload.pseudonym : v);
      for (const rec of rows.value) {
        if (rec.data.proposerId !== targetDid && rec.data.payerId !== targetDid) continue;
        const saved = ctx.tx.repo(cashTermsRepo).put(
          rec.id,
          {
            ...rec.data,
            proposerId: rename(rec.data.proposerId),
            payerId: rename(rec.data.payerId),
            unverifiableAfterPseudonymization: true,
            revision: rec.data.revision + 1,
          },
          { expectedRevision: rec.revision },
        );
        if (!saved.ok) return saved;
      }
      return ok(undefined);
    },
  });

  /**
   * Proposal expiry sweep (every 5 min and at vault unlock): proposed terms older than 7 days become expired,
   * creating default accepted terms in the same transaction only when the obligation has no accepted terms.
   */
  function sweepExpired(ctx: Pick<CommandContext, 'tx' | 'clock'>): Result<{ readonly expired: number; readonly defaultsCreated: number }, AppError> {
    const proposed = queryCashTerms(ctx.tx, { status: 'proposed' });
    if (!proposed.ok) return proposed;
    const nowMs = ctx.clock.now();
    const nowIso = ctx.clock.iso();
    let expired = 0;
    let defaultsCreated = 0;
    for (const rec of proposed.value) {
      if (Date.parse(rec.data.expiresAt) > nowMs) continue;
      const saved = ctx.tx.repo(cashTermsRepo).put(
        rec.id,
        { ...rec.data, status: 'expired', updatedAt: nowIso, revision: rec.data.revision + 1 },
        { expectedRevision: rec.revision },
      );
      if (!saved.ok) return saved;
      expired += 1;

      const obRows = queryCashTerms(ctx.tx, { obligation: `${rec.data.dealId}:${rec.data.obligationId}` });
      if (!obRows.ok) return obRows;
      if (!findInForceTerms(obRows.value)) {
        const deal = ctx.tx.repo(dealRepo).get(rec.data.dealId)?.data;
        const ob = deal?.obligations.find((o) => o.obligationId === rec.data.obligationId);
        if (deal && ob) {
          const defRes = ensureDefaultAccepted(ctx.tx, deal, ob, nowIso, nowMs);
          if (!defRes.ok) return defRes;
          defaultsCreated += 1;
        }
      }
    }
    return ok({ expired, defaultsCreated });
  }

  function diagnostics(tx?: ReadScope): CashDiagnosticsSnapshot {
    const termsTotal: Record<CashTermsStatus, number> = {
      proposed: 0,
      accepted: 0,
      declined: 0,
      superseded: 0,
      expired: 0,
    };
    if (tx) {
      const rows = queryCashTerms(tx, {});
      if (rows.ok) {
        for (const r of rows.value) termsTotal[r.data.status] += 1;
      }
    }
    return {
      termsTotal,
      limitRejections: diag.limitRejections,
      guidanceShown: { ...diag.guidanceShown },
      openReceiptPromptClaimIds: [...openReceiptPrompts],
    };
  }

  const methodRule = cashMethodRule({
    cashLimits: options.cashLimits,
    onLimitRejected: () => {
      diag.limitRejections += 1;
    },
  });

  const statementHandler = cashTermsStatementHandler({
    vaultId,
    localPrincipal: options.localPrincipal,
    blockPort: options.blockPort,
    currencyDecimals: options.currencyDecimals,
  });

  return {
    all: [
      set,
      accept,
      decline,
      get,
      onDealOpened,
      onDealCancelled,
      onPaymentClaimed,
      onPaymentAcknowledged,
      onPaymentExpired,
      onDeletionCompleted,
    ] as const,
    set,
    accept,
    decline,
    get,
    sweepExpired,
    diagnostics,
    methodRule,
    statementHandler,
  };
}

export type CashTermsModule = ReturnType<typeof cashTermsDefinitions>;

const READ_PAGE_SIZE = 500;

function readAllCashTerms(tx: Tx, tenantId: string): StoredRecord<CashTerms>[] {
  const out: StoredRecord<CashTerms>[] = [];
  let after: { value: null; id: string } | undefined;
  for (;;) {
    const rows = tx.records.query<CashTerms>({
      tenant: tenantId,
      type: cashTermsRepo.type,
      filters: [],
      orderSlot: 0,
      dir: 'asc',
      limit: READ_PAGE_SIZE,
      ...(after ? { after } : {}),
    });
    out.push(...rows);
    if (rows.length < READ_PAGE_SIZE) return out;
    const last = rows[rows.length - 1]!;
    after = { value: null, id: last.id };
  }
}

function idxOfCashTerms(t: CashTerms): [string | null, string | null, string | null, string | null] {
  return [`${t.dealId}:${t.obligationId}`, t.dealId, t.status, t.termsCid];
}

export function createCashTermsExportSectionPort(storage: Storage) {
  return {
    section() {
      return {
        name: CASH_TERMS_EXPORT_SECTION,
        moduleId: CASH_MODULE,
        schemas: [CASH_TERMS_SCHEMA],
        media: false,
        classifications: { [CASH_TERMS_SCHEMA]: CASH_TERMS_CLASSIFICATION_MAP.fields },
      };
    },
    async count(snapshot: { readonly tenantId: string }): Promise<number> {
      return storage.read((tx) => readAllCashTerms(tx, snapshot.tenantId).length);
    },
    async *lines(snapshot: { readonly tenantId: string }): AsyncIterable<{ readonly schema: string; readonly record: unknown }> {
      const rows = await storage.read((tx) => readAllCashTerms(tx, snapshot.tenantId));
      for (const r of rows) yield { schema: CASH_TERMS_SCHEMA, record: r.data };
    },
  };
}

export function createCashTermsDeletionPort(storage: Storage) {
  return {
    plan() {
      return {
        moduleId: CASH_MODULE,
        willDelete: [],
        willPseudonymize: ['commerce.cash_terms.proposerId', 'commerce.cash_terms.payerId'],
        blockers: [],
        steps: [],
      };
    },
    async execute() {
      return { done: true, counts: {} };
    },
    async pseudonymize(ctx: { readonly requestId: string; readonly tenantId: string; readonly did: string; readonly pseudonym: string }): Promise<{ count: number }> {
      const res = await storage.transaction((tx) => {
        let count = 0;
        for (const row of readAllCashTerms(tx, ctx.tenantId)) {
          if (row.data.proposerId !== ctx.did && row.data.payerId !== ctx.did) continue;
          const updated: CashTerms = {
            ...row.data,
            proposerId: row.data.proposerId === ctx.did ? ctx.pseudonym : row.data.proposerId,
            payerId: row.data.payerId === ctx.did ? ctx.pseudonym : row.data.payerId,
            unverifiableAfterPseudonymization: true,
            revision: row.data.revision + 1,
          };
          const put = tx.records.put({
            tenant: ctx.tenantId,
            type: cashTermsRepo.type,
            id: row.id,
            data: updated,
            idx: idxOfCashTerms(updated),
            expectedRevision: row.revision,
            now: 0,
          });
          if (!put.ok) return put;
          count += 1;
        }
        return ok(count);
      });
      return res.ok ? { count: res.value } : { count: 0 };
    },
  };
}

export function createCashTermsRetentionPurgePort(storage: Storage, tenantId: string) {
  return {
    kinds() {
      return [{ kind: cashTermsRepo.type, class: 'RET-EVIDENCE' as const, anchorField: 'updatedAt' }];
    },
    async purge(q: { readonly kind: string; readonly olderThan: string; readonly limit: number }) {
      if (q.kind !== cashTermsRepo.type || !isTimestamp(q.olderThan)) {
        return { purged: 0, rolledUp: 0, skippedHeld: 0 };
      }
      const thresholdMs = parseIso(q.olderThan);
      const res = await storage.transaction((tx) => {
        let purged = 0;
        for (const row of readAllCashTerms(tx, tenantId)) {
          if (purged >= q.limit) break;
          if (parseIso(row.data.updatedAt) < thresholdMs) {
            const rm = tx.records.remove(tenantId, cashTermsRepo.type, row.id, row.revision);
            if (!rm.ok) return rm;
            purged += 1;
          }
        }
        return ok(purged);
      });
      return { purged: res.ok ? res.value : 0, rolledUp: 0, skippedHeld: 0 };
    },
  };
}
