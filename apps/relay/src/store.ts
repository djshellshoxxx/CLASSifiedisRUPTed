// SQLite adapters of the relay inbox ports (node:sqlite). One connection, one writer queue: every statement
// goes through `exclusive`, so nothing can join (and be rolled back with) another caller's open transaction.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, backup, type SQLInputValue, type StatementSync } from 'node:sqlite';
import type {
  BufferedEnvelopeEntry,
  ChainKey,
  InboxChainState,
  InboxDeletionJob,
  InboxItemOutcome,
  InboxKeyRevocation,
  InboxRecord,
  InboxTombstone,
  NonceStore,
  PeerQuotaPort,
  ProtocolEnvelope,
  RelayInboxStorePort,
  RelayInboxTx,
} from '@classrup/federation';
import { KERNEL_SQL_MIGRATIONS, applyKernelMigrations, type SqlMigration } from '@classrup/kernel/node';

/** Live request nonces one peer key may hold; more than this inside the replay window is refused. */
const MAX_LIVE_NONCES_PER_KEY = 10_000;
const DEFAULT_NONCE_TTL_MS = 600_000;

/**
 * Relay tables as recorded migrations (CTR-SCH-001 SCH-5). Forward-only: never edit an applied one, add the next.
 * The first two keep IF NOT EXISTS so that a database from before they were recorded is adopted as it is.
 * Upserts keep a row's rowid, so ORDER BY rowid is first-insertion order (what the in-memory adapter does).
 */
export const RELAY_SQL_MIGRATIONS: readonly SqlMigration[] = [
  {
    id: 'relay:0001_inbox',
    sql: `
CREATE TABLE IF NOT EXISTS inbox_record (
  cid TEXT PRIMARY KEY, author TEXT NOT NULL, signer_key TEXT NOT NULL, stream TEXT NOT NULL, seq INTEGER NOT NULL,
  status TEXT NOT NULL, record_key TEXT, received_at_ms INTEGER NOT NULL, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS inbox_record_chain ON inbox_record (author, signer_key, stream, seq);
CREATE INDEX IF NOT EXISTS inbox_record_key ON inbox_record (author, record_key);
CREATE TABLE IF NOT EXISTS inbox_chain (
  author TEXT NOT NULL, signer_key TEXT NOT NULL, stream TEXT NOT NULL, data TEXT NOT NULL,
  PRIMARY KEY (author, signer_key, stream));
CREATE TABLE IF NOT EXISTS inbox_buffered (id TEXT PRIMARY KEY, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS inbox_tombstone (
  cid TEXT PRIMARY KEY, author TEXT NOT NULL, retain_until_ms INTEGER NOT NULL, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS inbox_tombstone_author ON inbox_tombstone (author);
CREATE TABLE IF NOT EXISTS inbox_quarantine (cid TEXT PRIMARY KEY, received_at_ms INTEGER NOT NULL, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS inbox_advisory (cid TEXT PRIMARY KEY, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS inbox_deletion (cid TEXT PRIMARY KEY, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS inbox_batch (
  relay_id TEXT NOT NULL, batch_id TEXT NOT NULL, body_digest TEXT NOT NULL, results TEXT,
  expires_at_ms INTEGER NOT NULL, PRIMARY KEY (relay_id, batch_id));
CREATE TABLE IF NOT EXISTS inbox_nonce (
  key_id TEXT NOT NULL, nonce TEXT NOT NULL, expires_at_ms INTEGER NOT NULL, PRIMARY KEY (key_id, nonce));
CREATE TABLE IF NOT EXISTS inbox_quota (
  relay_id TEXT PRIMARY KEY, start_ms INTEGER NOT NULL, batches INTEGER NOT NULL, envelopes INTEGER NOT NULL);
`,
  },
  {
    id: 'relay:0002_directory',
    sql: `
CREATE TABLE IF NOT EXISTS relay_key_revocation (
  author TEXT NOT NULL, revoked_key TEXT NOT NULL, effective_from_ms INTEGER NOT NULL, data TEXT NOT NULL,
  PRIMARY KEY (author, revoked_key));
CREATE TABLE IF NOT EXISTS relay_suspension (
  tenant_scope TEXT NOT NULL, subject_did TEXT NOT NULL, action_id TEXT NOT NULL, PRIMARY KEY (tenant_scope, subject_did));
CREATE TABLE IF NOT EXISTS relay_role (
  tenant_scope TEXT NOT NULL, subject_did TEXT NOT NULL, role TEXT NOT NULL, PRIMARY KEY (tenant_scope, subject_did));
`,
  },
  {
    // PRV-6 retention also strips content that is still held in the gap buffer.
    id: 'relay:0003_content_expiry_index',
    sql: `
DROP INDEX IF EXISTS inbox_record_content;
CREATE INDEX inbox_record_content ON inbox_record (received_at_ms)
  WHERE status IN ('accepted', 'buffered') AND json_type(data, '$.envelope') IS NOT NULL;
`,
  },
  {
    // Counting the V17 caps must not scan every applied tombstone.
    id: 'relay:0004_pending_tombstone_index',
    sql: `
CREATE INDEX inbox_tombstone_pending ON inbox_tombstone (author, retain_until_ms)
  WHERE json_extract(data, '$.pendingTarget') = 1;
`,
  },
  {
    // CAP-10 hashed bearer sessions, outbound federation queue, and indexed pending-tombstone target lookup.
    id: 'relay:0005_auth_and_outbound',
    sql: `
CREATE INDEX IF NOT EXISTS inbox_tombstone_pending_target ON inbox_tombstone (json_extract(data, '$.target'))
  WHERE json_extract(data, '$.pendingTarget') = 1;
CREATE TABLE IF NOT EXISTS relay_session (
  token_hash TEXT PRIMARY KEY,
  principal TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  last_used_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS relay_session_expires ON relay_session (expires_at_ms);
CREATE TABLE IF NOT EXISTS relay_outbound_queue (
  id TEXT PRIMARY KEY,
  cid TEXT NOT NULL,
  peer_relay_id TEXT NOT NULL,
  state TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  rounds_completed INTEGER NOT NULL DEFAULT 0,
  next_attempt_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  last_error_code TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS relay_outbound_active ON relay_outbound_queue (cid, peer_relay_id)
  WHERE state IN ('prepared', 'paused');
CREATE INDEX IF NOT EXISTS relay_outbound_due ON relay_outbound_queue (peer_relay_id, state, next_attempt_at_ms);
`,
  },
];

