// Mobile (320px/390px) responsive layout, >=44x44px touch targets, keyboard focus restoration,
// and clipboard/download fallbacks across offers, counteroffers, payments, disputes, export, and listing editing.
import { expect, test, type Download, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';

const password = 'correct horse mobile ux polish 2026';

async function open(page: Page, name: string, button: 'Create a new vault' | 'Unlock') {
  await page.locator('[name="vault"]').fill(name);
  await page.locator('[name="passphrase"]').fill(password);
  await page.getByRole('button', { name: button, exact: true }).click();
  await expect(page.locator('#status')).toHaveText(/Vault unlocked/);
}

async function downloaded(page: Page, trigger: () => Promise<unknown>): Promise<Buffer> {
  const pending = page.waitForEvent('download').catch(async (error: Error) => {
    const shown = await page.locator('#status, #error').allTextContents().catch(() => []);
    throw new Error(`${error.message}\nApp showed: ${JSON.stringify(shown)}`);
  });
  const [download] = await Promise.all([pending, trigger()]) as [Download, unknown];
  return readFile((await download.path())!);
}

const file = (buffer: Buffer) => ({ name: 'exchange.json', mimeType: 'application/json', buffer });

async function publishListing(page: Page, title: string) {
  const form = page.locator('#listing-form');
  await form.getByLabel('Title', { exact: true }).fill(title);
  await form.getByLabel('Description', { exact: true }).fill('A locally persisted item ready for mobile viewport verification.');
  await form.getByLabel('Declared value').fill('12500');
  await form.getByRole('button', { name: 'Save local draft' }).click();
  const card = page.locator('#listings article').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
  return downloaded(page, () => card.getByRole('button', { name: 'Publish signed file', exact: true }).click());
}

async function makeOffer(page: Page, listing: string, amount: string, currency: string) {
  const market = page.locator('#market');
  await market.getByLabel('Listing to make an offer on').selectOption({ label: listing });
  await market.getByLabel('Offer amount').fill(amount);
  await market.getByLabel('Offer currency').selectOption(currency);
  return downloaded(page, () => market.getByRole('button', { name: 'Make offer', exact: true }).click());
}

async function give(page: Page, buffer: Buffer) {
  await page.getByLabel('Import an offer or payment file').setInputFiles(file(buffer));
}

const offerCard = (page: Page, title: string) =>
  page.locator('#market article').filter({ has: page.getByRole('heading', { name: title, exact: true }) });

const confirm = (page: Page, name: string) =>
  downloaded(page, () => page.locator('.a11y-dialog').getByRole('button', { name, exact: true }).click());

async function assertMobileViewportClean(page: Page, label: string) {
  const audit = await page.evaluate(() => {
    const overflow = document.documentElement.scrollWidth > window.innerWidth;
    const selector = 'button, a[href], input:not([type="hidden"]), select, textarea, summary';
    const targetFailures: Array<{ tag: string; text: string; width: number; height: number }> = [];
    const clippedControls: Array<{ tag: string; text: string; right: number; viewport: number }> = [];
    for (const el of document.querySelectorAll(selector)) {
      const htmlEl = el as HTMLElement;
      if (htmlEl.closest('[hidden]') || htmlEl.hidden) continue;
      const closedDetails = htmlEl.closest('details:not([open])');
      if (closedDetails && htmlEl.closest('summary')?.parentElement !== closedDetails) continue;
      const style = getComputedStyle(htmlEl);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      if (htmlEl.classList.contains('skip') && document.activeElement !== htmlEl) continue;
      let rect = htmlEl.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      const tag = htmlEl.tagName.toLowerCase();
      const type = (htmlEl as HTMLInputElement).type?.toLowerCase();
      if (tag === 'input' && (type === 'checkbox' || type === 'radio')) {
        const closestLabel = htmlEl.closest('label');
        if (closestLabel) rect = closestLabel.getBoundingClientRect();
      }
      const text = (htmlEl.textContent ?? htmlEl.getAttribute('name') ?? htmlEl.id ?? '').trim().slice(0, 48);
      if (rect.width < 43.5 || rect.height < 43.5) {
        targetFailures.push({ tag, text, width: Math.round(rect.width * 10) / 10, height: Math.round(rect.height * 10) / 10 });
      }
      if (rect.right > window.innerWidth + 1) {
        clippedControls.push({ tag, text, right: Math.round(rect.right * 10) / 10, viewport: window.innerWidth });
      }
    }
    return {
      overflow,
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      targetFailures,
      clippedControls,
    };
  });
  expect(audit.overflow, `${label}: scrollWidth=${audit.scrollWidth} > innerWidth=${audit.innerWidth}`).toBe(false);
  expect(audit.targetFailures, `${label}: undersized touch targets`).toEqual([]);
  expect(audit.clippedControls, `${label}: controls clipped past viewport right edge`).toEqual([]);
}

test('390x844 and 320x640 mobile viewports have zero horizontal overflow and >=44px targets across offers, reconfirm, counteroffers, crypto payments, disputes, export, and listing editing', async ({ browser }) => {
  const sellerCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const buyerCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const seller = await sellerCtx.newPage();
  const buyer = await buyerCtx.newPage();

  // Exercise clipboard fallback gracefully when navigator.clipboard is unavailable or denied.
  await buyer.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: () => Promise.reject(new DOMException('Denied', 'NotAllowedError')) },
    });
  });

  for (const page of [seller, buyer]) await page.goto('/');
  await open(seller, 'mobile-seller', 'Create a new vault');
  await open(buyer, 'mobile-buyer', 'Create a new vault');

  const desk = await publishListing(seller, 'Compact standing desk');
  const synth = await publishListing(seller, 'Portable synth');
  await buyer.locator('#peer-file').setInputFiles(file(desk));
  await buyer.locator('#peer-file').setInputFiles(file(synth));
  await expect(buyer.locator('#peers')).toContainText('Compact standing desk');
  await expect(buyer.locator('#peers')).toContainText('Portable synth');

  // 1. Listing editor on 390px and 320px + Escape/Cancel focus restoration.
  const deskCard = seller.locator('#listings article').filter({ has: seller.getByRole('heading', { name: 'Compact standing desk', exact: true }) });
  const editDesk = deskCard.getByRole('button', { name: 'Edit listing', exact: true });
  await editDesk.click();
  await expect(seller.locator('#listing-editor')).toBeVisible();
  await assertMobileViewportClean(seller, 'seller 390px listing-editor open');
  await seller.setViewportSize({ width: 320, height: 640 });
  await assertMobileViewportClean(seller, 'seller 320px listing-editor open');
  await seller.keyboard.press('Escape');
  await expect(seller.locator('#listing-editor')).toBeHidden();
  await expect(editDesk).toBeFocused();
  await seller.setViewportSize({ width: 390, height: 844 });

  // 2. Material-change reconfirmation diff on 390px and 320px mobile viewports.
  await give(seller, await makeOffer(buyer, 'Compact standing desk', '11000', 'CAD'));
  await editDesk.click();
  await seller.locator('#listing-editor').getByLabel('Edit condition', { exact: true }).selectOption('fair');
  await seller.locator('#listing-editor').getByLabel('Edit declared value (minor units)', { exact: true }).fill('14000');
  await seller.locator('#listing-editor').getByRole('button', { name: 'Save listing changes', exact: true }).click();
  await expect(seller.locator('#listing-editor')).toBeHidden();
  const updatedDesk = await downloaded(seller, () => deskCard.getByRole('button', { name: 'Publish changes', exact: true }).click());
  await buyer.locator('#peer-file').setInputFiles(file(updatedDesk));
  await expect(offerCard(buyer, 'Compact standing desk')).toContainText('Condition: Good → Fair');

  await assertMobileViewportClean(buyer, 'buyer 390px reconfirm diff');
  await buyer.setViewportSize({ width: 320, height: 640 });
  await assertMobileViewportClean(buyer, 'buyer 320px reconfirm diff');
  await buyer.setViewportSize({ width: 390, height: 844 });

  // Reconfirm dialog at 320px width: zero overflow, Escape restores focus, Confirm restores focus to replacement card.
  await buyer.setViewportSize({ width: 320, height: 640 });
  const buyerDesk = offerCard(buyer, 'Compact standing desk');
  const reconfirmBtn = buyerDesk.getByRole('button', { name: 'Reconfirm offer', exact: true });
  await reconfirmBtn.click();
  await expect(buyer.locator('.a11y-dialog')).toBeVisible();
  await assertMobileViewportClean(buyer, 'buyer 320px reconfirm dialog open');
  await buyer.keyboard.press('Escape');
  await expect(reconfirmBtn).toBeFocused();
  await reconfirmBtn.click();
  const reconfirmed = await confirm(buyer, 'Reconfirm offer');
  const buyerNewDesk = buyer.locator('#market article').filter({ hasText: 'Status: waiting for an answer' });
  await expect(buyerNewDesk.getByRole('heading', { name: 'Compact standing desk', exact: true })).toBeFocused();
  await buyer.setViewportSize({ width: 390, height: 844 });
  await give(seller, reconfirmed);
  await expect(seller.locator('#status')).toHaveText('File processed.');

  // 3. Crypto counter-offer, payment request with long address, clipboard fallback, 64-char txRef, and dispute dialog at 320px & 390px.
  await give(seller, await makeOffer(buyer, 'Portable synth', '40000', 'BTC'));
  const sellerSynth = offerCard(seller, 'Portable synth');
  await sellerSynth.getByLabel('Counter-offer amount').fill('48000');
  await give(buyer, await downloaded(seller, () => sellerSynth.getByRole('button', { name: 'Send counter-offer' }).click()));
  const buyerSynth = offerCard(buyer, 'Portable synth');
  await buyerSynth.getByRole('button', { name: 'Accept latest amount', exact: true }).click();
  const agreed = await confirm(buyer, 'Accept latest amount');
  const reply = await downloaded(seller, () => give(seller, agreed));
  await give(buyer, reply);
  await expect(buyerSynth).toContainText('Agreement for');

  await sellerSynth.getByLabel('Your receiving address').fill('bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq');
  await give(buyer, await downloaded(seller, () => sellerSynth.getByRole('button', { name: 'Create payment request' }).click()));
  await expect(buyerSynth).toContainText('bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq');

  // Clipboard fallback announces clear guidance without erroring.
  const copyBtn = buyerSynth.getByRole('button', { name: 'Copy address', exact: true });
  await copyBtn.click();
  await expect(buyer.locator('#status')).toContainText('Automatic copy is unavailable');
  await expect(buyer.locator('#error')).toBeHidden();

  await buyerSynth.getByLabel('Reference or transaction ID').fill('b'.repeat(64));
  await buyerSynth.getByLabel('I copied this transaction ID from my own wallet').check();
  await give(seller, await downloaded(buyer, () => buyerSynth.getByRole('button', { name: 'Record that I sent payment' }).click()));
  await expect(sellerSynth).toContainText('bbbbbbbb');

  // Verify 390px and 320px layouts with active deals, crypto addresses, 64-char txRefs, dispute controls, and download fallback bar.
  for (const width of [390, 320]) {
    await seller.setViewportSize({ width, height: 844 });
    await buyer.setViewportSize({ width, height: 844 });
    await assertMobileViewportClean(seller, `seller ${width}px full market + crypto claim + dispute`);
    await assertMobileViewportClean(buyer, `buyer ${width}px full market + crypto request + txRef`);
  }

  // Dispute confirmation dialog: Escape restores focus to Open a dispute button; Confirm focuses updated card heading.
  const disputeBtn = sellerSynth.getByRole('button', { name: 'Open a dispute', exact: true });
  await disputeBtn.click();
  await expect(seller.locator('.a11y-dialog')).toBeVisible();
  await assertMobileViewportClean(seller, 'seller 320px dispute dialog open');
  await seller.keyboard.press('Escape');
  await expect(disputeBtn).toBeFocused();
  await disputeBtn.click();
  await confirm(seller, 'Open a dispute');
  await expect(sellerSynth).toContainText('disputed');
  await expect(sellerSynth.getByRole('heading', { name: 'Portable synth', exact: true })).toBeFocused();

  // 4. Data export preserves focus on Export button and surfaces accessible direct download fallback that clears on lock.
  const exportBtn = seller.getByRole('button', { name: 'Export all my data', exact: true });
  await exportBtn.focus();
  await downloaded(seller, () => seller.keyboard.press('Enter'));
  await expect(seller.locator('#status')).toHaveText('Data export downloaded.');
  await expect(exportBtn).toBeFocused();
  const fallback = seller.locator('#download-fallback');
  await expect(fallback).toBeVisible();
  await expect(fallback.getByRole('link', { name: /Save classrup-export-/ })).toBeVisible();
  await assertMobileViewportClean(seller, 'seller 320px after data export with download fallback');

  await seller.getByRole('button', { name: 'Lock vault', exact: true }).click();
  await expect(fallback).toBeHidden();
  await expect(fallback).toBeEmpty();
});

