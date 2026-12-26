// Runtime adapters of the backup policy core in @classrup/platform/backups (CTR-IOX-001 IOX-3): online snapshot, WAL
// archive, encrypted catalog, retention and the restore drill. The catalog is one manifest file per backup, next to
// its artifact, so it survives the loss of the database it describes.
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, statfsSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { appError, canonicalJson, createUuidV7Generator, err, isUuidV7, noopLogger, ok, type AppError, type Clock, type Logger, type MetricsRegistry, type Result } from '@classrup/kernel';
import {
  CHUNK_BYTES,
  ENCRYPTION_ALGORITHM,
  WAL_ARCHIVE_INTERVAL_MS,
  backupKeyFingerprint,
  backupRecordSchema,
  checkFreeSpace,
  expectedCipherBytes,
  guardArtifactSink,
  planBackupSchedule,
  runRestoreDrill,
  runRetention,
  tierExpiresAt,
  type BackupRecord,
  type DrillReport,
  type RestoreDrillPort,
} from '@classrup/platform/backups';
import type { RelayDatabase } from '../../store.ts';
import { fileSink, loadBackupKey, manifestMac, seal, unseal, type Digests } from './artifact.ts';

/** Tables whose row counts a restore drill compares against the manifest. */
const COUNTED_TABLES = ['inbox_record', 'inbox_tombstone', 'relay_suspension', 'relay_role', 'relay_key_revocation', 'outbox', 'schema_migrations'];

interface Manifest {
  readonly record: BackupRecord;
  readonly rowCounts: Readonly<Record<string, number>>;
}

export interface BackupRuntime {
  /** Archives the WAL and takes a snapshot when either is due (every 5 minutes, every 6 hours), then prunes. */
  tick(): Promise<void>;
  /** Encrypts the current WAL as one segment and truncates it. Also run before the database is closed. */
  archiveWal(): Promise<void>;
  /** Takes a full snapshot now and verifies it by restoring it. */
  snapshot(): Promise<BackupRecord>;
  /** Restore drill of one snapshot (the newest verified one by default) in a temporary directory. */
  drill(backupId?: string): Promise<Result<DrillReport, AppError>>;
  /** Restores a snapshot and the WAL segments after it into a new file. */
  restore(backupId: string, target: string): Promise<{ readonly walSegments: number }>;
  list(): readonly BackupRecord[];
}

export interface BackupRuntimeOptions {
  readonly directory: string;
  readonly databasePath: string;
  /** The live database. Without it only the catalog is used: restore. */
  readonly db?: Pick<RelayDatabase, 'snapshot' | 'drainWal'>;
  readonly clock: Clock;
  readonly relayId: string;
  readonly logger?: Logger;
  readonly metrics?: MetricsRegistry;
  readonly key?: Buffer;
}

/** The fields that never change after a backup is written; status and drill times may. */
function signedText({ record, rowCounts }: Manifest): string {
  const { id, kind, startedAt, consistentAt, sizeBytes, sha256, plainSha256, salt, keyFingerprint, artifactPath, schemaVersion, walFrames, prevManifestHash } = record;
  return canonicalJson(
    JSON.parse(JSON.stringify({ id, kind, startedAt, consistentAt, sizeBytes, sha256, plainSha256, salt, keyFingerprint, artifactPath, schemaVersion, walFrames, prevManifestHash, rowCounts })),
  );
}

