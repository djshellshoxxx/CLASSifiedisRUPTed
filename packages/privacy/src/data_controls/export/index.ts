// F10.S01.M03 Data export & import: the orchestrator of CTR-IOX-001 (IOX-1, IOX-2, IOX-5).
// Each module owns its export section; this composes them into one signed classrup-export/v1 JSON Lines bundle,
// manages ExportJob lifecycle with 7-day encrypted storage expiry, and provides the IOX-2 verified importer.
import { appError, canonicalJson, err, ok, sha256Hex, type AppError, type Result } from '@classrup/kernel';
import { redactForExport } from '../../security_boundaries/model/index.ts';
import type { ExportBundlePartInfo } from './importer.ts';
import { exportErrors, type ExportSectionPort } from './registry.ts';

export const EXPORT_MODULE = 'F10.S01.M03';
export const EXPORT_FORMAT = 'classrup-export/v1';

export interface ExportManifest {
  readonly format: typeof EXPORT_FORMAT;
  readonly exportedAt: string;
  readonly accountId: string;
  readonly did: string;
  readonly modules: readonly string[];
  readonly counts: Readonly<Record<string, number>>;
  readonly sha256: Readonly<Record<string, string>>;
  readonly sectionExportedAt: Readonly<Record<string, string>>;
  readonly part?: ExportBundlePartInfo;
}

export interface ExportBundleOptions {
  readonly tenantId: string;
  readonly accountId: string;
  /** The principal's device key; `sign` returns the encoded signature of the manifest's canonical JSON without `signature`. */
  readonly signer: { readonly principal: string; sign(bytes: Uint8Array): Promise<string> };
  readonly includeMedia?: boolean;
  readonly part?: ExportBundlePartInfo;
  readonly now?: () => Date;
}

const failed = (params: Record<string, string>): Result<never, AppError> => err(exportErrors.make('PRIVACY_EXPORT_SECTION_FAILED', { params }));

export async function buildExportBundle(sections: readonly ExportSectionPort[], options: ExportBundleOptions): Promise<Result<{ readonly manifest: ExportManifest; readonly text: string }, AppError>> {
  if (!sections.length) return err(appError('VALIDATION_FAILED'));
  const ordered = sections.map((port) => ({ port, info: port.section() })).sort((a, b) => a.info.name < b.info.name ? -1 : a.info.name > b.info.name ? 1 : 0);
  for (let index = 1; index < ordered.length; index++) {
    const { name, moduleId } = ordered[index]!.info;
    if (ordered[index - 1]!.info.name === name) return failed({ reason: 'duplicate_section', section: name, moduleId, otherModuleId: ordered[index - 1]!.info.moduleId });
  }
  const now = options.now ?? (() => new Date());
  const exportedAt = now().toISOString();
  const counts: Record<string, number> = {};
  const hashes: Record<string, string> = {};
  const sectionExportedAt: Record<string, string> = {};
  const body: string[] = [];
  for (const { port, info } of ordered) {
    const lines: string[] = [];
    const at = now().toISOString();
    const broken = () => failed({ section: info.name, moduleId: info.moduleId });
    try {
      for await (const line of port.lines({ tenantId: options.tenantId, exportedAt }, { includeMedia: options.includeMedia ?? false, ownerDid: options.signer.principal })) {
        const fields = Object.hasOwn(info.classifications, line.schema) ? info.classifications[line.schema] : undefined;
        if (!fields || !info.schemas.includes(line.schema)) return broken();
        // The export is the owner's own copy, so P2 and P3 flow; P4 and unclassified paths never do (CTR-PRV-001).
        const safe = redactForExport(line.record, { schema: line.schema, fields }, { owner: true });
        if (safe.refused) return broken();
        lines.push(`${canonicalJson({ schema: line.schema, record: safe.value })}\n`);
      }
    } catch { return broken(); }
    counts[info.name] = lines.length;
    hashes[info.name] = await sha256Hex(lines.join(''));
    sectionExportedAt[info.name] = at;
    body.push(...lines);
  }
  const manifest: ExportManifest = {
    format: EXPORT_FORMAT,
    exportedAt,
    accountId: options.accountId,
    did: options.signer.principal,
    modules: [...new Set(ordered.map(({ info }) => info.moduleId))].sort(),
    counts,
    sha256: hashes,
    sectionExportedAt,
    ...(options.part !== undefined ? { part: options.part } : {}),
  };
  const signature = await options.signer.sign(new TextEncoder().encode(canonicalJson(manifest)));
  return ok({ manifest, text: `${canonicalJson({ ...manifest, signature })}\n${body.join('')}` });
}

export {
  exportErrors,
  recordSection,
  registerExportSection,
  userExportSections,
  REQUIRED_EXPORT_SECTIONS,
  type ExportRecordContext,
  type ExportRecordSpec,
  type ExportSectionDefinition,
  type ExportSectionInfo,
  type ExportSectionPort,
} from './registry.ts';

export {
  IMPORT_MAX_PARTS,
  IMPORT_PREVIEW_TTL_MS,
  createImportCoordinator,
  parseAndVerifyExportBundle,
  parseAndVerifyExportBundleSet,
  type BundleDeviceKey,
  type BundleHandleInput,
  type BundleRecordLine,
  type ExportBundlePartInfo,
  type ImportCommitReport,
  type ImportCommitSectionReport,
  type ImportConflict,
  type ImportCoordinator,
  type ImportCoordinatorOptions,
  type ImportGuardPort,
  type ImportPreviewReport,
  type ImportPreviewSectionReport,
  type ImportSectionContext,
  type ImportSectionPort,
  type ImportSectionResult,
  type ImportSkippedInvalid,
  type ManifestSignatureVerifier,
  type ParsedExportBundle,
  type ParsedExportManifest,
  type StoredImportPreview,
} from './importer.ts';

export {
  EXPORT_ACTIVE_TIMEOUT_MS,
  EXPORT_EXPIRY_MS,
  EXPORT_FRESH_UNLOCK_MS,
  EXPORT_JOB_STATUSES,
  EXPORT_MAX_BYTES,
  EXPORT_MAX_SECTIONS,
  EXPORT_RATE_WINDOW_MS,
  EXPORT_REQUESTS_PER_24H,
  EXPORT_RESUME_WINDOW_MS,
  EXPORT_SECTION_STATES,
  EXPORT_STORAGE_HEADROOM_FACTOR,
  completeExportJob,
  createMemoryExportBundleStore,
  exportDefinitions,
  exportExpiredEvent,
  exportFailedEvent,
  exportJobMachine,
  exportJobPartSchema,
  exportJobRepo,
  exportJobSchema,
  exportJobSectionSchema,
  exportReadyEvent,
  failExportJob,
  sweepExpiredExportJobs,
  type ExportBundleStorePort,
  type ExportDownloadHandle,
  type ExportJobPart,
  type ExportJobRecord,
  type ExportJobSection,
  type ExportJobStatus,
  type ExportModuleOptions,
  type ExportSectionState,
} from './jobs.ts';
