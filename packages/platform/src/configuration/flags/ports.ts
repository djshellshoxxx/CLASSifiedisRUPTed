// F15.S04.M02 injected ports and pure F10 privacy adapter interfaces (no @classrup/privacy import; both are Layer 1).
import type { Actor } from '@classrup/kernel';
import type { FlagClassificationMap, FlagSetting } from './schema.ts';

export const FLAG_PORTS = {
  /** Registry override (fixtures only); production uses the compiled-in registry from F15.S04.M01. */
  registry: 'platform.flag.registry',
  /** MetricsRegistry of the relay (the vault sends no telemetry and keeps local counters only; OBS-7). */
  metrics: 'platform.flag.metrics',
  /** F16.S01.M01 RoleAssignment lookup for tenant:<tenantId> operator or relay admin. */
  relayRole: 'platform.flag.relay_role',
  /** F15.S04.M03 relay tenant existence check. */
  tenants: 'platform.flag.tenants',
  /** Local vault principal ownership check. */
  vaultOwner: 'platform.flag.vault_owner',
  /** Vault "Show beta features" switch state. */
  showBetaFeatures: 'platform.flag.show_beta_features',
  /** Shared FlagRuntime (cache, last-committed fallback, rate limiter) for a process. */
  runtime: 'platform.flag.runtime',
} as const;

export interface RelayRolePort {
  hasRelayRole(q: {
    readonly actor: Actor;
    readonly tenantId: string;
    readonly roles: readonly ('operator' | 'admin')[];
  }): boolean | Promise<boolean>;
}

export interface TenantDirectoryPort {
  exists(tenantId: string): boolean | Promise<boolean>;
}

export interface VaultOwnerPort {
  isOwner(q: { readonly actor: Actor; readonly tenantId: string }): boolean | Promise<boolean>;
}

// ------------------------------------------------------------------ Pure F10 Privacy Port Interfaces

export interface ExportSectionInfo {
  readonly name: string;
  readonly moduleId: string;
  readonly schemas: readonly string[];
  readonly media: boolean;
  readonly classifications: Readonly<Record<string, FlagClassificationMap>>;
}

export interface ExportSectionSnapshot {
  readonly tenantId: string;
  readonly exportedAt?: string;
}

export interface ExportSectionContext {
  readonly includeMedia: boolean;
  readonly mediaFrom?: string;
  readonly mediaTo?: string;
  readonly ownerDid: string;
}

export interface ExportLine {
  readonly schema: string;
  readonly record: FlagSetting;
}

export interface ImportSectionContext {
  readonly dryRun: boolean;
  readonly ownerDid: string;
  readonly tenantId: string;
}

export interface ImportConflict {
  readonly key: string;
  readonly id: string;
  readonly reason: string;
}

export interface ImportSkipped {
  readonly key?: string;
  readonly reason: string;
}

export interface ImportResult {
  readonly imported: number;
  readonly skippedIdentical: number;
  readonly conflicts: readonly ImportConflict[];
  readonly skippedInvalid: readonly ImportSkipped[];
}

/** Pure interface matching F10.S01.M03 ExportSectionPort. */
export interface ExportSectionPort {
  section(): ExportSectionInfo;
  count(snapshot: ExportSectionSnapshot): number | Promise<number>;
  lines(snapshot: ExportSectionSnapshot, ctx: ExportSectionContext): AsyncIterable<ExportLine>;
  importLines(lines: AsyncIterable<{ readonly schema: string; readonly record: unknown }>, ctx: ImportSectionContext): Promise<ImportResult>;
}

export interface DeletionPlanContext {
  readonly requestId: string;
  readonly did: string;
  readonly keepEvidence: boolean;
}

export interface DeletionBlocker {
  readonly kind: string;
  readonly ref: string;
  readonly counterparties: readonly string[];
}

export interface DeletionPlan {
  readonly moduleId: string;
  readonly willDelete: readonly string[];
  readonly willPseudonymize: readonly string[];
  readonly blockers: readonly DeletionBlocker[];
  readonly steps: readonly string[];
}

export interface DeletionExecuteContext {
  readonly requestId: string;
  readonly tenantId: string;
  readonly step: string;
}

export interface DeletionExecuteResult {
  readonly done: boolean;
  readonly counts: Readonly<Record<string, number>>;
}

export interface DeletionPseudonymizeContext {
  readonly requestId: string;
  readonly tenantId: string;
  readonly pseudonym: string;
}

export interface DeletionPseudonymizeResult {
  readonly count: number;
}

/** Pure interface matching F10.S01.M04 DeletionPort. */
export interface DeletionPort {
  plan(ctx: DeletionPlanContext): DeletionPlan | Promise<DeletionPlan>;
  execute(ctx: DeletionExecuteContext): DeletionExecuteResult | Promise<DeletionExecuteResult>;
  pseudonymize(ctx: DeletionPseudonymizeContext): DeletionPseudonymizeResult | Promise<DeletionPseudonymizeResult>;
}

export interface RetentionKindSpec {
  readonly kind: string;
  readonly class: 'RET-EPHEMERAL' | 'RET-SHORT' | 'RET-STANDARD' | 'RET-EVIDENCE' | 'RET-AUDIT' | 'RET-SIGNAL';
  readonly anchorField: string;
  readonly createdField?: string;
}

export interface RetentionPurgeQuery {
  readonly kind: string;
  readonly olderThan: string;
  readonly cursor?: string;
  readonly limit?: number;
}

export interface RetentionPurgeResult {
  readonly purged: number;
  readonly rolledUp: number;
  readonly skippedHeld: number;
  readonly nextCursor?: string;
}

export interface RetentionPurgeSubjectQuery {
  readonly subject: { readonly kind: 'author' | 'record' | 'mailbox'; readonly ref: string };
  readonly cursor?: string;
  readonly limit?: number;
}

export interface RetentionPurgeSubjectResult {
  readonly purged: number;
  readonly sealed: number;
  readonly nextCursor?: string;
}

/** Pure interface matching F10.S01.M02 RetentionPurgePort. */
export interface RetentionPurgePort {
  kinds(): readonly RetentionKindSpec[];
  purge(q: RetentionPurgeQuery): RetentionPurgeResult | Promise<RetentionPurgeResult>;
  purgeSubject(q: RetentionPurgeSubjectQuery): RetentionPurgeSubjectResult | Promise<RetentionPurgeSubjectResult>;
}
