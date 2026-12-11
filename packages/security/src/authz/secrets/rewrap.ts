// Data-wrapping key rotation, batched re-wrap, and verification for F16.S01.M02 (PS-127-03, PS-127-07, PS-127-08, T13).
// 100% isomorphic: zero node: imports (uses WebCrypto AES-256-GCM + injected storage/secret ports).
import {
  appError,
  err,
  ok,
  type AppError,
  type Logger,
  type MetricsRegistry,
  type Result,
} from '@classrup/kernel';
import { securitySecretErrors } from './errors.ts';
import type { SecretStore } from './loader.ts';

export const DEFAULT_REWRAP_BATCH_SIZE = 1000;
const IV_BYTES = 12;

export interface WrappedObjectRecord {
  readonly id: string;
  readonly keyVersion: string;
  readonly wrappedDek: Uint8Array;
}

export interface RewrapUpdateItem {
  readonly id: string;
  readonly previousVersion: string;
  readonly targetVersion: string;
  readonly wrappedDek: Uint8Array;
  readonly rewrapIdempotencyKey: string;
}

export interface RewrapStorageAdapter {
  /** List objects not yet at targetVersion, ordered deterministically by id > afterId. */
  listPendingBatch(params: {
    readonly targetVersion: string;
    readonly afterId?: string;
    readonly limit: number;
  }): Promise<readonly WrappedObjectRecord[]> | readonly WrappedObjectRecord[];
  /** Atomically persist re-wrapped DEKs for a batch; must tolerate replay via rewrapIdempotencyKey. */
  applyRewrapBatch(updates: readonly RewrapUpdateItem[]): Promise<void> | void;
  /** Return object count grouped by data-key version. */
  countByVersion(): Promise<Readonly<Record<string, number>>> | Readonly<Record<string, number>>;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

export async function wrapDataEncryptionKey(kekBytes: Uint8Array, dekBytes: Uint8Array): Promise<Uint8Array> {
  if (kekBytes.byteLength < 32) {
    throw new Error('KEK must be at least 32 bytes for AES-256-GCM key wrapping');
  }
  const key = await globalThis.crypto.subtle.importKey(
    'raw',
    toArrayBuffer(kekBytes.subarray(0, 32)),
    { name: 'AES-GCM' },
    false,
    ['encrypt'],
  );
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const encrypted = new Uint8Array(
    await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, toArrayBuffer(dekBytes)),
  );
  const out = new Uint8Array(IV_BYTES + encrypted.byteLength);
  out.set(iv, 0);
  out.set(encrypted, IV_BYTES);
  return out;
}

export async function unwrapDataEncryptionKey(kekBytes: Uint8Array, wrapped: Uint8Array): Promise<Uint8Array> {
  if (kekBytes.byteLength < 32) {
    throw new Error('KEK must be at least 32 bytes for AES-256-GCM key unwrapping');
  }
  if (wrapped.byteLength <= IV_BYTES) {
    throw new Error('Wrapped DEK is too short');
  }
  const key = await globalThis.crypto.subtle.importKey(
    'raw',
    toArrayBuffer(kekBytes.subarray(0, 32)),
    { name: 'AES-GCM' },
    false,
    ['decrypt'],
  );
  const iv = toArrayBuffer(wrapped.subarray(0, IV_BYTES));
  const ciphertext = toArrayBuffer(wrapped.subarray(IV_BYTES));
  const decrypted = await globalThis.crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
  return new Uint8Array(decrypted);
}

export interface RotateDataKeyOptions {
  readonly store: SecretStore;
  readonly adapter: RewrapStorageAdapter;
  readonly targetVersion: string;
  readonly batchSize?: number;
  /** Optional custom DEK re-wrap implementation (defaults to WebCrypto AES-256-GCM). */
  readonly rewrapBlob?: (params: {
    readonly objectId: string;
    readonly sourceVersion: string;
    readonly targetVersion: string;
    readonly sourceKeyBytes: Uint8Array;
    readonly targetKeyBytes: Uint8Array;
    readonly wrappedDek: Uint8Array;
  }) => Promise<Uint8Array> | Uint8Array;
  /** Optional hook invoked after each batch; returning false pauses cleanly for resumption. */
  readonly afterBatch?: (progress: { readonly batchNumber: number; readonly processedInBatch: number; readonly totalRewrapped: number }) => boolean | Promise<boolean>;
  readonly logger?: Logger;
  readonly metrics?: MetricsRegistry;
}

