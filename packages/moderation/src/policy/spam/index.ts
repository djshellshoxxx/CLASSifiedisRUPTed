// F12.S02.M02 (PS-097) Spam detection. Deterministic fixed-version heuristics exposed as the
// in-process query moderation.spam.evaluate (N19) and SpamEvaluator port across author_presign,
// relay_intake, and vault_filter modes. Never causes automatic bans; only short <= 1h velocity throttles on relay_intake.
import {
  appError, defineEvent, defineQuery, defineRepo, defineSubscriber, err, ok, timestamp, z,
  type Actor, type AppError, type Clock, type ConsumerContext, type Emit, type IdGen, type Logger, type MetricsRegistry,
  type ReadScope, type Result, type WriteScope,
} from '@classrup/kernel';
import {
  DEFAULT_THRESHOLDS, RULES_VERSION, SHADOW_RULES_VERSION, SIMHASH_MAX_DISTANCE, clampSpamThresholds,
  computeLinkDensityFromCanon, computeSimhash64FromCanon, detectRepetitionRatioFromCanon, evaluatePureHeuristics,
  hammingDistance64Ints, hmacSha256Hex, normalizedSha256, parseHex8Fast, parseSimhash64,
  prepareTextForSpam, validateSpamThresholds,
  type HeuristicMatch, type SnapshotFingerprint, type SpamThresholds,
} from './heuristics.ts';

export {
  DEFAULT_THRESHOLDS, RULES_VERSION, SHADOW_RULES_VERSION, SIMHASH_MAX_DISTANCE, THRESHOLD_BOUNDS,
  canonicalizeForHash, canonicalizeForSpam, clampSpamThresholds, computeLinkDensity, computeSimhash64, detectRepetitionRatio,
  evaluatePureHeuristics, hammingDistance64, hmacSha256Hex, normalizeTextNfkc, normalizedSha256, sha256HexSync,
  validateSpamThresholds, type HeuristicMatch, type PureEvalInput, type PureEvalOutput, type SnapshotFingerprint, type SpamThresholds,
} from './heuristics.ts';

export const SPAM_MODULE = 'F12.S02.M02';
const DAY_MS = 86_400_000;
const TEN_MIN_MS = 600_000;
const RET_SHORT_DAYS = 30;
const MAX_THROTTLE_MS = 3_600_000;
const HEX64 = /^[0-9a-f]{64}$/;
const HEX16 = /^[0-9a-f]{16}$/;
const sep = '\u0001';

const subjectKeySchema = z.string().startsWith('did:key:').max(128);
export const spamModeSchema = z.enum(['author_presign', 'relay_intake', 'vault_filter']);
export type SpamMode = z.output<typeof spamModeSchema>;
export const spamEventModeSchema = z.enum(['relay_intake', 'vault_filter']);
export type SpamEventMode = z.output<typeof spamEventModeSchema>;

// ---------------------------------------------------------------------------------------------- derived index repos & event

/** Derived fingerprint index row (P2, RET-SHORT 30 days). Never stores raw text or raw did:key. */
export const spamFingerprintSchema = z.strictObject({
  keyHash: z.string().regex(HEX64),
  normalizedSha256: z.string().regex(HEX64),
  simhash64: z.string().regex(HEX16),
  targetCid: z.string().min(1).max(200),
  receivedAt: timestamp(),
  claimedCreatedAt: timestamp().optional(),
  expiresAt: timestamp(),
});
export type SpamFingerprintRecord = z.output<typeof spamFingerprintSchema>;

export const spamFingerprintRepo = defineRepo({
  type: 'moderation.spam_fingerprint',
  schema: spamFingerprintSchema,
  indexes: {
    keyHash: (d) => d.keyHash,
    hash: (d) => d.normalizedSha256,
    cid: (d) => d.targetCid,
    expiry: (d) => d.expiresAt,
  },
});

/** Derived per-store key observation row (P2, RET-SHORT 30 days after lastSeenAt). */
export const spamKeyObsSchema = z.strictObject({
  keyHash: z.string().regex(HEX64),
  firstSeenAt: timestamp(),
  lastSeenAt: timestamp(),
  expiresAt: timestamp(),
});
export type SpamKeyObsRecord = z.output<typeof spamKeyObsSchema>;

export const spamKeyObsRepo = defineRepo({
  type: 'moderation.spam_key_obs',
  schema: spamKeyObsSchema,
  indexes: {
    keyHash: (d) => d.keyHash,
    expiry: (d) => d.expiresAt,
  },
});

/** Vault-local folded item row (P3, visible only to the vault principal). */
export const spamFoldedSchema = z.strictObject({
  ownerKey: subjectKeySchema,
  targetType: z.string().min(1).max(100),
  targetId: z.string().min(1).max(200).optional(),
  targetCid: z.string().min(1).max(200).optional(),
  score: z.number().min(0).max(100),
  heuristics: z.array(z.string()),
  rulesVersion: z.string().min(1).max(40),
  foldedAt: timestamp(),
});
export type SpamFoldedRecord = z.output<typeof spamFoldedSchema>;

export const spamFoldedRepo = defineRepo({
  type: 'moderation.spam_folded',
  schema: spamFoldedSchema,
  indexes: {
    owner: (d) => d.ownerKey,
    cid: (d) => d.targetCid ?? null,
    ownerCid: (d) => (d.targetCid ? `${d.ownerKey}${sep}${d.targetCid}` : null),
  },
});

export const spamThrottleSchema = z.strictObject({
  capabilityClass: z.string().min(1).max(100),
  ttlMs: z.int().min(1).max(MAX_THROTTLE_MS),
});

export const spamDetectedPayloadSchema = z.strictObject({
  subjectKey: subjectKeySchema,
  mode: spamEventModeSchema,
  targetType: z.string().min(1).max(100),
  targetId: z.string().min(1).max(200).optional(),
  targetCid: z.string().min(1).max(200).optional(),
  score: z.number().min(0).max(100),
  heuristics: z.array(z.string()),
  throttle: spamThrottleSchema.optional(),
  rulesVersion: z.string().min(1).max(40),
  degraded: z.boolean(),
});
export type SpamDetectedPayload = z.output<typeof spamDetectedPayloadSchema>;

/** Store-local P2 event emitted only at score >= 50 in relay_intake or vault_filter mode; never in author_presign. */
export const spamDetectedEvent = defineEvent('moderation.spam.detected', 1, 'P2', spamDetectedPayloadSchema);

// Consumed event views (never identity.account.created for other keys).
const identitySessionStartedView = defineEvent('identity.session.started', 1, 'P2', z.object({
  did: z.string(),
  kind: z.string().optional(),
}));
const federationRecordAcceptedView = defineEvent('federation.record.accepted', 1, 'P2', z.object({
  authorKey: z.string().optional(),
  author: z.string().optional(),
  did: z.string().optional(),
  targetType: z.string().optional(),
  type: z.string().optional(),
  targetId: z.string().optional(),
  targetCid: z.string().optional(),
  cid: z.string().optional(),
  text: z.string().optional(),
  links: z.array(z.string()).optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
  claimedCreatedAt: z.string().optional(),
}));

export const CONSUMED_EVENT_TYPES: readonly string[] = ['identity.session.started', 'federation.record.accepted'];

// ---------------------------------------------------------------------------------------------- index & port

