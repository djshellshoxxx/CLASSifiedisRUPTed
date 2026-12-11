// F12.S03.M01 (PS-100) Risk scoring. Combines decayed signals (F12.S03.M02), store-local first observation,
// completed dealings, and amount/publication inputs using fixed versioned points table risk/1 into an explainable
// risk level (low | medium | high) with hysteresis and friction-only semantics. Never bans, hides, or federates.
import {
  appError, canonicalJson, defineCommand, defineErrors, defineEvent, defineQuery, defineRepo, defineSubscriber,
  err, ok, timestamp, uuidv7, z,
  type Actor, type AppError, type Clock, type ConsumerContext, type Emit, type IdGen, type Logger, type MetricsRegistry,
  type ReadScope, type Result, type StoredRecord, type WriteScope,
} from '@classrup/kernel';
import { sha256 } from '@classrup/security';
import {
  signalRepo, type Signal, type SignalKind,
} from '../signals/index.ts';

export const RISK_MODULE = 'F12.S03.M01';
export const MODEL_VERSION = 'risk/1';
export const SHADOW_MODEL_VERSION = 'risk/2';

export const riskErrors = defineErrors({
  MODERATION_RISK_ASSESSMENT_STALE: { status: 409, retryable: true },
});

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const KEY_VALIDITY_MS = 24 * HOUR_MS;
const TRANSIENT_VALIDITY_MS = 15 * 60_000;
const RET_SHORT_DAYS = 30;
const DEBOUNCE_MS = 5_000;
const RECOMPUTE_LIMIT_PER_HOUR = 60;
const HEX64 = /^[0-9a-f]{64}$/;
const sep = '\u0001';

export const subjectKeySchema = z.string().startsWith('did:key:').min(10).max(128);
export const subjectTypeSchema = z.enum(['key', 'transaction', 'listing_publication']);
export type RiskSubjectType = z.output<typeof subjectTypeSchema>;
export const riskLevelSchema = z.enum(['low', 'medium', 'high']);
export type RiskLevel = z.output<typeof riskLevelSchema>;
export const amountBucketSchema = z.enum(['small', 'medium', 'large']);
export type AmountBucket = z.output<typeof amountBucketSchema>;

/** Friction-only vocabulary: schema rejects any ban, suspend, hide, or removal values. */
export const FRICTION_VALUES = ['extra_confirmation', 'lower_limits', 'review_queue', 'show_caution'] as const;
export const frictionSchema = z.enum(FRICTION_VALUES);
export type RiskFriction = z.output<typeof frictionSchema>;

export const riskFactorSchema = z.strictObject({
  kind: z.string().min(1).max(64),
  count: z.int().min(0),
  points: z.int().min(-100).max(100),
});
export type RiskFactor = z.output<typeof riskFactorSchema>;

export interface RiskThresholds {
  readonly highEnter: number;
  readonly highExit: number;
  readonly mediumEnter: number;
  readonly mediumExit: number;
  readonly dealCreditCap: number;
}

export const DEFAULT_RISK_THRESHOLDS: RiskThresholds = Object.freeze({
  highEnter: 70,
  highExit: 60,
  mediumEnter: 35,
  mediumExit: 25,
  dealCreditCap: -20,
});

export function validateRiskThresholds(raw: Partial<RiskThresholds>): Result<RiskThresholds, AppError> {
  const t: RiskThresholds = {
    highEnter: raw.highEnter ?? DEFAULT_RISK_THRESHOLDS.highEnter,
    highExit: raw.highExit ?? DEFAULT_RISK_THRESHOLDS.highExit,
    mediumEnter: raw.mediumEnter ?? DEFAULT_RISK_THRESHOLDS.mediumEnter,
    mediumExit: raw.mediumExit ?? DEFAULT_RISK_THRESHOLDS.mediumExit,
    dealCreditCap: raw.dealCreditCap ?? DEFAULT_RISK_THRESHOLDS.dealCreditCap,
  };
  const valid = Number.isInteger(t.highEnter) && t.highEnter >= 55 && t.highEnter <= 90
    && Number.isInteger(t.highExit) && t.highExit >= 45 && t.highExit < t.highEnter
    && Number.isInteger(t.mediumEnter) && t.mediumEnter >= 20 && t.mediumEnter <= 50
    && Number.isInteger(t.mediumExit) && t.mediumExit >= 10 && t.mediumExit < t.mediumEnter
    && t.mediumEnter <= t.highExit
    && Number.isInteger(t.dealCreditCap) && t.dealCreditCap >= -40 && t.dealCreditCap <= -5;
  if (!valid) return err(appError('VALIDATION_FAILED'));
  return ok(Object.freeze(t));
}

// ---------------------------------------------------------------------------------------------- hashing helpers

const encoder = new TextEncoder();
function toHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += (bytes[i] ?? 0).toString(16).padStart(2, '0');
  return out;
}
function sha256HexSync(text: string): string {
  return toHex(sha256(encoder.encode(text)));
}
function hmacSha256Hex(salt: string, message: string): string {
  const blockSize = 64;
  let key: Uint8Array = encoder.encode(salt);
  if (key.length > blockSize) key = sha256(key);
  const ipad = new Uint8Array(blockSize).fill(0x36);
  const opad = new Uint8Array(blockSize).fill(0x5c);
  for (let i = 0; i < key.length; i++) {
    const b = key[i] ?? 0;
    ipad[i] = b ^ 0x36;
    opad[i] = b ^ 0x5c;
  }
  const msg = encoder.encode(message);
  const inner = new Uint8Array(blockSize + msg.length);
  inner.set(ipad, 0);
  inner.set(msg, blockSize);
  const innerHash = sha256(inner);
  const outer = new Uint8Array(blockSize + innerHash.length);
  outer.set(opad, 0);
  outer.set(innerHash, blockSize);
  return toHex(sha256(outer));
}

// ---------------------------------------------------------------------------------------------- repos & events

export const riskAssessmentSchema = z.strictObject({
  id: z.string(),
  tenantId: z.string(),
  subjectType: subjectTypeSchema,
  subjectRef: z.string().min(1).max(128),
  level: riskLevelSchema,
  score: z.int().min(0).max(100),
  factors: z.array(riskFactorSchema),
  frictions: z.array(frictionSchema),
  modelVersion: z.string().min(1).max(40),
  inputDigest: z.string().regex(HEX64),
  computedAt: timestamp(),
  validUntil: timestamp(),
  expiresAt: timestamp(),
  nextCrossingAt: timestamp().optional(),
  previousLevel: riskLevelSchema.optional(),
});
export type RiskAssessmentData = z.output<typeof riskAssessmentSchema>;
export interface RiskAssessmentView extends RiskAssessmentData {
  readonly revision: number;
}

/** Immutable append-only RiskAssessment rows indexed monotonically by computedAt + UUIDv7 id. */
export const riskAssessmentRepo = defineRepo({
  type: 'moderation.risk_assessment',
  schema: riskAssessmentSchema,
  indexes: {
    subject: (d) => `${d.subjectType}${sep}${d.subjectRef}${sep}${d.computedAt}${sep}${d.id}`,
    digest: (d) => `${d.subjectType}${sep}${d.subjectRef}${sep}${d.inputDigest}`,
    crossing: (d) => d.nextCrossingAt ?? null,
    expiry: (d) => d.expiresAt,
  },
});

/** Latest committed level and active nextCrossingAt pointer per subject; preserves hysteresis across 30-day purges. */
export const riskHysteresisSchema = z.strictObject({
  subjectType: subjectTypeSchema,
  subjectRef: z.string().min(1).max(128),
  level: riskLevelSchema,
  score: z.int().min(0).max(100),
  updatedAt: timestamp(),
  assessmentId: z.string().optional(),
  nextCrossingAt: timestamp().optional(),
});
export type RiskHysteresis = z.output<typeof riskHysteresisSchema>;
export const riskHysteresisRepo = defineRepo({
  type: 'moderation.risk_hysteresis',
  schema: riskHysteresisSchema,
  indexes: {
    subject: (d) => `${d.subjectType}${sep}${d.subjectRef}`,
    crossing: (d) => d.nextCrossingAt ?? null,
  },
});

