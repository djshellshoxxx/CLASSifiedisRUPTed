// F15.S04.M03 Tenants: injected ports, TenantPort contract, RoleBootstrapPort, RelaySignerPort, and pure F10 privacy interfaces.
import type { Actor, AppError, Result } from '@classrup/kernel';
import type {
  LocalSettings,
  TenantClassificationMap,
  TenantConfigStatement,
  TenantLimits,
  TenantStatus,
} from './schema.ts';

export const TENANT_PORTS = {
  /** F16.S01.M01 RoleBootstrapPort for atomic first-tenant + role creation. */
  roleBootstrap: 'platform.tenant.role_bootstrap',
  /** F16.S01.M01 RoleAssignment lookup/mutation port (operator scope tenant:<id>, relay admin). */
  roles: 'platform.tenant.roles',
  /** F15.S02.M01 RelaySignerPort signing classrup.platform.tenant_config/v1 under classrup-tenant-config:v1. */
  signer: 'platform.tenant.signer',
  /** Shared TenantRuntime (cache, rate limiter, singleTenant config, relayId). */
  runtime: 'platform.tenant.runtime',
  /** MetricsRegistry on a relay (vault sends no telemetry). */
  metrics: 'platform.tenant.metrics',
  /** Boolean flag marking local CLI bootstrap invocations (allows adminKey / breakGlassReason). */
  cliBootstrap: 'platform.tenant.cli_bootstrap',
  /** Local vault principal ownership check for LocalSettings. */
  vaultOwner: 'platform.tenant.vault_owner',
} as const;

export interface TenantRoleAssignment {
  readonly assignmentId: string;
  readonly subjectKey: string;
  readonly role: 'operator' | 'admin';
  readonly scope: string;
  readonly expiresAt?: string | undefined;
}

export interface RoleBootstrapInput {
  readonly adminKey?: string | undefined;
  readonly operatorKeys: readonly string[];
  readonly tenantId: string;
  readonly breakGlassReason?: string | undefined;
  readonly osUser?: string | undefined;
}

export interface RoleBootstrapResult {
  readonly roleAssignmentIds: readonly string[];
  readonly breakGlass?: boolean | undefined;
}

/** F16.S01.M01 bootstrap port invoked inside platform.tenant.create in the same transaction. */
export interface RoleBootstrapPort {
  bootstrap(input: RoleBootstrapInput): Result<RoleBootstrapResult, AppError> | Promise<Result<RoleBootstrapResult, AppError>>;
}

/** F16.S01.M01 role query/mutation port for tenant-scoped operators and relay admins. */
export interface TenantRolePort {
  hasRole(q: {
    readonly actor: Actor;
    readonly tenantId?: string | undefined;
    readonly roles: readonly ('operator' | 'admin')[];
  }): boolean | Promise<boolean>;
  listOperatorAssignments(tenantId: string): readonly TenantRoleAssignment[] | Promise<readonly TenantRoleAssignment[]>;
  assignOperator(input: {
    readonly tenantId: string;
    readonly subjectKey: string;
    readonly expiresInMs: number;
    readonly actor: Actor;
  }): Result<TenantRoleAssignment, AppError> | Promise<Result<TenantRoleAssignment, AppError>>;
  revokeAssignment(input: {
    readonly tenantId: string;
    readonly assignmentId: string;
    readonly actor: Actor;
  }): Result<void, AppError> | Promise<Result<void, AppError>>;
  revokeAllForTenant?(tenantId: string, actor: Actor): Result<number, AppError> | Promise<Result<number, AppError>>;
}

export interface UnsignedTenantConfig {
  readonly schema: 'classrup.platform.tenant_config/v1';
  readonly relayId: string;
  readonly tenantId: string;
  readonly slug: string;
  readonly displayName: string;
  readonly revision: number;
  readonly status: TenantStatus;
  readonly suspendedReason?: string | undefined;
  readonly allowedCurrencies: readonly string[];
  readonly jurisdictionProfile: { readonly publisherId?: string | undefined; readonly code: string };
  readonly defaultLocale: string;
  readonly limits: TenantLimits;
  readonly promotion?: TenantConfigStatement['promotion'] | undefined;
  readonly operatorKeys: readonly string[];
  readonly issuedAt: string;
}

export interface SignedTenantConfigResult {
  readonly relayId: string;
  readonly keyId: string;
  readonly sig: string;
}