export async function createBackupRuntime(options: BackupRuntimeOptions): Promise<BackupRuntime> {
  const { directory, databasePath, clock } = options;
  const live = (): Pick<RelayDatabase, 'snapshot' | 'drainWal'> => {
    if (!options.db) throw new Error('this backup runtime has no live database');
    return options.db;
  };
  const log = (options.logger ?? noopLogger).child({ module: 'relay.backups' });
  const key = options.key ?? loadBackupKey();
  const fingerprint = await backupKeyFingerprint(key);
  const ids = createUuidV7Generator({ now: () => clock.now() });
  const runs = options.metrics?.counter({ name: 'classrup_platform_backup_runs_total', help: 'Backup runs by outcome.', labels: ['outcome'] });
  const workDir = dirname(databasePath);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  // A crash can leave a half-written artifact or a plaintext working copy behind. Only old ones are removed:
  // another process may be running a backup or a drill right now.
  const sweepStale = (parent: string, leftover: RegExp): void => {
    for (const name of readdirSync(parent)) {
      const path = join(parent, name);
      if (leftover.test(name) && Date.now() - (statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? Date.now()) > 3_600_000) {
        rmSync(path, { recursive: true, force: true });
      }
    }
  };

  const artifactPath = (id: string): string => join(directory, `${id}.bin`);
  const manifestPath = (id: string): string => join(directory, `${id}.json`);
  const sink = guardArtifactSink(fileSink(artifactPath), { fingerprint: () => fingerprint });

  const write = (manifest: Manifest): void => {
    const path = manifestPath(manifest.record.id);
    writeFileSync(`${path}.partial`, JSON.stringify(manifest), { mode: 0o600, flush: true });
    renameSync(`${path}.partial`, path);
    cache.delete(manifest.record.id);
  };
  // Parsed manifests by id; the modification time shows a change made by another process.
  const cache = new Map<string, { readonly at: number; readonly manifest: Manifest }>();
  const read = (id: string): Manifest | undefined => {
    if (!isUuidV7(id) || !existsSync(manifestPath(id))) return undefined;
    try {
      const at = statSync(manifestPath(id)).mtimeMs;
      const known = cache.get(id);
      if (known?.at === at) return known.manifest;
      const raw = JSON.parse(readFileSync(manifestPath(id), 'utf8')) as Manifest;
      const record = backupRecordSchema.parse(raw.record);
      if (record.id !== id) return undefined;
      const manifest = { record, rowCounts: raw.rowCounts };
      cache.set(id, { at, manifest });
      return manifest;
    } catch {
      log.warn('backup.manifest_unreadable', { backupId: id });
      return undefined;
    }
  };
  /** Newest first. */
  const manifests = (): Manifest[] =>
    readdirSync(directory)
      .filter((name) => name.endsWith('.json'))
      .map((name) => read(basename(name, '.json')))
      .filter((m) => m !== undefined)
      .sort((a, b) => (a.record.startedAt < b.record.startedAt || (a.record.startedAt === b.record.startedAt && a.record.id < b.record.id) ? 1 : -1));
  const update = (id: string, change: Partial<BackupRecord>): BackupRecord | undefined => {
    const current = read(id);
    if (!current) return undefined;
    const record = { ...current.record, ...change, revision: current.record.revision + 1 };
    write({ ...current, record });
    return record;
  };
  const authentic = (manifest: Manifest): boolean => manifestMac(key, signedText(manifest)) === manifest.record.manifestMac;

  /** Encrypts one artifact and records it. */
  async function store(
    id: string,
    kind: 'full' | 'wal',
    source: Uint8Array | string,
    plainBytes: number,
    facts: Pick<BackupRecord, 'startedAt' | 'schemaVersion'> & Partial<BackupRecord>,
    rowCounts: Record<string, number>,
  ): Promise<BackupRecord> {
    const salt = randomBytes(32);
    const digests: Digests = { plain: '', cipher: '' };
    const sizeBytes = expectedCipherBytes(plainBytes);
    const put = await sink.put(
      {
        backupId: id,
        kind,
        plainBytes,
        sizeBytes,
        encryption: { algorithm: ENCRYPTION_ALGORITHM, salt: salt.toString('base64url'), keyFingerprint: fingerprint, chunkBytes: CHUNK_BYTES },
      },
      seal(key, salt, `${kind}:${id}`, source, plainBytes, digests),
    );
    if (!put.ok) throw Object.assign(new Error('backup artifact was not written'), { code: put.error.code });
    const startedMs = Date.parse(facts.startedAt);
    const draft = {
      ...facts,
      id,
      kind,
      tier: kind === 'wal' ? 'wal' : 'six_hourly',
      status: 'completed',
      finishedAt: clock.iso(),
      sizeBytes,
      sha256: digests.cipher,
      plainSha256: digests.plain,
      salt: salt.toString('base64url'),
      keyFingerprint: fingerprint,
      artifactPath: `${id}.bin`,
      expiresAt: tierExpiresAt(startedMs, kind === 'wal' ? 'wal' : 'six_hourly') as string,
      manifestMac: '',
      revision: 1,
    } as BackupRecord;
    const record = backupRecordSchema.parse({ ...draft, manifestMac: manifestMac(key, signedText({ record: draft, rowCounts })) });
    write({ record, rowCounts });
    return record;
  }

  const countRows = (path: string): { rowCounts: Record<string, number>; schemaVersion: string } => {
    const copy = new DatabaseSync(path);
    try {
      const rowCounts: Record<string, number> = {};
      for (const table of COUNTED_TABLES) rowCounts[table] = Number(copy.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.['n']);
      const latest = copy.prepare('SELECT MAX(id) AS id FROM schema_migrations').get()?.['id'];
      return { rowCounts, schemaVersion: String(latest) };
    } finally {
      copy.close();
    }
  };

  // Writes made while the process was down may have been checkpointed without reaching the archive: only a new
  // snapshot clears that. Each segment also names the one before it, so a lost manifest ends a replay.
  let segmentGap = true;
  let needFull = true;
  let lastSegmentMac: string | undefined = manifests().find((m) => m.record.kind === 'wal')?.record.manifestMac;
  let lastArchiveMs: number | undefined;

  async function archiveWal(): Promise<void> {
    try {
      const { gap } = await live().drainWal(async (wal) => {
        const header = Buffer.from(wal.buffer, wal.byteOffset, wal.byteLength);
        if (header.length < 32) return;
        const frames = Math.floor((header.length - 32) / (24 + header.readUInt32BE(8)));
        if (frames < 1) return;
        const position = { salt1: header.readUInt32BE(16), salt2: header.readUInt32BE(20) };
        const startedAt = clock.iso();
        const record = await store(
          ids.next(),
          'wal',
          wal,
          wal.length,
          {
            startedAt,
            consistentAt: startedAt,
            schemaVersion: 'wal',
            walFrames: { ...position, fromFrame: 1, toFrame: frames, checkpointedAfter: true, gap: segmentGap },
            ...(lastSegmentMac === undefined ? {} : { prevManifestHash: lastSegmentMac }),
          },
          {},
        );
        lastSegmentMac = record.manifestMac;
      });
      lastArchiveMs = clock.now();
      if (gap) segmentGap = needFull = true;
    } catch (error) {
      // The WAL was truncated anyway (purged content must not linger): only a new snapshot closes the hole.
      segmentGap = needFull = true;
      runs?.inc({ outcome: 'wal_failed' });
      throw error;
    }
  }

  const drillPort = (manifest: Manifest, dir: string): RestoreDrillPort => ({
    async restore(id) {
      const { record } = manifest;
      mkdirSync(dir, { mode: 0o700 });
      const target = join(dir, 'restored.sqlite');
      const previous = record.prevManifestHash;
      const observed = {
        keyFingerprint: fingerprint,
        manifestMacValid: authentic(manifest),
        chainLinked: previous === undefined || manifests().some((m) => m.record.manifestMac === previous),
        chunksAuthentic: false,
        artifactSha256: '0'.repeat(64),
        integrityCheck: 'not_run',
        foreignKeyViolations: 0,
        rowCounts: {} as Record<string, number>,
        encryptedBlobRowsWithBytes: 0,
        blobsEncSchemaPresent: false,
      };
      let digests: Digests;
      try {
        digests = unseal(key, Buffer.from(record.salt, 'base64url'), `full:${id}`, artifactPath(id), target);
      } catch {
        return observed;
      }
      const copy = new DatabaseSync(target);
      try {
        const count = (sql: string): number => Number(copy.prepare(sql).get()?.['n']);
        return {
          ...observed,
          chunksAuthentic: true,
          artifactSha256: digests.cipher,
          plainSha256: digests.plain,
          integrityCheck: String(copy.prepare('PRAGMA integrity_check').get()?.['integrity_check']),
          foreignKeyViolations: copy.prepare('PRAGMA foreign_key_check').all().length,
          rowCounts: countRows(target).rowCounts,
          encryptedBlobRowsWithBytes: count('SELECT COUNT(*) AS n FROM blobs WHERE encrypted = 1 AND length(bytes) > 0'),
          blobsEncSchemaPresent: count("SELECT COUNT(*) AS n FROM sqlite_schema WHERE name LIKE 'blobs_enc%'") > 0,
        };
      } finally {
        copy.close();
      }
    },
    async dispose() {
      rmSync(dir, { recursive: true, force: true });
    },
  });

  async function verify(manifest: Manifest): Promise<Result<DrillReport, AppError>> {
    const { record, rowCounts } = manifest;
    const report = await runRestoreDrill({
      clock,
      port: drillPort(manifest, join(workDir, `tmp-verify-${record.id}-${randomBytes(4).toString('hex')}`)),
      expectation: {
        backupId: record.id,
        kind: 'full',
        keyFingerprint: record.keyFingerprint,
        sha256: record.sha256,
        plainSha256: record.plainSha256,
        rowCounts,
      },
    });
    if (report.ok) update(record.id, { status: 'verified', verifiedAt: clock.iso() });
    // A wrong key says nothing about the artifact, so it keeps its status.
    else if (report.error.params?.['disposition'] === 'mark_failed') update(record.id, { status: 'failed', errorCode: report.error.code });
    return report;
  }

  async function prune(): Promise<void> {
    const entries = manifests().map((m) => m.record);
    const report = await runRetention({
      entries,
      clock,
      store: { remove: (id) => rmSync(artifactPath(id), { force: true }) },
    });
    if (!report.ok) {
      log.error('backup.retention_refused', { code: report.error.code });
      return;
    }
    for (const id of report.value.removed) {
      // A snapshot's record stays (it anchors the manifest chain). WAL records would pile up by the thousand.
      if (read(id)?.record.kind === 'wal') rmSync(manifestPath(id), { force: true });
      else update(id, { status: 'expired' });
    }
  }

  async function snapshot(): Promise<BackupRecord> {
    const id = ids.next();
    const startedAt = clock.iso();
    const work = join(workDir, `tmp-backup-${id}`);
    const previous = manifests().find((m) => m.record.kind === 'full' && m.record.status !== 'failed')?.record.manifestMac;
    const chain = previous === undefined ? {} : { prevManifestHash: previous };
    try {
      const free = statfsSync(directory);
      const space = checkFreeSpace(free.bavail * free.bsize, statSync(databasePath).size);
      if (!space.ok) throw Object.assign(new Error('not enough free space for a backup'), { code: space.error.code });
      mkdirSync(work, { mode: 0o700 });
      const copy = join(work, 'snapshot.sqlite');
      await live().snapshot(copy);
      const consistentAt = clock.iso();
      const { rowCounts, schemaVersion } = countRows(copy);
      const record = await store(id, 'full', copy, statSync(copy).size, { startedAt, consistentAt, schemaVersion, ...chain }, rowCounts);
      const verified = await verify({ record, rowCounts });
      if (!verified.ok) throw Object.assign(new Error('the new backup does not restore'), { code: verified.error.code });
      // Everything before this snapshot is in it, so later segments start a clean run. After a gap that run hangs off
      // this snapshot, so a restore of an older one stops instead of replaying over the hole.
      if (segmentGap) lastSegmentMac = record.manifestMac;
      needFull = segmentGap = false;
      runs?.inc({ outcome: 'verified' });
      return read(id)?.record ?? record;
    } catch (error) {
      runs?.inc({ outcome: 'failed' });
      // The failed run is catalogued so that the schedule retries it.
      if (!read(id)) {
        const draft = {
          id,
          kind: 'full',
          tier: 'six_hourly',
          status: 'failed',
          startedAt,
          finishedAt: clock.iso(),
          schemaVersion: 'unknown',
          salt: randomBytes(32).toString('base64url'),
          keyFingerprint: fingerprint,
          artifactPath: `${id}.bin`,
          errorCode: 'BACKUP_RUN_FAILED',
          manifestMac: '',
          expiresAt: tierExpiresAt(Date.parse(startedAt), 'six_hourly') as string,
          revision: 1,
        } as BackupRecord;
        write({ record: { ...draft, manifestMac: manifestMac(key, signedText({ record: draft, rowCounts: {} })) }, rowCounts: {} });
      }
      throw error;
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }

  function schedule(all: readonly BackupRecord[], nowMs: number): ReturnType<typeof planBackupSchedule> {
    const fulls = all.filter((r) => r.kind === 'full');
    const last = fulls[0];
    const verifiedAt = fulls.find((r) => r.status === 'verified')?.verifiedAt;
    return planBackupSchedule(
      {
        relayId: options.relayId,
        runInFlight: false,
        ...(last
          ? {
              lastFull: {
                startedAtMs: Date.parse(last.startedAt),
                ...(last.finishedAt ? { finishedAtMs: Date.parse(last.finishedAt) } : {}),
                outcome: last.status === 'expired' ? 'verified' : last.status,
              },
              lastGapSnapshotStartedAtMs: Date.parse(last.startedAt),
            }
          : {}),
        retryUsed: fulls[1]?.status === 'failed',
        ...(lastArchiveMs === undefined ? {} : { lastWalArchiveAtMs: lastArchiveMs }),
        walBytes: existsSync(`${databasePath}-wal`) ? statSync(`${databasePath}-wal`).size : 0,
        gapPending: needFull,
        ...(verifiedAt ? { lastVerifiedAtMs: Date.parse(verifiedAt) } : {}),
        startedAtMs: startedMs,
      },
      nowMs,
    );
  }

  async function tick(): Promise<void> {
    sweepStale(workDir, /^tmp-(backup|verify)-/);
    sweepStale(directory, /\.partial$/);
    const nowMs = clock.now();
    // The archive goes first, so that a snapshot taken now is followed by a segment that names its predecessor.
    if (schedule(manifests().map((m) => m.record), nowMs).actions.some((a) => a.kind === 'wal_archive')) await archiveWal();
    const all = manifests().map((m) => m.record);
    const plan = schedule(all, nowMs);
    for (const alert of plan.alerts) if (alert !== 'wal_gap') log.error('backup.alert', { code: alert.toUpperCase() });
    if (plan.actions.some((action) => action.kind === 'full')) {
      await snapshot();
      await prune();
    } else if (all.some((r) => r.kind === 'wal' && Date.parse(r.expiresAt) <= nowMs)) {
      await prune();
    }
  }

  const startedMs = clock.now();

  return {
    tick,
    archiveWal,
    snapshot,
    list: () => manifests().map((m) => m.record),
    async drill(backupId) {
      const manifest = backupId
        ? read(backupId)
        : manifests().find((m) => m.record.kind === 'full' && m.record.status === 'verified');
      if (!manifest || manifest.record.kind !== 'full' || manifest.record.status === 'expired') {
        return err(appError('NOT_FOUND'));
      }
      const report = await verify(manifest);
      if (report.ok && report.value.countsAsDrill) update(manifest.record.id, { drillAt: report.value.drillAt });
      return report.ok ? ok(report.value) : report;
    },
    async restore(backupId, target) {
      const full = read(backupId);
      if (!full || full.record.kind !== 'full' || !authentic(full)) throw new Error('no authentic full backup has this id');
      if (existsSync(target) || existsSync(`${target}-wal`)) throw new Error('the restore target already exists');
      const { record } = full;
      const digests = unseal(key, Buffer.from(record.salt, 'base64url'), `full:${backupId}`, artifactPath(backupId), target);
      if (digests.plain !== record.plainSha256) throw new Error('the restored file does not match its checksum');
      let walSegments = 0;
      let previous: string | undefined;
      // Ids are UUIDv7, so they order runs even when two share a timestamp.
      const catalog = manifests();
      const later = catalog
        .filter((m) => m.record.kind === 'wal' && m.record.id > backupId)
        .sort((a, b) => (a.record.id < b.record.id ? -1 : 1));
      for (const segment of later) {
        // Replaying past a hole would mix pages of different states, so it ends there.
        if (segment.record.walFrames?.gap !== false || !authentic(segment)) break;
        const { id, salt, prevManifestHash, manifestMac: mac } = segment.record;
        const follows =
          previous === undefined
            ? prevManifestHash === undefined || catalog.some((m) => m.record.manifestMac === prevManifestHash && m.record.id <= backupId)
            : prevManifestHash === previous;
        if (!follows) break;
        previous = mac;
        unseal(key, Buffer.from(salt, 'base64url'), `wal:${id}`, artifactPath(id), `${target}-wal`);
        const restored = new DatabaseSync(target);
        try {
          restored.exec('PRAGMA wal_checkpoint(TRUNCATE)');
        } finally {
          restored.close();
        }
        rmSync(`${target}-wal`, { force: true });
        walSegments += 1;
      }
      return { walSegments };
    },
  };
}