/** Store-local derived first-seen map keyed by store-salted hash (P2). */
export const riskFirstSeenSchema = z.strictObject({
  keyHash: z.string().regex(HEX64),
  firstSeenAt: timestamp(),
  expiresAt: timestamp(),
});
export type RiskFirstSeen = z.output<typeof riskFirstSeenSchema>;
export const riskFirstSeenRepo = defineRepo({
  type: 'moderation.risk_first_seen',
  schema: riskFirstSeenSchema,
  indexes: { keyHash: (d) => d.keyHash, expiry: (d) => d.expiresAt },
});

/** Vault-only creation time of the local principal (from identity.account.created) for listing_publication new_principal. */
export const riskPrincipalCreatedSchema = z.strictObject({
  principalKey: subjectKeySchema,
  createdAt: timestamp(),
});
export const riskPrincipalCreatedRepo = defineRepo({
  type: 'moderation.risk_principal_created',
  schema: riskPrincipalCreatedSchema,
  indexes: { principal: (d) => d.principalKey },
});

/** Debounce queue entry for moderation.signal.recorded bursts (5-second window). */
export const riskPendingSchema = z.strictObject({
  subjectKey: subjectKeySchema,
  dueAt: timestamp(),
  eventCount: z.int().min(1),
});
export const riskPendingRepo = defineRepo({
  type: 'moderation.risk_pending',
  schema: riskPendingSchema,
  indexes: { subject: (d) => d.subjectKey, due: (d) => d.dueAt },
});

export const riskLevelEventPayloadSchema = z.strictObject({
  assessmentId: z.string(),
  subjectType: z.literal('key'),
  subjectRef: subjectKeySchema,
  previousLevel: riskLevelSchema,
  level: riskLevelSchema,
  score: z.int().min(0).max(100),
  frictions: z.array(frictionSchema),
  modelVersion: z.string(),
});
export type RiskLevelEventPayload = z.output<typeof riskLevelEventPayloadSchema>;

/** Store-local P2 events emitted in the same transaction as the assessment. */
export const riskElevatedEvent = defineEvent('moderation.risk.elevated', 1, 'P2', riskLevelEventPayloadSchema);
export const riskLoweredEvent = defineEvent('moderation.risk.lowered', 1, 'P2', riskLevelEventPayloadSchema);

// Consumed event views
const signalRecordedView = defineEvent('moderation.signal.recorded', 1, 'P3', z.object({
  signalId: z.string().optional(),
  subjectKey: z.string(),
}));
const identitySessionStartedView = defineEvent('identity.session.started', 1, 'P2', z.object({
  did: z.string(),
  kind: z.string().optional(),
}));
const federationRecordAcceptedView = defineEvent('federation.record.accepted', 1, 'P2', z.object({
  authorKey: z.string().optional(),
  author: z.string().optional(),
  did: z.string().optional(),
}));
const accountCreatedView = defineEvent('identity.account.created', 1, 'P0', z.object({
  did: z.string(),
  createdAt: z.string().optional(),
}));

export const CONSUMED_EVENT_TYPES: readonly string[] = [
  'moderation.signal.recorded',
  'identity.session.started',
  'federation.record.accepted',
  'identity.account.created',
];

// ---------------------------------------------------------------------------------------------- pure risk/1 scoring & hysteresis

export function computeLevel(score: number, previousLevel?: RiskLevel, t: RiskThresholds = DEFAULT_RISK_THRESHOLDS): RiskLevel {
  if (score >= t.highEnter) return 'high';
  if (previousLevel === 'high' && score >= t.highExit) return 'high';
  if (score >= t.mediumEnter) return 'medium';
  if ((previousLevel === 'medium' || previousLevel === 'high') && score >= t.mediumExit) return 'medium';
  return 'low';
}

export function frictionsFor(level: RiskLevel, subjectType: RiskSubjectType, storeMode: 'vault' | 'relay'): RiskFriction[] {
  if (level === 'low') return [];
  if (subjectType === 'listing_publication') return ['extra_confirmation'];
  if (subjectType === 'transaction' || storeMode === 'vault') {
    return level === 'high' ? ['show_caution', 'extra_confirmation'] : ['show_caution'];
  }
  return level === 'high' ? ['lower_limits', 'review_queue'] : ['lower_limits'];
}

export type FirstSeenBucket = 'none' | 'lt24h' | 'lt7d' | 'gte7d';

export function firstSeenBucketOf(firstSeenAtMs: number | undefined, asOfMs: number): FirstSeenBucket {
  if (firstSeenAtMs === undefined) return 'none';
  const ageMs = Math.max(0, asOfMs - firstSeenAtMs);
  if (ageMs < 24 * HOUR_MS) return 'lt24h';
  if (ageMs < 7 * DAY_MS) return 'lt7d';
  return 'gte7d';
}

export interface PureScoreInput {
  readonly subjectType: RiskSubjectType;
  readonly subjectRef: string;
  readonly signals: readonly StoredRecord<Signal>[];
  readonly asOfMs: number;
  readonly storeMode: 'vault' | 'relay';
  readonly enableNewKeyFactor: boolean;
  readonly firstSeenAtMs?: number | undefined;
  readonly amountBucket?: AmountBucket | undefined;
  readonly publication?: { readonly spamScore: number; readonly publicationsLast24h: number; readonly principalCreatedAtMs?: number | undefined } | undefined;
  readonly previousLevel?: RiskLevel | undefined;
  readonly thresholds?: RiskThresholds | undefined;
  readonly modelVersion?: string | undefined;
}

export interface PureScoreResult {
  readonly level: RiskLevel;
  readonly score: number;
  readonly rawScore: number;
  readonly factors: readonly RiskFactor[];
  readonly frictions: readonly RiskFriction[];
  readonly inputDigest: string;
  readonly modelVersion: string;
  readonly confidence?: 'unknown';
}

const isoMsCache = new Map<string, number>();

function fastIsoMs(iso: string): number {
  const hit = isoMsCache.get(iso);
  if (hit !== undefined) return hit;
  let res: number;
  if (iso.length === 24 && iso.charCodeAt(10) === 84 && iso.charCodeAt(23) === 90) {
    const d2 = (i: number) => (iso.charCodeAt(i) - 48) * 10 + (iso.charCodeAt(i + 1) - 48);
    const t = Date.UTC(
      d2(0) * 100 + d2(2),
      d2(5) - 1,
      d2(8),
      d2(11),
      d2(14),
      d2(17),
      (iso.charCodeAt(20) - 48) * 100 + (iso.charCodeAt(21) - 48) * 10 + (iso.charCodeAt(22) - 48),
    );
    res = Number.isNaN(t) ? Date.parse(iso) : t;
  } else {
    res = Date.parse(iso);
  }
  if (isoMsCache.size > 8192) isoMsCache.clear();
  isoMsCache.set(iso, res);
  return res;
}

