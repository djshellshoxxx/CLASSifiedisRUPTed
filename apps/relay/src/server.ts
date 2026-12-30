// The relay process: node:http in front of the inbox pipeline, SQLite behind it, maintenance on a timer.
// TLS terminates at a reverse proxy; this listener speaks plain HTTP and binds loopback unless told otherwise.
import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  FEDERATION_INBOX_ERRORS,
  FEDERATION_PORTABLE_ERRORS,
  FEDERATION_RECORDS_ERRORS,
  MAX_PROTOCOL_ENVELOPE_BYTES,
  OUTBOX_ENTRY_TTL_MS,
  computeContentDigest,
  createInMemoryBlocklist,
  createInMemoryPeerRegistry,
  didKeyDecode,
  didKeyEncode,
  federationSignatureErrors,
  ingestHostedEnvelope,
  ingestRelayBatch,
  runRelayInboxMaintenance,
  verifyRequest,
  type HostedIngestOutcome,
  type RelayInboxDeps,
  type RelayInboxMaintenanceResult,
  type RelayPeer,
} from '@classrup/federation';
import {
  PROBLEM_CONTENT_TYPE,
  PROMETHEUS_CONTENT_TYPE,
  appError,
  createMetricsRegistry,
  createReadiness,
  createSystemClock,
  createUuidV7Generator,
  noopLogger,
  ok,
  toIso,
  toProblemJson,
  type AppError,
  type Clock,
  type Logger,
} from '@classrup/kernel';
import { KERNEL_SQL_MIGRATIONS, createNodeSecretEnvFsPort, startHttpServer, type HttpHandler } from '@classrup/kernel/node';
import { loadSecretSync, parseStrictJson } from '@classrup/security';
import { createRelayAuthz } from './authz.ts';
import type { RelayConfig } from './config.ts';
import { loadBackupKey } from './ops/backups/artifact.ts';
import { createBackupRuntime, type BackupRuntime } from './ops/backups/runtime.ts';
import { createOutboundSyncDispatcher, type OutboundSyncSummary } from './outbound.ts';
import { renderSchemas } from './schemas.ts';
import { createRelaySessionAuth } from './session-auth.ts';
import { createRelaySignals, loadAuditPepper } from './signals.ts';
import { RELAY_SQL_MIGRATIONS, openRelayDatabase } from './store.ts';

const INBOX_PATH = '/fed/v1/inbox';
const OUTBOX_PATH = '/fed/v1/outbox';
const SUBMIT_PATH = '/api/v1/submit';
const AUTH_CHALLENGE_PATH = '/api/v1/auth/challenge';
const AUTH_VERIFY_PATH = '/api/v1/auth/verify';
const AUTH_LOGOUT_PATH = '/api/v1/auth/logout';
const MAX_AUTH_BODY_BYTES = 4096;
const DEFAULT_OUTBOX_LIMIT = 50;
const MAX_OUTBOX_LIMIT = 100;
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });
/** How often the backup schedule is looked at; it decides what is due. */
const BACKUP_TICK_MS = 60_000;
/** The only request headers the signature check reads. */
const SIGNED_HEADERS = ['signature-input', 'signature', 'content-digest'] as const;
const MAX_CONNECTIONS = 64;

export interface MaintenanceSummary {
  readonly inbox: RelayInboxMaintenanceResult;
  readonly signalsPurged: number;
  /** Notification channel identifiers removed because their consent ended (PRV-10). */
  readonly identifiersPurged: number;
  /** Records whose content reached the configured retention limit. */
  readonly contentExpired: number;
}

export interface RunningRelay {
  readonly port: number;
  /** Runs one maintenance pass after any pass already queued. */
  runMaintenance(): Promise<MaintenanceSummary>;
  /** Drains due outbound federation batches to configured peers using RFC 9421 signed pushes. */
  syncOutboundPeers(): Promise<OutboundSyncSummary>;
  /** Stops the timer, drains in-flight requests and closes the database. */
  close(): Promise<void>;
}

interface Reply {
  readonly status: number;
  readonly body: unknown;
  readonly headers?: Readonly<Record<string, string>>;
  readonly type?: string;
}