export interface IndexedFingerprint {
  readonly keyHash: string;
  readonly normalizedSha256: string;
  readonly simhash64: string;
  readonly targetCid: string;
  readonly receivedAt: string;
  readonly receivedAtMs: number;
  readonly claimedCreatedAt?: string;
  readonly expiresAt: string;
  readonly expiresAtMs: number;
}

export interface IndexedKeyObservation {
  readonly keyHash: string;
  readonly firstSeenAt: string;
  readonly firstSeenAtMs: number;
  readonly lastSeenAt: string;
  readonly lastSeenAtMs: number;
  readonly expiresAtMs: number;
}

export interface CandidateQuery {
  readonly normalizedSha256: string;
  readonly simhash64: string;
  readonly keyHash: string;
  readonly sinceMs: number;
  readonly velocitySinceMs: number;
  readonly nowMs?: number;
  readonly includeNear: boolean;
}

export interface SpamIndex {
  getFingerprints(sinceMs: number): readonly IndexedFingerprint[];
  queryCandidates(q: CandidateQuery): readonly SnapshotFingerprint[];
  upsertFingerprint(entry: IndexedFingerprint): void;
  hasTargetCid(targetCid: string): boolean;
  getKeyObservation(keyHash: string): IndexedKeyObservation | undefined;
  recordKeyObservation(keyHash: string, observedAtMs: number): IndexedKeyObservation;
  markEventEmitted(targetCid: string, rulesVersion: string, expiresAtMs?: number): boolean;
  hasEventEmitted(targetCid: string, rulesVersion: string): boolean;
  purgeExpired(nowMs: number): number;
  clear(): void;
  rebuild(entries: readonly IndexedFingerprint[], observations?: readonly IndexedKeyObservation[]): void;
  isDegraded(): boolean;
  setDegraded(degraded: boolean): void;
  size(): number;
  observationsCount(): number;
}

function parseSimhashPair(hex: string): readonly [number, number] {
  if (hex.length === 16) {
    const hi = parseHex8Fast(hex, 0);
    const lo = parseHex8Fast(hex, 8);
    if (hi >= 0 && lo >= 0) return [hi, lo];
    const parsed = parseSimhash64(hex);
    if (parsed) return [parsed.hi, parsed.lo];
  }
  return [0, 0];
}