test('320px German locale stays overflow-free and archive confirmation + download fallback dismiss preserve keyboard focus', async ({ browser }) => {
  // 1. Archive confirmation dialog focus restoration on Escape, Cancel, and Confirm + fallback dismiss focus.
  const enCtx = await browser.newContext({ viewport: { width: 320, height: 640 } });
  const page = await enCtx.newPage();
  await page.goto('/');
  await open(page, 'archive-focus', 'Create a new vault');
  await publishListing(page, 'Bookshelf');
  const card = page.locator('#listings article').filter({ has: page.getByRole('heading', { name: 'Bookshelf', exact: true }) });
  const archiveBtn = card.getByRole('button', { name: 'Archive', exact: true });

  await archiveBtn.click();
  await expect(page.locator('.a11y-dialog')).toBeVisible();
  await assertMobileViewportClean(page, '320px archive confirmation dialog');
  await page.keyboard.press('Escape');
  await expect(archiveBtn).toBeFocused();

  await archiveBtn.click();
  await page.locator('.a11y-dialog').getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(archiveBtn).toBeFocused();

  await archiveBtn.click();
  await confirm(page, 'Archive listing');
  await expect(card).toContainText('archived');
  await expect(card.getByRole('heading', { name: 'Bookshelf', exact: true })).toBeFocused();

  const dismissBtn = page.locator('#download-fallback').getByRole('button', { name: 'Dismiss', exact: true });
  await dismissBtn.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#download-fallback')).toBeHidden();
  await expect(page.locator('#vault-title')).toBeFocused();
  await expect(page.locator('#error')).toBeHidden();

  // 2. German locale (longer compound words) at 320x640 has zero overflow and >= 44px hit targets.
  const deCtx = await browser.newContext({ viewport: { width: 320, height: 640 }, locale: 'de-DE' });
  const dePage = await deCtx.newPage();
  await dePage.goto('/');
  await expect(dePage.locator('html')).toHaveAttribute('lang', 'de');
  await assertMobileViewportClean(dePage, 'de-DE 320px unlock view');
  await dePage.locator('[name="vault"]').fill('de-mobile');
  await dePage.locator('[name="passphrase"]').fill(password);
  await dePage.getByRole('button', { name: 'Neuen Tresor anlegen', exact: true }).click();
  await expect(dePage.locator('#workspace')).toBeVisible();
  await assertMobileViewportClean(dePage, 'de-DE 320px unlocked workspace');
  await expect(dePage.locator('#error')).toBeHidden();
});
