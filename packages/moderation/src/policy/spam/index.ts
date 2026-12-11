// F12.S02.M02 (PS-097) Spam detection. Deterministic fixed-version heuristics exposed as the
// in-process query moderation.spam.evaluate (N19) and SpamEvaluator port across author_presign,
// relay_intake, and vault_filter modes. Never causes automatic bans; only short <= 1h velocity throttles on relay_intake.
import {
  appError, defineEvent, defineQuery, defineRepo, defineSubscriber, err, ok, timestamp, z,
  type Actor, type AppError, type Clock, type ConsumerContext, type Emit, type IdGen, type Logger, type MetricsRegistry,
  type ReadScope, type Result, type WriteScope,
} from '@classrup/kernel';
import {
  DEFAULT_THRESHOLDS, RULES_VERSION, SHADOW_RULES_VERSION, clampSpamThresholds, computeLinkDensity, computeSimhash64,
  detectRepetitionRatio, evaluatePureHeuristics, hmacSha256Hex, normalizeTextNfkc, normalizedSha256,
  validateSpamThresholds, type HeuristicMatch, type SnapshotFingerprint, type SpamThresholds,
} from './heuristics.ts';

export {
  DEFAULT_THRESHOLDS, RULES_VERSION, SHADOW_RULES_VERSION, SIMHASH_MAX_DISTANCE, THRESHOLD_BOUNDS,
  canonicalizeForHash, clampSpamThresholds, computeLinkDensity, computeSimhash64, detectRepetitionRatio,
  evaluatePureHeuristics, hammingDistance64, hmacSha256Hex, normalizeTextNfkc, normalizedSha256, sha256HexSync,
  validateSpamThresholds, type HeuristicMatch, type PureEvalInput, type PureEvalOutput, type SnapshotFingerprint, type SpamThresholds,
} from './heuristics.ts';

export const SPAM_MODULE = 'F12.S02.M02';
const DAY_MS = 86_400_000;
const RET_SHORT_DAYS = 30;
const MAX_THROTTLE_MS = 3_600_000;
const HEX64 = /^[0-9a-f]{64}$/;
const HEX16 = /^[0-9a-f]{16}$/;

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

export interface SpamIndex {
  getFingerprints(sinceMs: number): readonly IndexedFingerprint[];
  upsertFingerprint(entry: IndexedFingerprint): void;
  hasTargetCid(targetCid: string): boolean;
  getKeyObservation(keyHash: string): IndexedKeyObservation | undefined;
  recordKeyObservation(keyHash: string, observedAtMs: number): IndexedKeyObservation;
  markEventEmitted(targetCid: string, rulesVersion: string): boolean;
  hasEventEmitted(targetCid: string, rulesVersion: string): boolean;
  purgeExpired(nowMs: number): number;
  clear(): void;
  rebuild(entries: readonly IndexedFingerprint[], observations?: readonly IndexedKeyObservation[]): void;
  isDegraded(): boolean;
  setDegraded(degraded: boolean): void;
  size(): number;
  observationsCount(): number;
}