export function createMemorySpamIndex(): SpamIndex {
  const items: IndexedFingerprint[] = [];
  let count = 0;
  let capacity = 0;
  let simHiArr = new Uint32Array(0);
  let simLoArr = new Uint32Array(0);
  let shaNext = new Int32Array(0);
  let keyNext = new Int32Array(0);
  let b0Next = new Int32Array(0);
  let b1Next = new Int32Array(0);
  let b2Next = new Int32Array(0);
  let b3Next = new Int32Array(0);
  let b0Head: Int32Array | undefined;
  let b1Head: Int32Array | undefined;
  let b2Head: Int32Array | undefined;
  let b3Head: Int32Array | undefined;

  const byCid = new Map<string, number>();
  const bySha = new Map<string, number>();
  const byKeyHash = new Map<string, number>();
  const keyObs = new Map<string, IndexedKeyObservation>();
  const emitted = new Map<string, number>();
  let lastClockMs: number | undefined;
  let degraded = false;

  const trackClock = (ms: number): void => {
    if (lastClockMs === undefined || ms > lastClockMs) lastClockMs = ms;
  };

  const LSH_BAND_THRESHOLD = 128;

  function linkBandEntry(idx: number): void {
    const simHi = simHiArr[idx]!;
    const simLo = simLoArr[idx]!;
    const k0 = (simHi >>> 16) & 0xffff;
    b0Next[idx] = b0Head![k0]!;
    b0Head![k0] = idx;

    const k1 = simHi & 0xffff;
    b1Next[idx] = b1Head![k1]!;
    b1Head![k1] = idx;

    const k2 = (simLo >>> 16) & 0xffff;
    b2Next[idx] = b2Head![k2]!;
    b2Head![k2] = idx;

    const k3 = simLo & 0xffff;
    b3Next[idx] = b3Head![k3]!;
    b3Head![k3] = idx;
  }

  function enableBands(): void {
    if (b0Head !== undefined) return;
    b0Head = new Int32Array(65536).fill(-1);
    b1Head = new Int32Array(65536).fill(-1);
    b2Head = new Int32Array(65536).fill(-1);
    b3Head = new Int32Array(65536).fill(-1);
    if (capacity > 0) {
      b0Next = new Int32Array(capacity);
      b1Next = new Int32Array(capacity);
      b2Next = new Int32Array(capacity);
      b3Next = new Int32Array(capacity);
    }
    for (let i = 0; i < count; i++) {
      linkBandEntry(i);
    }
  }

  function clearBandHeads(): void {
    if (b0Head !== undefined) {
      b0Head.fill(-1);
      b1Head!.fill(-1);
      b2Head!.fill(-1);
      b3Head!.fill(-1);
    }
  }

  function ensureCapacity(needed: number): void {
    if (needed <= capacity) return;
    const nextCap = Math.max(needed, capacity === 0 ? 64 : capacity * 2);
    const growU32 = (old: Uint32Array<ArrayBuffer>): Uint32Array<ArrayBuffer> => {
      const arr = new Uint32Array(nextCap);
      if (count > 0) arr.set(old.subarray(0, count));
      return arr;
    };
    const growI32 = (old: Int32Array<ArrayBuffer>): Int32Array<ArrayBuffer> => {
      const arr = new Int32Array(nextCap);
      if (count > 0) arr.set(old.subarray(0, count));
      return arr;
    };
    simHiArr = growU32(simHiArr);
    simLoArr = growU32(simLoArr);
    shaNext = growI32(shaNext);
    keyNext = growI32(keyNext);
    if (b0Head !== undefined) {
      b0Next = growI32(b0Next);
      b1Next = growI32(b1Next);
      b2Next = growI32(b2Next);
      b3Next = growI32(b3Next);
    }
    capacity = nextCap;
  }

  function insertEntry(entry: IndexedFingerprint): void {
    const idx = count;
    count += 1;
    items[idx] = entry;
    let simHi = 0;
    let simLo = 0;
    const hex = entry.simhash64;
    if (hex.length === 16) {
      const hi = parseHex8Fast(hex, 0);
      const lo = parseHex8Fast(hex, 8);
      if (hi >= 0 && lo >= 0) {
        simHi = hi;
        simLo = lo;
      } else {
        const pair = parseSimhashPair(hex);
        simHi = pair[0];
        simLo = pair[1];
      }
    }
    simHiArr[idx] = simHi;
    simLoArr[idx] = simLo;
    byCid.set(entry.targetCid, idx);

    const prevSha = bySha.get(entry.normalizedSha256);
    shaNext[idx] = prevSha === undefined ? -1 : prevSha;
    bySha.set(entry.normalizedSha256, idx);

    const prevKey = byKeyHash.get(entry.keyHash);
    keyNext[idx] = prevKey === undefined ? -1 : prevKey;
    byKeyHash.set(entry.keyHash, idx);

    if (b0Head !== undefined) {
      linkBandEntry(idx);
    }
  }

  function rebuildEntries(list: readonly IndexedFingerprint[]): void {
    items.length = 0;
    count = 0;
    byCid.clear();
    bySha.clear();
    byKeyHash.clear();
    clearBandHeads();
    if (list.length === 0) return;
    if (list.length >= LSH_BAND_THRESHOLD) enableBands();
    ensureCapacity(list.length);
    for (let i = 0; i < list.length; i++) {
      const entry = list[i]!;
      if (byCid.has(entry.targetCid)) continue;
      insertEntry(entry);
    }
  }

  return {
    getFingerprints(sinceMs) {
      const out: IndexedFingerprint[] = [];
      for (let i = 0; i < count; i++) {
        const e = items[i]!;
        if (e.receivedAtMs >= sinceMs && e.expiresAtMs > sinceMs) out.push(e);
      }
      return out;
    },
    queryCandidates(q) {
      if (q.nowMs !== undefined) trackClock(q.nowMs);
      let seen: Set<string> | undefined;
      const out: SnapshotFingerprint[] = [];
      const expiryNow = q.nowMs;

      const pushIfValid = (idx: number, cutoffMs: number): void => {
        const e = items[idx]!;
        if (e.receivedAtMs < cutoffMs || e.expiresAtMs <= (expiryNow ?? cutoffMs)) return;
        if (seen !== undefined) {
          if (seen.has(e.targetCid)) return;
          seen.add(e.targetCid);
        } else if (out.length === 1) {
          if (out[0]!.targetCid === e.targetCid) return;
          seen = new Set<string>([out[0]!.targetCid, e.targetCid]);
        }
        out.push({
          keyHash: e.keyHash,
          normalizedSha256: e.normalizedSha256,
          simhash64: e.simhash64,
          simHi: simHiArr[idx]!,
          simLo: simLoArr[idx]!,
          targetCid: e.targetCid,
          receivedAtMs: e.receivedAtMs,
        });
      };

      const shaHead = bySha.get(q.normalizedSha256);
      if (shaHead !== undefined) {
        for (let idx = shaHead; idx >= 0; idx = shaNext[idx]!) {
          pushIfValid(idx, q.sinceMs);
        }
      }

      const keyHead = byKeyHash.get(q.keyHash);
      if (keyHead !== undefined) {
        for (let idx = keyHead; idx >= 0; idx = keyNext[idx]!) {
          pushIfValid(idx, q.velocitySinceMs);
        }
      }

      if (q.includeNear && count > 0) {
        let hiA = -1;
        let loA = -1;
        if (q.simhash64.length === 16) {
          hiA = parseHex8Fast(q.simhash64, 0);
          loA = parseHex8Fast(q.simhash64, 8);
          if (hiA < 0 || loA < 0) {
            const parsed = parseSimhash64(q.simhash64);
            if (parsed) {
              hiA = parsed.hi;
              loA = parsed.lo;
            }
          }
        }
        if (hiA >= 0 && loA >= 0) {
          const nearExpCutoff = expiryNow ?? q.sinceMs;
          if (b0Head !== undefined) {
            const scanBand = (head: number, nextArr: Int32Array): void => {
              for (let idx = head; idx >= 0; idx = nextArr[idx]!) {
                if (hammingDistance64Ints(hiA, loA, simHiArr[idx]!, simLoArr[idx]!) > SIMHASH_MAX_DISTANCE) continue;
                const e = items[idx]!;
                if (e.receivedAtMs < q.sinceMs || e.expiresAtMs <= nearExpCutoff) continue;
                if (e.normalizedSha256 === q.normalizedSha256) continue;
                pushIfValid(idx, q.sinceMs);
              }
            };
            scanBand(b0Head[(hiA >>> 16) & 0xffff]!, b0Next);
            scanBand(b1Head![hiA & 0xffff]!, b1Next);
            scanBand(b2Head![(loA >>> 16) & 0xffff]!, b2Next);
            scanBand(b3Head![loA & 0xffff]!, b3Next);
          } else {
            for (let idx = 0; idx < count; idx++) {
              if (hammingDistance64Ints(hiA, loA, simHiArr[idx]!, simLoArr[idx]!) > SIMHASH_MAX_DISTANCE) continue;
              const e = items[idx]!;
              if (e.receivedAtMs < q.sinceMs || e.expiresAtMs <= nearExpCutoff) continue;
              if (e.normalizedSha256 === q.normalizedSha256) continue;
              pushIfValid(idx, q.sinceMs);
            }
          }
        }
      }

      return out;
    },
    upsertFingerprint(entry) {
      trackClock(entry.receivedAtMs);
      if (byCid.has(entry.targetCid)) return;
      ensureCapacity(count + 1);
      insertEntry(entry);
      if (b0Head === undefined && count >= LSH_BAND_THRESHOLD) {
        enableBands();
      }
    },
    hasTargetCid: (cid) => byCid.has(cid),
    getKeyObservation: (keyHash) => keyObs.get(keyHash),
    recordKeyObservation(keyHash, observedAtMs) {
      trackClock(observedAtMs);
      const existing = keyObs.get(keyHash);
      const iso = new Date(observedAtMs).toISOString();
      const expiresAtMs = observedAtMs + RET_SHORT_DAYS * DAY_MS;
      if (!existing) {
        const created: IndexedKeyObservation = { keyHash, firstSeenAt: iso, firstSeenAtMs: observedAtMs, lastSeenAt: iso, lastSeenAtMs: observedAtMs, expiresAtMs };
        keyObs.set(keyHash, created);
        return created;
      }
      const next: IndexedKeyObservation = {
        keyHash,
        firstSeenAt: existing.firstSeenAtMs <= observedAtMs ? existing.firstSeenAt : iso,
        firstSeenAtMs: Math.min(existing.firstSeenAtMs, observedAtMs),
        lastSeenAt: existing.lastSeenAtMs >= observedAtMs ? existing.lastSeenAt : iso,
        lastSeenAtMs: Math.max(existing.lastSeenAtMs, observedAtMs),
        expiresAtMs: Math.max(existing.expiresAtMs, expiresAtMs),
      };
      keyObs.set(keyHash, next);
      return next;
    },
    markEventEmitted(targetCid, rulesVersion, expiresAtMs) {
      const k = `${targetCid}\u0001${rulesVersion}`;
      if (emitted.has(k)) return false;
      const idx = byCid.get(targetCid);
      const existingExp = idx !== undefined ? items[idx]!.expiresAtMs : undefined;
      const expiry = expiresAtMs ?? existingExp ?? ((lastClockMs ?? Date.now()) + RET_SHORT_DAYS * DAY_MS);
      emitted.set(k, expiry);
      return true;
    },
    hasEventEmitted: (targetCid, rulesVersion) => emitted.has(`${targetCid}\u0001${rulesVersion}`),
    purgeExpired(nowMs) {
      trackClock(nowMs);
      let removed = 0;
      let hasExpiredFp = false;
      for (let i = 0; i < count; i++) {
        if (items[i]!.expiresAtMs <= nowMs) {
          removed += 1;
          hasExpiredFp = true;
        }
      }
      if (hasExpiredFp) {
        const kept: IndexedFingerprint[] = [];
        for (let i = 0; i < count; i++) {
          const e = items[i]!;
          if (e.expiresAtMs > nowMs) kept.push(e);
        }
        rebuildEntries(kept);
      }
      for (const [kh, obs] of keyObs.entries()) {
        if (obs.expiresAtMs <= nowMs) { keyObs.delete(kh); removed += 1; }
      }
      for (const [k, exp] of emitted.entries()) {
        if (exp <= nowMs) { emitted.delete(k); removed += 1; }
      }
      return removed;
    },
    clear() {
      items.length = 0;
      count = 0;
      byCid.clear();
      bySha.clear();
      byKeyHash.clear();
      clearBandHeads();
      keyObs.clear();
      emitted.clear();
    },
    rebuild(entries, observations = []) {
      rebuildEntries(entries);
      for (let i = 0; i < observations.length; i++) {
        const o = observations[i]!;
        keyObs.set(o.keyHash, o);
      }
      degraded = false;
    },
    isDegraded: () => degraded,
    setDegraded(v) { degraded = v; },
    size: () => count,
    observationsCount: () => keyObs.size,
  };
}

