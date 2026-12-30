// F10.S01.M03 ExportJob state machine (7-day expiry, quota, multi-part linkage), bundle store port,
// and all 7 F10.S01.M03 export & import commands/queries.
import {
  appError,
  defineCommand,
  defineEvent,
  defineMachine,
  defineQuery,
  defineRepo,
  err,
  ok,
  sha256Hex,
  timestamp,
  uuidv7String,
  z,
  type AnyDefinition,
  type AppError,
  type CommandContext,
  type QueryContext,
  type ReadRepo,
  type Result,
} from '@classrup/kernel';
import { exportErrors, type ExportSectionPort } from './registry.ts';
import {
  IMPORT_MAX_PARTS,
  createImportCoordinator,
  type BundleHandleInput,
  type ImportCoordinator,
  type ImportCoordinatorOptions,
} from './importer.ts';

export const EXPORT_EXPIRY_MS = 7 * 86_400_000;
export const EXPORT_MAX_BYTES = 2_147_483_648; // 2 GiB
export const EXPORT_FRESH_UNLOCK_MS = 5 * 60_000;
export const EXPORT_REQUESTS_PER_24H = 3;
export const EXPORT_RATE_WINDOW_MS = 24 * 3_600_000;
export const EXPORT_ACTIVE_TIMEOUT_MS = 30 * 60_000;
export const EXPORT_RESUME_WINDOW_MS = 24 * 3_600_000;
export const EXPORT_MAX_SECTIONS = 64;
export const EXPORT_STORAGE_HEADROOM_FACTOR = 1.2;

export const EXPORT_JOB_STATUSES = [
  'requested',
  'collecting',
  'ready',
  'failed',
  'expired',
  'cancelled',
] as const;

export type ExportJobStatus = (typeof EXPORT_JOB_STATUSES)[number];

export const EXPORT_SECTION_STATES = ['pending', 'running', 'done', 'failed'] as const;
export type ExportSectionState = (typeof EXPORT_SECTION_STATES)[number];

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const HEX_64_RE = /^[0-9a-f]{64}$/;

export const exportJobPartSchema = z.strictObject({
  setId: uuidv7String(),
  index: z.int().min(1).max(IMPORT_MAX_PARTS),
  total: z.int().min(1).max(IMPORT_MAX_PARTS),
  mediaFrom: z.string().regex(ISO_DATE_RE).optional(),
  mediaTo: z.string().regex(ISO_DATE_RE).optional(),
  part1ManifestSha256: z.string().regex(HEX_64_RE).optional(),
});

export type ExportJobPart = z.output<typeof exportJobPartSchema>;

export const exportJobSectionSchema = z.strictObject({
  name: z.string().min(1).max(120),
  moduleId: z.string().min(1).max(64),
  state: z.enum(EXPORT_SECTION_STATES),
  count: z.int().min(0),
  bytes: z.int().min(0),
  sha256: z.string().max(64),
  exportedAt: timestamp().optional(),
});

export type ExportJobSection = z.output<typeof exportJobSectionSchema>;

export const exportJobSchema = z.strictObject({
  id: uuidv7String(),
  vaultId: z.string().min(1).max(128),
  did: z.string().min(1).max(256),
  status: z.enum(EXPORT_JOB_STATUSES),
  includeMedia: z.boolean(),
  part: exportJobPartSchema.optional(),
  sections: z.array(exportJobSectionSchema).max(EXPORT_MAX_SECTIONS),
  estimatedBytes: z.int().min(0),
  bundleBytes: z.int().min(0).optional(),
  bundleSha256: z.string().regex(HEX_64_RE).optional(),
  manifestSha256: z.string().regex(HEX_64_RE).optional(),
  signatureKeyId: z.string().min(1).max(256).optional(),
  errorCode: z.string().min(1).max(120).optional(),
  downloadCount: z.int().min(0),
  activeMs: z.int().min(0),
  lastActivityAt: timestamp(),
  startedAt: timestamp(),
  readyAt: timestamp().optional(),
  expiresAt: timestamp().optional(),
  revision: z.int().min(1),
});