export function createMemorySpamIndex(): SpamIndex {
  const byCid = new Map<string, IndexedFingerprint>();
  const keyObs = new Map<string, IndexedKeyObservation>();
  const emitted = new Set<string>();
  let degraded = false;

  return {
    getFingerprints(sinceMs) {
      const out: IndexedFingerprint[] = [];
      for (const fp of byCid.values()) {
        if (fp.receivedAtMs >= sinceMs && fp.expiresAtMs > sinceMs) out.push(fp);
      }
      return out;
    },
    upsertFingerprint(entry) {
      if (byCid.has(entry.targetCid)) return;
      byCid.set(entry.targetCid, entry);
    },
    hasTargetCid: (cid) => byCid.has(cid),
    getKeyObservation: (keyHash) => keyObs.get(keyHash),
    recordKeyObservation(keyHash, observedAtMs) {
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
    markEventEmitted(targetCid, rulesVersion) {
      const k = `${targetCid}\u0001${rulesVersion}`;
      if (emitted.has(k)) return false;
      emitted.add(k);
      return true;
    },
    hasEventEmitted: (targetCid, rulesVersion) => emitted.has(`${targetCid}\u0001${rulesVersion}`),
    purgeExpired(nowMs) {
      let removed = 0;
      for (const [cid, fp] of [...byCid.entries()]) {
        if (fp.expiresAtMs <= nowMs) { byCid.delete(cid); removed += 1; }
      }
      for (const [kh, obs] of [...keyObs.entries()]) {
        if (obs.expiresAtMs <= nowMs) { keyObs.delete(kh); removed += 1; }
      }
      return removed;
    },
    clear() {
      byCid.clear();
      keyObs.clear();
      emitted.clear();
    },
    rebuild(entries, observations = []) {
      byCid.clear();
      for (const e of entries) byCid.set(e.targetCid, e);
      for (const o of observations) keyObs.set(o.keyHash, o);
      degraded = false;
    },
    isDegraded: () => degraded,
    setDegraded(v) { degraded = v; },
    size: () => byCid.size,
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

export interface SpamEvaluator {
  evaluate(input: SpamEvaluateInput, opts?: { readonly dryRun?: boolean; readonly priorOverride?: readonly SnapshotFingerprint[] }): Result<SpamEvaluateOutput, AppError>;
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
  const fallbackExact = new Map<string, IndexedFingerprint>();

  const evalCounter = options.metrics?.counter({ name: 'classrup_moderation_spam_evaluations_total', help: 'Spam evaluations by outcome.', labels: ['module', 'outcome'] });
  const scoreHist = options.metrics?.histogram({ name: 'classrup_moderation_spam_score_points', help: 'Distribution of spam scores (0..100).', labels: ['outcome'], buckets: [0, 10, 25, 49, 50, 75, 100] });
  const indexGauge = options.metrics?.gauge({ name: 'classrup_moderation_spam_index_entries', help: 'Entries in derived spam fingerprint index.', labels: ['module'] });
  const shadowCounter = options.metrics?.counter({ name: 'classrup_moderation_spam_shadow_total', help: 'Shadow ruleset comparison evaluations.', labels: ['module', 'outcome'] });

  const keyHashOf = (subjectKey: string): string => {
    const h = hashFn(storeSalt, subjectKey);
    if (!HEX64.test(h)) throw new Error('keyedHash must return 64 lowercase hex characters');
    return h;
  };

  function evaluate(rawInput: SpamEvaluateInput, opts: { readonly dryRun?: boolean; readonly priorOverride?: readonly SnapshotFingerprint[] } = {}): Result<SpamEvaluateOutput, AppError> {
    const parsed = spamEvaluateInputSchema.safeParse(rawInput);
    if (!parsed.success) return err(appError('VALIDATION_FAILED'));
    const input = parsed.data;

    // V01: NFKC normalize and reject > 20,000 code points without truncation.
    const norm = normalizeTextNfkc(input.text);
    if (!norm.ok) return norm;

    const receivedAtMs = Date.parse(input.receivedAt);
    const claimedCreatedAtMs = input.claimedCreatedAt !== undefined ? Date.parse(input.claimedCreatedAt) : undefined;
    const keyHash = keyHashOf(input.subjectKey);
    const sha = normalizedSha256(norm.value.nfkc);
    const simhash = computeSimhash64(norm.value.nfkc);
    const linkDensity = computeLinkDensity(norm.value.nfkc, norm.value.codePoints, input.links ?? []);
    const repetitionRatio = detectRepetitionRatio(norm.value.nfkc);

    let degraded = false;
    let prior: SnapshotFingerprint[] = [];
    let firstSeenAtMs: number | undefined;
    const windowMs = thresholds.duplicateWindowDays * DAY_MS;

    if (opts.priorOverride !== undefined) {
      prior = [...opts.priorOverride];
    } else {
      try {
        degraded = index.isDegraded();
        const rows = index.getFingerprints(receivedAtMs - windowMs);
        prior = rows.map((r) => ({ keyHash: r.keyHash, normalizedSha256: r.normalizedSha256, simhash64: r.simhash64, targetCid: r.targetCid, receivedAtMs: r.receivedAtMs }));
        const obs = index.getKeyObservation(keyHash);
        firstSeenAtMs = obs?.firstSeenAtMs;
        // Fallback exact-hash entries if index recovered or mixed.
        if (degraded && fallbackExact.size > 0) {
          for (const f of fallbackExact.values()) {
            prior.push({ keyHash: f.keyHash, normalizedSha256: f.normalizedSha256, simhash64: f.simhash64, targetCid: f.targetCid, receivedAtMs: f.receivedAtMs });
          }
        }
      } catch {
        degraded = true;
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
    if (writeAllowed) {
      const entry: IndexedFingerprint = {
        keyHash,
        normalizedSha256: sha,
        simhash64: simhash,
        targetCid: cidKey,
        receivedAt: input.receivedAt,
        receivedAtMs,
        ...(input.claimedCreatedAt !== undefined ? { claimedCreatedAt: input.claimedCreatedAt } : {}),
        expiresAt: new Date(receivedAtMs + RET_SHORT_DAYS * DAY_MS).toISOString(),
        expiresAtMs: receivedAtMs + RET_SHORT_DAYS * DAY_MS,
      };
      try {
        index.upsertFingerprint(entry);
        index.recordKeyObservation(keyHash, receivedAtMs);
        indexGauge?.set({ module: SPAM_MODULE }, index.size());
      } catch {
        degraded = true;
        fallbackExact.set(entry.targetCid, entry);
      }
    }

    const outcome = degraded ? 'degraded' : pure.score >= 50 ? 'detected' : 'clean';
    evalCounter?.inc({ module: SPAM_MODULE, outcome: `${input.mode}:${outcome}` });
    scoreHist?.observe({ outcome }, pure.score);

    // Emit moderation.spam.detected ONLY when score >= 50 in relay_intake or vault_filter, NEVER in author_presign.
    if (writeAllowed && input.mode !== 'author_presign' && pure.score >= 50) {
      let shouldEmit = true;
      if (input.targetCid !== undefined) {
        try {
          shouldEmit = index.markEventEmitted(input.targetCid, rulesVersion);
        } catch {
          shouldEmit = true;
        }
      }
      if (shouldEmit) {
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
        try {
          options.logger?.info('spam.detected', {
            targetCid: input.targetCid,
            score: pure.score,
            heuristics: payload.heuristics,
            keyHash,
          });
        } catch { /* logging is best effort */ }
        options.onDetected?.({ payload, event: payload });
      }
    }

    return ok({ ...result, degraded });
  }

  return {
    evaluate,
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
export function evaluateAndCommitSpam(
  ctx: SpamTxContext,
  evaluator: SpamEvaluator,
  input: SpamEvaluateInput,
  hooks?: { readonly beforeEmit?: () => void },
): Result<SpamEvaluateOutput, AppError> {
  if (input.mode === 'author_presign') {
    return evaluator.evaluate(input, { dryRun: true });
  }
  const keyHash = evaluator.keyHashOf(input.subjectKey);
  const norm = normalizeTextNfkc(input.text);
  if (!norm.ok) return norm;
  const sha = normalizedSha256(norm.value.nfkc);
  const simhash = computeSimhash64(norm.value.nfkc);
  const receivedAtMs = Date.parse(input.receivedAt);

  // Dedupe by targetCid if already persisted in repo.
  const cid = input.targetCid ?? `${keyHash}:${sha}:${receivedAtMs}`;
  const existing = ctx.tx.repo(spamFingerprintRepo).query({ where: { cid }, limit: 1 });
  const alreadyIndexed = existing.ok && existing.value.items.length > 0;

  const evalRes = evaluator.evaluate(input, { dryRun: alreadyIndexed });
  if (!evalRes.ok) return evalRes;

  if (!alreadyIndexed) {
    const expiresAt = new Date(receivedAtMs + RET_SHORT_DAYS * DAY_MS).toISOString();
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

    const obsRepo = ctx.tx.repo(spamKeyObsRepo);
    const existingObs = obsRepo.query({ where: { keyHash }, limit: 1 });
    if (existingObs.ok && existingObs.value.items[0]) {
      const rec = existingObs.value.items[0];
      const putObs = obsRepo.put(rec.id, { ...rec.data, lastSeenAt: input.receivedAt, expiresAt }, { expectedRevision: rec.revision });
      if (!putObs.ok) return putObs;
    } else {
      const putObs = obsRepo.put(ctx.ids.next(), { keyHash, firstSeenAt: input.receivedAt, lastSeenAt: input.receivedAt, expiresAt }, { expectedRevision: 0 });
      if (!putObs.ok) return putObs;
    }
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
        return evaluator.evaluate(input, { dryRun: true, priorOverride: prior });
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

  function upsertKeyObs(ctx: ConsumerContext, did: string): Result<void, AppError> {
    if (!subjectKeySchema.safeParse(did).success) return ok(undefined);
    const keyHash = evaluator.keyHashOf(did);
    const nowIso = ctx.clock.iso();
    const nowMs = ctx.clock.now();
    const expiresAt = new Date(nowMs + RET_SHORT_DAYS * DAY_MS).toISOString();
    evaluator.index.recordKeyObservation(keyHash, nowMs);
    const repo = ctx.tx.repo(spamKeyObsRepo);
    const found = repo.query({ where: { keyHash }, limit: 1 });
    if (!found.ok) return found;
    if (found.value.items[0]) {
      const rec = found.value.items[0];
      const updated = repo.put(rec.id, { ...rec.data, lastSeenAt: nowIso, expiresAt }, { expectedRevision: rec.revision });
      return updated.ok ? ok(undefined) : updated;
    }
    const created = repo.put(ctx.ids.next(), { keyHash, firstSeenAt: nowIso, lastSeenAt: nowIso, expiresAt }, { expectedRevision: 0 });
    return created.ok ? ok(undefined) : created;
  }

  const onSessionStarted = defineSubscriber({
    name: 'moderation.spam_session_started',
    module: SPAM_MODULE,
    events: [identitySessionStartedView],
    handler(ctx, env) {
      if (storeMode !== 'relay') return ok(undefined);
      if (env.payload.kind !== undefined && env.payload.kind !== 'relay_token') return ok(undefined);
      return upsertKeyObs(ctx, env.payload.did);
    },
  });

  const onRecordAccepted = defineSubscriber({
    name: 'moderation.spam_record_accepted',
    module: SPAM_MODULE,
    events: [federationRecordAcceptedView],
    handler(ctx, env) {
      const authorKey = env.payload.authorKey ?? env.payload.author ?? env.payload.did;
      if (!authorKey || !subjectKeySchema.safeParse(authorKey).success) return ok(undefined);
      const obsRes = upsertKeyObs(ctx, authorKey);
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
          );
          if (!evRes.ok) return evRes;
          if (evRes.value.score >= 50) {
            const putFold = ctx.tx.repo(spamFoldedRepo).put(ctx.ids.next(), clean({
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
