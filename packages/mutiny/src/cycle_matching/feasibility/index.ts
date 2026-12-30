// F02.S02.M05 Cycle feasibility checks & LengthProfile registry (ADR-0016 local-first).
import {
  appError,
  defineCommand,
  defineErrors,
  defineEvent,
  defineQuery,
  defineRepo,
  err,
  ok,
  z,
  type AppError,
  type CommandContext,
  type Result,
} from '@classrup/kernel';
import { classification } from '@classrup/privacy';
import {
  convert as convertMoneyExact,
  money as makeCommerceMoney,
  percentBps,
  type Rational,
} from '@classrup/commerce';
import {
  DAY_MS,
  HOUR_MS,
  MAX_CROSS_CURRENCY_WINDOW_MS,
  MAX_TOTAL_WINDOW_MS,
  MINUTE_MS,
  computeContentCid,
  formatIsoMs,
  itemIdentityKey,
  mutinyCidSchema,
  mutinyDidSchema,
  mutinyIdSchema,
  mutinyTimestampSchema,
  nonNegativeMoneySchema,
  positiveMoneySchema,
  requireUserActor,
  tryParseIsoMs,
  type MutinyMoney,
} from '../../shared.ts';
import { computePairDistanceOrdinal, evaluateParticipantEligibility, type MatchingProfile } from '../party/index.ts';
import { isValuationBlockedForSubject, type ItemValuation } from '../../value_balancing/valuation/index.ts';

export const FEASIBILITY_MODULE = 'F02.S02.M05' as const;
export const FEASIBILITY_REPORT_SCHEMA = 'classrup.mutiny.feasibility_report/v1' as const;

export const FEASIBILITY_STALE_MS = 10 * MINUTE_MS;
const QUOTE_WARN_REMAINING_MS = 30 * MINUTE_MS;

export const feasibilityErrors = defineErrors({
  MUTINY_VALUE_OUT_OF_TOLERANCE: { status: 422, retryable: false },
  MUTINY_QUOTE_STALE: { status: 410, retryable: false },
  MUTINY_DISTANCE_EXCEEDED: { status: 422, retryable: false },
  MUTINY_PARTICIPANT_INELIGIBLE: { status: 422, retryable: false },
  MUTINY_CYCLE_TOO_LONG: { status: 422, retryable: false },
  MUTINY_DEADLINE_INVALID: { status: 422, retryable: false },
  MUTINY_VALUATION_DISPUTED: { status: 409, retryable: false },
  MUTINY_FEASIBILITY_STALE: { status: 409, retryable: true },
  MUTINY_PROFILE_LENGTH_MISMATCH: { status: 422, retryable: false },
});

/** Versioned per-length threshold profile registered by F02.S02.M01 (3), F02.S02.M02 (4), and F02.S02.M03 (default). */
export interface LengthProfile {
  /** Exact ring length (3, 4), or 0 for engine default fallback. */
  readonly length: number;
  readonly toleranceBps: number;
  readonly absoluteMinRef: MutinyMoney;
  readonly maxPairBucket: number;
  readonly imbalanceQuantumPermille: number;
  readonly minWantAgeMinutes: number;
  readonly maxOtherOpenCycles?: number;
  readonly version: string;
}

export const ENGINE_DEFAULT_LENGTH_PROFILE: LengthProfile = Object.freeze({
  length: 0,
  toleranceBps: 500,
  absoluteMinRef: Object.freeze({ amount: '500', currency: 'EUR' }),
  maxPairBucket: 4,
  imbalanceQuantumPermille: 10,
  minWantAgeMinutes: 15,
  version: 'engine.1',
});

export interface LengthProfileRegistry {
  register(profile: LengthProfile): void;
  get(length: number): { readonly profile: LengthProfile; readonly fallback: boolean };
  has(length: number): boolean;
  list(): readonly LengthProfile[];
}

export function createLengthProfileRegistry(
  defaultProfile: LengthProfile = ENGINE_DEFAULT_LENGTH_PROFILE,
): LengthProfileRegistry {
  const byLength = new Map<number, LengthProfile>();
  let engineDefault: LengthProfile = defaultProfile;

  return {
    register(profile: LengthProfile): void {
      if (profile.length === 0) {
        engineDefault = Object.freeze({ ...profile });
      } else {
        byLength.set(profile.length, Object.freeze({ ...profile }));
      }
    },
    get(length: number): { readonly profile: LengthProfile; readonly fallback: boolean } {
      const exact = byLength.get(length);
      if (exact) return { profile: exact, fallback: false };
      return { profile: engineDefault, fallback: true };
    },
    has(length: number): boolean {
      return byLength.has(length);
    },
    list(): readonly LengthProfile[] {
      return [engineDefault, ...[...byLength.entries()].sort((a, b) => a[0] - b[0]).map(([, p]) => p)];
    },
  };
}