/** One request's id and the logger bound to it: what the caller is told is what the log lines carry (ERR-2). */
interface RequestContext {
  readonly correlationId: string;
  readonly log: Logger;
}

function problem(error: AppError, { correlationId }: RequestContext, headers: Record<string, string> = {}): Reply {
  if (error.retryAfterMs !== undefined) headers['retry-after'] = String(Math.ceil(error.retryAfterMs / 1000));
  return { status: error.status, body: toProblemJson(error, correlationId), type: PROBLEM_CONTENT_TYPE, headers };
}

const digest = (value: string): Buffer => createHash('sha256').update(value).digest();

/** The operator's bearer token for /metrics, from RELAY_SECRET_METRICS_TOKEN (or _FILE). Unset leaves it closed. */
function loadMetricsToken(): Buffer | undefined {
  const env = createNodeSecretEnvFsPort();
  if (env.getEnv('RELAY_SECRET_METRICS_TOKEN') === undefined && env.getEnv('RELAY_SECRET_METRICS_TOKEN_FILE') === undefined) {
    return undefined;
  }
  const loaded = loadSecretSync('METRICS_TOKEN', env);
  if (!loaded.ok) throw new Error(`RELAY_SECRET_METRICS_TOKEN (or _FILE) is unusable: ${loaded.error.code}`);
  return digest(`Bearer ${loaded.value.reveal()}`);
}

/** Null when the body exceeds `limit` (declared or actual) or the client gave up. Nothing is parsed here. */
function readBody(req: IncomingMessage, limit: number): Promise<Buffer | 'too_large' | null> {
  if (Number(req.headers['content-length'] ?? 0) > limit) {
    req.resume();
    return Promise.resolve('too_large');
  }
  return new Promise((resolve) => {
    let chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        chunks = [];
        resolve('too_large');
      } else chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', () => resolve(null));
    req.on('close', () => {
      if (!req.complete) resolve(null);
    });
  });
}

function extractSignedHeaders(req: IncomingMessage): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const name of SIGNED_HEADERS) {
    const value = req.headers[name];
    if (typeof value === 'string') headers[name] = value;
  }
  return headers;
}

async function readStrictJsonBody(
  req: IncomingMessage,
  limit: number,
  ctx: RequestContext,
): Promise<{ readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly reply: Reply }> {
  const body = await readBody(req, limit);
  if (body === 'too_large') {
    return { ok: false, reply: problem(appError('PAYLOAD_TOO_LARGE', { params: { limitBytes: limit } }), ctx, { connection: 'close' }) };
  }
  if (body === null) {
    return { ok: false, reply: problem(appError('VALIDATION_FAILED', { fields: [{ path: 'body', code: 'INCOMPLETE' }] }), ctx) };
  }
  try {
    const text = UTF8_DECODER.decode(body);
    return { ok: true, value: parseStrictJson(text, { maxBytes: limit, maxDepth: 8 }) };
  } catch {
    return { ok: false, reply: problem(appError('VALIDATION_FAILED', { fields: [{ path: 'body', code: 'INVALID_JSON' }] }), ctx) };
  }
}

function submitOutcomeToError(outcome: HostedIngestOutcome): AppError {
  const code = outcome.code;
  if (code === 'FEDERATION_AUTHOR_NOT_OWNED') return FEDERATION_RECORDS_ERRORS.make('FEDERATION_AUTHOR_NOT_OWNED');
  if (
    code === 'FEDERATION_NOT_ACCEPTED' ||
    code === 'FEDERATION_RECORD_TIME_INVALID' ||
    code === 'FEDERATION_TOMBSTONED' ||
    code === 'FEDERATION_TOMBSTONE_UNAUTHORIZED' ||
    code === 'FEDERATION_CHAIN_FORK'
  ) {
    return FEDERATION_INBOX_ERRORS.make(code);
  }
  if (code === 'FEDERATION_SIGNER_ROLE_INVALID') {
    return FEDERATION_PORTABLE_ERRORS.make('FEDERATION_SIGNER_ROLE_INVALID');
  }
  if (
    code === 'FED_SIGNATURE_INVALID' ||
    code === 'FEDERATION_CID_MISMATCH' ||
    code === 'FEDERATION_ENVELOPE_NOT_CANONICALIZABLE' ||
    code === 'FEDERATION_DID_UNSUPPORTED'
  ) {
    return federationSignatureErrors.make(code);
  }
  if (code === 'FORBIDDEN') {
    return appError('FORBIDDEN', outcome.reason ? { params: { reason: outcome.reason } } : undefined);
  }
  if (code === 'RATE_LIMITED') {
    return appError('RATE_LIMITED', { retryAfterMs: 1000 });
  }
  if (code === 'DEPENDENCY_UNAVAILABLE') {
    return appError('DEPENDENCY_UNAVAILABLE', { params: { dependency: 'relay_submit' } });
  }
  return appError('VALIDATION_FAILED', { fields: [{ path: 'envelope', code: code ?? 'REJECTED' }] });
}