export type ExportJobRecord = z.output<typeof exportJobSchema>;

export const exportJobMachine = defineMachine({
  initial: 'requested',
  terminal: ['failed', 'expired', 'cancelled'],
  transitions: [
    { from: 'requested', to: 'collecting', on: 'start' },
    { from: 'requested', to: 'failed', on: 'fail' },
    { from: 'requested', to: 'cancelled', on: 'cancel' },
    { from: 'collecting', to: 'ready', on: 'complete' },
    { from: 'collecting', to: 'failed', on: 'fail' },
    { from: 'collecting', to: 'cancelled', on: 'cancel' },
    { from: 'ready', to: 'expired', on: 'expire' },
  ],
});

export const exportReadyEvent = defineEvent(
  'privacy.export.ready',
  1,
  'P3',
  z.strictObject({
    jobId: uuidv7String(),
    bundleBytes: z.int().min(0),
    expiresAt: timestamp(),
    sectionCount: z.int().min(0),
    part: exportJobPartSchema.optional(),
  }),
);

export const exportFailedEvent = defineEvent(
  'privacy.export.failed',
  1,
  'P3',
  z.strictObject({
    jobId: uuidv7String(),
    errorCode: z.string().min(1).max(120),
    failedModule: z.string().min(1).max(64).optional(),
  }),
);

export const exportExpiredEvent = defineEvent(
  'privacy.export.expired',
  1,
  'P3',
  z.strictObject({
    jobId: uuidv7String(),
    reason: z.enum(['time', 'deletion']),
  }),
);

export const exportJobRepo = defineRepo({
  type: 'privacy.export_job',
  schema: exportJobSchema,
  indexes: {
    status: (d) => d.status,
    active: (d) => (d.status === 'requested' || d.status === 'collecting' ? 'active' : null),
    setId: (d) => d.part?.setId ?? null,
    startedAt: (d) => d.startedAt,
  },
});

export interface ExportDownloadHandle {
  readonly jobId: string;
  readonly fileName: string;
  readonly sizeBytes: number;
  text(): Promise<string>;
}

export interface ExportBundleStorePort {
  /** Stores the bundle encrypted under a per-job key and returns encrypted byte size. */
  store(jobId: string, plaintext: string): Promise<{ readonly bundleBytes: number }>;
  /** Opens an in-app download handle for a stored bundle (undefined if missing/shredded). */
  openDownload(jobId: string, fileName: string): Promise<ExportDownloadHandle | undefined>;
  /** Deletes bundle ciphertext and shreds its per-job encryption key. */
  deleteAndShred(jobId: string): Promise<void>;
  /** Available free storage bytes in origin-private storage (optional; omitted means sufficient). */
  freeBytes?(): Promise<number>;
}

/** Reference in-memory encrypted-bundle store for vault runtime and tests. */
export function createMemoryExportBundleStore(opts: { readonly freeBytes?: () => number } = {}): ExportBundleStorePort {
  const bundles = new Map<string, { readonly plaintext: string; readonly bytes: number }>();
  return {
    async store(jobId, plaintext) {
      const bytes = new TextEncoder().encode(plaintext).byteLength;
      bundles.set(jobId, { plaintext, bytes });
      return { bundleBytes: bytes };
    },
    async openDownload(jobId, fileName) {
      const entry = bundles.get(jobId);
      if (!entry) return undefined;
      return {
        jobId,
        fileName,
        sizeBytes: entry.bytes,
        text: async () => entry.plaintext,
      };
    },
    async deleteAndShred(jobId) {
      bundles.delete(jobId);
    },
    ...(opts.freeBytes ? { freeBytes: async () => opts.freeBytes!() } : {}),
  };
}

