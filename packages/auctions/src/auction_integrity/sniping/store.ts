// F04.S02.M02 storage helpers over kernel repositories: ordered history, meta bookkeeping, hour-floored P0 ids.
import {
  err,
  ok,
  uuidV7Timestamp,
  type AppError,
  type ReadScope,
  type Result,
  type StoredRecord,
  type WriteScope,
} from '@classrup/kernel';
import { MAX_EXTENSIONS } from './constants.ts';
import {
  extensionMetaRepo,
  extensionRepo,
  type ExtensionData,
  type ExtensionMeta,
} from './schema.ts';

const HOUR_MS = 3_600_000;

/**
 * CTR-ID-001 ID-8: ids of P0 public records embed the timestamp floored to the hour; the remaining bits stay random.
 * Takes a fresh UUIDv7 and rewrites only its 48-bit timestamp field, keeping version and variant bits untouched.
 */
export function floorUuidV7ToHour(id: string): string {
  const floored = Math.floor(uuidV7Timestamp(id) / HOUR_MS) * HOUR_MS;
  const hex = floored.toString(16).padStart(12, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}${id.slice(13)}`;
}

/** All stored extensions of one auction ordered by seq (at most MAX_EXTENSIONS plus slack for corrupt stores). */
export function loadExtensions(scope: ReadScope, auctionId: string): Result<StoredRecord<ExtensionData>[], AppError> {
  const page = scope.repo(extensionRepo).query({ where: { auction: auctionId }, orderBy: 'id', dir: 'asc', limit: MAX_EXTENSIONS + 1 });
  if (!page.ok) return err(page.error);
  return ok([...page.value.items].sort((a, b) => a.data.seq - b.data.seq));
}

export function loadMeta(scope: ReadScope, auctionId: string): ExtensionMeta | undefined {
  return scope.repo(extensionMetaRepo).get(auctionId)?.data;
}

/** Creates or updates the per-auction bookkeeping row with optimistic concurrency; returns the new revision. */
export function saveMeta(tx: WriteScope, next: ExtensionMeta): Result<number, AppError> {
  const repo = tx.repo(extensionMetaRepo);
  const existing = repo.get(next.auctionId);
  const res = repo.put(next.auctionId, next, { expectedRevision: existing?.revision ?? 0 });
  return res.ok ? ok(res.value.revision) : err(res.error);
}

/** Meta defaults for an auction that has none yet. */
export function emptyMeta(auctionId: string, anchorAt: string): ExtensionMeta {
  return { auctionId, final: false, readOnlyImport: false, extensionCount: 0, anchorAt };
}
