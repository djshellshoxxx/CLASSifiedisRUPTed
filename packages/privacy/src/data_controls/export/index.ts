// F10.S01.M03 Data export: the orchestrator of CTR-IOX-001 IOX-5. Each module owns its export section; this
// composes them into one signed classrup-export/v1 JSON Lines bundle. It never yields a partial bundle.
// Not built yet: the ExportJob state machine, encrypted 7-day storage, media parts and import (IOX-2).
import { appError, canonicalJson, defineErrors, err, ok, sha256Hex, type AppError, type Result } from '@classrup/kernel';
import { redactForExport, type ClassificationMap } from '../../security_boundaries/model/index.ts';

export const EXPORT_MODULE = 'F10.S01.M03';
export const EXPORT_FORMAT = 'classrup-export/v1';

export const exportErrors = defineErrors({
  PRIVACY_EXPORT_SECTION_FAILED: { status: 500, retryable: true },
});

export interface ExportSectionInfo {
  readonly name: string;
  readonly moduleId: string;
  /** Every schema the section may emit, each with a classification map. */
  readonly schemas: readonly string[];
  readonly media: boolean;
  readonly classifications: Readonly<Record<string, ClassificationMap['fields']>>;
}

/** The read side of ExportSectionPort. The module that owns the records implements it. */
export interface ExportSectionPort {
  section(): ExportSectionInfo;
  lines(snapshot: { readonly tenantId: string; readonly exportedAt: string },
    ctx: { readonly includeMedia: boolean; readonly ownerDid: string }): AsyncIterable<{ readonly schema: string; readonly record: unknown }>;
}

export interface ExportManifest {
  readonly format: typeof EXPORT_FORMAT;
  readonly exportedAt: string;
  readonly accountId: string;
  readonly did: string;
  readonly modules: readonly string[];
  readonly counts: Readonly<Record<string, number>>;
  readonly sha256: Readonly<Record<string, string>>;
  readonly sectionExportedAt: Readonly<Record<string, string>>;
}

export interface ExportBundleOptions {
  readonly tenantId: string;
  readonly accountId: string;
  /** The principal's device key; `sign` returns the encoded signature of the manifest's canonical JSON without `signature`. */
  readonly signer: { readonly principal: string; sign(bytes: Uint8Array): Promise<string> };
  readonly includeMedia?: boolean;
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
  const manifest: ExportManifest = { format: EXPORT_FORMAT, exportedAt, accountId: options.accountId, did: options.signer.principal,
    modules: [...new Set(ordered.map(({ info }) => info.moduleId))].sort(), counts, sha256: hashes, sectionExportedAt };
  const signature = await options.signer.sign(new TextEncoder().encode(canonicalJson(manifest)));
  return ok({ manifest, text: `${canonicalJson({ ...manifest, signature })}\n${body.join('')}` });
}

export { recordSection, registerExportSection, userExportSections, REQUIRED_EXPORT_SECTIONS, type ExportRecordContext, type ExportRecordSpec, type ExportSectionDefinition } from './registry.ts';
