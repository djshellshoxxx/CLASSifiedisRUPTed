// F15.S03.M02 restore-drill verifier: quarterly due date, sha256 checksum comparison, fail closed (CTR-IOX-001 IOX-3).
// The restore itself (node:sqlite, temp dir) sits behind RestoreDrillPort; this suite drives the verifier with real AES-GCM
// artifacts and real SHA-256 digests produced by a fake adapter. No SQLite, no files.
import { createFakeClock, type FakeClock } from '@classrup/kernel';
import { describe, expect, it } from 'vitest';
import {
  DRILL_ALERT_AGE_MS,
  DRILL_CADENCE_MS,
  RTO_MS,
  backupKeyFingerprint,
  planDrillSchedule,
  runRestoreDrill,
  artifactChecksum,
  type RestoreDrillExpectation,
  type RestoreDrillPort,
  type RestoreObservation,
} from './index.ts';
import { makeBackupKey, openArtifact, sealArtifact, syntheticDatabase, keyText } from './test-support.ts';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const MIN = 60_000;
const ID = '0192f500-0000-7000-8000-000000000001';
const ROWS = 100_000;
const ROW_BYTES = 32;

const concat = (chunks: readonly Uint8Array[]) => {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
};

/** A "generated database with 100 000 rows" as bytes: 100 000 rows of 32 bytes. */
async function fixture() {
  const key = makeBackupKey();
  const plain = syntheticDatabase(ROWS * ROW_BYTES, 99);
  const sealed = await sealArtifact({ key, backupId: ID, plain });
  const expectation: RestoreDrillExpectation = {
    backupId: ID,
    kind: 'full',
    keyFingerprint: await backupKeyFingerprint(key),
    sha256: await artifactChecksum(concat(sealed.chunks)),
    plainSha256: await artifactChecksum(plain),
    rowCounts: { platform_backup_record: 3, outbox: ROWS, relay_identity: 1 },
    excludedBlobs: 3,
  };
  return { key, plain, sealed, expectation };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

interface FakeOpts {
  readonly key?: Uint8Array;
  readonly artifact?: readonly Uint8Array[];
  readonly spendMs?: number;
  readonly override?: Partial<RestoreObservation>;
  readonly throwOnRestore?: boolean;
  readonly throwOnDispose?: boolean;
}
/** Adapter stand-in: decrypts with the key it was given, hashes both sides and reports what a restore into a temp dir observed. */
function fakePort(fx: Fixture, clock: FakeClock, opts: FakeOpts = {}) {
  const calls: string[] = [];
  const port: RestoreDrillPort = {
    async restore(backupId) {
      calls.push(`restore:${backupId}`);
      clock.advance(opts.spendMs ?? 42 * MIN);
      if (opts.throwOnRestore) throw new Error('EACCES /var/relay/tmp-verify-secret');
      const key = opts.key ?? fx.key;
      const chunks = opts.artifact ?? fx.sealed.chunks;
      const plain = await openArtifact({ key, backupId, salt: fx.sealed.salt, chunks });
      const base: RestoreObservation = {
        keyFingerprint: await backupKeyFingerprint(key),
        manifestMacValid: true,
        chainLinked: true,
        chunksAuthentic: plain !== undefined,
        artifactSha256: await artifactChecksum(concat(chunks)),
        ...(plain ? { plainSha256: await artifactChecksum(plain) } : {}),
        integrityCheck: 'ok',
        foreignKeyViolations: 0,
        rowCounts: { platform_backup_record: 3, outbox: ROWS, relay_identity: 1 },
        encryptedBlobRowsWithBytes: 0,
        blobsEncSchemaPresent: false,
      };
      return { ...base, ...opts.override };
    },
    async dispose(backupId) {
      calls.push(`dispose:${backupId}`);
      if (opts.throwOnDispose) throw new Error('EBUSY');
    },
  };
  return { port, calls };
}

const run = async (fx: Fixture, opts: FakeOpts = {}, expectation: unknown = fx.expectation) => {
  const clock = createFakeClock('2026-11-04T00:00:00.000Z');
  const { port, calls } = fakePort(fx, clock, opts);
  const result = await runRestoreDrill({ clock, port, expectation });
  return { result, calls, clock };
};
const codeOf = (r: { ok: boolean; error?: { code: string } }) => (r.ok ? 'ok' : r.error?.code);
const param = (r: { ok: boolean; error?: { params: Readonly<Record<string, unknown>> } }, k: string) => (r.ok ? undefined : r.error?.params[k]);

describe('IOX-3 quarterly restore drill with checksum verification', () => {
  it('IOX-3 TEST-PS-120-09.T16 drill of a 100 000-row database: artifact and content sha256 equal, every check passes, temp restore is disposed', async () => {
    const fx = await fixture();
    const { result, calls, clock } = await run(fx);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.checks).toEqual({ keyFingerprint: 'pass', manifest: 'pass', checksum: 'pass', decrypt: 'pass', integrity: 'pass', foreignKeys: 'pass', rowCounts: 'pass', noEncryptedBlobs: 'pass' });
    expect(result.value.backupId).toBe(ID);
    expect(result.value.excludedBlobs).toBe(3);
    expect(result.value.durationMs).toBe(42 * MIN);
    expect(result.value.drillAt).toBe(clock.iso());
    expect(result.value.withinRto).toBe(true);
    expect(result.value.countsAsDrill).toBe(true);
    expect(result.value.cleanup).toBe('ok');
    expect(calls).toEqual([`restore:${ID}`, `dispose:${ID}`]);
    // the report never carries key material or database content
    const dump = JSON.stringify(result.value);
    expect(dump).not.toContain(keyText(fx.key));
    expect(dump).not.toContain(Array.from(fx.key, (b) => b.toString(16).padStart(2, '0')).join(''));
  });

  it('IOX-3 TEST-PS-120-09.T18 a drill that takes longer than the 4 h RTO is recorded but does not count as a passed drill', async () => {
    const fx = await fixture();
    const ok = await run(fx, { spendMs: RTO_MS });
    expect(ok.result.ok && ok.result.value.withinRto).toBe(true);
    const slow = await run(fx, { spendMs: RTO_MS + 1 });
    expect(slow.result.ok).toBe(true);
    if (slow.result.ok) {
      expect(slow.result.value.withinRto).toBe(false);
      expect(slow.result.value.countsAsDrill).toBe(false);
    }
  });

  it('IOX-3 TEST-PS-120-09.T12 one flipped byte in the artifact fails checksum and chunk authentication with PLATFORM_BACKUP_VERIFY_FAILED; record failed, extra snapshot scheduled', async () => {
    const fx = await fixture();
    const flipped = fx.sealed.chunks.map((c, i) => { if (i !== 0) return c; const d = Uint8Array.from(c); d[1000] = (d[1000] ?? 0) ^ 0xff; return d; });
    const { result } = await run(fx, { artifact: flipped });
    expect(codeOf(result)).toBe('PLATFORM_BACKUP_VERIFY_FAILED');
    expect(param(result, 'disposition')).toBe('mark_failed');
    expect(param(result, 'extraSnapshot')).toBe(true);
    const checks = param(result, 'checks') as Record<string, string>;
    expect(checks['checksum']).toBe('fail');
    expect(checks['decrypt']).toBe('fail');
  });

  it('IOX-3 TEST-PS-120-09.T12 a truncated artifact fails the same way', async () => {
    const fx = await fixture();
    const truncated = fx.sealed.chunks.slice(0, -1);
    const { result } = await run(fx, { artifact: truncated });
    expect(codeOf(result)).toBe('PLATFORM_BACKUP_VERIFY_FAILED');
    expect((param(result, 'checks') as Record<string, string>)['checksum']).toBe('fail');
  });

  it('IOX-3 TEST-PS-120-09.T16 equal artifact checksum but different restored content is still a failure (content hash must match)', async () => {
    const fx = await fixture();
    const { result } = await run(fx, { override: { plainSha256: await artifactChecksum(new Uint8Array([1, 2, 3])) } });
    expect(codeOf(result)).toBe('PLATFORM_BACKUP_VERIFY_FAILED');
    expect((param(result, 'checks') as Record<string, string>)['checksum']).toBe('fail');
  });

  it('IOX-3 TEST-PS-120-09.T09 a wrong key leaves the record completed with PLATFORM_BACKUP_DECRYPT_FAILED, raises an alert and takes no extra snapshot', async () => {
    const fx = await fixture();
    const { result } = await run(fx, { key: makeBackupKey() });
    expect(codeOf(result)).toBe('PLATFORM_BACKUP_DECRYPT_FAILED');
    expect(param(result, 'disposition')).toBe('stay_completed');
    expect(param(result, 'alert')).toBe(true);
    expect(param(result, 'extraSnapshot')).toBe(false);
    const checks = param(result, 'checks') as Record<string, string>;
    expect(checks['keyFingerprint']).toBe('fail');
    for (const k of ['manifest', 'checksum', 'decrypt', 'integrity', 'foreignKeys', 'rowCounts', 'noEncryptedBlobs']) expect(checks[k]).toBe('skipped');
  });

  it('IOX-3 TEST-PS-120-09.T22 a manifest whose MAC does not verify or that does not link into the chain is PLATFORM_BACKUP_MANIFEST_INVALID', async () => {
    const fx = await fixture();
    for (const override of [{ manifestMacValid: false }, { chainLinked: false }]) {
      const { result } = await run(fx, { override });
      expect(codeOf(result)).toBe('PLATFORM_BACKUP_MANIFEST_INVALID');
      expect(param(result, 'disposition')).toBe('mark_failed');
    }
  });

  it('IOX-3 TEST-PS-120-09.T02 V05 V06 a failed integrity_check, foreign key violations or row-count drift fail verification', async () => {
    const fx = await fixture();
    const cases: [string, Partial<RestoreObservation>, string][] = [
      ['integrity', { integrityCheck: '*** in database main ***' }, 'integrity'],
      ['foreignKeys', { foreignKeyViolations: 1 }, 'foreignKeys'],
      ['rowCounts', { rowCounts: { platform_backup_record: 3, outbox: ROWS - 1, relay_identity: 1 } }, 'rowCounts'],
      ['missing table', { rowCounts: { platform_backup_record: 3, outbox: ROWS } }, 'rowCounts'],
    ];
    for (const [name, override, check] of cases) {
      const { result } = await run(fx, { override });
      expect(codeOf(result), name).toBe('PLATFORM_BACKUP_VERIFY_FAILED');
      expect((param(result, 'checks') as Record<string, string>)[check], name).toBe('fail');
    }
  });

  it('IOX-3 TEST-PS-120-09.T26 V13 a snapshot that holds encrypted MediaBlob bytes or a blobs_enc schema fails verification', async () => {
    const fx = await fixture();
    for (const override of [{ encryptedBlobRowsWithBytes: 1 }, { blobsEncSchemaPresent: true }]) {
      const { result } = await run(fx, { override });
      expect(codeOf(result)).toBe('PLATFORM_BACKUP_VERIFY_FAILED');
      expect((param(result, 'checks') as Record<string, string>)['noEncryptedBlobs']).toBe('fail');
    }
  });
});

