// Unit of work over a driver transaction: optimistic concurrency, leases, idempotency, inbox,
// dead letters and the sync outbox. Semantics live here once so every adapter behaves identically.
import { toIso } from '../clock/clock.ts';
import { appError, type AppError } from '../errors/app-error.ts';
import { err, ok, type Result } from '../errors/result.ts';
import type { EventEnvelope } from '../events/envelope.ts';
import { digestBytes } from '../hash/canonical.ts';
import { bytesToBase64url } from './base64url.ts';
import type { BlobPrivacy, BlobRow, DeadLetterRow, DriverKind, DriverTx, IndexValues, InboxRow, MigrationRow, RecordQuery, RecordRow, SyncListQuery, SyncRow, SyncState } from './driver.ts';
import { syncMachine, type SyncEvent } from './machines.ts';

export interface StoredRecord<T = unknown> {
  readonly tenantId: string;
  readonly type: string;
  readonly id: string;
  readonly revision: number;
  readonly data: T;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PutRecordInput {
  readonly tenant: string;
  readonly type: string;
  readonly id: string;
  readonly data: unknown;
  readonly idx: IndexValues;
  /** 0 creates (must not exist); n >= 1 updates revision n (CTR-IDM-001 IDM-2). */
  readonly expectedRevision: number;
  readonly now: number;
}

export interface Lease {
  readonly resourceId: string;
  readonly holder: string;
  readonly acquiredAt: string;
  readonly expiresAt: string;
  /** Fencing counter: increases on every new acquisition of the resource. */
  readonly fence: number;
}

export interface LeaseRequest {
  readonly tenant: string;
  readonly resourceId: string;
  readonly holder: string;
  readonly now: number;
}

export interface IdempotencyRecord {
  readonly tenant: string;
  readonly actor: string;
  readonly command: string;
  readonly key: string;
  readonly requestHash: string;
  readonly status: number;
  readonly response: unknown;
  readonly createdAt: string;
  readonly expiresAt: string;
}

export interface IdempotencyKeyRef {
  readonly tenant: string;
  readonly actor: string;
  readonly command: string;
  readonly key: string;
}

/** A signed statement (CTR-FED-001 envelope); the kernel treats it as opaque JSON with cid and type. */
export interface SignedEnvelope {
  readonly cid: string;
  readonly type: string;
  readonly [field: string]: unknown;
}

export interface SyncEntry {
  readonly id: string;
  readonly tenantId: string;
  readonly destination: string;
  readonly ref: string;
  readonly envelope: SignedEnvelope;
  readonly state: SyncState;
  readonly attempts: number;
  readonly nextAttemptAt: string | null;
  readonly lastError: string | null;
  readonly receipt: unknown;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SyncTransitionPatch {
  readonly attempts?: number;
  readonly nextAttemptAt?: string | null;
  readonly lastError?: string | null;
  readonly receipt?: unknown;
}

export const DEFAULT_LEASE_TTL_MS = 15 * 60 * 1000;
const MAX_LEASE_TTL_MS = 24 * 60 * 60 * 1000;

function toStored<T>(row: RecordRow): StoredRecord<T> {
  return { tenantId: row.tenant, type: row.type, id: row.id, revision: row.revision, data: JSON.parse(row.data) as T, createdAt: row.createdAt, updatedAt: row.updatedAt };
}

function jsonText(value: unknown, what: string): string {
  const text = JSON.stringify(value);
  if (text === undefined) throw new TypeError(`${what} must be JSON-serializable`);
  return text;
}

function checkRevision(expected: number): void {
  // A rounded revision above 2^53-1 is not safe for optimistic concurrency.
  if (!Number.isSafeInteger(expected) || expected < 0) throw new RangeError('expectedRevision must be a nonnegative safe integer');
}

function casCheck(current: RecordRow | undefined, expected: number): Result<number, AppError> {
  if (expected >= 1 && !current) return err(appError('NOT_FOUND'));
  const currentRevision = current?.revision ?? 0;
  if (currentRevision !== expected) return err(appError('CONFLICT_REVISION', { params: { currentRevision } }));
  return ok(currentRevision);
}

function checkIndexValues(idx: IndexValues): void {
  // Runtime callers and archive inputs can bypass TypeScript tuple typing.
  // Require all four canonical string/null fields before any driver access.
  if (!Array.isArray(idx) || idx.length !== 4
    || [0, 1, 2, 3].some((slot) =>
      !Object.prototype.hasOwnProperty.call(idx, slot)
      || (idx[slot] !== null && typeof idx[slot] !== 'string'))) {
    throw new TypeError('record indexes must be a four-element string/null tuple');
  }
}

// Local metadata only. Legacy and portable v1 restores have unknown lineage.
function storedIncarnation(row: RecordRow | undefined): string | undefined {
  const value = row?.incarnation;
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{21}[AQgw]$/.test(value)) {
    throw new Error('Invalid stored record incarnation');
  }
  return value;
}

function recordStore(d: DriverTx) {
  return {
    listTypes(tenant: string, limit: number) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10001) throw new RangeError('Record type limit must be 1–10001');
      return d.records.listTypes(tenant, limit);
    },
    get<T = unknown>(tenant: string, type: string, id: string): StoredRecord<T> | undefined {
      const row = d.records.get(tenant, type, id);
      return row ? toStored<T>(row) : undefined;
    },
    /** Local creation marker only; absence grants no lineage authority. */
    incarnation(tenant: string, type: string, id: string): string | undefined {
      return storedIncarnation(d.records.get(tenant, type, id));
    },
    put<T = unknown>(input: PutRecordInput): Result<StoredRecord<T>, AppError> {
      checkRevision(input.expectedRevision);
      checkIndexValues(input.idx);
      const current = d.records.get(input.tenant, input.type, input.id);
      const cas = casCheck(current, input.expectedRevision);
      if (!cas.ok) return cas;
      // Revision increments must remain exact; MAX_SAFE_INTEGER + 1 cannot
      // represent all adjacent revisions, even with a valid CAS input.
      if (cas.value === Number.MAX_SAFE_INTEGER) {
        throw new RangeError('record revision would exceed the safe integer range');
      }
      const now = toIso(input.now);
      // Assign only at normal creation, never backfill or infer history on update.
      const incarnation = current
        ? storedIncarnation(current)
        : bytesToBase64url(globalThis.crypto.getRandomValues(new Uint8Array(16)));
      const row: RecordRow = {
        tenant: input.tenant,
        type: input.type,
        id: input.id,
        revision: cas.value + 1,
        ...(incarnation === undefined ? {} : { incarnation }),
        data: jsonText(input.data, 'record data'),
        // Retained caller tuples must not mutate indexes outside a versioned write.
        idx: [input.idx[0], input.idx[1], input.idx[2], input.idx[3]],
        createdAt: current?.createdAt ?? now,
        updatedAt: now,
      };
      d.records.upsert(row);
      return ok(toStored<T>(row));
    },
    remove(tenant: string, type: string, id: string, expectedRevision: number): Result<void, AppError> {
      checkRevision(expectedRevision);
      const current = d.records.get(tenant, type, id);
      if (!current) return err(appError('NOT_FOUND'));
      const cas = casCheck(current, expectedRevision);
      if (!cas.ok) return cas;
      d.records.remove(tenant, type, id);
      return ok(undefined);
    },
    query<T = unknown>(q: RecordQuery): StoredRecord<T>[] {
      // Direct kernel callers bypass typed repository pagination's 1..500 cap.
      // Negative SQL LIMIT values can remove the bound, while memory slicing
      // interprets them differently. Validate before touching any adapter.
      if (!Number.isSafeInteger(q.limit) || q.limit < 0) {
        throw new RangeError('Record query limit must be a nonnegative safe integer');
      }
      // The SQLite driver interpolates index columns and comparison operators.
      // Runtime callers can bypass the RecordQuery union types. Keep these
      // selectors canonical across memory, IndexedDB, and SQLite before any read.
      if (![0, 1, 2, 3, 4].includes(q.orderSlot)) {
        throw new TypeError('Record query orderSlot must be 0..4');
      }
      if (q.dir !== 'asc' && q.dir !== 'desc') {
        throw new TypeError('Record query direction must be asc or desc');
      }
      if (!Array.isArray(q.filters)) {
        throw new TypeError('Record query filters must be an array');
      }
      for (const filter of q.filters) {
        if (!filter || ![1, 2, 3, 4].includes(filter.slot)
          || !['eq', 'lt', 'lte', 'gt', 'gte'].includes(filter.op)
          || typeof filter.value !== 'string') {
          throw new TypeError('Record query filter must have a valid slot, operator and string value');
        }
      }
      if (q.after !== undefined
        && (!q.after || typeof q.after.id !== 'string'
          || (q.after.value !== null && typeof q.after.value !== 'string'))) {
        throw new TypeError('Record query cursor must have a string id and string/null value');
      }
      // Indexed orders contain only non-null index values. SQLite comparisons
      // against a null cursor evaluate to UNKNOWN, while memory treats null
      // as an empty string. Reject the inconsistent cursor at the boundary.
      if (q.orderSlot !== 0 && q.after !== undefined && q.after.value === null) {
        throw new TypeError('Indexed record query cursor must have a string value');
      }
      return d.records.query(q).map((r) => toStored<T>(r));
    },
    /**
     * Restores an exported record as-is (revision and timestamps kept) for import and restore (IOX-2):
     * absent ⇒ written; identical ⇒ skipped; different ⇒ CONFLICT_REVISION.
     */
    restore(rec: StoredRecord, idx: IndexValues): Result<'restored' | 'identical', AppError> {
      checkIndexValues(idx);
      // Stored revisions start at 1. Reject malformed archives before any
      // adapter read/write or an identical-record early return.
      if (!Number.isSafeInteger(rec.revision) || rec.revision < 1) {
        throw new RangeError('record revision must be a positive safe integer');
      }
      const data = jsonText(rec.data, 'record data');
      const current = d.records.get(rec.tenantId, rec.type, rec.id);
      if (current) {
        // A restore is idempotent only when the entire persisted row agrees.
        // Matching JSON/revision alone can conceal divergent timestamps or
        // stale indexes, leaving normal readers with the wrong recovered state.
        const identical = current.revision === rec.revision && current.data === data
          && current.createdAt === rec.createdAt && current.updatedAt === rec.updatedAt
          && current.idx.every((value, slot) => value === idx[slot]);
        return identical ? ok('identical')
          : err(appError('CONFLICT_REVISION', { params: { currentRevision: current.revision } }));
      }
      d.records.upsert({ tenant: rec.tenantId, type: rec.type, id: rec.id, revision: rec.revision, data, idx: [idx[0], idx[1], idx[2], idx[3]], createdAt: rec.createdAt, updatedAt: rec.updatedAt });
      return ok('restored');
    },
  };
}