export const spamEvaluateInputSchema = z.strictObject({
  mode: spamModeSchema,
  subjectKey: subjectKeySchema,
  targetType: z.string().min(1).max(100),
  targetId: z.string().min(1).max(200).optional(),
  targetCid: z.string().min(1).max(200).optional(),
  text: z.string(),
  links: z.array(z.string().max(2000)).max(500).optional(),
  receivedAt: timestamp(),
  claimedCreatedAt: timestamp().optional(),
});
export type SpamEvaluateInput = z.output<typeof spamEvaluateInputSchema>;

export interface SpamEvaluateOutput {
  readonly score: number;
  readonly heuristics: readonly HeuristicMatch[];
  readonly throttle?: { readonly capabilityClass: string; readonly ttlMs: number };
  readonly rulesVersion: string;
  readonly thresholds: SpamThresholds;
  readonly degraded: boolean;
  readonly coordinated?: { readonly distinctKeys: number };
  readonly collisions?: readonly string[];
}

export interface SpamEvaluateOpts {
  readonly dryRun?: boolean;
  readonly priorOverride?: readonly SnapshotFingerprint[];
  readonly degradedOverride?: boolean;
  readonly firstSeenAtMsOverride?: number;
}

export interface SpamCommitHooks {
  readonly entry?: IndexedFingerprint;
  readonly keyHash: string;
  readonly receivedAtMs: number;
  readonly detectedNotice?: SpamDetectedNotice;
  readonly targetCid?: string;
}

export interface SpamEvaluator {
  evaluate(input: SpamEvaluateInput, opts?: SpamEvaluateOpts): Result<SpamEvaluateOutput, AppError>;
  commitEvaluated(info: SpamCommitHooks): boolean;
  readonly thresholds: SpamThresholds;
  readonly rulesVersion: string;
  readonly index: SpamIndex;
  readonly storeSalt: string;
  keyHashOf(subjectKey: string): string;
}

export interface SpamDetectedNotice {
  readonly payload: SpamDetectedPayload;
  readonly event: ReturnType<typeof spamDetectedEvent.payload.parse>;
}

export interface SpamEvaluatorOptions {
  readonly storeSalt?: string;
  readonly keyedHash?: (salt: string, message: string) => string;
  readonly thresholds?: Partial<SpamThresholds>;
  /** When false (default in strict mode), out-of-range thresholds throw; set clampThresholds: true for operator clamping. */
  readonly clampThresholds?: boolean;
  readonly rulesVersion?: string;
  readonly shadowRules?: { readonly rulesVersion: string; readonly thresholds?: Partial<SpamThresholds> };
  readonly index?: SpamIndex;
  readonly onDetected?: (notice: SpamDetectedNotice) => void;
  readonly logger?: Logger;
  readonly metrics?: MetricsRegistry;
}

function clean<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

function capabilityClassForTarget(targetType: string): string {
  if (targetType.includes('offer')) return 'write.offer';
  return 'write.listing';
}

