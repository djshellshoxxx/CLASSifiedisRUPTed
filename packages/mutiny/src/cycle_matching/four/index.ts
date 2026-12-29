// F02.S02.M02 Four-party cycles: length-4 LengthProfile of the matcher (ADR-0005, ADR-0016, FLOW-05).
// Library module: owns no records, emits no events, produces no signed statements.
import {
  appError,
  defineErrors,
  defineQuery,
  err,
  ok,
  z,
  type AppError,
  type Result,
} from '@classrup/kernel';
import type { Rational } from '@classrup/commerce';
import { mutinyIdSchema, requireUserActor, type MutinyMoney } from '../../shared.ts';
import { ordinalToDistanceBucket } from '../party/index.ts';
import {
  computeParticipantToleranceMinor,
  convertAbsoluteMinRef,
  defaultLengthProfileRegistry,
  feasibilityErrors,
  type LengthProfile,
  type LengthProfileRegistry,
} from '../feasibility/index.ts';
import { cycleSuggestionRepo, type StoredCycleSuggestion } from '../n/index.ts';

export const CYCLE4_MODULE = 'F02.S02.M02' as const;
export const CYCLE4_DROPOUT_NOTICE_KEY = 'mutiny.cycle4.dropout_notice' as const;

export const cycle4Errors = defineErrors({
  MUTINY_FOUR_LENGTH_PREFERENCE: { status: 422, retryable: false },
  MUTINY_FOUR_DISTANCE: { status: 422, retryable: false },
});

export const LENGTH_4_PROFILE: LengthProfile = Object.freeze({
  length: 4,
  toleranceBps: 500, // 5% per leg (FLOW-05)
  absoluteMinRef: Object.freeze({ amount: '500', currency: 'EUR' }),
  maxPairBucket: 2, // 10_25 per F02.S02.M04 ordinal mapping (stricter than 3-party)
  imbalanceQuantumPermille: 10,
  minWantAgeMinutes: 15,
  maxOtherOpenCycles: 2, // Consent-time local-only guard in F02.S03.M01
  version: 'p4.2',
});

// Register immutable-per-release length-4 profile with the shared F02.S02.M05 registry.
defaultLengthProfileRegistry.register(LENGTH_4_PROFILE);

export interface Cycle4ProfileOverride {
  readonly toleranceBps?: number;
  readonly absoluteMinRefMinorEur?: number;
  readonly maxPairBucket?: number;
  readonly maxOtherOpenCycles?: number;
}

/** Validates and applies bounded overrides (V01, V04). */
export function resolveCycle4Profile(
  override?: Cycle4ProfileOverride,
): Result<LengthProfile & { readonly overridden: boolean; readonly maxOtherOpenCycles: number }, AppError> {
  if (!override) {
    return ok({
      ...LENGTH_4_PROFILE,
      maxOtherOpenCycles: LENGTH_4_PROFILE.maxOtherOpenCycles!,
      overridden: false,
    });
  }
  const toleranceBps = override.toleranceBps ?? LENGTH_4_PROFILE.toleranceBps;
  if (!Number.isInteger(toleranceBps) || toleranceBps < 0 || toleranceBps > 1000) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'toleranceBps', code: 'OUT_OF_RANGE' }] }));
  }
  const absEur = override.absoluteMinRefMinorEur ?? Number(LENGTH_4_PROFILE.absoluteMinRef.amount);
  if (!Number.isInteger(absEur) || absEur < 0 || absEur > 10000) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'absoluteMinRef', code: 'OUT_OF_RANGE' }] }));
  }
  const maxPairBucket = override.maxPairBucket ?? LENGTH_4_PROFILE.maxPairBucket;
  if (!Number.isInteger(maxPairBucket) || maxPairBucket < 0 || maxPairBucket > 4) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'maxPairBucket', code: 'OUT_OF_RANGE' }] }));
  }
  const maxOtherOpenCycles = override.maxOtherOpenCycles ?? LENGTH_4_PROFILE.maxOtherOpenCycles!;
  if (!Number.isInteger(maxOtherOpenCycles) || maxOtherOpenCycles < 0 || maxOtherOpenCycles > 5) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'maxOtherOpenCycles', code: 'OUT_OF_RANGE' }] }));
  }
  const overridden =
    toleranceBps !== LENGTH_4_PROFILE.toleranceBps ||
    absEur !== Number(LENGTH_4_PROFILE.absoluteMinRef.amount) ||
    maxPairBucket !== LENGTH_4_PROFILE.maxPairBucket ||
    maxOtherOpenCycles !== LENGTH_4_PROFILE.maxOtherOpenCycles;
  return ok({
    ...LENGTH_4_PROFILE,
    toleranceBps,
    absoluteMinRef: { amount: String(absEur), currency: 'EUR' },
    maxPairBucket,
    maxOtherOpenCycles,
    version: overridden ? `${LENGTH_4_PROFILE.version}+override` : LENGTH_4_PROFILE.version,
    overridden,
  });
}

