// F04.S02.M02 F10 privacy and IOX adapters (PS-038-07.R04, PS-038-10): ExportSectionPort `auctions.extensions`,
// DeletionPort and RetentionPurgePort, written against pure port interfaces so the package keeps its layer.
import {
  appError,
  AppErrorException,
  createSystemClock,
  isTimestamp,
  type AppError,
  type Clock,
  type RepoDef,
  type Storage,
  type StoredRecord,
  type Tx,
} from '@classrup/kernel';
import {
  EXTENSION_EXPORT_SECTION,
  EXTENSION_RETENTION_CLASS,
  EXTENSION_SCHEMA_ID,
  HOST_RETENTION_AFTER_CLOSE_DAYS,
  SNIPING_MODULE_ID,
  rulesFor,
} from './constants.ts';
import type {
  AuctionExtensionContext,
  DeletionExecuteContext,
  DeletionExecuteResult,
  DeletionPlan,
  DeletionPlanContext,
  DeletionPort,
  DeletionPseudonymizeContext,
  DeletionPseudonymizeResult,
  ExportLine,
  ExportSectionContext,
  ExportSectionInfo,
  ExportSectionPort,
  ExportSectionSnapshot,
  ImportConflict,
  ImportResult,
  ImportSectionContext,
  ImportSkipped,
  RetentionKindSpec,
  RetentionPurgePort,
  RetentionPurgeQuery,
  RetentionPurgeResult,
  RetentionPurgeSubjectQuery,
  RetentionPurgeSubjectResult,
} from './ports.ts';
import { MAX_TIMESTAMP_MS, chainStateOf, checkHistoryShape } from './rules.ts';
import {
  EXTENSION_CLASSIFICATION,
  extensionMetaRepo,
  extensionQuarantineRepo,
  extensionRecordId,
  extensionRepo,
  extensionSchema,
  quarantineRecordId,
  type ExtensionData,
  type ExtensionMeta,
  type QuarantineData,
} from './schema.ts';
import { verifyHistory } from './verify.ts';

/** Verified terms of an auction the vault holds (F04.S01.M01); imports are verified against them. */
export type TermsLookup = (tenantId: string, auctionId: string) => AuctionExtensionContext | undefined | Promise<AuctionExtensionContext | undefined>;

export interface ExtensionPrivacyOptions {
  readonly storage: Storage;
  readonly clock?: Clock | undefined;
}

export interface ExtensionImportOptions extends ExtensionPrivacyOptions {
  readonly terms: TermsLookup;
}

const PAGE = 200;
const EXTENSION_SCHEMA_FAMILY = /^classrup\.auctions\.extension\/v\d+$/;
const MAX_PURGE_LIMIT = 1000;
const DEFAULT_PURGE_LIMIT = 100;
/** Cap on retained host-signed evidence per auction (mirrors QUARANTINE_CAP_PER_AUCTION). */
const EVIDENCE_CAP = 64;

type IdxTuple = [string | null, string | null, string | null, string | null];

/** Index tuple of a record as the repository layer would compute it (slots follow declaration order). */
function idxOf<T, K extends string>(def: RepoDef<T, K>, data: T): IdxTuple {
  const v: IdxTuple = [null, null, null, null];
  for (const name of Object.keys(def.slots) as K[]) v[def.slots[name] - 1] = def.indexes[name](data) ?? null;
  return v;
}

type Filter = Parameters<Tx['records']['query']>[0]['filters'][number];

/** Every row matching `filters`, page by page, ordered by id (slot 0) or by an index slot. */
function pagedRows<T, K extends string>(tx: Tx, tenant: string, def: RepoDef<T, K>, filters: readonly Filter[], orderSlot: 0 | 1 | 2 | 3 | 4 = 0): StoredRecord<T>[] {
  const out: StoredRecord<T>[] = [];
  let after: { readonly value: string | null; readonly id: string } | undefined;
  for (;;) {
    const rows = tx.records.query<T>({ tenant, type: def.type, filters, orderSlot, dir: 'asc', limit: PAGE + 1, ...(after ? { after } : {}) });
    const items = rows.slice(0, PAGE);
    out.push(...items);
    const last = items[items.length - 1];
    if (rows.length <= PAGE || !last) return out;
    after = { value: orderSlot === 0 ? null : (idxOf(def, last.data)[orderSlot - 1] ?? null), id: last.id };
  }
}