export function computeRiskScore(input: PureScoreInput): PureScoreResult {
  const t = input.thresholds ?? DEFAULT_RISK_THRESHOLDS;
  const modelVersion = input.modelVersion ?? MODEL_VERSION;
  const factors: RiskFactor[] = [];
  let confidence: 'unknown' | undefined;
  const asOfMs = input.asOfMs;

  const activeSignals: StoredRecord<Signal>[] = [];
  const activeAnchorMs: number[] = [];
  const signalIds: string[] = [];
  let hasCompensation = false;
  let signalsSorted = true;
  let prevId = '';

  for (let i = 0; i < input.signals.length; i++) {
    const r = input.signals[i]!;
    const s = r.data;
    if (s.capped) continue;
    if (fastIsoMs(s.expiresAt) <= asOfMs) continue;
    const obsMs = fastIsoMs(s.observedAt);
    if (obsMs > asOfMs) continue;
    if (s.kind === 'compensation') hasCompensation = true;
    if (signalsSorted && r.id < prevId) signalsSorted = false;
    prevId = r.id;
    activeSignals.push(r);
    signalIds.push(r.id);
    activeAnchorMs.push(s.anchorAt !== undefined ? fastIsoMs(s.anchorAt) : obsMs);
  }

  let idToKind: Map<string, SignalKind> | undefined;
  if (hasCompensation && (input.subjectType === 'key' || input.subjectType === 'transaction')) {
    idToKind = new Map<string, SignalKind>();
    for (let i = 0; i < input.signals.length; i++) {
      const r = input.signals[i]!;
      idToKind.set(r.id, r.data.kind);
    }
  }

  if (input.subjectType === 'key' || input.subjectType === 'transaction') {
    const kindSum = new Map<SignalKind, number>();
    const kindCount = new Map<SignalKind, number>();
    let dealCompletedCount = 0;
    let manualPositiveCount = 0;
    let manualPositiveDecayed = 0;
    let lastAnchor = -1;
    let lastHl = -1;
    let lastDecay = 1;

    const decayOf = (anchor: number, hlDays: number): number => {
      if (anchor === lastAnchor && hlDays === lastHl) return lastDecay;
      lastAnchor = anchor;
      lastHl = hlDays;
      const age = asOfMs > anchor ? asOfMs - anchor : 0;
      lastDecay = age === 0 ? 1 : 0.5 ** (age / (hlDays * DAY_MS));
      return lastDecay;
    };

    for (let i = 0; i < activeSignals.length; i++) {
      const s = activeSignals[i]!.data;
      if (s.kind === 'deal_completed') {
        dealCompletedCount += 1;
      } else if (s.kind === 'manual_positive') {
        manualPositiveCount += 1;
        manualPositiveDecayed += s.weight * decayOf(activeAnchorMs[i]!, s.halfLifeDays);
      } else if (s.kind === 'compensation') {
        const target = s.supersedesSignalId ? idToKind!.get(s.supersedesSignalId) : undefined;
        if (!target) continue;
        const dw = s.weight * decayOf(activeAnchorMs[i]!, s.halfLifeDays);
        if (target === 'deal_completed') {
          dealCompletedCount = Math.max(0, dealCompletedCount - 1);
        } else if (target === 'manual_positive') {
          manualPositiveCount = Math.max(0, manualPositiveCount - 1);
          manualPositiveDecayed += dw;
        } else {
          kindSum.set(target, (kindSum.get(target) ?? 0) + dw);
          kindCount.set(target, Math.max(0, (kindCount.get(target) ?? 0) - 1));
        }
      } else {
        const dw = s.weight * decayOf(activeAnchorMs[i]!, s.halfLifeDays);
        kindSum.set(s.kind, (kindSum.get(s.kind) ?? 0) + dw);
        kindCount.set(s.kind, (kindCount.get(s.kind) ?? 0) + 1);
      }
    }

    const orderedKinds = [...kindCount.keys()].sort();
    for (const kind of orderedKinds) {
      const count = kindCount.get(kind) ?? 0;
      const sum = kindSum.get(kind) ?? 0;
      const points = Math.max(0, Math.floor(sum));
      if (count > 0 || points > 0) {
        factors.push({ kind, count, points: points === 0 ? 0 : points });
      }
    }

    if (input.subjectType === 'key' && input.storeMode === 'relay' && input.enableNewKeyFactor) {
      const bucket = firstSeenBucketOf(input.firstSeenAtMs, asOfMs);
      if (bucket === 'none' || bucket === 'lt24h') {
        factors.push({ kind: 'new_key', count: 1, points: 10 });
      } else if (bucket === 'lt7d') {
        factors.push({ kind: 'new_key', count: 1, points: 5 });
      }
    }

    if (input.subjectType === 'transaction') {
      if (activeSignals.length === 0 && input.firstSeenAtMs === undefined) {
        factors.push({ kind: 'no_history', count: 0, points: 0 });
        confidence = 'unknown';
      }
      const bucket = input.amountBucket ?? 'small';
      const amtPts = bucket === 'large' ? 10 : bucket === 'medium' ? 5 : 0;
      factors.push({ kind: 'amount_bucket', count: 1, points: amtPts });
    }

    if (dealCompletedCount > 0 || manualPositiveCount > 0) {
      const rawManual = manualPositiveDecayed < 0 ? Math.ceil(manualPositiveDecayed) : 0;
      const manualPts = rawManual === 0 ? 0 : rawManual;
      const rawCredit = -2 * dealCompletedCount + manualPts;
      const boundedCredit = Math.max(t.dealCreditCap, Math.min(0, rawCredit));
      const creditPts = boundedCredit === 0 ? 0 : boundedCredit;
      factors.push({ kind: 'deal_credit', count: dealCompletedCount + manualPositiveCount, points: creditPts });
    }
  } else if (input.subjectType === 'listing_publication' && input.publication) {
    const pub = input.publication;
    const velPts = Math.min(45, Math.max(0, pub.publicationsLast24h - 5) * 3);
    if (velPts > 0) factors.push({ kind: 'publication_velocity', count: pub.publicationsLast24h, points: velPts });
    if (pub.principalCreatedAtMs !== undefined && Math.max(0, asOfMs - pub.principalCreatedAtMs) < 7 * DAY_MS) {
      factors.push({ kind: 'new_principal', count: 1, points: 10 });
    }
    const spamPts = Math.floor(pub.spamScore / 2);
    if (spamPts > 0) factors.push({ kind: 'spam_score', count: 1, points: spamPts });
  }

  const rawSum = factors.reduce((s, f) => s + f.points, 0);
  const rawScore = rawSum === 0 ? 0 : rawSum;
  const boundedScore = Math.max(0, Math.min(100, rawScore));
  const score = boundedScore === 0 ? 0 : boundedScore;
  const level = computeLevel(score, input.previousLevel, t);
  const frictions = frictionsFor(level, input.subjectType, input.storeMode);

  if (!signalsSorted) signalIds.sort();
  const firstSeenBucket = input.subjectType === 'key' && input.storeMode === 'relay' && input.enableNewKeyFactor
    ? firstSeenBucketOf(input.firstSeenAtMs, asOfMs)
    : 'none';
  // Build RFC 8785 canonical JSON matching canonicalJson(digestPayload) while serializing signalIds via native JSON.stringify.
  const digestPrefix = `{"amountBucket":${JSON.stringify(input.amountBucket ?? null)},"factors":${canonicalJson(factors)},"firstSeenBucket":${JSON.stringify(firstSeenBucket)},"modelVersion":${JSON.stringify(modelVersion)},"publication":${canonicalJson(input.publication ?? null)},"signalIds":${JSON.stringify(signalIds)},"subjectRef":${JSON.stringify(input.subjectRef)},"subjectType":${JSON.stringify(input.subjectType)}}`;
  const inputDigest = sha256HexSync(digestPrefix);

  return {
    level,
    score,
    rawScore,
    factors,
    frictions,
    inputDigest,
    modelVersion,
    ...(confidence ? { confidence } : {}),
  };
}

interface PreParsedSignal {
  readonly kindIdx: number; // -2 deal_completed, -3 manual_positive, 0..K positive kind index
  readonly weight: number;
  readonly anchorMs: number;
  readonly halfLifeMs: number;
  readonly observedAtMs: number;
  readonly expiresAtMs: number;
  readonly countDelta: number;
}

/**
 * Computes earliest time in (asOfMs, asOfMs + 24h] when decay moves score across a hysteresis drop threshold.
 * Pre-parses signal timestamps once and factors steady-window decay by (kindIdx, halfLifeMs) buckets in O(K) <= 50ms for 5k signals.
 */
