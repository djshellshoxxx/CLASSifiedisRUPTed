import { expect, test } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

// CTR-PRV-001:PRV-6 (UI half): the UI says, before publishing, that copies already fetched by other
// vaults cannot be recalled. One Chromium journey: warning shown before the click, announced as a
// polite status region, tied to the control, keyboard operable at >= 44x44 CSS px, publish still works.
const messages = JSON.parse(await readFile(fileURLToPath(new URL('../../packages/i18n/messages/en.json', import.meta.url)), 'utf8')) as Record<string, string>;
const passphrase = 'correct horse recall warning 2026';

test('PRV-6 pre-publish warning that fetched copies cannot be recalled is shown, announced and keyboard operable', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'PRV-6 journey is verified in Chromium only');
  await page.goto('/');
  await page.getByLabel('Vault name', { exact: true }).fill('recall-warning');
  await page.locator('[name="passphrase"]').fill(passphrase);
  await page.getByRole('button', { name: 'Create a new vault', exact: true }).click();
  await expect(page.locator('#workspace')).toBeVisible();
  // The local BlindMatch preview stays off (ENABLE_LOCAL_BLINDMATCH_PREVIEW = false).
  await expect(page.locator('#blindmatch')).toBeHidden();

  const create = page.locator('#listing-form');
  await create.getByLabel('Title', { exact: true }).fill('Recall warning bike');
  await create.getByLabel('Description', { exact: true }).fill('A road bicycle offered for a local exchange.');
  await create.getByLabel('Declared value').fill('15000');
  await create.getByRole('button', { name: 'Save local draft', exact: true }).click();
  await expect(page.locator('#listings')).toContainText('Recall warning bike');

  // Shown before publishing: visible, polite status region, text from the i18n catalog.
  const publish = page.getByRole('button', { name: 'Publish signed file', exact: true });
  const warning = page.locator('#listings .publish-recall');
  await expect(warning).toBeVisible();
  await expect(warning).toHaveText(messages['listing.publish_recall_warning']!);
  await expect(warning).toContainText('cannot be recalled');
  await expect(warning).toHaveAttribute('role', 'status');
  await expect(warning).toHaveAttribute('aria-live', 'polite');
  // It precedes the publish control in reading order and is that control's accessible description.
  expect(await page.evaluate(() => {
    const note = document.querySelector('#listings .publish-recall')!;
    const control = [...document.querySelectorAll('#listings button')].find(button => button.textContent === 'Publish signed file')!;
    return !!(note.compareDocumentPosition(control) & Node.DOCUMENT_POSITION_FOLLOWING);
  })).toBe(true);
  await expect(publish).toHaveAccessibleDescription(messages['listing.publish_recall_warning']!);
  // Target size >= 44 x 44 CSS px.
  const box = await publish.boundingBox();
  expect(box!.width).toBeGreaterThanOrEqual(44);
  expect(box!.height).toBeGreaterThanOrEqual(44);

  // Keyboard operable: focus the control and press Enter. Publishing still works and sends nothing.
  await publish.focus();
  await expect(publish).toBeFocused();
  const first = page.waitForEvent('download');
  await page.keyboard.press('Enter');
  const firstPath = await (await first).path();
  const original = JSON.parse(await readFile(firstPath!, 'utf8'));
  expect(original.seq).toBe(1);
  expect(original.payload.title).toBe('Recall warning bike');
  await expect(page.locator('#status')).toContainText('Published locally.');
  await expect(page.locator('#listings .publish-recall')).toHaveCount(0);

  // An edited published listing offers Publish changes with the republish wording.
  await page.getByRole('button', { name: 'Edit listing', exact: true }).click();
  await page.getByLabel('Edit title', { exact: true }).fill('Recall warning bike, updated');
  await page.getByRole('button', { name: 'Save listing changes', exact: true }).click();
  const republish = page.getByRole('button', { name: 'Publish changes', exact: true });
  await expect(republish).toBeVisible();
  await expect(page.locator('#listings .publish-recall')).toHaveText(messages['listing.republish_recall_warning']!);
  await expect(republish).toHaveAccessibleDescription(messages['listing.republish_recall_warning']!);
  const republishBox = await republish.boundingBox();
  expect(republishBox!.width).toBeGreaterThanOrEqual(44);
  expect(republishBox!.height).toBeGreaterThanOrEqual(44);
  await republish.focus();
  const second = page.waitForEvent('download');
  await page.keyboard.press('Space');
  const secondPath = await (await second).path();
  const republished = JSON.parse(await readFile(secondPath!, 'utf8'));
  expect(republished.seq).toBe(2);
  expect(republished.prev).toBe(original.cid);
  await expect(page.locator('#listings .publish-recall')).toHaveCount(0);
});
