// Executed evidence for compliance-matrix rows that were `unverified` (scout-grep only): CTR-PRV-001 (PRV-1, PRV-2, PRV-4) and
// CTR-IOX-001 (IOX-4, IOX-7). PRV-9, PRV-10 and IOX-5 have no production code to execute (no redact/1 disclosure path, no stored
// channel identifiers or 24 h purge job, no F10.S01.M03 export orchestrator) so they have no test here.
// IR-017: every test title names the exact rule id. Tests call real production code; where it does not meet the rule the test is
// named `<ID> gap: ...` and pins the CURRENT behaviour. No network, no wall clock, fixed inputs.
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, describe, expect, it } from 'vitest';
import { AppErrorException, createFakeClock, createMemoryStorage, ok, runMigrations, unwrap, type AppError, type Migration, type Result } from '../../packages/kernel/src/index.ts';
import { openSqliteStorage } from '../../packages/kernel/src/node.ts';
import { assertPublicCell, bucketBetween, cellsForRadius, decode, encode, localSearchOptionsSchema, snap } from '../../packages/discovery/src/index.ts';
import { BUCKETS, BUCKET_MESSAGE_KEYS, RADII_KM } from '../../packages/discovery/src/geoprivacy/coarse/index.ts';
import { classification, metadata, retention } from '../../packages/privacy/src/index.ts';
import { rate } from '../../packages/moderation/src/index.ts';
import { assertImageCleanForExport } from '../../packages/federation/src/index.ts';
import { makeJpeg, makePng, makeWebp, residualMarkers, SCAN_DATA } from '../../packages/privacy/src/security_boundaries/metadata/test-fixtures.ts';

const START = '2026-11-04T10:00:00.000Z';
const TENANT = '0192f400-0000-7000-8000-000000000001';
const GPS_XMP = '<x:xmpmeta><rdf:Description exif:GPSLatitude="52,31.2N" exif:GPSLongitude="13,24.5E"/></x:xmpmeta>';
const ALL_EXIF = { gps: true, makernote: true, thumbnail: true, orientation: 6 } as const;

const tmpDirs: string[] = [];
afterAll(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

// Independent oracle: great-circle distance between two points (used only to judge production output).
function haversineKm(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lon - a.lon) / 2) ** 2;
  return 2 * 6371.0088 * Math.asin(Math.sqrt(h));
}

