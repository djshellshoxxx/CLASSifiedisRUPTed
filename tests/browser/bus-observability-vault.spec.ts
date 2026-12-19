import { expect, test } from '@playwright/test';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

let bundle = '';
test.beforeAll(async () => {
  const result = await build({ stdin: { contents: `
    import { createBus, createDeterministicIds, createFakeClock, createMetricsRegistry, createRegistry,
      createRoleTableAuthz, defineCommand, defineEvent, defineRepo, ok, z } from './packages/kernel/src/index.ts';
    import { backupCodec, openVault } from './packages/vault/src/index.ts';
    const name = 'native-observability-settlement';
    const passphrase = 'synthetic native settlement passphrase';
    const marker = 'synthetic committed native payload';
    const retryMarker = 'synthetic aborted native payload';
    const command = 'fixture.settlement.write';
    const repo = defineRepo({ type: 'fixture.settlement', schema: z.strictObject({ value: z.string() }), indexes: {} });
    const event = defineEvent('fixture.settlement.written', 1, 'P0', z.strictObject({ recordId: z.string() }));
    const check = (condition, label) => { if (!condition) throw new Error(label); };
    const stable = value => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
    const equal = (a, b, label) => check(stable(a) === stable(b), label);
    async function rawRows() {
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open('classrup-vault:' + name);
        req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error);
      });
      try {
        return await Promise.all(['records', 'outbox', 'idempotency'].map(table => new Promise((resolve, reject) => {
          const req = db.transaction(table).objectStore(table).getAll();
          req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error);
        })));
      } finally { db.close(); }
    }
    export async function run() {
      const clock = createFakeClock();
      const ids = createDeterministicIds({ now: () => clock.now() });
      const firstId = ids.next(), abortId = ids.next(), firstKey = ids.next(), abortKey = ids.next();
      const vaults = [];
      let handled = 0, notified = 0, auditAttempts = 0, metricAttempts = 0, injected = 0;
      const logger = { child: () => logger, debug() {}, warn() {}, dropped: () => 0,
        info() { throw new Error('synthetic completion failure'); }, error() { throw new Error('synthetic diagnostic failure'); } };
      const registry = createRegistry().add(defineCommand({ name: command, module: 'F01.S03.M01', capability: command, idempotent: true,
        input: z.strictObject({ recordId: z.string(), value: z.string() }),
        handler(ctx, input) {
          handled++;
          const saved = ctx.tx.repo(repo).put(input.recordId, { value: input.value }, { expectedRevision: 0 });
          if (!saved.ok) return saved;
          ctx.emit(event, { aggregate: { type: repo.type, id: input.recordId }, revision: 1, payload: { recordId: input.recordId } });
          return ok(input);
        } }));
      const open = async () => {
        const vault = await openVault({ name, indexedDB, clock, codecs: [backupCodec(repo)] });
        vaults.push(vault); return vault;
      };
      function attach(session) {
        const actor = { kind: 'user', id: session.principal, roles: ['member'] }, tenantId = session.principal;
        const metrics = { ...createMetricsRegistry(),
          counter() { return { inc() { metricAttempts++; throw new Error('synthetic counter failure'); } }; },
          histogram() { return { observe() { metricAttempts++; throw new Error('synthetic histogram failure'); } }; } };
        const bus = createBus({ registry, storage: session.storage, clock, ids, logger, metrics,
          authz: createRoleTableAuthz({ [command]: ['member'] }),
          audit: { async record() { auditAttempts++; throw new Error('synthetic audit failure'); } },
          eventSink: { publish() { notified++; throw new Error('synthetic event sink failure'); } } });
        return {
          write: (recordId, value, key) => bus.dispatch({ actor, tenantId }, command, { recordId, value }, { idempotencyKey: key }),
          inspect: () => session.storage.read(tx => ({
            first: tx.records.get(tenantId, repo.type, firstId), aborted: tx.records.get(tenantId, repo.type, abortId),
            events: tx.outbox.pending('fixture.consumer', [event.type], clock.now(), 10),
            firstReceipt: tx.idempotency.lookup({ tenant: tenantId, actor: actor.id, command, key: firstKey }, clock.now()),
            abortedReceipt: tx.idempotency.lookup({ tenant: tenantId, actor: actor.id, command, key: abortKey }, clock.now()),
          })),
        };
      }
      try {
        const session = await (await open()).create(passphrase);
        const first = attach(session);
        const committed = await first.write(firstId, marker, firstKey);
        check(committed.ok && !committed.value.replayed && committed.value.events.length === 1, 'commit outcome');
        const before = await first.inspect();
        check(before.first?.data.value === marker && before.events.length === 1 && before.firstReceipt, 'committed state');
        check(!before.aborted && !before.abortedReceipt, 'initial absence');
        const rawBefore = await rawRows();
        // Abort a real transaction after a native outbox put succeeds, before terminal commit.
        // Scope the one-shot injection to this synthetic vault and restore the browser port.
        const originalPut = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function (...args) {
          const request = originalPut.apply(this, args);
          if (this.name === 'outbox' && this.transaction.db.name === 'classrup-vault:' + name && injected === 0) {
            const tx = this.transaction;
            request.addEventListener('success', () => { injected++; tx.abort(); }, { once: true });
          }
          return request;
        };
        let aborted;
        try { aborted = await first.write(abortId, retryMarker, abortKey); }
        finally { IDBObjectStore.prototype.put = originalPut; }
        check(injected === 1 && !aborted.ok && notified === 1 && handled === 2, 'native abort outcome');
        equal(await rawRows(), rawBefore, 'native abort persisted no partial rows');
        await session.lock();
        let locked = false;
        try { await first.inspect(); } catch { locked = true; }
        check(locked, 'old session locked');
        const reopened = await (await open()).unlock(passphrase);
        check(reopened.principal === session.principal, 'same principal after reopen');
        const after = attach(reopened);
        equal(await after.inspect(), before, 'authenticated state after reopen');
        const replay = await after.write(firstId, marker, firstKey);
        check(replay.ok && replay.value.replayed && replay.value.events.length === 0, 'durable replay');
        equal(replay.value.value, committed.value.value, 'replay response');
        const mismatch = await after.write(firstId, 'different value', firstKey);
        check(!mismatch.ok && mismatch.error.code === 'IDEMPOTENCY_KEY_REUSED', 'key mismatch');
        const retried = await after.write(abortId, retryMarker, abortKey);
        check(retried.ok && !retried.value.replayed && retried.value.events.length === 1, 'aborted key can retry');
        const final = await after.inspect();
        check(final.first?.data.value === marker && final.aborted?.data.value === retryMarker && final.events.length === 2 && final.abortedReceipt, 'retry state');
        check(handled === 3 && notified === 2 && auditAttempts > 0 && metricAttempts > 0, 'faulted ports and replay counts');
        await reopened.lock();
        const raw = await rawRows();
        check(raw[1].length === 2 && raw[2].length === 2, 'native durable counts');
        for (const row of [...raw[1], ...raw[2]]) check(row.format === 'classrup.storage-row/v1' && typeof row.nonce === 'string' && typeof row.ciphertext === 'string', 'encrypted rows');
        const encoded = JSON.stringify(raw);
        for (const value of [marker, retryMarker, firstId, abortId, firstKey, abortKey]) check(!encoded.includes(value), 'no fixture plaintext in durable rows');
        return { injected, handled, notified, secure: isSecureContext, native: indexedDB instanceof IDBFactory };
      } finally { for (const vault of vaults) await vault.close(); }
    }
  `, loader: 'js', resolveDir: fileURLToPath(new URL('../../', import.meta.url)) },
    bundle: true, platform: 'browser', target: 'es2022', format: 'iife', globalName: '__settlementNativeTest', write: false,
    define: { 'import.meta.url': 'document.baseURI' },
    footer: { js: "document.documentElement.dataset.settlementReady = 'true';" },
  });
  bundle = result.outputFiles[0]!.text;
});

