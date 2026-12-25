// Secret manifest schema, built-in relay secret definitions, and config export/import (F16.S01.M02 / PS-127).
// Note: F15.S02.M01 owns the relay signing key file and is deliberately absent from this manifest.
// Isomorphic: zero node: imports.
import { appError, err, ok, z, type AppError, type Result } from '@classrup/kernel';
import type { Secret, SecretKind, SecretSource } from './secret.ts';

export const SECRET_MANIFEST_VERSION = 1 as const;
export const RELAY_SECRET_PREFIX = 'RELAY_SECRET_' as const;
export const SECRET_SHORT_NAME_RE = /^[A-Z0-9_]+$/;
export const SECRET_ENV_NAME_RE = /^RELAY_SECRET_[A-Z0-9_]+$/;

export interface SecretManifestEntry {
  readonly name: string;
  readonly envName: string;
  readonly purpose: string;
  readonly kind: SecretKind;
  readonly minLength: number;
  readonly lengthUnit: 'bytes' | 'chars';
  readonly rotationPeriodDays: number;
  readonly required: boolean;
  readonly optional?: boolean;
  readonly deprecatedInRelease?: string;
}

export interface SecretManifest {
  readonly manifestVersion: number;
  readonly entries: readonly SecretManifestEntry[];
}

/** Canonical built-in manifest owned by F16.S01.M02. Relay signing key is excluded (owned by F15.S02.M01). */
export const DEFAULT_SECRET_MANIFEST: SecretManifest = Object.freeze({
  manifestVersion: SECRET_MANIFEST_VERSION,
  entries: Object.freeze([
    Object.freeze({
      name: 'DATA_KEY',
      envName: 'RELAY_SECRET_DATA_KEY',
      purpose: 'Wrap per-object storage encryption keys',
      kind: 'data-wrapping',
      minLength: 32,
      lengthUnit: 'bytes',
      rotationPeriodDays: 90,
      required: true,
    }),
    Object.freeze({
      name: 'AUDIT_PEPPER',
      envName: 'RELAY_SECRET_AUDIT_PEPPER',
      purpose: 'HMAC-SHA256 pseudonymization pepper for relay audit log actors',
      kind: 'comparison',
      minLength: 32,
      lengthUnit: 'bytes',
      rotationPeriodDays: 180,
      required: true,
    }),
    Object.freeze({
      name: 'VAPID_PRIVATE_KEY',
      envName: 'RELAY_SECRET_VAPID_PRIVATE_KEY',
      purpose: 'Web Push VAPID signing private key',
      kind: 'signing',
      minLength: 32,
      lengthUnit: 'bytes',
      rotationPeriodDays: 180,
      required: true,
    }),
    Object.freeze({
      name: 'SMTP_PASSWORD',
      envName: 'RELAY_SECRET_SMTP_PASSWORD',
      purpose: 'SMTP outbound notification credential',
      kind: 'comparison',
      minLength: 16,
      lengthUnit: 'chars',
      rotationPeriodDays: 90,
      required: true,
    }),
  ]),
});

export function normalizeSecretName(name: string): Result<{ readonly shortName: string; readonly envName: string }, AppError> {
  const shortName = name.startsWith(RELAY_SECRET_PREFIX) ? name.slice(RELAY_SECRET_PREFIX.length) : name;
  if (!SECRET_SHORT_NAME_RE.test(shortName)) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'name', code: 'INVALID_SECRET_NAME' }] }));
  }
  const envName = `${RELAY_SECRET_PREFIX}${shortName}`;
  if (!SECRET_ENV_NAME_RE.test(envName)) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'name', code: 'INVALID_SECRET_NAME' }] }));
  }
  return ok({ shortName, envName });
}

export interface SecretConfigExportEntry {
  readonly name: string;
  readonly envName: string;
  readonly purpose: string;
  readonly kind: SecretKind;
  readonly minLength: number;
  readonly lengthUnit: 'bytes' | 'chars';
  readonly rotationPeriodDays: number;
  readonly source: SecretSource | 'missing';
  readonly status: 'loaded' | 'missing';
  readonly bytes?: number;
  readonly loadedAt?: string;
  readonly lastRotatedAt?: string;
}

export interface DataKeyVersionExport {
  readonly version: string;
  readonly objectCount: number;
  readonly loaded: boolean;
  readonly source?: SecretSource;
  readonly rotatedAt?: string;
}

export interface SecretConfigExport {
  readonly format: 'classrup.security.secret_config/v1';
  readonly manifestVersion: number;
  readonly exportedAt: string;
  readonly entries: readonly SecretConfigExportEntry[];
  readonly dataKeyVersions: readonly DataKeyVersionExport[];
}