export function computeNextCrossingAt(input: PureScoreInput, currentLevel: RiskLevel): string | undefined {
  if (input.subjectType !== 'key' || currentLevel === 'low') return undefined;
  const t = input.thresholds ?? DEFAULT_RISK_THRESHOLDS;
  const dropTarget = currentLevel === 'high' ? t.highExit : t.mediumExit;
  const maxAt = input.asOfMs + KEY_VALIDITY_MS;

  let idToKind: Map<string, SignalKind> | undefined;
  const ensureIdToKind = (): Map<string, SignalKind> => {
    if (idToKind) return idToKind;
    idToKind = new Map<string, SignalKind>();
    for (let i = 0; i < input.signals.length; i++) {
      const r = input.signals[i]!;
      idToKind.set(r.id, r.data.kind);
    }
    return idToKind;
  };

  const kindIndexMap = new Map<SignalKind, number>();
  const parsed: PreParsedSignal[] = [];
  let hasPositive = false;

  for (let i = 0; i < input.signals.length; i++) {
    const s = input.signals[i]!.data;
    if (s.capped) continue;
    if (s.weight > 0) hasPositive = true;
    const observedAtMs = fastIsoMs(s.observedAt);
    if (observedAtMs > maxAt) continue;
    const expiresAtMs = fastIsoMs(s.expiresAt);
    if (expiresAtMs <= input.asOfMs) continue;
    const anchorMs = s.anchorAt !== undefined ? fastIsoMs(s.anchorAt) : observedAtMs;
    const halfLifeMs = s.halfLifeDays * DAY_MS;

    if (s.kind === 'deal_completed') {
      parsed.push({ kindIdx: -2, weight: s.weight, anchorMs, halfLifeMs, observedAtMs, expiresAtMs, countDelta: 1 });
    } else if (s.kind === 'manual_positive') {
      parsed.push({ kindIdx: -3, weight: s.weight, anchorMs, halfLifeMs, observedAtMs, expiresAtMs, countDelta: 1 });
    } else if (s.kind === 'compensation') {
      const target = s.supersedesSignalId ? ensureIdToKind().get(s.supersedesSignalId) : undefined;
      if (!target) continue;
      if (target === 'deal_completed') {
        parsed.push({ kindIdx: -2, weight: s.weight, anchorMs, halfLifeMs, observedAtMs, expiresAtMs, countDelta: -1 });
      } else if (target === 'manual_positive') {
        parsed.push({ kindIdx: -3, weight: s.weight, anchorMs, halfLifeMs, observedAtMs, expiresAtMs, countDelta: -1 });
      } else {
        let idx = kindIndexMap.get(target);
        if (idx === undefined) {
          idx = kindIndexMap.size;
          kindIndexMap.set(target, idx);
        }
        parsed.push({ kindIdx: idx, weight: s.weight, anchorMs, halfLifeMs, observedAtMs, expiresAtMs, countDelta: -1 });
      }
    } else {
      let idx = kindIndexMap.get(s.kind);
      if (idx === undefined) {
        idx = kindIndexMap.size;
        kindIndexMap.set(s.kind, idx);
      }
      parsed.push({ kindIdx: idx, weight: s.weight, anchorMs, halfLifeMs, observedAtMs, expiresAtMs, countDelta: 1 });
    }
  }

  const numKinds = kindIndexMap.size;
  const sums = new Float64Array(numKinds);
  const counts = new Int32Array(numKinds);

  interface SteadyBucket {
    readonly kindIdx: number; // -3 manual_positive, >=0 positive kind
    readonly halfLifeMs: number;
    coeffAtAsOf: number;
  }
  const bucketMap = new Map<string, SteadyBucket>();
  const steadyBuckets: SteadyBucket[] = [];
  const boundarySignals: PreParsedSignal[] = [];
  let steadyDealCount = 0;
  let steadyManCount = 0;
  const steadyKindCounts = new Int32Array(numKinds);

  for (let i = 0; i < parsed.length; i++) {
    const p = parsed[i]!;
    if (p.observedAtMs <= input.asOfMs && p.expiresAtMs > maxAt && p.anchorMs <= input.asOfMs) {
      if (p.kindIdx === -2) {
        steadyDealCount += p.countDelta;
      } else {
        if (p.kindIdx === -3) steadyManCount += p.countDelta;
        else steadyKindCounts[p.kindIdx] = (steadyKindCounts[p.kindIdx] ?? 0) + p.countDelta;
        const bKey = `${p.kindIdx}|${p.halfLifeMs}`;
        let b = bucketMap.get(bKey);
        if (!b) {
          b = { kindIdx: p.kindIdx, halfLifeMs: p.halfLifeMs, coeffAtAsOf: 0 };
          bucketMap.set(bKey, b);
          steadyBuckets.push(b);
        }
        const ageAtAsOf = input.asOfMs - p.anchorMs;
        b.coeffAtAsOf += ageAtAsOf === 0 ? p.weight : p.weight * 0.5 ** (ageAtAsOf / p.halfLifeMs);
      }
    } else {
      boundarySignals.push(p);
    }
  }

  const distinctHalfLives: number[] = [];
  const hlIndex = new Map<number, number>();
  const steadyBucketHlIdx: number[] = [];
  for (let i = 0; i < steadyBuckets.length; i++) {
    const hl = steadyBuckets[i]!.halfLifeMs;
    let idx = hlIndex.get(hl);
    if (idx === undefined) {
      idx = distinctHalfLives.length;
      hlIndex.set(hl, idx);
      distinctHalfLives.push(hl);
    }
    steadyBucketHlIdx.push(idx);
  }
  const hlDecay = new Float64Array(distinctHalfLives.length);

  const scoreOnlyAt = (ms: number): number => {
    sums.fill(0);
    for (let k = 0; k < numKinds; k++) counts[k] = steadyKindCounts[k]!;
    let dealCount = steadyDealCount;
    let manCount = steadyManCount;
    let manDecayed = 0;

    const dt = ms - input.asOfMs;
    for (let h = 0; h < distinctHalfLives.length; h++) {
      hlDecay[h] = 0.5 ** (dt / distinctHalfLives[h]!);
    }
    for (let i = 0; i < steadyBuckets.length; i++) {
      const b = steadyBuckets[i]!;
      const contrib = b.coeffAtAsOf * hlDecay[steadyBucketHlIdx[i]!]!;
      if (b.kindIdx === -3) manDecayed += contrib;
      else sums[b.kindIdx] = (sums[b.kindIdx] ?? 0) + contrib;
    }

    for (let i = 0; i < boundarySignals.length; i++) {
      const p = boundarySignals[i]!;
      if (p.expiresAtMs <= ms || p.observedAtMs > ms) continue;
      if (p.kindIdx === -2) {
        dealCount += p.countDelta;
      } else if (p.kindIdx === -3) {
        manCount += p.countDelta;
        const age = ms > p.anchorMs ? ms - p.anchorMs : 0;
        manDecayed += p.weight * 0.5 ** (age / p.halfLifeMs);
      } else {
        const age = ms > p.anchorMs ? ms - p.anchorMs : 0;
        sums[p.kindIdx] = (sums[p.kindIdx] ?? 0) + p.weight * 0.5 ** (age / p.halfLifeMs);
        counts[p.kindIdx] = (counts[p.kindIdx] ?? 0) + p.countDelta;
      }
    }

    let raw = 0;
    for (let k = 0; k < numKinds; k++) {
      const pts = Math.max(0, Math.floor(sums[k] ?? 0));
      if ((counts[k] ?? 0) > 0 || pts > 0) raw += pts;
    }

    if (input.storeMode === 'relay' && input.enableNewKeyFactor) {
      const bucket = firstSeenBucketOf(input.firstSeenAtMs, ms);
      if (bucket === 'none' || bucket === 'lt24h') raw += 10;
      else if (bucket === 'lt7d') raw += 5;
    }

    const dc = Math.max(0, dealCount);
    const mc = Math.max(0, manCount);
    if (dc > 0 || mc > 0) {
      const manPts = manDecayed < 0 ? Math.ceil(manDecayed) : 0;
      const creditPts = Math.max(t.dealCreditCap, Math.min(0, -2 * dc + (manPts === 0 ? 0 : manPts)));
      raw += creditPts === 0 ? 0 : creditPts;
    }

    return Math.max(0, Math.min(100, raw));
  };

  if (scoreOnlyAt(maxAt) >= dropTarget) {
    return hasPositive ? new Date(maxAt).toISOString() : undefined;
  }

  let lo = input.asOfMs + 1;
  let hi = maxAt;
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (scoreOnlyAt(mid) < dropTarget) hi = mid;
    else lo = mid + 1;
  }
  return new Date(lo).toISOString();
}

export function explainFactors(factors: readonly RiskFactor[]): string[] {
  if (factors.length === 0) return ['No risk factors recorded in this store.'];
  return factors.map((f) => {
    if (f.kind === 'no_history') return 'No prior history for this counterparty in this store (0 points).';
    if (f.kind === 'deal_credit') return `${f.count} completed dealing(s)/positive credit (${f.points} points).`;
    if (f.kind === 'amount_bucket') return `Transaction amount bucket (+${f.points} points).`;
    if (f.kind === 'new_key') return `Recently observed key on this relay (+${f.points} points).`;
    if (f.kind === 'new_principal') return `New principal account under 7 days (+${f.points} points).`;
    if (f.kind === 'publication_velocity') return `${f.count} listing publications in 24 hours (+${f.points} points).`;
    if (f.kind === 'spam_score') return `Pre-sign spam score contribution (+${f.points} points).`;
    return `${f.count} ${f.kind.replace(/_/g, ' ')} signal(s) (+${f.points} points).`;
  });
}

// ---------------------------------------------------------------------------------------------- store operations

export interface RiskMaintenanceContext {
  readonly tx: WriteScope;
  readonly tenantId: string;
  readonly emit: Emit;
  readonly clock: Clock;
  readonly ids: IdGen;
  readonly log?: Logger;
}

function clean<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