export interface ExportModuleOptions {
  /** Returns timestamp (ms) of the last vault unlock for fresh-unlock enforcement (V01 <= 5 min). */
  readonly lastUnlockAtMs?: (tenantId: string) => number | undefined;
  /** Resolves export section ports for a vault. */
  readonly resolveSections?: (tenantId: string) => readonly ExportSectionPort[] | Promise<readonly ExportSectionPort[]>;
  /** Estimates plaintext bundle byte size before collection (V04). */
  readonly estimateBytes?: (input: {
    readonly tenantId: string;
    readonly includeMedia: boolean;
    readonly mediaFrom?: string;
    readonly mediaTo?: string;
  }) => number | Promise<number>;
  /** Bundle storage & key-shredding port. */
  readonly bundleStore?: ExportBundleStorePort;
  /** Import coordinator options for privacy.import.preview and privacy.import.commit. */
  readonly importOptions?: ImportCoordinatorOptions;
  /** Optional shared ImportCoordinator instance. */
  readonly importCoordinator?: ImportCoordinator;
}

const validation = (path: string, code: string): AppError =>
  appError('VALIDATION_FAILED', { fields: [{ path, code }] });

function collectAll<T, K extends string>(repo: ReadRepo<T, K>, where?: Partial<Readonly<Record<K, string>>>): { id: string; revision: number; data: T }[] {
  const out: { id: string; revision: number; data: T }[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = repo.query({ ...(where ? { where } : {}), limit: 200, ...(cursor ? { cursor } : {}) });
    if (!page.ok) break;
    out.push(...page.value.items);
    if (!page.value.nextCursor) break;
    cursor = page.value.nextCursor;
  }
  return out;
}

function checkFreshUnlock(
  tenantId: string,
  nowMs: number,
  options: ExportModuleOptions,
): Result<void, AppError> {
  if (!options.lastUnlockAtMs) return ok(undefined);
  const unlockedAt = options.lastUnlockAtMs(tenantId);
  if (unlockedAt === undefined || nowMs - unlockedAt > EXPORT_FRESH_UNLOCK_MS || unlockedAt > nowMs + 60_000) {
    return err(appError('UNAUTHENTICATED', { params: { reason: 'fresh_unlock_required' } }));
  }
  return ok(undefined);
}

function rangesOverlap(aFrom: string | undefined, aTo: string | undefined, bFrom: string | undefined, bTo: string | undefined): boolean {
  if (!aFrom || !aTo || !bFrom || !bTo) return false;
  return aFrom <= bTo && bFrom <= aTo;
}

/**
 * Transitions a requested/collecting job to collecting -> ready after bundle assembly,
 * verification, and encrypted storage. Sets expiresAt = readyAt + 7 days and emits privacy.export.ready.
 */
export async function completeExportJob(
  ctx: Pick<CommandContext, 'tx' | 'clock' | 'emit'>,
  input: {
    readonly jobId: string;
    readonly bundleText: string;
    readonly manifestRawLine: string;
    readonly signatureKeyId: string;
    readonly sections: readonly ExportJobSection[];
  },
  bundleStore: ExportBundleStorePort,
): Promise<Result<ExportJobRecord, AppError>> {
  const repo = ctx.tx.repo(exportJobRepo);
  const existing = repo.get(input.jobId);
  if (!existing) return err(appError('NOT_FOUND'));

  let currentStatus: ExportJobStatus = existing.data.status;
  if (currentStatus === 'requested') {
    const started = exportJobMachine.next(currentStatus, 'start');
    if (!started.ok) return started;
    currentStatus = started.value;
  }
  const readyStatus = exportJobMachine.next(currentStatus, 'complete');
  if (!readyStatus.ok) return readyStatus;

  const stored = await bundleStore.store(existing.id, input.bundleText);
  const bundleDigest = await sha256Hex(input.bundleText);
  const manifestDigest = await sha256Hex(input.manifestRawLine);

  const nowMs = ctx.clock.now();
  const readyAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + EXPORT_EXPIRY_MS).toISOString();

  const updated: ExportJobRecord = {
    ...existing.data,
    status: readyStatus.value,
    sections: [...input.sections],
    bundleBytes: stored.bundleBytes,
    bundleSha256: bundleDigest,
    manifestSha256: manifestDigest,
    signatureKeyId: input.signatureKeyId,
    lastActivityAt: readyAt,
    readyAt,
    expiresAt,
    revision: existing.revision + 1,
  };

  const saved = repo.put(existing.id, updated, { expectedRevision: existing.revision });
  if (!saved.ok) {
    await bundleStore.deleteAndShred(existing.id);
    return saved;
  }

  ctx.emit(exportReadyEvent, {
    aggregate: { type: 'privacy.export_job', id: existing.id },
    revision: saved.value.revision,
    payload: {
      jobId: existing.id,
      bundleBytes: stored.bundleBytes,
      expiresAt,
      sectionCount: input.sections.length,
      ...(existing.data.part ? { part: existing.data.part } : {}),
    },
  });

  return ok(saved.value.data);
}