export function createSpamEvaluator(options: SpamEvaluatorOptions = {}): SpamEvaluator {
  const storeSalt = options.storeSalt ?? 'default-store-salt';
  const hashFn = options.keyedHash ?? hmacSha256Hex;
  const rulesVersion = options.rulesVersion ?? RULES_VERSION;
  const thresholds = options.clampThresholds
    ? clampSpamThresholds(options.thresholds)
    : (() => {
        const v = validateSpamThresholds(options.thresholds ?? {});
        if (!v.ok) throw new Error(v.error.code);
        return v.value;
      })();
  const shadowCfg = options.shadowRules
    ? { rulesVersion: options.shadowRules.rulesVersion, thresholds: clampSpamThresholds(options.shadowRules.thresholds ?? thresholds) }
    : undefined;
  const index = options.index ?? createMemorySpamIndex();
  const MAX_FALLBACK_EXACT_ENTRIES = 10_000;
  const fallbackExact = new Map<string, IndexedFingerprint>();

  function pruneFallbackExact(nowMs: number): void {
    for (const [k, v] of fallbackExact.entries()) {
      if (v.expiresAtMs <= nowMs) fallbackExact.delete(k);
    }
  }

  function recordFallbackExact(entry: IndexedFingerprint, nowMs: number): void {
    pruneFallbackExact(nowMs);
    if (!fallbackExact.has(entry.targetCid)) {
      while (fallbackExact.size >= MAX_FALLBACK_EXACT_ENTRIES) {
        const oldest = fallbackExact.keys().next().value;
        if (oldest === undefined) break;
        fallbackExact.delete(oldest);
      }
    }
    fallbackExact.set(entry.targetCid, entry);
  }

  const evalCounter = options.metrics?.counter({ name: 'classrup_moderation_spam_evaluations_total', help: 'Spam evaluations by outcome.', labels: ['module', 'outcome'] });
  const scoreHist = options.metrics?.histogram({ name: 'classrup_moderation_spam_score_points', help: 'Distribution of spam scores (0..100).', labels: ['outcome'], buckets: [0, 10, 25, 49, 50, 75, 100] });
  const indexGauge = options.metrics?.gauge({ name: 'classrup_moderation_spam_index_entries', help: 'Entries in derived spam fingerprint index.', labels: ['module'] });
  const shadowCounter = options.metrics?.counter({ name: 'classrup_moderation_spam_shadow_total', help: 'Shadow ruleset comparison evaluations.', labels: ['module', 'outcome'] });

  const EMPTY_LINKS: readonly string[] = [];
  const KEY_HASH_CACHE_LIMIT = 1024;
  const keyHashCache = new Map<string, string>();

  const keyHashOf = (subjectKey: string): string => {
    const cached = keyHashCache.get(subjectKey);
    if (cached !== undefined) return cached;
    const h = hashFn(storeSalt, subjectKey);
    if (!HEX64.test(h)) throw new Error('keyedHash must return 64 lowercase hex characters');
    if (keyHashCache.size >= KEY_HASH_CACHE_LIMIT) {
      const oldest = keyHashCache.keys().next().value;
      if (oldest !== undefined) keyHashCache.delete(oldest);
    }
    keyHashCache.set(subjectKey, h);
    return h;
  };

  function emitNotice(notice: SpamDetectedNotice, targetCid: string | undefined, keyHash: string, expiresAtMs?: number): boolean {
    let shouldEmit = true;
    if (targetCid !== undefined) {
      try {
        shouldEmit = index.markEventEmitted(targetCid, rulesVersion, expiresAtMs);
      } catch {
        shouldEmit = true;
      }
    }
    if (!shouldEmit) return false;
    try {
      options.logger?.info('spam.detected', {
        targetCid,
        score: notice.payload.score,
        heuristics: notice.payload.heuristics,
        keyHash,
      });
    } catch { /* logging is best effort */ }
    options.onDetected?.(notice);
    return true;
  }

  function commitEvaluated(info: SpamCommitHooks): boolean {
    if (info.entry) {
      try {
        index.upsertFingerprint(info.entry);
        index.recordKeyObservation(info.keyHash, info.receivedAtMs);
        indexGauge?.set({ module: SPAM_MODULE }, index.size());
      } catch {
        recordFallbackExact(info.entry, info.receivedAtMs);
      }
    }
    if (info.detectedNotice) {
      return emitNotice(info.detectedNotice, info.targetCid, info.keyHash, info.entry?.expiresAtMs);
    }
    return false;
  }

  function evaluate(rawInput: SpamEvaluateInput, opts: SpamEvaluateOpts = {}): Result<SpamEvaluateOutput, AppError> {
    const parsed = spamEvaluateInputSchema.safeParse(rawInput);
    if (!parsed.success) return err(appError('VALIDATION_FAILED'));
    const input = parsed.data;

    // V01: well-formed UTF-8, NFKC normalize, reject > 20,000 code points without truncation.
    const prep = prepareTextForSpam(input.text);
    if (!prep.ok) return prep;

    const { nfkc, canon, codePoints, isAscii } = prep.value;
    const receivedAtMs = Date.parse(input.receivedAt);
    const claimedCreatedAtMs = input.claimedCreatedAt !== undefined ? Date.parse(input.claimedCreatedAt) : undefined;
    const keyHash = keyHashOf(input.subjectKey);
    const sha = normalizedSha256(canon, true);
    const simhash = computeSimhash64FromCanon(canon, isAscii);
    const linkDensity = computeLinkDensityFromCanon(canon, nfkc.length, codePoints, input.links ?? EMPTY_LINKS, isAscii);
    const repetitionRatio = detectRepetitionRatioFromCanon(canon, isAscii);

    let degraded = opts.degradedOverride ?? false;
    if (!degraded) {
      try {
        degraded = index.isDegraded();
      } catch {
        degraded = true;
      }
    }

    let prior: readonly SnapshotFingerprint[] = [];
    let firstSeenAtMs: number | undefined = opts.firstSeenAtMsOverride;
    const windowMs = thresholds.duplicateWindowDays * DAY_MS;

    if (opts.priorOverride !== undefined) {
      prior = opts.priorOverride;
    } else {
      try {
        prior = index.queryCandidates({
          normalizedSha256: sha,
          simhash64: simhash,
          keyHash,
          sinceMs: receivedAtMs - windowMs,
          velocitySinceMs: receivedAtMs - TEN_MIN_MS,
          nowMs: receivedAtMs,
          includeNear: !degraded,
        });
        if (firstSeenAtMs === undefined) {
          const obs = index.getKeyObservation(keyHash);
          firstSeenAtMs = obs?.firstSeenAtMs;
        }
        if (degraded && fallbackExact.size > 0) {
          pruneFallbackExact(receivedAtMs);
          const merged = [...prior];
          for (const f of fallbackExact.values()) {
            merged.push({ keyHash: f.keyHash, normalizedSha256: f.normalizedSha256, simhash64: f.simhash64, targetCid: f.targetCid, receivedAtMs: f.receivedAtMs });
          }
          prior = merged;
        }
      } catch {
        degraded = true;
        pruneFallbackExact(receivedAtMs);
        prior = [...fallbackExact.values()].map((r) => ({ keyHash: r.keyHash, normalizedSha256: r.normalizedSha256, simhash64: r.simhash64, targetCid: r.targetCid, receivedAtMs: r.receivedAtMs }));
      }
    }

    const pure = evaluatePureHeuristics({
      keyHash,
      targetCid: input.targetCid,
      normalizedSha256: sha,
      simhash64: simhash,
      linkDensity,
      repetitionRatio,
      receivedAtMs,
      claimedCreatedAtMs,
      firstSeenAtMs,
      priorFingerprints: prior,
      thresholds,
      rulesVersion,
      degraded,
    });

    if (shadowCfg) {
      const shadowPure = evaluatePureHeuristics({
        keyHash,
        targetCid: input.targetCid,
        normalizedSha256: sha,
        simhash64: simhash,
        linkDensity,
        repetitionRatio,
        receivedAtMs,
        claimedCreatedAtMs,
        firstSeenAtMs,
        priorFingerprints: prior,
        thresholds: shadowCfg.thresholds,
        rulesVersion: shadowCfg.rulesVersion,
        degraded,
      });
      const shadowOutcome = shadowPure.score >= 50 ? 'detected' : 'clean';
      shadowCounter?.inc({ module: shadowCfg.rulesVersion, outcome: shadowOutcome });
    }

    const shouldThrottle = input.mode === 'relay_intake' && pure.velocityMatched;
    const throttle = shouldThrottle ? { capabilityClass: capabilityClassForTarget(input.targetType), ttlMs: MAX_THROTTLE_MS } : undefined;
    const collisions = pure.matchedExactCids.length > 0 && input.targetCid ? [...new Set([...pure.matchedExactCids, input.targetCid])] : undefined;

    const result: SpamEvaluateOutput = {
      score: pure.score,
      heuristics: pure.heuristics,
      ...(throttle ? { throttle } : {}),
      rulesVersion,
      thresholds,
      degraded,
      ...(pure.coordinatedDistinctKeys >= 3 ? { coordinated: { distinctKeys: pure.coordinatedDistinctKeys } } : {}),
      ...(collisions ? { collisions } : {}),
    };

    const writeAllowed = !opts.dryRun && input.mode !== 'author_presign';
    const cidKey = input.targetCid ?? `${keyHash}:${sha}:${receivedAtMs}`;
    const entryExpiresAtMs = receivedAtMs + RET_SHORT_DAYS * DAY_MS;
    if (writeAllowed) {
      const entry: IndexedFingerprint = {
        keyHash,
        normalizedSha256: sha,
        simhash64: simhash,
        targetCid: cidKey,
        receivedAt: input.receivedAt,
        receivedAtMs,
        ...(input.claimedCreatedAt !== undefined ? { claimedCreatedAt: input.claimedCreatedAt } : {}),
        expiresAt: new Date(entryExpiresAtMs).toISOString(),
        expiresAtMs: entryExpiresAtMs,
      };
      try {
        index.upsertFingerprint(entry);
        index.recordKeyObservation(keyHash, receivedAtMs);
        indexGauge?.set({ module: SPAM_MODULE }, index.size());
      } catch {
        degraded = true;
        recordFallbackExact(entry, receivedAtMs);
      }
    }

    const outcome = degraded ? 'degraded' : pure.score >= 50 ? 'detected' : 'clean';
    evalCounter?.inc({ module: SPAM_MODULE, outcome: `${input.mode}:${outcome}` });
    scoreHist?.observe({ outcome }, pure.score);

    // Emit moderation.spam.detected ONLY when score >= 50 in relay_intake or vault_filter, NEVER in author_presign.
    if (writeAllowed && input.mode !== 'author_presign' && pure.score >= 50) {
      const payload = spamDetectedPayloadSchema.parse(clean({
        subjectKey: input.subjectKey,
        mode: input.mode,
        targetType: input.targetType,
        targetId: input.targetId,
        targetCid: input.targetCid,
        score: pure.score,
        heuristics: pure.heuristics.map((h) => h.name),
        throttle,
        rulesVersion,
        degraded,
      }));
      emitNotice({ payload, event: payload }, input.targetCid, keyHash, entryExpiresAtMs);
    }

    return ok({ ...result, degraded });
  }

  return {
    evaluate,
    commitEvaluated,
    thresholds,
    rulesVersion,
    index,
    storeSalt,
    keyHashOf,
  };
}

