// Integration & unit tests for F15.S03.M02 (Backups commands) and F15.S03.M03 (Disaster Recovery).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  allowAllAuthz,
  createBus,
  createFakeClock,
  createMemoryStorage,
  createRegistry,
  createUuidV7Generator,
  defineCommand,
  ok,
  z,
  type Actor,
  type AppError,
  type DispatchContext,
  type Result,
  type WriteScope,
} from '@classrup/kernel';
import { openSqliteStorage } from '@classrup/kernel/node';
import type { BackupRecord } from '@classrup/platform/backups';
import { decodeBase64url } from '@classrup/security';
import { afterAll, describe, expect, it } from 'vitest';
import { createRelayServiceBundle } from '../../relays/index.ts';
import { openRelayDatabase } from '../../store.ts';
import {
  createBackupCommandsBundle,
  type BackupListOutput,
  type BackupRunOutput,
  type BackupStatusOutput,
  type BackupVerifyOutput,
} from '../backups/commands.ts';
import { createBackupRuntime } from '../backups/runtime.ts';
import {
  DEADLETTER_PURGE_AGE_MS,
  DEADLETTER_REQUEUE_TIMEOUT_MS,
  createRecoveryBundle,
  validateRestoreTarget,
  verifyRestoreAnnouncement,
  type DeadLetterListOutput,
  type DeadLetterReplayOutput,
  type RecoveryPlanOutput,
} from './index.ts';

const NOW_MS = Date.parse('2026-11-04T10:00:00.000Z');
const MINUTE_MS = 60_000;
const RELAY_OP: Actor = { kind: 'user', id: 'did:key:zRelayOp', roles: ['relay_operator'] };
const TENANT_OP: Actor = { kind: 'user', id: 'did:key:zTenantOp', roles: ['operator'] };
const MEMBER: Actor = { kind: 'user', id: 'did:key:zMember', roles: ['member'] };
const SYSTEM: Actor = { kind: 'system', id: 'relay-ops', roles: [] };

const workRoot = mkdtempSync(join(tmpdir(), 'relay-ops-test-'));
afterAll(() => rmSync(workRoot, { recursive: true, force: true }));

