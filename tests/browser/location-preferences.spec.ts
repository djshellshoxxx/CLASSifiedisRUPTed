import { expect, test, type Page } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import type { LocationView } from '../../packages/discovery/src/index.ts';

interface LocationFixture {
  start(): Promise<void>;
  failNextRefresh(): void;
  snapshot(): Promise<LocationView>;
  receipts(): readonly unknown[];
  close(): Promise<void>;
}
type LocationWindow = Window & { __locationReceiptTest: LocationFixture };
let bundle = '';

test.beforeAll(async () => {
  // Test-only composition uses native inputs/IndexedDB and the actual commands.
  // Only the next UI read fails; snapshots read committed state independently.
  const result = await build({ stdin: { contents: `
    import { mountLocationPreferences } from './apps/pwa/src/location-preferences.ts';
    import { createActionQueue } from './apps/pwa/src/action-queue.ts';
    import { locationDefinitions } from './packages/discovery/src/index.ts';
    import { allowAllAuthz, createBus, createRegistry, createFakeClock, createDeterministicIds } from './packages/kernel/src/index.ts';
    import { testDid } from './packages/kernel/src/testing/did.ts';
    import { openIndexedDbStorage } from './packages/kernel/src/storage/indexeddb.ts';
    const principal = testDid('synthetic-location-receipt');
    const context = { actor: { kind: 'user', id: principal, roles: ['member'] }, tenantId: principal };
    const clock = createFakeClock(Date.now());
    const ids = createDeterministicIds({ seed: 20261203, now: () => clock.now() });
    const enqueue = createActionQueue();
    const completed = [];
    let storage, bus, controller, rejectNext = false, pending = Promise.resolve();
    async function dispatch(name, input) {
      const result = await bus.dispatch(context, name, input, { idempotencyKey: ids.next() });
      if (!result.ok) throw new Error(result.error.code);
      return result.value.value;
    }
    async function query(name, input) {
      const result = await bus.query(context, name, input);
      if (!result.ok) throw new Error(result.error.code);
      return result.value.value;
    }
    export function failNextRefresh() { rejectNext = true; }
    export function snapshot() { return query('discovery.location.get_own', { includeHomeCell: true }); }
    export function receipts() { return structuredClone(completed); }
    export async function start() {
      storage = await openIndexedDbStorage({ name: 'location-receipt-browser-regression', clock });
      bus = createBus({ registry: createRegistry().add(...locationDefinitions({ localPrincipal: () => principal }).all),
        storage, clock, ids, authz: allowAllAuthz });
      await dispatch('discovery.location.set_home', { cell5: 'u4pru', publicLevel: 'L2', entryMode: 'map_tile', expectedRevision: 0 });
      controller = mountLocationPreferences({ container: document.getElementById('area'),
        command: async (name, input) => { const receipt = await dispatch(name, input); completed.push(receipt); return receipt; },
        query(name, input) {
          if (rejectNext && name === 'discovery.location.get_own') {
            rejectNext = false; return Promise.reject(new Error('Area refresh unavailable'));
          }
          return query(name, input);
        },
        message: text => { document.getElementById('fixture-status').textContent = text; },
        applyToListing: cell => { document.getElementById('listing-copy').textContent = cell; },
        applyToSearch: cell => { document.getElementById('search-copy').textContent = cell; },
        action(fn) {
          pending = enqueue(async () => {
            const buttons = [...document.querySelectorAll('button')].map(button => ({ button, disabled: button.disabled }));
            buttons.forEach(({ button }) => { button.disabled = true; });
            document.getElementById('fixture-error').textContent = '';
            try { await fn(); } catch (error) { document.getElementById('fixture-error').textContent = error.message; }
            finally { buttons.forEach(({ button, disabled }) => { button.disabled = disabled; }); }
          });
          return pending;
        },
      });
      await controller.refresh();
    }
    export async function close() { controller.destroy(); await pending; await storage.close(); }
  `, loader: 'ts', resolveDir: fileURLToPath(new URL('../../', import.meta.url)) },
  bundle: true, platform: 'browser', target: 'es2022', format: 'iife', globalName: '__locationReceiptTest', write: false,
  footer: { js: "document.documentElement.dataset.locationReceiptReady = 'true';" } });
  bundle = result.outputFiles[0]!.text;
});