// ---------------------------------------------------------------------------------------------------------------------------------
describe('CTR-PRV-001 location precision and metadata stripping', () => {
  it('CTR-PRV-001:PRV-1 points are snapped to the geohash cell id: every point inside a cell yields the same id, the centre is the cell\'s, nothing is jittered', () => {
    const cell = unwrap(snap(52.520008, 13.404954, 'L2'));
    expect(cell).toHaveLength(5);
    const decoded = unwrap(decode(cell));
    const seen = new Set<string>();
    for (let i = 0; i < 11; i++) {
      for (let j = 0; j < 11; j++) {
        const lat = decoded.bounds.latMin + ((decoded.bounds.latMax - decoded.bounds.latMin) * (i + 0.5)) / 11;
        const lon = decoded.bounds.lonMin + ((decoded.bounds.lonMax - decoded.bounds.lonMin) * (j + 0.5)) / 11;
        seen.add(unwrap(snap(lat, lon, 'L2')));
      }
    }
    expect([...seen]).toEqual([cell]);
    // Repeated queries are bit-identical (no per-call jitter) and the returned centre is not the input coordinate.
    expect(Array.from({ length: 25 }, () => unwrap(snap(52.520008, 13.404954, 'L2')))).toEqual(Array.from({ length: 25 }, () => cell));
    expect([decoded.lat, decoded.lon]).not.toEqual([52.520008, 13.404954]);
    expect(decoded.bounds.latMin).toBeLessThanOrEqual(52.520008);
    expect(decoded.bounds.latMax).toBeGreaterThanOrEqual(52.520008);
  });

  it('CTR-PRV-001:PRV-1 level to precision follows the contract (L0 none, L1 4, L2 5, L3 6), L4 is never produced and 6+ characters are refused in public payloads', () => {
    const at = [52.520008, 13.404954] as const;
    expect(unwrap(snap(...at, 'L0'))).toBe('');
    expect([unwrap(snap(...at, 'L1')).length, unwrap(snap(...at, 'L2')).length, unwrap(snap(...at, 'L3')).length]).toEqual([4, 5, 6]);
    const l4 = snap(...at, 'L4' as never);
    expect(!l4.ok && l4.error.code).toBe('VALIDATION_FAILED');
    // Public maximum is L2 (geohash 5): length 0, 4 and 5 pass, 6 (L3) does not.
    expect([assertPublicCell('').ok, assertPublicCell('u33d').ok, assertPublicCell('u33dc').ok]).toEqual([true, true, true]);
    const l3 = assertPublicCell(unwrap(snap(...at, 'L3')));
    expect(!l3.ok && l3.error.code).toBe('DISCOVERY_PRECISION_FORBIDDEN');
  });

  it('CTR-PRV-001:PRV-1 the discovery and privacy geohash implementations agree with published vectors (cell id stored, not a point)', () => {
    const vectors: readonly [number, number, string][] = [
      [57.64911, 10.40744, 'u4pru'],
      [42.6, -5.6, 'ezs42'],
      [-25.382708, -49.265506, '6gkzw'],
    ];
    for (const [lat, lon, expected] of vectors) {
      expect(unwrap(encode(lat, lon, 5)), `discovery ${lat},${lon}`).toBe(expected);
      expect(classification.geohashEncode(lat, lon, 5), `privacy ${lat},${lon}`).toBe(expected);
      const bounds = classification.geohashBounds(expected);
      expect(lat >= bounds.latLo && lat <= bounds.latHi && lon >= bounds.lonLo && lon <= bounds.lonHi).toBe(true);
    }
  });

  it('CTR-PRV-001:PRV-2 distances are bucketed <5, 5-10, 10-25, 25-50, >50 km and computed cell-to-cell: every bucket is reachable and matches an independent distance oracle', () => {
    expect(BUCKETS).toEqual(['lt5', '5_10', '10_25', '25_50', 'gt50']);
    expect(BUCKET_MESSAGE_KEYS).toEqual({ lt5: 'discovery.bucket.lt5', '5_10': 'discovery.bucket.5_10', '10_25': 'discovery.bucket.10_25', '25_50': 'discovery.bucket.25_50', gt50: 'discovery.bucket.gt50' });
    const labelOf = { '<5 km': 'lt5', '5–10': '5_10', '10–25': '10_25', '25–50': '25_50', '>50 km': 'gt50' } as const;
    const home = unwrap(encode(52.520008, 13.404954, 5));
    const homeCentre = unwrap(decode(home));
    const seen = new Set<string>();
    for (let step = 0; step <= 120; step++) {
      const other = unwrap(encode(52.520008 + step * 0.01, 13.404954 + step * 0.006, 5));
      const bucket = unwrap(bucketBetween(home, other));
      const km = haversineKm(homeCentre, unwrap(decode(other)));
      // Computed from the two cell centres, never from the original points: the bucket follows the centre-to-centre distance.
      expect(bucket, `step ${step} at ${km.toFixed(2)} km`).toBe(labelOf[retention.bucketDistanceKm(km)]);
      seen.add(bucket);
    }
    expect([...seen].sort()).toEqual([...BUCKETS].sort());
    // Same pair of cells, any points inside them: same answer, and the exact number is never returned.
    expect(typeof unwrap(bucketBetween(home, home))).toBe('string');
    expect(unwrap(bucketBetween(home, home))).toBe('lt5');
    // Boundary behaviour of the privacy-side helper: lower edge belongs to the higher bucket.
    expect([4.999, 5, 9.999, 10, 24.999, 25, 49.999, 50].map(retention.bucketDistanceKm)).toEqual(['<5 km', '5–10', '5–10', '10–25', '10–25', '25–50', '25–50', '>50 km']);
  });

  it('CTR-PRV-001:PRV-2 the minimum search radius is 5 km: smaller radii are refused or clamped and the radius ladder starts at 5', () => {
    expect(retention.MIN_SEARCH_RADIUS_KM).toBe(5);
    expect(RADII_KM[0]).toBe(5);
    const centre = unwrap(encode(52.520008, 13.404954, 5));
    for (const km of [0, 1, 3, 4.99]) {
      const r = cellsForRadius(centre, km);
      expect(!r.ok && r.error.code, `${km} km`).toBe('DISCOVERY_RADIUS_TOO_SMALL');
      expect(retention.clampSearchRadiusKm(km), `${km} km`).toBe(5);
    }
    expect(cellsForRadius(centre, 5).ok).toBe(true);
    expect(localSearchOptionsSchema.safeParse({ centerCell: centre, distanceKm: 1 }).success).toBe(false);
    expect(localSearchOptionsSchema.safeParse({ centerCell: centre, distanceKm: 5 }).success).toBe(true);
  });

  it('CTR-PRV-001:PRV-2 proximity-style search queries are rate limited per actor by the F12.S03.M03 limiter (read.search token bucket) with retryAfterMs', () => {
    const clock = createFakeClock(START);
    const limiter = rate.createRateLimiter({
      clock,
      keyedHash: (salt, message) => createHmac('sha256', salt).update(message).digest('hex'),
      salt: (day) => `salt-${day}`,
    });
    expect(rate.defaultClassOf('discovery.listing.search', 'query')).toBe('read.search');
    expect(rate.BUILTIN_POLICIES['read.search']).toMatchObject({ algorithm: 'token_bucket', ratePerMinute: 60, burst: 60 });
    const query = {
      tenantId: TENANT,
      actor: { kind: 'user' as const, id: 'did:key:z6MkTrilaterationProbe', roles: ['member'] },
      operation: 'discovery.listing.search',
      capability: 'discovery.listing.search',
      kind: 'query' as const,
      now: clock.now(),
    };
    const decisions = Array.from({ length: 61 }, () => limiter.check(query));
    expect(decisions.slice(0, 60).every((d) => d.allowed)).toBe(true);
    const last = decisions[60];
    expect(last?.allowed).toBe(false);
    expect(last && !last.allowed && last.retryAfterMs).toBeGreaterThan(0);
    // Another actor has its own bucket: the limit is per actor, not global.
    expect(limiter.check({ ...query, actor: { kind: 'user' as const, id: 'did:key:z6MkSomeoneElse', roles: ['member'] } }).allowed).toBe(true);
  });

  it('CTR-PRV-001:PRV-4 stripImage removes EXIF, XMP and GPS from JPEG, PNG and WebP and the result verifies clean; pixel data is kept', async () => {
    const dirty = [
      { name: 'jpeg', bytes: makeJpeg({ exif: ALL_EXIF, xmp: GPS_XMP, iptc: true }) },
      { name: 'png', bytes: makePng({ xmpText: GPS_XMP }) },
      { name: 'webp', bytes: makeWebp({ exif: { gps: true }, xmp: GPS_XMP }) },
    ];
    for (const { name, bytes } of dirty) {
      const before = metadata.verifyImageClean(bytes);
      expect(before.clean, `${name} dirty input`).toBe(false);
      expect(before.findings.map((f) => f.kind), name).toContain('gps');
      const stripped = unwrap(await metadata.stripImage(bytes));
      expect(metadata.verifyImageClean(stripped.bytes), name).toEqual({ clean: true, findings: [] });
      expect(residualMarkers(stripped.bytes), name).toEqual([]);
      expect(stripped.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
    const jpeg = unwrap(await metadata.stripImage(makeJpeg({ exif: ALL_EXIF, xmp: GPS_XMP })));
    const text = Array.from(jpeg.bytes, (x) => String.fromCharCode(x)).join('');
    expect(text.includes(Array.from(SCAN_DATA, (x) => String.fromCharCode(x)).join(''))).toBe(true);
  });

  it('CTR-PRV-001:PRV-4 the relay-side check is verify-only (PRV-7): verifyImageClean flags GPS without changing the bytes, and the export gate rejects dirty media', () => {
    const dirty = makeJpeg({ exif: { gps: true } });
    const snapshot = Array.from(dirty);
    const verdict = metadata.verifyImageClean(dirty);
    expect(verdict.clean).toBe(false);
    expect(verdict.findings.map((f) => f.kind)).toContain('gps');
    expect(Array.from(dirty)).toEqual(snapshot);
    const gate = assertImageCleanForExport({ bytes: dirty });
    expect(!gate.ok && gate.error.code).toBe('FEDERATION_EXPORT_FORBIDDEN_FIELD');
    expect(assertImageCleanForExport({ bytes: makeJpeg() }).ok).toBe(true);
    // Truncated or non-image input is never "clean".
    expect(metadata.verifyImageClean(new Uint8Array([0, 1, 2, 3])).clean).toBe(false);
  });

  it('CTR-PRV-001:PRV-4 gap: relay blob storage admits a JPEG that still carries GPS; nothing on the relay write path returns PRIVACY_METADATA_GPS_PRESENT for an upload', async () => {
    const dirty = makeJpeg({ exif: { gps: true } });
    expect(metadata.verifyImageClean(dirty).clean).toBe(false);
    const storage = openSqliteStorage({ path: ':memory:' });
    try {
      const stored = await storage.transaction(async (tx) => tx.blobs.put({ tenant: TENANT, bytes: dirty, contentType: 'image/jpeg', privacy: 'P0', now: Date.parse(START) }));
      expect(stored.ok).toBe(true);
      if (stored.ok) expect(stored.value).toMatchObject({ contentType: 'image/jpeg', privacy: 'P0', size: dirty.byteLength });
    } finally {
      await storage.close();
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
describe('CTR-IOX-001 rollback and relay data scope', () => {
  const baseMigration = (id: string, sql: string) => ({ id, sql });

  it('CTR-IOX-001:IOX-4 migrations are forward-only and recorded: an older release opens a newer database without dropping anything, and a changed applied migration is refused', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'classrup-iox4-'));
    tmpDirs.push(dir);
    const file = join(dir, 'relay.sqlite');
    const expand = baseMigration('evid:0001_expand', 'CREATE TABLE evid_expand (id TEXT PRIMARY KEY, note TEXT) WITHOUT ROWID;');
    // Release N+1 applies an expand step and writes a record.
    const newer = openSqliteStorage({ path: file, migrations: [expand] });
    unwrap(await newer.transaction((tx) => tx.records.put({ tenant: TENANT, type: 'evid.note', id: 'n1', data: { title: 'kept' }, idx: [null, null, null, null], expectedRevision: 0, now: Date.parse(START) })));
    await newer.close();
    // Release N (rollback by redeploy) does not know the expand step: it opens, reads its data and leaves the newer schema alone.
    const older = openSqliteStorage({ path: file });
    const read = await older.read((tx) => ({ record: tx.records.get(TENANT, 'evid.note', 'n1'), migrations: tx.migrations.list().map((m) => m.id) }));
    expect(read.record).toMatchObject({ revision: 1, data: { title: 'kept' } });
    expect(read.migrations).toEqual(expect.arrayContaining(['kernel:0001_base', 'evid:0001_expand']));
    await older.close();
    const raw = new DatabaseSync(file, { readOnly: true });
    try {
      const tables = (raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);
      expect(tables).toContain('evid_expand');
    } finally {
      raw.close();
    }
    // Rewriting history is refused: the same migration id with different SQL is drift, never an in-place downgrade.
    let thrown: unknown;
    try {
      openSqliteStorage({ path: file, migrations: [baseMigration('evid:0001_expand', 'DROP TABLE evid_expand;')] });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(AppErrorException);
    expect((thrown as AppErrorException).error).toMatchObject({ code: 'PLATFORM_STORE_MIGRATION_DRIFT', params: { migration: 'evid:0001_expand' } });
  });

  it('CTR-IOX-001:IOX-4 data migrations are idempotent forward steps recorded once; a failing step aborts and records nothing (no destructive partial downgrade)', async () => {
    const storage = createMemoryStorage();
    const clock = createFakeClock(START);
    let runs = 0;
    const step: Migration = { id: 'evid:0002_backfill', up: () => ((runs += 1), ok(undefined)) };
    const failing: Migration = { id: 'evid:0003_fails', up: (): Result<void, AppError> => ({ ok: false, error: { code: 'CONFLICT_STATE', status: 409, retryable: false, messageKey: 'error.conflict_state', params: {} } }) };
    expect(unwrap(await runMigrations(storage, [step], clock))).toEqual(['evid:0002_backfill']);
    expect(unwrap(await runMigrations(storage, [step], clock))).toEqual([]);
    expect(runs).toBe(1);
    const aborted = await runMigrations(storage, [step, failing], clock);
    expect(!aborted.ok && aborted.error.code).toBe('CONFLICT_STATE');
    expect(await storage.read((tx) => tx.migrations.list().map((m) => m.id))).toEqual(['evid:0002_backfill']);
    expect(Object.keys(step)).toEqual(['id', 'up']); // there is no `down`: data rollback is restore-to-new-instance, not an in-place downgrade
  });

  it('CTR-IOX-001:IOX-7 a relay (SQLite) stores only public blobs and ciphertext: plaintext non-public blobs are refused, a vault (memory) keeps its own private blobs', async () => {
    const relay = openSqliteStorage({ path: ':memory:' });
    const vault = createMemoryStorage();
    const bytes = (n: number) => new Uint8Array([n, n + 1, n + 2]);
    const put = (storage: { transaction: typeof relay.transaction }, n: number, privacy: 'P0' | 'P2' | 'P3', encrypted: boolean) =>
      storage.transaction(async (tx) => tx.blobs.put({ tenant: TENANT, bytes: bytes(n), contentType: 'application/octet-stream', privacy, ...(encrypted ? { encrypted: true } : {}), now: Date.parse(START) }));
    try {
      expect((await put(relay, 1, 'P0', false)).ok).toBe(true);
      expect((await put(relay, 2, 'P3', true)).ok).toBe(true);
      for (const [n, privacy] of [[3, 'P2'], [4, 'P3']] as const) {
        const refused = await put(relay, n, privacy, false);
        expect(!refused.ok && refused.error, `${privacy} plaintext`).toMatchObject({ code: 'VALIDATION_FAILED', fields: [{ path: 'privacy', code: 'PLAINTEXT_NOT_PUBLIC' }] });
      }
      expect((await put(vault, 5, 'P3', false)).ok).toBe(true);
    } finally {
      await relay.close();
      await vault.close();
    }
  });

  it('CTR-IOX-001:IOX-7 gap: the relay SQLite records table has no class guard, so a plaintext private record is stored; only blobs are checked', async () => {
    const relay = openSqliteStorage({ path: ':memory:' });
    try {
      const put = await relay.transaction((tx) =>
        tx.records.put({ tenant: TENANT, type: 'evid.private_draft', id: 'd1', data: { homeAddress: '1 Example Street', contactEmail: 'user@example.invalid' }, idx: [null, null, null, null], expectedRevision: 0, now: Date.parse(START) }),
      );
      expect(put.ok).toBe(true);
      expect(await relay.read((tx) => tx.records.get(TENANT, 'evid.private_draft', 'd1'))).toMatchObject({ data: { homeAddress: '1 Example Street' } });
    } finally {
      await relay.close();
    }
  });
});