function toLease(r: { resourceId: string; holder: string; acquiredAt: string; expiresAt: string; fence: number }): Lease {
  return { resourceId: r.resourceId, holder: r.holder, acquiredAt: r.acquiredAt, expiresAt: r.expiresAt, fence: r.fence };
}

function checkTtl(ttlMs: number): void {
  if (!Number.isInteger(ttlMs) || ttlMs < 1 || ttlMs > MAX_LEASE_TTL_MS) throw new RangeError('lease ttlMs must be 1 ms .. 24 h');
}

/** IDM-3: a lease is held for a proposal or cycle, never for a user. User principals are DIDs. */
export function leaseHolderRefused(): AppError {
  return appError('VALIDATION_FAILED', { fields: [{ path: 'holder', code: 'LEASE_HOLDER_IS_PRINCIPAL' }] });
}

/** Leases per CTR-IDM-001 IDM-3/IDM-8: compare-and-set acquire, renew by holder, release, expiry at expiresAt. */
function leaseStore(d: DriverTx) {
  const active = (req: { tenant: string; resourceId: string; now: number }) => {
    const row = d.leases.get(req.tenant, req.resourceId);
    return row && row.expiresAt > toIso(req.now) ? row : undefined;
  };
  return {
    get: (tenant: string, resourceId: string, now: number): Lease | undefined => {
      const row = active({ tenant, resourceId, now });
      return row ? toLease(row) : undefined;
    },
    acquire(req: LeaseRequest & { readonly ttlMs?: number }): Result<Lease, AppError> {
      const ttl = req.ttlMs ?? DEFAULT_LEASE_TTL_MS;
      checkTtl(ttl);
      if (req.holder.startsWith('did:')) return err(leaseHolderRefused());
      const held = active(req);
      if (held && held.holder !== req.holder) return err(appError('PRECONDITION_FAILED', { params: { reason: 'lease_held', resourceId: req.resourceId } }));
      const prior = d.leases.get(req.tenant, req.resourceId);
      const row = {
        tenant: req.tenant,
        resourceId: req.resourceId,
        holder: req.holder,
        acquiredAt: held ? held.acquiredAt : toIso(req.now),
        expiresAt: toIso(req.now + ttl),
        fence: held ? held.fence : (prior?.fence ?? 0) + 1,
      };
      d.leases.upsert(row);
      return ok(toLease(row));
    },
    renew(req: LeaseRequest & { readonly ttlMs?: number }): Result<Lease, AppError> {
      const ttl = req.ttlMs ?? DEFAULT_LEASE_TTL_MS;
      checkTtl(ttl);
      if (req.holder.startsWith('did:')) return err(leaseHolderRefused());
      const row = d.leases.get(req.tenant, req.resourceId);
      if (!row) return err(appError('NOT_FOUND'));
      if (row.holder !== req.holder) {
        return active(req) ? err(appError('PRECONDITION_FAILED', { params: { reason: 'lease_held', resourceId: req.resourceId } })) : err(appError('EXPIRED', { params: { resourceId: req.resourceId } }));
      }
      if (!active(req)) return err(appError('EXPIRED', { params: { resourceId: req.resourceId } }));
      const next = { ...row, expiresAt: toIso(req.now + ttl) };
      d.leases.upsert(next);
      return ok(toLease(next));
    },
    release(req: LeaseRequest): Result<void, AppError> {
      const held = active(req);
      if (!held) return ok(undefined);
      if (held.holder !== req.holder) return err(appError('PRECONDITION_FAILED', { params: { reason: 'lease_held', resourceId: req.resourceId } }));
      d.leases.upsert({ ...held, expiresAt: toIso(req.now) });
      return ok(undefined);
    },
  };
}

