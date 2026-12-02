import { expect, test } from '@playwright/test';
import { mkdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { verifyEnvelope } from '../../packages/federation/src/envelope.ts';

test('Pages subpath serves the real vault, signed listing, persistence and scoped offline app', async ({ page, context }, testInfo) => {
  const origin = 'http://127.0.0.1:4187';
  const errors: string[] = [];
  const outsideRequests: string[] = [];
  const missingAssets: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    if (/^https?:/.test(request.url()) && new URL(request.url()).origin !== origin) outsideRequests.push(request.url());
  });
  page.on('response', response => {
    if (response.url().includes('/CLASSifiedisRUPTed/') && response.status() >= 400) missingAssets.push(response.url());
  });

  await page.goto('./');
  await expect(page).toHaveTitle(/ClassRupted Demo/);
  await expect(page.locator('.alpha-label')).toHaveText('Development alpha');
  await expect(page.getByRole('link', { name: 'Circuit Drift Labs project hub' })).toHaveAttribute('href', 'https://djshellshoxxx.github.io/circuitdriftlabs/');
  const screenshotDir = resolve('docs/assets');
  await mkdir(screenshotDir, { recursive: true });
  await page.screenshot({ path: resolve(screenshotDir, `classrupted-demo-${testInfo.project.name}.png`), fullPage: true });
  const initialViewport = page.viewportSize();
  await page.setViewportSize({ width: 320, height: 812 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  if (initialViewport) await page.setViewportSize(initialViewport);
  await page.locator('a[href="./app/"]').first().click();
  await expect(page).toHaveURL(/\/CLASSifiedisRUPTed\/app\/$/);
  await expect(page.getByRole('heading', { name: 'Development demo · fictional data only' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Back to the demo guide' })).toHaveAttribute('href', '../');
  await expect(page.locator('#access')).toBeVisible();

  const passphrase = 'fictional pages demo fixture 2026';
  await page.locator('[name="vault"]').fill('pages-demo-test');
  await page.locator('[name="passphrase"]').fill(passphrase);
  await page.getByRole('button', { name: 'Create a new vault', exact: true }).click();
  await expect(page.locator('#workspace')).toBeVisible();
  await expect(page.locator('#status')).toContainText('Vault unlocked');
  await expect(page.locator('#blindmatch')).toBeHidden();
  const principal = await page.locator('#principal').textContent();
  if (!principal) throw new Error('The real vault did not expose its signing identity.');

  const listing = page.locator('#listing-form');
  await listing.getByLabel('Title', { exact: true }).fill('Fictional record crate');
  await listing.getByLabel('Description', { exact: true }).fill('A fictional listing for the GitHub Pages demonstration.');
  await listing.getByLabel('Declared value').fill('2500');
  await listing.getByRole('button', { name: 'Save local draft', exact: true }).click();
  await expect(page.locator('#listings')).toContainText('Fictional record crate');
  await page.getByRole('button', { name: 'Edit listing', exact: true }).click();
  await page.getByLabel('Edit title', { exact: true }).fill('Edited fictional record crate');
  await page.getByLabel('Private listing notes', { exact: true }).fill('PAGES_PRIVATE_NOTE_CANARY');
  await page.getByRole('button', { name: 'Save listing changes', exact: true }).click();
  await expect(page.locator('#listings')).toContainText('Edited fictional record crate');

  const downloading = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Publish signed file', exact: true }).click();
  const downloadedPath = await (await downloading).path();
  if (!downloadedPath) throw new Error('No signed listing file was downloaded.');
  const text = await readFile(downloadedPath, 'utf8');
  const envelope = await verifyEnvelope(JSON.parse(text), { expectedType: 'classrup.bazaar.listing/v1', expectedAuthor: principal });
  expect(envelope.payload).toMatchObject({ title: 'Edited fictional record crate', value: { amount: '2500', currency: 'CAD' } });
  expect(text).not.toContain('PAGES_PRIVATE_NOTE_CANARY');
  await expect(page.locator('#status')).toContainText('nothing was sent');
  await expect(page.locator('#listings')).toContainText('published');
  await page.locator('#listings').scrollIntoViewIfNeeded();
  await page.screenshot({ path: resolve(screenshotDir, `classrupted-app-${testInfo.project.name}.png`), fullPage: true });
  await page.setViewportSize({ width: 320, height: 812 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  if (initialViewport) await page.setViewportSize(initialViewport);

  await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
  await expect(page.locator('#workspace')).toBeHidden();
  const workerScope = await page.evaluate(async () => (await navigator.serviceWorker.ready).scope);
  expect(workerScope).toBe(`${origin}/CLASSifiedisRUPTed/app/`);
  await page.reload();
  await expect(page.locator('#access')).toBeVisible();
  expect(await page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
  await context.setOffline(true);
  await page.reload();
  await expect(page.locator('#pages-demo-notice')).toBeVisible();
  await page.locator('[name="vault"]').fill('pages-demo-test');
  await page.locator('[name="passphrase"]').fill(passphrase);
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await expect(page.locator('#status')).toContainText('Vault unlocked');
  await expect(page.locator('#listings')).toContainText('Edited fictional record crate');
  await expect(page.locator('#listings')).toContainText('published');
  await expect(page.locator('#principal')).toHaveText(principal);
  await expect(page.locator('#blindmatch')).toBeHidden();
  await context.setOffline(false);
  expect(errors).toEqual([]);
  expect(outsideRequests).toEqual([]);
  expect(missingAssets).toEqual([]);
});