/**
 * Pure 4-party admission rules (V02, V03).
 * Never evaluates other participants' private open-cycle counts (overload is enforced locally at consent time in F02.S03.M01).
 */
export function checkFourPartyAdmission(input: {
  readonly participantMaxLengths: readonly number[];
  readonly pairDistanceBuckets: readonly number[];
  readonly maxPairBucket?: number;
}): Result<void, AppError> {
  if (input.participantMaxLengths.some((m) => m < 4)) {
    return err(cycle4Errors.make('MUTINY_FOUR_LENGTH_PREFERENCE'));
  }
  const limitBucket = input.maxPairBucket ?? LENGTH_4_PROFILE.maxPairBucket;
  if (input.pairDistanceBuckets.some((b) => b > limitBucket)) {
    return err(cycle4Errors.make('MUTINY_FOUR_DISTANCE'));
  }
  return ok(undefined);
}

export interface Cycle4ParticipantExplanation {
  readonly actorId: string;
  readonly gives: string;
  readonly receives: string;
  readonly gap: string;
  readonly tolerance: string;
  readonly withinTolerance: boolean;
  readonly distanceBucket: number;
  readonly distanceLabelKey: string;
  readonly bases: readonly string[];
}

export interface Cycle4Explanation {
  readonly suggestionId: string;
  readonly profileVersion: string;
  readonly absoluteMinConverted: MutinyMoney;
  readonly participants: readonly Cycle4ParticipantExplanation[];
  readonly dropoutNoticeKey: string;
}

/** Pure bigint explanation builder for a 4-party suggestion (FLOW-05 per-leg tolerance). */
export function explainFourPartySuggestion(
  suggestion: StoredCycleSuggestion,
  options?: {
    readonly profile?: LengthProfile;
    readonly toleranceRefRate?: Rational;
    readonly settlementDecimals?: number;
    readonly localPrincipal?: string;
  },
): Result<Cycle4Explanation, AppError> {
  if (suggestion.length !== 4 || suggestion.legs.length !== 4) {
    return err(feasibilityErrors.make('MUTINY_PROFILE_LENGTH_MISMATCH'));
  }
  const profile = options?.profile ?? LENGTH_4_PROFILE;
  const currency = suggestion.settlementCurrency;
  const absMinRes = convertAbsoluteMinRef(
    profile.absoluteMinRef,
    currency,
    options?.toleranceRefRate,
    undefined,
    options?.settlementDecimals,
  );
  if (!absMinRes.ok) return absMinRes;
  const absMinMinor = absMinRes.value;

  const legs = suggestion.legs;
  const participants: Cycle4ParticipantExplanation[] = legs.map((outgoing, i) => {
    const incoming = legs[(i + legs.length - 1) % legs.length]!;
    const gives = BigInt(outgoing.indicativeValue.amount);
    const receives = BigInt(incoming.indicativeValue.amount);
    const gap = gives >= receives ? gives - receives : receives - gives;
    const tolerance = computeParticipantToleranceMinor(gives, receives, currency, profile.toleranceBps, absMinMinor);
    const bucketName = ordinalToDistanceBucket(outgoing.distanceBucket);
    const isOwn = options?.localPrincipal !== undefined && outgoing.giverId === options.localPrincipal;
    const bases = isOwn
      ? ['local_inventory', 'signed_projection']
      : suggestion.verifiedLocally
        ? ['signed_projection', 'peer_claim']
        : ['unverifiable'];
    return {
      actorId: outgoing.giverId,
      gives: gives.toString(),
      receives: receives.toString(),
      gap: gap.toString(),
      tolerance: tolerance.toString(),
      withinTolerance: gap <= tolerance,
      distanceBucket: outgoing.distanceBucket,
      distanceLabelKey: `discovery.bucket.${bucketName}`,
      bases,
    };
  });

  return ok({
    suggestionId: suggestion.id,
    profileVersion: profile.version,
    absoluteMinConverted: { amount: absMinMinor.toString(), currency },
    participants,
    dropoutNoticeKey: CYCLE4_DROPOUT_NOTICE_KEY,
  });
}

