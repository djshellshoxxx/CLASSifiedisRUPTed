// Secret loader, file permission checks, atomic SIGHUP reload with overlap window, and SecretStore
// (F16.S01.M02 / PS-127). 100% isomorphic: filesystem/env access is injected via SecretEnvFsPort.
import {
  appError,
  codePointLength,
  createSystemClock,
  err,
  ok,
  type AppError,
  type Clock,
  type Logger,
  type MetricsRegistry,
  type Result,
} from '@classrup/kernel';
import { securitySecretErrors } from './errors.ts';
import {
  DEFAULT_SECRET_MANIFEST,
  normalizeSecretName,
  type DataKeyVersionExport,
  type SecretManifest,
  type SecretManifestEntry,
} from './manifest.ts';
import { createSecret, equalConstantTime, type Secret, type SecretKind } from './secret.ts';

export const MAX_SECRET_FILE_BYTES = 4096;
export const DEFAULT_OVERLAP_MS = 120_000;
export const MAX_OVERLAP_MS = 300_000;
export const MAX_TRANSIENT_IO_RETRIES = 3;
export const DEFAULT_RETRY_SPACING_MS = 100;

const TEXT_ENCODER = new TextEncoder();
const TRANSIENT_IO_CODES = new Set(['EAGAIN', 'EBUSY', 'EINTR', 'ETIMEDOUT', 'EIO', 'EWOULDBLOCK']);
const PERMISSION_IO_CODES = new Set(['EACCES', 'EPERM', 'ELOOP', 'ENOTDIR', 'EISDIR']);

export interface SecretFileStat {
  readonly isFile: boolean;
  readonly isSymbolicLink: boolean;
  readonly mode: number;
  readonly uid: number;
  readonly size: number;
  readonly dev?: number;
  readonly ino?: number;
}

export interface SecretEnvFsPort {
  getEnv(key: string): string | undefined;
  currentUid(): number;
  statFile(path: string): SecretFileStat;
  readFileUtf8(path: string): string;
  /** Optional atomic lstat -> open(O_NOFOLLOW) -> fstat -> read helper in Node adapter. */
  readSecretFileSecure?(
    path: string,
    maxBytes: number,
    expectedUid: number,
  ): { readonly stat: SecretFileStat; readonly content: string };
  sleep?(ms: number): Promise<void> | void;
}