function readSubjectSignals(tx: ReadScope, keys: readonly string[]): StoredRecord<Signal>[] {
  const out: StoredRecord<Signal>[] = [];
  for (const key of keys) {
    let cursor: string | undefined;
    do {
      const page = tx.repo(signalRepo).query({
        where: { subjectObs: { gte: `${key}${sep}`, lt: `${key}${sep}\u{10FFFF}` } },
        orderBy: 'subjectObs',
        limit: 500,
        ...(cursor ? { cursor } : {}),
      });
      if (!page.ok) throw new Error('signal read failed');
      out.push(...page.value.items);
      cursor = page.value.nextCursor;
    } while (cursor && out.length < 20_000);
  }
  return out;
}

function readLatestAssessment(tx: ReadScope, subjectType: RiskSubjectType, subjectRef: string): StoredRecord<RiskAssessmentData> | undefined {
  const page = tx.repo(riskAssessmentRepo).query({
    where: { subject: { gte: `${subjectType}${sep}${subjectRef}${sep}`, lt: `${subjectType}${sep}${subjectRef}${sep}\u{10FFFF}` } },
    orderBy: 'subject',
    dir: 'desc',
    limit: 1,
  });
  return page.ok ? page.value.items[0] : undefined;
}

function readHysteresisLevel(tx: ReadScope, subjectType: RiskSubjectType, subjectRef: string): StoredRecord<RiskHysteresis> | undefined {
  const page = tx.repo(riskHysteresisRepo).query({
    where: { subject: `${subjectType}${sep}${subjectRef}` },
    limit: 1,
  });
  return page.ok ? page.value.items[0] : undefined;
}

function readFirstSeenMs(tx: ReadScope, keyHash: string): number | undefined {
  const page = tx.repo(riskFirstSeenRepo).query({ where: { keyHash }, limit: 1 });
  const rec = page.ok ? page.value.items[0] : undefined;
  return rec ? Date.parse(rec.data.firstSeenAt) : undefined;
}

const LEVELS: readonly RiskLevel[] = ['low', 'medium', 'high'];

export interface RecomputeConfig {
  readonly storeMode?: 'vault' | 'relay';
  readonly enableNewKeyFactor?: boolean;
  readonly storeSalt?: string;
  readonly keyedHash?: (salt: string, msg: string) => string;
  readonly linkedKeys?: (subjectKey: string) => readonly string[];
  readonly thresholds?: RiskThresholds;
  readonly shadowModel?: string;
  readonly logger?: Logger;
  readonly metrics?: MetricsRegistry;
}

export interface RecomputeOutput {
  readonly assessmentId: string;
  readonly level: RiskLevel;
  readonly score: number;
  readonly factors: readonly RiskFactor[];
  readonly frictions: readonly RiskFriction[];
  readonly validUntil: string;
  readonly nextCrossingAt?: string;
}

function computeAndStoreKeyAssessment(
  ctx: RiskMaintenanceContext,
  subjectRef: string,
  refresh: boolean,
  cfg: RecomputeConfig,
  opts: { readonly beforeEmit?: () => void } = {},
): Result<RecomputeOutput, AppError> {
  const started = globalThis.performance.now();
  const storeMode = cfg.storeMode ?? 'vault';
  const enableNewKeyFactor = cfg.enableNewKeyFactor ?? false;
  const thresholds = cfg.thresholds ?? DEFAULT_RISK_THRESHOLDS;
  const hashFn = cfg.keyedHash ?? hmacSha256Hex;
  const salt = cfg.storeSalt ?? 'default-risk-salt';
  const nowMs = ctx.clock.now();
  const nowIso = ctx.clock.iso();

  const logger = cfg.logger ?? ctx.log;
  const assessCounter = cfg.metrics?.counter({ name: 'classrup_moderation_risk_assessments_total', help: 'Risk assessments by outcome and level.', labels: ['outcome', 'code'] });
  const changeCounter = cfg.metrics?.counter({ name: 'classrup_moderation_risk_level_changes_total', help: 'Risk level transitions.', labels: ['outcome', 'code'] });
  const recomputeHist = cfg.metrics?.histogram({ name: 'classrup_moderation_risk_recompute_ms', help: 'Risk recompute duration in milliseconds.', labels: ['outcome'] });
  const shadowCounter = cfg.metrics?.counter({ name: 'classrup_moderation_risk_shadow_total', help: 'Shadow model comparison counts.', labels: ['outcome', 'code'] });

  const latest = readLatestAssessment(ctx.tx, 'key', subjectRef);
  if (latest && Date.parse(latest.data.validUntil) <= nowMs && !refresh) {
    return err(riskErrors.make('MODERATION_RISK_ASSESSMENT_STALE'));
  }

  const keys = [subjectRef, ...(cfg.linkedKeys?.(subjectRef) ?? []).filter((k) => subjectKeySchema.safeParse(k).success && k !== subjectRef)];
  let signals: StoredRecord<Signal>[];
  try {
    signals = readSubjectSignals(ctx.tx, keys);
  } catch {
    return err(appError('DEPENDENCY_UNAVAILABLE'));
  }

  const hyst = readHysteresisLevel(ctx.tx, 'key', subjectRef);
  const previousLevel: RiskLevel = hyst?.data.level ?? latest?.data.level ?? 'low';
  const firstSeenAtMs = readFirstSeenMs(ctx.tx, hashFn(salt, subjectRef));

  const pureInput: PureScoreInput = {
    subjectType: 'key',
    subjectRef,
    signals,
    asOfMs: nowMs,
    storeMode,
    enableNewKeyFactor,
    firstSeenAtMs,
    previousLevel,
    thresholds,
    modelVersion: MODEL_VERSION,
  };
  const scored = computeRiskScore(pureInput);

  if (cfg.shadowModel) {
    const shadow = computeRiskScore({ ...pureInput, modelVersion: cfg.shadowModel });
    shadowCounter?.inc({ outcome: cfg.shadowModel, code: shadow.level });
  }

  if (latest && latest.data.inputDigest === scored.inputDigest && !refresh) {
    assessCounter?.inc({ outcome: 'unchanged', code: latest.data.level });
    recomputeHist?.observe({ outcome: 'unchanged' }, Math.round((globalThis.performance.now() - started) * 1000) / 1000);
    return ok({
      assessmentId: latest.id,
      level: latest.data.level,
      score: latest.data.score,
      factors: latest.data.factors,
      frictions: latest.data.frictions,
      validUntil: latest.data.validUntil,
      ...(latest.data.nextCrossingAt ? { nextCrossingAt: latest.data.nextCrossingAt } : {}),
    });
  }

  const nextCrossingAt = computeNextCrossingAt(pureInput, scored.level);
  const validUntil = new Date(nowMs + KEY_VALIDITY_MS).toISOString();
  const expiresAt = new Date(nowMs + RET_SHORT_DAYS * DAY_MS).toISOString();
  const assessmentId = ctx.ids.next();

  const data: RiskAssessmentData = riskAssessmentSchema.parse(clean({
    id: assessmentId,
    tenantId: ctx.tenantId,
    subjectType: 'key',
    subjectRef,
    level: scored.level,
    score: scored.score,
    factors: [...scored.factors],
    frictions: [...scored.frictions],
    modelVersion: scored.modelVersion,
    inputDigest: scored.inputDigest,
    computedAt: nowIso,
    validUntil,
    expiresAt,
    nextCrossingAt,
    previousLevel,
  }));

  // RiskAssessment rows are strictly immutable append-only records (expectedRevision: 0).
  const saved = ctx.tx.repo(riskAssessmentRepo).put(assessmentId, data, { expectedRevision: 0 });
  if (!saved.ok) return saved;

  const hystPut = ctx.tx.repo(riskHysteresisRepo).put(
    hyst?.id ?? ctx.ids.next(),
    clean({
      subjectType: 'key',
      subjectRef,
      level: scored.level,
      score: scored.score,
      updatedAt: nowIso,
      assessmentId: saved.value.id,
      nextCrossingAt,
    }),
    { expectedRevision: hyst?.revision ?? 0 },
  );
  if (!hystPut.ok) return hystPut;

  opts.beforeEmit?.();

  const prevIdx = LEVELS.indexOf(previousLevel);
  const nextIdx = LEVELS.indexOf(scored.level);
  if (nextIdx !== prevIdx) {
    const payload: RiskLevelEventPayload = {
      assessmentId: saved.value.id,
      subjectType: 'key',
      subjectRef,
      previousLevel,
      level: scored.level,
      score: scored.score,
      frictions: [...scored.frictions],
      modelVersion: scored.modelVersion,
    };
    ctx.emit(nextIdx > prevIdx ? riskElevatedEvent : riskLoweredEvent, {
      aggregate: { type: 'risk_assessment', id: saved.value.id },
      revision: saved.value.revision,
      payload,
    });
    changeCounter?.inc({ outcome: `${previousLevel}->${scored.level}`, code: scored.level });
    if (storeMode === 'relay') {
      try {
        logger?.info('risk.level_changed', { assessmentId: saved.value.id, previousLevel, level: scored.level });
      } catch { /* logging best effort */ }
    }
  }

  assessCounter?.inc({ outcome: 'created', code: scored.level });
  recomputeHist?.observe({ outcome: 'created' }, Math.round((globalThis.performance.now() - started) * 1000) / 1000);

  return ok({
    assessmentId: saved.value.id,
    level: saved.value.data.level,
    score: saved.value.data.score,
    factors: saved.value.data.factors,
    frictions: saved.value.data.frictions,
    validUntil: saved.value.data.validUntil,
    ...(saved.value.data.nextCrossingAt ? { nextCrossingAt: saved.value.data.nextCrossingAt } : {}),
  });
}