export async function startRelay(options: {
  readonly config: RelayConfig;
  readonly clock?: Clock;
  readonly logger?: Logger;
}): Promise<RunningRelay> {
  const { config } = options;
  const clock = options.clock ?? createSystemClock();
  const correlationIds = createUuidV7Generator({ now: () => clock.now() });
  // Lines outside a request or a maintenance pass (startup, shutdown, signals) share one id per relay instance.
  const log = (options.logger ?? noopLogger).child({ module: 'relay', correlationId: correlationIds.next() });
  // Loaded before anything is opened: without them the relay does not start.
  const auditPepper = loadAuditPepper();
  const metricsToken = loadMetricsToken();
  const backupKey = config.backupDirectory === undefined ? undefined : loadBackupKey();
  const walArchived = config.backupDirectory !== undefined;
  const metrics = createMetricsRegistry();
  const requests = metrics.counter({ name: 'classrup_http_requests_total', help: 'HTTP requests by outcome and code.', labels: ['outcome', 'code'] });
  const items = metrics.counter({ name: 'classrup_federation_inbox_items_total', help: 'Inbox envelopes by outcome and code.', labels: ['outcome', 'code'] });
  const schemas = renderSchemas();
  const db = openRelayDatabase(config.databasePath, { walArchived });
  const signals = createRelaySignals({
    databasePath: config.databasePath,
    tenantId: config.tenantScope,
    clock,
    logger: log.child({ module: 'relay.signals' }),
    auditPepper,
    metrics,
    walArchived,
  });
  const readiness = createReadiness({
    storage: signals.storage,
    migrations: [...KERNEL_SQL_MIGRATIONS, ...RELAY_SQL_MIGRATIONS].map((m) => ({ id: m.id, up: () => ok() })),
    lagMs: () => signals.outboxLagMs(),
  });
  let backups: BackupRuntime | undefined;
  try {
    if (config.backupDirectory !== undefined) {
      backups = await createBackupRuntime({
        directory: config.backupDirectory,
        databasePath: config.databasePath,
        db,
        clock,
        relayId: config.tenantScope,
        logger: log,
        metrics,
        ...(backupKey ? { key: backupKey } : {}),
      });
    }
  } catch (error) {
    await signals.close();
    await db.close();
    throw error;
  }

  const allowlist = createInMemoryPeerRegistry(config.peers);
  /** A peer whose request key it has since revoked no longer authenticates. */
  const findPeer = async (keyid: string): Promise<RelayPeer | null> => {
    const peer = await allowlist.findByKeyId(keyid);
    if (!peer) return null;
    const key = didKeyEncode(peer.requestPublicKey);
    if (!key.ok || (await db.directory.isKeyRevoked(key.value, key.value, '', clock.now()))) return null;
    return peer;
  };

  const deps: RelayInboxDeps = {
    inboxUri: config.inboxUri,
    tenantScope: config.tenantScope,
    store: db.store,
    clock,
    nonces: db.nonces,
    peers: { findByKeyId: findPeer },
    quotas: db.quotas,
    blocklist: createInMemoryBlocklist(config.blocklist),
    authz: createRelayAuthz(db.directory, clock, Object.values(config.peers)),
    authzOptions: (envelope, peer) => ({ context: { envelope, statementKeys: peer.statementKeys } }),
    suspensions: db.directory,
    federationKilled: () => config.federationOff,
  };

  const publicOriginPrefix = config.inboxUri.slice(0, -INBOX_PATH.length);
  const submitUri = `${publicOriginPrefix}${SUBMIT_PATH}`;
  const blockedRelays = new Set(config.blocklist.relayIds);
  const sessionAuth = createRelaySessionAuth({
    relayId: config.inboxUri,
    tenantScope: config.tenantScope,
    sessions: db.sessions,
    directory: db.directory,
    clock,
  });
  const outbound = createOutboundSyncDispatcher({
    db,
    config,
    clock,
    logger: log.child({ module: 'relay.outbound' }),
  });

  /** Unique active peers configured with an outbound inbox URL. */
  const outboundPeerRelayIds = (): string[] => {
    const ids = new Set<string>();
    for (const peer of Object.values(config.peers)) {
      if (peer.inboxUri && !blockedRelays.has(peer.relayId)) ids.add(peer.relayId);
    }
    return [...ids];
  };

  let draining = false;
  let inFlight = 0;
  let uploads = 0;
  let degraded = false;

  async function inbox(req: IncomingMessage, ctx: RequestContext): Promise<Reply> {
    if (req.method !== 'POST') return { status: 405, body: { status: 'method_not_allowed' }, headers: { allow: 'POST' } };
    const headers = extractSignedHeaders(req);
    const refuseUnread = (error: AppError): Reply => {
      req.resume();
      return problem(error, ctx, { connection: 'close' });
    };
    if (draining) return refuseUnread(appError('DEPENDENCY_UNAVAILABLE', { params: { dependency: 'relay_draining' } }));
    // An unsigned request is refused by the pipeline anyway: do not buffer its body or give it an upload slot.
    if (Object.keys(headers).length !== SIGNED_HEADERS.length) {
      return refuseUnread(federationSignatureErrors.make('FEDERATION_REQUEST_SIGNATURE_INVALID'));
    }
    // Bounds buffered body memory: at most maxConcurrentBatches * maxBodyBytes.
    if (uploads >= config.maxConcurrentBatches) return refuseUnread(appError('RATE_LIMITED', { retryAfterMs: 1000 }));
    uploads += 1;
    try {
      const body = await readBody(req, config.maxBodyBytes);
      if (body === 'too_large') {
        return problem(appError('PAYLOAD_TOO_LARGE', { params: { limitBytes: config.maxBodyBytes } }), ctx, {
          connection: 'close',
        });
      }
      if (body === null) return problem(appError('VALIDATION_FAILED', { fields: [{ path: 'body', code: 'INCOMPLETE' }] }), ctx);
      // The signed target is the configured public URL: behind the proxy the request line cannot say it.
      const result = await ingestRelayBatch({ method: 'POST', targetUri: config.inboxUri, headers, body }, deps);
      if (!result.ok) {
        ctx.log.warn('inbox.refused', { code: result.error.code });
        return problem(result.error, ctx);
      }
      const counts: Record<string, number> = {};
      for (const item of result.value.results) {
        counts[item.status] = (counts[item.status] ?? 0) + 1;
        items.inc({ outcome: item.status, code: item.code ?? 'OK' });
      }
      ctx.log.info('inbox.batch', { relayId: result.value.relayId, replayed: result.value.replayed, counts });
      return { status: 200, body: result.value };
    } finally {
      uploads -= 1;
    }
  }

  async function authChallenge(req: IncomingMessage, ctx: RequestContext): Promise<Reply> {
    if (req.method !== 'POST') return { status: 405, body: { status: 'method_not_allowed' }, headers: { allow: 'POST' } };
    if (draining) {
      req.resume();
      return problem(appError('DEPENDENCY_UNAVAILABLE', { params: { dependency: 'relay_draining' } }), ctx, { connection: 'close' });
    }
    const parsed = await readStrictJsonBody(req, MAX_AUTH_BODY_BYTES, ctx);
    if (!parsed.ok) return parsed.reply;
    const issued = sessionAuth.issueChallenge(parsed.value);
    if (!issued.ok) return problem(issued.error, ctx);
    return { status: 200, body: issued.value };
  }

  async function authVerify(req: IncomingMessage, ctx: RequestContext): Promise<Reply> {
    if (req.method !== 'POST') return { status: 405, body: { status: 'method_not_allowed' }, headers: { allow: 'POST' } };
    if (draining) {
      req.resume();
      return problem(appError('DEPENDENCY_UNAVAILABLE', { params: { dependency: 'relay_draining' } }), ctx, { connection: 'close' });
    }
    const parsed = await readStrictJsonBody(req, MAX_AUTH_BODY_BYTES, ctx);
    if (!parsed.ok) return parsed.reply;
    const verified = await sessionAuth.verifyChallenge(parsed.value);
    if (!verified.ok) {
      ctx.log.warn('auth.verify_failed', { code: verified.error.code });
      return problem(verified.error, ctx);
    }
    ctx.log.info('auth.session_issued', { did: verified.value.did });
    return { status: 200, body: verified.value };
  }

  async function authLogout(req: IncomingMessage, ctx: RequestContext): Promise<Reply> {
    if (req.method !== 'POST') return { status: 405, body: { status: 'method_not_allowed' }, headers: { allow: 'POST' } };
    req.resume();
    const res = await sessionAuth.logout(req.headers.authorization);
    if (!res.ok) return problem(res.error, ctx, { 'www-authenticate': 'Bearer' });
    return { status: 200, body: res.value };
  }

  async function submitEnvelope(req: IncomingMessage, ctx: RequestContext): Promise<Reply> {
    if (req.method !== 'POST') return { status: 405, body: { status: 'method_not_allowed' }, headers: { allow: 'POST' } };
    const refuseUnread = (error: AppError, extraHeaders: Record<string, string> = {}): Reply => {
      req.resume();
      return problem(error, ctx, { connection: 'close', ...extraHeaders });
    };
    if (draining) return refuseUnread(appError('DEPENDENCY_UNAVAILABLE', { params: { dependency: 'relay_draining' } }));

    const authHeader = req.headers.authorization;
    const hasBearer = typeof authHeader === 'string' && authHeader.trim().startsWith('Bearer ');
    const sigHeaders = extractSignedHeaders(req);
    const hasSigHeaders = Object.keys(sigHeaders).length === SIGNED_HEADERS.length;
    if (!hasBearer && !hasSigHeaders) {
      return refuseUnread(appError('UNAUTHENTICATED'), { 'www-authenticate': 'Bearer' });
    }

    let authenticatedDid: string | undefined;
    if (hasBearer) {
      const authed = await sessionAuth.authenticateBearer(authHeader);
      if (!authed.ok) {
        return refuseUnread(authed.error, authed.error.status === 401 ? { 'www-authenticate': 'Bearer' } : {});
      }
      authenticatedDid = authed.value.did;
    }

    if (uploads >= config.maxConcurrentBatches) return refuseUnread(appError('RATE_LIMITED', { retryAfterMs: 1000 }));
    uploads += 1;
    try {
      const submitLimit = Math.min(config.maxBodyBytes, MAX_PROTOCOL_ENVELOPE_BYTES);
      const body = await readBody(req, submitLimit);
      if (body === 'too_large') {
        return problem(appError('PAYLOAD_TOO_LARGE', { params: { limitBytes: submitLimit } }), ctx, { connection: 'close' });
      }
      if (body === null) {
        return problem(appError('VALIDATION_FAILED', { fields: [{ path: 'body', code: 'INCOMPLETE' }] }), ctx);
      }

      if (authenticatedDid === undefined) {
        const verifiedReq = await verifyRequest(
          { method: 'POST', targetUri: submitUri, headers: sigHeaders, body },
          async (keyid) => {
            const decoded = didKeyDecode(keyid);
            if (!decoded.ok) return null;
            if (await db.directory.isKeyRevoked(keyid, keyid, '', clock.now())) return null;
            return { publicKey: decoded.value, kind: 'device' as const };
          },
          db.nonces,
          clock.now(),
          { profile: 'device' },
        );
        if (!verifiedReq.ok) {
          ctx.log.warn('submit.auth_failed', { code: verifiedReq.error.code });
          return problem(verifiedReq.error, ctx);
        }
        authenticatedDid = verifiedReq.value.keyid;
      }

      let bodyText: string;
      try {
        bodyText = UTF8_DECODER.decode(body);
      } catch {
        return problem(appError('VALIDATION_FAILED', { fields: [{ path: 'body', code: 'INVALID_UTF8' }] }), ctx);
      }

      const outcome = await ingestHostedEnvelope(bodyText, authenticatedDid, {
        tenantScope: config.tenantScope,
        store: db.store,
        clock,
        blocklist: deps.blocklist,
        authz: deps.authz,
        ...(deps.authzOptions ? { authzOptions: deps.authzOptions } : {}),
        ...(deps.suspensions ? { suspensions: deps.suspensions } : {}),
      });
      items.inc({ outcome: outcome.status, code: outcome.code ?? 'OK' });

      if (outcome.status === 'rejected' || outcome.status === 'quarantined') {
        ctx.log.warn('submit.rejected', { status: outcome.status, code: outcome.code });
        return problem(submitOutcomeToError(outcome), ctx);
      }

      const nowMs = clock.now();
      let queuedForPeers = 0;
      if (outcome.federateEligible && !config.federationOff) {
        for (const peerRelayId of outboundPeerRelayIds()) {
          const inserted = await db.outbox.enqueueOutbound({
            id: correlationIds.next(),
            cid: outcome.cid,
            peerRelayId,
            nowMs,
            expiresAtMs: nowMs + OUTBOX_ENTRY_TTL_MS,
          });
          if (inserted) queuedForPeers += 1;
        }
      }

      ctx.log.info('submit.envelope', { cid: outcome.cid, status: outcome.status, queuedForPeers });
      return {
        status: 200,
        body: {
          cid: outcome.cid,
          status: outcome.status,
          ...(outcome.chainGap ? { chainGap: true } : {}),
          ...(outcome.deletion ? { deletion: outcome.deletion } : {}),
          queuedForPeers,
          receipt: {
            relayId: config.tenantScope,
            cid: outcome.cid,
            receivedAt: toIso(nowMs),
            digest: computeContentDigest(body),
          },
        },
      };
    } finally {
      uploads -= 1;
    }
  }

  async function outboxPull(req: IncomingMessage, ctx: RequestContext): Promise<Reply> {
    if (req.method !== 'GET') return { status: 405, body: { status: 'method_not_allowed' }, headers: { allow: 'GET' } };
    if (config.federationOff) {
      return problem(appError('FEATURE_DISABLED', { params: { reason: 'federation_killed' } }), ctx);
    }

    // If a peer signed the pull request with RFC 9421, verify it and check the relay blocklist.
    if (req.headers['signature-input'] !== undefined || req.headers['signature'] !== undefined) {
      const sigHeaders = extractSignedHeaders(req);
      if (Object.keys(sigHeaders).length !== SIGNED_HEADERS.length) {
        return problem(federationSignatureErrors.make('FEDERATION_REQUEST_SIGNATURE_INVALID'), ctx);
      }
      let peerRelayId: string | undefined;
      const verified = await verifyRequest(
        { method: 'GET', targetUri: `${publicOriginPrefix}${req.url ?? OUTBOX_PATH}`, headers: sigHeaders, body: '' },
        async (keyid) => {
          const peer = await findPeer(keyid);
          if (!peer) return null;
          peerRelayId = peer.relayId;
          return { publicKey: peer.requestPublicKey, kind: 'peer_relay' as const };
        },
        db.nonces,
        clock.now(),
        { profile: 'relay' },
      );
      if (!verified.ok) return problem(verified.error, ctx);
      if (peerRelayId !== undefined && (await deps.blocklist.isBlocked({ relayId: peerRelayId })) !== false) {
        return problem(FEDERATION_INBOX_ERRORS.make('FEDERATION_NOT_ACCEPTED'), ctx);
      }
    }

    const parsedUrl = new URL(req.url ?? OUTBOX_PATH, 'http://localhost');
    const sinceParam = parsedUrl.searchParams.get('since') ?? undefined;
    const authorParam = parsedUrl.searchParams.get('author') ?? undefined;
    const limitParam = parsedUrl.searchParams.get('limit');
    let limit = DEFAULT_OUTBOX_LIMIT;
    if (limitParam !== null) {
      if (!/^[1-9][0-9]*$/.test(limitParam)) {
        return problem(appError('VALIDATION_FAILED', { fields: [{ path: 'limit', code: 'invalid_limit' }] }), ctx);
      }
      limit = Number(limitParam);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_OUTBOX_LIMIT) {
        return problem(appError('VALIDATION_FAILED', { fields: [{ path: 'limit', code: 'limit_out_of_range' }] }), ctx);
      }
    }
    if (authorParam !== undefined && !didKeyDecode(authorParam).ok) {
      return problem(appError('VALIDATION_FAILED', { fields: [{ path: 'author', code: 'invalid_did_key' }] }), ctx);
    }

    try {
      const page = await db.outbox.listPublic({
        ...(sinceParam !== undefined && sinceParam.length > 0 ? { since: sinceParam } : {}),
        ...(authorParam !== undefined ? { author: authorParam } : {}),
        limit,
        nowMs: clock.now(),
      });
      return { status: 200, body: page };
    } catch (error) {
      if (error instanceof Error && error.message === 'INVALID_CURSOR') {
        return problem(appError('VALIDATION_FAILED', { fields: [{ path: 'since', code: 'invalid_cursor' }] }), ctx);
      }
      throw error;
    }
  }

  /** OBS-6: database writable, migrations recorded, outbox lag under 60 s. */
  async function ready(): Promise<Reply> {
    const writable = await db.writable();
    const report = await db.exclusive(() => readiness.check());
    const isReady = !draining && writable && report.ready;
    return {
      status: isReady ? 200 : 503,
      body: { status: isReady ? 'ready' : 'not_ready', checks: { ...report.checks, storage: writable && report.checks.storage } },
    };
  }

  async function exposeMetrics(req: IncomingMessage, ctx: RequestContext): Promise<Reply> {
    if (!metricsToken) return problem(appError('NOT_FOUND'), ctx);
    if (!timingSafeEqual(digest(req.headers.authorization ?? ''), metricsToken)) {
      return problem(appError('UNAUTHENTICATED'), ctx, { 'www-authenticate': 'Bearer' });
    }
    // Refreshes the lag gauges.
    await db.exclusive(() => signals.outboxLagMs()).catch(() => undefined);
    return { status: 200, body: metrics.render(), type: PROMETHEUS_CONTENT_TYPE };
  }

  async function route(req: IncomingMessage, ctx: RequestContext): Promise<Reply> {
    const path = (req.url ?? '/').split('?', 1)[0];
    if (path === INBOX_PATH) return inbox(req, ctx);
    if (path === OUTBOX_PATH) return outboxPull(req, ctx);
    if (path === SUBMIT_PATH) return submitEnvelope(req, ctx);
    if (path === AUTH_CHALLENGE_PATH) return authChallenge(req, ctx);
    if (path === AUTH_VERIFY_PATH) return authVerify(req, ctx);
    if (path === AUTH_LOGOUT_PATH) return authLogout(req, ctx);
    if (path === '/readyz' && req.method === 'GET') return ready();
    if (path === '/metrics' && req.method === 'GET') return exposeMetrics(req, ctx);
    if (path === '/api/v1/schemas' && req.method === 'GET') return { status: 200, body: { schemas } };
    if (path === '/healthz' && req.method === 'GET') {
      try {
        await db.ping();
      } catch {
        return { status: 503, body: { status: 'unavailable' } };
      }
      return { status: 200, body: { status: degraded ? 'degraded' : 'ok' } };
    }
    return problem(appError('NOT_FOUND'), ctx);
  }

  function send(res: ServerResponse, reply: Reply): void {
    res.writeHead(reply.status, {
      'content-type': reply.type ?? 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...reply.headers,
    });
    res.end(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body));
    const code = (reply.body as { code?: unknown }).code;
    requests.inc({
      outcome: reply.status < 400 ? 'ok' : 'error',
      code: typeof code === 'string' ? code : reply.status < 400 ? 'OK' : String(reply.status),
    });
  }

  const handler: HttpHandler = Object.assign(
    (req: IncomingMessage, res: ServerResponse): void => {
      inFlight += 1;
      const correlationId = correlationIds.next();
      const ctx: RequestContext = { correlationId, log: log.child({ correlationId }) };
      route(req, ctx)
        .catch((error: unknown) => {
          ctx.log.error('http.unhandled', { error });
          return problem(appError('INTERNAL'), ctx);
        })
        .then((reply) => send(res, reply))
        .finally(() => {
          inFlight -= 1;
        });
    },
    { setDraining: (value: boolean) => void (draining = value), inFlight: () => inFlight },
  );

  /** A failed backup step degrades health but never stops maintenance or the relay. */
  async function backup(step: () => Promise<void>, rlog: Logger): Promise<void> {
    try {
      await step();
    } catch (error) {
      degraded = true;
      rlog.error('backup.failed', { error });
    }
  }

  async function maintain(mlog: Logger): Promise<MaintenanceSummary> {
    const inboxResult = await runRelayInboxMaintenance(deps);
    // Kernel storage is a second connection to the same file: keep it outside inbox transactions.
    const ticked = await db.exclusive(() => signals.tick());
    const signalsPurged = ticked.sweep?.signalsPurged ?? 0;
    const { identifiersPurged } = ticked;
    const contentExpired =
      config.recordRetentionMs === undefined ? 0 : await db.expireContent(clock.now() - config.recordRetentionMs);
    // With backups on, the WAL is archived before it is truncated.
    await db.housekeeping(clock.now(), { checkpoint: !backups });
    degraded = inboxResult.purgeOverdue > 0;
    if (backups) await backup(backups.tick, mlog);
    const summary = {
      released: inboxResult.released.length,
      // Predecessors this relay is still missing; nothing fetches them from peers yet.
      missingChains: inboxResult.fetch.length,
      purged: inboxResult.purged,
      purgeFailed: inboxResult.purgeFailed,
      prunedTombstones: inboxResult.prunedTombstones,
      prunedQuarantine: inboxResult.prunedQuarantine,
      signalsPurged,
      identifiersPurged,
      contentExpired,
    };
    if (Object.values(summary).some((count) => count > 0)) mlog.info('maintenance.completed', summary);
    if (inboxResult.purgeOverdue > 0) mlog.error('maintenance.purge_overdue', { count: inboxResult.purgeOverdue });
    return { inbox: inboxResult, signalsPurged, identifiersPurged, contentExpired };
  }

  let queue: Promise<unknown> = Promise.resolve();
  let queued = 0;
  const runMaintenance = (): Promise<MaintenanceSummary> => {
    queued += 1;
    const mlog = log.child({ module: 'relay.maintenance', correlationId: correlationIds.next() });
    const next = queue
      .then(() => maintain(mlog))
      .finally(() => {
        queued -= 1;
      });
    queue = next.catch((error: unknown) => {
      degraded = true;
      mlog.error('maintenance.failed', { error });
    });
    return next;
  };
  const tick = (): void => {
    if (queued === 0) void runMaintenance().catch(() => undefined);
  };

  // WAL archiving keeps its own cadence when maintenance runs less often. It never holds back a maintenance pass.
  let backupQueued = false;
  const backupTick = (): void => {
    if (!backups || backupQueued || queued > 0) return;
    const { tick: run } = backups;
    backupQueued = true;
    queue = queue.then(() => backup(run, log.child({ correlationId: correlationIds.next() }))).finally(() => {
      backupQueued = false;
    });
  };

  const release = async (): Promise<void> => {
    await queue;
    if (backups) await backup(backups.archiveWal, log);
    await signals.close();
    await db.close();
  };

  let server;
  try {
    server = await startHttpServer(handler, { host: config.host, port: config.port });
  } catch (error) {
    await release();
    throw error;
  }
  server.server.maxConnections = MAX_CONNECTIONS;
  const timer = setInterval(tick, config.maintenanceIntervalMs);
  const backupTimer = backups ? setInterval(backupTick, BACKUP_TICK_MS) : undefined;
  // Catch up on anything that came due while the process was down.
  tick();

  return {
    port: server.port,
    runMaintenance,
    syncOutboundPeers: () => outbound.syncAll(),
    async close() {
      clearInterval(timer);
      clearInterval(backupTimer);
      await server.close();
      await release();
    },
  };
}
