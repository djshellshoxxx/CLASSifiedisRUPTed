// SQLite adapters of the relay inbox ports (node:sqlite). One connection, one writer queue: every statement
// goes through `exclusive`, so nothing can join (and be rolled back with) another caller's open transaction.
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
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
  RelayInboxStorePort,
  RelayInboxTx,
} from '@classrup/federation';

/** Live request nonces one peer key may hold; more than this inside the replay window is refused. */
const MAX_LIVE_NONCES_PER_KEY = 10_000;
const DEFAULT_NONCE_TTL_MS = 600_000;

// Upserts keep a row's rowid, so ORDER BY rowid is first-insertion order (what the in-memory adapter does).
const SCHEMA = `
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
CREATE INDEX IF NOT EXISTS inbox_record_content ON inbox_record (received_at_ms)
  WHERE status = 'accepted' AND json_type(data, '$.envelope') IS NOT NULL;
CREATE TABLE IF NOT EXISTS relay_key_revocation (
  author TEXT NOT NULL, revoked_key TEXT NOT NULL, effective_from_ms INTEGER NOT NULL, data TEXT NOT NULL,
  PRIMARY KEY (author, revoked_key));
CREATE TABLE IF NOT EXISTS relay_suspension (
  tenant_scope TEXT NOT NULL, subject_did TEXT NOT NULL, action_id TEXT NOT NULL, PRIMARY KEY (tenant_scope, subject_did));
CREATE TABLE IF NOT EXISTS relay_role (
  tenant_scope TEXT NOT NULL, subject_did TEXT NOT NULL, role TEXT NOT NULL, PRIMARY KEY (tenant_scope, subject_did));
`;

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
  /** True when `author` can no longer sign with `key`. The revocation itself and its `finalCids` stay acceptable. */
  isKeyRevoked(author: string, key: string, cid: string, nowMs: number): Promise<boolean>;
}

export interface RelayDatabase {
  readonly store: RelayInboxStorePort<InboxItemOutcome>;
  readonly nonces: NonceStore;
  readonly quotas: PeerQuotaPort;
  readonly directory: RelayDirectory;
  /** Removes the content of records received before the cutoff and keeps their stubs. Returns how many. */
  expireContent(receivedBeforeMs: number): Promise<number>;
  /** Runs `fn` while no inbox transaction is open; needed by any other writer of the same database file. */
  exclusive<R>(fn: () => R | Promise<R>): Promise<R>;
  /** Throws when the database cannot be read. */
  ping(): Promise<void>;
  /** Drops expired nonces and truncates the WAL, so purged content does not linger in it. */
  housekeeping(nowMs: number): Promise<void>;
  /** Waits for queued work, then closes the connection. */
  close(): Promise<void>;
}

type Row = Record<string, unknown>;

export function openRelayDatabase(path: string): RelayDatabase {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('PRAGMA journal_mode = WAL');
    // A peer is told "accepted" after COMMIT, so the commit must survive power loss.
    db.exec('PRAGMA synchronous = FULL');
    db.exec('PRAGMA secure_delete = ON');
    db.exec(SCHEMA);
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

  return {
    store,
    nonces,
    quotas,
    directory,
    expireContent: (receivedBeforeMs) =>
      atomically(() => {
        const due = prepare(
          `SELECT cid FROM inbox_record WHERE status = 'accepted' AND json_type(data, '$.envelope') IS NOT NULL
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
    housekeeping: (nowMs) =>
      exclusive(() => {
        run('DELETE FROM inbox_nonce WHERE expires_at_ms <= ?', nowMs);
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      }),
    close: () => exclusive(() => db.close()),
  };
}