describe('F15.S03.M02 Backup Commands integrated with BackupRuntime', () => {
  it('runs, verifies, lists, and reports status against a real SQLite relay database and enforces rate limit & authz', async () => {
    const dbDir = join(workRoot, 'live-db');
    const backupDir = join(workRoot, 'backups');
    mkdirSync(dbDir, { recursive: true });
    const dbPath = join(dbDir, 'relay.sqlite');
    const clock = createFakeClock(NOW_MS);
    const ids = createUuidV7Generator({ now: () => clock.now() });

    // Initialize relay DB tables + kernel storage tables (so COUNTED_TABLES and blobs exist)
    const relayDb = openRelayDatabase(dbPath, { walArchived: true });
    const kernelSql = openSqliteStorage({ path: dbPath, walAutocheckpoint: 0 });
    await kernelSql.close();

    const backupKey = Buffer.alloc(32, 0x42);
    const runtime = await createBackupRuntime({
      directory: backupDir,
      databasePath: dbPath,
      db: relayDb,
      clock,
      relayId: 'relay:alpha',
      key: backupKey,
    });

    const backupBundle = createBackupCommandsBundle({
      runtime,
      relayId: 'relay:alpha',
      databasePath: dbPath,
      clock,
    });

    const registry = createRegistry();
    registry.add(...backupBundle.commands, ...backupBundle.queries);
    const storage = createMemoryStorage();
    const bus = createBus({ registry, storage, clock, ids, authz: allowAllAuthz });
    const ctx = (actor: Actor): DispatchContext => ({
      actor,
      tenantId: 'tenant:relay',
      correlationId: ids.next(),
    });
    const idem = () => ({ idempotencyKey: ids.next() });

    try {
      // Member and tenant operator refused (T07)
      const denied = await bus.dispatch(ctx(TENANT_OP), 'platform.backup.run', { kind: 'full' });
      expect(denied.ok).toBe(false);
      if (!denied.ok) expect(denied.error.code).toBe('FORBIDDEN');

      // Manual run succeeds and emits platform.backup.completed
      const runRes = await bus.dispatch(ctx(RELAY_OP), 'platform.backup.run', { kind: 'full' });
      expect(runRes.ok).toBe(true);
      if (!runRes.ok) throw new Error(runRes.error.code);
      const runOut = runRes.value.value as BackupRunOutput;
      expect(runOut.status).toBe('verified');
      expect(runRes.value.events.some((e) => e.type === 'platform.backup.completed')).toBe(true);

      // Immediate second manual run rate-limited (V08: 1 per 10 minutes)
      const rateLimited = await bus.dispatch(ctx(RELAY_OP), 'platform.backup.run', { kind: 'full' });
      expect(rateLimited.ok).toBe(false);
      if (!rateLimited.ok) expect(rateLimited.error.code).toBe('RATE_LIMITED');

      // Verify 'latest' with drill: true passes all 8 checks
      const verRes = await bus.dispatch(ctx(RELAY_OP), 'platform.backup.verify', { backupId: 'latest', drill: true }, idem());
      expect(verRes.ok).toBe(true);
      if (!verRes.ok) throw new Error(verRes.error.code);
      const verOut = verRes.value.value as BackupVerifyOutput;
      expect(verOut.status).toBe('verified');
      expect(verOut.checks).toEqual({
        keyFingerprint: 'pass',
        manifest: 'pass',
        checksum: 'pass',
        decrypt: 'pass',
        integrity: 'pass',
        foreignKeys: 'pass',
        rowCounts: 'pass',
        noEncryptedBlobs: 'pass',
      });
      expect(verOut.withinRto).toBe(true);

      // List backups
      const listRes = await bus.query(ctx(RELAY_OP), 'platform.backup.list', { kind: 'full', limit: 10 });
      expect(listRes.ok).toBe(true);
      if (listRes.ok) {
        const listOut = listRes.value.value as BackupListOutput;
        expect(listOut.items).toHaveLength(1);
        expect(listOut.items[0]!.id).toBe(runOut.backupId);
      }

      // Status reports lastVerifiedAt, lastDrillAt, rpoTargetMs = 6h, nextRunAt
      clock.advance(5 * MINUTE_MS);
      const statusRes = await bus.query(ctx(RELAY_OP), 'platform.backup.get_status', {});
      expect(statusRes.ok).toBe(true);
      if (statusRes.ok) {
        const st = statusRes.value.value as BackupStatusOutput;
        expect(st.lastVerifiedAt).toBeDefined();
        expect(st.lastDrillAt).toBeDefined();
        expect(st.rpoTargetMs).toBe(21_600_000);
        expect(st.rpoEstimateMs).toBe(5 * MINUTE_MS);
        expect(st.bytesUsed).toBeGreaterThan(0);
      }
    } finally {
      await relayDb.close();
    }
  });
});