/** Expired record contents removed per maintenance pass; the rest follows on the next one. */
const CONTENT_EXPIRY_BATCH = 1000;

/** CAP-9: roles are per relay. `member` is the default and is not stored. */
export const RELAY_ROLES = ['member', 'moderator', 'operator', 'admin'] as const;
export type RelayRole = (typeof RELAY_ROLES)[number];

/** Persistent state behind the authorization ports. Every read goes to the database: no cached grants. */
export interface RelayDirectory {
  isSuspended(subjectDid: string, tenantScope: string): Promise<boolean>;
  /** Returns the action id in force: the earlier one when the subject is already suspended. */
  suspend(subjectDid: string, tenantScope: string, actionId: string): Promise<string>;
  unsuspend(subjectDid: string, tenantScope: string): Promise<void>;
  roleOf(subjectDid: string, tenantScope: string): Promise<RelayRole | undefined>;
  setRole(subjectDid: string, tenantScope: string, role: RelayRole): Promise<void>;
  /** The action id of the suspension in force, if any. */
  suspensionOf(subjectDid: string, tenantScope: string): Promise<string | undefined>;
  /** True when `author` can no longer sign with `key`. The revocation itself and its `finalCids` stay acceptable. */
  isKeyRevoked(author: string, key: string, cid: string, nowMs: number): Promise<boolean>;
}

/** Hashed opaque bearer session issued by CAP-10 `/api/v1/auth/verify`. */
export interface RelaySessionRow {
  readonly tokenHash: string;
  readonly principal: string;
  readonly createdAtMs: number;
  readonly lastUsedAtMs: number;
  readonly expiresAtMs: number;
}

export interface RelaySessionStore {
  put(session: RelaySessionRow): Promise<void>;
  get(tokenHash: string): Promise<RelaySessionRow | undefined>;
  touch(tokenHash: string, lastUsedAtMs: number): Promise<void>;
  delete(tokenHash: string): Promise<boolean>;
  purgeExpired(nowMs: number): Promise<number>;
}