/** Shared module registry populated by F02.S02.M01 (length 3), F02.S02.M02 (length 4), and F02.S02.M03 (engine default). */
export const defaultLengthProfileRegistry: LengthProfileRegistry = createLengthProfileRegistry();

const FALLBACK_DECIMALS: Readonly<Record<string, number>> = Object.freeze({
  EUR: 2,
  USD: 2,
  GBP: 2,
  CHF: 2,
  CAD: 2,
  JPY: 0,
  BTC: 8,
  ETH: 18,
  USDC: 6,
});

/**
 * Converts a LengthProfile `absoluteMinRef` (default 500 EUR minor) into `settlementCurrency`
 * using the pinned EUR->settlementCurrency quote with single HALF_EVEN rounding (MNY-4).
 */
export function convertAbsoluteMinRef(
  absoluteMinRef: MutinyMoney,
  settlementCurrency: string,
  toleranceRefRate?: Rational,
  baseDecimals?: number,
  quoteDecimals?: number,
): Result<bigint, AppError> {
  if (absoluteMinRef.currency === settlementCurrency) {
    return ok(BigInt(absoluteMinRef.amount));
  }
  if (!toleranceRefRate) {
    return ok(BigInt(absoluteMinRef.amount));
  }
  const db = baseDecimals ?? FALLBACK_DECIMALS[absoluteMinRef.currency] ?? 2;
  const dq = quoteDecimals ?? FALLBACK_DECIMALS[settlementCurrency] ?? 2;
  const src = makeCommerceMoney(absoluteMinRef.amount, absoluteMinRef.currency);
  if (!src.ok) return err(appError('VALIDATION_FAILED'));
  const conv = convertMoneyExact(
    src.value,
    { base: absoluteMinRef.currency, quote: settlementCurrency, rate: toleranceRefRate },
    db,
    dq,
    'HALF_EVEN',
  );
  if (!conv.ok) return err(appError('VALIDATION_FAILED'));
  return ok(conv.value.amount);
}

/** MNY-5 tolerance: `max(round_half_even(largerSide * toleranceBps / 10000), absoluteMinMinor)`. */
export function computeParticipantToleranceMinor(
  givesMinor: bigint,
  receivesMinor: bigint,
  currency: string,
  toleranceBps: number,
  absoluteMinMinor: bigint,
): bigint {
  const larger = givesMinor >= receivesMinor ? givesMinor : receivesMinor;
  const largerMoney = makeCommerceMoney(larger, currency);
  let pctMinor = (larger * BigInt(toleranceBps)) / 10000n;
  if (largerMoney.ok) {
    const bpsRes = percentBps(largerMoney.value, BigInt(toleranceBps), 'HALF_EVEN');
    if (bpsRes.ok) pctMinor = bpsRes.value.amount;
  }
  return pctMinor >= absoluteMinMinor ? pctMinor : absoluteMinMinor;
}

export const feasibilityCheckCodeSchema = z.enum([
  'C01',
  'C02',
  'C03',
  'C04',
  'C05',
  'C06',
  'C07',
  'C08',
  'C09',
  'C10',
  'C11',
  'C12',
  'C13',
]);
export type FeasibilityCheckCode = z.output<typeof feasibilityCheckCodeSchema>;

export const feasibilityCheckStatusSchema = z.enum(['pass', 'warn', 'fail']);
export const feasibilityBasisSchema = z.enum(['local', 'signed_projection', 'peer_claim', 'unverifiable']);

export const feasibilityCheckItemSchema = z.strictObject({
  code: feasibilityCheckCodeSchema,
  status: feasibilityCheckStatusSchema,
  basis: feasibilityBasisSchema,
  participantId: mutinyDidSchema.optional(),
  legId: mutinyIdSchema.optional(),
  params: z.record(z.string().max(64), z.unknown()),
});
export type FeasibilityCheckItem = z.output<typeof feasibilityCheckItemSchema>;

export const valueGapEntrySchema = z.strictObject({
  participantId: mutinyDidSchema,
  givesMinor: z.string().min(1).max(40),
  receivesMinor: z.string().min(1).max(40),
  gapMinor: z.string().min(1).max(40),
  toleranceMinor: z.string().min(1).max(40),
  withinTolerance: z.boolean(),
});
export type ValueGapEntry = z.output<typeof valueGapEntrySchema>;

export const suggestedFixSchema = z.strictObject({
  kind: z.enum(['add_compensation', 'refresh_quote', 'remove_item']),
  params: z.record(z.string().max(64), z.unknown()),
});

export const feasibilityOverallSchema = z.enum(['feasible', 'feasible_with_conditions', 'infeasible']);
export type FeasibilityOverall = z.output<typeof feasibilityOverallSchema>;