/** Transitions a requested or collecting job to failed, deletes partial files, and emits privacy.export.failed. */
export async function failExportJob(
  ctx: Pick<CommandContext, 'tx' | 'clock' | 'emit'>,
  input: {
    readonly jobId: string;
    readonly errorCode: string;
    readonly failedModule?: string;
  },
  bundleStore?: ExportBundleStorePort,
): Promise<Result<ExportJobRecord, AppError>> {
  const repo = ctx.tx.repo(exportJobRepo);
  const existing = repo.get(input.jobId);
  if (!existing) return err(appError('NOT_FOUND'));

  const next = exportJobMachine.next(existing.data.status, 'fail');
  if (!next.ok) return next;

  await bundleStore?.deleteAndShred(existing.id);

  const nowIso = new Date(ctx.clock.now()).toISOString();
  const updated: ExportJobRecord = {
    ...existing.data,
    status: next.value,
    errorCode: input.errorCode,
    lastActivityAt: nowIso,
    revision: existing.revision + 1,
  };
  const saved = repo.put(existing.id, updated, { expectedRevision: existing.revision });
  if (!saved.ok) return saved;

  ctx.emit(exportFailedEvent, {
    aggregate: { type: 'privacy.export_job', id: existing.id },
    revision: saved.value.revision,
    payload: {
      jobId: existing.id,
      errorCode: input.errorCode,
      ...(input.failedModule !== undefined ? { failedModule: input.failedModule } : {}),
    },
  });

  return ok(saved.value.data);
}

/**
 * Sweeps expired ready bundles (> 7 days after readyAt), stale unstarted/inactive jobs (> 24 h),
 * and active-timeout jobs (> 30 min activeMs), deleting encrypted files and shredding keys.
 */