export function exportSecretConfig(params: {
  readonly manifest?: SecretManifest;
  readonly secrets: ReadonlyMap<string, Secret> | readonly Secret[];
  readonly dataKeyVersions?: readonly DataKeyVersionExport[];
  readonly rotationDates?: Readonly<Record<string, string>>;
  readonly exportedAt: string;
}): SecretConfigExport {
  const manifest = params.manifest ?? DEFAULT_SECRET_MANIFEST;
  const byName = new Map<string, Secret>();
  const list = params.secrets instanceof Map ? [...params.secrets.values()] : params.secrets;
  for (const s of list) {
    byName.set(s.name, s);
  }

  const entries: SecretConfigExportEntry[] = manifest.entries.map((entry) => {
    const loaded = byName.get(entry.name) ?? byName.get(entry.envName);
    const rotatedAt = params.rotationDates?.[entry.name] ?? params.rotationDates?.[entry.envName];
    return {
      name: entry.name,
      envName: entry.envName,
      purpose: entry.purpose,
      kind: entry.kind,
      minLength: entry.minLength,
      lengthUnit: entry.lengthUnit,
      rotationPeriodDays: entry.rotationPeriodDays,
      source: loaded ? loaded.source : 'missing',
      status: loaded ? 'loaded' : 'missing',
      ...(loaded ? { bytes: loaded.bytes, loadedAt: loaded.loadedAt } : {}),
      ...(rotatedAt ? { lastRotatedAt: rotatedAt } : {}),
    };
  });

  return {
    format: 'classrup.security.secret_config/v1',
    manifestVersion: manifest.manifestVersion,
    exportedAt: params.exportedAt,
    entries,
    dataKeyVersions: [...(params.dataKeyVersions ?? [])],
  };
}

const KNOWN_ENTRY_NAMES = new Set(DEFAULT_SECRET_MANIFEST.entries.map((e) => e.name));

const manifestEntryInputSchema = z.strictObject({
  name: z.string().max(4096).regex(SECRET_SHORT_NAME_RE),
  envName: z.string().max(4096).regex(SECRET_ENV_NAME_RE),
  purpose: z.string().min(3).max(200),
  kind: z.enum(['data-wrapping', 'comparison', 'signing']),
  minLength: z.int().min(16).max(4096),
  lengthUnit: z.enum(['bytes', 'chars']),
  rotationPeriodDays: z.int().min(1).max(3650),
  required: z.boolean(),
  optional: z.boolean().optional(),
  deprecatedInRelease: z.string().min(1).max(64).optional(),
});

const manifestInputSchema = z.strictObject({
  manifestVersion: z.int().min(1),
  entries: z.array(manifestEntryInputSchema).min(1).max(64),
});

/**
 * Imports and validates a secret manifest (PS-127-10).
 * Rejects unknown or malformed entries with VALIDATION_FAILED.
 * Supports additive optional entries when `allowAdditiveOptional` is enabled for rollback safety.
 */
export function importSecretManifest(
  raw: unknown,
  options: { readonly allowAdditiveOptional?: boolean; readonly knownNames?: ReadonlySet<string> } = {},
): Result<SecretManifest, AppError> {
  const parsed = manifestInputSchema.safeParse(raw);
  if (!parsed.success) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'manifest', code: 'INVALID_MANIFEST' }] }));
  }

  const allowedNames = options.knownNames ?? KNOWN_ENTRY_NAMES;
  const seen = new Set<string>();
  const accepted: SecretManifestEntry[] = [];

  for (const entry of parsed.data.entries) {
    if (entry.envName !== `${RELAY_SECRET_PREFIX}${entry.name}`) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: `entries.${entry.name}`, code: 'ENV_NAME_MISMATCH' }] }));
    }
    if (seen.has(entry.name)) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: `entries.${entry.name}`, code: 'DUPLICATE_ENTRY' }] }));
    }
    seen.add(entry.name);

    const minRequired = entry.kind === 'comparison' && entry.lengthUnit === 'chars' ? 16 : 32;
    if (entry.minLength < minRequired) {
      return err(appError('VALIDATION_FAILED', { fields: [{ path: `entries.${entry.name}.minLength`, code: 'BELOW_MINIMUM' }] }));
    }

    if (!allowedNames.has(entry.name)) {
      if (options.allowAdditiveOptional && entry.optional === true && !entry.required) {
        // Additive optional secret ignored on rollback to an older release.
        continue;
      }
      return err(appError('VALIDATION_FAILED', { fields: [{ path: `entries.${entry.name}`, code: 'UNKNOWN_SECRET_ENTRY' }] }));
    }

    accepted.push(Object.freeze(entry));
  }

  return ok(Object.freeze({ manifestVersion: parsed.data.manifestVersion, entries: Object.freeze(accepted) }));
}