export interface RelayOutboundRow {
  readonly id: string;
  readonly cid: string;
  readonly peerRelayId: string;
  readonly state: 'prepared' | 'delivered' | 'failed' | 'paused' | 'cancelled';
  readonly attempts: number;
  readonly roundsCompleted: number;
  readonly nextAttemptAtMs: number;
  readonly expiresAtMs: number;
  readonly lastErrorCode?: string;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface RelayPublicOutboxPage {
  readonly envelopes: readonly ProtocolEnvelope[];
  readonly nextCursor?: string;
}

export interface RelayOutboxStore {
  /** Cursor-paginated public accepted envelopes and unexpired author tombstones for `GET /fed/v1/outbox`. */
  listPublic(query: {
    readonly since?: string;
    readonly author?: string;
    readonly limit: number;
    readonly nowMs: number;
  }): Promise<RelayPublicOutboxPage>;
  /** Queues an outbound push for `(cid, peerRelayId)`; idempotent while active. */
  enqueueOutbound(entry: {
    readonly id: string;
    readonly cid: string;
    readonly peerRelayId: string;
    readonly nowMs: number;
    readonly expiresAtMs: number;
  }): Promise<boolean>;
  /** Lists due `prepared` outbound entries for `peerRelayId`, ordered oldest first. */
  listDueOutbound(peerRelayId: string, nowMs: number, limit: number): Promise<readonly RelayOutboundRow[]>;
  /** Resolves the signed envelope for a queued cid (returns undefined if purged/tombstoned). */
  getEnvelopeByCid(cid: string): Promise<ProtocolEnvelope | undefined>;
  markDelivered(id: string, nowMs: number): Promise<void>;
  markRetry(
    id: string,
    attempts: number,
    roundsCompleted: number,
    nextAttemptAtMs: number,
    lastErrorCode: string,
    nowMs: number,
  ): Promise<void>;
  markFailed(id: string, attempts: number, lastErrorCode: string, nowMs: number): Promise<void>;
  markCancelled(id: string, nowMs: number): Promise<void>;
  pruneExpiredOutbound(nowMs: number): Promise<number>;
}

export interface RelayDatabase {
  readonly store: RelayInboxStorePort<InboxItemOutcome>;
  readonly nonces: NonceStore;
  readonly quotas: PeerQuotaPort;
  readonly directory: RelayDirectory;
  readonly sessions: RelaySessionStore;
  readonly outbox: RelayOutboxStore;
  /** Removes the content of records received before the cutoff and keeps their stubs. Returns how many. */
  expireContent(receivedBeforeMs: number): Promise<number>;
  /** Runs `fn` while no inbox transaction is open; needed by any other writer of the same database file. */
  exclusive<R>(fn: () => R | Promise<R>): Promise<R>;
  /** Throws when the database cannot be read. */
  ping(): Promise<void>;
  /** False when a row cannot be committed (read-only or full database). */
  writable(): Promise<boolean>;
  /**
   * Drops expired nonces and truncates the WAL, so purged content does not linger in it. With a WAL archiver the
   * truncation is its job (`drainWal`): pass `checkpoint: false`.
   */
  housekeeping(nowMs: number, options?: { readonly checkpoint?: boolean }): Promise<void>;
  /** Copies the live database to `path` with SQLite's online backup API. */
  snapshot(path: string): Promise<void>;
  /**
   * Hands the whole WAL to `archive` while no one can write, then truncates it, also when `archive` throws.
   * `gap` is true when another process committed in between, so frames may have left the WAL unarchived.
   */
  drainWal(archive: (wal: Uint8Array) => Promise<void>): Promise<{ readonly gap: boolean }>;
  /** Waits for queued work, then closes the connection. */
  close(): Promise<void>;
}

type Row = Record<string, unknown>;

export function openRelayDatabase(path: string, options: { readonly walArchived?: boolean } = {}): RelayDatabase {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('PRAGMA journal_mode = WAL');
    // A peer is told "accepted" after COMMIT, so the commit must survive power loss.
    db.exec('PRAGMA synchronous = FULL');
    db.exec('PRAGMA secure_delete = ON');
    // An automatic checkpoint would let frames leave the WAL before they are archived.
    if (options.walArchived) db.exec('PRAGMA wal_autocheckpoint = 0');
    applyKernelMigrations(db, [...KERNEL_SQL_MIGRATIONS, ...RELAY_SQL_MIGRATIONS]);
  } catch (error) {
    db.close();
    throw error;
  }

  const statements = new Map<string, StatementSync>();
  const prepare = (sql: string): StatementSync => {
    let statement = statements.get(sql);
    if (!statement) statements.set(sql, (statement = db.prepare(sql)));
    return statement;
  };
  const run = (sql: string, ...params: SQLInputValue[]): number => Number(prepare(sql).run(...params).changes);
  const get = (sql: string, ...params: SQLInputValue[]): Row | undefined => prepare(sql).get(...params) as Row | undefined;
  const one = <T>(sql: string, ...params: SQLInputValue[]): T | undefined => {
    const row = get(sql, ...params);
    return row ? (JSON.parse(row['data'] as string) as T) : undefined;
  };
  const many = <T>(sql: string, ...params: SQLInputValue[]): T[] =>
    (prepare(sql).all(...params) as Row[]).map((row) => JSON.parse(row['data'] as string) as T);

  let tail: Promise<unknown> = Promise.resolve();
  const exclusive = <R>(fn: () => R | Promise<R>): Promise<R> => {
    const result = tail.then(fn);
    tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };
  const rollback = (): void => {
    try {
      db.exec('ROLLBACK');
    } catch {
      // SQLite already rolled the transaction back; keep the original error.
    }
  };
  const atomically = <R>(fn: () => R): Promise<R> =>
    exclusive(() => {
      db.exec('BEGIN IMMEDIATE');
      try {
        const value = fn();
        db.exec('COMMIT');
        return value;
      } catch (error) {
        rollback();
        throw error;
      }
    });

