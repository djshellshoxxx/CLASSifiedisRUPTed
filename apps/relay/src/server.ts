// The relay process: node:http in front of the inbox pipeline, SQLite behind it, maintenance on a timer.
// TLS terminates at a reverse proxy; this listener speaks plain HTTP and binds loopback unless told otherwise.
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  createInMemoryBlocklist,
  createInMemoryPeerRegistry,
  didKeyEncode,
  federationSignatureErrors,
  ingestRelayBatch,
  runRelayInboxMaintenance,
  type RelayInboxDeps,
  type RelayInboxMaintenanceResult,
  type RelayPeer,
} from '@classrup/federation';
import {
  PROBLEM_CONTENT_TYPE,
  appError,
  createSystemClock,
  noopLogger,
  toProblemJson,
  type AppError,
  type Clock,
  type Logger,
} from '@classrup/kernel';
import { startHttpServer, type HttpHandler } from '@classrup/kernel/node';
import { createRelayAuthz } from './authz.ts';
import type { RelayConfig } from './config.ts';
import { createRelaySignals, loadAuditPepper } from './signals.ts';
import { openRelayDatabase } from './store.ts';

const INBOX_PATH = '/fed/v1/inbox';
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
  /** Stops the timer, drains in-flight requests and closes the database. */
  close(): Promise<void>;
}

interface Reply {
  readonly status: number;
  readonly body: unknown;
  readonly headers?: Readonly<Record<string, string>>;
  readonly type?: string;
}

function problem(error: AppError, headers: Record<string, string> = {}): Reply {
  if (error.retryAfterMs !== undefined) headers['retry-after'] = String(Math.ceil(error.retryAfterMs / 1000));
  return { status: error.status, body: toProblemJson(error), type: PROBLEM_CONTENT_TYPE, headers };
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

export async function startRelay(options: {
  readonly config: RelayConfig;
  readonly clock?: Clock;
  readonly logger?: Logger;
}): Promise<RunningRelay> {
  const { config } = options;
  const clock = options.clock ?? createSystemClock();
  const log = options.logger ?? noopLogger;
  // Loaded before anything is opened: without it the relay does not start.
  const auditPepper = loadAuditPepper();
  const db = openRelayDatabase(config.databasePath);
  const signals = createRelaySignals({
    databasePath: config.databasePath,
    tenantId: config.tenantScope,
    clock,
    logger: log,
    auditPepper,
  });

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
    authz: createRelayAuthz(db.directory, clock),
    suspensions: db.directory,
    federationKilled: () => config.federationOff,
  };

  let draining = false;
  let inFlight = 0;
  let uploads = 0;
  let degraded = false;

  async function inbox(req: IncomingMessage): Promise<Reply> {
    if (req.method !== 'POST') return { status: 405, body: { status: 'method_not_allowed' }, headers: { allow: 'POST' } };
    const headers: Record<string, string> = {};
    for (const name of SIGNED_HEADERS) {
      const value = req.headers[name];
      if (typeof value === 'string') headers[name] = value;
    }
    const refuseUnread = (error: AppError): Reply => {
      req.resume();
      return problem(error, { connection: 'close' });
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
        return problem(appError('PAYLOAD_TOO_LARGE', { params: { limitBytes: config.maxBodyBytes } }), {
          connection: 'close',
        });
      }
      if (body === null) return problem(appError('VALIDATION_FAILED', { fields: [{ path: 'body', code: 'INCOMPLETE' }] }));
      // The signed target is the configured public URL: behind the proxy the request line cannot say it.
      const result = await ingestRelayBatch({ method: 'POST', targetUri: config.inboxUri, headers, body }, deps);
      if (!result.ok) {
        log.warn('inbox.refused', { code: result.error.code });
        return problem(result.error);
      }
      const counts: Record<string, number> = {};
      for (const item of result.value.results) counts[item.status] = (counts[item.status] ?? 0) + 1;
      log.info('inbox.batch', { relayId: result.value.relayId, replayed: result.value.replayed, counts });
      return { status: 200, body: result.value };
    } finally {
      uploads -= 1;
    }
  }

  async function route(req: IncomingMessage): Promise<Reply> {
    const path = (req.url ?? '/').split('?', 1)[0];
    if (path === INBOX_PATH) return inbox(req);
    if (path === '/healthz' && req.method === 'GET') {
      try {
        await db.ping();
      } catch {
        return { status: 503, body: { status: 'unavailable' } };
      }
      return { status: 200, body: { status: degraded ? 'degraded' : 'ok' } };
    }
    return problem(appError('NOT_FOUND'));
  }

  function send(res: ServerResponse, reply: Reply): void {
    res.writeHead(reply.status, {
      'content-type': reply.type ?? 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...reply.headers,
    });
    res.end(JSON.stringify(reply.body));
  }

  const handler: HttpHandler = Object.assign(
    (req: IncomingMessage, res: ServerResponse): void => {
      inFlight += 1;
      route(req)
        .catch((error: unknown) => {
          log.error('http.unhandled', { error });
          return problem(appError('INTERNAL'));
        })
        .then((reply) => send(res, reply))
        .finally(() => {
          inFlight -= 1;
        });
    },
    { setDraining: (value: boolean) => void (draining = value), inFlight: () => inFlight },
  );

  async function maintain(): Promise<MaintenanceSummary> {
    const inboxResult = await runRelayInboxMaintenance(deps);
    // Kernel storage is a second connection to the same file: keep it outside inbox transactions.
    const ticked = await db.exclusive(() => signals.tick());
    const signalsPurged = ticked.sweep?.signalsPurged ?? 0;
    const { identifiersPurged } = ticked;
    const contentExpired =
      config.recordRetentionMs === undefined ? 0 : await db.expireContent(clock.now() - config.recordRetentionMs);
    await db.housekeeping(clock.now());
    degraded = inboxResult.purgeOverdue > 0;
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
    if (Object.values(summary).some((count) => count > 0)) log.info('maintenance.completed', summary);
    if (inboxResult.purgeOverdue > 0) log.error('maintenance.purge_overdue', { count: inboxResult.purgeOverdue });
    return { inbox: inboxResult, signalsPurged, identifiersPurged, contentExpired };
  }

  let queue: Promise<unknown> = Promise.resolve();
  let queued = 0;
  const runMaintenance = (): Promise<MaintenanceSummary> => {
    queued += 1;
    const next = queue.then(maintain).finally(() => {
      queued -= 1;
    });
    queue = next.catch((error: unknown) => {
      degraded = true;
      log.error('maintenance.failed', { error });
    });
    return next;
  };
  const tick = (): void => {
    if (queued === 0) void runMaintenance().catch(() => undefined);
  };

  const release = async (): Promise<void> => {
    await queue;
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
  // Catch up on anything that came due while the process was down.
  tick();

  return {
    port: server.port,
    runMaintenance,
    async close() {
      clearInterval(timer);
      await server.close();
      await release();
    },
  };
}
