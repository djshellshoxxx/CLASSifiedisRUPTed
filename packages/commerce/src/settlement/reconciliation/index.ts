// F09.S02.M03 Settlement reconciliation (ADR-0015, ADR-0016).
// Deterministic read-only checks over the local vault across deals, claims, receipts, cash terms, and crypto observations.
// Writes ONLY ReconciliationReport rows; never mutates other modules' records or moves money.
import {
  appError,
  defineCommand,
  defineEvent,
  defineQuery,
  defineRepo,
  defineSubscriber,
  err,
  isTimestamp,
  ok,
  parseIso,
  timestamp,
  uuidv7,
  z,
  type Actor,
  type AppError,
  type Id,
  type ReadScope,
  type Result,
  type Storage,
  type StoredRecord,
  type Tx,
} from '@classrup/kernel';
import { classification } from '@classrup/privacy';
import {
  UUID_ANY_RE,
  cleanPlainText,
  codePointLen,
  dealRepo,
  paymentClaimRepo,
  type Deal,
  type PaymentClaim,
} from '../../payments/noncustodial/index.ts';
import { cashTermsRepo, type CashTerms } from '../../payments/cash/index.ts';
import {
  chainObservationRepo,
  cryptoRequestRepo,
  type ChainObservation,
  type CryptoPaymentRequest,
} from '../../payments/crypto/index.ts';
import { receiptRepo, type Receipt } from '../receipts/index.ts';

export const RECONCILIATION_MODULE = 'F09.S02.M03' as const;
export const RECONCILIATION_REPORT_SCHEMA = 'classrup.commerce.reconciliation_report/v1' as const;
export const RECONCILIATION_EXPORT_SECTION = 'commerce.reconciliation' as const;

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
export const MANUAL_RECON_COOLDOWN_MS = 5 * 60_000;
export const STALE_CLAIM_THRESHOLD_MS = 10 * DAY_MS;
export const STUCK_STATEMENT_THRESHOLD_MS = 24 * HOUR_MS;
export const CRYPTO_NO_VERIFIER_THRESHOLD_MS = 24 * HOUR_MS;
export const MAX_RECON_MISMATCHES = 500;
export const MAX_DISMISS_NOTE_CODE_POINTS = 280;
export const RECON_RETENTION_DAYS = 30;
export const RECON_COALESCE_WINDOW_MS = 30_000;

export const COMMERCE_RECON_TRUNCATED = 'COMMERCE_RECON_TRUNCATED' as const;

export const reconciliationTriggerSchema = z.enum(['daily', 'manual', 'event']);
export type ReconciliationTrigger = z.output<typeof reconciliationTriggerSchema>;

export const reconciliationStatusSchema = z.enum(['running', 'completed', 'failed']);
export type ReconciliationStatus = z.output<typeof reconciliationStatusSchema>;

export const reconciliationSeveritySchema = z.enum(['info', 'warn', 'action']);
export type ReconciliationSeverity = z.output<typeof reconciliationSeveritySchema>;

export const reconciliationMismatchKindSchema = z.enum([
  'deal_completed_without_settled_claim',
  'crypto_claim_final_without_observation',
  'observation_final_but_claim_not_final',
  'claim_acknowledged_without_ack_statement',
  'stale_claim',
  'amount_or_currency_mismatch',
  'receipt_without_matching_claim_state',
  'statement_stuck',
  'unresolved_fork',
  'crypto_claim_without_verifier',
]);
export type ReconciliationMismatchKind = z.output<typeof reconciliationMismatchKindSchema>;

export const reconciliationScopeSchema = z.strictObject({
  type: z.enum(['all', 'deal']),
  dealId: z.string().regex(UUID_ANY_RE).optional(),
});
export type ReconciliationScope = z.output<typeof reconciliationScopeSchema>;

export const reconciliationCountsSchema = z.strictObject({
  deals: z.int().min(0),
  claims: z.int().min(0),
  observations: z.int().min(0),
  receipts: z.int().min(0),
  statementsPending: z.int().min(0),
});
export type ReconciliationCounts = z.output<typeof reconciliationCountsSchema>;

export const dismissNoteSchema = z
  .string()
  .max(1120)
  .refine((s) => codePointLen(s) <= MAX_DISMISS_NOTE_CODE_POINTS, { message: 'NOTE_TOO_LONG' })
  .refine((s) => cleanPlainText(s), { message: 'NOTE_INVALID' });

export const reconciliationMismatchSchema = z.strictObject({
  key: z.string().min(1).max(200),
  kind: reconciliationMismatchKindSchema,
  severity: reconciliationSeveritySchema,
  dealId: z.string().regex(UUID_ANY_RE).optional(),
  claimId: z.string().regex(UUID_ANY_RE).optional(),
  detailKey: z.string().min(1).max(120),
  firstSeenAt: timestamp(),
  dismissedAt: timestamp().optional(),
  dismissNote: dismissNoteSchema.optional(),
  resolved: z.boolean(),
});
export type ReconciliationMismatch = z.output<typeof reconciliationMismatchSchema>;

export const reconciliationReportSchema = z.strictObject({
  id: uuidv7(),
  vaultId: uuidv7(),
  trigger: reconciliationTriggerSchema,
  scope: reconciliationScopeSchema,
  startedAt: timestamp(),
  completedAt: timestamp().optional(),
  status: reconciliationStatusSchema,
  counts: reconciliationCountsSchema,
  mismatches: z.array(reconciliationMismatchSchema).max(MAX_RECON_MISMATCHES),
  truncated: z.boolean(),
  imported: z.boolean().optional(),
  revision: z.int().min(1),
});
export type ReconciliationReport = z.output<typeof reconciliationReportSchema>;

export const reconciliationReportRepo = defineRepo({
  type: 'commerce.reconciliation_report',
  schema: reconciliationReportSchema,
  indexes: {
    status: (r) => r.status,
    completedAt: (r) => r.completedAt ?? '',
  },
});