  const putRecord = (record: InboxRecord): void => {
    run(
      `INSERT INTO inbox_record (cid, author, signer_key, stream, seq, status, record_key, received_at_ms, data)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (cid) DO UPDATE SET author = excluded.author, signer_key = excluded.signer_key,
         stream = excluded.stream, seq = excluded.seq, status = excluded.status, record_key = excluded.record_key,
         received_at_ms = excluded.received_at_ms, data = excluded.data`,
      record.cid,
      record.author,
      record.signerKey,
      record.stream,
      record.seq,
      record.status,
      record.recordKey ?? null,
      record.provenance.receivedAtMs,
      JSON.stringify(record),
    );
  };
  const getRecord = (cid: string): InboxRecord | undefined => one('SELECT data FROM inbox_record WHERE cid = ?', cid);
  const chainParams = (key: ChainKey): [string, string, string] => [key.author, key.signerKey, key.stream];
  const stripContent = (cid: string): void => {
    const record = getRecord(cid);
    if (!record) return;
    const { envelope: _purged, ...stub } = record;
    putRecord(stub);
  };

  const tx: RelayInboxTx = {
    getRecord: async (cid) => getRecord(cid),
    findRecordsByKey: async (author, recordKey) =>
      many<InboxRecord>('SELECT data FROM inbox_record WHERE author = ? AND record_key = ? ORDER BY rowid', author, recordKey),
    findChainRecords: async (key, seqs) =>
      many<InboxRecord>(
        `SELECT data FROM inbox_record WHERE author = ? AND signer_key = ? AND stream = ?
         AND seq IN (SELECT value FROM json_each(?)) ORDER BY rowid`,
        ...chainParams(key),
        JSON.stringify(seqs),
      ),
    putRecord: async (record) => putRecord(record),
    removeRecord: async (cid) => {
      run('DELETE FROM inbox_record WHERE cid = ?', cid);
    },
    getChain: async (key) =>
      one<InboxChainState>('SELECT data FROM inbox_chain WHERE author = ? AND signer_key = ? AND stream = ?', ...chainParams(key)),
    putChain: async (key, state) => {
      run(
        `INSERT INTO inbox_chain (author, signer_key, stream, data) VALUES (?, ?, ?, ?)
         ON CONFLICT (author, signer_key, stream) DO UPDATE SET data = excluded.data`,
        ...chainParams(key),
        JSON.stringify(state),
      );
    },
    authorStats: async (author) => {
      const row = get(
        `SELECT COUNT(*) AS accepted, MIN(received_at_ms) AS anchored FROM inbox_record
         WHERE author = ? AND status <> 'buffered'`,
        author,
      );
      const acceptedCount = Number(row?.['accepted'] ?? 0);
      return { acceptedCount, ...(acceptedCount > 0 ? { anchoredAtMs: Number(row?.['anchored']) } : {}) };
    },
    listBuffered: async () => many<BufferedEnvelopeEntry>('SELECT data FROM inbox_buffered ORDER BY rowid'),
    putBuffered: async (entry) => {
      run(
        'INSERT INTO inbox_buffered (id, data) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET data = excluded.data',
        entry.id,
        JSON.stringify(entry),
      );
    },
    removeBuffered: async (ids) => {
      for (const id of ids) run('DELETE FROM inbox_buffered WHERE id = ?', id);
    },
    putQuarantine: async (row) => {
      run(
        `INSERT INTO inbox_quarantine (cid, received_at_ms, data) VALUES (?, ?, ?)
         ON CONFLICT (cid) DO UPDATE SET received_at_ms = excluded.received_at_ms, data = excluded.data`,
        row.cid,
        row.receivedAtMs,
        JSON.stringify(row),
      );
    },
    getTombstone: async (cid) => one<InboxTombstone>('SELECT data FROM inbox_tombstone WHERE cid = ?', cid),
    findTombstones: async (author) =>
      many<InboxTombstone>('SELECT data FROM inbox_tombstone WHERE author = ? ORDER BY rowid', author),
    putTombstone: async (tombstone) => {
      run(
        `INSERT INTO inbox_tombstone (cid, author, retain_until_ms, data) VALUES (?, ?, ?, ?)
         ON CONFLICT (cid) DO UPDATE SET author = excluded.author, retain_until_ms = excluded.retain_until_ms,
           data = excluded.data`,
        tombstone.cid,
        tombstone.author,
        tombstone.retainUntilMs,
        JSON.stringify(tombstone),
      );
    },
    countPendingTombstones: async (author, nowMs) => {
      const row = get(
        `SELECT COUNT(*) AS tenant, COUNT(*) FILTER (WHERE author = ?) AS issuer FROM inbox_tombstone
         WHERE json_extract(data, '$.pendingTarget') = 1 AND retain_until_ms > ?`,
        author,
        nowMs,
      );
      return { issuer: Number(row?.['issuer'] ?? 0), tenant: Number(row?.['tenant'] ?? 0) };
    },
    dropPendingTombstonesForTarget: async (targetCid, excludeAuthor) =>
      run(
        `DELETE FROM inbox_tombstone
         WHERE json_extract(data, '$.pendingTarget') = 1
           AND json_extract(data, '$.target') = ?
           AND author <> ?`,
        targetCid,
        excludeAuthor,
      ),
    putDeletion: async (job) => {
      run(
        'INSERT INTO inbox_deletion (cid, data) VALUES (?, ?) ON CONFLICT (cid) DO UPDATE SET data = excluded.data',
        job.cid,
        JSON.stringify(job),
      );
    },
    listDeletions: async () => many<InboxDeletionJob>('SELECT data FROM inbox_deletion ORDER BY rowid'),
    purgeContent: async (cid) => {
      stripContent(cid);
      run('DELETE FROM inbox_deletion WHERE cid = ?', cid);
    },
    findKeyRevocation: async (author, revokedKey) =>
      one<InboxKeyRevocation>('SELECT data FROM relay_key_revocation WHERE author = ? AND revoked_key = ?', author, revokedKey),
    putKeyRevocation: async (revocation) => {
      run(
        `INSERT INTO relay_key_revocation (author, revoked_key, effective_from_ms, data) VALUES (?, ?, ?, ?)
         ON CONFLICT (author, revoked_key) DO UPDATE SET effective_from_ms = excluded.effective_from_ms,
           data = excluded.data WHERE excluded.effective_from_ms < relay_key_revocation.effective_from_ms`,
        revocation.author,
        revocation.revokedKey,
        revocation.effectiveFromMs,
        JSON.stringify(revocation),
      );
    },
    putAdvisory: async (advisory) =>
      run(
        'INSERT INTO inbox_advisory (cid, data) VALUES (?, ?) ON CONFLICT (cid) DO NOTHING',
        advisory.cid,
        JSON.stringify(advisory),
      ) === 1,
    prune: async (nowMs, quarantineBeforeMs) => {
      const tombstones = run('DELETE FROM inbox_tombstone WHERE retain_until_ms <= ?', nowMs);
      const quarantine = run('DELETE FROM inbox_quarantine WHERE received_at_ms < ?', quarantineBeforeMs);
      run('DELETE FROM inbox_batch WHERE expires_at_ms <= ?', nowMs);
      return { tombstones, quarantine };
    },
  };

