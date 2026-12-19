import { IDBFactory } from 'fake-indexeddb';
import { expect, it } from 'vitest';
import { appError, createBus, createDeterministicIds, createFakeClock, createMetricsRegistry,
  createRegistry, createRoleTableAuthz, defineCommand, defineEvent, defineRepo, err, ok, z,
  type Logger, type MetricsRegistry } from '../../packages/kernel/src/index.ts';
import { backupCodec, openVault, type UnlockedVault, type Vault } from '../../packages/vault/src/index.ts';

const name = 'observability-settlement-reopen';
const passphrase = 'synthetic settlement regression passphrase';
const marker = 'synthetic committed private payload';
const command = 'fixture.settlement.write';
const capability = 'fixture.settlement.write';
const repo = defineRepo({ type: 'fixture.settlement', schema: z.strictObject({ value: z.string() }), indexes: {} });
const event = defineEvent('fixture.settlement.written', 1, 'P0', z.strictObject({ recordId: z.string(), value: z.string() }));

async function durableRows(factory: IDBFactory) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open(`classrup-vault:${name}`);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await Promise.all(['records', 'outbox', 'idempotency'].map(table => new Promise<unknown[]>((resolve, reject) => {
      const request = db.transaction(table).objectStore(table).getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    })));
  } finally { db.close(); }
}

it('preserves committed outcomes and idempotent replay across encrypted vault reopen despite secondary port failures', async () => {
  const indexedDB = new IDBFactory();
  const clock = createFakeClock();
  const ids = createDeterministicIds({ now: () => clock.now() });
  const recordId = ids.next(), rollbackId = ids.next(), key = ids.next(), rollbackKey = ids.next();
  const vaults: Vault[] = [];
  const open = async () => {
    const vault = await openVault({ name, indexedDB, clock, codecs: [backupCodec(repo)] });
    vaults.push(vault);
    return vault;
  };
  let handled = 0, notified = 0, auditAttempts = 0, metricAttempts = 0;
  const logger: Logger = { child: () => logger, debug() {}, warn() {}, dropped: () => 0,
    info() { throw new Error('synthetic completion logger failure'); },
    error() { throw new Error('synthetic diagnostic logger failure'); } };
  const registry = createRegistry().add(defineCommand({ name: command, module: 'F01.S03.M01', capability, idempotent: true,
    input: z.strictObject({ recordId: z.string(), value: z.string(), rollback: z.boolean() }),
    handler(ctx, input) {
      handled++;
      const saved = ctx.tx.repo(repo).put(input.recordId, { value: input.value }, { expectedRevision: 0 });
      if (!saved.ok) return saved;
      ctx.emit(event, { aggregate: { type: repo.type, id: input.recordId }, revision: 1, payload: { recordId: input.recordId, value: input.value } });
      return input.rollback ? err(appError('CONFLICT_STATE')) : ok({ recordId: input.recordId, value: input.value });
    } }));
  function attach(session: UnlockedVault) {
    const metrics: MetricsRegistry = { ...createMetricsRegistry(),
      counter() { return { inc() { metricAttempts++; throw new Error('synthetic counter failure'); } }; },
      histogram() { return { observe() { metricAttempts++; throw new Error('synthetic histogram failure'); } }; } };
    const actor = { kind: 'user' as const, id: session.principal, roles: ['member'] };
    const tenantId = session.principal;
    const bus = createBus({ registry, storage: session.storage, clock, ids, logger, metrics,
      authz: createRoleTableAuthz({ [capability]: ['member'] }),
      audit: { async record() { auditAttempts++; throw new Error('synthetic audit failure'); } },
      eventSink: { publish() { notified++; throw new Error('synthetic event sink failure'); } } });
    return {
      write: (id = recordId, value = marker, rollback = false, idem = key) =>
        bus.dispatch({ actor, tenantId }, command, { recordId: id, value, rollback }, { idempotencyKey: idem }),
      inspect: () => session.storage.read(tx => ({
        row: tx.records.get(tenantId, repo.type, recordId),
        rollbackRow: tx.records.get(tenantId, repo.type, rollbackId),
        outbox: tx.outbox.pending('fixture.consumer', [event.type], clock.now(), 10),
        idem: tx.idempotency.lookup({ tenant: tenantId, actor: actor.id, command, key }, clock.now()),
        rollbackIdem: tx.idempotency.lookup({ tenant: tenantId, actor: actor.id, command, key: rollbackKey }, clock.now()),
      })),
    };
  }
  try {
    const firstVault = await open();
    const firstSession = await firstVault.create(passphrase);
    const first = attach(firstSession);
    const committed = await first.write();
    expect(committed.ok).toBe(true);
    if (!committed.ok) throw new Error('Expected committed result');
    expect(committed.value.replayed).toBe(false);
    expect(committed.value.events).toHaveLength(1);
    const before = await first.inspect();
    expect(before.row?.data).toEqual({ value: marker });
    expect(before.outbox).toHaveLength(1);
    expect(before.idem?.response).toEqual(committed.value.value);
    expect(before.rollbackRow).toBeUndefined();
    expect(before.rollbackIdem).toBeUndefined();
    const failed = await first.write(rollbackId, 'synthetic rollback payload', true, rollbackKey);
    expect(failed).toMatchObject({ ok: false, error: { code: 'CONFLICT_STATE' } });
    expect(await first.inspect()).toEqual(before);
    await firstSession.lock();
    await expect(first.inspect()).rejects.toThrow();
    const [records, outbox, idempotency] = await durableRows(indexedDB);
    expect(records!.length).toBeGreaterThanOrEqual(2);
    expect(outbox).toHaveLength(1);
    expect(idempotency).toHaveLength(1);
    for (const rows of [outbox!, idempotency!]) for (const row of rows) {
      expect(row).toMatchObject({ format: 'classrup.storage-row/v1', nonce: expect.any(String), ciphertext: expect.any(String) });
    }
    const raw = JSON.stringify([records, outbox, idempotency]);
    for (const value of [marker, recordId, rollbackId, key, rollbackKey, 'synthetic rollback payload']) expect(raw).not.toContain(value);

    const reopenedVault = await open();
    const reopened = await reopenedVault.unlock(passphrase);
    expect(reopened.principal).toBe(firstSession.principal);
    const after = attach(reopened);
    expect(await after.inspect()).toEqual(before);
    const replay = await after.write();
    expect(replay.ok).toBe(true);
    if (!replay.ok) throw new Error('Expected successful replay');
    expect(replay.value.replayed).toBe(true);
    expect(replay.value.value).toEqual(committed.value.value);
    expect(replay.value.events).toEqual([]);
    expect(await after.write(recordId, 'different payload')).toMatchObject({ ok: false, error: { code: 'IDEMPOTENCY_KEY_REUSED' } });
    expect(await after.inspect()).toEqual(before);
    expect(handled).toBe(2);
    expect(notified).toBe(1);
    expect(auditAttempts).toBe(4);
    expect(metricAttempts).toBe(8);
    await reopened.lock();
  } finally { for (const vault of vaults) await vault.close(); }
}, 60_000);