export const reconciliationMismatchFoundEvent = defineEvent(
  'commerce.reconciliation.mismatch_found',
  1,
  'P2',
  z.strictObject({
    reportId: uuidv7(),
    key: z.string().min(1).max(200),
    kind: reconciliationMismatchKindSchema,
    severity: reconciliationSeveritySchema,
    dealId: z.string().regex(UUID_ANY_RE).optional(),
    claimId: z.string().regex(UUID_ANY_RE).optional(),
  }),
);

const RECON_PUBLIC_FIELDS = /^(trigger|scope\.type|status|counts\.|truncated|imported|revision|mismatches\[\]\.(kind|severity|detailKey|resolved))$/;
const RECON_INTERNAL_FIELDS = /^(id|vaultId|startedAt|completedAt|mismatches\[\]\.(firstSeenAt|dismissedAt))$/;

const reconFieldClass = (path: string): 'P0' | 'P1' | 'P2' =>
  RECON_PUBLIC_FIELDS.test(path) ? 'P0' : RECON_INTERNAL_FIELDS.test(path) ? 'P1' : 'P2';

export const RECONCILIATION_CLASSIFICATION_MAP: classification.ClassificationMap = Object.freeze({
  schema: RECONCILIATION_REPORT_SCHEMA,
  fields: Object.fromEntries(
    classification.fieldPathsOfZod(reconciliationReportSchema).map((path) => [path, { class: reconFieldClass(path) }]),
  ),
});

export function registerReconciliationClassifications(): void {
  try {
    classification.registerClassification(RECONCILIATION_CLASSIFICATION_MAP);
  } catch {
    // Idempotent across repeated test imports.
  }
}
registerReconciliationClassifications();

export interface ReconciliationSnapshotInput {
  readonly deals: readonly Deal[];
  readonly claims: readonly PaymentClaim[];
  readonly observations: readonly ChainObservation[];
  readonly receipts: readonly Receipt[];
  readonly cashTerms: readonly CashTerms[];
  readonly cryptoRequests: readonly CryptoPaymentRequest[];
  readonly nowMs: number;
  readonly nowIso: string;
  readonly verifierConfigured?: (chainId: string) => boolean;
}

export interface DetectedMismatch {
  readonly key: string;
  readonly kind: ReconciliationMismatchKind;
  readonly severity: ReconciliationSeverity;
  readonly dealId?: string;
  readonly claimId?: string;
  readonly detailKey: string;
}

const SEVERITY_RANK: Readonly<Record<ReconciliationSeverity, number>> = Object.freeze({
  action: 0,
  warn: 1,
  info: 2,
});

const NON_TERMINAL_CLAIM_STATUSES = new Set<string>([
  'claimed',
  'disputed',
  'pending_confirmation',
  'confirmed',
  'reorged',
]);

const PAYEE_RECEIPT_VALID_CLAIM_STATUSES = new Set<string>(['acknowledged', 'confirmed', 'final']);

function clampElapsedMs(nowMs: number, sinceIso: string): number {
  const since = Date.parse(sinceIso);
  if (!Number.isFinite(since)) return 0;
  return nowMs > since ? nowMs - since : 0;
}

function isSettledClaimForObligation(claim: PaymentClaim, currency: string): boolean {
  if (claim.forkDetected || !claim.ackCid || claim.amount.currency !== currency) return false;
  if ((claim.method === 'cash' || claim.method === 'external') && claim.status === 'acknowledged' && claim.verification.source === 'counterparty') {
    return true;
  }
  if (claim.method === 'crypto' && claim.status === 'final' && claim.verification.source === 'chain') {
    return true;
  }
  return false;
}

/**
 * Pure, deterministic, read-only discrepancy detector covering M01..M10 across deals, claims,
 * crypto observations, receipts, and cash terms. Never mutates inputs.
 */