  const store: RelayInboxStorePort<InboxItemOutcome> = {
    transaction: (fn) =>
      exclusive(async () => {
        db.exec('BEGIN IMMEDIATE');
        try {
          const value = await fn(tx);
          db.exec('COMMIT');
          return value;
        } catch (error) {
          rollback();
          throw error;
        }
      }),
    getBatch: (relayId, batchId) =>
      exclusive(() => {
        const row = get('SELECT body_digest, results FROM inbox_batch WHERE relay_id = ? AND batch_id = ?', relayId, batchId);
        if (!row) return undefined;
        const results = row['results'] as string | null;
        return {
          bodyDigest: row['body_digest'] as string,
          results: results === null ? null : (JSON.parse(results) as InboxItemOutcome[]),
        };
      }),
    putBatch: (relayId, batchId, entry, expiresAtMs) =>
      exclusive(() => {
        run(
          `INSERT INTO inbox_batch (relay_id, batch_id, body_digest, results, expires_at_ms) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (relay_id, batch_id) DO UPDATE SET body_digest = excluded.body_digest,
             results = excluded.results, expires_at_ms = excluded.expires_at_ms`,
          relayId,
          batchId,
          entry.bodyDigest,
          entry.results === null ? null : JSON.stringify(entry.results),
          expiresAtMs,
        );
      }),
  };

  // Persistent, so a restart does not reopen the replay window or reset a peer's quota.
  const nonces: NonceStore = {
    checkAndInsert: (keyid, nonce, nowMs, expiresAtMs) =>
      atomically(() => {
        run('DELETE FROM inbox_nonce WHERE key_id = ? AND expires_at_ms <= ?', keyid, nowMs);
        const live = Number(get('SELECT COUNT(*) AS live FROM inbox_nonce WHERE key_id = ?', keyid)?.['live']);
        if (live >= MAX_LIVE_NONCES_PER_KEY) return false;
        return (
          run(
            'INSERT INTO inbox_nonce (key_id, nonce, expires_at_ms) VALUES (?, ?, ?) ON CONFLICT DO NOTHING',
            keyid,
            nonce,
            expiresAtMs ?? nowMs + DEFAULT_NONCE_TTL_MS,
          ) === 1
        );
      }),
  };

  const quotas: PeerQuotaPort = {
    consume: (relayId, envelopes, quota, nowMs) =>
      atomically(() => {
        const row = get('SELECT start_ms, batches, envelopes FROM inbox_quota WHERE relay_id = ?', relayId);
        const open = row !== undefined && nowMs - Number(row['start_ms']) < quota.windowMs;
        const startMs = open ? Number(row['start_ms']) : nowMs;
        const batches = (open ? Number(row['batches']) : 0) + 1;
        const total = (open ? Number(row['envelopes']) : 0) + envelopes;
        if (batches > quota.maxBatches || total > quota.maxEnvelopes) return false;
        run(
          `INSERT INTO inbox_quota (relay_id, start_ms, batches, envelopes) VALUES (?, ?, ?, ?)
           ON CONFLICT (relay_id) DO UPDATE SET start_ms = excluded.start_ms, batches = excluded.batches,
             envelopes = excluded.envelopes`,
          relayId,
          startMs,
          batches,
          total,
        );
        return true;
      }),
  };

