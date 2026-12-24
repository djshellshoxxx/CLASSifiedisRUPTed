import { expect, test, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { gzipSync } from 'node:zlib';
const password = 'correct horse local alpha 2026';
async function create(page: Page, name: string) {
  await page.goto('/');
  await page.locator('[name="vault"]').fill(name);
  await page.locator('[name="passphrase"]').fill(password);
  await page.getByRole('button', { name: 'Create a new vault' }).click();
  await expect(page.locator('#workspace')).toBeVisible();
  await expect(page.locator('#status')).toHaveText(/Vault unlocked/);
  return (await page.locator('#principal').textContent())!;
}
async function unlock(page: Page, name: string) {
  await page.locator('[name="vault"]').fill(name);
  await page.locator('[name="passphrase"]').fill(password);
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await expect(page.locator('#workspace')).toBeVisible();
  await expect(page.locator('#status')).toHaveText(/Vault unlocked/);
}
async function listing(page: Page, title: string, amount = '12500') {
  const form = page.locator('#listing-form');
  await form.getByLabel('Title', { exact: true }).fill(title);
  await form.getByLabel('Description', { exact: true }).fill('A locally persisted item, available for an explicit exchange.');
  await form.getByLabel('Declared value').fill(amount);
  await form.getByLabel('Allow this listing').check();
  await form.getByRole('button', { name: 'Save local draft' }).click();
  await expect(page.locator('#listings').getByRole('heading', { name: title, exact: true })).toBeVisible();
}

test('CTR-OBS-001:OBS-5 initial JavaScript is within 150 KiB gzip and the first unlock works offline after one visit', async ({ page, context }) => {
  const scripts: Promise<Buffer>[] = [];
  page.on('response', response => { if (new URL(response.url()).pathname.endsWith('.js')) scripts.push(response.body()); });
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Create a new vault' })).toBeVisible();
  await page.waitForLoadState('load');
  const initial = (await Promise.all(scripts)).reduce((total, body) => total + gzipSync(body, { level: 9 }).length, 0);
  expect(initial).toBeGreaterThan(0);
  expect(initial).toBeLessThanOrEqual(150 * 1024);
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) await new Promise(resolve => navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true }));
  });
  await context.setOffline(true);
  await page.reload();
  // The vault, domain modules and views were never requested by the page; they now come from the precache.
  await page.locator('[name="vault"]').fill('offline-first');
  await page.locator('[name="passphrase"]').fill(password);
  await page.getByRole('button', { name: 'Create a new vault' }).click();
  await expect(page.locator('#status')).toHaveText(/Vault unlocked/);
  await listing(page, 'Listed while offline');
  await expect(page.locator('#error')).toBeHidden();
});

test('backup coverage explains excluded data and clears private counts on lock', async ({ page }) => {
  await create(page, 'coverage');
  await listing(page, 'Counted private listing');
  await page.getByRole('button', { name: 'Check backup coverage', exact: true }).click();
  await expect(page.locator('#backup-coverage')).toHaveText(/At last check: [1-9]\d* saved records? across [1-9]\d* supported categor(?:y|ies)\./);
  await expect(page.locator('#backup-coverage')).toContainText('Attachment check: 0 held references, 0 missing stored blobs, 0 present but excluded stored blobs, and 0 holder rows.');
  await expect(page.locator('#backup-coverage')).toContainText('Attachment bytes and references are excluded from v1 backups.');
  await expect(page.locator('#backup-coverage')).toContainText('Holder labels are not authenticated and unheld blobs are not inventoried.');
  const checked = await page.locator('#backup-coverage').textContent();
  expect(checked).not.toContain('Counted private listing');
  await expect(page.getByText(/Attachments, pending deliveries, temporary coordination locks/)).toBeVisible();
  await page.locator('#backup-password').fill(password);
  await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
  await expect(page.locator('#backup-coverage')).toBeEmpty();
  await expect(page.locator('#backup-password')).toHaveValue('');
  await unlock(page, 'coverage');
  await expect(page.locator('#backup-coverage')).toBeEmpty();
  await page.getByRole('button', { name: 'Check backup coverage', exact: true }).click();
  await expect(page.locator('#backup-coverage')).toHaveText(checked!);
});

test('idle vault lock clears private views and preserves saved listings', async ({ page }) => {
  await page.clock.install();
  await create(page, 'idle-lock');
  await listing(page, 'Saved before idle lock');
  await page.getByLabel('Title', { exact: true }).fill('Private unsaved draft');
  await page.getByLabel('Lock after inactivity').selectOption('1');
  await page.clock.fastForward(60_001);
  await expect(page.locator('#workspace')).toBeHidden();
  await expect(page.locator('#status')).toContainText('locked after inactivity');
  await expect(page.locator('#principal')).toBeEmpty();
  await expect(page.locator('#listings')).toBeEmpty();
  await unlock(page, 'idle-lock');
  await expect(page.locator('#listings')).toContainText('Saved before idle lock');
  await expect(page.getByLabel('Title', { exact: true })).toHaveValue('');
  await expect(page.getByLabel('Lock after inactivity')).toHaveValue('15');
});

test('owner closes a listing and can download its verified withdrawal after reopening', async ({ page }) => {
  await create(page, 'closure');
  await listing(page, 'Finished guitar');
  const publication = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Publish signed file', exact: true }).click();
  await publication;
  await page.getByText('Close this listing', { exact: true }).click();
  await page.getByLabel('Closure reason').selectOption('sold');
  await page.getByLabel('I confirm this listing is finished.').check();
  const withdrawal = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Confirm closure', exact: true }).click();
  const first = await withdrawal;
  const firstPath = await first.path();
  if (!firstPath) throw new Error('Withdrawal download is missing');
  const signed = await readFile(firstPath, 'utf8');
  await expect(page.locator('#listings')).toContainText('closed');
  await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
  await unlock(page, 'closure');
  const again = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download signed withdrawal', exact: true }).click();
  const secondPath = await (await again).path();
  if (!secondPath) throw new Error('Re-downloaded withdrawal is missing');
  expect(await readFile(secondPath, 'utf8')).toBe(signed);
});

test('unlock performs local expiry and later archive without automatically exporting', async ({ page }) => {
  await page.clock.install();
  await create(page, 'lifecycle-sweep');
  await listing(page, 'Aging listing');
  const publication = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Publish signed file', exact: true }).click();
  await publication;
  await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
  const downloads: string[] = [];
  page.on('download', file => downloads.push(file.suggestedFilename()));
  // The vault is closed: move wall time without a month-long timer tick.
  await page.clock.setSystemTime(await page.evaluate(() => Date.now() + 31 * 86_400_000));
  await unlock(page, 'lifecycle-sweep');
  await expect(page.locator('#listings')).toContainText('expired');
  await expect(page.locator('#listing-maintenance-status')).toContainText('1 expired');
  await expect(page.getByRole('button', { name: 'Download signed withdrawal', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
  await page.clock.setSystemTime(await page.evaluate(() => Date.now() + 30 * 86_400_000));
  await unlock(page, 'lifecycle-sweep');
  await expect(page.locator('#listings')).toContainText('archived');
  await expect(page.getByRole('button', { name: 'Restore listing', exact: true })).toBeVisible();
  expect(downloads).toEqual([]);
});

test('local listing contents and identifiers stay encrypted on disk across lock and unlock', async ({ page }) => {
  const principal = await create(page, 'encrypted-disk');
  const title = 'Private disk encryption canary';
  await listing(page, title);
  const persisted = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('classrup-vault:encrypted-disk');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      const entries = await Promise.all(Array.from(db.objectStoreNames).map(async table => {
        const store = db.transaction(table).objectStore(table);
        const keys = store.getAllKeys();
        const values = store.getAll();
        return await new Promise<unknown>((resolve, reject) => {
          values.onsuccess = () => resolve({ table, keys: keys.result, values: values.result });
          values.onerror = () => reject(values.error);
        });
      }));
      return JSON.stringify(entries);
    } finally { db.close(); }
  });
  expect(persisted).toContain('classrup.storage-row/v1');
  expect(persisted).not.toContain(title);
  expect(persisted).not.toContain(principal);
  await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
  await unlock(page, 'encrypted-disk');
  await expect(page.locator('#listings')).toContainText(title);
});