/** Runs debounced recomputes whose 5-second debounce window has elapsed. */
export function flushDebouncedRecomputes(ctx: RiskMaintenanceContext, cfg: RecomputeConfig = {}): Result<{ recomputed: number }, AppError> {
  const nowIso = ctx.clock.iso();
  const repo = ctx.tx.repo(riskPendingRepo);
  const page = repo.query({ where: { due: { lte: nowIso } }, orderBy: 'due', limit: 500 });
  if (!page.ok) return page;
  let recomputed = 0;
  for (const item of page.value.items) {
    const res = computeAndStoreKeyAssessment(ctx, item.data.subjectKey, true, cfg);
    if (!res.ok) return res;
    const rm = repo.remove(item.id, { expectedRevision: item.revision });
    if (!rm.ok) return rm;
    recomputed += 1;
  }
  return ok({ recomputed });
}

/**
 * Recomputes subjects whose active nextCrossingAt <= nowMs via the single-row-per-subject hysteresis crossing index,
 * avoiding re-scanning 30 days of historical RiskAssessment rows.
 */
export function runCrossingScheduler(ctx: RiskMaintenanceContext, cfg: RecomputeConfig = {}): Result<{ checked: number; lowered: number }, AppError> {
  const nowIso = ctx.clock.iso();
  const hRepo = ctx.tx.repo(riskHysteresisRepo);
  let checked = 0;
  let lowered = 0;
  let cursor: string | undefined;
  const dueRows: StoredRecord<RiskHysteresis>[] = [];
  do {
    const page = hRepo.query({ where: { crossing: { lte: nowIso } }, orderBy: 'crossing', limit: 500, ...(cursor ? { cursor } : {}) });
    if (!page.ok) return page;
    dueRows.push(...page.value.items);
    cursor = page.value.nextCursor;
  } while (cursor);

  for (const rec of dueRows) {
    if (rec.data.subjectType !== 'key') continue;
    const latest = readLatestAssessment(ctx.tx, 'key', rec.data.subjectRef);
    if (!latest || (rec.data.assessmentId !== undefined && latest.id !== rec.data.assessmentId)) {
      const clear = hRepo.put(
        rec.id,
        clean({ subjectType: rec.data.subjectType, subjectRef: rec.data.subjectRef, level: rec.data.level, score: rec.data.score, updatedAt: rec.data.updatedAt }),
        { expectedRevision: rec.revision },
      );
      if (!clear.ok) return clear;
      continue;
    }
    checked += 1;
    const before = latest.data.level;
    const res = computeAndStoreKeyAssessment(ctx, rec.data.subjectRef, true, cfg);
    if (!res.ok) return res;
    if (LEVELS.indexOf(res.value.level) < LEVELS.indexOf(before)) lowered += 1;
  }
  return ok({ checked, lowered });
}

/** Purges expired RiskAssessments (30 days RET-SHORT); hysteresis latest-level rows are retained. */
export function purgeExpiredAssessments(tx: WriteScope, nowMs: number): Result<{ purged: number }, AppError> {
  const nowIso = new Date(nowMs).toISOString();
  const repo = tx.repo(riskAssessmentRepo);
  let purged = 0;
  for (;;) {
    const page = repo.query({ where: { expiry: { lte: nowIso } }, orderBy: 'expiry', limit: 500 });
    if (!page.ok) return page;
    if (page.value.items.length === 0) break;
    for (const r of page.value.items) {
      const rm = repo.remove(r.id, { expectedRevision: r.revision });
      if (!rm.ok) return rm;
      purged += 1;
    }
  }
  return ok({ purged });
}

/** Direct transactional recompute helper (for chaos/atomicity tests and maintenance). */
export function recomputeRiskSubject(
  ctx: RiskMaintenanceContext,
  subjectRef: string,
  cfg: RecomputeConfig = {},
  hooks?: { readonly refresh?: boolean; readonly beforeEmit?: () => void },
): Result<RecomputeOutput, AppError> {
  return computeAndStoreKeyAssessment(ctx, subjectRef, hooks?.refresh ?? true, cfg, { beforeEmit: hooks?.beforeEmit });
}

// ---------------------------------------------------------------------------------------------- config export / import

export interface RiskRelayConfig {
  readonly modelVersion: string;
  readonly thresholds: RiskThresholds;
  readonly enableNewKeyFactor: boolean;
}

export function exportRiskConfig(cfg: { readonly modelVersion?: string; readonly thresholds?: RiskThresholds; readonly enableNewKeyFactor?: boolean } = {}): RiskRelayConfig {
  return {
    modelVersion: cfg.modelVersion ?? MODEL_VERSION,
    thresholds: { ...(cfg.thresholds ?? DEFAULT_RISK_THRESHOLDS) },
    enableNewKeyFactor: cfg.enableNewKeyFactor ?? false,
  };
}

export function importRiskConfig(raw: unknown): Result<RiskRelayConfig, AppError> {
  const schema = z.strictObject({
    modelVersion: z.enum([MODEL_VERSION, SHADOW_MODEL_VERSION]),
    thresholds: z.strictObject({
      highEnter: z.number(),
      highExit: z.number(),
      mediumEnter: z.number(),
      mediumExit: z.number(),
      dealCreditCap: z.number(),
    }),
    enableNewKeyFactor: z.boolean().default(false),
  });
  const parsed = schema.safeParse(raw);
  if (!parsed.success) return err(appError('VALIDATION_FAILED'));
  const t = validateRiskThresholds(parsed.data.thresholds);
  if (!t.ok) return t;
  return ok({ modelVersion: parsed.data.modelVersion, thresholds: t.value, enableNewKeyFactor: parsed.data.enableNewKeyFactor });
}

// ---------------------------------------------------------------------------------------------- bus definitions

export const RISK_ROLES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'moderation.riskassessment.recompute': ['principal', 'moderator', 'operator'],
  'moderation.riskassessment.read': ['principal', 'moderator', 'operator'],
  'moderation.riskassessment.read_own': ['principal', 'member'],
  'moderation.risk.assess': ['principal', 'moderator'],
});

export interface RiskOptions {
  readonly mode?: 'vault' | 'relay';
  readonly principalKey?: string;
  readonly hasOpenCase?: (moderatorKey: string, subjectKey: string) => boolean;
  readonly linkedKeys?: (subjectKey: string) => readonly string[];
  readonly enableNewKeyFactor?: boolean;
  readonly storeSalt?: string;
  readonly keyedHash?: (salt: string, message: string) => string;
  readonly thresholds?: RiskThresholds;
  readonly shadowModel?: string;
  readonly logger?: Logger;
  readonly metrics?: MetricsRegistry;
}

const actorIdOf = (a: Actor): string | undefined => ('id' in a ? a.id : undefined);
const actorRolesOf = (a: Actor): readonly string[] => ('roles' in a ? a.roles : []);

