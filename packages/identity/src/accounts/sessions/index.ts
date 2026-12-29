// F07.S01.M02 Vault unlock sessions (in-memory) and relay challenge-response access sessions.
import {
  appError,
  boundedString,
  codePointLength,
  decodableDid,
  defineCommand,
  defineEvent,
  defineQuery,
  defineRepo,
  err,
  ok,
  timestamp,
  uuidv7String,
  z,
  type Actor,
  type AppError,
  type CommandContext,
  type ReadScope,
  type Result,
  type StoredRecord,
  type WriteScope,
} from '@classrup/kernel';
import {
  decodeBase64url,
  ed25519VerifyStrict,
  encodeBase64url,
  sha256,
} from '@classrup/security';
import {
  verifyPortableDoc,
  type KeyStatusResult,
  type PortableIdentityEnvelope,
} from '../../profiles/portable/index.ts';

export const SESSIONS_MODULE = 'F07.S01.M02';
export const LOGIN_CHALLENGE_SCHEMA = 'classrup.identity.login_challenge/v1';
export const SESSION_SCHEMA = 'classrup.identity.session/v1';
export const LOGIN_CHALLENGE_PREFIX = 'classrup-login:v1';

export const CHALLENGE_TTL_MS = 120_000;
export const CHALLENGE_RETENTION_MS = 24 * 3_600_000;
export const MAX_CHALLENGES_PER_PAIR = 5;
export const MAX_CHALLENGES_PER_DID = 50;

export const RELAY_TOKEN_IDLE_MS = 7 * 86_400_000;
export const RELAY_TOKEN_ABSOLUTE_MS = 30 * 86_400_000;
export const ROTATION_GRACE_MS = 30_000;
export const LAST_SEEN_THROTTLE_MS = 5 * 60_000;
export const MAX_ACTIVE_RELAY_SESSIONS = 20;
export const MAX_REQUEST_SIGNER_KEYS = 20;
export const SESSION_ENDED_RETENTION_MS = 30 * 86_400_000;

export const MIN_VAULT_IDLE_MS = 60_000;
export const DEFAULT_VAULT_IDLE_MS = 15 * 60_000;
export const MAX_VAULT_IDLE_MS = 8 * 3_600_000;

export const DOC_REFRESH_AGE_MS = 3_600_000;
export const DOC_HARD_STALE_MS = 24 * 3_600_000;

export const START_FAIL_WINDOW_MS = 15 * 60_000;
export const MAX_START_FAILS_PER_PAIR = 10;
export const MAX_START_FAILS_PER_IP = 100;

export const VAULT_BACKOFF_THRESHOLD = 5;
export const VAULT_BACKOFF_BASE_MS = 1_000;
export const VAULT_BACKOFF_MAX_MS = 900_000;

export const SESSION_END_REASONS = [
  'locked',
  'principal_switch',
  'idle',
  'absolute',
  'user_revoked',
  'device_revoked',
  'recovery',
  'erased',
  'limit',
  'rotated',
  'passphrase_changed',
] as const;
export type SessionEndReason = (typeof SESSION_END_REASONS)[number];

const encoder = new TextEncoder();
const B64_32_RE = /^[A-Za-z0-9_-]{43}$/;
const B64_64_RE = /^[A-Za-z0-9_-]{86}$/;
const HEX_64_RE = /^[a-f0-9]{64}$/;

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

function digestHex(text: string): string {
  return bytesToHex(sha256(encoder.encode(text)));
}

function randomSecret32(fill?: (buf: Uint8Array) => void): string {
  const buf = new Uint8Array(32);
  if (fill) fill(buf);
  else crypto.getRandomValues(buf);
  return encodeBase64url(buf);
}

/** Exact domain-separated challenge message signed by the device key: classrup-login:v1:<relayId>:<nonce>. */
export function loginChallengeMessage(relayId: string, nonce: string): string {
  return `${LOGIN_CHALLENGE_PREFIX}:${relayId}:${nonce}`;
}

/** V10 passphrase strength rule: at least 12 Unicode code points OR at least 4 whitespace-separated words. */
export function isPassphraseStrongEnough(passphrase: string): boolean {
  if (typeof passphrase !== 'string') return false;
  if (codePointLength(passphrase) >= 12) return true;
  const words = passphrase.trim().split(/\s+/).filter(Boolean);
  return words.length >= 4;
}

/** V06 local vault unlock backoff: 1s, 2s, 4s, ... up to 900s after 5 failed attempts. */
export function createVaultUnlockBackoff(now: () => number = () => Date.now()) {
  let failures = 0;
  let blockedUntil = 0;
  return {
    check(): Result<void, AppError> {
      const remaining = blockedUntil - now();
      if (remaining > 0) return err(appError('RATE_LIMITED', { retryAfterMs: remaining }));
      return ok(undefined);
    },
    failed(): void {
      failures++;
      if (failures >= VAULT_BACKOFF_THRESHOLD) {
        const exp = failures - VAULT_BACKOFF_THRESHOLD;
        blockedUntil = now() + Math.min(VAULT_BACKOFF_MAX_MS, VAULT_BACKOFF_BASE_MS * 2 ** exp);
      }
    },
    succeeded(): void {
      failures = 0;
      blockedUntil = 0;
    },
    failureCount(): number {
      return failures;
    },
  };
}