const auctionFilter = (def: { readonly slots: { readonly auction: Filter['slot'] } }, auctionId: string): Filter => ({ slot: def.slots.auction, op: 'eq', value: auctionId });

function readAllExtensions(tx: Tx, tenant: string): StoredRecord<ExtensionData>[] {
  return pagedRows(tx, tenant, extensionRepo, []);
}

function throwOnErr<E>(res: { readonly ok: boolean; readonly error?: E }): void {
  if (!res.ok) throw new AppErrorException(res.error as never);
}

/** Rows of one auction's history that a purge counts: accepted extensions plus retained evidence (bookkeeping is not counted). */
function auctionRowCount(tx: Tx, tenant: string, auctionId: string): number {
  return (
    pagedRows(tx, tenant, extensionRepo, [auctionFilter(extensionRepo, auctionId)], extensionRepo.slots.auction).length +
    pagedRows(tx, tenant, extensionQuarantineRepo, [auctionFilter(extensionQuarantineRepo, auctionId)], extensionQuarantineRepo.slots.auction).length
  );
}

/** Removes one auction's history: extensions, retained evidence and bookkeeping, in the caller's transaction; returns the counted rows. */
function removeAuction(tx: Tx, tenant: string, auctionId: string): number {
  let removed = 0;
  for (const row of pagedRows(tx, tenant, extensionRepo, [auctionFilter(extensionRepo, auctionId)], extensionRepo.slots.auction)) {
    throwOnErr(tx.records.remove(tenant, extensionRepo.type, row.id, row.revision));
    removed += 1;
  }
  for (const row of pagedRows(tx, tenant, extensionQuarantineRepo, [auctionFilter(extensionQuarantineRepo, auctionId)], extensionQuarantineRepo.slots.auction)) {
    throwOnErr(tx.records.remove(tenant, extensionQuarantineRepo.type, row.id, row.revision));
    removed += 1;
  }
  const meta = tx.records.get<ExtensionMeta>(tenant, extensionMetaRepo.type, auctionId);
  if (meta) throwOnErr(tx.records.remove(tenant, extensionMetaRepo.type, auctionId, meta.revision));
  return removed;
}

function validationError(path: string, code: string): AppErrorException {
  return new AppErrorException(appError('VALIDATION_FAILED', { fields: [{ path, code }] }));
}

// ------------------------------------------------------------------ export and import (PS-038-10)

/**
 * Export section `auctions.extensions`: one line per Extension with its signed envelope. Import verifies every
 * signature against the host key of the terms, the rules version and the contiguity of seq; rows that fail are never
 * applied to the verified end time. Host-signed rows of a broken history are kept as read-only evidence with a warning
 * (reported in skippedInvalid); anything else is dropped. Extensions of auctions that are still open import read-only.
 */
