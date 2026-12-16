import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BlindMatchDeviceResult } from '../qualification/blindmatch-device.ts';

interface StorageEvents { opened: string[]; deleted: string[] }
type ObservedWindow = Window & { storageEvents: StorageEvents; keepAlive: unknown[] };

test('device qualification requires a click, preserves an existing vault and reports only bounded measurements', async ({ page, baseURL }) => {
  const folder = await mkdtemp(join(tmpdir(), 'blindmatch-device-'));
  const buildModule = new URL('../qualification/build-blindmatch-device.mjs', import.meta.url);
  const { buildBlindMatchDevice } = await import(buildModule.href);
  let html: Buffer, script: Buffer;
  try {
    await buildBlindMatchDevice(folder);
    [html, script] = await Promise.all([readFile(join(folder, 'index.html')), readFile(join(folder, 'device.js'))]);
  } finally { await rm(folder, { recursive: true, force: true }); }

  const entry = new URL('/__device__/index.html', baseURL).href;
  const asset = new URL('device.js', entry).href;
  const unexpected: string[] = [];
  await page.route('**/*', route => {
    const url = route.request().url();
    if (url === entry) return route.fulfill({ contentType: 'text/html', body: html });
    if (url === asset) return route.fulfill({ contentType: 'application/javascript', body: script });
    unexpected.push(url);
    return route.abort();
  });
  page.on('websocket', socket => unexpected.push(socket.url()));
  await page.addInitScript(() => {
    const events = { opened: [] as string[], deleted: [] as string[] };
    (window as unknown as ObservedWindow).storageEvents = events;
    const open = indexedDB.open.bind(indexedDB);
    indexedDB.open = (...args) => { events.opened.push(args[0]); return open(...args); };
    const remove = indexedDB.deleteDatabase.bind(indexedDB);
    indexedDB.deleteDatabase = name => {
      const request = remove(name);
      request.addEventListener('success', () => events.deleted.push(name));
      return request;
    };
    // WebKit holds DOM wrappers weakly. `indexedDB`, the replacement methods and the bound originals form a cycle that nothing
    // else references, so a garbage collection can drop the wrapper together with these expando properties and the page then
    // silently calls the native methods (seen on WebKit 27.2: no event is recorded and the collision below never happens).
    // Keep the whole cycle reachable from the window for the life of the page.
    (window as unknown as ObservedWindow).keepAlive = [indexedDB, indexedDB.open, indexedDB.deleteDatabase, open, remove];
  });
  await page.goto(entry);
  const run = page.getByRole('button', { name: 'Run qualification', exact: true });
  const status = page.getByRole('status');
  const output = page.locator('#result');
  await expect(run).toBeEnabled();
  await expect(output).toBeEmpty();
  expect(await page.evaluate(() => (window as unknown as ObservedWindow).storageEvents)).toEqual({ opened: [], deleted: [] });

  // Arrange a genuine name collision exclusively in this synthetic browser context.
  const sentinel = await page.evaluate(async () => {
    const id = crypto.randomUUID();
    const name = 'classrup-vault:blindmatch-qualification-' + id;
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.open(name);
      request.onupgradeneeded = () => request.result.createObjectStore('sentinel').put('preserve', 'marker');
      request.onsuccess = () => { request.result.close(); resolve(); };
      request.onerror = () => reject(request.error);
    });
    Object.defineProperty(crypto, 'randomUUID', { configurable: true, value() {
      Reflect.deleteProperty(crypto, 'randomUUID');
      return id;
    } });
    return name;
  });
  await run.click();
  await expect(status).toContainText('failed');
  await expect(output).toBeEmpty();
  expect(await page.evaluate(() => (window as unknown as ObservedWindow).storageEvents.deleted)).toEqual([]);

  // Queue a competing native database creation immediately before the versioned vault open.
  // With a separate aborted availability probe, this is the gap between checking and claiming.
  await page.evaluate(() => {
    const open = indexedDB.open.bind(indexedDB);
    indexedDB.open = (...args) => {
      if (args[1] !== undefined) {
        indexedDB.open = open;
        const winner = open(...args);
        winner.onupgradeneeded = () => winner.result.createObjectStore('sentinel').put('preserve', 'marker');
        winner.onsuccess = () => winner.result.close();
      }
      return open(...args);
    };
    // Same reason as in the init script: keep the patched wrapper and this hook reachable until it has fired.
    (window as unknown as ObservedWindow).keepAlive.push(indexedDB.open, open);
  });
  await run.click();
  await expect(status).toContainText('failed');
  await expect(run).toBeEnabled();
  const afterCollision = await page.evaluate(() => (window as unknown as ObservedWindow).storageEvents);
  const winners = [...new Set(afterCollision.opened.filter(name => name !== sentinel))];
  expect(winners).toHaveLength(1);
  expect(afterCollision.deleted).toEqual([]);

  await run.click();
  await expect(status).toContainText('Passed', { timeout: 100000 });
  await expect(run).toBeEnabled();
  const report = JSON.parse(await output.innerText()) as BlindMatchDeviceResult & { source: string; bundleSha256: string };
  const sample = { adapterMs: expect.any(Number), sessionMs: expect.any(Number) };
  expect(report).toEqual({ source: expect.stringMatching(/^[0-9a-f]{40}(?: \(working tree modified\))?$/),
    bundleSha256: createHash('sha256').update(script).digest('hex'), listingCount: 128, first: sample,
    warm: Array(5).fill(sample), cancellation: { verifiedCount: 64, settleMs: expect.any(Number), adapterDrainMs: expect.any(Number) },
    reopen: { openMs: expect.any(Number), unlockMs: expect.any(Number) }, retry: sample });
  for (const { adapterMs, sessionMs } of [report.first, ...report.warm, report.retry]) {
    expect(adapterMs).toBeGreaterThanOrEqual(0);
    expect(sessionMs).toBeGreaterThanOrEqual(adapterMs);
  }
  for (const ms of [report.cancellation.settleMs, report.cancellation.adapterDrainMs, report.reopen.openMs, report.reopen.unlockMs]) {
    expect(Number.isFinite(ms)).toBe(true);
    expect(ms).toBeGreaterThanOrEqual(0);
  }

  const { opened, deleted } = await page.evaluate(() => (window as unknown as ObservedWindow).storageEvents);
  const fixtures = [...new Set(opened.filter(name => name !== sentinel && !winners.includes(name)))];
  expect(fixtures).toHaveLength(1);
  expect(deleted).toEqual(fixtures);
  for (const name of [sentinel, ...winners]) {
    const value = await page.evaluate(name => new Promise((resolve, reject) => {
      const open = indexedDB.open(name);
      open.onupgradeneeded = () => open.transaction!.abort();
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        const get = db.transaction('sentinel').objectStore('sentinel').get('marker');
        get.onsuccess = () => { db.close(); resolve(get.result); };
        get.onerror = () => { db.close(); reject(get.error); };
      };
    }), name);
    expect(value).toBe('preserve');
  }
  expect(unexpected).toEqual([]);
});