const assessInputSchema = z.strictObject({
  subjectType: z.enum(['transaction', 'listing_publication']),
  modelVersion: z.string().min(1).max(40).optional(),
  dealOrProposalRef: z.string().min(1).max(128).optional(),
  partyKeys: z.array(subjectKeySchema).length(2).optional(),
  amountBucket: amountBucketSchema.optional(),
  publication: z.strictObject({
    draftId: z.string().min(1).max(128),
    subjectKey: subjectKeySchema.optional(),
    spamScore: z.number().min(0).max(100),
    publicationsLast24h: z.int().min(0).max(100_000),
  }).optional(),
}).superRefine((val, ctx) => {
  if (val.subjectType === 'transaction') {
    if (!val.partyKeys || val.partyKeys[0] === val.partyKeys[1]) {
      ctx.addIssue({ code: 'custom', path: ['partyKeys'], message: 'Two distinct partyKeys are required for transaction assessment' });
    }
    if (val.amountBucket === undefined) {
      ctx.addIssue({ code: 'custom', path: ['amountBucket'], message: 'amountBucket is required for transaction assessment' });
    }
    if (val.publication !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['publication'], message: 'publication is forbidden for transaction assessment' });
    }
    if (val.dealOrProposalRef !== undefined && !uuidv7().safeParse(val.dealOrProposalRef).success) {
      ctx.addIssue({ code: 'custom', path: ['dealOrProposalRef'], message: 'dealOrProposalRef must be a UUIDv7' });
    }
  } else {
    if (val.publication === undefined) {
      ctx.addIssue({ code: 'custom', path: ['publication'], message: 'publication is required for listing_publication assessment' });
    }
    if (val.partyKeys !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['partyKeys'], message: 'partyKeys is forbidden for listing_publication assessment' });
    }
    if (val.amountBucket !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['amountBucket'], message: 'amountBucket is forbidden for listing_publication assessment' });
    }
    if (val.dealOrProposalRef !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['dealOrProposalRef'], message: 'dealOrProposalRef is forbidden for listing_publication assessment' });
    }
  }
});

