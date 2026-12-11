// F15.S04.M02 F10 privacy & IOX adapters (ExportSectionPort, DeletionPort, RetentionPurgePort)
// implemented via pure interfaces without importing @classrup/privacy (both are Layer 1).
import {
  appError,
  AppErrorException,
  createSystemClock,
  type Clock,
  type Storage,
} from '@classrup/kernel';
import { registry as compiledRegistry, type Registry } from '../feature/index.ts';
import type {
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
import {
  indexFlagRegistry,
  isCoreKey,
  isKnownFlagKey,
  planFlagMutation,
  type StoredFlagRule,
} from './rules.ts';
import { buildMirrorData, type FlagRuntime } from './runtime.ts';
import {
  BETA_ROLES,
  FLAG_SETTING_SCHEMA_ID,
  FLAGS_MODULE_ID,
  VAULT_FLAG_SETTING_CLASSIFICATION,
  flagMirrorRecordId,
  flagMirrorRepo,
  flagSettingCompatibleSchema,
  flagSettingRecordId,
  flagSettingRepo,
  type BetaRole,
  type FlagMirror,
  type FlagSetting,
  type FlagValue,
} from './schema.ts';

const KNOWN_ROLES: ReadonlySet<string> = new Set(BETA_ROLES);

export interface FlagPrivacyAdapterOptions {
  readonly storage: Storage;
  readonly registry?: Registry | undefined;
  readonly runtime?: FlagRuntime | undefined;
  readonly clock?: Clock | undefined;
}

async function readVaultSettings(storage: Storage, tenantId: string): Promise<FlagSetting[]> {
  return storage.read((tx) => {
    const scopeSlot = flagSettingRepo.slots.scope;
    const out: FlagSetting[] = [];
    let after: { readonly value: string | null; readonly id: string } | undefined;
    const limit = 200;
    for (;;) {
      const rows = tx.records.query<FlagSetting>({
        tenant: tenantId,
        type: flagSettingRepo.type,
        filters: [{ slot: scopeSlot, op: 'eq', value: 'vault' }],
        orderSlot: 0,
        dir: 'asc',
        limit: limit + 1,
        ...(after ? { after } : {}),
      });
      const items = rows.slice(0, limit);
      for (const r of items) {
        const compat = flagSettingCompatibleSchema.safeParse(r.data);
        if (!compat.success) continue;
        out.push({ ...r.data, revision: r.revision });
      }
      if (rows.length <= limit) break;
      const last = items[items.length - 1];
      if (!last) break;
      after = { value: null, id: last.id };
    }
    out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    return out;
  });
}

function sameRoles(a: readonly BetaRole[] | undefined, b: readonly BetaRole[] | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((r, i) => r === b[i]);
}

export function createFlagExportSectionPort(opts: FlagPrivacyAdapterOptions): ExportSectionPort {
  const registry = opts.registry ?? compiledRegistry;
  const clock = opts.clock ?? createSystemClock();

  return {
    section(): ExportSectionInfo {
      return {
        name: 'platform.flags',
        moduleId: FLAGS_MODULE_ID,
        schemas: [FLAG_SETTING_SCHEMA_ID],
        media: false,
        classifications: { [FLAG_SETTING_SCHEMA_ID]: VAULT_FLAG_SETTING_CLASSIFICATION },
      };
    },

    async count(snapshot: ExportSectionSnapshot): Promise<number> {
      const rows = await readVaultSettings(opts.storage, snapshot.tenantId);
      return rows.length;
    },

    async *lines(snapshot: ExportSectionSnapshot, _ctx: ExportSectionContext): AsyncIterable<ExportLine> {
      const rows = await readVaultSettings(opts.storage, snapshot.tenantId);
      for (const record of rows) {
        yield { schema: FLAG_SETTING_SCHEMA_ID, record };
      }
    },

    async importLines(
      lines: AsyncIterable<{ readonly schema: string; readonly record: unknown }>,
      ctx: ImportSectionContext,
    ): Promise<ImportResult> {
      const idx = indexFlagRegistry(registry);
      const skippedInvalid: ImportSkipped[] = [];
      const parsedEntries: {
        readonly id: string;
        readonly key: string;
        readonly value: FlagValue;
        readonly betaRoles?: readonly BetaRole[] | undefined;
        readonly reason?: string | undefined;
        readonly revision: number;
        readonly createdAt: string;
        readonly updatedAt: string;
      }[] = [];

      for await (const line of lines) {
        if (line.schema !== FLAG_SETTING_SCHEMA_ID) continue;
        const parsed = flagSettingCompatibleSchema.safeParse(line.record);
        if (!parsed.success) {
          skippedInvalid.push({ reason: 'INVALID_RECORD' });
          continue;
        }
        const d = parsed.data;
        if (d.scope !== 'vault') {
          skippedInvalid.push({ key: d.key, reason: 'WRONG_SCOPE' });
          continue;
        }
        if (!isKnownFlagKey(registry, d.key)) {
          skippedInvalid.push({ key: d.key, reason: 'UNKNOWN_KEY' });
          continue;
        }
        if (d.value !== 'off' && d.value !== 'on' && d.value !== 'beta') {
          skippedInvalid.push({ key: d.key, reason: 'INVALID_VALUE' });
          continue;
        }
        if (isCoreKey(registry, d.key) && d.value !== 'on') {
          skippedInvalid.push({ key: d.key, reason: 'PLATFORM_FLAG_LOCKED' });
          continue;
        }
        const mod = idx.modules.get(d.key);
        if (mod && (mod.scope !== 'MVP' || !mod.dependsOnKnown) && d.value !== 'off') {
          skippedInvalid.push({ key: d.key, reason: 'FUTURE_MODULE' });
          continue;
        }
        let betaRoles: BetaRole[] | undefined;
        if (d.value === 'beta') {
          if (!d.betaRoles || d.betaRoles.length < 1 || d.betaRoles.length > 5) {
            skippedInvalid.push({ key: d.key, reason: 'INVALID_BETA_ROLES' });
            continue;
          }
          const uniq = new Set<string>();
          let valid = true;
          const clean: BetaRole[] = [];
          for (const r of d.betaRoles) {
            if (!KNOWN_ROLES.has(r) || uniq.has(r)) { valid = false; break; }
            uniq.add(r);
            clean.push(r as BetaRole);
          }
          if (!valid) {
            skippedInvalid.push({ key: d.key, reason: 'INVALID_BETA_ROLES' });
            continue;
          }
          betaRoles = clean;
        }
        parsedEntries.push({
          id: d.id,
          key: d.key,
          value: d.value,
          ...(betaRoles ? { betaRoles } : {}),
          ...(d.reason !== undefined ? { reason: d.reason.slice(0, 200) } : {}),
          revision: d.revision,
          createdAt: d.createdAt,
          updatedAt: d.updatedAt,
        });
      }

      // Sort in dependency order:
      // 0: off modules (dependents before deps), 1: beta modules (reverse topo),
      // 2: on modules (deps before dependents), 3: features.
      const orderPos = new Map(registry.order.map((id, i) => [id, i]));
      const phaseOf = (e: (typeof parsedEntries)[number]): number => {
        if (idx.features.has(e.key)) return 3;
        if (e.value === 'off') return 0;
        if (e.value === 'beta') return 1;
        return 2;
      };
      const ordered = [...parsedEntries].sort((a, b) => {
        const pa = phaseOf(a);
        const pb = phaseOf(b);
        if (pa !== pb) return pa - pb;
        if (pa === 2) return (orderPos.get(a.key) ?? 0) - (orderPos.get(b.key) ?? 0);
        if (pa === 0 || pa === 1) return (orderPos.get(b.key) ?? 0) - (orderPos.get(a.key) ?? 0);
        return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
      });

      const currentRows = await readVaultSettings(opts.storage, ctx.tenantId);
      const working = new Map<string, StoredFlagRule>();
      const existingByKey = new Map<string, { readonly id: string; readonly value: FlagValue; readonly betaRoles?: readonly BetaRole[] | undefined }>();
      for (const r of currentRows) {
        existingByKey.set(r.key, { id: r.id, value: r.value, betaRoles: r.betaRoles });
        working.set(r.key, {
          key: r.key,
          value: r.value,
          ...(r.betaRoles ? { betaRoles: r.betaRoles } : {}),
          revision: r.revision,
          ...(r.reason !== undefined ? { reason: r.reason } : {}),
          changedBy: r.changedBy,
          updatedAt: r.updatedAt,
        });
      }

      let imported = 0;
      let skippedIdentical = 0;
      const conflicts: ImportConflict[] = [];
      const accepted: typeof ordered = [];
      let pending: typeof ordered = [];

      // Partition collisions against existing rows and in-batch duplicate keys.
      const batchByKey = new Map<string, (typeof ordered)[number]>();
      for (const entry of ordered) {
        const existing = existingByKey.get(entry.key);
        if (existing) {
          if (existing.value === entry.value && sameRoles(existing.betaRoles, entry.betaRoles)) {
            skippedIdentical += 1;
          } else {
            conflicts.push({ key: entry.key, id: existing.id, reason: 'CONFLICT' });
          }
          continue;
        }
        const prevBatch = batchByKey.get(entry.key);
        if (prevBatch) {
          if (prevBatch.value === entry.value && sameRoles(prevBatch.betaRoles, entry.betaRoles)) {
            skippedIdentical += 1;
          } else {
            conflicts.push({ key: entry.key, id: prevBatch.id, reason: 'CONFLICT' });
          }
          continue;
        }
        batchByKey.set(entry.key, entry);
        pending.push(entry);
      }

      // Iterative fixed-point pass: apply valid non-cascading entries until convergence.
      let lastFailures: Array<{ readonly entry: (typeof ordered)[number]; readonly reason: string }> = [];
      while (pending.length > 0) {
        let progressed = false;
        const nextPending: typeof ordered = [];
        lastFailures = [];

        for (const entry of pending) {
          const plan = planFlagMutation(registry, working, {
            kind: 'set',
            scope: 'vault',
            key: entry.key,
            value: entry.value,
            betaRoles: entry.betaRoles,
            reason: entry.reason ?? (entry.value === 'off' || entry.value === 'beta' ? 'imported' : undefined),
            expectedRevision: 0,
            requireReason: false,
          });
          if (!plan.ok) {
            nextPending.push(entry);
            lastFailures.push({ entry, reason: plan.error.code });
            continue;
          }
          if (plan.value.ops.length > 1) {
            nextPending.push(entry);
            lastFailures.push({ entry, reason: 'PLATFORM_FLAG_DEPENDENCY' });
            continue;
          }
          accepted.push(entry);
          working.set(entry.key, {
            key: entry.key,
            value: entry.value,
            ...(entry.betaRoles ? { betaRoles: entry.betaRoles } : {}),
            revision: 1,
            ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
            changedBy: ctx.ownerDid,
            updatedAt: entry.updatedAt,
          });
          imported += 1;
          progressed = true;
        }

        if (!progressed) break;
        pending = nextPending;
      }

      for (const fail of lastFailures) {
        skippedInvalid.push({ key: fail.entry.key, reason: fail.reason });
      }

      if (!ctx.dryRun && accepted.length > 0) {
        const nowIso = clock.iso();
        const res = await opts.storage.transaction((tx) => {
          for (const entry of accepted) {
            const recId = flagSettingRecordId('vault', entry.key);
            const data: FlagSetting = {
              id: entry.id,
              scope: 'vault',
              tenantId: ctx.tenantId,
              key: entry.key,
              value: entry.value,
              ...(entry.betaRoles ? { betaRoles: [...entry.betaRoles] } : {}),
              ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
              changedBy: ctx.ownerDid,
              revision: 1,
              createdAt: entry.createdAt,
              updatedAt: nowIso,
            };
            const put = tx.records.put({
              tenant: ctx.tenantId,
              type: flagSettingRepo.type,
              id: recId,
              data,
              idx: ['vault', entry.key, `vault\u0001${entry.key}`, null],
              expectedRevision: 0,
              now: clock.now(),
            });
            if (!put.ok) return put;
          }
          const existingMirror = tx.records.get<FlagMirror>(ctx.tenantId, flagMirrorRepo.type, flagMirrorRecordId('vault'));
          const mirrorRev = (existingMirror?.revision ?? 0) + 1;
          const mirrorPut = tx.records.put({
            tenant: ctx.tenantId,
            type: flagMirrorRepo.type,
            id: flagMirrorRecordId('vault'),
            data: buildMirrorData('vault', ctx.tenantId, mirrorRev, registry, working),
            idx: ['vault', null, null, null],
            expectedRevision: existingMirror?.revision ?? 0,
            now: clock.now(),
          });
          return mirrorPut;
        });
        if (!res.ok) throw new AppErrorException(res.error);
        opts.runtime?.setLastCommitted('vault', ctx.tenantId, working);
        opts.runtime?.invalidate('vault', ctx.tenantId);
      }

      return { imported, skippedIdentical, conflicts, skippedInvalid };
    },
  };
}

export function createFlagDeletionPort(opts: { readonly storage: Storage; readonly runtime?: FlagRuntime | undefined }): DeletionPort {
  return {
    plan(_ctx: DeletionPlanContext): DeletionPlan {
      return {
        moduleId: FLAGS_MODULE_ID,
        willDelete: ['platform.flag_setting (vault)', 'platform.flag_mirror (vault)'],
        willPseudonymize: [],
        blockers: [],
        steps: ['purge'],
      };
    },

    async execute(ctx: DeletionExecuteContext): Promise<DeletionExecuteResult> {
      if (ctx.step !== 'purge') return { done: true, counts: {} };
      const res = await opts.storage.transaction((tx) => {
        let deleted = 0;
        const scopeSlot = flagSettingRepo.slots.scope;
        for (;;) {
          const rows = tx.records.query<FlagSetting>({
            tenant: ctx.tenantId,
            type: flagSettingRepo.type,
            filters: [{ slot: scopeSlot, op: 'eq', value: 'vault' }],
            orderSlot: 0,
            dir: 'asc',
            limit: 200,
          });
          if (rows.length === 0) break;
          for (const row of rows) {
            const rem = tx.records.remove(ctx.tenantId, flagSettingRepo.type, row.id, row.revision);
            if (!rem.ok) return rem;
            deleted += 1;
          }
        }
        const mirror = tx.records.get<FlagMirror>(ctx.tenantId, flagMirrorRepo.type, flagMirrorRecordId('vault'));
        if (mirror) {
          const rem = tx.records.remove(ctx.tenantId, flagMirrorRepo.type, mirror.id, mirror.revision);
          if (!rem.ok) return rem;
          deleted += 1;
        }
        return { ok: true as const, value: deleted };
      });
      if (!res.ok) throw new AppErrorException(res.error);
      opts.runtime?.invalidate('vault', ctx.tenantId);
      opts.runtime?.clearLastCommitted('vault', ctx.tenantId);
      return { done: true, counts: { deleted: res.value } };
    },

    pseudonymize(_ctx: DeletionPseudonymizeContext): DeletionPseudonymizeResult {
      return { count: 0 };
    },
  };
}

export function createFlagRetentionPurgePort(): RetentionPurgePort {
  return {
    kinds(): readonly RetentionKindSpec[] {
      return [{ kind: 'platform.flag_setting', class: 'RET-STANDARD', anchorField: 'deletedAt' }];
    },
    purge(q: RetentionPurgeQuery): RetentionPurgeResult {
      if (q.kind !== 'platform.flag_setting') {
        throw new AppErrorException(appError('VALIDATION_FAILED', { fields: [{ path: 'kind', code: 'UNKNOWN_KIND' }] }));
      }
      if (q.limit !== undefined && (!Number.isInteger(q.limit) || q.limit < 1 || q.limit > 1000)) {
        throw new AppErrorException(appError('VALIDATION_FAILED', { fields: [{ path: 'limit', code: 'OUT_OF_RANGE' }] }));
      }
      // FlagSetting rows are retained until reset or vault/community deletion; nothing is purged early.
      return { purged: 0, rolledUp: 0, skippedHeld: 0 };
    },
    purgeSubject(q: RetentionPurgeSubjectQuery): RetentionPurgeSubjectResult {
      if (q.limit !== undefined && (!Number.isInteger(q.limit) || q.limit < 1 || q.limit > 1000)) {
        throw new AppErrorException(appError('VALIDATION_FAILED', { fields: [{ path: 'limit', code: 'OUT_OF_RANGE' }] }));
      }
      return { purged: 0, sealed: 0 };
    },
  };
}

/** Operator export of relay-scope settings for a tenant (PS-124-10.R02). */
export async function exportRelayFlags(storage: Storage, tenantId: string): Promise<readonly FlagSetting[]> {
  return storage.read((tx) => {
    const scopeSlot = flagSettingRepo.slots.scope;
    const out: FlagSetting[] = [];
    let after: { readonly value: string | null; readonly id: string } | undefined;
    for (;;) {
      const rows = tx.records.query<FlagSetting>({
        tenant: tenantId,
        type: flagSettingRepo.type,
        filters: [{ slot: scopeSlot, op: 'eq', value: 'relay' }],
        orderSlot: 0,
        dir: 'asc',
        limit: 201,
        ...(after ? { after } : {}),
      });
      const items = rows.slice(0, 200);
      for (const r of items) out.push({ ...r.data, revision: r.revision });
      if (rows.length <= 200) break;
      const last = items[items.length - 1];
      if (!last) break;
      after = { value: null, id: last.id };
    }
    out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    return out;
  });
}

/** One-time data migration rewriting vault rows stored under a constant tenantId to the vault's vaultId (PS-124-10). */
export async function migrateVaultConstantTenantId(
  storage: Storage,
  oldTenantId: string,
  vaultId: string,
  nowMs: number,
): Promise<number> {
  if (oldTenantId === vaultId) return 0;
  const res = await storage.transaction((tx) => {
    let migrated = 0;
    for (;;) {
      const rows = tx.records.query<FlagSetting>({
        tenant: oldTenantId,
        type: flagSettingRepo.type,
        filters: [{ slot: flagSettingRepo.slots.scope, op: 'eq', value: 'vault' }],
        orderSlot: 0,
        dir: 'asc',
        limit: 200,
      });
      if (rows.length === 0) break;
      for (const row of rows) {
        const updated: FlagSetting = { ...row.data, tenantId: vaultId };
        const existingNew = tx.records.get(vaultId, flagSettingRepo.type, row.id);
        if (!existingNew) {
          const put = tx.records.put({
            tenant: vaultId,
            type: flagSettingRepo.type,
            id: row.id,
            data: updated,
            idx: ['vault', updated.key, `vault\u0001${updated.key}`, null],
            expectedRevision: 0,
            now: nowMs,
          });
          if (!put.ok) return put;
        }
        const rem = tx.records.remove(oldTenantId, flagSettingRepo.type, row.id, row.revision);
        if (!rem.ok) return rem;
        migrated += 1;
      }
    }
    const oldMirror = tx.records.get<FlagMirror>(oldTenantId, flagMirrorRepo.type, flagMirrorRecordId('vault'));
    if (oldMirror) {
      if (!tx.records.get(vaultId, flagMirrorRepo.type, flagMirrorRecordId('vault'))) {
        const putM = tx.records.put({
          tenant: vaultId,
          type: flagMirrorRepo.type,
          id: flagMirrorRecordId('vault'),
          data: { ...oldMirror.data, tenantId: vaultId },
          idx: ['vault', null, null, null],
          expectedRevision: 0,
          now: nowMs,
        });
        if (!putM.ok) return putM;
      }
      const remM = tx.records.remove(oldTenantId, flagMirrorRepo.type, oldMirror.id, oldMirror.revision);
      if (!remM.ok) return remM;
    }
    return { ok: true as const, value: migrated };
  });
  if (!res.ok) throw new AppErrorException(res.error);
  return res.value;
}
