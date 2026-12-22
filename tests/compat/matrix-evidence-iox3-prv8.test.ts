// Compliance-matrix evidence for CTR-IOX-001:IOX-3 (relay backup policy) and CTR-PRV-001:PRV-8 (RET-SIGNAL sweep).
// Every test title names the exact matrix requirement ID it verifies (IR-017).
// Scope, stated plainly: these are pure-logic tests over injected clocks and ports. There is no SQLite online-backup runtime, no
// WAL copier, no sealing adapter and no relay composition root yet, so nothing here proves a real relay takes or restores a backup.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createFakeClock, defineCommand, ok, z } from '../../packages/kernel/src/index.ts';
import { createTestKernel } from '../../packages/kernel/src/testing/index.ts';
import {
  FULL_SNAPSHOT_INTERVAL_MS,
  KEEP_DAILY,
  KEEP_MONTHLY,
  KEEP_SIX_HOURLY,
  WAL_ARCHIVE_INTERVAL_MS,
  backupKeyFingerprint,
  checkWalContinuity,
  guardArtifactSink,
  planBackupSchedule,
  planDrillSchedule,
  planRetention,
  planWalSegment,
  runRestoreDrill,
  artifactChecksum,
  type CatalogEntry,
  type RestoreDrillPort,
  type RestoreObservation,
  type ScheduleState,
  type WalArchiveMarker,
} from '../../packages/platform/src/operations/backups/index.ts';
import { asyncChunks, makeBackupKey, memorySink, openArtifact, sealArtifact, syntheticDatabase } from '../../packages/platform/src/operations/backups/test-support.ts';
import { expiryOf, readRollup, signalRepo, signalsDefinitions, type Signal } from '../../packages/moderation/src/antifraud/signals/index.ts';
import { kernelSignalSweepStore, sweepSignalRetention } from '../../packages/moderation/src/antifraud/signals/sweep.ts';

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();
const BACKUP_ID = '0192f500-0000-7000-8000-000000000001';

describe('CTR-IOX-001:IOX-3 relay backup every 6 h with WAL archiving (schedule policy)', () => {
  it('CTR-IOX-001:IOX-3 a simulated 48 h plans one full snapshot per 6 h slot (6 h +- 1 min apart) and a WAL archive run every 5 min', () => {
    const t0 = Date.parse('2026-11-04T00:00:00.000Z');
    let state: ScheduleState = { relayId: 'relay-evidence', runInFlight: false, startedAtMs: t0 };
    const fulls: number[] = [];
    const wals: number[] = [];
    for (let now = t0; now < t0 + 48 * HOUR; now += MIN) {
      const plan = planBackupSchedule(state, now);
      for (const a of plan.actions) {
        if (a.kind === 'full') {
          fulls.push(now);
          state = { ...state, lastFull: { startedAtMs: now, finishedAtMs: now, outcome: 'verified' }, lastVerifiedAtMs: now };
        } else {
          wals.push(now);
          state = { ...state, lastWalArchiveAtMs: now };
        }
      }
      // no alert may fire while backups succeed
      expect(plan.alerts, iso(now)).toEqual([]);
    }
    expect(FULL_SNAPSHOT_INTERVAL_MS).toBe(6 * HOUR);
    expect(fulls).toHaveLength(9); // the initial snapshot plus 8 slot boundaries
    for (let i = 2; i < fulls.length; i += 1) expect(Math.abs(fulls[i]! - fulls[i - 1]! - 6 * HOUR)).toBeLessThanOrEqual(MIN);
    expect(WAL_ARCHIVE_INTERVAL_MS).toBe(5 * MIN);
    for (let i = 1; i < wals.length; i += 1) expect(wals[i]! - wals[i - 1]!).toBe(5 * MIN);
    expect(wals).toHaveLength(48 * 12);
  });

  it('CTR-IOX-001:IOX-3 an alert fires when no verified snapshot exists for more than 7 h', () => {
    const t0 = Date.parse('2026-11-04T00:00:00.000Z');
    const state: ScheduleState = { relayId: 'relay-evidence', runInFlight: false, startedAtMs: t0, lastVerifiedAtMs: t0, lastWalArchiveAtMs: t0 + 8 * HOUR };
    expect(planBackupSchedule(state, t0 + 7 * HOUR).alerts).not.toContain('no_verified_snapshot_7h');
    expect(planBackupSchedule(state, t0 + 8 * HOUR).alerts).toContain('no_verified_snapshot_7h');
  });

  it('CTR-IOX-001:IOX-3 WAL archive segments chain without gaps across archive runs and recorded checkpoints, and an unrecorded checkpoint is a gap', () => {
    let prev: WalArchiveMarker | undefined;
    let salts = { salt1: 100, salt2: 200 };
    let mx = 0;
    for (let run = 1; run <= 61; run += 1) {
      mx += 7;
      const plan = planWalSegment(prev, { ...salts, mxFrame: mx });
      expect(plan.ok).toBe(true);
      if (!plan.ok || !plan.value.segment) throw new Error('segment expected');
      expect(plan.value.gap).toBe(false);
      expect(checkWalContinuity(prev, plan.value.segment).ok).toBe(true);
      const checkpoint = run % 12 === 0;
      prev = { ...plan.value.segment, checkpointedAfter: checkpoint };
      if (checkpoint) { salts = { salt1: salts.salt1 + 1, salt2: salts.salt2 + 5 }; mx = 0; }
    }
    const external = planWalSegment(prev, { salt1: 9999, salt2: 1, mxFrame: 3 });
    expect(external.ok && external.value.gap).toBe(true);
  });
});