  const directory: RelayDirectory = {
    isSuspended: (subjectDid, tenantScope) =>
      exclusive(
        () => get('SELECT 1 AS hit FROM relay_suspension WHERE tenant_scope = ? AND subject_did = ?', tenantScope, subjectDid) !== undefined,
      ),
    suspend: (subjectDid, tenantScope, actionId) =>
      atomically(() => {
        run('INSERT INTO relay_suspension (tenant_scope, subject_did, action_id) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', tenantScope, subjectDid, actionId);
        const row = get('SELECT action_id FROM relay_suspension WHERE tenant_scope = ? AND subject_did = ?', tenantScope, subjectDid);
        return row?.['action_id'] as string;
      }),
    unsuspend: (subjectDid, tenantScope) =>
      exclusive(() => {
        run('DELETE FROM relay_suspension WHERE tenant_scope = ? AND subject_did = ?', tenantScope, subjectDid);
      }),
    roleOf: (subjectDid, tenantScope) =>
      exclusive(() => {
        const row = get('SELECT role FROM relay_role WHERE tenant_scope = ? AND subject_did = ?', tenantScope, subjectDid);
        return row?.['role'] as RelayRole | undefined;
      }),
    setRole: (subjectDid, tenantScope, role) =>
      exclusive(() => {
        if (role === 'member') run('DELETE FROM relay_role WHERE tenant_scope = ? AND subject_did = ?', tenantScope, subjectDid);
        else {
          run(
            `INSERT INTO relay_role (tenant_scope, subject_did, role) VALUES (?, ?, ?)
             ON CONFLICT (tenant_scope, subject_did) DO UPDATE SET role = excluded.role`,
            tenantScope,
            subjectDid,
            role,
          );
        }
      }),
    suspensionOf: (subjectDid, tenantScope) =>
      exclusive(() => {
        const row = get('SELECT action_id FROM relay_suspension WHERE tenant_scope = ? AND subject_did = ?', tenantScope, subjectDid);
        return row?.['action_id'] as string | undefined;
      }),
    isKeyRevoked: (author, key, cid, nowMs) =>
      exclusive(() => {
        const revocation = one<InboxKeyRevocation>(
          'SELECT data FROM relay_key_revocation WHERE author = ? AND revoked_key = ? AND effective_from_ms <= ?',
          author,
          key,
          nowMs,
        );
        return revocation !== undefined && revocation.cid !== cid && !revocation.finalCids.includes(cid);
      }),
  };

  const sessions: RelaySessionStore = {
    put: (session) =>
      exclusive(() => {
        run(
          `INSERT INTO relay_session (token_hash, principal, created_at_ms, last_used_at_ms, expires_at_ms)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (token_hash) DO UPDATE SET principal = excluded.principal, last_used_at_ms = excluded.last_used_at_ms,
             expires_at_ms = excluded.expires_at_ms`,
          session.tokenHash,
          session.principal,
          session.createdAtMs,
          session.lastUsedAtMs,
          session.expiresAtMs,
        );
      }),
    get: (tokenHash) =>
      exclusive(() => {
        const row = get(
          'SELECT token_hash, principal, created_at_ms, last_used_at_ms, expires_at_ms FROM relay_session WHERE token_hash = ?',
          tokenHash,
        );
        if (!row) return undefined;
        return {
          tokenHash: String(row['token_hash']),
          principal: String(row['principal']),
          createdAtMs: Number(row['created_at_ms']),
          lastUsedAtMs: Number(row['last_used_at_ms']),
          expiresAtMs: Number(row['expires_at_ms']),
        };
      }),
    touch: (tokenHash, lastUsedAtMs) =>
      exclusive(() => {
        run('UPDATE relay_session SET last_used_at_ms = ? WHERE token_hash = ?', lastUsedAtMs, tokenHash);
      }),
    delete: (tokenHash) =>
      exclusive(() => run('DELETE FROM relay_session WHERE token_hash = ?', tokenHash) > 0),
    purgeExpired: (nowMs) =>
      exclusive(() => run('DELETE FROM relay_session WHERE expires_at_ms <= ?', nowMs)),
  };

  function encodePublicCursor(receivedAtMs: number, cid: string): string {
    return Buffer.from(JSON.stringify([receivedAtMs, cid]), 'utf8').toString('base64url');
  }

  function decodePublicCursor(cursor: string): readonly [number, string] | null {
    try {
      const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
      if (Array.isArray(parsed) && parsed.length === 2 && typeof parsed[0] === 'number' && Number.isFinite(parsed[0]) && typeof parsed[1] === 'string') {
        return [parsed[0], parsed[1]];
      }
      return null;
    } catch {
      return null;
    }
  }