test('real persisted identity/listing and isolated peer signed-file exchange', async ({ browser, page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const alice = await create(page, 'alice');
  // This minor-unit amount would lose a cent if converted to a JavaScript number.
  const amount = '900719925474099301';
  const display = /Declared value: CAD\s*9,007,199,254,740,993\.01/;
  await listing(page, '<img src=x onerror=alert(1)> Guitar', amount);
  await expect(page.locator('#listings')).toContainText(display, { timeout: 4000 });
  const published = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Publish signed file' }).click();
  const download = await published;
  const downloadedPath = await download.path();
  if (!downloadedPath) throw new Error('Signed-file download has no readable path');
  const signed = await readFile(downloadedPath, 'utf8');
  await expect(page.locator('#listings')).toContainText('published');
  expect(await page.locator('#listings img').count()).toBe(0);
  await page.reload();
  await expect(page.locator('#access')).toBeVisible();
  await unlock(page, 'alice');
  expect(await page.locator('#principal').textContent()).toBe(alice);
  await expect(page.locator('#listings')).toContainText('Guitar');

  const peerContext = await browser.newContext({ baseURL: new URL(page.url()).origin });
  try {
    const peer = await peerContext.newPage();
    const bob = await create(peer, 'bob');
    expect(bob).not.toBe(alice);
    await expect(peer.locator('#listings')).toContainText('No listings yet');
    await peer.locator('#peer-file').setInputFiles({ name: 'alice-listing.json', mimeType: 'application/json', buffer: Buffer.from(signed) });
    await expect(peer.locator('#peers')).toContainText('Guitar');
    await expect(peer.locator('#peers')).toContainText(display);
    await expect(peer.locator('#status')).toContainText('verified and retained');
    await expect(peer.locator('#peer-search-status')).toHaveText('1 matching retained peer listing.');
    // Draft choices do not change results until applied; reset restores the complete retained view.
    await peer.getByLabel('Filter listing type').selectOption('wanted');
    await expect(peer.locator('#peers article')).toHaveCount(1);
    await peer.getByRole('button', { name: 'Apply search', exact: true }).click();
    await expect(peer.locator('#peer-search-status')).toHaveText('0 matching retained peer listings.');
    await peer.getByRole('button', { name: 'Reset search', exact: true }).click();
    await expect(peer.locator('#peers article')).toHaveCount(1);
    await peer.getByLabel('Filter condition').selectOption('good');
    await peer.getByLabel('Search coarse area').fill('c2b2');
    await peer.getByLabel('Approximate radius').selectOption('5');
    await peer.getByLabel('Peer listing order').selectOption('ranked');
    await peer.getByRole('button', { name: 'Apply search', exact: true }).click();
    await expect(peer.locator('#peers article')).toHaveCount(1);
    await peer.getByLabel('Search coarse area').fill('');
    await peer.getByRole('button', { name: 'Apply search', exact: true }).click();
    await expect(peer.locator('#error')).toContainText('Enter a coarse area');
    await expect(peer.locator('#peers article')).toHaveCount(1);
    await peer.getByRole('button', { name: 'Reset search', exact: true }).click();

    // Repeat the exact same upload; the file input must reset and processing must stay idempotent.
    await peer.locator('#peer-file').setInputFiles({ name: 'alice-listing.json', mimeType: 'application/json', buffer: Buffer.from(signed) });
    await expect(peer.locator('#peers article')).toHaveCount(1);
    const tampered = JSON.parse(signed) as { payload: { title: string } };
    tampered.payload.title = 'Attacker replacement';
    await peer.locator('#peer-file').setInputFiles({ name: 'tampered.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(tampered)) });
    await expect(peer.locator('#error')).toBeVisible();
    await expect(peer.locator('#peers')).not.toContainText('Attacker replacement');
    await peer.reload();
    await unlock(peer, 'bob');
    await expect(peer.locator('#peers')).toContainText('Guitar');
    await peer.waitForFunction(() => navigator.serviceWorker.controller !== null);
    await peerContext.setOffline(true);
    await expect(peer.locator('#network')).toContainText('Offline');
    await listing(peer, 'Offline table');
    await expect(peer.locator('#listings')).toContainText('Offline table');
    await peer.reload();
    await unlock(peer, 'bob');
    await expect(peer.locator('#network')).toContainText('Offline');
    await peerContext.setOffline(false);
    await expect(peer.locator('#listings')).toContainText('Offline table');
  } finally { await peerContext.close(); }
  expect(errors).toEqual([]);
});

test('wrong passphrase fails without destroying saved records; lock clears private form text', async ({ page }) => {
  await create(page, 'local');
  await listing(page, 'Retained chair');
  await page.getByLabel('Title', { exact: true }).fill('Unsubmitted private text');
  await page.getByLabel('Search retained listings').fill('Private search draft');
  await page.getByLabel('Search coarse area').fill('u4pru');
  await page.getByLabel('Approximate radius').selectOption('10');
  await page.getByLabel('Filter listing type').selectOption('wanted');
  await page.getByLabel('Filter condition').selectOption('fair');
  await page.getByLabel('Peer listing order').selectOption('ranked');
  await page.getByRole('button', { name: 'Apply search', exact: true }).click();

  await page.getByRole('button', { name: 'Lock vault' }).click();
  await expect(page.locator('#workspace')).toBeHidden();
  await expect(page.getByLabel('Title', { exact: true })).toHaveValue('');
  await expect(page.getByLabel('Search retained listings')).toHaveValue('');
  await expect(page.getByLabel('Search coarse area')).toHaveValue('');
  await expect(page.getByLabel('Approximate radius')).toHaveValue('');
  await expect(page.getByLabel('Filter listing type')).toHaveValue('');
  await expect(page.getByLabel('Filter condition')).toHaveValue('');
  await expect(page.getByLabel('Peer listing order')).toHaveValue('retained');
  await expect(page.locator('#peer-search-status')).toHaveText('');

  await page.locator('[name="passphrase"]').fill('incorrect passphrase here');
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await expect(page.locator('#error')).toContainText(/Incorrect passphrase|damaged/);
  await expect(page.locator('[name="passphrase"]')).toHaveValue('');
  await expect(page.locator('#workspace')).toBeHidden();
  await unlock(page, 'local');
  await expect(page.locator('#listings')).toContainText('Retained chair');
});

test('local notification preferences survive reload, backup and lock without external delivery', async ({ page, context }) => {
  await create(page, 'inbox');
  await expect(page.locator('#notification-count')).toHaveText('0 unread notifications.');
  await expect(page.getByLabel('Security notifications (always enabled)')).toBeChecked();
  await expect(page.getByLabel('Security notifications (always enabled)')).toBeDisabled();
  await page.getByLabel('Barter updates', { exact: true }).uncheck();
  await page.getByRole('button', { name: 'Save notification preferences' }).click();
  await expect(page.locator('#status')).toHaveText('Local notification preferences saved.');
  await expect(page.getByLabel('Barter updates', { exact: true })).not.toBeChecked();
  await page.reload(); await unlock(page, 'inbox');
  await expect(page.getByLabel('Barter updates', { exact: true })).not.toBeChecked();
  await page.locator('#backup-password').fill(password);
  const pending = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download encrypted backup' }).click();
  const path = await (await pending).path();
  if (!path) throw new Error('Missing backup download');
  const backup = await readFile(path);
  await page.getByRole('button', { name: 'Lock vault' }).click();
  await expect(page.locator('#notifications')).toBeEmpty();
  await page.locator('#access details summary').click();
  await page.locator('[name="restore-name"]').fill('restored-inbox');
  await page.locator('[name="restore-password"]').fill(password);
  await page.locator('#restore-file').setInputFiles({ name: 'backup.json', mimeType: 'application/json', buffer: backup });
  await page.getByRole('button', { name: 'Restore backup', exact: true }).click();
  await expect(page.locator('#status')).toContainText('Backup restored');
  await expect(page.getByLabel('Barter updates', { exact: true })).not.toBeChecked();
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  await context.setOffline(true);
  await page.getByLabel('Barter updates', { exact: true }).check();
  await page.getByRole('button', { name: 'Save notification preferences' }).click();
  await expect(page.locator('#status')).toHaveText('Local notification preferences saved.');
  await expect(page.locator('#notification-delivery-status')).toBeEmpty();

  // Exercise the confirmed reset against a saved, non-default preference while offline.
  await page.getByLabel('Barter updates', { exact: true }).uncheck();
  await page.getByRole('button', { name: 'Save notification preferences' }).click();
  await expect(page.locator('#status')).toHaveText('Local notification preferences saved.');
  await expect(page.getByLabel('Barter updates', { exact: true })).not.toBeChecked();
  const reset = page.getByRole('button', { name: 'Reset notification preferences to defaults', exact: true });
  await reset.click();
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByLabel('Barter updates', { exact: true })).not.toBeChecked();
  await reset.click();
  await page.getByRole('button', { name: 'Reset preferences', exact: true }).click();
  await expect(page.locator('#status')).toHaveText('Local notification preferences reset.');
  await expect(page.getByLabel('Barter updates', { exact: true })).toBeChecked();
  await expect(page.getByLabel('Security notifications (always enabled)')).toBeChecked();
  await expect(page.getByLabel('Security notifications (always enabled)')).toBeDisabled();
  await expect(page.locator('#notification-delivery-status')).toBeEmpty();
  await context.setOffline(false);
  await page.reload(); await unlock(page, 'restored-inbox');
  await expect(page.getByLabel('Barter updates', { exact: true })).toBeChecked();
  await expect(page.getByLabel('Security notifications (always enabled)')).toBeDisabled();
});

test('listing edits preserve exact amounts, publish public fields, and clear drafts on lock', async ({ page }) => {
  await create(page, 'editor');
  await listing(page, 'Original guitar', '900719925474099301');
  await page.getByRole('button', { name: 'Edit listing', exact: true }).click();
  await page.getByLabel('Edit title', { exact: true }).fill('Cancelled change');
  await page.getByRole('button', { name: 'Cancel editing', exact: true }).click();
  await expect(page.locator('#listings')).toContainText('Original guitar');
  await page.getByRole('button', { name: 'Edit listing', exact: true }).click();
  await page.getByLabel('Edit title', { exact: true }).fill('Edited guitar');
  await page.getByLabel('Edit condition', { exact: true }).selectOption('fair');
  await page.getByLabel('Edit declared value (minor units)', { exact: true }).fill('900719925474099302');
  await page.getByLabel('Private listing notes', { exact: true }).fill('Private seller detail');
  await page.getByRole('button', { name: 'Save listing changes', exact: true }).click();
  await expect(page.locator('#listing-editor')).toBeHidden();
  await expect(page.locator('#listings')).toContainText('Edited guitar');
  await expect(page.locator('#listings')).toContainText(/CAD\s*9,007,199,254,740,993\.02/);
  const pending = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Publish signed file', exact: true }).click();
  const path = await (await pending).path();
  if (!path) throw new Error('Missing signed listing');
  const signed = await readFile(path, 'utf8');
  expect(signed).toContain('Edited guitar');
  expect(signed).toContain('900719925474099302');
  expect(JSON.parse(signed).payload.condition).toBe('fair');
  expect(signed).not.toContain('Private seller detail');
  await expect(page.getByRole('button', { name: 'Edit listing', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Publish changes', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Unpublish', exact: true }).click();
  await page.getByRole('button', { name: 'Edit listing', exact: true }).click();
  await expect(page.getByLabel('Private listing notes', { exact: true })).toHaveValue('Private seller detail');
  await page.getByLabel('Edit title', { exact: true }).fill('Revised guitar');
  await page.getByLabel('Edit condition', { exact: true }).selectOption('good');
  await page.getByRole('button', { name: 'Save listing changes', exact: true }).click();
  // Saving refreshes and replaces listing cards before closing the editor. Do not
  // open revision history on the stale card while that refresh is in flight.
  await expect(page.locator('#listing-editor')).toBeHidden();
  await expect(page.locator('#listings').getByRole('heading', { name: 'Revised guitar', exact: true })).toBeVisible();
  const history = page.locator('#listings > article > details').filter({ has: page.getByText('Local revision history', { exact: true }) });
  await history.getByText('Local revision history', { exact: true }).click();
  await history.getByRole('button', { name: 'Load revision history', exact: true }).click();
  await expect(history.getByRole('status')).toHaveText('2 local revision snapshots loaded.');
  await expect(history).toContainText('Material change');
  await expect(history).toContainText('Saved locally; not published');
  await expect(history).toContainText('Published locally');
  await expect(history).not.toContainText('Private seller detail');
  await page.getByRole('button', { name: 'Edit listing', exact: true }).click();
  await page.getByLabel('Edit title', { exact: true }).fill('Unsubmitted edit');
  await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
  await expect(page.locator('#listing-editor')).toBeEmpty();
  await page.reload(); await unlock(page, 'editor');
  await expect(page.locator('#listings')).toContainText('Revised guitar');
  await expect(page.locator('#listings')).not.toContainText('Unsubmitted edit');
});

test('encrypted backup restores listings, identity and private coarse area into a new empty vault', async ({ page }) => {
  const principal = await create(page, 'source');
  const home = page.getByLabel('Home area tile (5-character geohash)', { exact: true });
  const visibility = page.getByLabel('Area visible when you copy it to a new listing', { exact: true });
  await home.fill('u4pru');
  await visibility.selectOption('L1');
  await page.getByRole('button', { name: 'Save area preferences', exact: true }).click();
  await expect(page.locator('#status')).toContainText('Area preferences saved privately');
  const listingArea = page.locator('#listing-form [name="region"]');
  await expect(listingArea).toHaveValue('c2b2');
  await page.getByRole('button', { name: 'Use visible area for new listing', exact: true }).click();
  await expect(listingArea).toHaveValue('u4pr');
  await page.getByRole('button', { name: 'Use saved area for regional search', exact: true }).click();
  await expect(page.locator('#search-area')).toHaveValue('u4pru');
  await visibility.selectOption('L0');
  await page.getByRole('button', { name: 'Save area preferences', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Use visible area for new listing', exact: true })).toBeHidden();
  await listing(page, 'Backup-only lamp');
  await page.locator('#backup-password').fill(password);
  const pending = page.waitForEvent('download', { timeout: 20000 });
  await page.getByRole('button', { name: 'Download encrypted backup' }).click();
  const path = await (await pending).path();
  if (!path) throw new Error('Backup download has no path');
  const backup = await readFile(path);
  expect(backup.toString()).not.toContain('Backup-only lamp');
  expect(backup.toString()).not.toContain('"homeCell5"');
  expect(backup.toString()).not.toContain(password);
  await expect(page.locator('#backup-password')).toHaveValue('');
  await page.getByRole('button', { name: 'Lock vault' }).click();
  await expect(page.locator('#location-preferences')).toBeEmpty();
  await page.locator('#access details summary').click();
  await page.locator('[name="restore-name"]').fill('restored');
  await page.locator('[name="restore-password"]').fill(password);
  await page.locator('#restore-file').setInputFiles({ name: 'backup.json', mimeType: 'application/json', buffer: backup });
  await page.getByRole('button', { name: 'Restore backup', exact: true }).click();
  await expect(page.locator('#workspace')).toBeVisible();
  await expect(page.locator('#status')).toContainText('Backup restored');
  expect(await page.locator('#principal').textContent()).toBe(principal);
  await expect(page.locator('#listings')).toContainText('Backup-only lamp');
  await expect(home).toHaveValue('u4pru');
  await expect(visibility).toHaveValue('L0');
  await expect(page.getByRole('button', { name: 'Use visible area for new listing', exact: true })).toBeHidden();
  await page.reload();
  await unlock(page, 'restored');
  await expect(page.locator('#listings')).toContainText('Backup-only lamp');
  await expect(home).toHaveValue('u4pru');
  await page.getByRole('button', { name: 'Clear saved area', exact: true }).click();
  await expect(home).toHaveValue('');
  await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
  await unlock(page, 'restored');
  await expect(home).toHaveValue('');
});

test('archive signs a withdrawal, survives encrypted backup and restores unpublished', async ({ page }) => {
  await create(page, 'archive-source');
  await listing(page, 'Restorable canoe');
  await downloadedAction(page, 'Publish signed file');
  const archiving = page.waitForEvent('download', { timeout: 20000 });
  await page.getByRole('button', { name: 'Archive', exact: true }).click();
  await page.getByRole('button', { name: 'Archive listing', exact: true }).click();
  const withdrawal = JSON.parse((await readFile((await (await archiving).path())!)).toString());
  expect(withdrawal.type).toBe('classrup.alpha.tombstone/v1');
  await expect(page.locator('#listings')).toContainText('archived');
  await expect(page.getByRole('button', { name: 'Publish signed file', exact: true })).toHaveCount(0);
  await page.locator('#backup-password').fill(password);
  const pending = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download encrypted backup' }).click();
  const path = await (await pending).path();
  if (!path) throw new Error('Backup unavailable');
  const backup = await readFile(path);
  expect(backup.toString()).not.toContain('Restorable canoe');
  await page.getByRole('button', { name: 'Lock vault' }).click();
  await page.locator('#access details summary').click();
  await page.locator('[name="restore-name"]').fill('archive-restored');
  await page.locator('[name="restore-password"]').fill(password);
  await page.locator('#restore-file').setInputFiles({ name: 'backup.json', mimeType: 'application/json', buffer: backup });
  await page.getByRole('button', { name: 'Restore backup', exact: true }).click();
  await expect(page.locator('#status')).toContainText('Backup restored');
  await page.getByRole('button', { name: 'Restore listing', exact: true }).click();
  await expect(page.locator('#listings')).toContainText('unpublished');
  await expect(page.getByRole('button', { name: 'Publish signed file', exact: true })).toBeVisible();
  await page.reload(); await unlock(page, 'archive-restored');
  await expect(page.locator('#listings')).toContainText('unpublished');
  const republished = JSON.parse((await downloadedAction(page, 'Publish signed file')).toString());
  expect(republished.seq).toBe(3); expect(republished.prev).toBe(withdrawal.cid);
});

test('owner listing pages expose records beyond 50 and reset after locking', async ({ page }) => {
  await create(page, 'listing-pages');
  for (let index = 0; index < 51; index++) {
    await listing(page, `Archived page item ${index}`);
    const newest = page.locator('#listings > article').first();
    await newest.getByRole('button', { name: 'Archive', exact: true }).click();
    await page.getByRole('button', { name: 'Archive listing', exact: true }).click();
    await expect(page.locator('#status')).toContainText('Archived locally');
  }
  await expect(page.locator('#listings > article')).toHaveCount(50);
  await page.getByRole('button', { name: 'Next listings', exact: true }).click();
  await expect(page.locator('#listings > article')).toHaveCount(1);
  await expect(page.locator('#listings')).toContainText('Archived page item 0');
  await expect(page.locator('#listings')).not.toContainText('Archived page item 50');
  await page.getByRole('button', { name: 'Previous listings', exact: true }).click();
  await expect(page.locator('#listings > article')).toHaveCount(50);
  await expect(page.locator('#listings')).toContainText('Archived page item 50');
  await page.getByRole('button', { name: 'Next listings', exact: true }).click();
  await expect(page.locator('#listings > article')).toHaveCount(1);
  await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
  await unlock(page, 'listing-pages');
  await expect(page.locator('#listings > article')).toHaveCount(50);
  await expect(page.getByRole('button', { name: 'Previous listings', exact: true })).toHaveCount(0);
});

test('concurrent tabs cannot both acquire a vault writer', async ({ page, context }) => {
  await create(page, 'shared');
  const second = await context.newPage();
  await second.goto('/');
  await second.locator('[name="vault"]').fill('shared');
  await second.locator('[name="passphrase"]').fill(password);
  await second.getByRole('button', { name: 'Unlock', exact: true }).click();
  await expect(second.locator('#error')).toBeVisible();
  await expect(second.locator('#workspace')).toBeHidden();
  await expect(second.locator('[name="passphrase"]')).toHaveValue('');
  await second.locator('#access details summary').click();
  await second.locator('[name="restore-name"]').fill('shared');
  await second.locator('[name="restore-password"]').fill(password);
  await second.locator('#restore-file').setInputFiles({ name: 'unused-backup.json', mimeType: 'application/json', buffer: Buffer.from('{}') });
  await second.getByRole('button', { name: 'Restore backup', exact: true }).click();
  await expect(second.locator('#error')).toBeVisible();
  await expect(second.locator('[name="restore-password"]')).toHaveValue('');
  await expect(second.locator('#restore-file')).toHaveValue('');
  await listing(page, 'First writer remains valid');
  await page.getByRole('button', { name: 'Lock vault' }).click();
  await unlock(second, 'shared');
  await expect(second.locator('#listings')).toContainText('First writer remains valid');
});

test('rapid duplicate vault submissions preserve the first active session', async ({ page }) => {
  await page.goto('/');
  await page.locator('[name="vault"]').fill('duplicate');
  await page.locator('[name="passphrase"]').fill(password);
  await page.locator('#unlock-form').evaluate(formNode => {
    const form = formNode as HTMLFormElement;
    const submitter = form.querySelector<HTMLButtonElement>('button[value="create"]')!;
    form.requestSubmit(submitter); form.requestSubmit(submitter);
  });
  await expect(page.locator('#workspace')).toBeVisible();
  await expect(page.locator('#error')).toHaveText('Lock the current vault before opening another one.');
  await expect(page.locator('[name="passphrase"]')).toHaveValue('');
  await listing(page, 'Duplicate submission kept this vault');
  await expect(page.locator('#error')).toBeHidden();
  await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
  await unlock(page, 'duplicate');
  await expect(page.locator('#listings')).toContainText('Duplicate submission kept this vault');
});

for (const viewport of [{ width: 390, height: 844 }, { width: 1280, height: 800 }]) {
test(`layout at ${viewport.width}px stays within viewport and exposes visible keyboard error feedback`, async ({ page }, testInfo) => {
  await page.setViewportSize(viewport);
  await create(page, `keyboard-${viewport.width}`);
  await listing(page, 'Long title for a neighbourhood listing which wraps on a small mobile screen');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  const buttons = await page.getByRole('button').all();
  for (const button of buttons) {
    if (!await button.isVisible()) continue;
    const box = await button.boundingBox();
    expect(box?.height).toBeGreaterThanOrEqual(44);
  }
  await page.screenshot({ path: testInfo.outputPath(`layout-${viewport.width}.png`), fullPage: true });
  const backupPassword = page.locator('#backup-password');
  await backupPassword.fill('wrong passphrase for backup');
  await expect(backupPassword).toBeFocused();
  // Enter the button through keyboard navigation so the browser establishes keyboard focus modality.
  await page.keyboard.press('Tab'); // show/hide toggle of the passphrase field
  await page.keyboard.press('Tab');
  const backupButton = page.getByRole('button', { name: 'Download encrypted backup' });
  await expect(backupButton).toBeFocused();
  expect(await backupButton.evaluate(element => element.matches(':focus-visible'))).toBe(true);
  await page.keyboard.press('Enter');
  const error = page.locator('#error');
  await expect(error).toBeVisible();
  await expect(error).toBeFocused();
  // Focus must be visibly indicated after a keyboard action, not only moved in the DOM.
  const focus = await error.evaluate(element => {
    const style = getComputedStyle(element);
    const color = document.createElement('canvas').getContext('2d')!;
    color.fillStyle = style.outlineColor;
    color.fillRect(0, 0, 1, 1);
    return { visible: element.matches(':focus-visible'), style: style.outlineStyle,
      width: Number.parseFloat(style.outlineWidth), alpha: color.getImageData(0, 0, 1, 1).data[3]! };
  });
  expect(focus.visible).toBe(true);
  expect(focus.style).not.toMatch(/^(none|hidden)$/);
  expect(focus.width).toBeGreaterThanOrEqual(2);
  expect(focus.alpha).toBeGreaterThan(0);
});
}

async function downloadedAction(page: Page, name: string): Promise<Buffer> {
  const pending = page.waitForEvent('download', { timeout: 20000 });
  await page.getByRole('button', { name, exact: true }).click();
  let downloaded;
  try { downloaded = await pending; }
  catch (error) { throw new Error(`${name}: download failed; visible error: ${await page.locator('#error').textContent()}`, { cause: error }); }
  const file = await downloaded.path();
  if (!file) throw new Error(`Missing download for ${name}`);
  await expect(page.locator('#error')).toBeHidden();
  return readFile(file);
}
async function importBarter(page: Page, buffer: Buffer) {
  await page.getByLabel('Import a signed want, proposal, consent, reservation, reservation release or withdrawal JSON file', { exact: true }).setInputFiles({ name: 'statement.json', mimeType: 'application/json', buffer });
  await expect(page.locator('#status')).toHaveText('Signed statement verified and saved locally.');
  await expect(page.locator('#error')).toBeHidden();
  await expect(page.getByRole('button', { name: 'Refresh barter records', exact: true })).toBeEnabled();
}
for (const count of [2, 3, 4]) {
  test(`${count} isolated principals explicitly agree to a real signed barter cycle and retain it after restart`, async ({ browser }) => {
    test.setTimeout(180000);
    const contexts = await Promise.all(Array.from({ length: count }, () => browser.newContext({ baseURL: 'http://127.0.0.1:4173' })));
    try {
      const pages = await Promise.all(contexts.map(context => context.newPage()));
      const start = Date.now();
      const listings: Buffer[] = [];
      for (const [i, page] of pages.entries()) {
        await page.clock.setFixedTime(new Date(start));
        await create(page, `party${i}`);
        await listing(page, `Cycle item ${i}`);
        listings.push(await downloadedAction(page, 'Publish signed file'));
      }
      for (const [i, page] of pages.entries()) {
        for (const [j, buffer] of listings.entries()) {
          if (i === j) continue;
          await page.locator('#peer-file').setInputFiles({ name: `listing${j}.json`, mimeType: 'application/json', buffer });
          await expect(page.locator('#status')).toHaveText('Peer statement verified and retained locally.');
          await expect(page.getByRole('button', { name: 'Refresh barter records', exact: true })).toBeEnabled();
        }
        await page.getByLabel('Include unfamiliar signing identities', { exact: false }).check();
      }
      const wants: Buffer[] = [];
      for (const [i, page] of pages.entries()) {
        const own = JSON.parse(listings[i]!.toString()) as { cid: string };
        const requested = JSON.parse(listings[(i + 1) % count]!.toString()) as { cid: string };
        await page.getByLabel('I offer my published item').selectOption(own.cid);
        await page.getByLabel('I want this retained peer item').selectOption(requested.cid);
        wants.push(await downloadedAction(page, 'Sign and download this want'));
      }
      for (const [i, page] of pages.entries()) {
        for (const [j, buffer] of wants.entries()) if (i !== j) await importBarter(page, buffer);
        // Virtual browser Date, explicitly advanced across the specification's aging interval.
        await page.clock.setFixedTime(new Date(start + 16 * 60000));
      }
      const coordinator = pages[0]!;
      await coordinator.getByRole('button', { name: 'Discover compatible cycles', exact: true }).click();
      // UX-2: dynamic matching results must be announced by an accessible live status, not only added visually.
      await expect(coordinator.locator('section[aria-label="Local barter coordination"] [role="status"]')).toContainText('matching suggestions');
      await expect(coordinator.getByRole('heading', { name: `${count}-party cycle`, exact: true })).toBeVisible();
      const proposal = await downloadedAction(coordinator, 'Propose this exact cycle');
      if (count === 2) await pages[1]!.evaluate(() => {
        const transaction = IDBDatabase.prototype.transaction;
        // Keep the injected fault active until the delivery warning is observed.
        // A one-shot fault can be consumed by another inbox transaction, or a
        // zero-delay full-jitter retry can recover in the same drain.
        const fault = { enabled: true, injections: 0 };
        (window as Window & { __classrupNotificationFault?: typeof fault }).__classrupNotificationFault = fault;
        IDBDatabase.prototype.transaction = function (...args: Parameters<IDBDatabase['transaction']>) {
          const stores = typeof args[0] === 'string' ? [args[0]] : Array.from(args[0]);
          // Notification delivery mutates records and the inbox receipt together.
          // The subsequent failure receipt writes the inbox alone and must succeed.
          if (fault.enabled && args[1] === 'readwrite' && stores.includes('inbox') && stores.includes('records')) {
            fault.injections += 1;
            throw new DOMException('Injected notification commit failure', 'UnknownError');
          }
          return transaction.apply(this, args);
        };
      });
      for (const page of pages.slice(1)) await importBarter(page, proposal);
      if (count === 2) {
        const peer = pages[1]!;
        const injections = await peer.evaluate(() =>
          (window as Window & { __classrupNotificationFault?: { injections: number } }).__classrupNotificationFault?.injections ?? 0);
        expect(injections).toBeGreaterThan(0);
        await expect(peer.locator('#notification-delivery-status')).toContainText('Some local updates could not be processed');
        await expect(peer.locator('#notification-count')).toHaveText('0 unread notifications.');
        // Allow subsequent retry only after both the failed write and pending state are proven.
        await peer.evaluate(() => {
          const fault = (window as Window & { __classrupNotificationFault?: { enabled: boolean } }).__classrupNotificationFault;
          if (!fault) throw new Error('Notification fault hook was not installed');
          fault.enabled = false;
        });
        await peer.clock.setFixedTime(new Date(start + 17 * 60000));
        await peer.getByRole('button', { name: 'Refresh notifications', exact: true }).click();
        await expect(peer.locator('#notification-delivery-status')).toBeEmpty();
      }
      await expect(coordinator.locator('#notification-count')).toHaveText('0 unread notifications.');
      for (const page of pages.slice(1)) {
        await expect(page.locator('#notification-count')).toHaveText('1 unread notification.');
        await expect(page.locator('#notification-list')).toContainText('Barter coordination updated');
      }
      const reservations: Buffer[] = [];
      for (const page of pages) reservations.push(await downloadedAction(page, 'Reserve my item and download signed claim'));
      for (const [i, page] of pages.entries()) {
        for (const [j, buffer] of reservations.entries()) if (i !== j) await importBarter(page, buffer);
        await expect(page.getByRole('heading', { name: /Proposal .* · proposed/ })).toBeVisible();
      }
      if (count === 2) {
        await coordinator.getByRole('button', { name: 'Open recovery-only controls', exact: true }).click();
        await expect(coordinator.locator('#barter [role="status"]')).toContainText('Recovery only:');
        await expect(coordinator.getByRole('button', { name: 'I consent to this exact proposal' })).toHaveCount(0);
        await expect(coordinator.getByRole('button', { name: 'Reserve my item and download signed claim' })).toHaveCount(0);
        await expect(coordinator.getByRole('button', { name: 'Sign and download this want' })).toBeHidden();
        await expect(coordinator.getByRole('button', { name: 'Discover compatible cycles' })).toBeHidden();
        await expect(coordinator.getByRole('button', { name: 'Download all signed evidence files' })).toBeVisible();
        await expect(coordinator.getByRole('button', { name: 'Withdraw and release my hold' })).toBeVisible();
        await coordinator.getByLabel('Import a signed want, proposal, consent, reservation, reservation release or withdrawal JSON file', { exact: true }).setInputFiles({ name: 'want.json', mimeType: 'application/json', buffer: wants[0]! });
        await expect(coordinator.locator('#error')).toContainText('Recovery-only mode accepts signed withdrawals and reservation releases only.');
        await coordinator.getByRole('button', { name: 'Refresh barter records', exact: true }).click();
        await expect(coordinator.locator('#barter [role="status"]')).toContainText('Recovery only:');
        await coordinator.getByRole('button', { name: 'Return to ordinary matching', exact: true }).click();
        await expect(coordinator.getByRole('button', { name: 'I consent to this exact proposal' })).toBeVisible();
      }
      const consents: Buffer[] = [];
      for (const page of pages) consents.push(await downloadedAction(page, 'I consent to this exact proposal'));
      for (const [i, page] of pages.entries()) {
        for (const [j, buffer] of consents.entries()) if (i !== j) await importBarter(page, buffer);
        await expect(page.getByRole('heading', { name: /Proposal .* · committed/ })).toBeVisible();
        await page.reload();
        await unlock(page, `party${i}`);
        await expect(page.getByRole('heading', { name: /Proposal .* · committed/ })).toBeVisible();
      }
      if (count === 2) {
        await pages[1]!.getByRole('button', { name: 'Mark all as read', exact: true }).click();
        await expect(pages[1]!.locator('#notification-count')).toHaveText('0 unread notifications.');
        await pages[1]!.getByLabel('Show notifications', { exact: true }).selectOption('all');
        await expect(pages[1]!.locator('#notification-list')).toContainText('Read');
        await coordinator.getByRole('button', { name: 'Open recovery-only controls', exact: true }).click();
        await expect(coordinator.getByRole('heading', { name: /Proposal .* · committed/ })).toBeVisible();
        const withdrawal = await downloadedAction(coordinator, 'Withdraw and release my hold');
        await expect(coordinator.locator('#barter [role="status"]')).toContainText('Recovery only:');
        await expect(coordinator.getByRole('button', { name: 'Withdraw and release my hold' })).toHaveCount(0);
        await coordinator.getByRole('button', { name: 'Lock vault', exact: true }).click();
        await expect(coordinator.getByRole('button', { name: 'Open recovery-only controls', exact: true })).toHaveCount(0);
        await unlock(coordinator, 'party0');
        await expect(coordinator.getByRole('heading', { name: /Proposal .* · cancelled/ })).toBeVisible();
        await expect(coordinator.getByRole('button', { name: 'Withdraw and release my hold' })).toHaveCount(0);
        await importBarter(pages[1]!, withdrawal);
        await expect(pages[1]!.locator('#notification-count')).toHaveText('1 unread notification.');
        await pages[1]!.getByRole('button', { name: 'Mark as read', exact: true }).click();
        await expect(pages[1]!.locator('#notification-count')).toHaveText('0 unread notifications.');
        for (const page of pages) {
          await expect(page.getByRole('heading', { name: /Proposal .* · cancelled/ })).toHaveCount(1);
          await expect(page.getByRole('button', { name: 'Release local hold', exact: true })).toHaveCount(0);
          await page.getByLabel('Include unfamiliar signing identities', { exact: false }).check();
        }
        // A fresh proposal receives no consent; advance the explicit virtual clock past its deadline.
        await coordinator.getByRole('button', { name: 'Discover compatible cycles', exact: true }).click();
        const unanswered = await downloadedAction(coordinator, 'Propose this exact cycle');
        await importBarter(pages[1]!, unanswered);
        for (const page of pages) {
          await page.clock.setFixedTime(new Date(start + 78 * 60000));
          await page.getByRole('button', { name: 'Refresh barter records', exact: true }).click();
          await expect(page.getByRole('heading', { name: /Proposal .* · cancelled/ })).toHaveCount(2);
          await expect(page.getByRole('heading', { name: /Proposal .* · proposed/ })).toHaveCount(0);
          await expect(page.locator('#barter')).toContainText('consent_timeout');
        }
      }
    } finally { await Promise.all(contexts.map(context => context.close())); }
  });
}

test('reopened signed publication history reaches the native matching worker and cancellation creates no proposal', async ({ browser }) => {
  test.setTimeout(180000);
  const contexts = await Promise.all([0, 1].map(() => browser.newContext({ baseURL: 'http://127.0.0.1:4173' })));
  try {
    const [owner, peer] = await Promise.all(contexts.map(context => context.newPage()));
    const a = owner!, b = peer!;
    const start = Date.now();
    const cid = (file: Buffer): string => JSON.parse(file.toString('utf8')).cid as string;
    async function importPeer(page: Page, buffer: Buffer) {
      await page.locator('#peer-file').setInputFiles({ name: 'history-statement.json', mimeType: 'application/json', buffer });
      await expect(page.locator('#status')).toHaveText('Peer statement verified and retained locally.');
      await expect(page.locator('#error')).toBeHidden();
      await expect(page.getByRole('button', { name: 'Refresh barter records', exact: true })).toBeEnabled();
    }
    async function want(page: Page, offered: Buffer, requested: Buffer) {
      await page.getByLabel('I offer my published item').selectOption(cid(offered));
      await page.getByLabel('I want this retained peer item').selectOption(cid(requested));
      return downloadedAction(page, 'Sign and download this want');
    }
    for (const [i, page] of [a, b].entries()) {
      await page.clock.setFixedTime(new Date(start));
      await create(page, 'history-party' + i);
      await listing(page, 'History cycle item ' + i);
    }
    const old = await downloadedAction(a, 'Publish signed file');
    const other = await downloadedAction(b, 'Publish signed file');
    await importPeer(a, other);
    await importPeer(b, old);
    const oldWantA = await want(a, old, other);
    const oldWantB = await want(b, other, old);
    await importBarter(a, oldWantB);
    await importBarter(b, oldWantA);
    const tombstone = await downloadedAction(a, 'Unpublish');
    await importPeer(b, tombstone);
    const current = await downloadedAction(a, 'Publish signed file');
    expect(cid(current)).not.toBe(cid(old));
    await importPeer(b, current);
    // Retaining an exact copy through ordinary import must not consume another slot.
    await importPeer(a, current);
    const newWantA = await want(a, current, other);
    const newWantB = await want(b, other, current);
    await importBarter(a, newWantB);
    await importBarter(b, newWantA);
    await a.clock.setFixedTime(new Date(start + 16 * 60000));
    await a.getByRole('button', { name: 'Lock vault', exact: true }).click();
    await expect(a.locator('#workspace')).toBeHidden();
    await a.reload();
    await a.clock.setFixedTime(new Date(start + 16 * 60000));
    await unlock(a, 'history-party0');
    await a.getByLabel('Include unfamiliar signing identities', { exact: false }).check();

    // Observe only synthetic CIDs on the actual native Worker transport.
    // Exercise early cancellation before dispatch, then cancel the first real postMessage.
    const peerAuthor = JSON.parse(other.toString('utf8')).author as string;
    await a.evaluate(author => {
      const state = {
        early: null as 'cancel' | 'trust' | 'block' | null,
        earlyStops: [] as string[],
        cancelNext: true, cancellations: 0,
        requests: [] as Array<{ listings: string[]; wants: string[] }>,
      };
      (window as Window & { __historyWorker?: typeof state }).__historyWorker = state;
      const section = document.querySelector('section[aria-label="Local barter coordination"]')!;
      // A native MutationObserver runs before the next timer task, without replacing
      // the storage query or the Worker. The pre-dispatch reading state is required.
      const observer = new MutationObserver(() => {
        const mode = state.early;
        if (!mode || section.querySelector('[role="status"]')?.textContent !== 'Reading signed records for matching…') return;
        const cancel = Array.from(section.querySelectorAll('button')).find(button => button.textContent === 'Cancel matching');
        if (!cancel || cancel.disabled) return;
        state.early = null;
        if (mode === 'cancel') cancel.click();
        else if (mode === 'trust') section.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
        else {
          const blocked = section.querySelector<HTMLTextAreaElement>('textarea')!;
          blocked.value = author;
          blocked.dispatchEvent(new Event('input', { bubbles: true }));
        }
        state.earlyStops.push(mode);
      });
      observer.observe(section, { childList: true, subtree: true, characterData: true });
      const nativePost = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function (this: Worker, value: unknown, ...rest: unknown[]) {
        const request = value as { v?: number; kind?: string; listings?: unknown[]; wants?: unknown[] } | null;
        if (request?.v === 1 && request.kind === 'match' && Array.isArray(request.listings) && Array.isArray(request.wants)) {
          const read = (values: unknown[]) => values.map(encoded => String(JSON.parse(String(encoded)).cid)).sort();
          state.requests.push({ listings: read(request.listings), wants: read(request.wants) });
          Reflect.apply(nativePost, this, [value, ...rest]);
          if (state.cancelNext) {
            state.cancelNext = false;
            const cancel = Array.from(document.querySelectorAll('button')).find(button => button.textContent === 'Cancel matching');
            if (!cancel || cancel.disabled) throw new Error('Native worker cancellation control unavailable');
            state.cancellations++;
            cancel.click();
          }
          return;
        }
        Reflect.apply(nativePost, this, [value, ...rest]);
      };
    }, peerAuthor);
    const observe = () => a.evaluate(() => (window as Window & { __historyWorker?: {
      earlyStops: string[]; cancellations: number; requests: Array<{ listings: string[]; wants: string[] }>;
    } }).__historyWorker);
    const armEarlyStop = (mode: 'cancel' | 'trust' | 'block') => a.evaluate(value => {
      (window as Window & { __historyWorker?: { early: string | null } }).__historyWorker!.early = value;
    }, mode);
    const expected = {
      listings: [old, tombstone, current, other].map(cid).sort(),
      wants: [oldWantA, oldWantB, newWantA, newWantB].map(cid).sort(),
    };
    const discover = a.getByRole('button', { name: 'Discover compatible cycles', exact: true });
    const modes = ['cancel', 'trust', 'block'] as const;
    for (const [index, mode] of modes.entries()) {
      await armEarlyStop(mode);
      await discover.click();
      await expect.poll(async () => (await observe())?.earlyStops).toEqual(modes.slice(0, index + 1));
      await expect(discover).toBeEnabled();
      await expect(a.locator('#status')).toContainText('Matching was cancelled. No proposal or inventory commitment was created.');
      await expect(a.locator('#error')).toBeHidden();
      expect((await observe())?.requests).toEqual([]);
      await expect(a.getByRole('button', { name: 'Propose this exact cycle', exact: true })).toHaveCount(0);
      if (mode === 'trust') await a.getByLabel('Include unfamiliar signing identities', { exact: false }).check();
      if (mode === 'block') {
        await a.getByLabel('Blocked signing identities', { exact: false }).fill('');
        await a.getByLabel('Blocked signing identities', { exact: false }).blur();
      }
    }
    await discover.click();
    await expect(a.locator('#status')).toContainText('Matching was cancelled. No proposal or inventory commitment was created.');
    await expect(discover).toBeEnabled();
    await expect(a.getByRole('button', { name: 'Propose this exact cycle', exact: true })).toHaveCount(0);
    await expect(a.locator('#barter')).toContainText('No proposals.');
    const cancelled = await observe();
    expect(cancelled?.cancellations).toBe(1);
    expect(cancelled?.requests).toEqual([expected]);

    await discover.click();
    await expect(a.locator('section[aria-label="Local barter coordination"] [role="status"]')).toContainText('1 matching suggestions found');
    await expect(a.locator('section[aria-label="Local barter coordination"] [role="status"]')).toContainText('2 wants excluded');
    await expect(a.getByRole('heading', { name: '2-party cycle', exact: true })).toHaveCount(1);
    await armEarlyStop('cancel');
    const propose = a.getByRole('button', { name: 'Propose this exact cycle', exact: true });
    await propose.click();
    await expect.poll(async () => (await observe())?.earlyStops).toEqual([...modes, 'cancel']);
    await expect(propose).toBeEnabled();
    await expect(a.locator('#status')).toContainText('Matching was cancelled. No proposal or inventory commitment was created.');
    await expect(a.locator('#barter')).toContainText('No proposals.');
    expect((await observe())?.requests).toEqual([expected, expected]);
    const proposal = await downloadedAction(a, 'Propose this exact cycle');
    const legs = JSON.parse(proposal.toString('utf8')).payload.legs as Array<{ listingCid: string; wantCid: string }>;
    expect(legs.map(leg => leg.listingCid).sort()).toEqual([cid(current), cid(other)].sort());
    expect(legs.map(leg => leg.wantCid).sort()).toEqual([cid(newWantA), cid(newWantB)].sort());
    expect((await observe())?.requests).toEqual([expected, expected, expected]);
    await expect(a.getByRole('heading', { name: /Proposal .* · proposed/ })).toHaveCount(1);
  } finally { await Promise.all(contexts.map(context => context.close())); }
});

test('recovery controls stay independent of unavailable matching reads and reject incomplete management data', async ({ page }) => {
  // Real view and browser DOM; deliberately synthetic query/command ports. The
  // signed two-party journey above separately exercises native encrypted storage.
  const compiled = await build({ stdin: { contents: `
import { mountBarter } from './apps/pwa/src/barter.ts';
const fixture = {
  calls: [], graphUnavailable: true, incomplete: false, holdRevision: 1,
  error: '', destroyed: false, pauseHolds: false, resumeHolds: undefined,
};
const view = mountBarter({
  container: document.getElementById('mount'),
  session: { principal: 'synthetic-owner' },
  async command(name, input) { fixture.calls.push({ name, input }); return {}; },
  async query(name, input) {
    fixture.calls.push({ name, input });
    if (name === 'mutiny.alpha.inputs') {
      if (fixture.graphUnavailable) throw new Error('Synthetic matching read failure');
      return { listings: [], retained: [], wants: [], holds: [], listingStatements: [], wantStatements: [], unsentListingIds: [] };
    }
    if (name === 'mutiny.coordination.list') return { items: [], ...(fixture.incomplete ? { nextCursor: 'more' } : {}) };
    if (name === 'mutiny.alpha.recovery_holds') {
      if (fixture.pauseHolds) await new Promise(resolve => { fixture.resumeHolds = resolve; });
      return [{ id: 'synthetic-hold', revision: fixture.holdRevision, data: { ownerId: 'synthetic-owner',
        state: 'active', expiresAt: new Date(Date.now() + 3600000).toISOString(),
        listingId: 'synthetic-item', subjectId: 'synthetic-subject' } }];
    }
    throw new Error('Unexpected query');
  },
  async action(fn) { fixture.error = ''; try { await fn(); } catch (error) { fixture.error = String(error); } },
  message() {}, download() {}, refreshListings: async () => {}, setMatchingPolicy() {},
});
fixture.destroy = () => { view.destroy(); fixture.destroyed = true; };
window.__recoveryControls = fixture;
view.refresh().catch(error => { fixture.error = String(error); });
`, loader: 'ts', resolveDir: fileURLToPath(new URL('../../', import.meta.url)) },
    bundle: true, platform: 'browser', target: 'es2022', format: 'iife', write: false,
    define: { 'import.meta.url': 'document.baseURI' } });
  const production = await page.request.get('/');
  expect(production.ok()).toBe(true);
  const policy = production.headers()['content-security-policy'];
  expect(policy).toContain("script-src 'self'");
  const html = '<!doctype html><html lang="en"><head><meta charset="utf-8"><script defer src="/__recovery_controls_test.js"></script></head><body><main id="mount"></main></body></html>';
  await page.route('**/__recovery_controls_test.html', route => route.fulfill({ status: 200,
    headers: { ...production.headers(), 'content-length': String(Buffer.byteLength(html)) }, body: html }));
  await page.route('**/__recovery_controls_test.js', route => route.fulfill({ contentType: 'application/javascript', body: compiled.outputFiles[0]!.text }));
  await page.goto('/__recovery_controls_test.html');
  type Fixture = { calls: { name: string; input: unknown }[]; error: string; graphUnavailable: boolean;
    incomplete: boolean; holdRevision: number; pauseHolds: boolean; resumeHolds?: () => void; destroy(): void };
  const read = () => page.evaluate(() => {
    const f = (window as unknown as { __recoveryControls: Fixture }).__recoveryControls;
    return { calls: f.calls, error: f.error, pending: Boolean(f.resumeHolds) };
  });
  const change = (value: Partial<Pick<Fixture, 'graphUnavailable' | 'incomplete' | 'holdRevision' | 'pauseHolds'>>) =>
    page.evaluate(v => { Object.assign((window as unknown as { __recoveryControls: Fixture }).__recoveryControls, v); }, value);
  const recovery = page.getByRole('button', { name: 'Open recovery-only controls', exact: true });
  const ordinary = page.getByRole('button', { name: 'Return to ordinary matching', exact: true });
  const release = page.getByRole('button', { name: 'Release orphaned local hold', exact: true });
  const discover = page.getByRole('button', { name: 'Discover compatible cycles', exact: true });
  await expect.poll(async () => (await read()).error).toContain('Synthetic matching read failure');
  await expect(discover).toBeHidden();
  const before = (await read()).calls.length;
  await recovery.focus();
  await recovery.press('Enter');
  await expect(release).toBeVisible();
  expect((await read()).calls.slice(before)).toEqual([
    { name: 'mutiny.coordination.refresh', input: { recoveryOnly: true } },
    { name: 'mutiny.coordination.list', input: {} },
    { name: 'mutiny.alpha.recovery_holds', input: {} },
  ]);
  await expect(discover).toBeHidden();
  await change({ holdRevision: 2 });
  await release.click();
  await expect.poll(async () => (await read()).error).toContain('Reservation or proposal changed');
  expect((await read()).calls.some(call => call.name === 'bazaar.inventory.release')).toBe(false);
  await change({ incomplete: true });
  await recovery.click();
  await expect.poll(async () => (await read()).error).toContain('Coordination list is incomplete');
  await expect(release).toHaveCount(0);
  await change({ incomplete: false });
  await ordinary.click();
  await expect.poll(async () => (await read()).error).toContain('Synthetic matching read failure');
  await expect(discover).toBeHidden();
  await expect(ordinary).toBeVisible();
  await recovery.click();
  await expect(release).toBeVisible();
  await change({ graphUnavailable: false });
  await ordinary.click();
  await expect(discover).toBeVisible();
  await expect(ordinary).toBeHidden();
  await change({ pauseHolds: true });
  await recovery.click();
  await expect.poll(async () => (await read()).pending).toBe(true);
  await expect(release).toHaveCount(0);
  await page.evaluate(() => {
    const f = (window as unknown as { __recoveryControls: Fixture }).__recoveryControls;
    f.destroy(); f.resumeHolds?.();
  });
  await expect.poll(async () => (await read()).error).toContain('This vault is locked');
  await expect(page.locator('#mount')).toBeEmpty();
  expect((await read()).calls.some(call => call.name === 'bazaar.inventory.release')).toBe(false);
});