export interface CheckSecretFileOptions {
  readonly maxBytes?: number;
  readonly maxRetries?: number;
  readonly retryDelayMs?: number;
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function validateFileStat(path: string, stat: SecretFileStat, expectedUid: number, maxBytes: number): Result<void, AppError> {
  if (stat.isSymbolicLink) {
    return err(securitySecretErrors.make('SECURITY_SECRET_PERMISSIONS', { params: { path, reason: 'symlink' } }));
  }
  if (!stat.isFile) {
    return err(securitySecretErrors.make('SECURITY_SECRET_PERMISSIONS', { params: { path, reason: 'not_regular_file' } }));
  }
  if (stat.uid !== expectedUid) {
    return err(securitySecretErrors.make('SECURITY_SECRET_PERMISSIONS', { params: { path, reason: 'owner_mismatch' } }));
  }
  const perms = stat.mode & 0o777;
  if (perms !== 0o400 && perms !== 0o600) {
    return err(securitySecretErrors.make('SECURITY_SECRET_PERMISSIONS', { params: { path, reason: 'unsafe_mode', mode: `0${perms.toString(8)}` } }));
  }
  if (!Number.isFinite(stat.size) || stat.size < 0 || stat.size > maxBytes) {
    return err(securitySecretErrors.make('SECURITY_SECRET_PERMISSIONS', { params: { path, reason: 'size_exceeded', maxBytes } }));
  }
  return ok(undefined);
}

function mapFileError(path: string, error: unknown): { readonly error: AppError; readonly transient: boolean } {
  const code = errorCodeOf(error);
  if (code === 'ENOENT') {
    return {
      error: securitySecretErrors.make('SECURITY_SECRET_MISSING', { params: { path } }),
      transient: false,
    };
  }
  if (code !== undefined && PERMISSION_IO_CODES.has(code)) {
    return {
      error: securitySecretErrors.make('SECURITY_SECRET_PERMISSIONS', { params: { path, reason: code.toLowerCase() } }),
      transient: false,
    };
  }
  if (code === 'SECURITY_SECRET_PERMISSIONS' || code === 'SECURITY_SECRET_MISSING') {
    return {
      error: securitySecretErrors.make(code, { params: { path } }),
      transient: false,
    };
  }
  if (code !== undefined && TRANSIENT_IO_CODES.has(code)) {
    return {
      error: securitySecretErrors.make('SECURITY_SECRET_PERMISSIONS', { params: { path, reason: 'io_error' } }),
      transient: true,
    };
  }
  return {
    error: securitySecretErrors.make('SECURITY_SECRET_PERMISSIONS', { params: { path, reason: 'unreadable' } }),
    transient: false,
  };
}

function readSecretFileOnce(
  path: string,
  envFs: SecretEnvFsPort,
  maxBytes: number,
): { readonly result: Result<{ readonly stat: SecretFileStat; readonly content: string }, AppError>; readonly transient: boolean } {
  if (typeof path !== 'string' || path.trim().length === 0) {
    return {
      result: err(securitySecretErrors.make('SECURITY_SECRET_PERMISSIONS', { params: { path: String(path), reason: 'empty_path' } })),
      transient: false,
    };
  }
  const expectedUid = envFs.currentUid();
  try {
    if (envFs.readSecretFileSecure) {
      const { stat, content } = envFs.readSecretFileSecure(path, maxBytes, expectedUid);
      const checked = validateFileStat(path, stat, expectedUid, maxBytes);
      if (!checked.ok) return { result: checked, transient: false };
      return { result: ok({ stat, content }), transient: false };
    }
    const stat = envFs.statFile(path);
    const checked = validateFileStat(path, stat, expectedUid, maxBytes);
    if (!checked.ok) return { result: checked, transient: false };
    const content = envFs.readFileUtf8(path);
    if (TEXT_ENCODER.encode(content).length > maxBytes) {
      return {
        result: err(securitySecretErrors.make('SECURITY_SECRET_PERMISSIONS', { params: { path, reason: 'size_exceeded', maxBytes } })),
        transient: false,
      };
    }
    return { result: ok({ stat, content }), transient: false };
  } catch (error) {
    const mapped = mapFileError(path, error);
    return { result: err(mapped.error), transient: mapped.transient };
  }
}

/**
 * Validates file permissions, ownership, type (no symlinks), and size (<= 4096 bytes)
 * for any secret file or key file owned by another module (e.g. F15.S02.M01 relay key file).
 */
export function checkSecretFileSync(
  path: string,
  envFs: SecretEnvFsPort,
  options: CheckSecretFileOptions = {},
): Result<SecretFileStat, AppError> {
  const maxBytes = options.maxBytes ?? MAX_SECRET_FILE_BYTES;
  const maxRetries = Math.min(MAX_TRANSIENT_IO_RETRIES, Math.max(0, options.maxRetries ?? MAX_TRANSIENT_IO_RETRIES));
  for (let attempt = 0; ; attempt++) {
    const outcome = readSecretFileOnce(path, envFs, maxBytes);
    if (outcome.result.ok) return ok(outcome.result.value.stat);
    if (!outcome.transient || attempt >= maxRetries) return outcome.result;
  }
}

export async function checkSecretFile(
  path: string,
  envFs: SecretEnvFsPort,
  options: CheckSecretFileOptions = {},
): Promise<Result<SecretFileStat, AppError>> {
  const maxBytes = options.maxBytes ?? MAX_SECRET_FILE_BYTES;
  const maxRetries = Math.min(MAX_TRANSIENT_IO_RETRIES, Math.max(0, options.maxRetries ?? MAX_TRANSIENT_IO_RETRIES));
  const delayMs = options.retryDelayMs ?? DEFAULT_RETRY_SPACING_MS;
  for (let attempt = 0; ; attempt++) {
    const outcome = readSecretFileOnce(path, envFs, maxBytes);
    if (outcome.result.ok) return ok(outcome.result.value.stat);
    if (!outcome.transient || attempt >= maxRetries) return outcome.result;
    if (delayMs > 0) {
      if (envFs.sleep) await envFs.sleep(delayMs);
      else await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

export interface LoadSecretOptions {
  readonly kind?: SecretKind;
  readonly minLength?: number;
  readonly lengthUnit?: 'bytes' | 'chars';
  readonly version?: string;
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly metrics?: MetricsRegistry;
  readonly maxFileBytes?: number;
  readonly maxRetries?: number;
  readonly retryDelayMs?: number;
}

function stripSingleTrailingNewline(value: string): string {
  if (value.endsWith('\r\n')) return value.slice(0, -2);
  if (value.endsWith('\n')) return value.slice(0, -1);
  return value;
}

function validateSecretStrength(
  shortName: string,
  envName: string,
  rawValue: string,
  minLength: number,
  lengthUnit: 'bytes' | 'chars',
): Result<void, AppError> {
  if (rawValue.length === 0) {
    return err(securitySecretErrors.make('SECURITY_SECRET_MISSING', { params: { name: envName } }));
  }
  const actualLength =
    lengthUnit === 'chars' ? codePointLength(rawValue) : TEXT_ENCODER.encode(rawValue).length;
  if (actualLength < minLength) {
    return err(
      securitySecretErrors.make('SECURITY_SECRET_WEAK', {
        params: { name: envName, shortName, minLength, lengthUnit },
      }),
    );
  }
  return ok(undefined);
}

function defaultSpecFor(shortName: string, options: LoadSecretOptions): {
  readonly kind: SecretKind;
  readonly minLength: number;
  readonly lengthUnit: 'bytes' | 'chars';
} {
  const manifestMatch = DEFAULT_SECRET_MANIFEST.entries.find((e) => e.name === shortName);
  if (manifestMatch && options.kind === undefined && options.minLength === undefined && options.lengthUnit === undefined) {
    return {
      kind: manifestMatch.kind,
      minLength: manifestMatch.minLength,
      lengthUnit: manifestMatch.lengthUnit,
    };
  }
  const kind: SecretKind =
    options.kind ??
    manifestMatch?.kind ??
    (shortName.startsWith('DATA_KEY') ? 'data-wrapping' : shortName.includes('VAPID') ? 'signing' : 'comparison');
  const lengthUnit = options.lengthUnit ?? manifestMatch?.lengthUnit ?? (shortName.includes('PASSWORD') ? 'chars' : 'bytes');
  const minLength = options.minLength ?? manifestMatch?.minLength ?? (lengthUnit === 'chars' ? 16 : 32);
  return { kind, minLength, lengthUnit };
}

function recordLoadSuccess(
  secret: Secret,
  logger: Logger | undefined,
  metrics: MetricsRegistry | undefined,
): void {
  logger?.info('secret.loaded', { name: secret.name, source: secret.source, bytes: secret.bytes });
  metrics
    ?.gauge({
      name: 'classrup_security_secrets_loaded',
      help: 'Loaded secrets count by source.',
      labels: ['code'],
    })
    .inc({ code: secret.source });
}

function recordLoadFailure(envName: string, error: AppError, logger: Logger | undefined): void {
  logger?.error('secret.invalid', { name: envName, code: error.code });
}

/**
 * Loads a single secret from `RELAY_SECRET_<NAME>` or `RELAY_SECRET_<NAME>_FILE` synchronously.
 */
export function loadSecretSync(
  name: string,
  envFs: SecretEnvFsPort,
  options: LoadSecretOptions = {},
): Result<Secret, AppError> {
  const normalized = normalizeSecretName(name);
  if (!normalized.ok) return normalized;
  const { shortName, envName } = normalized.value;
  const fileEnvName = `${envName}_FILE`;
  const envVal = envFs.getEnv(envName);
  const fileVal = envFs.getEnv(fileEnvName);

  if (envVal !== undefined && fileVal !== undefined) {
    const error = securitySecretErrors.make('SECURITY_SECRET_AMBIGUOUS', { params: { name: envName } });
    recordLoadFailure(envName, error, options.logger);
    return err(error);
  }
  if (envVal === undefined && fileVal === undefined) {
    const error = securitySecretErrors.make('SECURITY_SECRET_MISSING', { params: { name: envName } });
    recordLoadFailure(envName, error, options.logger);
    return err(error);
  }

  const { kind, minLength, lengthUnit } = defaultSpecFor(shortName, options);
  const clock = options.clock ?? createSystemClock();
  let source: 'env' | 'file';
  let raw: string;

  if (fileVal !== undefined) {
    if (fileVal.trim().length === 0) {
      const error = securitySecretErrors.make('SECURITY_SECRET_MISSING', { params: { name: envName } });
      recordLoadFailure(envName, error, options.logger);
      return err(error);
    }
    const maxBytes = options.maxFileBytes ?? MAX_SECRET_FILE_BYTES;
    const maxRetries = Math.min(MAX_TRANSIENT_IO_RETRIES, Math.max(0, options.maxRetries ?? MAX_TRANSIENT_IO_RETRIES));
    let fileResult: Result<{ readonly stat: SecretFileStat; readonly content: string }, AppError> | undefined;
    for (let attempt = 0; ; attempt++) {
      const outcome = readSecretFileOnce(fileVal, envFs, maxBytes);
      fileResult = outcome.result;
      if (fileResult.ok || !outcome.transient || attempt >= maxRetries) break;
    }
    if (!fileResult.ok) {
      const errWithMeta =
        fileResult.error.code === 'SECURITY_SECRET_MISSING'
          ? securitySecretErrors.make('SECURITY_SECRET_MISSING', {
              params: { ...fileResult.error.params, name: envName },
            })
          : fileResult.error;
      recordLoadFailure(envName, errWithMeta, options.logger);
      return err(errWithMeta);
    }
    source = 'file';
    raw = stripSingleTrailingNewline(fileResult.value.content);
  } else {
    source = 'env';
    raw = envVal as string;
  }

  const strength = validateSecretStrength(shortName, envName, raw, minLength, lengthUnit);
  if (!strength.ok) {
    recordLoadFailure(envName, strength.error, options.logger);
    return strength;
  }

  const secret = createSecret(raw, {
    name: shortName,
    source,
    loadedAt: clock.iso(),
    kind,
    ...(options.version !== undefined ? { version: options.version } : {}),
  });
  recordLoadSuccess(secret, options.logger, options.metrics);
  return ok(secret);
}

/**
 * Loads a single secret from `RELAY_SECRET_<NAME>` or `RELAY_SECRET_<NAME>_FILE`,
 * retrying transient IO errors up to 3 times with 100 ms spacing (PS-127-06).
 * Permission and ambiguity errors are never retried.
 */
export async function loadSecret(
  name: string,
  envFs: SecretEnvFsPort,
  options: LoadSecretOptions = {},
): Promise<Result<Secret, AppError>> {
  const normalized = normalizeSecretName(name);
  if (!normalized.ok) return normalized;
  const { shortName, envName } = normalized.value;
  const fileEnvName = `${envName}_FILE`;
  const envVal = envFs.getEnv(envName);
  const fileVal = envFs.getEnv(fileEnvName);

  if (envVal !== undefined && fileVal !== undefined) {
    const error = securitySecretErrors.make('SECURITY_SECRET_AMBIGUOUS', { params: { name: envName } });
    recordLoadFailure(envName, error, options.logger);
    return err(error);
  }
  if (envVal === undefined && fileVal === undefined) {
    const error = securitySecretErrors.make('SECURITY_SECRET_MISSING', { params: { name: envName } });
    recordLoadFailure(envName, error, options.logger);
    return err(error);
  }

  const { kind, minLength, lengthUnit } = defaultSpecFor(shortName, options);
  const clock = options.clock ?? createSystemClock();
  let source: 'env' | 'file';
  let raw: string;

  if (fileVal !== undefined) {
    if (fileVal.trim().length === 0) {
      const error = securitySecretErrors.make('SECURITY_SECRET_MISSING', { params: { name: envName } });
      recordLoadFailure(envName, error, options.logger);
      return err(error);
    }
    const maxBytes = options.maxFileBytes ?? MAX_SECRET_FILE_BYTES;
    const maxRetries = Math.min(MAX_TRANSIENT_IO_RETRIES, Math.max(0, options.maxRetries ?? MAX_TRANSIENT_IO_RETRIES));
    const delayMs = options.retryDelayMs ?? DEFAULT_RETRY_SPACING_MS;
    let fileResult: Result<{ readonly stat: SecretFileStat; readonly content: string }, AppError> | undefined;
    for (let attempt = 0; ; attempt++) {
      const outcome = readSecretFileOnce(fileVal, envFs, maxBytes);
      fileResult = outcome.result;
      if (fileResult.ok || !outcome.transient || attempt >= maxRetries) break;
      if (delayMs > 0) {
        if (envFs.sleep) await envFs.sleep(delayMs);
        else await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
      }
    }
    if (!fileResult.ok) {
      const errWithMeta =
        fileResult.error.code === 'SECURITY_SECRET_MISSING'
          ? securitySecretErrors.make('SECURITY_SECRET_MISSING', {
              params: { ...fileResult.error.params, name: envName },
            })
          : fileResult.error;
      recordLoadFailure(envName, errWithMeta, options.logger);
      return err(errWithMeta);
    }
    source = 'file';
    raw = stripSingleTrailingNewline(fileResult.value.content);
  } else {
    source = 'env';
    raw = envVal as string;
  }

  const strength = validateSecretStrength(shortName, envName, raw, minLength, lengthUnit);
  if (!strength.ok) {
    recordLoadFailure(envName, strength.error, options.logger);
    return strength;
  }

  const secret = createSecret(raw, {
    name: shortName,
    source,
    loadedAt: clock.iso(),
    kind,
    ...(options.version !== undefined ? { version: options.version } : {}),
  });
  recordLoadSuccess(secret, options.logger, options.metrics);
  return ok(secret);
}

export interface SecretStoreOptions {
  readonly envFs: SecretEnvFsPort;
  readonly manifest?: SecretManifest;
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly metrics?: MetricsRegistry;
  /** Overlap window (ms) for comparison secrets after SIGHUP reload: 0..300_000 (default 120_000). */
  readonly overlapMs?: number;
  /** Data-key versions that still wrap stored objects -> object counts. */
  readonly dataKeyObjectCounts?: Readonly<Record<string, number>>;
  /** Optional active data-key version name (e.g. 'v2') if versioned keys RELAY_SECRET_DATA_KEY_V2 are used. */
  readonly activeDataKeyVersion?: string;
  /** Optional timestamps of rotation starts per old data-key version for 30-day overdue warning. */
  readonly rotationStartedAt?: Readonly<Record<string, string>>;
  readonly retryDelayMs?: number;
}

interface OverlapEntry {
  readonly previous: Secret;
  readonly validUntilMs: number;
}

interface SecretSnapshot {
  readonly secrets: ReadonlyMap<string, Secret>;
  readonly dataKeys: ReadonlyMap<string, Secret>;
  readonly overlaps: ReadonlyMap<string, OverlapEntry>;
}

export interface SecretStartupReport {
  readonly ok: boolean;
  readonly lines: readonly string[];
  readonly loaded: readonly { readonly name: string; readonly source: 'env' | 'file' | 'memory'; readonly bytes: number }[];
  readonly dataKeys: readonly DataKeyVersionExport[];
}

export interface SecretStore {
  get(name: string): Secret | undefined;
  require(name: string): Secret;
  getDataKey(version: string): Secret | undefined;
  allSecrets(): readonly Secret[];
  verifyComparisonSecret(name: string, candidate: string | Uint8Array | Secret): boolean;
  reload(): Promise<Result<void, AppError>>;
  /** Unloads an old data-key version ONLY after objectCount is 0. */
  unloadDataKeyVersion(version: string, remainingObjects: number): Result<void, AppError>;
  startupSummary(): SecretStartupReport;
}

function resolveDataKeySecretName(version: string): string {
  const upper = version.toUpperCase();
  return upper.startsWith('DATA_KEY_') ? upper : `DATA_KEY_${upper}`;
}

export async function createSecretStore(options: SecretStoreOptions): Promise<Result<SecretStore, AppError>> {
  const overlapMs = options.overlapMs ?? DEFAULT_OVERLAP_MS;
  if (!Number.isFinite(overlapMs) || overlapMs < 0 || overlapMs > MAX_OVERLAP_MS) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'overlapMs', code: 'OUT_OF_RANGE' }] }));
  }

  const manifest = options.manifest ?? DEFAULT_SECRET_MANIFEST;
  const clock = options.clock ?? createSystemClock();
  const dataKeyCounts: Record<string, number> = { ...(options.dataKeyObjectCounts ?? {}) };

  const loadSnapshot = async (
    prior: SecretSnapshot | undefined,
  ): Promise<Result<SecretSnapshot, AppError>> => {
    const secrets = new Map<string, Secret>();
    const dataKeys = new Map<string, Secret>();
    const overlaps = new Map<string, OverlapEntry>();

    // Retain any still-in-use data-wrapping keys across reloads (exempt from 300s overlap limit).
    if (prior) {
      for (const [ver, key] of prior.dataKeys) {
        if ((dataKeyCounts[ver] ?? 0) > 0) {
          dataKeys.set(ver, key);
        }
      }
    }

    const loadManifestEntry = async (entry: SecretManifestEntry): Promise<Result<Secret | undefined, AppError>> => {
      if (entry.name === 'DATA_KEY' && options.activeDataKeyVersion) {
        const versionedName = resolveDataKeySecretName(options.activeDataKeyVersion);
        const envKey = `RELAY_SECRET_${versionedName}`;
        const fileKey = `${envKey}_FILE`;
        if (options.envFs.getEnv(envKey) !== undefined || options.envFs.getEnv(fileKey) !== undefined) {
          return loadSecret(versionedName, options.envFs, {
            kind: 'data-wrapping',
            minLength: entry.minLength,
            lengthUnit: entry.lengthUnit,
            version: options.activeDataKeyVersion,
            clock,
            logger: options.logger,
            metrics: options.metrics,
            retryDelayMs: options.retryDelayMs,
          });
        }
      }
      const res = await loadSecret(entry.name, options.envFs, {
        kind: entry.kind,
        minLength: entry.minLength,
        lengthUnit: entry.lengthUnit,
        clock,
        logger: options.logger,
        metrics: options.metrics,
        retryDelayMs: options.retryDelayMs,
      });
      if (!res.ok) {
        if (!entry.required && res.error.code === 'SECURITY_SECRET_MISSING') {
          return ok(undefined);
        }
        return res;
      }
      return ok(res.value);
    };

    for (const entry of manifest.entries) {
      const res = await loadManifestEntry(entry);
      if (!res.ok) return res;
      if (!res.value) continue;
      const loadedSecret = res.value;
      secrets.set(entry.name, loadedSecret);

      if (entry.name === 'DATA_KEY') {
        const ver = options.activeDataKeyVersion ?? 'v1';
        dataKeys.set(ver, loadedSecret);
      }

      if (prior && entry.kind === 'comparison' && overlapMs > 0) {
        const prev = prior.secrets.get(entry.name);
        if (prev && !equalConstantTime(prev, loadedSecret)) {
          overlaps.set(entry.name, { previous: prev, validUntilMs: clock.now() + overlapMs });
        } else if (prev) {
          // Preserve an already-active overlap window if not yet expired when value hasn't rotated again.
          const existingOverlap = prior.overlaps.get(entry.name);
          if (existingOverlap && existingOverlap.validUntilMs > clock.now()) {
            overlaps.set(entry.name, existingOverlap);
          }
        }
      }
    }

    // Check every data-key version that wraps >= 1 stored object or is staged in env/file (PS-127-02.R01, PS-127-03.R04).
    for (const [ver, count] of Object.entries(dataKeyCounts)) {
      if (ver === options.activeDataKeyVersion && dataKeys.has(ver)) continue;
      const versionedName = resolveDataKeySecretName(ver);
      const envName = `RELAY_SECRET_${versionedName}`;
      if (
        count <= 0 &&
        options.envFs.getEnv(envName) === undefined &&
        options.envFs.getEnv(`${envName}_FILE`) === undefined
      ) {
        continue;
      }
      const loaded = await loadSecret(versionedName, options.envFs, {
        kind: 'data-wrapping',
        minLength: 32,
        lengthUnit: 'bytes',
        version: ver,
        clock,
        logger: options.logger,
        metrics: options.metrics,
        retryDelayMs: options.retryDelayMs,
      });
      if (!loaded.ok) {
        if (loaded.error.code === 'SECURITY_SECRET_MISSING') {
          // If an old key was kept in prior memory across SIGHUP reload while still wrapping objects,
          // check if it wasn't intentionally removed from env (at startup prior is undefined -> refuses).
          const missingErr = securitySecretErrors.make('SECURITY_SECRET_MISSING', {
            params: { name: envName, version: ver, remainingObjects: count },
          });
          options.logger?.error('secret.invalid', { name: envName, code: missingErr.code, version: ver, remainingObjects: count });
          return err(missingErr);
        }
        return loaded;
      }
      dataKeys.set(ver, loaded.value);
      // Warn daily if re-wrap has exceeded 30 days (PS-127-03.R04).
      const startedAt = options.rotationStartedAt?.[ver];
      if (startedAt) {
        const elapsedDays = Math.floor((clock.now() - Date.parse(startedAt)) / 86_400_000);
        if (elapsedDays > 30) {
          options.logger?.warn('secret.rewrap_overdue', { version: ver, remainingObjects: count, daysElapsed: elapsedDays });
        }
      }
    }

    for (const [ver, count] of Object.entries(dataKeyCounts)) {
      options.metrics
        ?.gauge({
          name: 'classrup_security_data_key_objects',
          help: 'Objects still wrapped by each data-key version.',
          labels: ['code'],
        })
        .set({ code: ver }, count);
    }

    return ok({
      secrets,
      dataKeys,
      overlaps,
    });
  };

  const initial = await loadSnapshot(undefined);
  if (!initial.ok) return initial;

  let currentSnapshot: SecretSnapshot = initial.value;
  const reloadCounter = options.metrics?.counter({
    name: 'classrup_security_secret_reload_total',
    help: 'Secret reload attempts by outcome.',
    labels: ['outcome'],
  });

  const store: SecretStore = {
    get: (name) => currentSnapshot.secrets.get(name) ?? currentSnapshot.secrets.get(name.replace(/^RELAY_SECRET_/, '')),
    require: (name) => {
      const s = store.get(name);
      if (!s) throw new Error(`Missing required secret ${name}`);
      return s;
    },
    getDataKey: (version) => currentSnapshot.dataKeys.get(version),
    allSecrets: () => [...currentSnapshot.secrets.values(), ...currentSnapshot.dataKeys.values()],
    verifyComparisonSecret: (name, candidate) => {
      const active = store.get(name);
      if (!active) return false;
      if (equalConstantTime(active, candidate)) return true;
      const overlap = currentSnapshot.overlaps.get(active.name);
      if (!overlap) return false;
      if (clock.now() >= overlap.validUntilMs) return false;
      return equalConstantTime(overlap.previous, candidate);
    },
    reload: async () => {
      const next = await loadSnapshot(currentSnapshot);
      if (!next.ok) {
        reloadCounter?.inc({ outcome: 'failed' });
        return next;
      }
      // Atomic single-reference swap.
      currentSnapshot = next.value;
      reloadCounter?.inc({ outcome: 'ok' });
      return ok(undefined);
    },
    unloadDataKeyVersion: (version, remainingObjects) => {
      if (remainingObjects > 0) {
        return err(
          securitySecretErrors.make('SECURITY_SECRET_MISSING', {
            params: { version, remainingObjects, reason: 'rewrap_incomplete' },
          }),
        );
      }
      dataKeyCounts[version] = 0;
      const nextKeys = new Map(currentSnapshot.dataKeys);
      nextKeys.delete(version);
      currentSnapshot = { ...currentSnapshot, dataKeys: nextKeys };
      return ok(undefined);
    },
    startupSummary: () => {
      const lines: string[] = [];
      const loaded: { readonly name: string; readonly source: 'env' | 'file' | 'memory'; readonly bytes: number }[] = [];
      for (const entry of manifest.entries) {
        const s = currentSnapshot.secrets.get(entry.name);
        if (s) {
          loaded.push({ name: entry.name, source: s.source, bytes: s.bytes });
          lines.push(`${entry.name} status=loaded source=${s.source} bytes=${s.bytes}`);
        } else {
          lines.push(`${entry.name} status=missing`);
        }
      }
      const dataKeys: DataKeyVersionExport[] = [];
      for (const [ver, key] of currentSnapshot.dataKeys) {
        const count = dataKeyCounts[ver] ?? 0;
        dataKeys.push({ version: ver, objectCount: count, loaded: true, source: key.source });
        lines.push(`DATA_KEY version=${ver} status=loaded source=${key.source} bytes=${key.bytes} objects=${count}`);
      }
      return { ok: true, lines, loaded, dataKeys };
    },
  };

  return ok(store);
}