function idempotencyStore(d: DriverTx) {
  return {
    /** Returns the stored response unless it expired (24 h validity, IDM-1). */
    lookup(ref: IdempotencyKeyRef, now: number): IdempotencyRecord | undefined {
      const row = d.idempotency.get(ref.tenant, ref.actor, ref.command, ref.key);
      if (!row || row.expiresAt <= toIso(now)) return undefined;
      return { ...row, response: JSON.parse(row.response) as unknown };
    },
    save(rec: IdempotencyRecord): void {
      d.idempotency.upsert({ ...rec, response: jsonText(rec.response ?? null, 'idempotent response') });
    },
    purgeExpired: (now: number): number => d.idempotency.purgeExpired(toIso(now)),
  };
}

export interface PendingEvent {
  readonly seq: number;
  readonly envelope: EventEnvelope;
}

function outboxStore(d: DriverTx) {
  return {
    append(env: EventEnvelope): number {
      // Event IDs are global durable keys. SQLite already rejects duplicates,
      // while memory/IndexedDB would overwrite an existing event and its
      // sequence. Reject before any adapter write, including across tenants.
      if (d.outbox.get(env.eventId)) {
        throw new Error('outbox event id already exists');
      }
      return d.outbox.append({
        eventId: env.eventId,
        tenant: env.tenantId,
        type: env.type,
        aggregateType: env.aggregate.type,
        aggregateId: env.aggregate.id,
        revision: env.revision,
        occurredAt: env.occurredAt,
        envelope: jsonText(env, 'event envelope'),
      });
    },
    get(eventId: string): EventEnvelope | undefined {
      const row = d.outbox.get(eventId);
      return row ? (JSON.parse(row.envelope) as EventEnvelope) : undefined;
    },
    pending(consumer: string, types: readonly string[], now: number, limit: number): PendingEvent[] {
      // SQLite treats a negative LIMIT as unbounded, while memory truncates
      // from the end. Enforce the same input contract before either driver runs.
      if (!Number.isSafeInteger(limit) || limit < 0) {
        throw new RangeError('Pending outbox limit must be a nonnegative safe integer');
      }
      return d.outbox.pending({ consumer, types, now: toIso(now), limit }).map((r) => ({ seq: r.seq, envelope: JSON.parse(r.envelope) as EventEnvelope }));
    },
    oldestUndelivered(consumer: string, types: readonly string[]): EventEnvelope | undefined {
      const row = d.outbox.oldestUndelivered(consumer, types);
      return row ? (JSON.parse(row.envelope) as EventEnvelope) : undefined;
    },
    /** Deletes events older than the cutoff with their inbox rows (RET-SHORT); events held by a dead letter stay. */
    purgeBefore: (before: number): number => d.outbox.purgeBefore(toIso(before)),
  };
}