// Repos (relay persistent state; vault_unlock sessions live ONLY in memory)
export const loginChallengeRecordSchema = z.strictObject({
  did: decodableDid(),
  relayId: z.string().min(1).max(255),
  nonceHash: z.string().regex(HEX_64_RE),
  status: z.enum(['issued', 'consumed', 'expired', 'evicted']),
  ipPrefix: z.string().min(1).max(64),
  expiresAt: timestamp(),
  consumedAt: timestamp().optional(),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type LoginChallengeData = z.output<typeof loginChallengeRecordSchema>;

export const loginChallengeRepo = defineRepo({
  type: 'identity.login_challenge',
  schema: loginChallengeRecordSchema,
  indexes: {
    did: d => d.did,
    didPrefix: d => `${d.did}|${d.ipPrefix}`,
    nonceHash: d => d.nonceHash,
    status: d => d.status,
  },
});

export const sessionRecordSchema = z.strictObject({
  kind: z.literal('relay_token'),
  did: decodableDid(),
  deviceKeyPublic: z.string().regex(B64_32_RE),
  relayId: z.string().min(1).max(255),
  tokenHash: z.string().regex(HEX_64_RE),
  sessionChainId: uuidv7String(),
  startedAt: timestamp(),
  lastSeenAt: timestamp(),
  idleExpiresAt: timestamp(),
  absoluteExpiresAt: timestamp(),
  graceUntil: timestamp().optional(),
  successorSessionId: uuidv7String().optional(),
  uaLabel: boundedString({ min: 1, max: 80 }).optional(),
  ipPrefix: z.string().min(1).max(64).optional(),
  status: z.enum(['active', 'rotating', 'revoked', 'expired']),
  endReason: z.enum(SESSION_END_REASONS).optional(),
  requestSignerKeys: z.array(z.string().regex(B64_32_RE)).max(MAX_REQUEST_SIGNER_KEYS).optional(),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type RelaySessionData = z.output<typeof sessionRecordSchema>;

export const sessionRepo = defineRepo({
  type: 'identity.session',
  schema: sessionRecordSchema,
  indexes: {
    tokenHash: d => d.tokenHash,
    did: d => d.did,
    deviceKey: d => `${d.did}|${d.deviceKeyPublic}`,
    status: d => d.status,
  },
});

// Events
export const sessionStartedEvent = defineEvent(
  'identity.session.started',
  1,
  'P3',
  z.strictObject({
    sessionId: uuidv7String(),
    kind: z.enum(['vault_unlock', 'relay_token']),
    did: decodableDid(),
    relayId: z.string().min(1).max(255).optional(),
    startedAt: timestamp(),
  }),
);

export const sessionRevokedEvent = defineEvent(
  'identity.session.revoked',
  1,
  'P3',
  z.strictObject({
    sessionId: uuidv7String(),
    kind: z.enum(['vault_unlock', 'relay_token']),
    did: decodableDid(),
    reason: z.enum(SESSION_END_REASONS),
  }),
);

export interface ClearUserCachesMessage {
  readonly type: 'CLEAR_USER_CACHES';
  readonly reason: 'lock' | 'principal_switch';
  readonly partition: string;
}

export interface VaultKeystorePort {
  unlock(credentials: { readonly passphrase?: string; readonly platformKeyHandle?: string }): Promise<
    Result<{ readonly did: string; readonly deviceKeyPublic: string; readonly vaultKey: Uint8Array; readonly partition?: string }, AppError>
  > | Result<{ readonly did: string; readonly deviceKeyPublic: string; readonly vaultKey: Uint8Array; readonly partition?: string }, AppError>;
  changePassphrase(
    currentPassphrase: string,
    newPassphrase: string,
  ): Promise<Result<{ readonly rewrappedKeyCount: number; readonly lockedOtherSessions?: number }, AppError>>
    | Result<{ readonly rewrappedKeyCount: number; readonly lockedOtherSessions?: number }, AppError>;
}

export interface SessionDocumentPort {
  /** Returns cached/stored key status and the age in ms of the stored document (if any). */
  getKeyStatus(did: string, deviceKeyPublic: string, nowIso: string): Promise<{
    readonly status: KeyStatusResult | undefined;
    readonly docVerifiedAtMs?: number;
  }> | {
    readonly status: KeyStatusResult | undefined;
    readonly docVerifiedAtMs?: number;
  };
  /** Stores a verified inline document on first login. */
  storeInlineDocument?(doc: PortableIdentityEnvelope, receivedAt: string): Promise<Result<void, AppError>> | Result<void, AppError>;
  /** Attempts to refresh a cached document older than 1 hour from its listed relays. */
  refreshDocument?(did: string, nowIso: string): Promise<Result<void, AppError>> | Result<void, AppError>;
}

export interface InMemoryVaultSession {
  readonly sessionId: string;
  readonly did: string;
  readonly deviceKeyPublic: string;
  readonly partition: string;
  readonly startedAt: string;
  readonly startedMonoMs: number;
  lastActivityMonoMs: number;
  lastSeenAt: string;
  hiddenSinceMonoMs?: number;
  readonly idleTimeoutMs: number;
  idleExpiresAt: string;
  status: 'active' | 'revoked' | 'expired';
  endReason?: SessionEndReason;
  vaultKey?: Uint8Array;
  readonly relayTokens: Map<string, { readonly relayId: string; readonly sessionId: string; readonly deviceKeyPublic: string; token: string; readonly startedAt: string; lastSeenAt: string }>;
}

export interface SessionOptions {
  readonly relayId?: string;
  readonly vaultKeystore?: VaultKeystorePort;
  readonly documentPort?: SessionDocumentPort;
  /** Monotonic millisecond clock for vault idle/hidden auto-lock (independent of wall clock). */
  readonly monotonicNow?: () => number;
  /** Optional random filler for deterministic tests. */
  readonly randomFill?: (buf: Uint8Array) => void;
  /** Callback to send CLEAR_USER_CACHES to F15.S01.M02 service worker on lock / principal_switch. */
  readonly onClearUserCaches?: (msg: ClearUserCachesMessage) => void;
  /** Optional predicate restricting in-process linked_keys query (default: allow non-anonymous in-process callers). */
  readonly allowLinkageRead?: (actor: Actor) => boolean;
  /** Optional resolver of caller network /24 or /48 prefix for relay challenge caps and rate limits. */
  readonly callerIpPrefix?: () => string;
  /** Optional resolver of active relay session id for rotate/revoke when omitted from input. */
  readonly currentRelaySessionId?: () => string | undefined;
}

function listAll<T>(
  repo: { query(q?: { readonly limit?: number; readonly cursor?: string }): Result<{ readonly items: readonly StoredRecord<T>[]; readonly nextCursor?: string }, AppError> },
): StoredRecord<T>[] {
  const out: StoredRecord<T>[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = repo.query({ limit: 500, ...(cursor ? { cursor } : {}) });
    if (!page.ok) break;
    out.push(...page.value.items);
    if (!page.value.nextCursor) break;
    cursor = page.value.nextCursor;
  }
  return out;
}

/** Verifies an opaque relay token against stored token hashes (active or within 30s rotation grace). */
export function verifyRelaySessionToken(
  tx: WriteScope,
  rawToken: string,
  nowMs: number,
): Result<{ readonly sessionId: string; readonly did: string; readonly deviceKeyPublic: string; readonly revision: number; readonly rotating: boolean }, AppError> {
  if (!B64_32_RE.test(rawToken)) return err(appError('UNAUTHENTICATED'));
  const tokenHash = digestHex(rawToken);
  const repo = tx.repo(sessionRepo);
  const res = repo.query({ where: { tokenHash }, limit: 1 });
  if (!res.ok || res.value.items.length === 0) return err(appError('UNAUTHENTICATED'));
  const rec = res.value.items[0]!;
  if (rec.data.status === 'revoked') return err(appError('UNAUTHENTICATED'));
  if (rec.data.status === 'expired') return err(appError('EXPIRED'));

  if (rec.data.status === 'rotating') {
    if (!rec.data.graceUntil || nowMs >= Date.parse(rec.data.graceUntil)) {
      return err(appError('EXPIRED'));
    }
    return ok({
      sessionId: rec.id,
      did: rec.data.did,
      deviceKeyPublic: rec.data.deviceKeyPublic,
      revision: rec.revision,
      rotating: true,
    });
  }

  if (nowMs >= Date.parse(rec.data.absoluteExpiresAt)) {
    return err(appError('EXPIRED'));
  }
  if (nowMs >= Date.parse(rec.data.idleExpiresAt)) {
    return err(appError('EXPIRED'));
  }

  // Throttle lastSeenAt updates to at most once every 5 minutes
  let revision = rec.revision;
  if (nowMs - Date.parse(rec.data.lastSeenAt) >= LAST_SEEN_THROTTLE_MS) {
    const nowIso = new Date(nowMs).toISOString();
    const updated = repo.put(
      rec.id,
      {
        ...rec.data,
        lastSeenAt: nowIso,
        idleExpiresAt: new Date(nowMs + RELAY_TOKEN_IDLE_MS).toISOString(),
        updatedAt: nowIso,
      },
      { expectedRevision: rec.revision },
    );
    if (!updated.ok) return updated;
    revision = updated.value.revision;
  }

  return ok({
    sessionId: rec.id,
    did: rec.data.did,
    deviceKeyPublic: rec.data.deviceKeyPublic,
    revision,
    rotating: false,
  });
}

/** Records another device key whose signed request was accepted under a relay access-token session (anti-shill linkage, max 20). */
export function recordRequestSignerKey(
  tx: WriteScope,
  sessionId: string,
  signerKeyPublic: string,
  nowIso: string,
): Result<void, AppError> {
  if (!B64_32_RE.test(signerKeyPublic)) return err(appError('VALIDATION_FAILED'));
  const repo = tx.repo(sessionRepo);
  const rec = repo.get(sessionId);
  if (!rec) return err(appError('NOT_FOUND'));
  if (rec.data.deviceKeyPublic === signerKeyPublic) return ok(undefined);
  const existing = rec.data.requestSignerKeys ?? [];
  if (existing.includes(signerKeyPublic) || existing.length >= MAX_REQUEST_SIGNER_KEYS) {
    return ok(undefined);
  }
  const saved = repo.put(
    rec.id,
    { ...rec.data, requestSignerKeys: [...existing, signerKeyPublic], updatedAt: nowIso },
    { expectedRevision: rec.revision },
  );
  return saved.ok ? ok(undefined) : saved;
}

/** Sweeps expired login challenges and marks rotating/idle/absolute-expired relay sessions, emitting revoked events at grace end. */
export function sweepRelaySessions(
  tx: WriteScope,
  nowMs: number,
  emit?: CommandContext['emit'],
): Result<{ readonly expiredChallenges: number; readonly endedSessions: number }, AppError> {
  const nowIso = new Date(nowMs).toISOString();
  const challenges = tx.repo(loginChallengeRepo);
  let expiredChallenges = 0;
  for (const c of listAll(challenges)) {
    if (c.data.status === 'issued' && nowMs >= Date.parse(c.data.expiresAt)) {
      const saved = challenges.put(c.id, { ...c.data, status: 'expired', updatedAt: nowIso }, { expectedRevision: c.revision });
      if (!saved.ok) return saved;
      expiredChallenges++;
    }
  }

  const sessions = tx.repo(sessionRepo);
  let endedSessions = 0;
  for (const s of listAll(sessions)) {
    if (s.data.status === 'rotating' && s.data.graceUntil && nowMs >= Date.parse(s.data.graceUntil)) {
      const saved = sessions.put(
        s.id,
        { ...s.data, status: 'revoked', endReason: 'rotated', updatedAt: nowIso },
        { expectedRevision: s.revision },
      );
      if (!saved.ok) return saved;
      endedSessions++;
      emit?.(sessionRevokedEvent, {
        aggregate: { type: 'identity.session', id: s.id },
        revision: saved.value.revision,
        payload: { sessionId: s.id, kind: 'relay_token', did: s.data.did, reason: 'rotated' },
      });
    } else if (s.data.status === 'active') {
      const absoluteExpired = nowMs >= Date.parse(s.data.absoluteExpiresAt);
      const idleExpired = nowMs >= Date.parse(s.data.idleExpiresAt);
      if (absoluteExpired || idleExpired) {
        const reason: SessionEndReason = absoluteExpired ? 'absolute' : 'idle';
        const saved = sessions.put(
          s.id,
          { ...s.data, status: 'expired', endReason: reason, updatedAt: nowIso },
          { expectedRevision: s.revision },
        );
        if (!saved.ok) return saved;
        endedSessions++;
        emit?.(sessionRevokedEvent, {
          aggregate: { type: 'identity.session', id: s.id },
          revision: saved.value.revision,
          payload: { sessionId: s.id, kind: 'relay_token', did: s.data.did, reason },
        });
      }
    }
  }
  return ok({ expiredChallenges, endedSessions });
}

/** Relay reaction to a stored identity document marking a device key revoked (CAP-6): ends every token of that key. */
export function revokeRelaySessionsForDeviceKey(
  tx: WriteScope,
  did: string,
  deviceKeyPublic: string,
  nowIso: string,
  reason: SessionEndReason = 'device_revoked',
  emit?: CommandContext['emit'],
): Result<number, AppError> {
  const repo = tx.repo(sessionRepo);
  const page = repo.query({ where: { deviceKey: `${did}|${deviceKeyPublic}` }, limit: 500 });
  if (!page.ok) return page;
  let revoked = 0;
  for (const s of page.value.items) {
    if (s.data.status !== 'active' && s.data.status !== 'rotating') continue;
    const saved = repo.put(
      s.id,
      { ...s.data, status: 'revoked', endReason: reason, updatedAt: nowIso },
      { expectedRevision: s.revision },
    );
    if (!saved.ok) return saved;
    revoked++;
    emit?.(sessionRevokedEvent, {
      aggregate: { type: 'identity.session', id: s.id },
      revision: saved.value.revision,
      payload: { sessionId: s.id, kind: 'relay_token', did, reason },
    });
  }
  return ok(revoked);
}

export function sessionDefinitions(options: SessionOptions = {}) {
  const monoNow = options.monotonicNow ?? (() => Date.now());
  const unlockBackoff = createVaultUnlockBackoff(monoNow);

  // Vault unlock sessions live strictly in process memory (never written to storage)
  const vaultSessions = new Map<string, InMemoryVaultSession>();
  let activeVaultSessionId: string | undefined;

  // Relay failed-start sliding window counters
  const pairFailures = new Map<string, number[]>();
  const ipFailures = new Map<string, number[]>();

  function pruneWindow(arr: number[], nowMs: number): number[] {
    const cutoff = nowMs - START_FAIL_WINDOW_MS;
    return arr.filter(t => t > cutoff);
  }

  function isStartRateLimited(ipPrefix: string, did: string, nowMs: number): boolean {
    const pairKey = `${ipPrefix}|${did}`;
    const pf = pruneWindow(pairFailures.get(pairKey) ?? [], nowMs);
    pairFailures.set(pairKey, pf);
    const ipf = pruneWindow(ipFailures.get(ipPrefix) ?? [], nowMs);
    ipFailures.set(ipPrefix, ipf);
    return pf.length >= MAX_START_FAILS_PER_PAIR || ipf.length >= MAX_START_FAILS_PER_IP;
  }

  function recordStartFailure(ipPrefix: string, did: string, nowMs: number): void {
    const pairKey = `${ipPrefix}|${did}`;
    const pf = pruneWindow(pairFailures.get(pairKey) ?? [], nowMs);
    pf.push(nowMs);
    pairFailures.set(pairKey, pf);
    const ipf = pruneWindow(ipFailures.get(ipPrefix) ?? [], nowMs);
    ipf.push(nowMs);
    ipFailures.set(ipPrefix, ipf);
  }

  function clearMemorySecrets(session: InMemoryVaultSession): number {
    if (session.vaultKey) {
      session.vaultKey.fill(0);
      session.vaultKey = undefined;
    }
    const dropped = session.relayTokens.size;
    session.relayTokens.clear();
    return dropped;
  }

  function lockVaultSessionInternal(
    session: InMemoryVaultSession,
    reason: 'locked' | 'principal_switch' | 'idle',
    emit?: CommandContext['emit'],
  ): { readonly droppedRelayTokens: number; readonly cacheMessage: ClearUserCachesMessage } {
    const droppedRelayTokens = clearMemorySecrets(session);
    session.status = reason === 'idle' ? 'expired' : 'revoked';
    session.endReason = reason;
    if (activeVaultSessionId === session.sessionId) {
      activeVaultSessionId = undefined;
    }
    const cacheReason: 'lock' | 'principal_switch' = reason === 'principal_switch' ? 'principal_switch' : 'lock';
    const cacheMessage: ClearUserCachesMessage = {
      type: 'CLEAR_USER_CACHES',
      reason: cacheReason,
      partition: session.partition,
    };
    options.onClearUserCaches?.(cacheMessage);
    emit?.(sessionRevokedEvent, {
      aggregate: { type: 'identity.session', id: session.sessionId },
      revision: 2,
      payload: {
        sessionId: session.sessionId,
        kind: 'vault_unlock',
        did: session.did,
        reason,
      },
    });
    return { droppedRelayTokens, cacheMessage };
  }

  /** Checks monotonic idle and hidden timeouts for the currently unlocked vault session. */
  function checkVaultTimeouts(emit?: CommandContext['emit']): { readonly locked: boolean; readonly reason?: 'idle' } {
    if (!activeVaultSessionId) return { locked: false };
    const session = vaultSessions.get(activeVaultSessionId);
    if (!session || session.status !== 'active') return { locked: false };
    const nowMono = monoNow();
    const idleElapsed = nowMono - session.lastActivityMonoMs >= session.idleTimeoutMs;
    const hiddenElapsed =
      session.hiddenSinceMonoMs !== undefined && nowMono - session.hiddenSinceMonoMs >= session.idleTimeoutMs;
    if (idleElapsed || hiddenElapsed) {
      lockVaultSessionInternal(session, 'idle', emit);
      return { locked: true, reason: 'idle' };
    }
    return { locked: false };
  }

  function recordVaultActivity(nowWallIso?: string): boolean {
    if (!activeVaultSessionId) return false;
    const session = vaultSessions.get(activeVaultSessionId);
    if (!session || session.status !== 'active') return false;
    if (checkVaultTimeouts().locked) return false;
    session.lastActivityMonoMs = monoNow();
    if (nowWallIso) {
      session.lastSeenAt = nowWallIso;
      session.idleExpiresAt = new Date(Date.parse(nowWallIso) + session.idleTimeoutMs).toISOString();
    }
    return true;
  }

  function setVaultPageHidden(hidden: boolean, emit?: CommandContext['emit']): { readonly locked: boolean } {
    if (!activeVaultSessionId) return { locked: false };
    const session = vaultSessions.get(activeVaultSessionId);
    if (!session || session.status !== 'active') return { locked: false };
    if (checkVaultTimeouts(emit).locked) return { locked: true };
    if (hidden) {
      session.hiddenSinceMonoMs ??= monoNow();
    } else {
      session.hiddenSinceMonoMs = undefined;
    }
    return { locked: false };
  }

  function attachVaultRelayToken(
    relayId: string,
    relaySessionId: string,
    deviceKeyPublic: string,
    rawToken: string,
    startedAt: string,
  ): boolean {
    if (!activeVaultSessionId) return false;
    const session = vaultSessions.get(activeVaultSessionId);
    if (!session || session.status !== 'active') return false;
    session.relayTokens.set(relaySessionId, {
      relayId,
      sessionId: relaySessionId,
      deviceKeyPublic,
      token: rawToken,
      startedAt,
      lastSeenAt: startedAt,
    });
    return true;
  }

  const unlock = defineCommand({
    name: 'identity.session.unlock',
    module: SESSIONS_MODULE,
    capability: 'identity.session.unlock',
    idempotent: false,
    surface: 'vault',
    auth: 'public',
    input: z.strictObject({
      passphrase: z.string().min(1).max(1024).optional(),
      platformKeyHandle: z.string().min(1).max(256).optional(),
      idleTimeoutMs: z.int().optional(),
    }),
    async handler(ctx, input) {
      if (!input.passphrase && !input.platformKeyHandle) {
        return err(appError('VALIDATION_FAILED'));
      }
      const idleTimeoutMs = input.idleTimeoutMs ?? DEFAULT_VAULT_IDLE_MS;
      if (idleTimeoutMs < MIN_VAULT_IDLE_MS || idleTimeoutMs > MAX_VAULT_IDLE_MS) {
        return err(appError('VALIDATION_FAILED'));
      }
      const rateOk = unlockBackoff.check();
      if (!rateOk.ok) return rateOk;

      if (!options.vaultKeystore) {
        return err(appError('UNAUTHENTICATED'));
      }
      const unlocked = await options.vaultKeystore.unlock({
        ...(input.passphrase !== undefined ? { passphrase: input.passphrase } : {}),
        ...(input.platformKeyHandle !== undefined ? { platformKeyHandle: input.platformKeyHandle } : {}),
      });
      if (!unlocked.ok) {
        unlockBackoff.failed();
        return err(appError('UNAUTHENTICATED'));
      }
      unlockBackoff.succeeded();

      // Principal switch: lock any currently unlocked session first, dropping its tokens & vault key
      if (activeVaultSessionId) {
        const previous = vaultSessions.get(activeVaultSessionId);
        if (previous && previous.status === 'active') {
          const switchReason = previous.did !== unlocked.value.did ? 'principal_switch' : 'locked';
          lockVaultSessionInternal(previous, switchReason, ctx.emit);
        }
      }

      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const mono = monoNow();
      const sessionId = ctx.ids.next();
      const idleExpiresAt = new Date(nowMs + idleTimeoutMs).toISOString();

      const session: InMemoryVaultSession = {
        sessionId,
        did: unlocked.value.did,
        deviceKeyPublic: unlocked.value.deviceKeyPublic,
        partition: unlocked.value.partition ?? `principal:${unlocked.value.did}`,
        startedAt: nowIso,
        startedMonoMs: mono,
        lastActivityMonoMs: mono,
        lastSeenAt: nowIso,
        idleTimeoutMs,
        idleExpiresAt,
        status: 'active',
        vaultKey: unlocked.value.vaultKey,
        relayTokens: new Map(),
      };
      vaultSessions.set(sessionId, session);
      activeVaultSessionId = sessionId;

      ctx.emit(sessionStartedEvent, {
        aggregate: { type: 'identity.session', id: sessionId },
        revision: 1,
        payload: {
          sessionId,
          kind: 'vault_unlock',
          did: session.did,
          startedAt: nowIso,
        },
      });

      return ok({
        sessionId,
        kind: 'vault_unlock' as const,
        idleExpiresAt,
      });
    },
  });

  const lock = defineCommand({
    name: 'identity.session.lock',
    module: SESSIONS_MODULE,
    capability: 'identity.session.lock',
    idempotent: true,
    surface: 'vault',
    auth: 'required',
    input: z.strictObject({
      sessionId: uuidv7String(),
      reason: z.enum(['locked', 'principal_switch']).optional(),
    }),
    handler(ctx, input) {
      const session = vaultSessions.get(input.sessionId);
      if (!session) return err(appError('NOT_FOUND'));
      if (session.status !== 'active') {
        return ok({
          sessionId: session.sessionId,
          status: 'revoked' as const,
          droppedRelayTokens: 0,
          cacheMessage: 'CLEAR_USER_CACHES' as const,
        });
      }
      const { droppedRelayTokens } = lockVaultSessionInternal(session, input.reason ?? 'locked', ctx.emit);
      return ok({
        sessionId: session.sessionId,
        status: 'revoked' as const,
        droppedRelayTokens,
        cacheMessage: 'CLEAR_USER_CACHES' as const,
      });
    },
  });

  const changePassphrase = defineCommand({
    name: 'identity.session.change_passphrase',
    module: SESSIONS_MODULE,
    capability: 'identity.session.change_passphrase',
    idempotent: false,
    surface: 'vault',
    auth: 'required',
    input: z.strictObject({
      currentPassphrase: z.string().min(1).max(1024),
      newPassphrase: z.string().min(1).max(1024),
    }),
    async handler(ctx, input) {
      const rateOk = unlockBackoff.check();
      if (!rateOk.ok) return rateOk;

      // V10: new passphrase strength & must differ from current
      if (input.newPassphrase === input.currentPassphrase || !isPassphraseStrongEnough(input.newPassphrase)) {
        return err(appError('VALIDATION_FAILED'));
      }
      if (!options.vaultKeystore) {
        return err(appError('CONFLICT_STATE'));
      }
      const active = activeVaultSessionId ? vaultSessions.get(activeVaultSessionId) : undefined;
      if (!active || active.status !== 'active') {
        return err(appError('CONFLICT_STATE'));
      }

      const res = await options.vaultKeystore.changePassphrase(input.currentPassphrase, input.newPassphrase);
      if (!res.ok) {
        if (res.error.code === 'UNAUTHENTICATED') unlockBackoff.failed();
        return res;
      }
      unlockBackoff.succeeded();

      // Lock any other vault sessions for this principal
      let lockedOtherSessions = res.value.lockedOtherSessions ?? 0;
      for (const s of vaultSessions.values()) {
        if (s.sessionId !== active.sessionId && s.did === active.did && s.status === 'active') {
          clearMemorySecrets(s);
          s.status = 'revoked';
          s.endReason = 'passphrase_changed';
          lockedOtherSessions++;
          ctx.emit(sessionRevokedEvent, {
            aggregate: { type: 'identity.session', id: s.sessionId },
            revision: 2,
            payload: {
              sessionId: s.sessionId,
              kind: 'vault_unlock',
              did: s.did,
              reason: 'passphrase_changed',
            },
          });
        }
      }

      return ok({
        rewrappedKeyCount: res.value.rewrappedKeyCount,
        lockedOtherSessions,
      });
    },
  });

  const issueChallenge = defineCommand({
    name: 'identity.login_challenge.issue',
    module: SESSIONS_MODULE,
    capability: 'identity.login_challenge.issue',
    idempotent: false,
    surface: 'relay',
    auth: 'public',
    input: z.strictObject({
      did: decodableDid(),
      relayId: z.string().min(1).max(255),
      ipPrefix: z.string().min(1).max(64).optional(),
    }),
    handler(ctx, input) {
      if (options.relayId && input.relayId !== options.relayId) {
        return err(appError('VALIDATION_FAILED'));
      }
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const ipPrefix = input.ipPrefix ?? options.callerIpPrefix?.() ?? '0.0.0.0/24';
      const repo = ctx.tx.repo(loginChallengeRepo);

      // Evict expired challenges and enforce per-(DID, ipPrefix) cap of 5 and per-DID cap of 50 (oldest first)
      const forDid = repo.query({ where: { did: input.did }, limit: 200 });
      if (!forDid.ok) return forDid;
      const activeForDid: StoredRecord<LoginChallengeData>[] = [];
      for (const rec of forDid.value.items) {
        if (rec.data.status !== 'issued') continue;
        if (nowMs >= Date.parse(rec.data.expiresAt)) {
          const exp = repo.put(rec.id, { ...rec.data, status: 'expired', updatedAt: nowIso }, { expectedRevision: rec.revision });
          if (!exp.ok) return exp;
          continue;
        }
        activeForDid.push(rec);
      }

      activeForDid.sort((a, b) => Date.parse(a.data.createdAt) - Date.parse(b.data.createdAt));

      const activeForPair = activeForDid.filter(r => r.data.ipPrefix === ipPrefix);
      const toEvict = new Map<string, StoredRecord<LoginChallengeData>>();

      while (activeForPair.length >= MAX_CHALLENGES_PER_PAIR) {
        const oldest = activeForPair.shift()!;
        toEvict.set(oldest.id, oldest);
      }

      const remainingDid = activeForDid.filter(r => !toEvict.has(r.id));
      while (remainingDid.length >= MAX_CHALLENGES_PER_DID) {
        const oldest = remainingDid.shift()!;
        toEvict.set(oldest.id, oldest);
      }

      for (const evicted of toEvict.values()) {
        const saved = repo.put(
          evicted.id,
          { ...evicted.data, status: 'evicted', updatedAt: nowIso },
          { expectedRevision: evicted.revision },
        );
        if (!saved.ok) return saved;
      }

      const nonce = randomSecret32(options.randomFill);
      const nonceHash = digestHex(nonce);
      const challengeId = ctx.ids.next();
      const expiresAt = new Date(nowMs + CHALLENGE_TTL_MS).toISOString();

      const saved = repo.put(
        challengeId,
        {
          did: input.did,
          relayId: input.relayId,
          nonceHash,
          status: 'issued',
          ipPrefix,
          expiresAt,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        { expectedRevision: 0 },
      );
      if (!saved.ok) return saved;

      return ok({ challengeId, nonce, expiresAt });
    },
  });

  const startSession = defineCommand({
    name: 'identity.session.start',
    module: SESSIONS_MODULE,
    capability: 'identity.session.start',
    idempotent: false,
    surface: 'relay',
    auth: 'public',
    input: z.strictObject({
      challengeId: uuidv7String(),
      did: decodableDid(),
      deviceKeyPublic: z.string().regex(B64_32_RE),
      nonce: z.string().regex(B64_32_RE),
      signature: z.string().regex(B64_64_RE),
      identityDocument: z.unknown().optional(),
      uaLabel: boundedString({ min: 1, max: 80 }).optional(),
      ipPrefix: z.string().min(1).max(64).optional(),
    }),
    async handler(ctx, input) {
      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      const ipPrefix = input.ipPrefix ?? options.callerIpPrefix?.() ?? '0.0.0.0/24';

      // V04: failed starts rate limits
      if (isStartRateLimited(ipPrefix, input.did, nowMs)) {
        return err(appError('RATE_LIMITED'));
      }

      const failUnauth = (): Result<never, AppError> => {
        recordStartFailure(ipPrefix, input.did, nowMs);
        return err(appError('UNAUTHENTICATED'));
      };

      const challenges = ctx.tx.repo(loginChallengeRepo);
      const challenge = challenges.get(input.challengeId);
      if (
        !challenge ||
        challenge.data.status !== 'issued' ||
        challenge.data.did !== input.did ||
        (options.relayId !== undefined && challenge.data.relayId !== options.relayId) ||
        nowMs >= Date.parse(challenge.data.expiresAt) ||
        challenge.data.nonceHash !== digestHex(input.nonce)
      ) {
        return failUnauth();
      }

      // V02: verify Ed25519 signature over classrup-login:v1:<relayId>:<nonce>
      let sigValid = false;
      try {
        const pub = decodeBase64url(input.deviceKeyPublic, 32);
        const sig = decodeBase64url(input.signature, 64);
        const msg = encoder.encode(loginChallengeMessage(challenge.data.relayId, input.nonce));
        sigValid = pub.length === 32 && sig.length === 64 && ed25519VerifyStrict(sig, msg, pub);
      } catch {
        sigValid = false;
      }
      if (!sigValid) {
        return failUnauth();
      }

      // V03 & V08: verify device key against DID's portable identity document (accepting inline doc on first login)
      if (input.identityDocument !== undefined) {
        const verifiedDoc = verifyPortableDoc(input.identityDocument, { now: nowIso });
        if (!verifiedDoc.ok || verifiedDoc.value.author !== input.did) {
          return failUnauth();
        }
        if (options.documentPort?.storeInlineDocument) {
          const stored = await options.documentPort.storeInlineDocument(verifiedDoc.value, nowIso);
          if (!stored.ok) return failUnauth();
        } else {
          // Verify inline document directly lists the device key as active
          const active = verifiedDoc.value.payload.deviceKeys.some(
            k => k.publicKey === input.deviceKeyPublic && k.status === 'active',
          );
          if (!active) return failUnauth();
        }
      }

      if (options.documentPort) {
        let lookup = await options.documentPort.getKeyStatus(input.did, input.deviceKeyPublic, nowIso);
        if (lookup.docVerifiedAtMs !== undefined && nowMs - lookup.docVerifiedAtMs > DOC_REFRESH_AGE_MS) {
          if (options.documentPort.refreshDocument) {
            const refreshed = await options.documentPort.refreshDocument(input.did, nowIso);
            if (!refreshed.ok && nowMs - lookup.docVerifiedAtMs > DOC_HARD_STALE_MS) {
              // V08: document > 24h stale and listed relays unreachable -> DEPENDENCY_UNAVAILABLE WITHOUT consuming challenge
              return err(appError('DEPENDENCY_UNAVAILABLE'));
            }
            if (refreshed.ok) {
              lookup = await options.documentPort.getKeyStatus(input.did, input.deviceKeyPublic, nowIso);
            }
          } else if (nowMs - lookup.docVerifiedAtMs > DOC_HARD_STALE_MS) {
            return err(appError('DEPENDENCY_UNAVAILABLE'));
          }
        }
        if (!lookup.status || lookup.status.status !== 'active') {
          return failUnauth();
        }
      }

      // Consume challenge in the same transaction as session creation
      const consumed = challenges.put(
        challenge.id,
        { ...challenge.data, status: 'consumed', consumedAt: nowIso, updatedAt: nowIso },
        { expectedRevision: challenge.revision },
      );
      if (!consumed.ok) return consumed;

      // Enforce max 20 active relay_token sessions per DID (evict LRU with reason limit)
      const sessions = ctx.tx.repo(sessionRepo);
      const didSessions = sessions.query({ where: { did: input.did }, limit: 100 });
      if (!didSessions.ok) return didSessions;
      const activeForDid = didSessions.value.items
        .filter(s => s.data.status === 'active')
        .sort((a, b) => Date.parse(a.data.lastSeenAt) - Date.parse(b.data.lastSeenAt));

      while (activeForDid.length >= MAX_ACTIVE_RELAY_SESSIONS) {
        const lru = activeForDid.shift()!;
        const evicted = sessions.put(
          lru.id,
          { ...lru.data, status: 'revoked', endReason: 'limit', updatedAt: nowIso },
          { expectedRevision: lru.revision },
        );
        if (!evicted.ok) return evicted;
        ctx.emit(sessionRevokedEvent, {
          aggregate: { type: 'identity.session', id: lru.id },
          revision: evicted.value.revision,
          payload: { sessionId: lru.id, kind: 'relay_token', did: input.did, reason: 'limit' },
        });
      }

      const token = randomSecret32(options.randomFill);
      const tokenHash = digestHex(token);
      const sessionId = ctx.ids.next();
      const idleExpiresAt = new Date(nowMs + RELAY_TOKEN_IDLE_MS).toISOString();
      const absoluteExpiresAt = new Date(nowMs + RELAY_TOKEN_ABSOLUTE_MS).toISOString();

      const saved = sessions.put(
        sessionId,
        {
          kind: 'relay_token',
          did: input.did,
          deviceKeyPublic: input.deviceKeyPublic,
          relayId: challenge.data.relayId,
          tokenHash,
          sessionChainId: sessionId,
          startedAt: nowIso,
          lastSeenAt: nowIso,
          idleExpiresAt,
          absoluteExpiresAt,
          ...(input.uaLabel ? { uaLabel: input.uaLabel } : {}),
          ipPrefix,
          status: 'active',
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        { expectedRevision: 0 },
      );
      if (!saved.ok) return saved;

      ctx.emit(sessionStartedEvent, {
        aggregate: { type: 'identity.session', id: sessionId },
        revision: saved.value.revision,
        payload: {
          sessionId,
          kind: 'relay_token',
          did: input.did,
          relayId: challenge.data.relayId,
          startedAt: nowIso,
        },
      });

      return ok({ sessionId, token, idleExpiresAt, absoluteExpiresAt });
    },
  });

  const rotateSession = defineCommand({
    name: 'identity.session.rotate',
    module: SESSIONS_MODULE,
    capability: 'identity.session.rotate',
    idempotent: false,
    surface: 'relay',
    auth: 'required',
    input: z.strictObject({
      expectedRevision: z.int().min(1),
      sessionId: uuidv7String().optional(),
    }),
    handler(ctx, input) {
      if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
      const targetId = input.sessionId ?? options.currentRelaySessionId?.();
      if (!targetId) return err(appError('UNAUTHENTICATED'));

      const sessions = ctx.tx.repo(sessionRepo);
      const current = sessions.get(targetId);
      if (!current || current.data.did !== ctx.actor.id) {
        return err(appError('UNAUTHENTICATED'));
      }
      if (current.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: current.revision } }));
      }
      if (current.data.status !== 'active') {
        return err(appError('CONFLICT_STATE'));
      }

      const nowMs = ctx.clock.now();
      const nowIso = ctx.clock.iso();
      if (nowMs >= Date.parse(current.data.absoluteExpiresAt) || nowMs >= Date.parse(current.data.idleExpiresAt)) {
        return err(appError('EXPIRED'));
      }

      const newSessionId = ctx.ids.next();
      const newToken = randomSecret32(options.randomFill);
      const newTokenHash = digestHex(newToken);
      const oldTokenGraceUntil = new Date(nowMs + ROTATION_GRACE_MS).toISOString();
      const idleExpiresAt = new Date(nowMs + RELAY_TOKEN_IDLE_MS).toISOString();
      const absoluteExpiresAt = current.data.absoluteExpiresAt;

      const updatedOld = sessions.put(
        current.id,
        {
          ...current.data,
          status: 'rotating',
          graceUntil: oldTokenGraceUntil,
          successorSessionId: newSessionId,
          updatedAt: nowIso,
        },
        { expectedRevision: input.expectedRevision },
      );
      if (!updatedOld.ok) return updatedOld;

      const savedNew = sessions.put(
        newSessionId,
        {
          kind: 'relay_token',
          did: current.data.did,
          deviceKeyPublic: current.data.deviceKeyPublic,
          relayId: current.data.relayId,
          tokenHash: newTokenHash,
          sessionChainId: current.data.sessionChainId,
          startedAt: nowIso,
          lastSeenAt: nowIso,
          idleExpiresAt,
          absoluteExpiresAt,
          ...(current.data.uaLabel ? { uaLabel: current.data.uaLabel } : {}),
          ...(current.data.ipPrefix ? { ipPrefix: current.data.ipPrefix } : {}),
          status: 'active',
          ...(current.data.requestSignerKeys ? { requestSignerKeys: [...current.data.requestSignerKeys] } : {}),
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        { expectedRevision: 0 },
      );
      if (!savedNew.ok) return savedNew;

      // Spec: emit identity.session.started now; old session's identity.session.revoked emits when grace ends!
      ctx.emit(sessionStartedEvent, {
        aggregate: { type: 'identity.session', id: newSessionId },
        revision: savedNew.value.revision,
        payload: {
          sessionId: newSessionId,
          kind: 'relay_token',
          did: current.data.did,
          relayId: current.data.relayId,
          startedAt: nowIso,
        },
      });

      return ok({
        sessionId: newSessionId,
        token: newToken,
        idleExpiresAt,
        absoluteExpiresAt,
        oldTokenGraceUntil,
      });
    },
  });

  const revokeSession = defineCommand({
    name: 'identity.session.revoke',
    module: SESSIONS_MODULE,
    capability: 'identity.session.revoke',
    idempotent: true,
    surface: 'both',
    auth: 'required',
    deliveryEligible: true,
    input: z.strictObject({
      sessionId: uuidv7String().optional(),
      allOthers: z.boolean().optional(),
      deviceKeyPublic: z.string().regex(B64_32_RE).optional(),
      currentSessionId: uuidv7String().optional(),
      reason: z.enum(SESSION_END_REASONS).optional(),
    }),
    handler(ctx, input) {
      if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
      const nowIso = ctx.clock.iso();
      const reason: SessionEndReason = input.reason ?? (input.deviceKeyPublic ? 'device_revoked' : 'user_revoked');
      const sessions = ctx.tx.repo(sessionRepo);
      const callerDid = ctx.actor.id;

      // Single session revoke
      if (input.sessionId) {
        const rec = sessions.get(input.sessionId);
        if (!rec || rec.data.did !== callerDid) {
          return err(appError('NOT_FOUND'));
        }
        if (rec.data.status === 'revoked' || rec.data.status === 'expired') {
          return ok({ revokedCount: 0 });
        }
        const saved = sessions.put(
          rec.id,
          { ...rec.data, status: 'revoked', endReason: reason, updatedAt: nowIso },
          { expectedRevision: rec.revision },
        );
        if (!saved.ok) return saved;
        ctx.emit(sessionRevokedEvent, {
          aggregate: { type: 'identity.session', id: rec.id },
          revision: saved.value.revision,
          payload: { sessionId: rec.id, kind: 'relay_token', did: callerDid, reason },
        });
        return ok({ revokedCount: 1 });
      }

      const didPage = sessions.query({ where: { did: callerDid }, limit: 200 });
      if (!didPage.ok) return didPage;
      const keepId = input.currentSessionId ?? options.currentRelaySessionId?.();
      let revokedCount = 0;

      for (const rec of didPage.value.items) {
        if (rec.data.status !== 'active' && rec.data.status !== 'rotating') continue;
        if (input.deviceKeyPublic && rec.data.deviceKeyPublic !== input.deviceKeyPublic) continue;
        if (input.allOthers && keepId && rec.id === keepId) continue;

        const saved = sessions.put(
          rec.id,
          { ...rec.data, status: 'revoked', endReason: reason, updatedAt: nowIso },
          { expectedRevision: rec.revision },
        );
        if (!saved.ok) return saved;
        revokedCount++;
        ctx.emit(sessionRevokedEvent, {
          aggregate: { type: 'identity.session', id: rec.id },
          revision: saved.value.revision,
          payload: { sessionId: rec.id, kind: 'relay_token', did: callerDid, reason },
        });
      }

      // Also clear matching in-memory vault relay tokens when revoking by deviceKeyPublic
      if (input.deviceKeyPublic && activeVaultSessionId) {
        const vs = vaultSessions.get(activeVaultSessionId);
        if (vs && vs.did === callerDid) {
          for (const [id, entry] of [...vs.relayTokens.entries()]) {
            if (entry.deviceKeyPublic === input.deviceKeyPublic) {
              vs.relayTokens.delete(id);
            }
          }
        }
      }

      return ok({ revokedCount });
    },
  });

  // In-process host relay linkage read (surface: 'vault' ensures never served over remote HTTP)
  const linkedKeys = defineQuery({
    name: 'identity.session.linked_keys',
    module: SESSIONS_MODULE,
    capability: 'identity.session.read_linkage',
    surface: 'vault',
    auth: 'required',
    input: z.strictObject({
      publicKey: z.string().regex(B64_32_RE),
    }),
    handler(ctx, input) {
      if (options.allowLinkageRead && !options.allowLinkageRead(ctx.actor)) {
        return err(appError('FORBIDDEN'));
      }
      const all = listAll(ctx.tx.repo(sessionRepo));
      const chains = new Map<string, { did: string; keys: Set<string>; status: RelaySessionData['status'] }>();

      for (const rec of all) {
        const chainId = rec.data.sessionChainId;
        let chain = chains.get(chainId);
        if (!chain) {
          chain = { did: rec.data.did, keys: new Set<string>(), status: rec.data.status };
          chains.set(chainId, chain);
        }
        chain.keys.add(rec.data.deviceKeyPublic);
        for (const rk of rec.data.requestSignerKeys ?? []) {
          chain.keys.add(rk);
        }
        if (rec.data.status === 'active') chain.status = 'active';
      }

      const items: Array<{
        readonly sessionChainId: string;
        readonly did: string;
        readonly deviceKeys: readonly string[];
        readonly status: RelaySessionData['status'];
      }> = [];

      for (const [sessionChainId, chain] of chains.entries()) {
        if (!chain.keys.has(input.publicKey)) continue;
        // Privacy T23: NEVER includes ipPrefix, uaLabel, or timestamps
        items.push({
          sessionChainId,
          did: chain.did,
          deviceKeys: [...chain.keys].sort(),
          status: chain.status,
        });
      }

      return ok({ items });
    },
  });

  const listOwnSessions = defineQuery({
    name: 'identity.session.list_own',
    module: SESSIONS_MODULE,
    capability: 'identity.session.read_own',
    surface: 'both',
    auth: 'required',
    input: z.strictObject({
      kind: z.enum(['vault_unlock', 'relay_token']).optional(),
      status: z.enum(['active', 'all']).optional(),
      limit: z.int().min(1).max(50).optional(),
    }),
    handler(ctx, input) {
      if (ctx.actor.kind === 'anonymous') return err(appError('UNAUTHENTICATED'));
      const limit = input.limit ?? 50;
      const onlyActive = (input.status ?? 'active') === 'active';
      const callerDid = ctx.actor.id;
      const items: Array<{
        readonly sessionId: string;
        readonly kind: 'vault_unlock' | 'relay_token';
        readonly relayId?: string;
        readonly startedAt: string;
        readonly lastSeenAt: string;
        readonly uaLabel?: string;
        readonly ipPrefix?: string;
        readonly status: 'active' | 'rotating' | 'revoked' | 'expired';
      }> = [];

      if (!input.kind || input.kind === 'vault_unlock') {
        for (const vs of vaultSessions.values()) {
          if (vs.did !== callerDid) continue;
          if (onlyActive && vs.status !== 'active') continue;
          items.push({
            sessionId: vs.sessionId,
            kind: 'vault_unlock',
            startedAt: vs.startedAt,
            lastSeenAt: vs.lastSeenAt,
            status: vs.status,
          });
        }
      }

      if (!input.kind || input.kind === 'relay_token') {
        const res = ctx.tx.repo(sessionRepo).query({ where: { did: callerDid }, limit: 200 });
        if (!res.ok) return res;
        for (const rec of res.value.items) {
          if (onlyActive && rec.data.status !== 'active' && rec.data.status !== 'rotating') continue;
          items.push({
            sessionId: rec.id,
            kind: 'relay_token',
            relayId: rec.data.relayId,
            startedAt: rec.data.startedAt,
            lastSeenAt: rec.data.lastSeenAt,
            ...(rec.data.uaLabel ? { uaLabel: rec.data.uaLabel } : {}),
            ...(rec.data.ipPrefix ? { ipPrefix: rec.data.ipPrefix } : {}),
            status: rec.data.status,
          });
        }
      }

      return ok({ items: items.slice(0, limit) });
    },
  });

  return {
    unlock,
    lock,
    changePassphrase,
    issueChallenge,
    startSession,
    rotateSession,
    revokeSession,
    linkedKeys,
    listOwnSessions,
    checkVaultTimeouts,
    recordVaultActivity,
    setVaultPageHidden,
    attachVaultRelayToken,
    getActiveVaultSession: () => (activeVaultSessionId ? vaultSessions.get(activeVaultSessionId) : undefined),
    all: [
      unlock,
      lock,
      changePassphrase,
      issueChallenge,
      startSession,
      rotateSession,
      revokeSession,
      linkedKeys,
      listOwnSessions,
    ] as const,
  };
}