  function rowToOutbound(row: Row): RelayOutboundRow {
    const lastErr = row['last_error_code'];
    return {
      id: String(row['id']),
      cid: String(row['cid']),
      peerRelayId: String(row['peer_relay_id']),
      state: String(row['state']) as RelayOutboundRow['state'],
      attempts: Number(row['attempts']),
      roundsCompleted: Number(row['rounds_completed']),
      nextAttemptAtMs: Number(row['next_attempt_at_ms']),
      expiresAtMs: Number(row['expires_at_ms']),
      ...(typeof lastErr === 'string' ? { lastErrorCode: lastErr } : {}),
      createdAtMs: Number(row['created_at_ms']),
      updatedAtMs: Number(row['updated_at_ms']),
    };
  }

  const outbox: RelayOutboxStore = {
    listPublic: ({ since, author, limit, nowMs }) =>
      exclusive(() => {
        const after = since !== undefined ? decodePublicCursor(since) : null;
        if (since !== undefined && after === null) {
          throw new Error('INVALID_CURSOR');
        }
        const entries: { receivedAtMs: number; cid: string; envelope: ProtocolEnvelope }[] = [];
        const seenCids = new Set<string>();

        const recRows = (
          author !== undefined
            ? prepare(
                `SELECT cid, received_at_ms, data FROM inbox_record
                 WHERE status = 'accepted' AND json_type(data, '$.envelope') IS NOT NULL AND author = ?`,
              ).all(author)
            : prepare(
                `SELECT cid, received_at_ms, data FROM inbox_record
                 WHERE status = 'accepted' AND json_type(data, '$.envelope') IS NOT NULL`,
              ).all()
        ) as Row[];

        for (const r of recRows) {
          const parsed = JSON.parse(String(r['data'])) as InboxRecord;
          if (!parsed.envelope || parsed.type === 'classrup.federation.tombstone/v1') continue;
          const payload = parsed.envelope.payload as Record<string, unknown>;
          if (
            parsed.type === 'classrup.bazaar.listing/v1'
              ? payload['federationOptIn'] !== true
              : payload['federationOptIn'] === false
          ) {
            continue;
          }
          const cid = String(r['cid']);
          seenCids.add(cid);
          entries.push({ receivedAtMs: Number(r['received_at_ms']), cid, envelope: parsed.envelope });
        }

        const stoneRows = (
          author !== undefined
            ? prepare(
                `SELECT cid, data FROM inbox_tombstone
                 WHERE json_extract(data, '$.pendingTarget') IS NOT 1 AND retain_until_ms > ? AND author = ?`,
              ).all(nowMs, author)
            : prepare(
                `SELECT cid, data FROM inbox_tombstone
                 WHERE json_extract(data, '$.pendingTarget') IS NOT 1 AND retain_until_ms > ?`,
              ).all(nowMs)
        ) as Row[];

        for (const r of stoneRows) {
          const cid = String(r['cid']);
          if (seenCids.has(cid)) continue;
          const parsed = JSON.parse(String(r['data'])) as InboxTombstone;
          if (!parsed.envelope) continue;
          seenCids.add(cid);
          entries.push({ receivedAtMs: parsed.receivedAtMs, cid, envelope: parsed.envelope });
        }

        entries.sort((a, b) => (a.receivedAtMs !== b.receivedAtMs ? a.receivedAtMs - b.receivedAtMs : a.cid < b.cid ? -1 : a.cid > b.cid ? 1 : 0));
        const filtered = after
          ? entries.filter((e) => e.receivedAtMs > after[0] || (e.receivedAtMs === after[0] && e.cid > after[1]))
          : entries;
        const page = filtered.slice(0, limit);
        const last = page[page.length - 1];
        const nextCursor = last ? encodePublicCursor(last.receivedAtMs, last.cid) : since;
        return {
          envelopes: page.map((e) => e.envelope),
          ...(nextCursor !== undefined ? { nextCursor } : {}),
        };
      }),
    enqueueOutbound: ({ id, cid, peerRelayId, nowMs, expiresAtMs }) =>
      atomically(
        () =>
          run(
            `INSERT INTO relay_outbound_queue
               (id, cid, peer_relay_id, state, attempts, rounds_completed, next_attempt_at_ms, expires_at_ms, created_at_ms, updated_at_ms)
             VALUES (?, ?, ?, 'prepared', 0, 0, ?, ?, ?, ?)
             ON CONFLICT (cid, peer_relay_id) WHERE state IN ('prepared', 'paused') DO NOTHING`,
            id,
            cid,
            peerRelayId,
            nowMs,
            expiresAtMs,
            nowMs,
            nowMs,
          ) === 1,
      ),
    listDueOutbound: (peerRelayId, nowMs, limit) =>
      exclusive(() => {
        const rows = prepare(
          `SELECT id, cid, peer_relay_id, state, attempts, rounds_completed, next_attempt_at_ms, expires_at_ms,
                  last_error_code, created_at_ms, updated_at_ms
           FROM relay_outbound_queue
           WHERE peer_relay_id = ? AND state = 'prepared' AND next_attempt_at_ms <= ? AND expires_at_ms > ?
           ORDER BY created_at_ms ASC, rowid ASC
           LIMIT ?`,
        ).all(peerRelayId, nowMs, nowMs, limit) as Row[];
        return rows.map(rowToOutbound);
      }),
    getEnvelopeByCid: (cid) =>
      exclusive(() => {
        const rec = getRecord(cid);
        if (rec && rec.type !== 'classrup.federation.tombstone/v1' && rec.status === 'accepted' && rec.envelope) {
          return rec.envelope;
        }
        const stone = one<InboxTombstone>('SELECT data FROM inbox_tombstone WHERE cid = ?', cid);
        return stone?.envelope;
      }),
    markDelivered: (id, nowMs) =>
      exclusive(() => {
        run("UPDATE relay_outbound_queue SET state = 'delivered', updated_at_ms = ? WHERE id = ?", nowMs, id);
      }),
    markRetry: (id, attempts, roundsCompleted, nextAttemptAtMs, lastErrorCode, nowMs) =>
      exclusive(() => {
        run(
          `UPDATE relay_outbound_queue
           SET attempts = ?, rounds_completed = ?, next_attempt_at_ms = ?, last_error_code = ?, updated_at_ms = ?
           WHERE id = ?`,
          attempts,
          roundsCompleted,
          nextAttemptAtMs,
          lastErrorCode,
          nowMs,
          id,
        );
      }),
    markFailed: (id, attempts, lastErrorCode, nowMs) =>
      exclusive(() => {
        run(
          "UPDATE relay_outbound_queue SET state = 'failed', attempts = ?, last_error_code = ?, updated_at_ms = ? WHERE id = ?",
          attempts,
          lastErrorCode,
          nowMs,
          id,
        );
      }),
    markCancelled: (id, nowMs) =>
      exclusive(() => {
        run("UPDATE relay_outbound_queue SET state = 'cancelled', updated_at_ms = ? WHERE id = ?", nowMs, id);
      }),
    pruneExpiredOutbound: (nowMs) =>
      exclusive(() =>
        run(
          "UPDATE relay_outbound_queue SET state = 'failed', last_error_code = 'EXPIRED', updated_at_ms = ? WHERE state = 'prepared' AND expires_at_ms <= ?",
          nowMs,
          nowMs,
        ),
      ),
  };