export function createExtensionExportSectionPort(opts: ExtensionImportOptions): ExportSectionPort {
  const clock = opts.clock ?? createSystemClock();

  return {
    section(): ExportSectionInfo {
      return {
        name: EXTENSION_EXPORT_SECTION,
        moduleId: SNIPING_MODULE_ID,
        schemas: [EXTENSION_SCHEMA_ID],
        media: false,
        classifications: { [EXTENSION_SCHEMA_ID]: EXTENSION_CLASSIFICATION },
      };
    },

    async count(snapshot: ExportSectionSnapshot): Promise<number> {
      return opts.storage.read((tx) => readAllExtensions(tx, snapshot.tenantId).length);
    },

    async *lines(snapshot: ExportSectionSnapshot, _ctx: ExportSectionContext): AsyncIterable<ExportLine> {
      const rows = await opts.storage.read((tx) => readAllExtensions(tx, snapshot.tenantId));
      for (const r of rows) yield { schema: EXTENSION_SCHEMA_ID, record: { ...r.data, revision: r.revision } };
    },

    async importLines(lines: AsyncIterable<{ readonly schema: string; readonly record: unknown }>, ctx: ImportSectionContext): Promise<ImportResult> {
      const skippedInvalid: ImportSkipped[] = [];
      const byAuction = new Map<string, ExtensionData[]>();
      for await (const line of lines) {
        if (line.schema !== EXTENSION_SCHEMA_ID) {
          if (EXTENSION_SCHEMA_FAMILY.test(line.schema)) skippedInvalid.push({ reason: 'UNSUPPORTED_SCHEMA_VERSION' });
          continue;
        }
        const raw = line.record;
        if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
          skippedInvalid.push({ reason: 'INVALID_RECORD' });
          continue;
        }
        const { revision: _revision, ...rest } = raw as Record<string, unknown>;
        const parsed = extensionSchema.safeParse({ ...rest, tenantId: ctx.tenantId });
        if (!parsed.success) {
          skippedInvalid.push({ reason: 'INVALID_RECORD' });
          continue;
        }
        const list = byAuction.get(parsed.data.auctionId) ?? [];
        list.push(parsed.data);
        byAuction.set(parsed.data.auctionId, list);
      }

      let imported = 0;
      let skippedIdentical = 0;
      const conflicts: ImportConflict[] = [];
      const writes: { readonly auctionId: string; readonly accepted: ExtensionData[]; readonly evidence: ExtensionData[]; readonly terms: AuctionExtensionContext }[] = [];

      for (const [auctionId, imports] of byAuction) {
        const terms = await opts.terms(ctx.tenantId, auctionId);
        const key = (seq: number): string => `${auctionId}:${seq}`;
        if (!terms || !rulesFor(terms.softCloseRulesVersion)) {
          for (const r of imports) skippedInvalid.push({ key: key(r.seq), reason: terms ? 'AUCTIONS_EXTENSION_INVALID' : 'NO_TERMS' });
          continue;
        }
        const existing = await opts.storage.read((tx) => pagedRows(tx, ctx.tenantId, extensionRepo, [auctionFilter(extensionRepo, auctionId)], extensionRepo.slots.auction));
        const bySeq = new Map(existing.map((r) => [r.data.seq, r.data]));
        const fresh: ExtensionData[] = [];
        const seen = new Set<number>();
        for (const r of [...imports].sort((a, b) => a.seq - b.seq)) {
          const have = bySeq.get(r.seq);
          if (have) {
            if (have.statementCid === r.statementCid) skippedIdentical += 1;
            else conflicts.push({ key: key(r.seq), id: have.id, reason: 'CONFLICT' });
            continue;
          }
          if (seen.has(r.seq)) {
            skippedInvalid.push({ key: key(r.seq), reason: 'DUPLICATE_SEQ' });
            continue;
          }
          seen.add(r.seq);
          fresh.push(r);
        }
        if (fresh.length === 0) continue;
        const start = chainStateOf(terms.scheduledEndsAt, existing.map((r) => r.data));
        const verdict = verifyHistory(terms, start, fresh);
        const evidence: ExtensionData[] = [];
        for (const rej of verdict.rejected) {
          skippedInvalid.push({ key: key(rej.row.seq), reason: 'AUCTIONS_EXTENSION_INVALID' });
          if (rej.hostSigned && evidence.length < EVIDENCE_CAP) evidence.push(rej.row);
        }
        imported += verdict.accepted.length;
        if (verdict.accepted.length > 0 || evidence.length > 0) writes.push({ auctionId, accepted: [...verdict.accepted], evidence, terms });
      }

      if (!ctx.dryRun && writes.length > 0) {
        const nowIso = clock.iso();
        const res = await opts.storage.transaction((tx) => {
          for (const w of writes) {
            for (const row of w.accepted) {
              const put = tx.records.put({ tenant: ctx.tenantId, type: extensionRepo.type, id: extensionRecordId(w.auctionId, row.seq), data: row, idx: idxOf(extensionRepo, row), expectedRevision: 0, now: clock.now() });
              if (!put.ok) return put;
            }
            for (const row of w.evidence) {
              const q: QuarantineData = { auctionId: w.auctionId, statementCid: row.statementCid, seq: row.seq, reason: 'import_broken_history', receivedAt: nowIso, envelope: row.envelope };
              const id = quarantineRecordId(w.auctionId, row.statementCid);
              if (tx.records.get(ctx.tenantId, extensionQuarantineRepo.type, id)) continue;
              const put = tx.records.put({ tenant: ctx.tenantId, type: extensionQuarantineRepo.type, id, data: q, idx: idxOf(extensionQuarantineRepo, q), expectedRevision: 0, now: clock.now() });
              if (!put.ok) return put;
            }
            const metaRow = tx.records.get<ExtensionMeta>(ctx.tenantId, extensionMetaRepo.type, w.auctionId);
            const closed = w.terms.status === 'closed';
            if (w.accepted.length === 0) {
              // Evidence without any accepted extension still needs its own retention anchor, or it would never be purged.
              if (!metaRow && w.evidence.length > 0) {
                const anchor: ExtensionMeta = { auctionId: w.auctionId, final: closed, ...(closed ? { finalizedAt: nowIso } : {}), readOnlyImport: !closed, extensionCount: 0, anchorAt: nowIso };
                const put = tx.records.put({ tenant: ctx.tenantId, type: extensionMetaRepo.type, id: w.auctionId, data: anchor, idx: idxOf(extensionMetaRepo, anchor), expectedRevision: 0, now: clock.now() });
                if (!put.ok) return put;
              }
              continue;
            }
            const stored = readStoredCount(tx, ctx.tenantId, w.auctionId);
            const last = w.accepted[w.accepted.length - 1] as ExtensionData;
            const anchorAt = metaRow && metaRow.data.anchorAt > last.hostTime ? metaRow.data.anchorAt : last.hostTime;
            const meta: ExtensionMeta = {
              auctionId: w.auctionId,
              final: metaRow?.data.final === true || closed,
              ...(metaRow?.data.finalizedAt !== undefined ? { finalizedAt: metaRow.data.finalizedAt } : closed ? { finalizedAt: nowIso } : {}),
              // A history of a still open auction stays read-only until the host confirms current state with a live statement.
              readOnlyImport: !closed,
              extensionCount: stored,
              anchorAt,
            };
            const put = tx.records.put({ tenant: ctx.tenantId, type: extensionMetaRepo.type, id: w.auctionId, data: meta, idx: idxOf(extensionMetaRepo, meta), expectedRevision: metaRow?.revision ?? 0, now: clock.now() });
            if (!put.ok) return put;
          }
          return { ok: true as const, value: undefined };
        });
        if (!res.ok) throw new AppErrorException(res.error);
      }
      return { imported, skippedIdentical, conflicts, skippedInvalid };
    },
  };
}