/** F15.S02.M01 RelaySignerPort signing classrup.platform.tenant_config/v1 under classrup-tenant-config:v1. */
export interface RelaySignerPort {
  readonly relayId: string;
  signTenantConfig(payload: UnsignedTenantConfig, cid: string): SignedTenantConfigResult | Promise<SignedTenantConfigResult>;
}

export interface TenantVaultOwnerPort {
  isOwner(q: { readonly actor: Actor; readonly tenantId: string }): boolean | Promise<boolean>;
}

/**
 * TenantPort served to the bus (write gate), relay process, and named enforcers
 * (F06.S01.M01, F06.S02.M03, F08.S01.M01, F02.S02.M03, F11.S01.M02, F15.S02.M01).
 */
export interface TenantPort {
  exists(tenantId: string): boolean | Promise<boolean>;
  status(tenantId: string): TenantStatus | undefined | Promise<TenantStatus | undefined>;
  assertWriteAllowed(tenantId: string): Result<void, AppError> | Promise<Result<void, AppError>>;
  limits(tenantId: string): Result<TenantLimits, AppError> | Promise<Result<TenantLimits, AppError>>;
  allowedCurrencies(tenantId: string): Result<readonly string[], AppError> | Promise<Result<readonly string[], AppError>>;
  maxCycleLength(tenantId: string): Result<number, AppError> | Promise<Result<number, AppError>>;
  getConfig(tenantId: string): Result<TenantConfigStatement, AppError> | Promise<Result<TenantConfigStatement, AppError>>;
  invalidate(tenantId?: string): void;
}

/** Vault operatorKeys resolver registered with F11.S01.M01 by inverted registration (no depends_on edge). */
export interface TenantOperatorKeysResolver {
  operatorKeys(relayId: string): Promise<readonly string[] | undefined>;
}

// ------------------------------------------------------------------ Pure F10 Privacy Port Interfaces (no @classrup/privacy import)

export interface TenantExportSectionInfo {
  readonly name: string;
  readonly moduleId: string;
  readonly schemas: readonly string[];
  readonly media: boolean;
  readonly classifications: Readonly<Record<string, TenantClassificationMap>>;
}

export interface TenantExportLine {
  readonly schema: string;
  readonly record: LocalSettings;
}

export interface TenantImportResult {
  readonly imported: number;
  readonly skippedIdentical: number;
  readonly sanitizedFields: readonly string[];
  readonly skippedInvalid: readonly { readonly reason: string }[];
}

export interface TenantExportSectionPort {
  section(): TenantExportSectionInfo;
  count(snapshot: { readonly tenantId: string }): Promise<number>;
  lines(snapshot: { readonly tenantId: string }, ctx: { readonly ownerDid: string }): AsyncIterable<TenantExportLine>;
  importLines(
    lines: AsyncIterable<{ readonly schema: string; readonly record: unknown }>,
    ctx: { readonly dryRun: boolean; readonly ownerDid: string; readonly tenantId: string },
  ): Promise<TenantImportResult>;
}

export interface TenantDeletionPort {
  plan(ctx: { readonly requestId: string; readonly did: string; readonly keepEvidence: boolean }): {
    readonly moduleId: string;
    readonly willDelete: readonly string[];
    readonly willPseudonymize: readonly string[];
    readonly blockers: readonly { readonly kind: string; readonly ref: string; readonly counterparties: readonly string[] }[];
    readonly steps: readonly string[];
  };
  execute(ctx: { readonly requestId: string; readonly tenantId: string; readonly step: string }): Promise<{ readonly done: boolean; readonly counts: Readonly<Record<string, number>> }>;
  pseudonymize(ctx: { readonly requestId: string; readonly tenantId: string; readonly pseudonym: string }): { readonly count: number };
}

export interface TenantRetentionPurgePort {
  kinds(): readonly { readonly kind: string; readonly class: 'RET-STANDARD'; readonly anchorField: string }[];
  purge(q: { readonly kind: string; readonly olderThan: string; readonly limit?: number }): Promise<{ readonly purged: number; readonly rolledUp: number; readonly skippedHeld: number }>;
  purgeSubject(q: { readonly subject: { readonly kind: 'author' | 'record' | 'mailbox'; readonly ref: string }; readonly limit?: number }): { readonly purged: number; readonly sealed: number };
}
