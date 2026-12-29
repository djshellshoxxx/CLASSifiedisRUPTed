// CAP-10 Relay Session Challenge-Response Auth:
//  - POST /api/v1/auth/challenge: issues single-use 32-byte nonce bound to `did:key` (5-minute TTL).
//  - POST /api/v1/auth/verify: verifies strict Ed25519 signature over canonical challenge payload via
//    @classrup/security's `ed25519VerifyStrict`, checks non-revoked/non-suspended, issues opaque bearer token
//    stored hashed in SQLite.
//  - POST /api/v1/auth/logout: revokes bearer session token.
import { createHash, randomBytes } from 'node:crypto';
import { didKeyDecode } from '@classrup/federation';
import { appError, canonicalJson, err, ok, toIso, type AppError, type Clock, type Result } from '@classrup/kernel';
import { decodeBase64url, ed25519VerifyStrict, encodeBase64url } from '@classrup/security';
import * as z from 'zod';
import type { RelayDirectory, RelaySessionStore } from './store.ts';

/** 5-minute single-use challenge TTL. */
export const AUTH_CHALLENGE_TTL_MS = 5 * 60_000;
/** Short-lived bearer session TTL (24 hours). */
export const AUTH_SESSION_TTL_MS = 24 * 3_600_000;
const MAX_PENDING_CHALLENGES = 10_000;
const UTF8_ENCODER = new TextEncoder();

interface PendingChallenge {
  readonly did: string;
  readonly nonce: string;
  readonly payload: string;
  readonly expiresAtMs: number;
}

export interface AuthChallengeReply {
  readonly did: string;
  readonly nonce: string;
  readonly payload: string;
  readonly expiresAt: string;
}

export interface AuthVerifyReply {
  readonly token: string;
  readonly did: string;
  readonly expiresAt: string;
}

export interface RelaySessionAuth {
  issueChallenge(body: unknown): Result<AuthChallengeReply, AppError>;
  verifyChallenge(body: unknown): Promise<Result<AuthVerifyReply, AppError>>;
  logout(authorizationHeader: string | undefined): Promise<Result<{ readonly revoked: true }, AppError>>;
  authenticateBearer(authorizationHeader: string | undefined): Promise<Result<{ readonly did: string }, AppError>>;
}

const challengeBodySchema = z.strictObject({
  did: z.string().min(8).max(200),
});

const verifyBodySchema = z.strictObject({
  did: z.string().min(8).max(200),
  nonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  signature: z.string().min(16).max(200),
});

function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function extractBearer(header: string | undefined): string | null {
  if (typeof header !== 'string') return null;
  const m = /^Bearer\s+([A-Za-z0-9_-]{43})$/.exec(header.trim());
  return m ? m[1]! : null;
}

