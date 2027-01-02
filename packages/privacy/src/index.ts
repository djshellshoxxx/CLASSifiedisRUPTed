import type { AnyDefinition } from '@classrup/kernel';
import { consentDefinitions, type ConsentModuleOptions } from './data_controls/consent/index.ts';
import { deletionDefinitions, type DeletionModuleOptions } from './data_controls/delete/index.ts';
import { exportDefinitions, type ExportModuleOptions } from './data_controls/export/index.ts';
import { retentionDefinitions, type RetentionModuleOptions } from './data_controls/retention/index.ts';

export * as metadata from './security_boundaries/metadata/index.ts';
export * as classification from './security_boundaries/model/index.ts';
export * as consent from './data_controls/consent/index.ts';
export * as retention from './data_controls/retention/index.ts';
export * as dataExport from './data_controls/export/index.ts';
export * as deletion from './data_controls/delete/index.ts';

export interface PrivacyDataControlsOptions {
  readonly consent?: ConsentModuleOptions;
  readonly retention?: RetentionModuleOptions;
  readonly dataExport?: ExportModuleOptions;
  readonly deletion?: DeletionModuleOptions;
}

/** Combined F10.S01.M01..M04 command, query, and subscriber definitions (31 operations + opt-out subscriber). */
export function privacyDataControlsDefinitions(options: PrivacyDataControlsOptions = {}) {
  const consent = consentDefinitions(options.consent);
  const retention = retentionDefinitions(options.retention);
  const dataExport = exportDefinitions(options.dataExport);
  const deletion = deletionDefinitions(options.deletion);
  const all: readonly AnyDefinition[] = [
    ...consent.all,
    ...retention.all,
    ...dataExport.all,
    ...deletion.all,
  ];
  return { consent, retention, dataExport, deletion, all };
}