export function detectReconciliationMismatches(
  input: ReconciliationSnapshotInput,
): { readonly counts: ReconciliationCounts; readonly detected: readonly DetectedMismatch[] } {
  const { deals, claims, observations, receipts, cashTerms, cryptoRequests, nowMs, verifierConfigured } = input;
  const byKey = new Map<string, DetectedMismatch>();
  const add = (m: DetectedMismatch): void => {
    if (!byKey.has(m.key)) byKey.set(m.key, m);
  };

  const dealById = new Map<string, Deal>(deals.map((d) => [d.id, d]));
  const claimById = new Map<string, PaymentClaim>(claims.map((c) => [c.id, c]));
  const claimsByDeal = new Map<string, PaymentClaim[]>();
  for (const c of claims) {
    const list = claimsByDeal.get(c.dealId) ?? [];
    list.push(c);
    claimsByDeal.set(c.dealId, list);
  }
  const obsByClaim = new Map<string, ChainObservation[]>();
  for (const o of observations) {
    const list = obsByClaim.get(o.claimId) ?? [];
    list.push(o);
    obsByClaim.set(o.claimId, list);
  }
  const receiptsByClaim = new Map<string, Receipt[]>();
  for (const r of receipts) {
    const list = receiptsByClaim.get(r.claimId) ?? [];
    list.push(r);
    receiptsByClaim.set(r.claimId, list);
  }
  const cashTermsByObligation = new Map<string, CashTerms[]>();
  const cashTermsByCid = new Map<string, CashTerms>();
  for (const t of cashTerms) {
    const obKey = `${t.dealId}:${t.obligationId}`;
    const list = cashTermsByObligation.get(obKey) ?? [];
    list.push(t);
    cashTermsByObligation.set(obKey, list);
    cashTermsByCid.set(t.termsCid, t);
  }

  let statementsPending = 0;

  // --- Deal checks (M01, M06 obligation overpayment, M08, M09) ---
  for (const deal of deals) {
    const dealClaims = claimsByDeal.get(deal.id) ?? [];

    // M09: frozen deal / unresolved fork
    if (deal.frozen) {
      add({
        key: `M09:deal:${deal.id}`,
        kind: 'unresolved_fork',
        severity: 'action',
        dealId: deal.id,
        detailKey: 'recon.unresolved_fork',
      });
    }

    // M08: deal statement stuck prepared >= 24 h
    const dealPending = Object.values(deal.peerSync).includes('prepared');
    if (dealPending) {
      statementsPending += 1;
      if (clampElapsedMs(nowMs, deal.updatedAt) >= STUCK_STATEMENT_THRESHOLD_MS) {
        add({
          key: `M08:deal:${deal.id}`,
          kind: 'statement_stuck',
          severity: 'info',
          dealId: deal.id,
          detailKey: 'recon.statement_stuck',
        });
      }
    }

    let allObligationsCovered = true;
    for (const ob of deal.obligations) {
      const obClaims = dealClaims.filter((c) => c.obligationId === ob.obligationId);
      const due = BigInt(ob.amount.amount);
      let settledSum = 0n;
      let activeSum = 0n;
      let currencyMismatch = false;

      for (const c of obClaims) {
        if (c.amount.currency !== ob.amount.currency) {
          currencyMismatch = true;
          continue;
        }
        const amt = BigInt(c.amount.amount);
        if (isSettledClaimForObligation(c, ob.amount.currency)) {
          settledSum += amt;
        }
        if (c.status !== 'failed' && c.status !== 'expired') {
          activeSum += amt;
        }
      }

      if (settledSum < due) allObligationsCovered = false;

      // M06: obligation overpayment across claims
      if (!currencyMismatch && activeSum > due) {
        add({
          key: `M06:ob:${deal.id}:${ob.obligationId}`,
          kind: 'amount_or_currency_mismatch',
          severity: 'action',
          dealId: deal.id,
          detailKey: 'recon.amount_or_currency_mismatch',
        });
      }
    }

    // M01: completed deal without settled claim covering every obligation
    if (deal.status === 'completed' && !allObligationsCovered) {
      add({
        key: `M01:${deal.id}`,
        kind: 'deal_completed_without_settled_claim',
        severity: 'action',
        dealId: deal.id,
        detailKey: 'recon.deal_completed_without_settled_claim',
      });
    }
  }

  // --- Claim checks (M02, M04, M05, M06, M07 cash receipt, M08, M09, M10) ---
  for (const claim of claims) {
    const deal = dealById.get(claim.dealId);
    const ob = deal?.obligations.find((o) => o.obligationId === claim.obligationId);
    const claimObs = obsByClaim.get(claim.id) ?? [];

    // M02: crypto claim final without a matching final observation
    if (claim.method === 'crypto' && claim.status === 'final' && !claimObs.some((o) => o.status === 'final')) {
      add({
        key: `M02:${claim.id}`,
        kind: 'crypto_claim_final_without_observation',
        severity: 'action',
        dealId: claim.dealId,
        claimId: claim.id,
        detailKey: 'recon.crypto_claim_final_without_observation',
      });
    }

    // M04: claim acknowledged without ack statement
    if (claim.status === 'acknowledged' && (!claim.ackCid || !claim.ackEnvelope)) {
      add({
        key: `M04:${claim.id}`,
        kind: 'claim_acknowledged_without_ack_statement',
        severity: 'warn',
        dealId: claim.dealId,
        claimId: claim.id,
        detailKey: 'recon.claim_acknowledged_without_ack_statement',
      });
    }

    // M05: stale claim (> 10 days without progress; monotonic clamp prevents negative ages on clock rollback)
    if (NON_TERMINAL_CLAIM_STATUSES.has(claim.status) && clampElapsedMs(nowMs, claim.lastProgressAt) >= STALE_CLAIM_THRESHOLD_MS) {
      add({
        key: `M05:${claim.id}`,
        kind: 'stale_claim',
        severity: 'warn',
        dealId: claim.dealId,
        claimId: claim.id,
        detailKey: 'recon.stale_claim',
      });
    }

    // M06: claim currency/amount mismatch against obligation
    if (ob && (claim.amount.currency !== ob.amount.currency || BigInt(claim.amount.amount) > BigInt(ob.amount.amount))) {
      add({
        key: `M06:${claim.id}`,
        kind: 'amount_or_currency_mismatch',
        severity: 'action',
        dealId: claim.dealId,
        claimId: claim.id,
        detailKey: 'recon.amount_or_currency_mismatch',
      });
    }

    // Cash terms discrepancy checks (M06 unaccepted/declined termsCid, M07 missing required cash receipt)
    if (claim.method === 'cash') {
      const signedTermsCid = claim.methodRef && 'termsCid' in claim.methodRef ? claim.methodRef.termsCid : undefined;
      const linkedTerms = signedTermsCid ? cashTermsByCid.get(signedTermsCid) : undefined;
      if (linkedTerms && (linkedTerms.status === 'declined' || linkedTerms.status === 'proposed' || linkedTerms.status === 'expired')) {
        add({
          key: `M06:terms:${claim.id}`,
          kind: 'amount_or_currency_mismatch',
          severity: 'action',
          dealId: claim.dealId,
          claimId: claim.id,
          detailKey: 'recon.cash_terms_unaccepted',
        });
      }
      const obTerms = linkedTerms ?? (cashTermsByObligation.get(`${claim.dealId}:${claim.obligationId}`) ?? []).find((t) => t.status === 'accepted');
      if (claim.status === 'acknowledged' && obTerms?.receiptRequired === true) {
        const claimReceipts = receiptsByClaim.get(claim.id) ?? [];
        if (claimReceipts.length === 0) {
          add({
            key: `M07:cash_receipt:${claim.id}`,
            kind: 'receipt_without_matching_claim_state',
            severity: 'warn',
            dealId: claim.dealId,
            claimId: claim.id,
            detailKey: 'recon.receipt_without_matching_claim_state',
          });
        }
      }
    }

    // M08: claim statement stuck prepared >= 24 h
    if (claim.peerSync === 'prepared') {
      statementsPending += 1;
      if (clampElapsedMs(nowMs, claim.lastProgressAt) >= STUCK_STATEMENT_THRESHOLD_MS) {
        add({
          key: `M08:claim:${claim.id}`,
          kind: 'statement_stuck',
          severity: 'info',
          dealId: claim.dealId,
          claimId: claim.id,
          detailKey: 'recon.statement_stuck',
        });
      }
    }

    // M09: claim forkDetected
    if (claim.forkDetected) {
      add({
        key: `M09:claim:${claim.id}`,
        kind: 'unresolved_fork',
        severity: 'action',
        dealId: claim.dealId,
        claimId: claim.id,
        detailKey: 'recon.unresolved_fork',
      });
    }

    // M10: crypto claim without verifier older than 24 h
    if (
      claim.method === 'crypto' &&
      claim.status === 'claimed' &&
      claim.verification.source === 'self' &&
      claimObs.length === 0 &&
      clampElapsedMs(nowMs, claim.receivedAt) >= CRYPTO_NO_VERIFIER_THRESHOLD_MS
    ) {
      const chainId = claim.asset?.chainId ?? claim.verification.chainId;
      const hasVerifier = chainId && verifierConfigured ? verifierConfigured(chainId) : false;
      if (!hasVerifier) {
        add({
          key: `M10:${claim.id}`,
          kind: 'crypto_claim_without_verifier',
          severity: 'warn',
          dealId: claim.dealId,
          claimId: claim.id,
          detailKey: 'recon.crypto_claim_without_verifier',
        });
      }
    }
  }

  // --- ChainObservation checks (M03, M06 receivedAmount mismatch, M09 disagreement / deep reorg) ---
  for (const obs of observations) {
    const claim = claimById.get(obs.claimId);

    // M03: observation final (match) but claim not final
    if (obs.status === 'final' && obs.matchResult === 'match' && claim && claim.status !== 'final') {
      add({
        key: `M03:${obs.claimId}`,
        kind: 'observation_final_but_claim_not_final',
        severity: 'action',
        dealId: claim.dealId,
        claimId: obs.claimId,
        detailKey: 'recon.observation_final_but_claim_not_final',
      });
    }

    // M06: observed receivedAmount disagrees with claim amount/currency
    if (
      claim &&
      obs.receivedAmount &&
      (obs.receivedAmount.currency !== claim.amount.currency ||
        (obs.status === 'final' && BigInt(obs.receivedAmount.amount) !== BigInt(claim.amount.amount)))
    ) {
      add({
        key: `M06:obs:${obs.id}`,
        kind: 'amount_or_currency_mismatch',
        severity: 'action',
        dealId: claim.dealId,
        claimId: claim.id,
        detailKey: 'recon.amount_or_currency_mismatch',
      });
    }

    // M09: endpoint disagreement or post-final deep-reorg alert
    if (obs.disagreement || obs.deepReorgAlertAt !== undefined) {
      add({
        key: `M09:obs:${obs.id}`,
        kind: 'unresolved_fork',
        severity: 'action',
        ...(claim ? { dealId: claim.dealId } : {}),
        claimId: obs.claimId,
        detailKey: 'recon.unresolved_fork',
      });
    }
  }

  // --- Receipt checks (M07, M08) ---
  for (const receipt of receipts) {
    const claim = claimById.get(receipt.claimId);
    const mismatchClaim =
      !claim ||
      (receipt.statementType === 'payee_asserts_received' && !PAYEE_RECEIPT_VALID_CLAIM_STATUSES.has(claim.status)) ||
      (receipt.statementType === 'payer_asserts_paid' && claim.status === 'expired') ||
      (claim.claimCid !== undefined && receipt.statement.claimCid !== claim.claimCid) ||
      receipt.statement.amount.amount !== claim.amount.amount ||
      receipt.statement.amount.currency !== claim.amount.currency;

    if (mismatchClaim) {
      add({
        key: `M07:${receipt.id}`,
        kind: 'receipt_without_matching_claim_state',
        severity: 'warn',
        dealId: receipt.dealId,
        claimId: receipt.claimId,
        detailKey: 'recon.receipt_without_matching_claim_state',
      });
    }

    if (receipt.peerSync === 'prepared') {
      statementsPending += 1;
      const anchor = receipt.receivedAt ?? receipt.signedAt;
      if (clampElapsedMs(nowMs, anchor) >= STUCK_STATEMENT_THRESHOLD_MS) {
        add({
          key: `M08:receipt:${receipt.id}`,
          kind: 'statement_stuck',
          severity: 'info',
          dealId: receipt.dealId,
          claimId: receipt.claimId,
          detailKey: 'recon.statement_stuck',
        });
      }
    }
  }

  // --- Pending crypto requests / proposed cash terms (M08) ---
  for (const req of cryptoRequests) {
    if (req.peerSync === 'prepared') {
      statementsPending += 1;
      if (clampElapsedMs(nowMs, req.createdAt) >= STUCK_STATEMENT_THRESHOLD_MS) {
        add({
          key: `M08:crypto_request:${req.id}`,
          kind: 'statement_stuck',
          severity: 'info',
          dealId: req.dealId,
          detailKey: 'recon.statement_stuck',
        });
      }
    }
  }
  for (const terms of cashTerms) {
    if (terms.status === 'proposed' && terms.termsEnvelope) {
      statementsPending += 1;
      if (clampElapsedMs(nowMs, terms.createdAt) >= STUCK_STATEMENT_THRESHOLD_MS) {
        add({
          key: `M08:cash_terms:${terms.id}`,
          kind: 'statement_stuck',
          severity: 'info',
          dealId: terms.dealId,
          detailKey: 'recon.statement_stuck',
        });
      }
    }
  }

  const detected = [...byKey.values()].sort((a, b) => {
    const rankDiff = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
    return rankDiff !== 0 ? rankDiff : a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });

  return {
    counts: {
      deals: deals.length,
      claims: claims.length,
      observations: observations.length,
      receipts: receipts.length,
      statementsPending,
    },
    detected,
  };
}

