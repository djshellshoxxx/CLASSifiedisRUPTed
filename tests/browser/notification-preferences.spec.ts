import { expect, test } from '@playwright/test';

test('unsaved notification preferences survive command-triggered synchronization until saved or locked', async ({ page }) => {
  const password = 'correct horse notification draft 2026';
  await page.goto('/');
  await page.getByLabel('Vault name', { exact: true }).fill('notification-draft');
  await page.locator('[name="passphrase"]').fill(password);
  await page.getByRole('button', { name: 'Create a new vault', exact: true }).click();
  await expect(page.locator('#status')).toHaveText(/^Vault unlocked\./);
  const cycles = page.getByLabel('Barter updates', { exact: true });
  await expect(cycles).toBeChecked();
  await cycles.uncheck();

  // Saving a listing runs the production command's notification synchronization
  // before returning its receipt. That unrelated refresh must keep this draft.
  const listing = page.locator('#listing-form');
  await listing.getByLabel('Title', { exact: true }).fill('Notification draft bicycle');
  await listing.getByLabel('Description', { exact: true }).fill('Local listing for notification preference acceptance.');
  await listing.getByLabel('Declared value').fill('5000');
  await listing.getByRole('button', { name: 'Save local draft', exact: true }).click();
  await expect(page.locator('#listings')).toContainText('Notification draft bicycle');
  await expect(cycles).not.toBeChecked();

  await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
  await page.locator('[name="passphrase"]').fill(password);
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await expect(page.locator('#status')).toHaveText(/^Vault unlocked\./);
  await expect(cycles).toBeChecked();
  await cycles.uncheck();
  await page.getByRole('button', { name: 'Save notification preferences', exact: true }).click();
  await expect(page.locator('#status')).toHaveText('Local notification preferences saved.');
  await expect(cycles).not.toBeChecked();
  await page.reload();
  await page.getByLabel('Vault name', { exact: true }).fill('notification-draft');
  await page.locator('[name="passphrase"]').fill(password);
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await expect(page.locator('#status')).toHaveText(/^Vault unlocked\./);
  await expect(cycles).not.toBeChecked();
  await expect(page.getByLabel('Security notifications (always enabled)')).toBeChecked();
  await expect(page.getByLabel('Security notifications (always enabled)')).toBeDisabled();
  await expect(page.locator('#notification-delivery-status')).toBeEmpty();
});