export async function sweepExpiredExportJobs(
  ctx: Pick<CommandContext, 'tx' | 'clock' | 'emit'>,
  opts: { readonly bundleStore?: ExportBundleStorePort; readonly reason?: 'time' | 'deletion' } = {},
): Promise<Result<{ readonly expiredIds: readonly string[]; readonly failedIds: readonly string[] }, AppError>> {
  const nowMs = ctx.clock.now();
  const repo = ctx.tx.repo(exportJobRepo);
  const expiredIds: string[] = [];
  const failedIds: string[] = [];
  const reason = opts.reason ?? 'time';

  for (const row of collectAll(repo, { status: 'ready' })) {
    const due = reason === 'deletion' || (row.data.expiresAt !== undefined && nowMs >= Date.parse(row.data.expiresAt));
    if (!due) continue;
    const next = exportJobMachine.next(row.data.status, 'expire');
    if (!next.ok) return next;
    await opts.bundleStore?.deleteAndShred(row.id);
    const saved = repo.put(
      row.id,
      { ...row.data, status: next.value, revision: row.revision + 1 },
      { expectedRevision: row.revision },
    );
    if (!saved.ok) return saved;
    ctx.emit(exportExpiredEvent, {
      aggregate: { type: 'privacy.export_job', id: row.id },
      revision: saved.value.revision,
      payload: { jobId: row.id, reason },
    });
    expiredIds.push(row.id);
  }

  for (const status of ['requested', 'collecting'] as const) {
    for (const row of collectAll(repo, { status })) {
      const inactiveMs = nowMs - Date.parse(row.data.lastActivityAt);
      let errorCode: string | undefined;
      if (row.data.activeMs > EXPORT_ACTIVE_TIMEOUT_MS) {
        errorCode = 'PRIVACY_EXPORT_TIMEOUT';
      } else if (inactiveMs > EXPORT_RESUME_WINDOW_MS) {
        errorCode = 'EXPIRED';
      }
      if (!errorCode) continue;
      const failedRes = await failExportJob(ctx, { jobId: row.id, errorCode }, opts.bundleStore);
      if (!failedRes.ok) return failedRes;
      failedIds.push(row.id);
    }
  }

  return ok({ expiredIds, failedIds });
}

const bundleHandleSchema = z.union([
  z.string().min(1).max(2_097_152),
  z.custom<{ readonly id?: string; text(): string | Promise<string> }>(
    (v) => v !== null && typeof v === 'object' && typeof (v as { text?: unknown }).text === 'function',
  ),
]);