test('native encrypted vault preserves settlement and replays after a real IndexedDB abort', async ({ page }) => {
  const production = await page.request.get('/');
  expect(production.ok()).toBe(true);
  const policy = production.headers()['content-security-policy'];
  expect(policy).toContain("script-src 'self'");
  expect(policy).not.toMatch(/'unsafe-(?:eval|inline)'/);
  const html = '<!doctype html><html lang="en"><head><meta charset="utf-8">'
    + '<script defer src="/__settlement_native_test.js"></script></head><body></body></html>';
  await page.route('**/__settlement_native_test.html', route => route.fulfill({ status: 200,
    headers: { ...production.headers(), 'content-length': String(Buffer.byteLength(html)) }, body: html }));
  await page.route('**/__settlement_native_test.js', route => route.fulfill({ contentType: 'application/javascript', body: bundle }));
  const response = await page.goto('/__settlement_native_test.html');
  expect(response?.headers()['content-security-policy']).toBe(policy);
  await expect(page.locator('html')).toHaveAttribute('data-settlement-ready', 'true');
  expect(await page.evaluate(async () => {
    const fixture = (window as unknown as { __settlementNativeTest: { run(): Promise<unknown> } }).__settlementNativeTest;
    return fixture.run();
  })).toEqual({ injected: 1, handled: 3, notified: 2, secure: true, native: true });
});
