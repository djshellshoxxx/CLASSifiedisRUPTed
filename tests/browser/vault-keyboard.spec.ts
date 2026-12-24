import { expect, test, type Page } from '@playwright/test';

const passphrase = 'synthetic vault keyboard lifecycle passphrase';

async function createWithKeyboard(page: Page, name: string) {
  await page.goto('/');
  const vaultName = page.getByLabel('Vault name', { exact: true });
  const password = page.getByLabel('Passphrase', { exact: true });
  await expect(vaultName).toBeVisible();
  await vaultName.fill(name);
  await page.keyboard.press('Tab');
  await expect(password).toBeFocused();
  await password.fill(passphrase);
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Show passphrase', exact: true }).first()).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Unlock', exact: true })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Create a new vault', exact: true })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('#status')).toHaveText(/Vault unlocked/);
}

async function expectWorkspaceFocus(page: Page) {
  await expect(page.getByRole('heading', { name: 'Your vault', exact: true })).toBeFocused();
  const lock = page.getByRole('button', { name: 'Lock vault', exact: true });
  await expect(lock).toBeEnabled();
  await page.keyboard.press('Tab');
  await expect(lock).toBeFocused();
}

async function expectAccessFocus(page: Page) {
  await expect(page.locator('#workspace')).toBeHidden();
  await expect(page.getByRole('heading', { name: 'Open your local vault', exact: true })).toBeFocused();
  await expect(page.getByRole('button', { name: 'Unlock', exact: true })).toBeEnabled();
  await page.keyboard.press('Tab');
  await expect(page.getByLabel('Vault name', { exact: true })).toBeFocused();
}

test('vault keyboard creation, manual lock, failed unlock and successful reopen preserve focus', async ({ page }) => {
  await createWithKeyboard(page, 'keyboard-vault');
  await expectWorkspaceFocus(page);
  await page.keyboard.press('Enter');
  await expect(page.locator('#status')).toHaveText('Vault locked.');
  await expectAccessFocus(page);

  const password = page.getByLabel('Passphrase', { exact: true });
  const unlock = page.getByRole('button', { name: 'Unlock', exact: true });
  await page.keyboard.press('Tab');
  await expect(password).toBeFocused();
  await password.fill('incorrect synthetic vault passphrase');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(unlock).toBeFocused();
  await page.keyboard.press('Enter');
  const error = page.getByRole('alert');
  await expect(error).toBeVisible();
  await expect(error).toBeFocused();
  await expect(error).not.toHaveText('');
  await expect(page.locator('#workspace')).toBeHidden();
  await expect(password).toHaveValue('');
  await expect(unlock).toBeEnabled();

  // The focused alert precedes the access form in document order.
  await page.keyboard.press('Tab');
  await expect(page.getByLabel('Vault name', { exact: true })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(password).toBeFocused();
  await password.fill(passphrase);
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(unlock).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('#status')).toHaveText(/Vault unlocked/);
  await expect(error).toHaveCount(0);
  await expectWorkspaceFocus(page);

  await page.keyboard.press('Enter');
  await expect(page.locator('#status')).toHaveText('Vault locked.');
  await expectAccessFocus(page);
});

test('idle lock transfers keyboard focus out of the hidden workspace', async ({ page }) => {
  await page.clock.install();
  await createWithKeyboard(page, 'keyboard-idle-vault');
  await expectWorkspaceFocus(page);
  const idle = page.getByLabel('Lock after inactivity', { exact: true });
  await page.keyboard.press('Tab');
  await expect(idle).toBeFocused();
  await idle.selectOption('1');
  await page.clock.fastForward(60_001);
  await expect(page.locator('#status')).toContainText('locked after inactivity');
  await expectAccessFocus(page);
});