export interface RotateDataKeyResult {
  readonly targetVersion: string;
  readonly batches: number;
  readonly rewrappedCount: number;
  readonly paused: boolean;
  readonly countsByVersion: Readonly<Record<string, number>>;
}

export async function rotateDataKey(options: RotateDataKeyOptions): Promise<Result<RotateDataKeyResult, AppError>> {
  const batchSize = options.batchSize ?? DEFAULT_REWRAP_BATCH_SIZE;
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 10_000) {
    return err(appError('VALIDATION_FAILED', { fields: [{ path: 'batchSize', code: 'OUT_OF_RANGE' }] }));
  }

  const targetSecret = options.store.getDataKey(options.targetVersion);
  if (!targetSecret) {
    return err(
      securitySecretErrors.make('SECURITY_SECRET_MISSING', {
        params: { version: options.targetVersion, remainingObjects: 0 },
      }),
    );
  }

  const rewrapCounter = options.metrics?.counter({
    name: 'classrup_security_data_key_rewrap_total',
    help: 'Data-key re-wrap object operations by outcome.',
    labels: ['outcome'],
  });
  const countGauge = options.metrics?.gauge({
    name: 'classrup_security_data_key_objects',
    help: 'Objects still wrapped by each data-key version.',
    labels: ['code'],
  });

  let afterId: string | undefined;
  let batches = 0;
  let rewrappedCount = 0;
  let paused = false;

  while (true) {
    const pending = await options.adapter.listPendingBatch({
      targetVersion: options.targetVersion,
      ...(afterId !== undefined ? { afterId } : {}),
      limit: batchSize,
    });
    if (pending.length === 0) break;

    batches += 1;
    const updates: RewrapUpdateItem[] = [];

    for (const record of pending) {
      afterId = record.id;
      if (record.keyVersion === options.targetVersion) {
        rewrapCounter?.inc({ outcome: 'skipped' });
        continue;
      }

      const sourceSecret = options.store.getDataKey(record.keyVersion);
      if (!sourceSecret) {
        rewrapCounter?.inc({ outcome: 'error' });
        return err(
          securitySecretErrors.make('SECURITY_SECRET_MISSING', {
            params: { version: record.keyVersion, objectId: record.id },
          }),
        );
      }

      let nextWrapped: Uint8Array;
      const srcBytes = sourceSecret.revealBytes();
      const dstBytes = targetSecret.revealBytes();
      try {
        if (options.rewrapBlob) {
          nextWrapped = await options.rewrapBlob({
            objectId: record.id,
            sourceVersion: record.keyVersion,
            targetVersion: options.targetVersion,
            sourceKeyBytes: srcBytes,
            targetKeyBytes: dstBytes,
            wrappedDek: record.wrappedDek,
          });
        } else {
          const dek = await unwrapDataEncryptionKey(srcBytes, record.wrappedDek);
          try {
            nextWrapped = await wrapDataEncryptionKey(dstBytes, dek);
          } finally {
            dek.fill(0);
          }
        }
      } finally {
        srcBytes.fill(0);
        dstBytes.fill(0);
      }

      updates.push({
        id: record.id,
        previousVersion: record.keyVersion,
        targetVersion: options.targetVersion,
        wrappedDek: nextWrapped,
        rewrapIdempotencyKey: `${record.id}:${options.targetVersion}`,
      });
    }

    if (updates.length > 0) {
      await options.adapter.applyRewrapBatch(updates);
      rewrappedCount += updates.length;
      rewrapCounter?.inc({ outcome: 'ok' }, updates.length);
    }

    if (options.afterBatch) {
      const shouldContinue = await options.afterBatch({
        batchNumber: batches,
        processedInBatch: updates.length,
        totalRewrapped: rewrappedCount,
      });
      if (!shouldContinue) {
        paused = true;
        break;
      }
    }
  }

  const countsByVersion = await options.adapter.countByVersion();
  for (const [ver, count] of Object.entries(countsByVersion)) {
    countGauge?.set({ code: ver }, count);
  }
  options.logger?.info('secret.rewrap_progress', {
    targetVersion: options.targetVersion,
    batches,
    rewrappedCount,
    paused,
  });

  return ok({
    targetVersion: options.targetVersion,
    batches,
    rewrappedCount,
    paused,
    countsByVersion,
  });
}