function readStoredCount(tx: Tx, tenant: string, auctionId: string): number {
  return pagedRows(tx, tenant, extensionRepo, [auctionFilter(extensionRepo, auctionId)], extensionRepo.slots.auction).length;
}

/**
 * Host restore check (IOX-3/IOX-7, T14): after restoring a relay backup, every auction history must still be contiguous
 * and signature-valid. Returns the auctions whose stored history fails; empty means the restore is sound.
 */
export async function verifyRestoredHistories(
  storage: Storage,
  tenantId: string,
  terms: TermsLookup,
): Promise<readonly { readonly auctionId: string; readonly issue: string }[]> {
  const rows = await storage.read((tx) => readAllExtensions(tx, tenantId).map((r) => r.data));
  const byAuction = new Map<string, ExtensionData[]>();
  for (const r of rows) byAuction.set(r.auctionId, [...(byAuction.get(r.auctionId) ?? []), r]);
  const problems: { auctionId: string; issue: string }[] = [];
  for (const [auctionId, list] of byAuction) {
    const t = await terms(tenantId, auctionId);
    const rules = t ? rulesFor(t.softCloseRulesVersion) : undefined;
    if (!t || !rules) {
      problems.push({ auctionId, issue: t ? 'rules_unknown' : 'no_terms' });
      continue;
    }
    const ordered = [...list].sort((a, b) => a.seq - b.seq);
    const shape = checkHistoryShape(t.scheduledEndsAt, rules, t.termsCid, ordered);
    if (!shape.ok) {
      problems.push({ auctionId, issue: shape.error.issue });
      continue;
    }
    const verdict = verifyHistory(t, chainStateOf(t.scheduledEndsAt, []), ordered);
    const bad = verdict.rejected[0];
    if (bad) problems.push({ auctionId, issue: bad.reason });
  }
  return problems;
}