describe('IOX-3 restore drill fails closed', () => {
  it('IOX-3 a restore that throws is a verification failure without leaking the adapter error, and the temp restore is still disposed', async () => {
    const fx = await fixture();
    const { result, calls } = await run(fx, { throwOnRestore: true });
    expect(codeOf(result)).toBe('PLATFORM_BACKUP_VERIFY_FAILED');
    expect(param(result, 'reason')).toBe('restore_failed');
    expect(JSON.stringify(result)).not.toContain('secret');
    expect(calls).toEqual([`restore:${ID}`, `dispose:${ID}`]);
  });

  it('IOX-3 malformed observations (missing or non-hex digests, wrong types, no row counts) never pass', async () => {
    const fx = await fixture();
    const bad: Partial<RestoreObservation>[] = [
      { artifactSha256: 'abc' },
      { artifactSha256: fx.expectation.sha256.toUpperCase() },
      { plainSha256: '' },
      { integrityCheck: undefined as unknown as string },
      { foreignKeyViolations: Number.NaN },
      { rowCounts: {} },
      { chunksAuthentic: 'yes' as unknown as boolean },
    ];
    for (const override of bad) {
      const { result } = await run(fx, { override });
      expect(result.ok, JSON.stringify(override)).toBe(false);
    }
  });

  it('IOX-3 a missing plaintext digest cannot satisfy the content hash comparison', async () => {
    const fx = await fixture();
    const clock = createFakeClock('2026-11-04T00:00:00.000Z');
    const { port } = fakePort(fx, clock);
    const stripped: RestoreDrillPort = { ...port, restore: async (id) => { const { plainSha256: _drop, ...rest } = await port.restore(id); return rest as RestoreObservation; } };
    const result = await runRestoreDrill({ clock, port: stripped, expectation: fx.expectation });
    expect(result.ok).toBe(false);
  });

  it('IOX-3 an expectation that is not an authenticated full-snapshot fact set is refused before any restore happens', async () => {
    const fx = await fixture();
    for (const expectation of [
      { ...fx.expectation, sha256: 'nothex' },
      { ...fx.expectation, plainSha256: undefined },
      { ...fx.expectation, kind: 'wal' },
      { ...fx.expectation, rowCounts: {} },
      { ...fx.expectation, keyFingerprint: 'zz' },
      { ...fx.expectation, key: 'raw-key-material' },
      null,
    ]) {
      const { result, calls } = await run(fx, {}, expectation);
      expect(codeOf(result)).toBe('PLATFORM_BACKUP_VERIFY_FAILED');
      expect(param(result, 'reason')).toBe('expectation_invalid');
      expect(calls).toEqual([]);
    }
  });

  it('IOX-3 a temp directory that cannot be deleted is reported (cleanup failed) so the operator can act; the checks themselves still stand', async () => {
    const fx = await fixture();
    const { result } = await run(fx, { throwOnDispose: true });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.cleanup).toBe('failed');
  });
});