// ---------------------------------------------------------------------------------------------- transactional store helpers

export interface SpamTxContext {
  readonly tx: WriteScope;
  readonly emit: Emit;
  readonly clock: Clock;
  readonly ids: IdGen;
}

/**
 * Evaluates and commits derived index rows + moderation.spam.detected in ONE store transaction (PS-097-06.R02).
 * If any step throws before transaction commit, both index rows and outbox events roll back together.
 */
export interface SpamCommitPostHooks {
  readonly beforeEmit?: () => void;
  readonly onPostCommit?: (apply: () => void) => void;
}

/**
 * Evaluates and commits derived index rows + moderation.spam.detected in ONE store transaction (PS-097-06.R02).
 * Never mutates the in-memory SpamIndex or fires onDetected before commit; callers run the post-commit
 * hook provided via hooks.onPostCommit only after the surrounding transaction commits.
 */
export function evaluateAndCommitSpam(
  ctx: SpamTxContext,
  evaluator: SpamEvaluator,
  input: SpamEvaluateInput,
  hooks?: SpamCommitPostHooks,
): Result<SpamEvaluateOutput, AppError> {
  if (input.mode === 'author_presign') {
    return evaluator.evaluate(input, { dryRun: true });
  }
  const parsed = spamEvaluateInputSchema.safeParse(input);
  if (!parsed.success) return err(appError('VALIDATION_FAILED'));

  const prep = prepareTextForSpam(input.text);
  if (!prep.ok) return prep;

  const keyHash = evaluator.keyHashOf(input.subjectKey);
  const { canon, isAscii } = prep.value;
  const sha = normalizedSha256(canon, true);
  const simhash = computeSimhash64FromCanon(canon, isAscii);
  const receivedAtMs = Date.parse(input.receivedAt);

  // Dedupe by targetCid if already persisted in repo.
  const cid = input.targetCid ?? `${keyHash}:${sha}:${receivedAtMs}`;
  const existing = ctx.tx.repo(spamFingerprintRepo).query({ where: { cid }, limit: 1 });
  if (!existing.ok) return existing;
  const alreadyIndexed = existing.value.items.length > 0;

  const obsRepo = ctx.tx.repo(spamKeyObsRepo);
  const existingObs = obsRepo.query({ where: { keyHash }, limit: 1 });
  if (!existingObs.ok) return existingObs;
  const dbFirstSeenMs = existingObs.value.items[0] ? Date.parse(existingObs.value.items[0].data.firstSeenAt) : undefined;

  const evalRes = evaluator.evaluate(input, {
    dryRun: true,
    ...(dbFirstSeenMs !== undefined ? { firstSeenAtMsOverride: dbFirstSeenMs } : {}),
  });
  if (!evalRes.ok) return evalRes;

  let committedEntry: IndexedFingerprint | undefined;
  let detectedNotice: SpamDetectedNotice | undefined;

  if (!alreadyIndexed) {
    const expiresAtMs = receivedAtMs + RET_SHORT_DAYS * DAY_MS;
    const expiresAt = new Date(expiresAtMs).toISOString();
    const fpData = spamFingerprintSchema.parse(clean({
      keyHash,
      normalizedSha256: sha,
      simhash64: simhash,
      targetCid: cid,
      receivedAt: input.receivedAt,
      claimedCreatedAt: input.claimedCreatedAt,
      expiresAt,
    }));
    const putFp = ctx.tx.repo(spamFingerprintRepo).put(ctx.ids.next(), fpData, { expectedRevision: 0 });
    if (!putFp.ok) return putFp;

    if (existingObs.value.items[0]) {
      const rec = existingObs.value.items[0];
      const putObs = obsRepo.put(rec.id, { ...rec.data, lastSeenAt: input.receivedAt, expiresAt }, { expectedRevision: rec.revision });
      if (!putObs.ok) return putObs;
    } else {
      const putObs = obsRepo.put(ctx.ids.next(), { keyHash, firstSeenAt: input.receivedAt, lastSeenAt: input.receivedAt, expiresAt }, { expectedRevision: 0 });
      if (!putObs.ok) return putObs;
    }

    committedEntry = {
      keyHash,
      normalizedSha256: sha,
      simhash64: simhash,
      targetCid: cid,
      receivedAt: input.receivedAt,
      receivedAtMs,
      ...(input.claimedCreatedAt !== undefined ? { claimedCreatedAt: input.claimedCreatedAt } : {}),
      expiresAt,
      expiresAtMs,
    };
  }

  hooks?.beforeEmit?.();

  if (!alreadyIndexed && evalRes.value.score >= 50) {
    const payload = spamDetectedPayloadSchema.parse(clean({
      subjectKey: input.subjectKey,
      mode: input.mode,
      targetType: input.targetType,
      targetId: input.targetId,
      targetCid: input.targetCid,
      score: evalRes.value.score,
      heuristics: evalRes.value.heuristics.map((h) => h.name),
      throttle: evalRes.value.throttle,
      rulesVersion: evalRes.value.rulesVersion,
      degraded: evalRes.value.degraded,
    }));
    ctx.emit(spamDetectedEvent, {
      aggregate: { type: 'spam_evaluation', id: cid },
      revision: 1,
      payload,
    });
    detectedNotice = { payload, event: payload };
  }

  if (hooks?.onPostCommit && committedEntry) {
    const entry = committedEntry;
    const notice = detectedNotice;
    hooks.onPostCommit(() => {
      evaluator.commitEvaluated({
        entry,
        keyHash,
        receivedAtMs,
        ...(notice ? { detectedNotice: notice, targetCid: input.targetCid } : {}),
      });
    });
  }

  return evalRes;
}

/** Hourly sweep removing expired derived fingerprint and key-observation records (30 days retention). */
export function purgeExpiredSpamRecords(tx: WriteScope, nowMs: number): Result<{ purgedFingerprints: number; purgedKeyObs: number }, AppError> {
  const nowIso = new Date(nowMs).toISOString();
  let purgedFingerprints = 0;
  let purgedKeyObs = 0;
  const fpRepo = tx.repo(spamFingerprintRepo);
  for (;;) {
    const page = fpRepo.query({ where: { expiry: { lte: nowIso } }, orderBy: 'expiry', limit: 500 });
    if (!page.ok) return page;
    if (page.value.items.length === 0) break;
    for (const r of page.value.items) {
      const rm = fpRepo.remove(r.id, { expectedRevision: r.revision });
      if (!rm.ok) return rm;
      purgedFingerprints += 1;
    }
  }
  const obsRepo = tx.repo(spamKeyObsRepo);
  for (;;) {
    const page = obsRepo.query({ where: { expiry: { lte: nowIso } }, orderBy: 'expiry', limit: 500 });
    if (!page.ok) return page;
    if (page.value.items.length === 0) break;
    for (const r of page.value.items) {
      const rm = obsRepo.remove(r.id, { expectedRevision: r.revision });
      if (!rm.ok) return rm;
      purgedKeyObs += 1;
    }
  }
  return ok({ purgedFingerprints, purgedKeyObs });
}