export interface InboxMark {
  readonly consumer: string;
  readonly envelope: EventEnvelope;
  readonly now: number;
}

function inboxStore(d: DriverTx) {
  const row = (m: InboxMark, status: InboxRow['status'], attempts: number, next: string | null, code: string | null): InboxRow => {
    // Enforce the same exact counter contract as sync-outbox transitions.
    // In particular, reject bad markDead counts before either durable write.
    if (!Number.isSafeInteger(attempts) || attempts < 0) {
      throw new RangeError('inbox attempts must be a nonnegative safe integer');
    }
    // Retry and dead-letter rows require primitive strings; completed rows
    // explicitly clear the error with null. Reject before either durable write.
    if (status === 'done' ? code !== null : typeof code !== 'string') {
      throw new TypeError('inbox error code must match its delivery status');
    }
    return {
      consumer: m.consumer,
      eventId: m.envelope.eventId,
      aggregateId: m.envelope.aggregate.id,
      status,
      attempts,
      nextAttemptAt: next,
      lastError: code,
      updatedAt: toIso(m.now),
    };
  };
  return {
    get(consumer: string, eventId: string): InboxRow | undefined {
      const row = d.inbox.get(consumer, eventId);
      // Never expose driver-owned rows to callers (especially memory/IndexedDB).
      // A retained read result must not mutate delivery state outside a write.
      return row ? { ...row } : undefined;
    },
    markDone: (m: InboxMark, attempts: number): void => d.inbox.upsert(row(m, 'done', attempts, null, null)),
    markRetry: (m: InboxMark, attempts: number, nextAttemptAt: number, code: string): void => d.inbox.upsert(row(m, 'retry', attempts, toIso(nextAttemptAt), code)),
    markDead(m: InboxMark, attempts: number, code: string): void {
      // Complete both admissions before either durable write. A caller that
      // catches a JSON serialization failure inside its transaction must not
      // commit a dead inbox row without the corresponding dead letter.
      const inboxRow = row(m, 'dead', attempts, null, code);
      const letterRow: DeadLetterRow = {
        consumer: m.consumer, eventId: m.envelope.eventId, tenant: m.envelope.tenantId,
        type: m.envelope.type, envelope: jsonText(m.envelope, 'envelope'),
        attempts, errorCode: code, deadAt: inboxRow.updatedAt,
      };
      d.inbox.upsert(inboxRow);
      d.deadLetters.upsert(letterRow);
    },
  };
}