async function openFixture(page: Page) {
  const production = await page.request.get('/'); expect(production.ok()).toBe(true);
  const policy = production.headers()['content-security-policy'];
  expect(policy).toContain("script-src 'self'"); expect(policy).not.toMatch(/'unsafe-(?:eval|inline)'/);
  const html = '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Location receipt acceptance</title>'
    + '<link rel="stylesheet" href="/styles.css"><script defer src="/__location_receipt_test.js"></script></head>'
    + '<body><main><section id="area"></section><p id="fixture-status" role="status"></p><p id="fixture-error" role="alert"></p>'
    + '<p id="listing-copy"></p><p id="search-copy"></p></main></body></html>';
  await page.route('**/__location_receipt_test.html', route => route.fulfill({ status: 200,
    headers: { ...production.headers(), 'content-length': String(Buffer.byteLength(html)) }, body: html }));
  await page.route('**/__location_receipt_test.js', route => route.fulfill({ contentType: 'application/javascript', body: bundle }));
  const response = await page.goto('/__location_receipt_test.html');
  expect(response?.headers()['content-security-policy']).toBe(policy);
  await expect(page.locator('html')).toHaveAttribute('data-location-receipt-ready', 'true');
  await page.evaluate(() => (window as unknown as LocationWindow).__locationReceiptTest.start());
}

for (const action of ['clear', 'save'] as const) {
  test(`a committed area ${action} remains usable after its refresh fails`, async ({ page }) => {
    await openFixture(page);
    try {
      const home = page.getByLabel('Home area tile (5-character geohash)', { exact: true });
      const level = page.getByLabel('Area visible when you copy it to a new listing', { exact: true });
      const save = page.getByRole('button', { name: 'Save area preferences', exact: true });
      const copyListing = page.getByRole('button', { name: 'Use visible area for new listing', exact: true });
      const copySearch = page.getByRole('button', { name: 'Use saved area for regional search', exact: true });
      await expect(home).toHaveValue('u4pru');
      await page.evaluate(() => (window as unknown as LocationWindow).__locationReceiptTest.failNextRefresh());
      if (action === 'clear') await page.getByRole('button', { name: 'Clear saved area', exact: true }).click();
      else { await home.fill('c2b2q'); await level.selectOption('L1'); await save.click(); }
      await expect(page.locator('#fixture-error')).toHaveText('Area refresh unavailable');
      const committed = await page.evaluate(() => (window as unknown as LocationWindow).__locationReceiptTest.snapshot());
      expect(committed.revision).toBe(2);
      if (action === 'clear') {
        expect(committed.publicLevel).toBe('L0'); expect(committed).not.toHaveProperty('homeCell5');
        expect(committed).not.toHaveProperty('publicCell');
        await expect(home).toHaveValue(''); await expect(level).toHaveValue('L0');
        await expect(copyListing).toBeHidden(); await expect(copySearch).toBeHidden();
      } else {
        expect(committed).toMatchObject({ homeCell5: 'c2b2q', publicLevel: 'L1', publicCell: 'c2b2' });
        await expect(home).toHaveValue('c2b2q'); await expect(level).toHaveValue('L1');
        await copyListing.click(); await expect(page.locator('#listing-copy')).toHaveText('c2b2');
        await copySearch.click(); await expect(page.locator('#search-copy')).toHaveText('c2b2q');
      }
      const next = action === 'clear' ? 'c2b2q' : 'dr5ru';
      await home.fill(next); await level.selectOption('L1');
      await save.click();
      await expect(page.locator('#fixture-status')).toHaveText('Area preferences saved privately. Existing listings are unchanged; use the copy buttons when needed.');
      expect(await page.evaluate(() => (window as unknown as LocationWindow).__locationReceiptTest.snapshot())).toMatchObject({
        homeCell5: next, publicLevel: 'L1', publicCell: next.slice(0, 4), revision: 3,
      });
      const receipts = await page.evaluate(() => (window as unknown as LocationWindow).__locationReceiptTest.receipts());
      expect(receipts).toHaveLength(2);
      for (const receipt of receipts) expect(receipt).not.toHaveProperty('homeCell5');
      await expect(page.locator('#fixture-error')).toBeEmpty();
    } finally { await page.evaluate(() => (window as unknown as LocationWindow).__locationReceiptTest.close()); }
  });
}