describe('CTR-IOX-001:IOX-3 encrypted at rest with an operator-supplied key, never in the repo', () => {
  it('CTR-IOX-001:IOX-3 the artifact sink accepts real AES-256-GCM ciphertext and refuses a plaintext SQLite image, a wrong key and a missing key', async () => {
    const key = makeBackupKey();
    const fingerprint = await backupKeyFingerprint(key);
    const sealed = await sealArtifact({ key, backupId: BACKUP_ID, plain: syntheticDatabase(300_000, 5) });
    const accepted = memorySink();
    expect((await guardArtifactSink(accepted, { fingerprint: () => fingerprint }).put(sealed.descriptor, asyncChunks(sealed.chunks))).ok).toBe(true);
    expect(accepted.committed.get(BACKUP_ID)?.length).toBe(sealed.descriptor.sizeBytes);
    expect(await openArtifact({ key, backupId: BACKUP_ID, salt: sealed.salt, chunks: sealed.chunks })).toEqual(syntheticDatabase(300_000, 5));

    const plain = new Uint8Array(8192).map((_, i) => (i * 131) & 0xff);
    plain.set(new TextEncoder().encode('SQLite format 3\0'));
    const refused = memorySink();
    const r = await guardArtifactSink(refused, { fingerprint: () => fingerprint }).put({ ...sealed.descriptor, plainBytes: plain.length - 16, sizeBytes: plain.length }, asyncChunks([plain]));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('PLATFORM_BACKUP_VERIFY_FAILED');
    expect(refused.puts).toEqual([]);

    const wrong = await guardArtifactSink(memorySink(), { fingerprint: async () => backupKeyFingerprint(makeBackupKey()) }).put(sealed.descriptor, asyncChunks(sealed.chunks));
    expect(!wrong.ok && wrong.error.code).toBe('PLATFORM_BACKUP_DECRYPT_FAILED');
    const missing = await guardArtifactSink(memorySink(), { fingerprint: () => undefined }).put(sealed.descriptor, asyncChunks(sealed.chunks));
    expect(!missing.ok && missing.error.code).toBe('PLATFORM_BACKUP_CONFIG_INVALID');
  });

  it('CTR-IOX-001:IOX-3 the backup module source holds no key material (no 32-byte base64 or 64-hex literal; the key only arrives through a port)', () => {
    const dir = join(import.meta.dirname, '../../packages/platform/src/operations/backups');
    const sources = readdirSync(dir).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && f !== 'test-support.ts');
    expect(sources.length).toBeGreaterThanOrEqual(7);
    for (const f of sources) {
      const text = readFileSync(join(dir, f), 'utf8');
      expect(text, f).not.toMatch(/['"`][A-Za-z0-9+/_-]{43}={0,1}['"`]/);
      expect(text, f).not.toMatch(/['"`][0-9a-fA-F]{64}['"`]/);
      expect(text, f).not.toMatch(/BEGIN [A-Z ]*PRIVATE KEY/);
    }
  });
});

describe('CTR-IOX-001:IOX-3 retention keeps 30 daily and 12 monthly (plus 8 six-hourly)', () => {
  it('CTR-IOX-001:IOX-3 after 14 simulated months of 6-hourly verified snapshots exactly 8 six-hourly, 30 daily and 12 monthly are kept, never more than 50, and the newest is kept', () => {
    const start = Date.parse('2025-09-01T00:17:00.000Z');
    const entries: CatalogEntry[] = [];
    for (let i = 0; i < 4 * 430; i += 1) entries.push({ id: `snap-${String(i).padStart(5, '0')}`, kind: 'full', tier: 'six_hourly', status: 'verified', startedAt: iso(start + i * 6 * HOUR) });
    const now = start + 4 * 430 * 6 * HOUR;
    const plan = planRetention(entries, now);
    const count = (reason: string) => plan.keep.filter((k) => (k.reasons as readonly string[]).includes(reason)).length;
    expect([count('six_hourly'), count('daily'), count('monthly')]).toEqual([KEEP_SIX_HOURLY, KEEP_DAILY, KEEP_MONTHLY]);
    expect([KEEP_SIX_HOURLY, KEEP_DAILY, KEEP_MONTHLY]).toEqual([8, 30, 12]);
    expect(plan.keep.length).toBeLessThanOrEqual(50);
    expect(plan.keep.some((k) => k.id === entries.at(-1)!.id)).toBe(true);
    expect(plan.expire.some((x) => x.id === entries.at(-1)!.id)).toBe(false);
    expect(plan.keep.length + plan.expire.length).toBe(entries.length);
  });
});

describe('CTR-IOX-001:IOX-3 quarterly restore drill with checksum verification', () => {
  async function drillFixture() {
    const key = makeBackupKey();
    const plain = syntheticDatabase(100_000 * 32, 11);
    const sealed = await sealArtifact({ key, backupId: BACKUP_ID, plain });
    const cat = (cs: readonly Uint8Array[]) => { const out = new Uint8Array(cs.reduce((n, c) => n + c.length, 0)); let at = 0; for (const c of cs) { out.set(c, at); at += c.length; } return out; };
    const expectation = {
      backupId: BACKUP_ID,
      kind: 'full' as const,
      keyFingerprint: await backupKeyFingerprint(key),
      sha256: await artifactChecksum(cat(sealed.chunks)),
      plainSha256: await artifactChecksum(plain),
      rowCounts: { outbox: 100_000 },
    };
    const portFor = (chunks: readonly Uint8Array[]): RestoreDrillPort => ({
      async restore(): Promise<RestoreObservation> {
        const restored = await openArtifact({ key, backupId: BACKUP_ID, salt: sealed.salt, chunks });
        return {
          keyFingerprint: expectation.keyFingerprint,
          manifestMacValid: true,
          chainLinked: true,
          chunksAuthentic: restored !== undefined,
          artifactSha256: await artifactChecksum(cat(chunks)),
          ...(restored ? { plainSha256: await artifactChecksum(restored) } : {}),
          integrityCheck: 'ok',
          foreignKeyViolations: 0,
          rowCounts: { outbox: 100_000 },
          encryptedBlobRowsWithBytes: 0,
          blobsEncSchemaPresent: false,
        };
      },
      async dispose() {},
    });
    return { sealed, expectation, portFor };
  }

  it('CTR-IOX-001:IOX-3 a drill passes only when the artifact checksum and the restored content checksum both equal the recorded sha256 values', async () => {
    const fx = await drillFixture();
    const clock = createFakeClock('2026-11-04T00:00:00.000Z');
    const good = await runRestoreDrill({ clock, port: fx.portFor(fx.sealed.chunks), expectation: fx.expectation });
    expect(good.ok && good.value.checks.checksum).toBe('pass');
    expect(good.ok && good.value.countsAsDrill).toBe(true);
    const flipped = fx.sealed.chunks.map((c, i) => { if (i !== 0) return c; const d = Uint8Array.from(c); d[10] = (d[10] ?? 0) ^ 1; return d; });
    const bad = await runRestoreDrill({ clock, port: fx.portFor(flipped), expectation: fx.expectation });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error.code).toBe('PLATFORM_BACKUP_VERIFY_FAILED');
    const wrongHash = await runRestoreDrill({ clock, port: fx.portFor(fx.sealed.chunks), expectation: { ...fx.expectation, plainSha256: await artifactChecksum(new Uint8Array(1)) } });
    expect(wrongHash.ok).toBe(false);
  });

  it('CTR-IOX-001:IOX-3 a drill is due 91 days after the last one and alerts after 100 days (quarterly cadence)', () => {
    const now = Date.parse('2026-11-04T00:00:00.000Z');
    expect(planDrillSchedule({ nowMs: now, lastDrillAt: iso(now - 90 * DAY) }).status).toBe('ok');
    expect(planDrillSchedule({ nowMs: now, lastDrillAt: iso(now - 91 * DAY) }).status).toBe('due');
    const overdue = planDrillSchedule({ nowMs: now, lastDrillAt: iso(now - 101 * DAY) });
    expect(overdue).toMatchObject({ status: 'overdue', alert: true });
    expect(planDrillSchedule({ nowMs: now }).alert).toBe(true);
  });
});

describe('CTR-PRV-001:PRV-8 RET-SIGNAL kept until expiresAt (max 365 d), then counts-only rollup kept 365 d', () => {
  const START = '2026-11-04T10:00:00.000Z';
  const NOW = Date.parse(START);
  const SUBJECT = 'did:key:z6MkSubjectEvidence';

  function relayVault() {
    const k = createTestKernel({ start: START });
    const principal = k.actor;
    if (principal.kind !== 'user') throw new Error('unexpected actor');
    k.registry.add(...signalsDefinitions({ mode: 'vault', principalKey: principal.id }).all);
    const seed = defineCommand({
      name: 'signals.evidence.seed', module: 'F12.S03.M02', capability: 'signals.evidence.seed', idempotent: false,
      input: z.strictObject({ rows: z.array(z.strictObject({ kind: z.string(), observedAt: z.string(), expiresAt: z.string() })) }),
      handler: (ctx, input) => {
        for (const row of input.rows) {
          const saved = ctx.tx.repo(signalRepo).put(ctx.ids.next(), { ...row, subjectKey: SUBJECT, weight: 5, halfLifeDays: 30, sourceModule: 'test' } as unknown as Signal, { expectedRevision: 0 });
          if (!saved.ok) return saved;
        }
        return ok({ seeded: input.rows.length });
      },
    });
    const sweep = defineCommand({
      name: 'signals.evidence.sweep', module: 'F12.S03.M02', capability: 'signals.evidence.sweep', idempotent: false,
      input: z.strictObject({ batchSize: z.number().optional() }),
      handler: (ctx, input) => {
        const r = sweepSignalRetention(kernelSignalSweepStore(ctx.tx), ctx.clock, input.batchSize === undefined ? {} : { batchSize: input.batchSize });
        return r.ok ? ok(r.value) : r;
      },
    });
    const rollup = defineCommand({
      name: 'signals.evidence.rollup', module: 'F12.S03.M02', capability: 'signals.evidence.rollup', idempotent: false, input: z.strictObject({}),
      handler: (ctx) => ok(readRollup(ctx.tx, SUBJECT, ctx.clock.now())),
    });
    k.registry.add(seed, sweep, rollup);
    const call = async (name: string, input: unknown) => {
      const r = await k.cmd(name, input, { actor: principal });
      if (!r.ok) throw new Error(`${name}: ${r.error.code}`);
      return r.value.value as Record<string, unknown>;
    };
    return { k, call };
  }

  it('CTR-PRV-001:PRV-8 a signal lives at most 365 days from observation and a live signal is not swept before its expiresAt', async () => {
    expect(expiryOf(NOW, 180)).toBe(iso(NOW + 365 * DAY));
    expect(expiryOf(NOW, 7)).toBe(iso(NOW + 35 * DAY));
    const v = relayVault();
    await v.call('signals.evidence.seed', { rows: [{ kind: 'no_show', observedAt: iso(NOW - 10 * DAY), expiresAt: iso(NOW + 1000) }, { kind: 'no_show', observedAt: iso(NOW - 10 * DAY), expiresAt: iso(NOW - 1000) }] });
    const swept = await v.call('signals.evidence.sweep', {});
    expect(swept).toMatchObject({ signalsPurged: 1, rollupsWritten: 1, hasMore: false });
    expect(await v.call('signals.evidence.rollup', {})).toEqual({ no_show: 1 });
  });

  it('CTR-PRV-001:PRV-8 after expiry only a counts-only rollup remains and it ends 365 days after the signal expired', async () => {
    const v = relayVault();
    await v.call('signals.evidence.seed', { rows: [{ kind: 'spam_detected', observedAt: iso(NOW - 100 * DAY), expiresAt: iso(NOW - 3 * DAY) }, { kind: 'spam_detected', observedAt: iso(NOW - 100 * DAY), expiresAt: iso(NOW - 3 * DAY + HOUR) }] });
    await v.call('signals.evidence.sweep', {});
    expect(await v.call('signals.evidence.rollup', {})).toEqual({ spam_detected: 2 });
    // one day before the rollup ends it is still readable; once it has ended and the sweep ran it is gone
    v.k.clock.set(NOW - 3 * DAY + 365 * DAY - DAY);
    expect(await v.call('signals.evidence.rollup', {})).toEqual({ spam_detected: 2 });
    v.k.clock.set(NOW - 3 * DAY + 365 * DAY + DAY);
    expect(await v.call('signals.evidence.rollup', {})).toEqual({});
    expect(await v.call('signals.evidence.sweep', {})).toMatchObject({ rollupsDropped: 1, signalsPurged: 0 });
  });

  it('CTR-PRV-001:PRV-8 the sweeper is bounded per batch, idempotent, never extends a rollup and never resurrects an expired one', async () => {
    const v = relayVault();
    await v.call('signals.evidence.seed', { rows: Array.from({ length: 7 }, (_, i) => ({ kind: 'no_show', observedAt: iso(NOW - 400 * DAY), expiresAt: iso(NOW - (1 + i) * DAY) })) });
    const first = await v.call('signals.evidence.sweep', { batchSize: 3 });
    expect(first).toMatchObject({ signalsPurged: 3, hasMore: true });
    expect(await v.call('signals.evidence.sweep', { batchSize: 3 })).toMatchObject({ signalsPurged: 3, hasMore: true });
    expect(await v.call('signals.evidence.sweep', { batchSize: 3 })).toMatchObject({ signalsPurged: 1, hasMore: false });
    expect(await v.call('signals.evidence.sweep', {})).toMatchObject({ signalsPurged: 0, rollupsWritten: 0, rollupsDropped: 0, hasMore: false });
    expect(await v.call('signals.evidence.rollup', {})).toEqual({ no_show: 7 });
    // a signal whose rollup window already passed (expired 400 days ago) leaves no rollup behind
    await v.call('signals.evidence.seed', { rows: [{ kind: 'dispute_opened', observedAt: iso(NOW - 700 * DAY), expiresAt: iso(NOW - 400 * DAY) }] });
    expect(await v.call('signals.evidence.sweep', {})).toMatchObject({ signalsPurged: 1, rollupsWritten: 0, rollupsSkippedExpired: 1 });
    expect((await v.call('signals.evidence.rollup', {}))['dispute_opened']).toBeUndefined();
  });
});