describe('F15.S03.M03 Disaster Recovery & Dead-Letter Replay (PS-122)', () => {
  function makeBackupRecord(overrides: Partial<BackupRecord> & { id: string }): BackupRecord {
    return {
      kind: 'full',
      tier: 'six_hourly',
      status: 'verified',
      startedAt: new Date(NOW_MS - 120 * MINUTE_MS).toISOString(),
      finishedAt: new Date(NOW_MS - 119 * MINUTE_MS).toISOString(),
      consistentAt: new Date(NOW_MS - 119 * MINUTE_MS).toISOString(),
      sizeBytes: 2_097_152,
      sha256: 'a'.repeat(64),
      plainSha256: 'b'.repeat(64),
      schemaVersion: '0005',
      salt: 'A'.repeat(43),
      keyFingerprint: '0123456789abcdef',
      manifestMac: 'c'.repeat(64),
      artifactPath: `${overrides.id}.bin`,
      verifiedAt: new Date(NOW_MS - 118 * MINUTE_MS).toISOString(),
      expiresAt: new Date(NOW_MS + 48 * 3_600_000).toISOString(),
      revision: 1,
      ...overrides,
    };
  }

  function makeHarness(extraOpts: Parameters<typeof createRecoveryBundle>[0] = {}) {
    const clock = createFakeClock(NOW_MS);
    const storage = createMemoryStorage();
    const ids = createUuidV7Generator({ now: () => clock.now() });
    const bundle = createRecoveryBundle({
      clock,
      consumers: [
        { name: 'relay.index', enabled: true, externalSideEffects: false },
        { name: 'relay.disabled_mod', enabled: false, externalSideEffects: false },
        { name: 'notify.push', enabled: true, externalSideEffects: true },
      ],
      ...extraOpts,
    });

    let txRunner: ((tx: WriteScope) => Promise<Result<unknown, AppError>> | Result<unknown, AppError>) | undefined;
    const runTxCmd = defineCommand({
      name: 'platform.test.run_recovery_tx',
      module: 'F15.S03.M03',
      capability: 'platform.deadletter.replay',
      input: z.strictObject({}),
      idempotent: false,
      surface: 'relay',
      handler: async (ctx) => (txRunner ? txRunner(ctx.tx) : ok(undefined)),
    });

    const registry = createRegistry();
    registry.add(...bundle.commands, ...bundle.queries, ...bundle.subscribers, runTxCmd);
    const bus = createBus({ registry, storage, clock, ids, authz: allowAllAuthz });
    const ctx = (actor: Actor): DispatchContext => ({
      actor,
      tenantId: 'tenant:relay',
      correlationId: ids.next(),
    });
    const runInTx = async <T>(fn: (tx: WriteScope) => Promise<Result<T, AppError>> | Result<T, AppError>): Promise<Result<T, AppError>> => {
      txRunner = fn;
      try {
        const res = await bus.dispatch(ctx(SYSTEM), 'platform.test.run_recovery_tx', {});
        if (!res.ok) return res;
        return ok(res.value.value as T);
      } finally {
        txRunner = undefined;
      }
    };

    return { clock, storage, ids, bundle, bus, ctx, runInTx };
  }

  it('lists dead letters without payloads, enforces 3-replay limit & disabled consumer guard, and sweeps expired/timed-out rows', async () => {
    const { clock, ids, bundle, bus, ctx, runInTx } = makeHarness();
    const ev1 = ids.next();
    const ev2 = ids.next();
    const evDisabled = ids.next();

    await runInTx((tx) => {
      bundle.service.recordDeadLetter(tx, {
        eventId: ev1,
        type: 'bazaar.listing.published',
        consumer: 'relay.index',
        errorCode: 'DEPENDENCY_UNAVAILABLE',
        attempts: 8,
        deadLetteredAt: clock.iso(),
      });
      bundle.service.recordDeadLetter(tx, {
        eventId: ev2,
        type: 'bazaar.listing.published',
        consumer: 'relay.index',
        errorCode: 'DEPENDENCY_UNAVAILABLE',
        attempts: 8,
        replayCount: 3,
        deadLetteredAt: clock.iso(),
      });
      bundle.service.recordDeadLetter(tx, {
        eventId: evDisabled,
        type: 'test.disabled',
        consumer: 'relay.disabled_mod',
        errorCode: 'INTERNAL',
        attempts: 8,
        deadLetteredAt: clock.iso(),
      });
      return ok(undefined);
    });

    // Member refused (T07)
    const memberList = await bus.query(ctx(MEMBER), 'platform.deadletter.list', {});
    expect(memberList.ok).toBe(false);
    if (!memberList.ok) expect(memberList.error.code).toBe('FORBIDDEN');

    // Operator sees metadata ONLY (no payload field)
    const listRes = await bus.query(ctx(RELAY_OP), 'platform.deadletter.list', { consumer: 'relay.index' });
    expect(listRes.ok).toBe(true);
    if (listRes.ok) {
      const out = listRes.value.value as DeadLetterListOutput;
      expect(out.items).toHaveLength(2);
      expect('payload' in out.items[0]!).toBe(false);
    }

    // Disabled consumer replay refused with FEATURE_DISABLED (V07)
    const disabledRes = await bus.dispatch(ctx(RELAY_OP), 'platform.deadletter.replay', { eventIds: [evDisabled] });
    expect(disabledRes.ok).toBe(false);
    if (!disabledRes.ok) expect(disabledRes.error.code).toBe('FEATURE_DISABLED');

    // 4th replay of ev2 refused with PLATFORM_DEADLETTER_REPLAY_LIMIT (V06)
    const limitRes = await bus.dispatch(ctx(RELAY_OP), 'platform.deadletter.replay', { eventIds: [ev2] });
    expect(limitRes.ok).toBe(false);
    if (!limitRes.ok) expect(limitRes.error.code).toBe('PLATFORM_DEADLETTER_REPLAY_LIMIT');

    // Mixed batch replay: ev1 requeued, ev2 refused with PLATFORM_DEADLETTER_REPLAY_LIMIT, emits summary event
    const batchRes = await bus.dispatch(ctx(RELAY_OP), 'platform.deadletter.replay', {
      filter: { consumer: 'relay.index' },
      limit: 100,
    });
    expect(batchRes.ok).toBe(true);
    if (!batchRes.ok) throw new Error(batchRes.error.code);
    const batchOut = batchRes.value.value as DeadLetterReplayOutput;
    expect(batchOut.requeued).toBe(1);
    expect(batchOut.refused).toEqual([{ eventId: ev2, code: 'PLATFORM_DEADLETTER_REPLAY_LIMIT' }]);
    expect(batchRes.value.events.some((e) => e.type === 'platform.deadletter.replayed')).toBe(true);

    // Repeating replay for ev1 while already requeued reports skipped: 1 (T08)
    const repeat = await bus.dispatch(ctx(RELAY_OP), 'platform.deadletter.replay', { eventIds: [ev1] });
    expect(repeat.ok).toBe(true);
    if (repeat.ok) expect((repeat.value.value as DeadLetterReplayOutput).skipped).toBe(1);

    // Advance 7 days -> requeued ev1 returns to dead_lettered preserving replayCount = 1 (T22)
    clock.advance(DEADLETTER_REQUEUE_TIMEOUT_MS + 1000);
    const sweep1 = await runInTx((tx) => bundle.service.sweepDeadLetters(tx));
    expect(sweep1.ok).toBe(true);
    if (sweep1.ok) expect(sweep1.value.returnedToDeadLetter).toBe(1);

    // Advance past 30 days -> dead letters purged
    clock.advance(DEADLETTER_PURGE_AGE_MS);
    const sweep2 = await runInTx((tx) => bundle.service.sweepDeadLetters(tx));
    expect(sweep2.ok).toBe(true);
    if (sweep2.ok) expect(sweep2.value.purged).toBe(3);
  });

  it('computes recovery plan with manifest authentication (V10), WAL gap stop (V04), tombstone ledger check (V09), and NewIdentityHook signing (T24)', async () => {
    const idGen = createUuidV7Generator({ now: () => NOW_MS - 120 * MINUTE_MS });
    const baseId = idGen.next();
    const wal1Id = createUuidV7Generator({ now: () => NOW_MS - 60 * MINUTE_MS }).next();
    const walGapId = createUuidV7Generator({ now: () => NOW_MS - 30 * MINUTE_MS }).next();
    const ledgerId = createUuidV7Generator({ now: () => NOW_MS - 10 * MINUTE_MS }).next();

    const baseRec = makeBackupRecord({ id: baseId, manifestMac: '1'.repeat(64) });
    const wal1 = makeBackupRecord({
      id: wal1Id,
      kind: 'wal',
      tier: 'wal',
      startedAt: new Date(NOW_MS - 60 * MINUTE_MS).toISOString(),
      consistentAt: new Date(NOW_MS - 60 * MINUTE_MS).toISOString(),
      prevManifestHash: baseRec.manifestMac,
      manifestMac: '2'.repeat(64),
      walFrames: { salt1: 1, salt2: 2, fromFrame: 1, toFrame: 10, checkpointedAfter: true, gap: false },
    });
    const walGap = makeBackupRecord({
      id: walGapId,
      kind: 'wal',
      tier: 'wal',
      startedAt: new Date(NOW_MS - 30 * MINUTE_MS).toISOString(),
      consistentAt: new Date(NOW_MS - 30 * MINUTE_MS).toISOString(),
      manifestMac: '3'.repeat(64),
      walFrames: { salt1: 9, salt2: 9, fromFrame: 1, toFrame: 5, checkpointedAfter: true, gap: true },
    });
    const ledger = makeBackupRecord({
      id: ledgerId,
      kind: 'tombstone_ledger',
      tier: 'ledger',
      startedAt: new Date(NOW_MS - 10 * MINUTE_MS).toISOString(),
      finishedAt: new Date(NOW_MS - 10 * MINUTE_MS).toISOString(),
      ledgerRange: { fromSeq: 1, toSeq: 40, count: 40 },
      manifestMac: '4'.repeat(64),
    });

    let catalogRecords: BackupRecord[] = [baseRec, wal1, walGap, ledger];
    let manifestAuthentic = true;
    const { bus, ctx, bundle } = makeHarness({
      requireTombstoneLedger: true,
      backupCatalog: {
        listBackups: () => catalogRecords,
        verifyManifest: () => manifestAuthentic,
      },
    });

    // Valid plan stops at wal1 before walGap, includes ledger, and computes exact dataLossWindowMs = 60 min
    const planRes = await bus.query(ctx(RELAY_OP), 'platform.recovery.get_plan', {});
    expect(planRes.ok).toBe(true);
    if (!planRes.ok) throw new Error(planRes.error.code);
    const plan = planRes.value.value as RecoveryPlanOutput;
    expect(plan.baseBackupId).toBe(baseId);
    expect(plan.walSegments).toBe(1);
    expect(plan.ledgerBackupId).toBe(ledgerId);
    expect(plan.reachableTimestamp).toBe(wal1.consistentAt);
    expect(plan.dataLossWindowMs).toBe(60 * MINUTE_MS);
    expect(plan.warnings.some((w) => w.includes('WAL segment gap'))).toBe(true);

    // Relabelled / unauthenticated manifest fails with PLATFORM_BACKUP_MANIFEST_INVALID (V10 / T23)
    manifestAuthentic = false;
    const badManifest = await bus.query(ctx(RELAY_OP), 'platform.recovery.get_plan', {});
    expect(badManifest.ok).toBe(false);
    if (!badManifest.ok) expect(badManifest.error.code).toBe('PLATFORM_BACKUP_MANIFEST_INVALID');

    // Missing tombstone ledger fails with PLATFORM_RECOVERY_LEDGER_MISSING (V09 / T23)
    manifestAuthentic = true;
    catalogRecords = [baseRec, wal1];
    const noLedger = await bus.query(ctx(RELAY_OP), 'platform.recovery.get_plan', {});
    expect(noLedger.ok).toBe(false);
    if (!noLedger.ok) expect(noLedger.error.code).toBe('PLATFORM_RECOVERY_LEDGER_MISSING');

    // Restore re-delivery excludes externalSideEffects consumer (push) and counts events past reachedTimestamp as lost (T20)
    const redelivery = bundle.service.planRestoreEventRedelivery({
      reachedTimestamp: wal1.consistentAt!,
      archivedEvents: [
        { eventId: 'e1', consumer: 'relay.index', occurredAt: new Date(NOW_MS - 70 * MINUTE_MS).toISOString(), aggregateRevisionPresent: true, alreadyInInbox: false },
        { eventId: 'e2', consumer: 'relay.index', occurredAt: new Date(NOW_MS - 20 * MINUTE_MS).toISOString(), aggregateRevisionPresent: true, alreadyInInbox: false },
        { eventId: 'e3', consumer: 'relay.index', occurredAt: new Date(NOW_MS - 70 * MINUTE_MS).toISOString(), aggregateRevisionPresent: false, alreadyInInbox: false },
        { eventId: 'e4', consumer: 'notify.push', occurredAt: new Date(NOW_MS - 70 * MINUTE_MS).toISOString(), aggregateRevisionPresent: true, alreadyInInbox: false },
      ],
    });
    expect(redelivery.toRedeliver).toEqual(['e1']);
    expect(redelivery.lostEvents).toBe(2);
    expect(redelivery.excludedConsumers).toEqual(['notify.push']);

    // Target directory validator rejects live data dir and non-empty dir (V01 / T19)
    const liveDir = join(workRoot, 'live-v01');
    const nonEmptyDir = join(workRoot, 'non-empty-v01');
    const emptyTargetDir = join(workRoot, 'empty-v01');
    mkdirSync(liveDir, { recursive: true });
    mkdirSync(nonEmptyDir, { recursive: true });
    mkdirSync(emptyTargetDir, { recursive: true });
    writeFileSync(join(nonEmptyDir, 'file.txt'), 'occupied');
    expect(validateRestoreTarget({ targetDir: liveDir, liveDataDir: liveDir }).ok).toBe(false);
    expect(validateRestoreTarget({ targetDir: nonEmptyDir, liveDataDir: liveDir }).ok).toBe(false);
    expect(validateRestoreTarget({ targetDir: emptyTargetDir, liveDataDir: liveDir }).ok).toBe(true);

    // Inverted NewIdentityHook wired into F15.S02.M01 RelayService signs verifiable classrup.platform.relay_restore/v1 (T24)
    const clock = createFakeClock(NOW_MS);
    const ids = createUuidV7Generator({ now: () => clock.now() });
    const relayBundle = createRelayServiceBundle({ clock });
    relayBundle.service.registerNewIdentityHook(bundle.service.createNewIdentityHook());
    const storage = createMemoryStorage();
    let txRunner: ((tx: WriteScope) => Promise<Result<unknown, AppError>> | Result<unknown, AppError>) | undefined;
    const runTxCmd = defineCommand({
      name: 'platform.test.wire_hook',
      module: 'F15.S03.M03',
      capability: 'platform.deadletter.replay',
      input: z.strictObject({}),
      idempotent: false,
      surface: 'relay',
      handler: async (c) => (txRunner ? txRunner(c.tx) : ok(undefined)),
    });
    const reg = createRegistry().add(...relayBundle.commands, ...relayBundle.queries, runTxCmd);
    const relayBus = createBus({ registry: reg, storage, clock, ids, authz: allowAllAuthz });
    const runRelayTx = async <T>(fn: (tx: WriteScope) => Promise<Result<T, AppError>> | Result<T, AppError>) => {
      txRunner = fn;
      try {
        const r = await relayBus.dispatch({ actor: SYSTEM, tenantId: 't', correlationId: ids.next() }, 'platform.test.wire_hook', {});
        if (!r.ok) throw new Error(r.error.code);
        return r.value.value as T;
      } finally {
        txRunner = undefined;
      }
    };
    const oldId = await runRelayTx((tx) => relayBundle.service.initGenesisIdentity(tx));
    await relayBus.dispatch(
      { actor: SYSTEM, tenantId: 't', correlationId: ids.next() },
      'platform.relay_identity.revoke',
      { keyId: oldId.keyId, reason: 'compromised', expectedRevision: 1 },
      { idempotencyKey: ids.next() },
    );
    const activated = await runRelayTx((tx) => relayBundle.service.initNewIdentity(tx));
    expect(activated.announcement).toBeDefined();
    expect(activated.announcement!.predecessorRelayId).toBe(oldId.relayId);
    expect(activated.announcement!.epoch).toBe(0);
    expect(activated.announcement!.lastReceiptSeq).toBe(0);
    expect(verifyRestoreAnnouncement(activated.announcement!, decodeBase64url(activated.identity.publicKey, 32))).toBe(true);
  });
});