function queryAll<T>(
  tx: ReadScope,
  repo: { readonly type: string; readonly schema: unknown; readonly indexes: Record<string, unknown> },
  where?: Record<string, string>,
): Result<StoredRecord<T>[], AppError> {
  const out: StoredRecord<T>[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = tx.repo(repo as never).query({
      ...(where ? { where } : {}),
      limit: 500,
      ...(cursor ? { cursor } : {}),
    });
    if (!page.ok) return page;
    out.push(...(page.value.items as StoredRecord<T>[]));
    if (!page.value.nextCursor) return ok(out);
    cursor = page.value.nextCursor;
  }
}

function sortReportsNewestFirst(rows: readonly StoredRecord<ReconciliationReport>[]): StoredRecord<ReconciliationReport>[] {
  return [...rows].sort((a, b) => {
    const aTime = Date.parse(a.data.completedAt ?? a.data.startedAt);
    const bTime = Date.parse(b.data.completedAt ?? b.data.startedAt);
    if (bTime !== aTime) return bTime - aTime;
    return b.id < a.id ? -1 : b.id > a.id ? 1 : 0;
  });
}

const dealCompletedView = defineEvent('commerce.deal.completed', 1, 'P2', z.object({ dealId: z.string().regex(UUID_ANY_RE) }));
const paymentFinalizedView = defineEvent('commerce.payment.finalized', 1, 'P2', z.object({ dealId: z.string().regex(UUID_ANY_RE) }));
const paymentReorgedView = defineEvent('commerce.payment.reorged', 1, 'P2', z.object({ dealId: z.string().regex(UUID_ANY_RE) }));
const receiptIssuedView = defineEvent('commerce.receipt.issued', 1, 'P2', z.object({ dealId: z.string().regex(UUID_ANY_RE) }));
const paymentExpiredView = defineEvent('commerce.payment.expired', 1, 'P2', z.object({ dealId: z.string().regex(UUID_ANY_RE) }));
const paymentFailedView = defineEvent('commerce.payment.failed', 1, 'P2', z.object({ dealId: z.string().regex(UUID_ANY_RE) }));
const reconDeletionView = defineEvent('privacy.deletion.completed', 1, 'P1', z.object({
  principalDid: z.string().min(1).max(200).optional(),
  did: z.string().min(1).max(200).optional(),
}));