// ------------------------------------------------------------------ deletion (PS-038-07.R04)

export interface ExtensionDeletionOptions {
  readonly storage: Storage;
  /**
   * Where the port is registered. A vault holds the erased principal's cached histories, so its whole tenant is theirs and
   * is deleted. A host serves public host-signed evidence under its own published retention (90 days after close), which a
   * principal's deletion request does not touch: the host variant plans and deletes nothing. Required, so a composition
   * root has to decide (fail closed): registering the vault variant on a host would wipe its evidence.
   */
  readonly role: 'vault' | 'host';
}

/**
 * Deletes the cached histories of a vault; extensions hold no DIDs, so there is nothing to pseudonymize and `did` is
 * not needed (the tenant is the erased principal's vault). `keepEvidence` does not change the plan: the spec of this
 * module deletes the cached histories unconditionally (PS-038-07.R04, T20), and they are public, re-fetchable evidence.
 */
export function createExtensionDeletionPort(opts: ExtensionDeletionOptions): DeletionPort {
  if (opts.role !== 'vault' && opts.role !== 'host') throw validationError('role', 'INVALID_ROLE');
  const isHost = opts.role === 'host';
  return {
    plan(_ctx: DeletionPlanContext): DeletionPlan {
      return {
        moduleId: SNIPING_MODULE_ID,
        willDelete: isHost ? [] : ['auctions.extension (cached histories)', 'auctions.extension_quarantine', 'auctions.extension_meta'],
        willPseudonymize: [],
        blockers: [],
        steps: isHost ? [] : ['purge'],
      };
    },

    async execute(ctx: DeletionExecuteContext): Promise<DeletionExecuteResult> {
      if (isHost || ctx.step !== 'purge') return { done: true, counts: {} };
      const res = await opts.storage.transaction((tx) => {
        let deleted = 0;
        for (const def of [extensionRepo, extensionQuarantineRepo, extensionMetaRepo] as const) {
          for (const row of pagedRows(tx, ctx.tenantId, def as RepoDef<unknown, string>, [])) {
            const rem = tx.records.remove(ctx.tenantId, def.type, row.id, row.revision);
            if (!rem.ok) return rem;
            deleted += 1;
          }
        }
        return { ok: true as const, value: deleted };
      });
      if (!res.ok) throw new AppErrorException(res.error);
      return { done: true, counts: { deleted: res.value } };
    },

    pseudonymize(_ctx: DeletionPseudonymizeContext): DeletionPseudonymizeResult {
      return { count: 0 };
    },
  };
}

// ------------------------------------------------------------------ retention (RET-EVIDENCE)

const DAY_MS = 86_400_000;
const MIN_TIMESTAMP_MS = Date.parse('0000-01-01T00:00:00.000Z');

/**
 * The `olderThan` cutoff for the host default retention of 90 days after close: purge with it through
 * createExtensionRetentionPurgePort on the host. The retention anchor of a closed auction is its finalization time.
 */
