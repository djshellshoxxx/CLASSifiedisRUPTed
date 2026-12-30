// F02.S02.M01 Three-party cycles: length-3 LengthProfile of the matcher (ADR-0005, ADR-0016).
// Library module: owns no records, emits no events, produces no signed statements.
import {
  appError,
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

export const CYCLE3_MODULE = 'F02.S02.M01' as const;
export const CYCLE3_SUMMARY_KEY = 'mutiny.cycle3.summary' as const;

export const LENGTH_3_PROFILE: LengthProfile = Object.freeze({
  length: 3,
  toleranceBps: 500,
  absoluteMinRef: Object.freeze({ amount: '500', currency: 'EUR' }),
  maxPairBucket: 3, // 25_50 per F02.S02.M04 ordinal mapping
  imbalanceQuantumPermille: 10,
  minWantAgeMinutes: 15,
  version: 'p3.2',
});

// Register immutable-per-release length-3 profile with the shared F02.S02.M05 registry.
defaultLengthProfileRegistry.register(LENGTH_3_PROFILE);

export interface Cycle3ProfileOverride {
  readonly toleranceBps?: number;
  readonly absoluteMinRefMinorEur?: number;
  readonly maxPairBucket?: number;
}

/** Validates and applies bounded overrides (V01, V02, V04). */
export function resolveCycle3Profile(
  override?: Cycle3ProfileOverride,
): Result<LengthProfile & { readonly overridden: boolean }, AppError> {
  if (!override) {
    return ok({ ...LENGTH_3_PROFILE, overridden: false });
  }
  const toleranceBps = override.toleranceBps ?? LENGTH_3_PROFILE.toleranceBps;
  if (!Number.isInteger(toleranceBps) || toleranceBps < 0 || toleranceBps > 1000) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'toleranceBps', code: 'OUT_OF_RANGE' }] }));
  }
  const absEur = override.absoluteMinRefMinorEur ?? Number(LENGTH_3_PROFILE.absoluteMinRef.amount);
  if (!Number.isInteger(absEur) || absEur < 0 || absEur > 10000) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'absoluteMinRef', code: 'OUT_OF_RANGE' }] }));
  }
  const maxPairBucket = override.maxPairBucket ?? LENGTH_3_PROFILE.maxPairBucket;
  if (!Number.isInteger(maxPairBucket) || maxPairBucket < 0 || maxPairBucket > 4) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'maxPairBucket', code: 'OUT_OF_RANGE' }] }));
  }
  const overridden =
    toleranceBps !== LENGTH_3_PROFILE.toleranceBps ||
    absEur !== Number(LENGTH_3_PROFILE.absoluteMinRef.amount) ||
    maxPairBucket !== LENGTH_3_PROFILE.maxPairBucket;
  return ok({
    ...LENGTH_3_PROFILE,
    toleranceBps,
    absoluteMinRef: { amount: String(absEur), currency: 'EUR' },
    maxPairBucket,
    version: overridden ? `${LENGTH_3_PROFILE.version}+override` : LENGTH_3_PROFILE.version,
    overridden,
  });
}

export interface Cycle3ParticipantExplanation {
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

export interface Cycle3Explanation {
  readonly suggestionId: string;
  readonly profileVersion: string;
  readonly absoluteMinConverted: MutinyMoney;
  readonly participants: readonly Cycle3ParticipantExplanation[];
  readonly summaryKey: string;
}

/** Pure bigint explanation builder for a 3-party suggestion. */
export function explainThreePartySuggestion(
  suggestion: StoredCycleSuggestion,
  options?: {
    readonly profile?: LengthProfile;
    readonly toleranceRefRate?: Rational;
    readonly settlementDecimals?: number;
    readonly localPrincipal?: string;
  },
): Result<Cycle3Explanation, AppError> {
  if (suggestion.length !== 3 || suggestion.legs.length !== 3) {
    return err(feasibilityErrors.make('MUTINY_PROFILE_LENGTH_MISMATCH'));
  }
  const profile = options?.profile ?? LENGTH_3_PROFILE;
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
  const participants: Cycle3ParticipantExplanation[] = legs.map((outgoing, i) => {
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
    summaryKey: CYCLE3_SUMMARY_KEY,
  });
}

export interface Cycle3Options {
  readonly registry?: LengthProfileRegistry;
  readonly getOverride?: (tenantId: string) => Cycle3ProfileOverride | undefined;
  readonly getToleranceRefRate?: (settlementCurrency: string) => { readonly rate: Rational; readonly decimals?: number } | undefined;
}

export function cycle3Definitions(options: Cycle3Options = {}) {
  const registry = options.registry ?? defaultLengthProfileRegistry;
  if (!registry.has(3)) registry.register(LENGTH_3_PROFILE);

  const getProfile = defineQuery({
    name: 'mutiny.cycle3.get_profile',
    module: CYCLE3_MODULE,
    capability: 'mutiny.cycle3.read_profile',
    surface: 'both',
    auth: 'public',
    input: z.strictObject({
      tenantId: mutinyIdSchema.optional(),
    }),
    handler(ctx, input) {
      const targetTenant = input.tenantId ?? ctx.tenantId;
      const resolved = resolveCycle3Profile(options.getOverride?.(targetTenant));
      if (!resolved.ok) return resolved;
      return ok({
        length: 3 as const,
        toleranceBps: resolved.value.toleranceBps,
        absoluteMinRef: resolved.value.absoluteMinRef,
        maxPairBucket: resolved.value.maxPairBucket,
        imbalanceQuantumPermille: resolved.value.imbalanceQuantumPermille,
        minWantAgeMinutes: resolved.value.minWantAgeMinutes,
        version: resolved.value.version,
        overridden: resolved.value.overridden,
      });
    },
  });

  const explain = defineQuery({
    name: 'mutiny.cycle3.explain',
    module: CYCLE3_MODULE,
    capability: 'mutiny.cycle3.read_explanation',
    input: z.strictObject({
      suggestionId: mutinyIdSchema,
    }),
    handler(ctx, input) {
      const actor = requireUserActor(ctx);
      if (!actor.ok) return actor;
      const found = ctx.tx.repo(cycleSuggestionRepo).get(input.suggestionId);
      if (!found) return err(appError('NOT_FOUND'));
      const resolvedProfile = resolveCycle3Profile(options.getOverride?.(ctx.tenantId));
      if (!resolvedProfile.ok) return resolvedProfile;
      const quoteInfo = options.getToleranceRefRate?.(found.data.settlementCurrency);
      return explainThreePartySuggestion(found.data, {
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