export function riskDefinitions(options: RiskOptions = {}) {
  const storeMode = options.mode ?? 'vault';
  const thresholds = options.thresholds ?? DEFAULT_RISK_THRESHOLDS;
  const hashFn = options.keyedHash ?? hmacSha256Hex;
  const salt = options.storeSalt ?? 'default-risk-salt';
  const cfg: RecomputeConfig = {
    storeMode,
    enableNewKeyFactor: options.enableNewKeyFactor ?? false,
    storeSalt: salt,
    keyedHash: hashFn,
    linkedKeys: options.linkedKeys,
    thresholds,
    shadowModel: options.shadowModel,
    logger: options.logger,
    metrics: options.metrics,
  };

  // 60 recomputes per hour per principal (PS-100-07 abuse control)
  const recomputeWindows = new Map<string, number[]>();
  function checkRecomputeRate(actorId: string, nowMs: number): number | undefined {
    const cutoff = nowMs - HOUR_MS;
    const kept = (recomputeWindows.get(actorId) ?? []).filter((ts) => ts > cutoff);
    if (kept.length >= RECOMPUTE_LIMIT_PER_HOUR) {
      recomputeWindows.set(actorId, kept);
      const oldest = kept[0] ?? nowMs;
      return Math.max(1, oldest + HOUR_MS - nowMs);
    }
    kept.push(nowMs);
    recomputeWindows.set(actorId, kept);
    return undefined;
  }

  function canAccessKey(actor: Actor, subjectRef: string, need: 'recompute' | 'read'): boolean {
    const id = actorIdOf(actor);
    if (id === undefined) return false;
    if (storeMode === 'vault') return options.principalKey !== undefined && id === options.principalKey;
    const roles = actorRolesOf(actor);
    if (actor.kind === 'operator' && roles.includes('operator')) return true;
    if (roles.includes('moderator') && options.hasOpenCase?.(id, subjectRef) === true) return true;
    if (need === 'recompute' && id === subjectRef) return true;
    return false;
  }

  const recompute = defineCommand({
    name: 'moderation.riskassessment.recompute',
    module: RISK_MODULE,
    capability: 'moderation.riskassessment.recompute',
    idempotent: true,
    surface: 'both',
    input: z.strictObject({
      subjectType: z.literal('key'),
      subjectRef: subjectKeySchema,
      refresh: z.boolean().optional(),
      modelVersion: z.string().min(1).max(40).optional(),
    }),
    handler(ctx, input) {
      if (input.modelVersion !== undefined && input.modelVersion !== MODEL_VERSION) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'modelVersion', code: 'UNSUPPORTED_MODEL' }] }));
      }
      const caller = actorIdOf(ctx.actor);
      if (caller === undefined || !canAccessKey(ctx.actor, input.subjectRef, 'recompute')) {
        return err(appError('FORBIDDEN'));
      }
      const retryAfterMs = checkRecomputeRate(caller, ctx.clock.now());
      if (retryAfterMs !== undefined) {
        return err(appError('RATE_LIMITED', { retryAfterMs, params: { retryAfterMs } }));
      }
      return computeAndStoreKeyAssessment(ctx, input.subjectRef, input.refresh === true, cfg);
    },
  });

  const get = defineQuery({
    name: 'moderation.riskassessment.get',
    module: RISK_MODULE,
    capability: 'moderation.riskassessment.read',
    surface: 'both',
    hideForbidden: true,
    input: z.strictObject({
      subjectType: subjectTypeSchema,
      subjectRef: z.string().min(1).max(128),
    }).superRefine((val, ctx) => {
      if (val.subjectType === 'key') {
        if (!subjectKeySchema.safeParse(val.subjectRef).success) {
          ctx.addIssue({ code: 'custom', path: ['subjectRef'], message: 'subjectRef must be a valid did:key for subjectType key' });
        }
      } else if (!uuidv7().safeParse(val.subjectRef).success) {
        ctx.addIssue({ code: 'custom', path: ['subjectRef'], message: 'subjectRef must be a UUIDv7 for non-key subjectType' });
      }
    }),
    handler(ctx, input) {
      if (!canAccessKey(ctx.actor, input.subjectRef, 'read')) {
        return err(appError('NOT_FOUND'));
      }
      const rec = readLatestAssessment(ctx.tx, input.subjectType, input.subjectRef);
      if (!rec) return err(appError('NOT_FOUND'));
      if (Date.parse(rec.data.validUntil) <= ctx.clock.now()) {
        return err(riskErrors.make('MODERATION_RISK_ASSESSMENT_STALE'));
      }
      const assessment: RiskAssessmentView = { ...rec.data, revision: rec.revision };
      return ok({ assessment, explanation: explainFactors(rec.data.factors) });
    },
  });

  const getMine = defineQuery({
    name: 'moderation.riskassessment.get_mine',
    module: RISK_MODULE,
    capability: 'moderation.riskassessment.read_own',
    surface: 'both',
    input: z.strictObject({
      includeFactors: z.boolean().optional(),
    }),
    handler(ctx, input) {
      const caller = actorIdOf(ctx.actor);
      if (caller === undefined) return err(appError('FORBIDDEN'));
      if (storeMode === 'vault' && options.principalKey !== undefined && caller !== options.principalKey) {
        return err(appError('NOT_FOUND'));
      }
      const rec = readLatestAssessment(ctx.tx, 'key', caller);
      if (!rec) return err(appError('NOT_FOUND'));
      const includeFactors = input.includeFactors ?? true;
      const assessment: RiskAssessmentView = {
        ...rec.data,
        revision: rec.revision,
        factors: includeFactors ? rec.data.factors : [],
      };
      return ok({
        assessment,
        ...(rec.data.nextCrossingAt ? { nextCrossingAt: rec.data.nextCrossingAt } : {}),
      });
    },
  });

  function handleAssess(ctx: { actor: Actor; clock: Clock; tx: ReadScope }, input: z.output<typeof assessInputSchema>) {
    if (input.modelVersion !== undefined && input.modelVersion !== MODEL_VERSION) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'modelVersion', code: 'UNSUPPORTED_MODEL' }] }));
    }
    const caller = actorIdOf(ctx.actor);
    if (caller === undefined) return err(appError('FORBIDDEN'));
    const nowMs = ctx.clock.now();
    const validUntil = new Date(nowMs + TRANSIENT_VALIDITY_MS).toISOString();

    if (input.subjectType === 'transaction') {
      const p0 = input.partyKeys?.[0];
      const p1 = input.partyKeys?.[1];
      if (!p0 || !p1 || p0 === p1 || input.amountBucket === undefined) {
        return err(appError('VALIDATION_FAILED', { fields: [{ path: 'partyKeys', code: 'INVALID' }] }));
      }
      let targetKeys: string[];
      if (storeMode === 'vault') {
        if (options.principalKey === undefined || caller !== options.principalKey || (p0 !== options.principalKey && p1 !== options.principalKey)) {
          return err(appError('FORBIDDEN'));
        }
        targetKeys = [p0 === options.principalKey ? p1 : p0];
      } else if (caller === p0 || caller === p1) {
        targetKeys = [caller === p0 ? p1 : p0];
      } else {
        const roles = actorRolesOf(ctx.actor);
        if (ctx.actor.kind === 'operator' && roles.includes('operator')) {
          targetKeys = [p0, p1];
        } else if (roles.includes('moderator')) {
          targetKeys = [p0, p1].filter((k) => options.hasOpenCase?.(caller, k) === true);
          if (targetKeys.length === 0) return err(appError('FORBIDDEN'));
        } else {
          return err(appError('FORBIDDEN'));
        }
      }

      let best: PureScoreResult | undefined;
      for (const targetKey of targetKeys) {
        const keys = [targetKey, ...(options.linkedKeys?.(targetKey) ?? []).filter((k) => subjectKeySchema.safeParse(k).success && k !== targetKey)];
        let signals: StoredRecord<Signal>[];
        try {
          signals = readSubjectSignals(ctx.tx, keys);
        } catch {
          return err(appError('DEPENDENCY_UNAVAILABLE'));
        }
        const firstSeenAtMs = readFirstSeenMs(ctx.tx, hashFn(salt, targetKey));
        const candidate = computeRiskScore({
          subjectType: 'transaction',
          subjectRef: input.dealOrProposalRef ?? targetKey,
          signals,
          asOfMs: nowMs,
          storeMode,
          enableNewKeyFactor: false,
          firstSeenAtMs,
          amountBucket: input.amountBucket,
          thresholds,
          modelVersion: MODEL_VERSION,
        });
        if (!best || candidate.score > best.score || LEVELS.indexOf(candidate.level) > LEVELS.indexOf(best.level)) {
          best = candidate;
        }
      }

      const res = best!;
      return ok({
        level: res.level,
        score: res.score,
        factors: res.factors,
        frictions: res.frictions,
        validUntil,
        modelVersion: res.modelVersion,
        ...(res.confidence ? { confidence: res.confidence } : {}),
      });
    }

    // listing_publication: only for the local principal's own key in its vault
    if (!input.publication) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'publication', code: 'REQUIRED' }] }));
    }
    if (storeMode !== 'vault' || options.principalKey === undefined || caller !== options.principalKey) {
      return err(appError('FORBIDDEN'));
    }
    if (input.publication.subjectKey !== undefined && input.publication.subjectKey !== options.principalKey) {
      return err(appError('FORBIDDEN'));
    }
    const createdPage = ctx.tx.repo(riskPrincipalCreatedRepo).query({ where: { principal: options.principalKey }, limit: 1 });
    const principalCreatedAtMs = createdPage.ok && createdPage.value.items[0]
      ? Date.parse(createdPage.value.items[0].data.createdAt)
      : undefined;
    const res = computeRiskScore({
      subjectType: 'listing_publication',
      subjectRef: input.publication.draftId,
      signals: [],
      asOfMs: nowMs,
      storeMode,
      enableNewKeyFactor: false,
      publication: {
        spamScore: input.publication.spamScore,
        publicationsLast24h: input.publication.publicationsLast24h,
        principalCreatedAtMs,
      },
      thresholds,
      modelVersion: MODEL_VERSION,
    });
    return ok({
      level: res.level,
      score: res.score,
      factors: res.factors,
      frictions: res.frictions,
      validUntil,
      modelVersion: res.modelVersion,
    });
  }

  /** In-process N19 query for transaction and listing_publication assessments; never routable over HTTP. */
  const assess = defineQuery({
    name: 'moderation.risk.assess',
    module: RISK_MODULE,
    capability: 'moderation.risk.assess',
    surface: 'vault',
    input: assessInputSchema,
    handler: (ctx, input) => handleAssess(ctx, input),
  });

  /** Deprecated alias kept for one release per PS-100-04.R04. */
  const assessTransactionAlias = defineQuery({
    name: 'moderation.riskassessment.assess_transaction',
    module: RISK_MODULE,
    capability: 'moderation.risk.assess',
    surface: 'vault',
    input: assessInputSchema,
    handler: (ctx, input) => handleAssess(ctx, input),
  });

  function upsertFirstSeen(ctx: ConsumerContext, did: string): Result<void, AppError> {
    if (!subjectKeySchema.safeParse(did).success) return ok(undefined);
    const keyHash = hashFn(salt, did);
    const repo = ctx.tx.repo(riskFirstSeenRepo);
    const existing = repo.query({ where: { keyHash }, limit: 1 });
    if (!existing.ok) return existing;
    if (existing.value.items.length > 0) return ok(undefined);
    const expiresAt = new Date(ctx.clock.now() + RET_SHORT_DAYS * DAY_MS).toISOString();
    const put = repo.put(ctx.ids.next(), { keyHash, firstSeenAt: ctx.clock.iso(), expiresAt }, { expectedRevision: 0 });
    return put.ok ? ok(undefined) : put;
  }

  const onSignalRecorded = defineSubscriber({
    name: 'moderation.risk_signal',
    module: RISK_MODULE,
    events: [signalRecordedView],
    handler(ctx, env) {
      if (!subjectKeySchema.safeParse(env.payload.subjectKey).success) return ok(undefined);
      const repo = ctx.tx.repo(riskPendingRepo);
      const found = repo.query({ where: { subject: env.payload.subjectKey }, limit: 1 });
      if (!found.ok) return found;
      const dueAt = new Date(ctx.clock.now() + DEBOUNCE_MS).toISOString();
      const existing = found.value.items[0];
      if (existing) {
        const updated = repo.put(existing.id, { ...existing.data, eventCount: existing.data.eventCount + 1 }, { expectedRevision: existing.revision });
        return updated.ok ? ok(undefined) : updated;
      }
      const created = repo.put(ctx.ids.next(), { subjectKey: env.payload.subjectKey, dueAt, eventCount: 1 }, { expectedRevision: 0 });
      return created.ok ? ok(undefined) : created;
    },
  });

  const onSessionStarted = defineSubscriber({
    name: 'moderation.risk_session_started',
    module: RISK_MODULE,
    events: [identitySessionStartedView],
    handler(ctx, env) {
      if (storeMode !== 'relay') return ok(undefined);
      if (env.payload.kind !== undefined && env.payload.kind !== 'relay_token') return ok(undefined);
      return upsertFirstSeen(ctx, env.payload.did);
    },
  });

  const onRecordAccepted = defineSubscriber({
    name: 'moderation.risk_record_accepted',
    module: RISK_MODULE,
    events: [federationRecordAcceptedView],
    handler(ctx, env) {
      if (storeMode !== 'vault') return ok(undefined);
      const author = env.payload.authorKey ?? env.payload.author ?? env.payload.did;
      if (!author) return ok(undefined);
      return upsertFirstSeen(ctx, author);
    },
  });

  const onAccountCreated = defineSubscriber({
    name: 'moderation.risk_account_created',
    module: RISK_MODULE,
    events: [accountCreatedView],
    handler(ctx, env) {
      if (storeMode !== 'vault') return ok(undefined);
      if (!subjectKeySchema.safeParse(env.payload.did).success) return ok(undefined);
      if (options.principalKey !== undefined && env.payload.did !== options.principalKey) return ok(undefined);
      const repo = ctx.tx.repo(riskPrincipalCreatedRepo);
      const found = repo.query({ where: { principal: env.payload.did }, limit: 1 });
      if (!found.ok) return found;
      if (found.value.items.length > 0) return ok(undefined);
      const createdAt = env.payload.createdAt && timestamp().safeParse(env.payload.createdAt).success ? env.payload.createdAt : ctx.clock.iso();
      const put = repo.put(ctx.ids.next(), { principalKey: env.payload.did, createdAt }, { expectedRevision: 0 });
      return put.ok ? ok(undefined) : put;
    },
  });

  return {
    recompute,
    get,
    getMine,
    assess,
    assessTransactionAlias,
    onSignalRecorded,
    onSessionStarted,
    onRecordAccepted,
    onAccountCreated,
    all: [recompute, get, getMine, assess, assessTransactionAlias, onSignalRecorded, onSessionStarted, onRecordAccepted, onAccountCreated] as const,
  };
}