export const feasibilityReportSchema = z.strictObject({
  id: mutinyIdSchema,
  tenantId: mutinyIdSchema,
  subjectType: z.enum(['suggestion', 'trade_proposal', 'cycle']),
  subjectId: mutinyIdSchema,
  subjectRevisionHash: mutinyCidSchema.optional(),
  evaluatedAt: mutinyTimestampSchema,
  staleAt: mutinyTimestampSchema,
  overall: feasibilityOverallSchema,
  checks: z.array(feasibilityCheckItemSchema).min(13).max(64),
  valueGaps: z.array(valueGapEntrySchema).max(64),
  suggestedFix: suggestedFixSchema.optional(),
  inputHash: mutinyCidSchema,
  revision: z.int().min(1),
  createdAt: mutinyTimestampSchema,
  updatedAt: mutinyTimestampSchema,
});
export type FeasibilityReport = z.output<typeof feasibilityReportSchema>;

export const feasibilityReportRepo = defineRepo({
  type: 'mutiny.feasibility_report',
  schema: feasibilityReportSchema,
  indexes: {
    subject: (d) => `${d.subjectType}\u0000${d.subjectId}`,
    subjectHash: (d) => `${d.subjectType}\u0000${d.subjectId}\u0000${d.subjectRevisionHash ?? ''}`,
  },
});

export const FEASIBILITY_CLASSIFICATION_MAP: classification.ClassificationMap = Object.freeze({
  schema: FEASIBILITY_REPORT_SCHEMA,
  fields: Object.fromEntries(
    classification.fieldPathsOfZod(feasibilityReportSchema).map((path) => [path, { class: 'P2' as const }]),
  ),
});
try {
  classification.registerClassification(FEASIBILITY_CLASSIFICATION_MAP);
} catch {
  // Idempotent across repeated module loads.
}

export const feasibilityCheckedEvent = defineEvent(
  'mutiny.cycle.feasibility_checked',
  1,
  'P2',
  z.strictObject({
    reportId: mutinyIdSchema,
    subjectType: z.enum(['suggestion', 'trade_proposal', 'cycle']),
    subjectId: mutinyIdSchema,
    subjectRevisionHash: mutinyCidSchema.optional(),
    overall: feasibilityOverallSchema,
    failedCodes: z.array(feasibilityCheckCodeSchema).max(64),
    warnedCodes: z.array(feasibilityCheckCodeSchema).max(64),
  }),
);

export interface FeasibilityLegInput {
  readonly legId: string;
  readonly giverId: string;
  readonly receiverId: string;
  readonly items: readonly {
    readonly listingId: string;
    readonly listingCid: string;
    readonly variantId?: string;
    readonly inventoryItemId?: string;
    readonly quantity: number;
    readonly normalizedValueMinor: string;
    readonly valuation?: ItemValuation;
    readonly ownOwned?: boolean;
    readonly ownAvailable?: boolean;
    readonly peerListingVerified?: boolean;
    readonly peerListingPublishedAndUnexpired?: boolean;
  }[];
  readonly giverCell?: string;
  readonly receiverWantCell?: string;
  readonly distanceBucket?: number;
}

export interface FeasibilitySubjectInput {
  readonly subjectType: 'suggestion' | 'trade_proposal' | 'cycle';
  readonly subjectId: string;
  readonly subjectRevisionHash?: string;
  readonly localPrincipal: string;
  readonly participantIds: readonly string[];
  readonly legs: readonly FeasibilityLegInput[];
  readonly settlementCurrency: string;
  readonly toleranceRefRate?: Rational;
  readonly settlementDecimals?: number;
  readonly compensationOffsets?: readonly { readonly payerId: string; readonly payeeId: string; readonly amountMinor: string }[];
  /** Signed accepted imbalances from the head revision snapshot ONLY (never unsigned local inputs). */
  readonly signedAcceptedImbalances?: readonly { readonly actorId: string; readonly maxAmount: MutinyMoney }[];
  readonly quotes?: readonly { readonly quoteId: string; readonly expiresAt: string }[];
  readonly quoteServiceUnavailable?: boolean;
  readonly profilesByActor?: Readonly<Record<string, MatchingProfile | undefined>>;
  readonly localBlockedActors?: readonly string[];
  readonly tenantMaxCycleLength?: number;
  readonly consentDeadline?: string;
  readonly executionWindowMs?: number;
  readonly isCrossCurrency?: boolean;
  readonly phase?: 'revision' | 'consent';
  readonly nowMs: number;
}