export interface VerifyRewrapResult {
  readonly ok: boolean;
  readonly exitCode: 0 | 1;
  readonly removeVersion: string;
  readonly remainingObjects: number;
  readonly countsByVersion: Readonly<Record<string, number>>;
}

export async function verifyRewrap(params: {
  readonly adapter: RewrapStorageAdapter;
  readonly removeVersion: string;
  readonly store?: SecretStore;
}): Promise<VerifyRewrapResult> {
  const countsByVersion = await params.adapter.countByVersion();
  const remainingObjects = countsByVersion[params.removeVersion] ?? 0;
  const okToRemove = remainingObjects === 0;
  return {
    ok: okToRemove,
    exitCode: okToRemove ? 0 : 1,
    removeVersion: params.removeVersion,
    remainingObjects,
    countsByVersion,
  };
}

export function verifyStartupDataKeyCoverage(params: {
  readonly store: SecretStore;
  readonly countsByVersion: Readonly<Record<string, number>>;
  readonly logger?: Logger;
}): Result<void, AppError> {
  for (const [version, count] of Object.entries(params.countsByVersion)) {
    if (count > 0 && !params.store.getDataKey(version)) {
      const error = securitySecretErrors.make('SECURITY_SECRET_MISSING', {
        params: { name: `DATA_KEY_${version}`, version, remainingObjects: count },
      });
      params.logger?.error('secret.invalid', { code: error.code, version, remainingObjects: count });
      return err(error);
    }
  }
  return ok(undefined);
}

export interface MemoryRewrapAdapter extends RewrapStorageAdapter {
  readonly records: ReadonlyMap<string, WrappedObjectRecord>;
  readonly completedKeys: ReadonlySet<string>;
}

/** Deterministic in-memory adapter for unit/fuzz testing re-wrap batching and crash recovery. */
export function createMemoryRewrapAdapter(initialRecords: readonly WrappedObjectRecord[]): MemoryRewrapAdapter {
  const map = new Map<string, WrappedObjectRecord>();
  const completedKeys = new Set<string>();
  for (const r of initialRecords) {
    map.set(r.id, { id: r.id, keyVersion: r.keyVersion, wrappedDek: new Uint8Array(r.wrappedDek) });
  }

  return {
    records: map,
    completedKeys,
    listPendingBatch: ({ targetVersion, afterId, limit }) => {
      const sorted = [...map.values()]
        .filter((r) => r.keyVersion !== targetVersion && (afterId === undefined || r.id > afterId))
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      return sorted.slice(0, limit);
    },
    applyRewrapBatch: (updates) => {
      for (const u of updates) {
        if (completedKeys.has(u.rewrapIdempotencyKey)) continue;
        completedKeys.add(u.rewrapIdempotencyKey);
        map.set(u.id, {
          id: u.id,
          keyVersion: u.targetVersion,
          wrappedDek: new Uint8Array(u.wrappedDek),
        });
      }
    },
    countByVersion: () => {
      const counts: Record<string, number> = {};
      for (const r of map.values()) {
        counts[r.keyVersion] = (counts[r.keyVersion] ?? 0) + 1;
      }
      return counts;
    },
  };
}