  return {
    store,
    nonces,
    quotas,
    directory,
    sessions,
    outbox,
    expireContent: (receivedBeforeMs) =>
      atomically(() => {
        const due = prepare(
          `SELECT cid FROM inbox_record WHERE status IN ('accepted', 'buffered') AND json_type(data, '$.envelope') IS NOT NULL
           AND received_at_ms < ? ORDER BY received_at_ms LIMIT ?`,
        ).all(receivedBeforeMs, CONTENT_EXPIRY_BATCH) as Row[];
        for (const row of due) stripContent(row['cid'] as string);
        return due.length;
      }),
    exclusive,
    ping: () =>
      exclusive(() => {
        get('SELECT 1 AS ok FROM inbox_quota LIMIT 1');
      }),
    writable: () =>
      atomically(() => {
        run("INSERT OR REPLACE INTO inbox_nonce (key_id, nonce, expires_at_ms) VALUES ('', 'readiness', 0)");
        run("DELETE FROM inbox_nonce WHERE key_id = '' AND nonce = 'readiness'");
        return true;
      }).catch(() => false),
    housekeeping: (nowMs, { checkpoint = true } = {}) =>
      exclusive(() => {
        run('DELETE FROM inbox_nonce WHERE expires_at_ms <= ?', nowMs);
        run('DELETE FROM relay_session WHERE expires_at_ms <= ?', nowMs);
        run(
          "UPDATE relay_outbound_queue SET state = 'failed', last_error_code = 'EXPIRED', updated_at_ms = ? WHERE state = 'prepared' AND expires_at_ms <= ?",
          nowMs,
          nowMs,
        );
        if (checkpoint) db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      }),
    snapshot: (target) =>
      exclusive(async () => {
        await backup(db, target);
      }),
    drainWal: (archive) =>
      exclusive(async () => {
        const version = (): unknown => get('PRAGMA data_version')?.['data_version'];
        const walPath = `${path}-wal`;
        let before: unknown;
        try {
          // The write lock keeps other processes from appending while the file is read.
          db.exec('BEGIN IMMEDIATE');
          try {
            before = version();
            const wal = existsSync(walPath) ? readFileSync(walPath) : undefined;
            if (wal && wal.length > 0) await archive(wal);
          } finally {
            rollback();
          }
        } finally {
          db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
        }
        return { gap: version() !== before };
      }),
    close: () => exclusive(() => db.close()),
  };
}
