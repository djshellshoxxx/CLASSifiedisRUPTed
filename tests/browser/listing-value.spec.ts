import { expect, test, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import type { EditableListing } from '../../apps/pwa/src/listing-editor.ts';

interface EditorFixture {
  start(): Promise<void>;
  holdNext(phase: 'command' | 'refresh'): void;
  paused(): Promise<void>;
  release(): void;
  snapshot(): Promise<EditableListing>;
  close(): Promise<void>;
}
type EditorWindow = Window & { __listingEditorTest: EditorFixture };
let editorBundle = '';

test.beforeAll(async () => {
  // Test-only composition: real editor, native FormData/IndexedDB and the existing
  // listing commands. Only completion receipts are held; production has no hooks.
  const result = await build({ stdin: { contents: `
    import { mountListingEditor } from './apps/pwa/src/listing-editor.ts';
    import { createActionQueue } from './apps/pwa/src/action-queue.ts';
    import { bazaarDefinitions } from './packages/bazaar/src/index.ts';
    import { allowAllAuthz, createBus, createRegistry, createFakeClock, createDeterministicIds } from './packages/kernel/src/index.ts';
    import { openIndexedDbStorage } from './packages/kernel/src/storage/indexeddb.ts';
    const clock = createFakeClock(Date.now());
    const ids = createDeterministicIds({ seed: 20261202, now: () => clock.now() });
    const principal = 'did:key:synthetic-listing-editor';
    const context = { actor: { kind: 'user', id: principal, roles: ['member'] }, tenantId: principal };
    let storage, bus, editor, listingId, heldPhase, waiting, entered, resume, enteredPromise;
    let pending = Promise.resolve();
    const enqueue = createActionQueue();
    async function dispatch(name, input) {
      const result = await bus.dispatch(context, name, input, { idempotencyKey: ids.next() });
      if (!result.ok) throw new Error(result.error.code);
      return result.value.value;
    }
    async function pause(phase) {
      if (phase !== heldPhase) return;
      heldPhase = undefined; entered(); await waiting;
    }
    export function holdNext(phase) {
      heldPhase = phase; waiting = new Promise(resolve => { resume = resolve; });
      enteredPromise = new Promise(resolve => { entered = resolve; });
    }
    export function paused() { return enteredPromise; }
    export function release() { resume(); }
    export async function snapshot() {
      const result = await bus.query(context, 'bazaar.listing.get', { listingId });
      if (!result.ok) throw new Error(result.error.code);
      return result.value.value;
    }
    export async function start() {
      storage = await openIndexedDbStorage({ name: 'listing-editor-browser-regression', clock });
      const neverSign = async () => { throw new Error('Draft editing must not publish'); };
      const registry = createRegistry().add(...bazaarDefinitions({ categoryAllowed: () => true,
        signProjection: neverSign, verifyProjection: neverSign }).all);
      bus = createBus({ registry, storage, clock, ids, authz: allowAllAuthz });
      listingId = ids.next();
      const row = await dispatch('bazaar.listing.create', { listingId, kind: 'giveaway',
        title: 'Original bicycle', description: 'Synthetic local listing for editor acceptance.',
        categoryId: ids.next(), condition: 'good', regionCell: 'c2b2', privateNotes: 'Original private note',
        value: { currency: 'EUR', amount: '900719925474099301' } });
      editor = mountListingEditor({ container: document.getElementById('listing-editor'),
        command: async (name, input) => { const result = await dispatch(name, input); await pause('command'); return result; },
        saved: () => pause('refresh'),
        message: text => { document.getElementById('fixture-status').textContent = text; },
        action(fn) {
          pending = enqueue(async () => {
            const buttons = [...document.querySelectorAll('button')];
            buttons.forEach(button => { button.disabled = true; });
            try { await fn(); } catch (error) { document.getElementById('fixture-error').textContent = error.message; }
            finally { buttons.forEach(button => { button.disabled = false; }); }
          });
          return pending;
        },
      });
      editor.open(row);
    }
    export async function close() { resume?.(); editor.destroy(); await pending; await storage.close(); }
  `, loader: 'ts', resolveDir: fileURLToPath(new URL('../../', import.meta.url)) },
  bundle: true, platform: 'browser', target: 'es2022', format: 'iife', globalName: '__listingEditorTest', write: false,
  footer: { js: "document.documentElement.dataset.listingEditorReady = 'true';" } });
  editorBundle = result.outputFiles[0]!.text;
});

async function openEditorFixture(page: Page) {
  const production = await page.request.get('/'); expect(production.ok()).toBe(true);
  const policy = production.headers()['content-security-policy'];
  expect(policy).toContain("script-src 'self'"); expect(policy).not.toMatch(/'unsafe-(?:eval|inline)'/);
  const html = '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Listing editor acceptance</title>'
    + '<link rel="stylesheet" href="/styles.css"><script defer src="/__listing_editor_test.js"></script></head>'
    + '<body><main><section id="listing-editor"></section><p id="fixture-status" role="status"></p>'
    + '<p id="fixture-error" role="alert"></p></main></body></html>';
  await page.route('**/__listing_editor_test.html', route => route.fulfill({ status: 200,
    headers: { ...production.headers(), 'content-length': String(Buffer.byteLength(html)) }, body: html }));
  await page.route('**/__listing_editor_test.js', route => route.fulfill({ contentType: 'application/javascript', body: editorBundle }));
  const response = await page.goto('/__listing_editor_test.html');
  expect(response?.headers()['content-security-policy']).toBe(policy);
  await expect(page.locator('html')).toHaveAttribute('data-listing-editor-ready', 'true');
  await page.evaluate(() => (window as unknown as EditorWindow).__listingEditorTest.start());
}

for (const phase of ['command', 'refresh'] as const) {
  test(`newer real listing inputs survive a delayed ${phase} and save at the next revision`, async ({ page }) => {
    await openEditorFixture(page);
    try {
      const title = page.getByLabel('Edit title', { exact: true });
      const amount = page.getByLabel('Edit declared value (minor units)', { exact: true });
      const remove = page.getByLabel('Remove declared value', { exact: true });
      const save = page.getByRole('button', { name: 'Save listing changes', exact: true });
      await title.fill('First saved bicycle');
      if (phase === 'command') await remove.check();
      await page.evaluate(phase => (window as unknown as EditorWindow).__listingEditorTest.holdNext(phase), phase);
      await save.click();
      await page.evaluate(() => (window as unknown as EditorWindow).__listingEditorTest.paused());
      const first = await page.evaluate(() => (window as unknown as EditorWindow).__listingEditorTest.snapshot());
      expect(first).toMatchObject({ revision: 2, data: { title: 'First saved bicycle', status: 'draft' } });
      if (phase === 'command') { expect(first.data).not.toHaveProperty('value'); await remove.uncheck(); }
      await title.fill('Newer unsaved bicycle');
      await amount.fill('900719925474099303');
      await page.getByLabel('Private listing notes', { exact: true }).fill('Newer private draft');
      await page.evaluate(() => (window as unknown as EditorWindow).__listingEditorTest.release());
      await expect(page.locator('#fixture-status')).toHaveText('Submitted listing changes saved locally. Newer edits are still unsaved.');
      await expect(page.locator('#listing-editor')).toBeVisible();
      await expect(title).toHaveValue('Newer unsaved bicycle');
      await expect(amount).toHaveValue('900719925474099303');
      await save.click();
      await expect(page.locator('#listing-editor')).toBeHidden();
      expect(await page.evaluate(() => (window as unknown as EditorWindow).__listingEditorTest.snapshot())).toMatchObject({
        revision: 3, data: { title: 'Newer unsaved bicycle', status: 'draft', privateNotes: 'Newer private draft',
          value: { currency: 'EUR', amount: '900719925474099303' } },
      });
      await expect(page.locator('#fixture-error')).toBeEmpty();
    } finally { await page.evaluate(() => (window as unknown as EditorWindow).__listingEditorTest.close()); }
  });
}

test('optional declared value is removed only after an explicit saved edit and stays absent after republication', async ({ page }) => {
  const passphrase = 'correct horse optional value 2026';
  const amount = '900719925474099301';
  await page.goto('/');
  await page.getByLabel('Vault name', { exact: true }).fill('optional-value');
  await page.locator('[name="passphrase"]').fill(passphrase);
  await page.getByRole('button', { name: 'Create a new vault', exact: true }).click();
  await expect(page.locator('#workspace')).toBeVisible();
  await expect(page.locator('#status')).toHaveText(/^Vault unlocked\./);
  const create = page.locator('#listing-form');
  await create.getByLabel('Title', { exact: true }).fill('Optional-value guitar');
  await create.getByLabel('Description', { exact: true }).fill('A giveaway with an optional exact declared value.');
  // The label's text includes option text; the select's accessible name is just "Listing type".
  await create.getByRole('combobox', { name: 'Listing type', exact: true }).selectOption('giveaway');
  await create.getByLabel('Declared value').fill(amount);
  await create.getByRole('button', { name: 'Save local draft', exact: true }).click();
  await expect(page.locator('#listings')).toContainText('Optional-value guitar');
  const firstDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Publish signed file', exact: true }).click();
  const originalPath = await (await firstDownload).path();
  if (!originalPath) throw new Error('Missing original listing');
  const original = JSON.parse(await readFile(originalPath, 'utf8'));
  expect(original.payload.value).toEqual({ amount, currency: 'CAD' });
  const withdrawal = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Unpublish', exact: true }).click();
  await withdrawal;
  await page.getByRole('button', { name: 'Edit listing', exact: true }).click();
  const remove = page.getByLabel('Remove declared value', { exact: true });
  const input = page.getByLabel('Edit declared value (minor units)', { exact: true });
  await expect(remove).not.toBeChecked();
  await input.fill('');
  await page.getByRole('button', { name: 'Save listing changes', exact: true }).click();
  await expect(page.locator('#listing-editor')).toBeVisible();
  expect(await input.evaluate(element => (element as HTMLInputElement).validity.valueMissing)).toBe(true);
  await input.fill(amount);
  await remove.check();
  await expect(input).toBeDisabled();
  await expect(input).toHaveValue(amount);
  await remove.uncheck();
  await expect(input).toBeEnabled();
  await expect(input).toHaveValue(amount);
  await remove.check();
  await page.getByRole('button', { name: 'Cancel editing', exact: true }).click();
  await page.getByRole('button', { name: 'Edit listing', exact: true }).click();
  await expect(remove).not.toBeChecked(); await expect(input).toHaveValue(amount);
  await remove.check();
  await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
  await expect(page.locator('#listing-editor')).toBeEmpty();
  await page.locator('[name="passphrase"]').fill(passphrase);
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await expect(page.locator('#status')).toHaveText(/^Vault unlocked\./);
  await page.getByRole('button', { name: 'Edit listing', exact: true }).click();
  await expect(remove).not.toBeChecked(); await expect(input).toHaveValue(amount);
  await remove.check();
  await page.getByRole('button', { name: 'Save listing changes', exact: true }).click();
  await expect(page.locator('#listing-editor')).toBeHidden();
  await expect(page.locator('#listings > article > p').filter({ hasText: /^unpublished · revision 4 · barter disabled$/ })).toHaveCount(1);
  await expect(page.locator('#listings > article > p').filter({ hasText: 'Declared value:' })).toHaveCount(0);
  const history = page.locator('#listings > article > details').filter({ has: page.getByText('Local revision history', { exact: true }) });
  await history.getByText('Local revision history', { exact: true }).click();
  await history.getByRole('button', { name: 'Load revision history', exact: true }).click();
  await expect(history).toContainText('Material change');
  const nextDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Publish signed file', exact: true }).click();
  const replacementPath = await (await nextDownload).path();
  if (!replacementPath) throw new Error('Missing replacement listing');
  const replacement = JSON.parse(await readFile(replacementPath, 'utf8'));
  expect(replacement.payload.kind).toBe('giveaway');
  expect(replacement.payload).not.toHaveProperty('value');
  expect(replacement.seq).toBe(3);
  expect(original.payload.value.amount).toBe(amount);
  await page.reload();
  await page.locator('[name="vault"]').fill('optional-value');
  await page.locator('[name="passphrase"]').fill(passphrase);
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await expect(page.locator('#status')).toHaveText(/^Vault unlocked\./);
  await expect(page.locator('#listings > article > p').filter({ hasText: /^published · revision 5 · barter disabled$/ })).toHaveCount(1);
  await expect(page.locator('#listings > article > p').filter({ hasText: 'Declared value:' })).toHaveCount(0);
});

test('editing a published listing stays local across reload until explicit Publish changes signs a chained replacement', async ({ page }) => {
  const passphrase = 'correct horse republish changes 2026';
  await page.goto('/');
  await page.getByLabel('Vault name', { exact: true }).fill('republish-changes');
  await page.locator('[name="passphrase"]').fill(passphrase);
  await page.getByRole('button', { name: 'Create a new vault', exact: true }).click();
  await expect(page.locator('#workspace')).toBeVisible();
  await expect(page.locator('#status')).toHaveText(/^Vault unlocked\./);

  const create = page.locator('#listing-form');
  await create.getByLabel('Title', { exact: true }).fill('Original road bike');
  await create.getByLabel('Description', { exact: true }).fill('A clean road bicycle ready for local pickup.');
  await create.getByLabel('Declared value').fill('15000');
  await create.getByRole('button', { name: 'Save local draft', exact: true }).click();
  await expect(page.locator('#listings')).toContainText('Original road bike');

  const firstDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Publish signed file', exact: true }).click();
  const originalPath = await (await firstDownload).path();
  if (!originalPath) throw new Error('Missing initial published file');
  const original = JSON.parse(await readFile(originalPath, 'utf8'));
  expect(original.seq).toBe(1);
  expect(original.payload.title).toBe('Original road bike');
  await expect(page.getByRole('button', { name: 'Publish changes', exact: true })).toHaveCount(0);

  // Edit published listing locally without publishing.
  await page.getByRole('button', { name: 'Edit listing', exact: true }).click();
  await expect(page.locator('#listing-editor-title')).toHaveText('Edit published listing (local changes)');
  await page.getByLabel('Edit title', { exact: true }).fill('Updated gravel bike');
  await page.getByLabel('Edit declared value (minor units)', { exact: true }).fill('17500');
  await page.getByRole('button', { name: 'Save listing changes', exact: true }).click();
  await expect(page.locator('#listing-editor')).toBeHidden();
  await expect(page.locator('#status')).toContainText('Select Publish changes');
  await expect(page.locator('#listings')).toContainText('Unpublished local changes (title, value)');
  await expect(page.getByRole('button', { name: 'Publish changes', exact: true })).toBeVisible();

  // Previously published file remains downloadable and still holds the original title.
  const priorDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download previously published file', exact: true }).click();
  const priorPath = await (await priorDownload).path();
  if (!priorPath) throw new Error('Missing prior published file');
  const prior = JSON.parse(await readFile(priorPath, 'utf8'));
  expect(prior.cid).toBe(original.cid);
  expect(prior.payload.title).toBe('Original road bike');

  // Browser reload preserves unpublished local edits and the Publish changes button.
  await page.reload();
  await page.locator('[name="vault"]').fill('republish-changes');
  await page.locator('[name="passphrase"]').fill(passphrase);
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await expect(page.locator('#status')).toHaveText(/^Vault unlocked\./);
  await expect(page.locator('#listings')).toContainText('Updated gravel bike');
  await expect(page.locator('#listings')).toContainText('Unpublished local changes (title, value)');
  await expect(page.getByRole('button', { name: 'Publish changes', exact: true })).toBeVisible();

  // Explicit Publish changes signs a chained replacement and clears unsent state.
  const repubDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Publish changes', exact: true }).click();
  const repubPath = await (await repubDownload).path();
  if (!repubPath) throw new Error('Missing republished file');
  const republished = JSON.parse(await readFile(repubPath, 'utf8'));
  expect(republished.seq).toBe(2);
  expect(republished.prev).toBe(original.cid);
  expect(republished.payload.title).toBe('Updated gravel bike');
  expect(republished.payload.value).toEqual({ amount: '17500', currency: 'CAD' });
  await expect(page.getByRole('button', { name: 'Publish changes', exact: true })).toHaveCount(0);
  await expect(page.locator('#listings')).not.toContainText('Unpublished local changes');
  await expect(page.getByRole('button', { name: 'Download signed listing again', exact: true })).toBeVisible();
});