export interface PureFeasibilityOutput {
  readonly overall: FeasibilityOverall;
  readonly checks: readonly FeasibilityCheckItem[];
  readonly valueGaps: readonly ValueGapEntry[];
  readonly suggestedFix?: z.output<typeof suggestedFixSchema>;
  readonly inputHash: string;
}

/** Pure, deterministic feasibility evaluation over C01..C13 (PS-016). */
export function checkFeasibility(
  input: FeasibilitySubjectInput,
  effectiveProfile?: LengthProfile,
  registry: LengthProfileRegistry = defaultLengthProfileRegistry,
): PureFeasibilityOutput {
  const length = input.participantIds.length;
  const profile = effectiveProfile ?? registry.get(length).profile;
  const checks: FeasibilityCheckItem[] = [];
  const isDirect = input.subjectType === 'trade_proposal';
  const nowMs = input.nowMs;

  // C01: participant uniqueness
  const uniqueParticipants = new Set(input.participantIds);
  checks.push({
    code: 'C01',
    status: uniqueParticipants.size === input.participantIds.length && length >= 2 && length <= 8 ? 'pass' : 'fail',
    basis: 'local',
    params:
      uniqueParticipants.size !== input.participantIds.length
        ? { errorCode: 'MUTINY_PARTICIPANT_DUPLICATE' }
        : { count: length },
  });

  // C02: item uniqueness across legs by (giverId, listingId, variantId?) (N29)
  const itemLocations = new Map<string, string[]>();
  for (const leg of input.legs) {
    for (const item of leg.items) {
      const key = itemIdentityKey(leg.giverId, item.listingId, item.variantId);
      const list = itemLocations.get(key) ?? [];
      list.push(leg.legId);
      itemLocations.set(key, list);
    }
  }
  const dupLegs = [...itemLocations.values()].filter((legs) => legs.length > 1).flat();
  checks.push({
    code: 'C02',
    status: dupLegs.length === 0 ? 'pass' : 'fail',
    basis: 'local',
    params: dupLegs.length > 0 ? { errorCode: 'MUTINY_ITEM_DUPLICATE', duplicateLegIds: dupLegs } : {},
  });

  // C03 & C04: ownership and availability (distinct local vs signed_projection vs unverifiable basis)
  let c03Status: 'pass' | 'warn' | 'fail' = 'pass';
  let c03Basis: 'local' | 'signed_projection' | 'unverifiable' = 'local';
  let c04Status: 'pass' | 'warn' | 'fail' = 'pass';
  let c04Basis: 'local' | 'signed_projection' | 'unverifiable' = 'local';
  const c03Params: Record<string, unknown> = {};
  const c04Params: Record<string, unknown> = {};

  for (const leg of input.legs) {
    const isOwn = leg.giverId === input.localPrincipal;
    for (const item of leg.items) {
      if (isOwn) {
        if (item.ownOwned === false) {
          c03Status = 'fail';
          c03Params.errorCode = 'MUTINY_ITEM_NOT_OWNED';
        }
        if (item.ownAvailable === false) {
          c04Status = 'fail';
          c04Params.errorCode = 'MUTINY_ITEM_UNAVAILABLE';
          c04Params.reason = 'item_reserved_elsewhere';
        }
      } else {
        if (item.peerListingVerified === false) {
          if (c03Status !== 'fail') c03Status = 'warn';
          c03Basis = 'unverifiable';
        } else if (c03Basis === 'local') {
          c03Basis = 'signed_projection';
        }
        if (item.peerListingPublishedAndUnexpired === false) {
          c04Status = 'fail';
          c04Params.errorCode = 'MUTINY_ITEM_UNAVAILABLE';
        } else if (item.peerListingVerified === false) {
          if (c04Status !== 'fail') c04Status = 'warn';
          c04Basis = 'unverifiable';
        } else if (c04Basis === 'local') {
          c04Basis = 'signed_projection';
        }
      }
    }
  }
  checks.push({ code: 'C03', status: c03Status, basis: c03Basis, params: c03Params });
  checks.push({ code: 'C04', status: c04Status, basis: c04Basis, params: c04Params });

  // C05: MNY-5 value tolerance
  const absMinRes = convertAbsoluteMinRef(
    profile.absoluteMinRef,
    input.settlementCurrency,
    input.toleranceRefRate,
    undefined,
    input.settlementDecimals,
  );
  const absoluteMinMinor = absMinRes.ok ? absMinRes.value : BigInt(profile.absoluteMinRef.amount);

  const givesMap = new Map<string, bigint>();
  const receivesMap = new Map<string, bigint>();
  for (const pid of input.participantIds) {
    givesMap.set(pid, 0n);
    receivesMap.set(pid, 0n);
  }
  for (const leg of input.legs) {
    for (const item of leg.items) {
      const val = BigInt(item.normalizedValueMinor) * BigInt(item.quantity);
      givesMap.set(leg.giverId, (givesMap.get(leg.giverId) ?? 0n) + val);
      receivesMap.set(leg.receiverId, (receivesMap.get(leg.receiverId) ?? 0n) + val);
    }
  }
  for (const comp of input.compensationOffsets ?? []) {
    const amt = BigInt(comp.amountMinor);
    givesMap.set(comp.payerId, (givesMap.get(comp.payerId) ?? 0n) + amt);
    receivesMap.set(comp.payeeId, (receivesMap.get(comp.payeeId) ?? 0n) + amt);
  }

  const acceptedMap = new Map<string, bigint>();
  for (const acc of input.signedAcceptedImbalances ?? []) {
    if (acc.maxAmount.currency === input.settlementCurrency) {
      acceptedMap.set(acc.actorId, BigInt(acc.maxAmount.amount));
    }
  }

  const valueGaps: ValueGapEntry[] = [];
  let c05Fail = false;
  let usedSignedAcceptance = false;
  let maxGapMinor = 0n;

  for (const pid of input.participantIds) {
    const g = givesMap.get(pid) ?? 0n;
    const r = receivesMap.get(pid) ?? 0n;
    const gap = g >= r ? g - r : r - g;
    const tol = computeParticipantToleranceMinor(g, r, input.settlementCurrency, profile.toleranceBps, absoluteMinMinor);
    const acceptedMax = acceptedMap.get(pid);
    const coveredByAcceptance = acceptedMax !== undefined && gap <= acceptedMax;
    if (gap > tol && coveredByAcceptance) usedSignedAcceptance = true;
    const within = gap <= tol || coveredByAcceptance;
    if (!within) {
      c05Fail = true;
      if (gap > maxGapMinor) maxGapMinor = gap;
    }
    valueGaps.push({
      participantId: pid,
      givesMinor: g.toString(),
      receivesMinor: r.toString(),
      gapMinor: gap.toString(),
      toleranceMinor: tol.toString(),
      withinTolerance: within,
    });
  }
  checks.push({
    code: 'C05',
    status: c05Fail ? 'fail' : 'pass',
    basis: usedSignedAcceptance ? 'signed_projection' : 'local',
    params: c05Fail
      ? { errorCode: 'MUTINY_VALUE_OUT_OF_TOLERANCE', profileVersion: profile.version }
      : { profileVersion: profile.version },
  });

  // C06: pinned FX quote freshness
  let c06Status: 'pass' | 'warn' | 'fail' = 'pass';
  let c06Basis: 'local' | 'unverifiable' = 'local';
  const c06Params: Record<string, unknown> = {};
  if (input.quoteServiceUnavailable) {
    c06Status = 'warn';
    c06Basis = 'unverifiable';
  } else {
    for (const q of input.quotes ?? []) {
      const exp = tryParseIsoMs(q.expiresAt);
      if (exp === null || exp <= nowMs) {
        c06Status = 'fail';
        c06Params.errorCode = 'MUTINY_QUOTE_STALE';
        c06Params.quoteId = q.quoteId;
        break;
      }
      if (exp - nowMs < QUOTE_WARN_REMAINING_MS && c06Status === 'pass') {
        c06Status = 'warn';
        c06Params.quoteId = q.quoteId;
      }
    }
  }
  checks.push({ code: 'C06', status: c06Status, basis: c06Basis, params: c06Params });

  // C07: distance check (notApplicable for trade_proposal per V16)
  if (isDirect) {
    checks.push({ code: 'C07', status: 'pass', basis: 'local', params: { notApplicable: true } });
  } else {
    let c07Status: 'pass' | 'warn' | 'fail' = 'pass';
    const c07Params: Record<string, unknown> = {};
    for (const leg of input.legs) {
      let pairBucket = leg.distanceBucket;
      if (pairBucket === undefined && leg.giverCell && leg.receiverWantCell) {
        const res = computePairDistanceOrdinal(leg.giverCell, leg.receiverWantCell);
        if (!res.ok) {
          c07Status = 'fail';
          c07Params.errorCode = res.error.code;
          break;
        }
        pairBucket = res.value;
      }
      if (pairBucket !== undefined) {
        const giverMax = input.profilesByActor?.[leg.giverId]?.maxDistanceBucket ?? 4;
        const recvMax = input.profilesByActor?.[leg.receiverId]?.maxDistanceBucket ?? 4;
        if (pairBucket > profile.maxPairBucket || pairBucket > giverMax || pairBucket > recvMax) {
          c07Status = 'fail';
          c07Params.errorCode = 'MUTINY_DISTANCE_EXCEEDED';
          c07Params.legId = leg.legId;
          break;
        }
      }
    }
    checks.push({ code: 'C07', status: c07Status, basis: 'signed_projection', params: c07Params });
  }

  // C08: local block check (never names blocker/blocked DID)
  const blockedSet = new Set(input.localBlockedActors ?? []);
  const hasBlocked = input.participantIds.some((pid) => pid !== input.localPrincipal && blockedSet.has(pid));
  checks.push({
    code: 'C08',
    status: hasBlocked ? 'fail' : 'pass',
    basis: 'local',
    params: hasBlocked ? { errorCode: 'BLOCKED_PARTY' } : {},
  });

  // C09: opt-in & pause eligibility (notApplicable for trade_proposal per V16)
  if (isDirect) {
    checks.push({ code: 'C09', status: 'pass', basis: 'local', params: { notApplicable: true } });
  } else {
    let c09Fail = false;
    let c09Participant: string | undefined;
    if (input.profilesByActor) {
      for (const pid of input.participantIds) {
        const prof = input.profilesByActor[pid];
        const elig = evaluateParticipantEligibility({
          profile: prof,
          actorId: pid,
          cycleLength: length,
          nowMs,
        });
        if (!elig.eligible && elig.reason === 'MUTINY_PARTICIPANT_INELIGIBLE') {
          c09Fail = true;
          c09Participant = pid;
          break;
        }
      }
    }
    checks.push({
      code: 'C09',
      status: c09Fail ? 'fail' : 'pass',
      basis: 'signed_projection',
      ...(c09Participant !== undefined ? { participantId: c09Participant } : {}),
      params: c09Fail ? { errorCode: 'MUTINY_PARTICIPANT_INELIGIBLE' } : {},
    });
  }

  // C10: maxCycleLength check (notApplicable for trade_proposal per V16)
  if (isDirect) {
    checks.push({ code: 'C10', status: 'pass', basis: 'local', params: { notApplicable: true } });
  } else {
    let c10Fail = false;
    let c10Participant: string | undefined;
    if (input.tenantMaxCycleLength !== undefined && length > input.tenantMaxCycleLength) {
      c10Fail = true;
    }
    if (!c10Fail && input.profilesByActor) {
      for (const pid of input.participantIds) {
        const prof = input.profilesByActor[pid];
        if (prof && length > prof.maxCycleLength) {
          c10Fail = true;
          c10Participant = pid;
          break;
        }
      }
    }
    checks.push({
      code: 'C10',
      status: c10Fail ? 'fail' : 'pass',
      basis: 'signed_projection',
      ...(c10Participant !== undefined ? { participantId: c10Participant } : {}),
      params: c10Fail ? { errorCode: 'MUTINY_CYCLE_TOO_LONG' } : {},
    });
  }

  // C11: deadline checks (V11 revision-time range vs V14 consent-time before-deadline)
  let c11Status: 'pass' | 'fail' = 'pass';
  const c11Params: Record<string, unknown> = {};
  if (input.consentDeadline) {
    const deadlineMs = tryParseIsoMs(input.consentDeadline);
    if (deadlineMs === null || deadlineMs <= nowMs) {
      c11Status = 'fail';
      c11Params.errorCode = input.phase === 'consent' ? 'EXPIRED' : 'MUTINY_DEADLINE_INVALID';
    } else if (input.phase !== 'consent') {
      const delta = deadlineMs - nowMs;
      const maxConsent = isDirect ? 14 * DAY_MS : 7 * DAY_MS;
      if (delta < HOUR_MS || delta > maxConsent) {
        c11Status = 'fail';
        c11Params.errorCode = 'MUTINY_DEADLINE_INVALID';
      }
      if (input.isCrossCurrency) {
        if (delta > MAX_CROSS_CURRENCY_WINDOW_MS) {
          c11Status = 'fail';
          c11Params.errorCode = 'MUTINY_DEADLINE_INVALID';
        }
        for (const q of input.quotes ?? []) {
          const qExp = tryParseIsoMs(q.expiresAt);
          if (qExp !== null && deadlineMs > qExp) {
            c11Status = 'fail';
            c11Params.errorCode = 'MUTINY_DEADLINE_INVALID';
          }
        }
      }
      if (input.executionWindowMs !== undefined) {
        if (
          input.executionWindowMs < DAY_MS ||
          input.executionWindowMs > 23 * DAY_MS ||
          delta + input.executionWindowMs > MAX_TOTAL_WINDOW_MS
        ) {
          c11Status = 'fail';
          c11Params.errorCode = 'MUTINY_DEADLINE_INVALID';
        }
      }
    }
  }
  checks.push({ code: 'C11', status: c11Status, basis: 'local', params: c11Params });

  // C12: valuation dispute / automatic plausibility flag check
  let c12Fail = false;
  for (const leg of input.legs) {
    for (const item of leg.items) {
      if (item.valuation && isValuationBlockedForSubject(item.valuation, input.subjectId)) {
        c12Fail = true;
        break;
      }
    }
    if (c12Fail) break;
  }
  checks.push({
    code: 'C12',
    status: c12Fail ? 'fail' : 'pass',
    basis: 'signed_projection',
    params: c12Fail ? { errorCode: 'MUTINY_VALUATION_DISPUTED' } : {},
  });

  // C13: report freshness (always fresh at evaluation time)
  checks.push({
    code: 'C13',
    status: 'pass',
    basis: 'local',
    params: { staleAfterMs: FEASIBILITY_STALE_MS },
  });

  const hasFail = checks.some((c) => c.status === 'fail');
  const hasCondition = checks.some((c) => c.status === 'warn' || c.basis === 'unverifiable' || c.basis === 'peer_claim');
  const overall: FeasibilityOverall = hasFail
    ? 'infeasible'
    : hasCondition
      ? 'feasible_with_conditions'
      : 'feasible';

  let suggestedFix: z.output<typeof suggestedFixSchema> | undefined;
  if (c05Fail) {
    suggestedFix = { kind: 'add_compensation', params: { maxGapMinor: maxGapMinor.toString(), currency: input.settlementCurrency } };
  } else if (c06Status === 'fail' || c06Status === 'warn') {
    suggestedFix = { kind: 'refresh_quote', params: {} };
  } else if (c04Status === 'fail') {
    suggestedFix = { kind: 'remove_item', params: {} };
  }

  const inputHash = computeContentCid({
    subjectType: input.subjectType,
    subjectId: input.subjectId,
    subjectRevisionHash: input.subjectRevisionHash ?? null,
    participantIds: input.participantIds,
    legs: input.legs.map((l) => ({
      legId: l.legId,
      giverId: l.giverId,
      receiverId: l.receiverId,
      items: l.items.map((it) => ({
        listingId: it.listingId,
        listingCid: it.listingCid,
        variantId: it.variantId ?? null,
        quantity: it.quantity,
        normalizedValueMinor: it.normalizedValueMinor,
      })),
    })),
    settlementCurrency: input.settlementCurrency,
    profileVersion: profile.version,
  });

  return {
    overall,
    checks,
    valueGaps,
    ...(suggestedFix !== undefined ? { suggestedFix } : {}),
    inputHash,
  };
}