export function hostRetentionCutoffIso(nowMs: number): string {
  if (!Number.isFinite(nowMs)) throw validationError('now', 'INVALID_TIMESTAMP');
  const cutoffMs = nowMs - HOST_RETENTION_AFTER_CLOSE_DAYS * DAY_MS;
  if (!Number.isFinite(cutoffMs) || cutoffMs < MIN_TIMESTAMP_MS || cutoffMs > MAX_TIMESTAMP_MS) {
    throw validationError('now', 'INVALID_TIMESTAMP');
  }
  const iso = new Date(cutoffMs).toISOString();
  if (!isTimestamp(iso)) throw validationError('now', 'INVALID_TIMESTAMP');
  return iso;
}

export interface ExtensionRetentionOptions {
  readonly storage: Storage;
  readonly tenantId: string;
}

/**
 * RET-EVIDENCE purge. Whole auction histories are purged together (never a prefix) so that seq stays contiguous for
 * everything that is kept. `limit` bounds the rows removed per call (extensions and retained evidence): a history that
 * would cross the limit waits for the next call, except the first one, which is always removed whole so that every call
 * makes progress. Implementation-specific reading of the F10.S01.M02 limit: one call can therefore exceed it by the size
 * of a single history. `nextCursor` is a marker that more is due, not a position.
 */
export function createExtensionRetentionPurgePort(opts: ExtensionRetentionOptions): RetentionPurgePort {
  const checkLimit = (limit: number | undefined): number => {
    if (limit === undefined) return DEFAULT_PURGE_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PURGE_LIMIT) throw validationError('limit', 'OUT_OF_RANGE');
    return limit;
  };
  return {
    kinds(): readonly RetentionKindSpec[] {
      return [{ kind: extensionRepo.type, class: EXTENSION_RETENTION_CLASS, anchorField: 'anchorAt' }];
    },

    async purge(q: RetentionPurgeQuery): Promise<RetentionPurgeResult> {
      if (q.kind !== extensionRepo.type) throw validationError('kind', 'UNKNOWN_KIND');
      if (!isTimestamp(q.olderThan)) throw validationError('olderThan', 'INVALID_TIMESTAMP');
      const limit = checkLimit(q.limit);
      const res = await opts.storage.transaction<{ purged: number; more: boolean }, AppError>((tx) => {
        let purged = 0;
        let more = false;
        const metas = tx.records.query<ExtensionMeta>({
          tenant: opts.tenantId,
          type: extensionMetaRepo.type,
          filters: [{ slot: extensionMetaRepo.slots.anchorAt, op: 'lt', value: q.olderThan }],
          orderSlot: extensionMetaRepo.slots.anchorAt,
          dir: 'asc',
          limit: limit + 1,
        });
        for (const meta of metas) {
          // Whole histories only. After the first one an auction that would push the call past `limit` waits for the next
          // call, so the limit is exceeded only by the first history (at most 30 extensions plus retained evidence).
          if (purged >= limit || (purged > 0 && purged + auctionRowCount(tx, opts.tenantId, meta.id) > limit)) {
            more = true;
            break;
          }
          purged += removeAuction(tx, opts.tenantId, meta.id);
        }
        if (metas.length > limit) more = true;
        return { ok: true as const, value: { purged, more } };
      });
      if (!res.ok) throw new AppErrorException(res.error);
      return { purged: res.value.purged, rolledUp: 0, skippedHeld: 0, ...(res.value.more ? { nextCursor: 'more' } : {}) };
    },

    async purgeSubject(q: RetentionPurgeSubjectQuery): Promise<RetentionPurgeSubjectResult> {
      checkLimit(q.limit);
      const { kind, ref } = q.subject;
      if (typeof ref !== 'string' || ref.length < 1 || ref.length > 128) throw validationError('subject.ref', 'INVALID_REF');
      // Extensions hold no author or mailbox identities, so only a record subject (an auction id) can match.
      if (kind !== 'record') return { purged: 0, sealed: 0 };
      const res = await opts.storage.transaction<number, AppError>((tx) => ({ ok: true as const, value: removeAuction(tx, opts.tenantId, ref) }));
      if (!res.ok) throw new AppErrorException(res.error);
      return { purged: res.value, sealed: 0 };
    },
  };
}