/** Rebuilds the in-memory SpamIndex from persisted repo records after index loss or backup restore. */
export function rebuildSpamIndexFromStore(tx: ReadScope, index: SpamIndex): Result<{ entries: number; observations: number }, AppError> {
  const fps: IndexedFingerprint[] = [];
  let cursor: string | undefined;
  do {
    const page = tx.repo(spamFingerprintRepo).query({ limit: 500, ...(cursor ? { cursor } : {}) });
    if (!page.ok) return page;
    for (const r of page.value.items) {
      fps.push({
        keyHash: r.data.keyHash,
        normalizedSha256: r.data.normalizedSha256,
        simhash64: r.data.simhash64,
        targetCid: r.data.targetCid,
        receivedAt: r.data.receivedAt,
        receivedAtMs: Date.parse(r.data.receivedAt),
        ...(r.data.claimedCreatedAt ? { claimedCreatedAt: r.data.claimedCreatedAt } : {}),
        expiresAt: r.data.expiresAt,
        expiresAtMs: Date.parse(r.data.expiresAt),
      });
    }
    cursor = page.value.nextCursor;
  } while (cursor);

  const obs: IndexedKeyObservation[] = [];
  let obsCursor: string | undefined;
  do {
    const page = tx.repo(spamKeyObsRepo).query({ limit: 500, ...(obsCursor ? { cursor: obsCursor } : {}) });
    if (!page.ok) return page;
    for (const r of page.value.items) {
      obs.push({
        keyHash: r.data.keyHash,
        firstSeenAt: r.data.firstSeenAt,
        firstSeenAtMs: Date.parse(r.data.firstSeenAt),
        lastSeenAt: r.data.lastSeenAt,
        lastSeenAtMs: Date.parse(r.data.lastSeenAt),
        expiresAtMs: Date.parse(r.data.expiresAt),
      });
    }
    obsCursor = page.value.nextCursor;
  } while (obsCursor);

  index.rebuild(fps, obs);
  return ok({ entries: fps.length, observations: obs.length });
}

// ---------------------------------------------------------------------------------------------- config export / import

export interface SpamRelayConfig {
  readonly rulesVersion: string;
  readonly thresholds: SpamThresholds;
}

export function exportSpamConfig(evaluator: Pick<SpamEvaluator, 'rulesVersion' | 'thresholds'>): SpamRelayConfig {
  return { rulesVersion: evaluator.rulesVersion, thresholds: { ...evaluator.thresholds } };
}

export function importSpamConfig(raw: unknown): Result<SpamRelayConfig, AppError> {
  const schema = z.strictObject({
    rulesVersion: z.string().min(1).max(40),
    thresholds: z.strictObject({
      duplicateWindowDays: z.number(),
      linkDensity: z.number(),
      velocityPer10Min: z.number(),
      newKeyWindowDays: z.number(),
    }),
  });
  const parsed = schema.safeParse(raw);
  if (!parsed.success) return err(appError('VALIDATION_FAILED'));
  const t = validateSpamThresholds(parsed.data.thresholds);
  if (!t.ok) return t;
  return ok({ rulesVersion: parsed.data.rulesVersion, thresholds: t.value });
}

/** Operator-only configuration update check (PS-097-05.R02). */
export function configureSpamThresholds(actor: Actor, raw: Partial<SpamThresholds>, opts: { readonly clamp?: boolean } = {}): Result<SpamThresholds, AppError> {
  if (actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
  const isOperator = actor.kind === 'operator' || actor.roles.includes('operator');
  if (!isOperator) return err(appError('FORBIDDEN'));
  return opts.clamp ? ok(clampSpamThresholds(raw)) : validateSpamThresholds(raw);
}

// ---------------------------------------------------------------------------------------------- bus definitions

export const SPAM_ROLES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'moderation.spam.evaluate': ['principal', 'operator', 'relay', 'system'],
});

export interface SpamDefinitionsOptions {
  readonly mode?: 'vault' | 'relay';
  readonly principalKey?: string;
  readonly evaluator?: SpamEvaluator;
  readonly storeSalt?: string;
  readonly keyedHash?: (salt: string, message: string) => string;
  readonly thresholds?: Partial<SpamThresholds>;
  readonly clampThresholds?: boolean;
  readonly shadowRules?: { readonly rulesVersion: string; readonly thresholds?: Partial<SpamThresholds> };
  readonly index?: SpamIndex;
  readonly onDetected?: (notice: SpamDetectedNotice) => void;
  /**
   * Optional post-commit scheduler. Subscribers never mutate the in-memory SpamIndex or invoke onDetected
   * synchronously before the surrounding transaction commits; when provided, this hook receives a callback
   * to run only after commit succeeds.
   */
  readonly onPostCommit?: (apply: () => void) => void;
  readonly isFoldEnabled?: () => boolean;
  readonly logger?: Logger;
  readonly metrics?: MetricsRegistry;
}

const actorIdOf = (a: { kind: string }): string | undefined => ('id' in a ? (a as { id: string }).id : undefined);
const actorRolesOf = (a: { kind: string; roles?: readonly string[] }): readonly string[] => a.roles ?? [];