describe('IOX-3 quarterly drill due date', () => {
  const now = Date.parse('2026-11-04T00:00:00.000Z');
  const iso = (ms: number) => new Date(ms).toISOString();

  it('IOX-3 TEST-PS-120-09.T18 the drill is due 13 weeks (91 d) after the last one and overdue, with an alert, after 100 days', () => {
    expect(DRILL_CADENCE_MS).toBe(91 * DAY);
    expect(DRILL_ALERT_AGE_MS).toBe(100 * DAY);
    expect(planDrillSchedule({ nowMs: now, lastDrillAt: iso(now - 90 * DAY) })).toMatchObject({ status: 'ok', alert: false, ageDays: 90, reference: 'last_drill' });
    expect(planDrillSchedule({ nowMs: now, lastDrillAt: iso(now - 91 * DAY) })).toMatchObject({ status: 'due', alert: false, ageDays: 91 });
    expect(planDrillSchedule({ nowMs: now, lastDrillAt: iso(now - 100 * DAY) })).toMatchObject({ status: 'due', alert: false });
    expect(planDrillSchedule({ nowMs: now, lastDrillAt: iso(now - 100 * DAY - 1) })).toMatchObject({ status: 'overdue', alert: true });
    expect(planDrillSchedule({ nowMs: now, lastDrillAt: iso(now - 30 * DAY) }).dueAtMs).toBe(now - 30 * DAY + 91 * DAY);
  });

  it('IOX-3 without a drill the age is measured from the first backup; with neither (or with a garbage or future timestamp) it fails closed', () => {
    expect(planDrillSchedule({ nowMs: now, firstBackupAt: iso(now - 10 * DAY) })).toMatchObject({ status: 'ok', reference: 'first_backup' });
    expect(planDrillSchedule({ nowMs: now, firstBackupAt: iso(now - 120 * DAY) })).toMatchObject({ status: 'overdue', alert: true, reference: 'first_backup' });
    expect(planDrillSchedule({ nowMs: now })).toMatchObject({ status: 'overdue', alert: true, reference: 'none' });
    expect(planDrillSchedule({ nowMs: now, lastDrillAt: 'yesterday' }).status).not.toBe('ok');
    const future = planDrillSchedule({ nowMs: now, lastDrillAt: iso(now + 5 * DAY) });
    expect(future.status).not.toBe('ok');
    // a garbage drill date falls back to the first backup date, not to "fine"
    expect(planDrillSchedule({ nowMs: now, lastDrillAt: 'yesterday', firstBackupAt: iso(now - 200 * DAY) }).status).toBe('overdue');
    expect(planDrillSchedule({ nowMs: Number.NaN, lastDrillAt: iso(now) }).status).toBe('overdue');
  });

  it('IOX-3 a drill that did not count (over RTO or failed) never resets the due date: only the recorded drillAt does', async () => {
    const fx = await fixture();
    const slow = await run(fx, { spendMs: RTO_MS + HOUR });
    expect(slow.result.ok && slow.result.value.countsAsDrill).toBe(false);
    const lastCounted = now - 95 * DAY;
    expect(planDrillSchedule({ nowMs: now, lastDrillAt: iso(lastCounted) }).status).toBe('due');
  });
});
