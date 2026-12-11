import { describe, expect, it } from 'vitest';
import { appError, createBus, createFakeClock, createDeterministicIds, createMemoryStorage, createMetricsRegistry,
  createRegistry, createRoleTableAuthz, defineCommand, defineQuery, defineRepo, defineEvent, AppErrorException, err, ok, z, type MetricsRegistry, type Logger, type AuditEntry } from '../../packages/kernel/src/index.ts';

const module = 'F01.S03.M01';
const capability = 'fixture.record.write';
const command = 'fixture.record.write';
const query = 'fixture.record.read';
const repo = defineRepo({ type: 'fixture.record', schema: z.strictObject({ value: z.string() }), indexes: {} });

function fixture(fault: 'counter' | 'histogram' | 'both' | 'none', deny = false, loggerFault = false) {
  const clock = createFakeClock();
  const ids = createDeterministicIds({ now: () => clock.now() });
  const tenantId = ids.next();
  const recordId = ids.next();
  const actor = { kind: 'user' as const, id: ids.next(), roles: [deny ? 'other' : 'member'] };
  const storage = createMemoryStorage();
  const actual = createMetricsRegistry();
  const attempts: string[] = [];
  const logged: { name: string; fields: unknown }[] = [];
  const metrics: MetricsRegistry = {
    ...actual,
    counter(spec) {
      const metric = actual.counter(spec);
      return { inc(labels, value) {
        attempts.push('counter');
        if (fault === 'counter' || fault === 'both') throw new Error('synthetic private metric exception');
        metric.inc(labels, value);
      } };
    },
    histogram(spec) {
      const metric = actual.histogram(spec);
      return { observe(labels, value) {
        attempts.push('histogram');
        if (fault === 'histogram' || fault === 'both') throw new Error('synthetic private metric exception');
        metric.observe(labels, value);
      } };
    },
  };
  const writeLog = (name: string, fields?: unknown) => {
    if (loggerFault) throw new Error('synthetic logger exception');
    logged.push({ name, fields });
  };
  const logger: Logger = { child: () => logger, debug: writeLog, info: writeLog, warn: writeLog, error: writeLog, dropped: () => 0 };
  const registry = createRegistry().add(
    defineCommand({ name: command, module, capability, input: z.strictObject({ reject: z.boolean() }), idempotent: false,
      handler(ctx, input) {
        if (input.reject) return err(appError('CONFLICT_STATE'));
        return ctx.tx.repo(repo).put(recordId, { value: 'committed synthetic value' }, { expectedRevision: 0 });
      } }),
    defineQuery({ name: query, module, capability, input: z.strictObject({}),
      handler(ctx) {
        const row = ctx.tx.repo(repo).get(recordId);
        return row ? ok(row.data) : err(appError('NOT_FOUND'));
      } }),
  );
  const bus = createBus({ registry, storage, clock, ids, logger, metrics, authz: createRoleTableAuthz({ [capability]: ['member'] }) });
  const context = { actor, tenantId };
  return { storage, actual, attempts, logged,
    write: (reject = false) => bus.dispatch(context, command, { reject }),
    read: () => bus.query(context, query, {}),
    row: () => storage.read(tx => tx.records.get(tenantId, repo.type, recordId)),
  };
}

describe('post-settlement observability cannot replace the application outcome', () => {
  for (const fault of ['counter', 'histogram', 'both'] as const) {
    it(`preserves committed record and read result with ${fault} failure`, async () => {
      const f = fixture(fault);
      expect((await f.write()).ok).toBe(true);
      expect((await f.row())?.data).toEqual({ value: 'committed synthetic value' });
      const read = await f.read();
      expect(read.ok && read.value.value).toEqual({ value: 'committed synthetic value' });
      expect(f.attempts).toEqual(['counter', 'histogram', 'counter', 'histogram']);
      expect(f.logged.filter(x => x.name === 'metrics.record_failed')).toHaveLength(2);
      expect(JSON.stringify(f.logged)).not.toContain('synthetic private metric exception');
    });
  }
  it('preserves denial and domain rejection with no stored record', async () => {
    const denied = fixture('counter', true);
    const deny = await denied.write();
    expect(!deny.ok && deny.error.code).toBe('FORBIDDEN');
    expect(await denied.row()).toBeUndefined();
    const rejected = fixture('histogram');
    const reject = await rejected.write(true);
    expect(!reject.ok && reject.error.code).toBe('CONFLICT_STATE');
    expect(await rejected.row()).toBeUndefined();
  });
  it('preserves normal metrics and handles a failed diagnostic logger', async () => {
    const healthy = fixture('none');
    expect((await healthy.write()).ok).toBe(true);
    expect(healthy.actual.value('classrup_command_total', { module, outcome: 'ok', code: 'OK' })).toBe(1);
    expect(healthy.actual.value('classrup_command_duration_ms', { module, outcome: 'ok' })).toBe(1);
    expect(healthy.logged.map(x => x.name)).toEqual(['command.completed']);
    const fault = fixture('both', false, true);
    expect((await fault.write()).ok).toBe(true);
    expect(await fault.row()).toBeDefined();
    expect((await fault.read()).ok).toBe(true);
  });
});