export interface ReconciliationOptions {
  localPrincipal(): string;
  readonly vaultId: string;
  verifierConfigured?(chainId: string): boolean;
}

export interface ScheduledIncrementalRun {
  readonly dealId: string;
  readonly scheduledForMs: number;
}

export function reconciliationDefinitions(options: ReconciliationOptions) {
  const vaultId = uuidv7().parse(options.vaultId);
  let lastManualRunMs: number | undefined;
  const scheduledDeals = new Map<string, number>();

  const local = (ctx: { readonly actor: Actor; readonly tenantId: string }): string | undefined =>
    ctx.actor.kind === 'user' && ctx.actor.id === options.localPrincipal() && ctx.tenantId === vaultId
      ? ctx.actor.id
      : undefined;

  const run = defineCommand({
    name: 'commerce.reconciliation.run',
    module: RECONCILIATION_MODULE,
    // Spec capability: commerce.reconciliation.run; uses registered F09.S02 write capability until domain-capabilities.ts adds it.
    capability: 'commerce.receipt.issue',
    idempotent: true,
    input: z.strictObject({
      scope: reconciliationScopeSchema.optional(),
      trigger: reconciliationTriggerSchema.optional(),
    }),
    handler(ctx, input) {
      const actorId = local(ctx);
      if (!actorId) return err(appError('FORBIDDEN'));

      const scope: ReconciliationScope = input.scope ?? { type: 'all' };
      const trigger: ReconciliationTrigger = input.trigger ?? 'manual';

      // V01: validate scope
      if (scope.type === 'deal' && !scope.dealId) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'scope.dealId', code: 'REQUIRED' }] }));
      }
      if (scope.type === 'all' && scope.dealId !== undefined) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'scope.dealId', code: 'UNEXPECTED' }] }));
      }

      // V03: no other run currently running in this vault
      const runningRes = queryAll<ReconciliationReport>(ctx.tx, reconciliationReportRepo, { status: 'running' });
      if (!runningRes.ok) return runningRes;
      if (runningRes.value.length > 0) {
        return err(appError('CONFLICT_STATE', { params: { reason: 'reconciliation_already_running' } }));
      }

      const nowMs = ctx.clock.now();
      // V02: at most 1 manual run per 5 minutes per vault
      if (trigger === 'manual' && lastManualRunMs !== undefined && nowMs - lastManualRunMs < MANUAL_RECON_COOLDOWN_MS && nowMs >= lastManualRunMs) {
        return err(appError('RATE_LIMITED', { retryAfterMs: MANUAL_RECON_COOLDOWN_MS - (nowMs - lastManualRunMs) }));
      }

      // Read-only snapshots across deals, claims, observations, receipts, cash terms, and crypto requests
      let deals: Deal[];
      let claims: PaymentClaim[];
      let observations: ChainObservation[];
      let receipts: Receipt[];
      let cashTerms: CashTerms[];
      let cryptoRequests: CryptoPaymentRequest[];

      if (scope.type === 'deal' && scope.dealId) {
        const targetDeal = ctx.tx.repo(dealRepo).get(scope.dealId)?.data;
        if (!targetDeal) return err(appError('NOT_FOUND'));
        deals = [targetDeal];
        const cRes = queryAll<PaymentClaim>(ctx.tx, paymentClaimRepo, { dealId: targetDeal.id });
        if (!cRes.ok) return cRes;
        claims = cRes.value.map((r) => r.data);
        const claimIdSet = new Set<string>(claims.map((c) => c.id));
        const obsRes = queryAll<ChainObservation>(ctx.tx, chainObservationRepo);
        if (!obsRes.ok) return obsRes;
        observations = obsRes.value.map((r) => r.data).filter((o) => claimIdSet.has(o.claimId));
        const recRes = queryAll<Receipt>(ctx.tx, receiptRepo, { deal: targetDeal.id });
        if (!recRes.ok) return recRes;
        receipts = recRes.value.map((r) => r.data);
        const ctRes = queryAll<CashTerms>(ctx.tx, cashTermsRepo, { dealId: targetDeal.id });
        if (!ctRes.ok) return ctRes;
        cashTerms = ctRes.value.map((r) => r.data);
        const crRes = queryAll<CryptoPaymentRequest>(ctx.tx, cryptoRequestRepo, { dealId: targetDeal.id });
        if (!crRes.ok) return crRes;
        cryptoRequests = crRes.value.map((r) => r.data);
      } else {
        const dRes = queryAll<Deal>(ctx.tx, dealRepo);
        if (!dRes.ok) return dRes;
        deals = dRes.value.map((r) => r.data);
        const cRes = queryAll<PaymentClaim>(ctx.tx, paymentClaimRepo);
        if (!cRes.ok) return cRes;
        claims = cRes.value.map((r) => r.data);
        const oRes = queryAll<ChainObservation>(ctx.tx, chainObservationRepo);
        if (!oRes.ok) return oRes;
        observations = oRes.value.map((r) => r.data);
        const rRes = queryAll<Receipt>(ctx.tx, receiptRepo);
        if (!rRes.ok) return rRes;
        receipts = rRes.value.map((r) => r.data);
        const ctRes = queryAll<CashTerms>(ctx.tx, cashTermsRepo);
        if (!ctRes.ok) return ctRes;
        cashTerms = ctRes.value.map((r) => r.data);
        const crRes = queryAll<CryptoPaymentRequest>(ctx.tx, cryptoRequestRepo);
        if (!crRes.ok) return crRes;
        cryptoRequests = crRes.value.map((r) => r.data);
      }

      const prevCompletedRes = queryAll<ReconciliationReport>(ctx.tx, reconciliationReportRepo, { status: 'completed' });
      if (!prevCompletedRes.ok) return prevCompletedRes;
      const prevLatest = sortReportsNewestFirst(prevCompletedRes.value)[0]?.data;
      const prevActiveByKey = new Map<string, ReconciliationMismatch>();
      for (const m of prevLatest?.mismatches ?? []) {
        if (!m.resolved) prevActiveByKey.set(m.key, m);
      }

      const nowIso = ctx.clock.iso();
      const { counts, detected } = detectReconciliationMismatches({
        deals,
        claims,
        observations,
        receipts,
        cashTerms,
        cryptoRequests,
        nowMs,
        nowIso,
        verifierConfigured: options.verifierConfigured,
      });

      const currentKeys = new Set(detected.map((d) => d.key));
      const newMismatchKeys: DetectedMismatch[] = [];
      const merged: ReconciliationMismatch[] = [];

      for (const item of detected) {
        const prior = prevActiveByKey.get(item.key);
        if (!prior) newMismatchKeys.push(item);
        merged.push({
          key: item.key,
          kind: item.kind,
          severity: item.severity,
          ...(item.dealId ? { dealId: item.dealId } : {}),
          ...(item.claimId ? { claimId: item.claimId } : {}),
          detailKey: item.detailKey,
          firstSeenAt: prior?.firstSeenAt ?? nowIso,
          ...(prior?.dismissedAt ? { dismissedAt: prior.dismissedAt } : {}),
          ...(prior?.dismissNote !== undefined ? { dismissNote: prior.dismissNote } : {}),
          resolved: false,
        });
      }

      // Mark previously active mismatches that disappeared as resolved (only within matching scope)
      if (scope.type === 'all') {
        for (const prior of prevActiveByKey.values()) {
          if (!currentKeys.has(prior.key)) {
            merged.push({ ...prior, resolved: true });
          }
        }
      } else if (scope.dealId) {
        for (const prior of prevActiveByKey.values()) {
          if (prior.dealId === scope.dealId && !currentKeys.has(prior.key)) {
            merged.push({ ...prior, resolved: true });
          }
        }
      }

      // V06: keep at most 500 highest-severity mismatches and set truncated flag
      const truncated = merged.length > MAX_RECON_MISMATCHES;
      const bounded = truncated ? merged.slice(0, MAX_RECON_MISMATCHES) : merged;

      const reportId = ctx.ids.next();
      const report: ReconciliationReport = {
        id: reportId,
        vaultId,
        trigger,
        scope,
        startedAt: nowIso,
        completedAt: nowIso,
        status: 'completed',
        counts,
        mismatches: bounded,
        truncated,
        revision: 1,
      };
      const saved = ctx.tx.repo(reconciliationReportRepo).put(reportId, report, { expectedRevision: 0 });
      if (!saved.ok) return saved;

      if (trigger === 'manual') lastManualRunMs = nowMs;
      if (scope.type === 'deal' && scope.dealId) scheduledDeals.delete(scope.dealId);

      // Emit commerce.reconciliation.mismatch_found once per new mismatch key in the same transaction
      const emittedKeys = new Set(bounded.map((m) => m.key));
      for (const m of newMismatchKeys) {
        if (!emittedKeys.has(m.key)) continue;
        ctx.emit(reconciliationMismatchFoundEvent, {
          aggregate: { type: 'commerce.reconciliation_report', id: reportId },
          revision: 1,
          payload: {
            reportId,
            key: m.key,
            kind: m.kind,
            severity: m.severity,
            ...(m.dealId ? { dealId: m.dealId } : {}),
            ...(m.claimId ? { claimId: m.claimId } : {}),
          },
        });
      }

      return ok({
        reportId,
        status: report.status,
        counts: report.counts,
        mismatchCount: bounded.filter((m) => !m.resolved).length,
        truncated,
      });
    },
  });

  const dismiss = defineCommand({
    name: 'commerce.reconciliation.dismiss',
    module: RECONCILIATION_MODULE,
    // Spec capability: commerce.reconciliation.dismiss; uses registered F09.S02 write capability until domain-capabilities.ts adds it.
    capability: 'commerce.receipt.issue',
    idempotent: true,
    input: z.strictObject({
      reportId: uuidv7(),
      key: z.string().min(1).max(200),
      note: dismissNoteSchema.optional(),
    }),
    handler(ctx, input) {
      if (!local(ctx)) return err(appError('FORBIDDEN'));

      // V04: target report must be the latest completed report and contain the mismatch key
      const completedRes = queryAll<ReconciliationReport>(ctx.tx, reconciliationReportRepo, { status: 'completed' });
      if (!completedRes.ok) return completedRes;
      const latestRec = sortReportsNewestFirst(completedRes.value)[0];
      if (!latestRec || latestRec.id !== input.reportId) return err(appError('NOT_FOUND'));

      const idx = latestRec.data.mismatches.findIndex((m) => m.key === input.key);
      if (idx < 0) return err(appError('NOT_FOUND'));

      const existing = latestRec.data.mismatches[idx]!;
      const dismissedAt = existing.dismissedAt ?? ctx.clock.iso();
      const updatedMismatches = latestRec.data.mismatches.map((m, i) =>
        i === idx
          ? {
              ...m,
              dismissedAt,
              ...(input.note !== undefined ? { dismissNote: input.note } : {}),
            }
          : m,
      );
      const updated: ReconciliationReport = {
        ...latestRec.data,
        mismatches: updatedMismatches,
        revision: latestRec.data.revision + 1,
      };
      const saved = ctx.tx.repo(reconciliationReportRepo).put(latestRec.id, updated, { expectedRevision: latestRec.revision });
      if (!saved.ok) return saved;
      return ok({ reportId: latestRec.id, key: input.key, dismissedAt });
    },
  });

  const latest = defineQuery({
    name: 'commerce.reconciliation.latest',
    module: RECONCILIATION_MODULE,
    // Spec capability: commerce.reconciliation.read; uses registered F09.S02 read capability until domain-capabilities.ts adds it.
    capability: 'commerce.receipt.read',
    input: z.strictObject({
      severity: reconciliationSeveritySchema.optional(),
    }),
    handler(ctx, input): Result<{ readonly report: ReconciliationReport | null }, AppError> {
      if (!local(ctx)) return err(appError('FORBIDDEN'));
      const completedRes = queryAll<ReconciliationReport>(ctx.tx, reconciliationReportRepo, { status: 'completed' });
      if (!completedRes.ok) return completedRes;
      const latestRec = sortReportsNewestFirst(completedRes.value)[0];
      if (!latestRec) return ok({ report: null });
      const report =
        input.severity !== undefined
          ? {
              ...latestRec.data,
              mismatches: latestRec.data.mismatches.filter((m) => m.severity === input.severity),
            }
          : latestRec.data;
      return ok({ report });
    },
  });

  const list = defineQuery({
    name: 'commerce.reconciliation.list',
    module: RECONCILIATION_MODULE,
    // Spec capability: commerce.reconciliation.read; uses registered F09.S02 read capability until domain-capabilities.ts adds it.
    capability: 'commerce.receipt.read',
    input: z.strictObject({
      cursor: z.string().max(512).optional(),
      limit: z.int().min(1).max(30).default(20),
    }),
    handler(ctx, input) {
      if (!local(ctx)) return err(appError('FORBIDDEN'));
      const allRes = queryAll<ReconciliationReport>(ctx.tx, reconciliationReportRepo);
      if (!allRes.ok) return allRes;
      const ordered = sortReportsNewestFirst(allRes.value).map((r) => r.data);
      let start = 0;
      if (input.cursor !== undefined) {
        const foundIdx = ordered.findIndex((r) => r.id === input.cursor);
        if (foundIdx < 0) return err(appError('VALIDATION_FAILED', { fields: [{ path: 'cursor', code: 'INVALID_CURSOR' }] }));
        start = foundIdx + 1;
      }
      const items = ordered.slice(start, start + input.limit);
      const nextCursor = start + input.limit < ordered.length ? items[items.length - 1]?.id : undefined;
      return ok({
        items,
        ...(nextCursor ? { nextCursor } : {}),
      });
    },
  });

  function scheduleDeal(dealId: string, nowMs: number): void {
    const due = nowMs + RECON_COALESCE_WINDOW_MS;
    if (!scheduledDeals.has(dealId)) {
      scheduledDeals.set(dealId, due);
    }
  }

  const onSettlementEvent = defineSubscriber({
    name: 'commerce.reconciliation_schedule',
    module: RECONCILIATION_MODULE,
    events: [
      dealCompletedView,
      paymentFinalizedView,
      paymentReorgedView,
      receiptIssuedView,
      paymentExpiredView,
      paymentFailedView,
    ],
    handler(ctx, env) {
      // Read-only scheduling only: never mutates deals, claims, observations, or receipts.
      scheduleDeal(env.payload.dealId, ctx.clock.now());
      return ok(undefined);
    },
  });

  const onDeletionCompleted = defineSubscriber({
    name: 'commerce.reconciliation_deletion_completed',
    module: RECONCILIATION_MODULE,
    events: [reconDeletionView],
    handler(ctx) {
      // Reports are derived data holding no evidence; delete all vault reports on account deletion.
      const allRes = queryAll<ReconciliationReport>(ctx.tx, reconciliationReportRepo);
      if (!allRes.ok) return allRes;
      for (const rec of allRes.value) {
        const rm = ctx.tx.repo(reconciliationReportRepo).remove(rec.id, { expectedRevision: rec.revision });
        if (!rm.ok) return rm;
      }
      scheduledDeals.clear();
      return ok(undefined);
    },
  });

  function scheduledIncrementalRuns(): readonly ScheduledIncrementalRun[] {
    return [...scheduledDeals.entries()].map(([dealId, scheduledForMs]) => ({ dealId, scheduledForMs }));
  }

  return {
    all: [run, dismiss, latest, list, onSettlementEvent, onDeletionCompleted] as const,
    run,
    dismiss,
    latest,
    list,
    scheduledIncrementalRuns,
  };
}