export interface DeadLetter {
  readonly consumer: string;
  readonly eventId: string;
  readonly tenantId: string;
  readonly type: string;
  readonly envelope: EventEnvelope;
  readonly attempts: number;
  readonly errorCode: string;
  readonly deadAt: string;
}

function toDeadLetter(r: DeadLetterRow): DeadLetter {
  return { consumer: r.consumer, eventId: r.eventId, tenantId: r.tenant, type: r.type, envelope: JSON.parse(r.envelope) as EventEnvelope, attempts: r.attempts, errorCode: r.errorCode, deadAt: r.deadAt };
}

function deadLetterStore(d: DriverTx) {
  return {
    list(consumer: string | undefined, limit = 100): DeadLetter[] {
      // SQLite LIMIT -1 reads the entire table; memory's negative slice is
      // different but still unbounded by the caller's intended request.
      if (!Number.isSafeInteger(limit) || limit < 0) {
        throw new RangeError('Dead-letter listing limit must be a nonnegative safe integer');
      }
      return d.deadLetters.list(consumer, limit).map(toDeadLetter);
    },
    get(consumer: string, eventId: string): DeadLetter | undefined {
      const r = d.deadLetters.get(consumer, eventId);
      return r ? toDeadLetter(r) : undefined;
    },
    /** Moves a dead letter back to retry, due immediately, with attempts reset (replay primitive for EVT-6). */
    requeue(consumer: string, eventId: string, now: number): Result<void, AppError> {
      const dl = d.deadLetters.get(consumer, eventId);
      const inbox = d.inbox.get(consumer, eventId);
      if (!dl || !inbox || inbox.status !== 'dead') return err(appError('NOT_FOUND'));
      // Validate the due time before deleting a dead letter. Exceptions handled
      // inside a transaction must not leave a letter missing from a dead row.
      const dueAt = toIso(now);
      d.deadLetters.remove(consumer, eventId);
      d.inbox.upsert({ ...inbox, status: 'retry', attempts: 0, nextAttemptAt: dueAt, updatedAt: dueAt });
      return ok(undefined);
    },
    /** Deletes dead letters that died before the cutoff (30-day RET-SHORT); returns the count. */
    purgeBefore: (deadAt: number): number => d.deadLetters.purgeBefore(toIso(deadAt)),
  };
}