export interface Cycle4Options {
  readonly registry?: LengthProfileRegistry;
  readonly getOverride?: (tenantId: string) => Cycle4ProfileOverride | undefined;
  readonly getToleranceRefRate?: (settlementCurrency: string) => { readonly rate: Rational; readonly decimals?: number } | undefined;
}

export function cycle4Definitions(options: Cycle4Options = {}) {
  const registry = options.registry ?? defaultLengthProfileRegistry;
  if (!registry.has(4)) registry.register(LENGTH_4_PROFILE);

  const getProfile = defineQuery({
    name: 'mutiny.cycle4.get_profile',
    module: CYCLE4_MODULE,
    capability: 'mutiny.cycle4.read_profile',
    surface: 'both',
    auth: 'public',
    input: z.strictObject({
      tenantId: mutinyIdSchema.optional(),
    }),
    handler(ctx, input) {
      const targetTenant = input.tenantId ?? ctx.tenantId;
      const resolved = resolveCycle4Profile(options.getOverride?.(targetTenant));
      if (!resolved.ok) return resolved;
      return ok({
        length: 4 as const,
        toleranceBps: resolved.value.toleranceBps,
        absoluteMinRef: resolved.value.absoluteMinRef,
        maxPairBucket: resolved.value.maxPairBucket,
        imbalanceQuantumPermille: resolved.value.imbalanceQuantumPermille,
        minWantAgeMinutes: resolved.value.minWantAgeMinutes,
        maxOtherOpenCycles: resolved.value.maxOtherOpenCycles,
        version: resolved.value.version,
        overridden: resolved.value.overridden,
      });
    },
  });

  const explain = defineQuery({
    name: 'mutiny.cycle4.explain',
    module: CYCLE4_MODULE,
    capability: 'mutiny.cycle4.read_explanation',
    input: z.strictObject({
      suggestionId: mutinyIdSchema,
    }),
    handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const found = ctx.tx.repo(cycleSuggestionRepo).get(input.suggestionId);
      if (!found) return err(appError('NOT_FOUND'));
      const resolvedProfile = resolveCycle4Profile(options.getOverride?.(ctx.tenantId));
      if (!resolvedProfile.ok) return resolvedProfile;
      const quoteInfo = options.getToleranceRefRate?.(found.data.settlementCurrency);
      return explainFourPartySuggestion(found.data, {
        profile: resolvedProfile.value,
        toleranceRefRate: quoteInfo?.rate,
        settlementDecimals: quoteInfo?.decimals,
        localPrincipal: actor.value,
      });
    },
  });

  return {
    getProfile,
    explain,
    all: [getProfile, explain] as const,
  };
}