export function createRelaySessionAuth(options: {
  readonly relayId: string;
  readonly tenantScope: string;
  readonly sessions: RelaySessionStore;
  readonly directory: Pick<RelayDirectory, 'isSuspended' | 'isKeyRevoked'>;
  readonly clock: Clock;
  readonly challengeTtlMs?: number;
  readonly sessionTtlMs?: number;
}): RelaySessionAuth {
  const challengeTtlMs = options.challengeTtlMs ?? AUTH_CHALLENGE_TTL_MS;
  const sessionTtlMs = options.sessionTtlMs ?? AUTH_SESSION_TTL_MS;
  const pending = new Map<string, PendingChallenge>();

  function sweepExpired(nowMs: number): void {
    for (const [nonce, entry] of pending) {
      if (entry.expiresAtMs <= nowMs) pending.delete(nonce);
    }
  }

  function issueChallenge(body: unknown): Result<AuthChallengeReply, AppError> {
    const parsed = challengeBodySchema.safeParse(body);
    if (!parsed.success) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'did', code: 'invalid_did' }] }));
    }
    const { did } = parsed.data;
    if (!didKeyDecode(did).ok) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'did', code: 'invalid_did_key' }] }));
    }

    const nowMs = options.clock.now();
    sweepExpired(nowMs);
    // Bound pending challenges map so unauthenticated callers cannot exhaust memory.
    while (pending.size >= MAX_PENDING_CHALLENGES) {
      const oldest = pending.keys().next().value;
      if (oldest === undefined) break;
      pending.delete(oldest);
    }

    const nonce = encodeBase64url(randomBytes(32));
    const expiresAtMs = nowMs + challengeTtlMs;
    const issuedAt = toIso(nowMs);
    const expiresAt = toIso(expiresAtMs);
    const payload = canonicalJson({
      v: 1,
      purpose: 'classrup-relay-auth/v1',
      relayId: options.relayId,
      did,
      nonce,
      issuedAt,
      expiresAt,
    });
    pending.set(nonce, { did, nonce, payload, expiresAtMs });
    return ok({ did, nonce, payload, expiresAt });
  }

  async function verifyChallenge(body: unknown): Promise<Result<AuthVerifyReply, AppError>> {
    const parsed = verifyBodySchema.safeParse(body);
    if (!parsed.success) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: 'body', code: 'invalid_verify_payload' }] }));
    }
    const { did, nonce, signature } = parsed.data;

    // Single-use: consume synchronously BEFORE any await so concurrent or failed retries can never replay it.
    const entry = pending.get(nonce);
    if (entry !== undefined) pending.delete(nonce);

    const nowMs = options.clock.now();
    if (!entry || entry.expiresAtMs <= nowMs || entry.did !== did) {
      return err(appError('UNAUTHENTICATED', { params: { reason: 'challenge_invalid_or_expired' } }));
    }

    const pub = didKeyDecode(did);
    if (!pub.ok) {
      return err(appError('UNAUTHENTICATED', { params: { reason: 'invalid_did_key' } }));
    }

    let sigBytes: Uint8Array;
    try {
      sigBytes = decodeBase64url(signature, 64);
    } catch {
      return err(appError('UNAUTHENTICATED', { params: { reason: 'invalid_signature_encoding' } }));
    }
    if (sigBytes.length !== 64) {
      return err(appError('UNAUTHENTICATED', { params: { reason: 'invalid_signature_length' } }));
    }

    const msgBytes = UTF8_ENCODER.encode(entry.payload);
    if (!ed25519VerifyStrict(sigBytes, msgBytes, pub.value)) {
      return err(appError('UNAUTHENTICATED', { params: { reason: 'invalid_signature' } }));
    }

    if (await options.directory.isKeyRevoked(did, did, '', nowMs)) {
      return err(appError('UNAUTHENTICATED', { params: { reason: 'key_revoked' } }));
    }
    if (await options.directory.isSuspended(did, options.tenantScope)) {
      return err(appError('FORBIDDEN', { params: { reason: 'suspended' } }));
    }

    const token = encodeBase64url(randomBytes(32));
    const expiresAtMs = nowMs + sessionTtlMs;
    await options.sessions.put({
      tokenHash: hashToken(token),
      principal: did,
      createdAtMs: nowMs,
      lastUsedAtMs: nowMs,
      expiresAtMs,
    });
    return ok({ token, did, expiresAt: toIso(expiresAtMs) });
  }

  async function logout(authorizationHeader: string | undefined): Promise<Result<{ readonly revoked: true }, AppError>> {
    const token = extractBearer(authorizationHeader);
    if (!token) return err(appError('UNAUTHENTICATED'));
    await options.sessions.delete(hashToken(token));
    return ok({ revoked: true });
  }

  async function authenticateBearer(authorizationHeader: string | undefined): Promise<Result<{ readonly did: string }, AppError>> {
    const token = extractBearer(authorizationHeader);
    if (!token) return err(appError('UNAUTHENTICATED'));
    const tokenHash = hashToken(token);
    const row = await options.sessions.get(tokenHash);
    const nowMs = options.clock.now();
    if (!row || row.expiresAtMs <= nowMs) {
      if (row) await options.sessions.delete(tokenHash);
      return err(appError('UNAUTHENTICATED'));
    }
    if (await options.directory.isKeyRevoked(row.principal, row.principal, '', nowMs)) {
      return err(appError('UNAUTHENTICATED', { params: { reason: 'key_revoked' } }));
    }
    if (await options.directory.isSuspended(row.principal, options.tenantScope)) {
      return err(appError('FORBIDDEN', { params: { reason: 'suspended' } }));
    }
    if (nowMs - row.lastUsedAtMs >= 60_000) {
      await options.sessions.touch(tokenHash, nowMs);
    }
    return ok({ did: row.principal });
  }

  return { issueChallenge, verifyChallenge, logout, authenticateBearer };
}