export function isFeasibilityReportStale(report: Pick<FeasibilityReport, 'staleAt'>, nowMs: number): boolean {
  const staleAtMs = tryParseIsoMs(report.staleAt);
  return staleAtMs === null || nowMs >= staleAtMs;
}

export interface FeasibilityOptions {
  readonly registry?: LengthProfileRegistry;
  readonly resolveSubject?: (
    ctx: CommandContext,
    input: { readonly subjectType: 'suggestion' | 'trade_proposal' | 'cycle'; readonly subjectId: string; readonly revisionHash?: string },
  ) => FeasibilitySubjectInput | undefined;
}

export function feasibilityDefinitions(options: FeasibilityOptions = {}) {
  const registry = options.registry ?? defaultLengthProfileRegistry;

  const check = defineCommand({
    name: 'mutiny.feasibility.check',
    module: FEASIBILITY_MODULE,
    capability: 'mutiny.feasibility.check',
    idempotent: true,
    input: z.strictObject({
      subjectType: z.enum(['suggestion', 'trade_proposal', 'cycle']),
      subjectId: mutinyIdSchema,
      revisionHash: mutinyCidSchema.optional(),
      /** Optional direct subject snapshot for standalone calls when resolveSubject port is not wired. */
      subject: z
        .strictObject({
          participantIds: z.array(mutinyDidSchema).min(2).max(8),
          settlementCurrency: z.string().min(3).max(10),
          legs: z
            .array(
              z.strictObject({
                legId: mutinyIdSchema,
                giverId: mutinyDidSchema,
                receiverId: mutinyDidSchema,
                items: z
                  .array(
                    z.strictObject({
                      listingId: mutinyIdSchema,
                      listingCid: mutinyCidSchema,
                      variantId: mutinyIdSchema.optional(),
                      quantity: z.int().min(1).max(99),
                      normalizedValueMinor: z.string().min(1).max(40),
                    }),
                  )
                  .min(1)
                  .max(5),
                distanceBucket: z.int().min(0).max(4).optional(),
              }),
            )
            .min(1)
            .max(8),
          consentDeadline: mutinyTimestampSchema.optional(),
          executionWindowMs: z.int().min(0).optional(),
          signedAcceptedImbalances: z
            .array(z.strictObject({ actorId: mutinyDidSchema, maxAmount: nonNegativeMoneySchema }))
            .max(8)
            .optional(),
        })
        .optional(),
    }),
    handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const nowMs = ctx.clock.now();
      const nowIso = formatIsoMs(nowMs);

      const resolved: FeasibilitySubjectInput | undefined =
        options.resolveSubject?.(ctx, {
          subjectType: input.subjectType,
          subjectId: input.subjectId,
          revisionHash: input.revisionHash,
        }) ??
        (input.subject
          ? {
              subjectType: input.subjectType,
              subjectId: input.subjectId,
              subjectRevisionHash: input.revisionHash,
              localPrincipal: actor.value,
              participantIds: input.subject.participantIds,
              legs: input.subject.legs,
              settlementCurrency: input.subject.settlementCurrency,
              consentDeadline: input.subject.consentDeadline,
              executionWindowMs: input.subject.executionWindowMs,
              signedAcceptedImbalances: input.subject.signedAcceptedImbalances,
              nowMs,
            }
          : undefined);

      if (!resolved) {
        return err(appError('NOT_FOUND'));
      }

      const evaluated = checkFeasibility({ ...resolved, nowMs }, undefined, registry);
      const staleAt = formatIsoMs(nowMs + FEASIBILITY_STALE_MS);

      const repo = ctx.tx.repo(feasibilityReportRepo);
      const reportId = ctx.ids.next();
      const report: FeasibilityReport = {
        id: reportId,
        tenantId: ctx.tenantId,
        subjectType: input.subjectType,
        subjectId: input.subjectId,
        ...(input.revisionHash !== undefined ? { subjectRevisionHash: input.revisionHash } : {}),
        evaluatedAt: nowIso,
        staleAt,
        overall: evaluated.overall,
        checks: [...evaluated.checks],
        valueGaps: [...evaluated.valueGaps],
        ...(evaluated.suggestedFix !== undefined ? { suggestedFix: evaluated.suggestedFix } : {}),
        inputHash: evaluated.inputHash,
        revision: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const saved = repo.put(reportId, report, { expectedRevision: 0 });
      if (!saved.ok) return saved;

      ctx.emit(feasibilityCheckedEvent, {
        aggregate: { type: 'feasibility_report', id: reportId },
        revision: saved.value.revision,
        payload: {
          reportId,
          subjectType: input.subjectType,
          subjectId: input.subjectId,
          ...(input.revisionHash !== undefined ? { subjectRevisionHash: input.revisionHash } : {}),
          overall: evaluated.overall,
          failedCodes: evaluated.checks.filter((c) => c.status === 'fail').map((c) => c.code),
          warnedCodes: evaluated.checks.filter((c) => c.status === 'warn').map((c) => c.code),
        },
      });

      return ok({
        reportId,
        overall: evaluated.overall,
        checks: evaluated.checks,
        valueGaps: evaluated.valueGaps,
        ...(evaluated.suggestedFix !== undefined ? { suggestedFix: evaluated.suggestedFix } : {}),
        staleAt,
      });
    },
  });

  const get = defineQuery({
    name: 'mutiny.feasibility.get',
    module: FEASIBILITY_MODULE,
    capability: 'mutiny.feasibility.read',
    input: z.strictObject({ reportId: mutinyIdSchema }),
    handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const found = ctx.tx.repo(feasibilityReportRepo).get(input.reportId);
      if (!found) return err(appError('NOT_FOUND'));
      return ok({
        report: found.data,
        stale: isFeasibilityReportStale(found.data, ctx.clock.now()),
      });
    },
  });

  const latestForSubject = defineQuery({
    name: 'mutiny.feasibility.latest_for_subject',
    module: FEASIBILITY_MODULE,
    capability: 'mutiny.feasibility.read',
    input: z.strictObject({
      subjectType: z.enum(['suggestion', 'trade_proposal', 'cycle']),
      subjectId: mutinyIdSchema,
      revisionHash: mutinyCidSchema.optional(),
    }),
    handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const res = ctx.tx.repo(feasibilityReportRepo).query({
        where:
          input.revisionHash !== undefined
            ? { subjectHash: `${input.subjectType}\u0000${input.subjectId}\u0000${input.revisionHash}` }
            : { subject: `${input.subjectType}\u0000${input.subjectId}` },
        limit: 50,
      });
      if (!res.ok) return res;
      const sorted = res.value.items
        .map((r) => r.data)
        .sort((a, b) => (a.evaluatedAt < b.evaluatedAt ? 1 : a.evaluatedAt > b.evaluatedAt ? -1 : 0));
      const latest = sorted[0];
      if (!latest) return ok({ stale: true });
      return ok({
        report: latest,
        stale: isFeasibilityReportStale(latest, ctx.clock.now()),
      });
    },
  });

  return {
    check,
    get,
    latestForSubject,
    all: [check, get, latestForSubject] as const,
  };
}