export function spamDefinitions(options: SpamDefinitionsOptions = {}) {
  const storeMode = options.mode ?? 'vault';
  const evaluator = options.evaluator ?? createSpamEvaluator({
    ...(options.storeSalt !== undefined ? { storeSalt: options.storeSalt } : {}),
    ...(options.keyedHash !== undefined ? { keyedHash: options.keyedHash } : {}),
    ...(options.thresholds !== undefined ? { thresholds: options.thresholds } : {}),
    ...(options.clampThresholds !== undefined ? { clampThresholds: options.clampThresholds } : {}),
    ...(options.shadowRules !== undefined ? { shadowRules: options.shadowRules } : {}),
    ...(options.index !== undefined ? { index: options.index } : {}),
    ...(options.onDetected !== undefined ? { onDetected: options.onDetected } : {}),
    ...(options.logger !== undefined ? { logger: options.logger } : {}),
    ...(options.metrics !== undefined ? { metrics: options.metrics } : {}),
  });

  function deferPostCommits(postCommits: readonly (() => void)[]): void {
    if (postCommits.length === 0 || !options.onPostCommit) return;
    options.onPostCommit(() => {
      for (const fn of postCommits) fn();
    });
  }

  /** In-process SpamEvaluator query (N19); surface 'vault' guarantees it is never routable over HTTP. */
  const evaluate = defineQuery({
    name: 'moderation.spam.evaluate',
    module: SPAM_MODULE,
    capability: 'moderation.spam.evaluate',
    surface: 'vault',
    input: spamEvaluateInputSchema,
    handler(ctx, input) {
      const actorId = actorIdOf(ctx.actor);
      const roles = actorRolesOf(ctx.actor);
      if (input.mode === 'author_presign') {
        if (storeMode !== 'vault' || options.principalKey === undefined || actorId !== options.principalKey || input.subjectKey !== options.principalKey) {
          return err(appError('FORBIDDEN'));
        }
        // Author pre-sign reads local publication fingerprint history only; writes nothing and emits nothing.
        const page = ctx.tx.repo(spamFingerprintRepo).query({ where: { keyHash: evaluator.keyHashOf(input.subjectKey) }, limit: 500 });
        const prior: SnapshotFingerprint[] = page.ok
          ? page.value.items.map((r) => ({
              keyHash: r.data.keyHash,
              normalizedSha256: r.data.normalizedSha256,
              simhash64: r.data.simhash64,
              targetCid: r.data.targetCid,
              receivedAtMs: Date.parse(r.data.receivedAt),
            }))
          : [];
        return evaluator.evaluate(input, {
          dryRun: true,
          priorOverride: prior,
          ...(page.ok ? {} : { degradedOverride: true }),
        });
      }
      if (input.mode === 'vault_filter') {
        if (storeMode !== 'vault' || options.principalKey === undefined || actorId !== options.principalKey) {
          return err(appError('FORBIDDEN'));
        }
        return evaluator.evaluate(input);
      }
      // relay_intake
      const allowedRelayCaller = storeMode === 'relay' && (
        ctx.actor.kind === 'operator' || ctx.actor.kind === 'relay' || ctx.actor.kind === 'system'
        || roles.includes('operator') || roles.includes('relay')
      );
      if (!allowedRelayCaller) return err(appError('FORBIDDEN'));
      return evaluator.evaluate(input);
    },
  });

  function upsertKeyObs(ctx: ConsumerContext, did: string, postCommits: (() => void)[]): Result<void, AppError> {
    if (!subjectKeySchema.safeParse(did).success) return ok(undefined);
    const keyHash = evaluator.keyHashOf(did);
    const nowIso = ctx.clock.iso();
    const nowMs = ctx.clock.now();
    const expiresAt = new Date(nowMs + RET_SHORT_DAYS * DAY_MS).toISOString();
    const repo = ctx.tx.repo(spamKeyObsRepo);
    const found = repo.query({ where: { keyHash }, limit: 1 });
    if (!found.ok) return found;
    if (found.value.items[0]) {
      const rec = found.value.items[0];
      const updated = repo.put(rec.id, { ...rec.data, lastSeenAt: nowIso, expiresAt }, { expectedRevision: rec.revision });
      if (!updated.ok) return updated;
    } else {
      const created = repo.put(ctx.ids.next(), { keyHash, firstSeenAt: nowIso, lastSeenAt: nowIso, expiresAt }, { expectedRevision: 0 });
      if (!created.ok) return created;
    }
    postCommits.push(() => { evaluator.index.recordKeyObservation(keyHash, nowMs); });
    return ok(undefined);
  }

  const onSessionStarted = defineSubscriber({
    name: 'moderation.spam_session_started',
    module: SPAM_MODULE,
    events: [identitySessionStartedView],
    handler(ctx, env) {
      if (storeMode !== 'relay') return ok(undefined);
      if (env.payload.kind !== undefined && env.payload.kind !== 'relay_token') return ok(undefined);
      const postCommits: (() => void)[] = [];
      const res = upsertKeyObs(ctx, env.payload.did, postCommits);
      if (!res.ok) return res;
      deferPostCommits(postCommits);
      return ok(undefined);
    },
  });

  const onRecordAccepted = defineSubscriber({
    name: 'moderation.spam_record_accepted',
    module: SPAM_MODULE,
    events: [federationRecordAcceptedView],
    handler(ctx, env) {
      const authorKey = env.payload.authorKey ?? env.payload.author ?? env.payload.did;
      if (!authorKey || !subjectKeySchema.safeParse(authorKey).success) return ok(undefined);
      const postCommits: (() => void)[] = [];
      const obsRes = upsertKeyObs(ctx, authorKey, postCommits);
      if (!obsRes.ok) return obsRes;

      if (storeMode === 'vault' && options.principalKey && authorKey !== options.principalKey && options.isFoldEnabled?.()) {
        const targetType = env.payload.targetType ?? env.payload.type ?? 'listing';
        if (targetType === 'listing' || targetType === 'classrup.bazaar.listing/v1') {
          const text = env.payload.text ?? (typeof env.payload.payload?.['description'] === 'string' ? `${String(env.payload.payload['title'] ?? '')} ${env.payload.payload['description']}`.trim() : '');
          const targetCid = env.payload.targetCid ?? env.payload.cid;
          const evRes = evaluateAndCommitSpam(
            { tx: ctx.tx, emit: ctx.emit, clock: ctx.clock, ids: ctx.ids },
            evaluator,
            {
              mode: 'vault_filter',
              subjectKey: authorKey,
              targetType: 'listing',
              ...(env.payload.targetId ? { targetId: env.payload.targetId } : {}),
              ...(targetCid ? { targetCid } : {}),
              text,
              ...(env.payload.links ? { links: env.payload.links } : {}),
              receivedAt: ctx.clock.iso(),
              ...(env.payload.claimedCreatedAt ? { claimedCreatedAt: env.payload.claimedCreatedAt } : {}),
            },
            { onPostCommit: (fn) => postCommits.push(fn) },
          );
          if (!evRes.ok) return evRes;
          if (evRes.value.score >= 50) {
            const foldRepo = ctx.tx.repo(spamFoldedRepo);
            let alreadyFolded = false;
            if (targetCid) {
              const dup = foldRepo.query({ where: { ownerCid: `${options.principalKey}${sep}${targetCid}` }, limit: 1 });
              if (!dup.ok) return dup;
              alreadyFolded = dup.value.items.length > 0;
            } else if (env.payload.targetId) {
              const dup = foldRepo.query({ where: { owner: options.principalKey }, limit: 200 });
              if (!dup.ok) return dup;
              alreadyFolded = dup.value.items.some((r) => r.data.targetId === env.payload.targetId);
            }
            if (!alreadyFolded) {
              const putFold = foldRepo.put(ctx.ids.next(), clean({
                ownerKey: options.principalKey,
                targetType: 'listing',
                targetId: env.payload.targetId,
                targetCid,
                score: evRes.value.score,
                heuristics: evRes.value.heuristics.map((h) => h.name),
                rulesVersion: evRes.value.rulesVersion,
                foldedAt: ctx.clock.iso(),
              }), { expectedRevision: 0 });
              if (!putFold.ok) return putFold;
            }
          }
        }
      }
      deferPostCommits(postCommits);
      return ok(undefined);
    },
  });

  /** Reads folded items scoped strictly to the requesting vault principal (PS-097-05.R03). */
  function readOwnFolded(tx: ReadScope, actor: Actor): Result<readonly SpamFoldedRecord[], AppError> {
    if (storeMode !== 'vault' || actor.kind === 'anonymous' || actor.id !== options.principalKey) {
      return err(appError('FORBIDDEN'));
    }
    const page = tx.repo(spamFoldedRepo).query({ where: { owner: actor.id }, limit: 200 });
    return page.ok ? ok(page.value.items.map((r) => r.data)) : page;
  }

  return {
    evaluate,
    onSessionStarted,
    onRecordAccepted,
    evaluator,
    readOwnFolded,
    all: [evaluate, onSessionStarted, onRecordAccepted] as const,
  };
}