export type ReconciliationModule = ReturnType<typeof reconciliationDefinitions>;

const READ_PAGE_SIZE = 500;

function readAllReports(tx: Tx, tenantId: string): StoredRecord<ReconciliationReport>[] {
  const out: StoredRecord<ReconciliationReport>[] = [];
  let after: { value: null; id: string } | undefined;
  for (;;) {
    const rows = tx.records.query<ReconciliationReport>({
      tenant: tenantId,
      type: reconciliationReportRepo.type,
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

function idxOfReport(r: ReconciliationReport): [string | null, string | null, string | null, string | null] {
  return [r.status, r.completedAt ?? '', null, null];
}

export function createReconciliationExportSectionPort(storage: Storage) {
  return {
    section() {
      return {
        name: RECONCILIATION_EXPORT_SECTION,
        moduleId: RECONCILIATION_MODULE,
        schemas: [RECONCILIATION_REPORT_SCHEMA],
        media: false,
        classifications: { [RECONCILIATION_REPORT_SCHEMA]: RECONCILIATION_CLASSIFICATION_MAP.fields },
      };
    },
    async count(snapshot: { readonly tenantId: string }): Promise<number> {
      return storage.read((tx) => {
        const completed = readAllReports(tx, snapshot.tenantId).filter((r) => r.data.status === 'completed');
        return completed.length > 0 ? 1 : 0;
      });
    },
    async *lines(snapshot: { readonly tenantId: string }): AsyncIterable<{ readonly schema: string; readonly record: unknown }> {
      const latestReport = await storage.read((tx) => {
        const completed = readAllReports(tx, snapshot.tenantId).filter((r) => r.data.status === 'completed');
        return sortReportsNewestFirst(completed)[0]?.data;
      });
      if (latestReport) {
        yield { schema: RECONCILIATION_REPORT_SCHEMA, record: latestReport };
      }
    },
    async importLines(
      lines: AsyncIterable<{ readonly schema: string; readonly record: unknown }>,
      ctx: { readonly tenantId: string; readonly dryRun: boolean },
    ): Promise<{ imported: number; scheduledFreshRun: boolean }> {
      let imported = 0;
      const toWrite: ReconciliationReport[] = [];
      for await (const line of lines) {
        if (line.schema !== RECONCILIATION_REPORT_SCHEMA) continue;
        const parsed = reconciliationReportSchema.safeParse(line.record);
        if (!parsed.success) continue;
        toWrite.push({
          ...parsed.data,
          vaultId: ctx.tenantId as Id<string>,
          status: 'completed',
          imported: true,
        });
      }
      if (!ctx.dryRun && toWrite.length > 0) {
        const res = await storage.transaction((tx) => {
          let count = 0;
          for (const rec of toWrite) {
            const existing = tx.records.get<ReconciliationReport>(ctx.tenantId, reconciliationReportRepo.type, rec.id);
            if (existing) continue;
            const put = tx.records.put({
              tenant: ctx.tenantId,
              type: reconciliationReportRepo.type,
              id: rec.id,
              data: rec,
              idx: idxOfReport(rec),
              expectedRevision: 0,
              now: 0,
            });
            if (!put.ok) return put;
            count += 1;
          }
          return ok(count);
        });
        if (res.ok) imported = res.value;
      } else {
        imported = toWrite.length;
      }
      return { imported, scheduledFreshRun: imported > 0 };
    },
  };
}

export function createReconciliationDeletionPort(storage: Storage) {
  return {
    plan() {
      return {
        moduleId: RECONCILIATION_MODULE,
        willDelete: ['commerce.reconciliation_report'],
        willPseudonymize: [],
        blockers: [],
        steps: ['delete_reports'],
      };
    },
    async execute(ctx: { readonly requestId: string; readonly tenantId: string; readonly step: string }) {
      const res = await storage.transaction((tx) => {
        let deleted = 0;
        for (const row of readAllReports(tx, ctx.tenantId)) {
          const rm = tx.records.remove(ctx.tenantId, reconciliationReportRepo.type, row.id, row.revision);
          if (!rm.ok) return rm;
          deleted += 1;
        }
        return ok(deleted);
      });
      return { done: true, counts: { reportsDeleted: res.ok ? res.value : 0 } };
    },
  };
}

export function createReconciliationRetentionPurgePort(storage: Storage, tenantId: string) {
  return {
    kinds() {
      return [{ kind: reconciliationReportRepo.type, class: 'RET-SHORT' as const, anchorField: 'startedAt' }];
    },
    async purge(q: { readonly kind: string; readonly olderThan: string; readonly limit: number }) {
      if (q.kind !== reconciliationReportRepo.type || !isTimestamp(q.olderThan)) {
        return { purged: 0, rolledUp: 0, skippedHeld: 0 };
      }
      const thresholdMs = parseIso(q.olderThan);
      const res = await storage.transaction((tx) => {
        let purged = 0;
        for (const row of readAllReports(tx, tenantId)) {
          if (purged >= q.limit) break;
          const anchor = row.data.completedAt ?? row.data.startedAt;
          if (parseIso(anchor) < thresholdMs) {
            const rm = tx.records.remove(tenantId, reconciliationReportRepo.type, row.id, row.revision);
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