/** All 7 F10.S01.M03 commands and queries. */
export function exportDefinitions(options: ExportModuleOptions = {}) {
  const bundleStore = options.bundleStore ?? createMemoryExportBundleStore();
  const coordinator: ImportCoordinator = options.importCoordinator ?? createImportCoordinator(options.importOptions);

  const requestExport = defineCommand({
    name: 'privacy.export.request',
    module: 'F10.S01.M03',
    capability: 'privacy.export.request',
    idempotent: true,
    input: z.strictObject({
      includeMedia: z.boolean().default(false),
      mediaFrom: z.string().regex(ISO_DATE_RE).optional(),
      mediaTo: z.string().regex(ISO_DATE_RE).optional(),
      part: z
        .strictObject({
          index: z.int().min(1).max(IMPORT_MAX_PARTS),
          total: z.int().min(1).max(IMPORT_MAX_PARTS),
          setId: uuidv7String(),
        })
        .optional(),
    }),
    async handler(ctx, input) {
      const nowMs = ctx.clock.now();
      // V01: fresh unlock within 5 minutes
      const fresh = checkFreshUnlock(ctx.tenantId, nowMs, options);
      if (!fresh.ok) return fresh;

      // V09: validate part range and date ordering
      if (input.mediaFrom !== undefined && input.mediaTo !== undefined && input.mediaFrom > input.mediaTo) {
        return err(validation('mediaFrom', 'INVALID_DATE_RANGE'));
      }
      if (input.part !== undefined && input.part.index > input.part.total) {
        return err(validation('part.index', 'PART_INDEX_EXCEEDS_TOTAL'));
      }

      const repo = ctx.tx.repo(exportJobRepo);

      // V02: at most one active (requested or collecting) job per vault
      const active = collectAll(repo, { active: 'active' })[0];
      if (active) {
        return err(appError('PRECONDITION_FAILED', { params: { activeJobId: active.id } }));
      }

      // V09: parts of one setId have distinct indexes and non-overlapping media date ranges
      if (input.part !== undefined) {
        const siblings = collectAll(repo, { setId: input.part.setId });
        for (const sib of siblings) {
          if (sib.data.part?.index === input.part.index) {
            return err(validation('part.index', 'DUPLICATE_PART_INDEX'));
          }
          if (sib.data.part && sib.data.part.total !== input.part.total) {
            return err(validation('part.total', 'PART_TOTAL_MISMATCH'));
          }
          if (rangesOverlap(input.mediaFrom, input.mediaTo, sib.data.part?.mediaFrom, sib.data.part?.mediaTo)) {
            return err(validation('mediaFrom', 'OVERLAPPING_MEDIA_RANGE'));
          }
        }
      }

      // V03: at most 3 export requests per 24 hours per vault (counting each multi-part set once)
      const windowCutoff = nowMs - EXPORT_RATE_WINDOW_MS;
      const recentJobs = collectAll(repo).filter((r) => Date.parse(r.data.startedAt) > windowCutoff);
      const uniqueExportKeys = new Set<string>();
      for (const job of recentJobs) {
        uniqueExportKeys.add(job.data.part?.setId ?? job.id);
      }
      const thisKey = input.part?.setId;
      if ((thisKey === undefined || !uniqueExportKeys.has(thisKey)) && uniqueExportKeys.size >= EXPORT_REQUESTS_PER_24H) {
        return err(appError('RATE_LIMITED', { params: { limit: EXPORT_REQUESTS_PER_24H, windowMs: EXPORT_RATE_WINDOW_MS } }));
      }

      // V04: estimated size <= 2 GiB and free storage >= 1.2x estimate
      const estimatedBytes = options.estimateBytes
        ? await options.estimateBytes({
            tenantId: ctx.tenantId,
            includeMedia: input.includeMedia,
            ...(input.mediaFrom !== undefined ? { mediaFrom: input.mediaFrom } : {}),
            ...(input.mediaTo !== undefined ? { mediaTo: input.mediaTo } : {}),
          })
        : 0;

      if (estimatedBytes > EXPORT_MAX_BYTES) {
        const suggestedParts = Math.min(IMPORT_MAX_PARTS, Math.ceil(estimatedBytes / EXPORT_MAX_BYTES));
        return err(
          exportErrors.make('PRIVACY_EXPORT_QUOTA', {
            params: {
              estimatedBytes,
              maxBytes: EXPORT_MAX_BYTES,
              bytesNeeded: Math.ceil(estimatedBytes * EXPORT_STORAGE_HEADROOM_FACTOR),
              suggestedParts,
            },
          }),
        );
      }

      if (bundleStore.freeBytes) {
        const free = await bundleStore.freeBytes();
        const bytesNeeded = Math.ceil(estimatedBytes * EXPORT_STORAGE_HEADROOM_FACTOR);
        if (free < bytesNeeded) {
          return err(
            exportErrors.make('PRIVACY_EXPORT_QUOTA', {
              params: { estimatedBytes, freeBytes: free, bytesNeeded },
            }),
          );
        }
      }

      const resolvedSections = options.resolveSections ? await options.resolveSections(ctx.tenantId) : [];
      const sectionInfos = resolvedSections
        .map((p) => p.section())
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

      const nowIso = new Date(nowMs).toISOString();
      const jobId = ctx.ids.next();
      const part: ExportJobPart | undefined = input.part
        ? {
            setId: input.part.setId,
            index: input.part.index,
            total: input.part.total,
            ...(input.mediaFrom !== undefined ? { mediaFrom: input.mediaFrom } : {}),
            ...(input.mediaTo !== undefined ? { mediaTo: input.mediaTo } : {}),
          }
        : undefined;

      const principalDid = ctx.actor.kind === 'anonymous' ? ctx.tenantId : ctx.actor.id;
      const sections: ExportJobSection[] = sectionInfos.map((info) => ({
        name: info.name,
        moduleId: info.moduleId,
        state: 'pending',
        count: 0,
        bytes: 0,
        sha256: '',
      }));

      const job: ExportJobRecord = {
        id: jobId,
        vaultId: ctx.tenantId,
        did: principalDid,
        status: 'requested',
        includeMedia: input.includeMedia,
        ...(part !== undefined ? { part } : {}),
        sections,
        estimatedBytes,
        downloadCount: 0,
        activeMs: 0,
        lastActivityAt: nowIso,
        startedAt: nowIso,
        revision: 1,
      };

      const saved = repo.put(jobId, job, { expectedRevision: 0 });
      if (!saved.ok) return saved;

      return ok({
        jobId,
        status: 'requested' as const,
        estimatedBytes,
        sections: sectionInfos.map((s) => s.name),
        ...(part !== undefined ? { part } : {}),
      });
    },
  });

  const cancelExport = defineCommand({
    name: 'privacy.export.cancel',
    module: 'F10.S01.M03',
    capability: 'privacy.export.cancel',
    idempotent: true,
    input: z.strictObject({
      jobId: uuidv7String(),
      expectedRevision: z.int().min(1),
    }),
    async handler(ctx, input) {
      const repo = ctx.tx.repo(exportJobRepo);
      const existing = repo.get(input.jobId);
      if (!existing) return err(appError('NOT_FOUND'));
      if (existing.revision !== input.expectedRevision) {
        return err(appError('CONFLICT_REVISION', { params: { currentRevision: existing.revision } }));
      }

      const next = exportJobMachine.next(existing.data.status, 'cancel');
      if (!next.ok) return next;

      await bundleStore.deleteAndShred(existing.id);

      const nowIso = new Date(ctx.clock.now()).toISOString();
      const updated: ExportJobRecord = {
        ...existing.data,
        status: next.value,
        lastActivityAt: nowIso,
        revision: existing.revision + 1,
      };
      const saved = repo.put(existing.id, updated, { expectedRevision: existing.revision });
      if (!saved.ok) return saved;

      return ok({
        jobId: existing.id,
        revision: saved.value.revision,
        status: 'cancelled' as const,
      });
    },
  });

  const openDownload = defineCommand({
    name: 'privacy.export.open_download',
    module: 'F10.S01.M03',
    capability: 'privacy.export.download',
    idempotent: true,
    input: z.strictObject({
      jobId: uuidv7String(),
    }),
    async handler(ctx, input) {
      const nowMs = ctx.clock.now();
      // V01: fresh unlock within 5 minutes
      const fresh = checkFreshUnlock(ctx.tenantId, nowMs, options);
      if (!fresh.ok) return fresh;

      const repo = ctx.tx.repo(exportJobRepo);
      const existing = repo.get(input.jobId);
      if (!existing) return err(appError('NOT_FOUND'));

      if (existing.data.status === 'expired') {
        return err(appError('EXPIRED', { params: { jobId: existing.id } }));
      }
      if (existing.data.status !== 'ready') {
        return err(appError('CONFLICT_STATE', { params: { status: existing.data.status } }));
      }

      // V08: ready and not past 7-day expiresAt
      if (!existing.data.expiresAt || nowMs >= Date.parse(existing.data.expiresAt)) {
        const next = exportJobMachine.next(existing.data.status, 'expire');
        if (next.ok) {
          await bundleStore.deleteAndShred(existing.id);
          repo.put(
            existing.id,
            { ...existing.data, status: next.value, revision: existing.revision + 1 },
            { expectedRevision: existing.revision },
          );
          ctx.emit(exportExpiredEvent, {
            aggregate: { type: 'privacy.export_job', id: existing.id },
            revision: existing.revision + 1,
            payload: { jobId: existing.id, reason: 'time' },
          });
        }
        return err(appError('EXPIRED', { params: { jobId: existing.id, expiresAt: existing.data.expiresAt } }));
      }

      const partSuffix = existing.data.part ? `-part${existing.data.part.index}of${existing.data.part.total}` : '';
      const fileName = `classrup-export-${existing.id}${partSuffix}.jsonl`;
      const handle = await bundleStore.openDownload(existing.id, fileName);
      if (!handle) {
        return err(appError('EXPIRED', { params: { jobId: existing.id, reason: 'bundle_missing' } }));
      }

      const saved = repo.put(
        existing.id,
        {
          ...existing.data,
          downloadCount: existing.data.downloadCount + 1,
          revision: existing.revision + 1,
        },
        { expectedRevision: existing.revision },
      );
      if (!saved.ok) return saved;

      const signatureFingerprint = existing.data.manifestSha256 ?? existing.data.bundleSha256 ?? '';

      return ok({
        jobId: existing.id,
        fileName,
        sizeBytes: handle.sizeBytes,
        expiresAt: existing.data.expiresAt,
        handle,
        signatureFingerprint,
      });
    },
  });

  const importPreview = defineCommand({
    name: 'privacy.import.preview',
    module: 'F10.S01.M03',
    capability: 'privacy.import.preview',
    idempotent: true,
    input: z.strictObject({
      bundles: z.array(bundleHandleSchema).min(1).max(IMPORT_MAX_PARTS),
    }),
    async handler(ctx, input) {
      const nowMs = ctx.clock.now();
      const fresh = checkFreshUnlock(ctx.tenantId, nowMs, options);
      if (!fresh.ok) return fresh;

      const principalDid = ctx.actor.kind === 'anonymous' ? ctx.tenantId : ctx.actor.id;
      const previewId = ctx.ids.next();
      return coordinator.preview({
        previewId,
        tenantId: ctx.tenantId,
        principalDid,
        bundles: input.bundles as readonly BundleHandleInput[],
        nowMs,
      });
    },
  });

  const importCommit = defineCommand({
    name: 'privacy.import.commit',
    module: 'F10.S01.M03',
    capability: 'privacy.import.commit',
    idempotent: true,
    input: z.strictObject({
      previewId: uuidv7String(),
      newIdentityOverride: z.boolean().optional(),
    }),
    async handler(ctx, input) {
      const nowMs = ctx.clock.now();
      const fresh = checkFreshUnlock(ctx.tenantId, nowMs, options);
      if (!fresh.ok) return fresh;

      const principalDid = ctx.actor.kind === 'anonymous' ? ctx.tenantId : ctx.actor.id;
      return coordinator.commit({
        previewId: input.previewId,
        tenantId: ctx.tenantId,
        principalDid,
        ...(input.newIdentityOverride !== undefined ? { newIdentityOverride: input.newIdentityOverride } : {}),
        nowMs,
      });
    },
  });

  const getExport = defineQuery({
    name: 'privacy.export.get',
    module: 'F10.S01.M03',
    capability: 'privacy.export.read',
    input: z.strictObject({
      jobId: uuidv7String(),
    }),
    handler(ctx: QueryContext, input) {
      const existing = ctx.tx.repo(exportJobRepo).get(input.jobId);
      if (!existing) return err(appError('NOT_FOUND'));
      return ok({ job: { ...existing.data, revision: existing.revision } });
    },
  });

  const listMine = defineQuery({
    name: 'privacy.export.list_mine',
    module: 'F10.S01.M03',
    capability: 'privacy.export.read',
    input: z.strictObject({
      cursor: z.string().max(500).optional(),
      limit: z.int().min(1).max(20).default(20),
    }),
    handler(ctx: QueryContext, input) {
      const page = ctx.tx.repo(exportJobRepo).query({
        orderBy: 'startedAt',
        dir: 'desc',
        limit: input.limit,
        ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
      });
      if (!page.ok) return page;
      return ok({
        items: page.value.items.map((item) => ({ ...item.data, revision: item.revision })),
        ...(page.value.nextCursor !== undefined ? { nextCursor: page.value.nextCursor } : {}),
      });
    },
  });

  const all: readonly AnyDefinition[] = [
    requestExport,
    cancelExport,
    openDownload,
    importPreview,
    importCommit,
    getExport,
    listMine,
  ];

  return {
    requestExport,
    cancelExport,
    openDownload,
    importPreview,
    importCommit,
    getExport,
    listMine,
    all,
  };
}