// Exercise the real memory transaction, outbox, and idempotency stores, not just
// a result-returning fixture. Audit recording remains best effort as before.
function settlementFixture(fault: 'audit' | 'sink' | 'both' | 'none', reject: 'deny' | 'result' | 'throw' | 'none' = 'none') {
  const clock = createFakeClock();
  const ids = createDeterministicIds({ now: () => clock.now() });
  const tenantId = ids.next(), recordId = ids.next(), key = ids.next();
  const actor = { kind: 'user' as const, id: ids.next(), roles: [reject === 'deny' ? 'other' : 'member'] };
  const storage = createMemoryStorage();
  const event = defineEvent('fixture.record.written', 1, 'P0', z.strictObject({ recordId: z.string() }));
  const attempts: string[] = [], auditEntries: AuditEntry[] = [];
  let handlers = 0, sinkCalls = 0;
  const logger: Logger = { child: () => logger, debug() {}, info() {}, warn() {}, dropped: () => 0,
    error(name) { attempts.push(name); if (fault !== 'none') throw new Error('synthetic logger failure'); } };
  const registry = createRegistry().add(defineCommand({ name: command, module, capability, idempotent: true,
    input: z.strictObject({ value: z.string() }), handler(ctx, input) {
      handlers++;
      const saved = ctx.tx.repo(repo).put(recordId, { value: input.value }, { expectedRevision: 0 });
      if (!saved.ok) return saved;
      ctx.emit(event, { aggregate: { type: repo.type, id: recordId }, revision: 1, payload: { recordId } });
      if (reject === 'result') return err(appError('CONFLICT_STATE'));
      if (reject === 'throw') throw new AppErrorException(appError('CONFLICT_STATE'));
      return ok({ recordId });
    } }));
  const bus = createBus({ registry, storage, clock, ids, logger,
    authz: createRoleTableAuthz({ [capability]: ['member'] }),
    audit: { async record(entry) { auditEntries.push(entry); if (fault === 'audit' || fault === 'both') throw new Error('synthetic audit failure'); } },
    eventSink: { publish() { sinkCalls++; if (fault === 'sink' || fault === 'both') throw new Error('synthetic event sink failure'); } },
  });
  return { write: (value = 'synthetic record') => bus.dispatch({ actor, tenantId }, command, { value }, { idempotencyKey: key }),
    inspect: () => storage.read(tx => ({ row: tx.records.get(tenantId, repo.type, recordId),
      pending: tx.outbox.pending('fixture.consumer', [event.type], clock.now(), 10),
      idem: tx.idempotency.lookup({ tenant: tenantId, actor: actor.id, command, key }, clock.now()) })),
    close: () => storage.close(), attempts, auditEntries,
    get handlers() { return handlers; }, get sinkCalls() { return sinkCalls; } };
}

describe('secondary post-commit port failures preserve the actual memory transaction', () => {
  for (const fault of ['audit', 'sink', 'both'] as const) {
    it(`preserves committed record, outbox and replay under ${fault} and logger failures`, async () => {
      const f = settlementFixture(fault);
      try {
        const first = await f.write();
        expect(first.ok && first.value.replayed).toBe(false);
        expect(first.ok && first.value.events).toHaveLength(1);
        const stored = await f.inspect();
        expect(stored.row?.data).toEqual({ value: 'synthetic record' });
        expect(stored.pending).toHaveLength(1);
        expect(stored.idem?.response).toEqual(first.ok && first.value.value);
        const replays = await Promise.all(Array.from({ length: 5 }, () => f.write()));
        for (const r of replays) {
          expect(r.ok && r.value.replayed).toBe(true);
          expect(r.ok && r.value.events).toEqual([]);
          expect(r.ok && r.value.value).toEqual(first.ok && first.value.value);
        }
        const mismatch = await f.write('different');
        expect(!mismatch.ok && mismatch.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
        expect(await f.inspect()).toEqual(stored);
        expect(f.handlers).toBe(1);
        expect(f.sinkCalls).toBe(1);
        if (fault !== 'sink') expect(f.attempts).toContain('audit.write_failed');
        if (fault !== 'audit') expect(f.attempts).toContain('event_sink.failed');
      } finally { await f.close(); }
    });
  }
  for (const reject of ['deny', 'result', 'throw'] as const) {
    it(`preserves ${reject} error and absent stored state on audit and logger failure`, async () => {
      const f = settlementFixture('audit', reject);
      try {
        const result = await f.write();
        expect(!result.ok && result.error.code).toBe(reject === 'deny' ? 'FORBIDDEN' : 'CONFLICT_STATE');
        expect(await f.inspect()).toEqual({ row: undefined, pending: [], idem: undefined });
        expect(f.sinkCalls).toBe(0);
        expect(f.auditEntries[0]?.decision).toBe(reject === 'deny' ? 'deny' : 'allow');
      } finally { await f.close(); }
    });
  }
});