function toSyncEntry(r: SyncRow): SyncEntry {
  return {
    id: r.id,
    tenantId: r.tenant,
    destination: r.destination,
    ref: r.ref,
    envelope: JSON.parse(r.envelope) as SignedEnvelope,
    state: r.state,
    attempts: r.attempts,
    nextAttemptAt: r.nextAttemptAt,
    lastError: r.lastError,
    receipt: r.receipt === null ? null : (JSON.parse(r.receipt) as unknown),
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

export interface EnqueueStatement {
  readonly id: string;
  readonly tenant: string;
  readonly destination: string;
  readonly envelope: SignedEnvelope;
  readonly now: number;
}

function syncStore(d: DriverTx) {
  const checkedLimit = (limit: number): number => {
    // A negative SQL LIMIT is unlimited; memory arrays slice differently.
    // Validate at the shared boundary before querying any adapter.
    if (!Number.isSafeInteger(limit) || limit < 0) {
      throw new RangeError('Sync query limit must be a nonnegative safe integer');
    }
    return limit;
  };
  return {
    enqueue(input: EnqueueStatement): SyncEntry {
      if (typeof input.envelope.cid !== 'string' || typeof input.envelope.type !== 'string') throw new TypeError('signed envelope requires cid and type');
      // sync_outbox is keyed globally by ID, not by (tenant, ID).
      // INSERT OR REPLACE / memory upsert must never erase a previous
      // acknowledgement, retry history, or a different tenant's entry.
      if (d.sync.get(input.id)) throw new Error('sync enqueue id already exists');
      const now = toIso(input.now);
      const row: SyncRow = { id: input.id, tenant: input.tenant, destination: input.destination, ref: input.envelope.cid, envelope: jsonText(input.envelope, 'signed envelope'), state: 'prepared', attempts: 0, nextAttemptAt: null, lastError: null, receipt: null, createdAt: now, updatedAt: now };
      d.sync.upsert(row);
      return toSyncEntry(row);
    },
    get(id: string): SyncEntry | undefined {
      const r = d.sync.get(id);
      return r ? toSyncEntry(r) : undefined;
    },
    list(q: Partial<SyncListQuery> = {}): SyncEntry[] {
      // Raw callers can bypass SyncListQuery's static types. SQLite accepts
      // some non-string bind values while memory silently compares them;
      // reject malformed selectors before either adapter performs a read.
      for (const key of ['tenant', 'destination', 'ref'] as const) {
        if (q[key] !== undefined && typeof q[key] !== 'string') {
          throw new TypeError(`Sync query ${key} must be a string`);
        }
      }
      if (q.state !== undefined
        && !['prepared', 'transport_acknowledged', 'peer_accepted', 'failed'].includes(q.state)) {
        throw new TypeError('Sync query state must be a declared sync state');
      }
      return d.sync.list({ ...q, limit: checkedLimit(q.limit ?? 100) }).map(toSyncEntry);
    },
    heads(now: number, limit: number): SyncEntry[] {
      return d.sync.heads(toIso(now), checkedLimit(limit)).map(toSyncEntry);
    },
    /** Applies a declared sync-outbox transition; undeclared ones return CONFLICT_STATE. */
    transition(id: string, event: SyncEvent, patch: SyncTransitionPatch, now: number): Result<SyncEntry, AppError> {
      // Persisted retry counts must remain nonnegative, exact integers across adapters.
      // Check before reading or changing the delivery row, including for runtime callers.
      if (patch.attempts !== undefined && (!Number.isSafeInteger(patch.attempts) || patch.attempts < 0)) {
        throw new RangeError('sync attempts must be a nonnegative safe integer');
      }
      // All drivers compare due times as canonical ISO strings. Reject malformed
      // runtime values before they can indefinitely stall a prepared FIFO head.
      if (patch.nextAttemptAt !== undefined && patch.nextAttemptAt !== null) {
        const value = patch.nextAttemptAt;
        const instant = typeof value === 'string' ? Date.parse(value) : Number.NaN;
        if (!Number.isFinite(instant) || new Date(instant).toISOString() !== value) {
          throw new TypeError('sync nextAttemptAt must be a canonical ISO timestamp or null');
        }
      }
      // Delivery error metadata is persisted as a string or null in every driver.
      // Runtime callers can bypass SyncTransitionPatch's static type annotation.
      if (patch.lastError !== undefined && patch.lastError !== null && typeof patch.lastError !== 'string') {
        throw new TypeError('sync lastError must be a string or null');
      }
      const row = d.sync.get(id);
      if (!row) return err(appError('NOT_FOUND'));
      const to = syncMachine.next(row.state, event);
      if (!to.ok) return to;
      const receipt = patch.receipt === undefined ? row.receipt : jsonText(patch.receipt, 'receipt');
      const next: SyncRow = {
        ...row,
        state: to.value,
        attempts: patch.attempts ?? row.attempts,
        nextAttemptAt: patch.nextAttemptAt === undefined ? row.nextAttemptAt : patch.nextAttemptAt,
        lastError: patch.lastError === undefined ? row.lastError : patch.lastError,
        receipt,
        updatedAt: toIso(now),
      };
      d.sync.upsert(next);
      return ok(toSyncEntry(next));
    },
  };
}

export const MAX_BLOB_BYTES = 5 * 1024 * 1024;
// A SHA-256 digest is 32 bytes: 42 full base64url symbols followed by
// four data bits and two *zero* pad bits. Reject alternate noncanonical spellings.
const BLOB_REF_RE = /^blob:sha256-[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const CONTENT_TYPE_RE = /^[a-z]+\/[a-z0-9.+-]{1,90}$/;

export interface BlobInfo {
  readonly ref: string;
  readonly size: number;
  readonly contentType: string;
  readonly privacy: BlobPrivacy;
  readonly encrypted: boolean;
  readonly createdAt: string;
  readonly holders: number;
}

export interface MediaBlob extends BlobInfo {
  readonly bytes: Uint8Array;
}

export interface PutBlobInput {
  readonly tenant: string;
  /** Bytes with metadata already stripped (F10.S02.M03); ciphertext for encrypted blobs (F08). */
  readonly bytes: Uint8Array;
  readonly contentType: string;
  readonly privacy: BlobPrivacy;
  readonly encrypted?: boolean;
  readonly now: number;
}

export function isBlobRef(v: unknown): v is string {
  return typeof v === 'string' && BLOB_REF_RE.test(v);
}

/** Content address `blob:sha256-<base64url>` of the bytes (WebCrypto). */
export async function blobRefOf(bytes: Uint8Array): Promise<string> {
  return `blob:sha256-${bytesToBase64url(await digestBytes(bytes))}`;
}

function blobCheck(input: PutBlobInput, kind: DriverKind): AppError | undefined {
  if (input.bytes.byteLength > MAX_BLOB_BYTES) return appError('PAYLOAD_TOO_LARGE', { params: { limitBytes: MAX_BLOB_BYTES } });
  if (!CONTENT_TYPE_RE.test(input.contentType)) return appError('VALIDATION_FAILED', { fields: [{ path: 'contentType', code: 'INVALID_FORMAT' }] });
  if (!['P0', 'P1', 'P2', 'P3'].includes(input.privacy)) return appError('VALIDATION_FAILED', { fields: [{ path: 'privacy', code: 'INVALID_VALUE' }] });
  // A relay holds public blobs and ciphertext only (ADR-0016 §3, PRV-5).
  if (kind === 'sqlite' && input.privacy !== 'P0' && !input.encrypted) return appError('VALIDATION_FAILED', { fields: [{ path: 'privacy', code: 'PLAINTEXT_NOT_PUBLIC' }] });
  return undefined;
}

function toBlobInfo(b: BlobRow, holders: number): BlobInfo {
  return { ref: b.ref, size: b.size, contentType: b.contentType, privacy: b.privacy, encrypted: b.encrypted, createdAt: b.createdAt, holders };
}

export interface ShreddedBlob {
  readonly tenant: string;
  readonly ref: string;
}

/**
 * Content-addressed media blobs with holder-based reference counting (MediaBlob, PS-119).
 * shredded() reports pending encrypted key deletions for the current transaction state;
 * re-adding identical encrypted content in the same unit of work cancels its pending deletion;
 * an unencrypted replacement does not reuse the old encrypted object's key.
 * The key owner must act only on the successful transaction's final returned list,
 * never on an intermediate observation from a transaction that may roll back.
 */
function blobStore(d: DriverTx, kind: DriverKind) {
  // Pending key deletions reflect the final encryption state, not intermediate
  // detach/reinsert sequences for the same content address.
  const shredKey = (tenant: string, ref: string): string => JSON.stringify([tenant, ref]);
  const shredded = new Map<string, ShreddedBlob>();
  const removeBlob = (b: Pick<BlobRow, 'tenant' | 'ref' | 'encrypted'>): void => {
    d.blobs.remove(b.tenant, b.ref);
    if (b.encrypted) shredded.set(shredKey(b.tenant, b.ref), { tenant: b.tenant, ref: b.ref });
  };
  const detach = (tenant: string, ref: string, holder: string): { deleted: boolean; shred: boolean } => {
    // A no-op detach cannot be the transition from a held blob to an orphan.
    // In particular, it must not discard newly uploaded bytes before attachment.
    const before = d.blobs.holders(tenant, ref);
    d.blobs.detach(tenant, ref, holder);
    if (before === 0 || d.blobs.holders(tenant, ref) > 0) return { deleted: false, shred: false };
    const blob = d.blobs.get(tenant, ref);
    if (!blob) return { deleted: false, shred: false };
    removeBlob(blob);
    return { deleted: true, shred: blob.encrypted };
  };
  return {
    /**
     * Stores bytes under their content address. Storing identical bytes again returns the existing blob;
     * a more public class (e.g. a draft photo being published) lowers the stored class.
     */
    async put(input: PutBlobInput): Promise<Result<BlobInfo, AppError>> {
      // Admission and persistence must use the same invocation snapshot. The caller
      // can reuse its byte view or change metadata while the digest is pending.
      const admitted: PutBlobInput = {
        tenant: input.tenant, bytes: input.bytes, contentType: input.contentType,
        privacy: input.privacy, encrypted: input.encrypted === true, now: input.now,
      };
      const bad = blobCheck(admitted, kind);
      if (bad) return err(bad);
      // Uint8Array construction also copies a Node Buffer; Buffer.slice() would alias it.
      const snapshot = { ...admitted, bytes: new Uint8Array(admitted.bytes) };
      const ref = await blobRefOf(snapshot.bytes);
      const existing = d.blobs.get(snapshot.tenant, ref);
      // The same content address must not silently turn a plaintext blob into
      // supposedly encrypted content (or silently discard an encryption claim).
      // Replacing the classification requires an explicit remove/reinsert.
      if (existing && existing.encrypted !== snapshot.encrypted) {
        return err(appError('CONFLICT_STATE', { params: { reason: 'blob_encryption_mismatch', ref } }));
      }
      // The byte-derived ref does not cover MIME metadata. A conflicting type
      // must not silently retain a stale interpretation or lower privacy.
      if (existing && existing.contentType !== snapshot.contentType) {
        return err(appError('CONFLICT_STATE', { params: { reason: 'blob_content_type_mismatch', ref } }));
      }
      if (existing && snapshot.privacy < existing.privacy) d.blobs.upsert({ ...existing, privacy: snapshot.privacy });
      if (existing) {
        if (existing.encrypted) shredded.delete(shredKey(snapshot.tenant, ref));
        return ok(toBlobInfo({ ...existing, privacy: snapshot.privacy < existing.privacy ? snapshot.privacy : existing.privacy }, d.blobs.holders(snapshot.tenant, ref)));
      }
      const row: BlobRow = { tenant: snapshot.tenant, ref, bytes: snapshot.bytes, size: snapshot.bytes.byteLength, contentType: snapshot.contentType, privacy: snapshot.privacy, encrypted: snapshot.encrypted === true, createdAt: toIso(snapshot.now) };
      d.blobs.upsert(row);
      if (row.encrypted) shredded.delete(shredKey(snapshot.tenant, ref));
      return ok(toBlobInfo(row, d.blobs.holders(snapshot.tenant, ref)));
    },
    get(tenant: string, ref: string): MediaBlob | undefined {
      const b = d.blobs.get(tenant, ref);
      return b ? { ...toBlobInfo(b, d.blobs.holders(tenant, ref)), bytes: b.bytes } : undefined;
    },
    info(tenant: string, ref: string): BlobInfo | undefined {
      const b = d.blobs.get(tenant, ref);
      return b ? toBlobInfo(b, d.blobs.holders(tenant, ref)) : undefined;
    },
    /** Bounded read-only holder inventory; labels are not authenticated record references. */
    referenceCoverage(tenant: string, limit = 10000) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000) throw new RangeError('Reference coverage limit must be 1–10000');
      return d.blobs.referenceCoverage(tenant, limit);
    },
    /** Records that `holder` (e.g. `bazaar.listing/<id>`) references the blob; idempotent. */
    attach(tenant: string, ref: string, holder: string): Result<{ holders: number; present: boolean }, AppError> {
      if (!isBlobRef(ref)) return err(appError('VALIDATION_FAILED', { fields: [{ path: 'ref', code: 'INVALID_BLOB_REF' }] }));
      d.blobs.attach(tenant, ref, holder);
      return ok({ holders: d.blobs.holders(tenant, ref), present: d.blobs.get(tenant, ref) !== undefined });
    },
    /** Drops one reference; the blob is deleted with its last reference. `shred` asks the owner to delete the blob key. */
    detach,
    /** Deletes stored blobs that no record references and that were created before the cutoff. */
    collectOrphans(createdBefore: number, limit = 100): number {
      // SQLite treats LIMIT -1 as unlimited; a negative memory slice also
      // selects rows. Reject malformed limits before touching any blob.
      if (!Number.isSafeInteger(limit) || limit < 1) {
        throw new RangeError('Orphan collection limit must be a positive safe integer');
      }
      const list = d.blobs.orphans(toIso(createdBefore), limit);
      for (const o of list) removeBlob(o);
      return list.length;
    },
    /** Pending old encrypted-key deletions, including refs replaced by unencrypted content. */
    // Return detached objects: callers may mutate JS values despite readonly TS annotations.
    shredded: (): readonly ShreddedBlob[] => [...shredded.values()].map(({ tenant, ref }) => ({ tenant, ref })),
  };
}

function migrationStore(d: DriverTx) {
  const copy = (row: MigrationRow): MigrationRow => ({ id: row.id, checksum: row.checksum, appliedAt: row.appliedAt });
  return {
    list: (): MigrationRow[] => d.migrations.list().map(copy),
    insert: (row: MigrationRow): void => d.migrations.insert(copy(row)),
  };
}

export function createTx(d: DriverTx, kind: DriverKind = 'memory') {
  return {
    blobs: blobStore(d, kind),
    records: recordStore(d),
    leases: leaseStore(d),
    idempotency: idempotencyStore(d),
    outbox: outboxStore(d),
    inbox: inboxStore(d),
    deadLetters: deadLetterStore(d),
    sync: syncStore(d),
    migrations: migrationStore(d),
  };
}

/** Unit of work handed to transaction callbacks. */
export type Tx = ReturnType<typeof createTx>;
