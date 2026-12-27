import { expect, test } from '@playwright/test';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

interface CurrencyFixture {
  start(): Promise<void>;
  refreshTitles(): Promise<void>;
  removeDollarListing(): Promise<void>;
}
type FixtureWindow = Window & { __offerCurrencyTest: CurrencyFixture };
let bundle = '';

test.beforeAll(async () => {
  // Mount the real offer form against a synthetic read-only overview. No offer is signed.
  const result = await build({ stdin: { contents: `
    import { mountMarket } from './apps/pwa/src/market.ts';
    let listings = [
      { listingId: 'eur', listingCid: 'e', title: 'Euro item', currency: 'EUR' },
      { listingId: 'usd', listingCid: 'u', title: 'Dollar item', currency: 'USD' },
      { listingId: 'unknown', listingCid: 'x', title: 'Unknown item', currency: 'ZZZ' },
    ];
    let view;
    export async function start() {
      view = mountMarket({ container: document.getElementById('market'), me: 'synthetic',
        query: async name => name === 'market.pwa.overview' ? { listings, offers: [] } : {},
        command: async () => { throw new Error('Currency selection must not sign or dispatch an offer'); },
        action: async fn => fn(), message() {}, download() {},
      });
      await view.refresh();
    }
    export async function refreshTitles() {
      listings = listings.map(item => ({ ...item, title: item.title + ' updated' }));
      await view.refresh();
    }
    export async function removeDollarListing() {
      listings = listings.filter(item => item.listingCid !== 'u');
      await view.refresh();
    }
  `, loader: 'ts', resolveDir: fileURLToPath(new URL('../../', import.meta.url)) },
  bundle: true, platform: 'browser', target: 'es2022', format: 'iife', globalName: '__offerCurrencyTest', write: false });
  bundle = result.outputFiles[0]!.text;
});

test('the offer currency follows the listing, preserves an explicit choice, and clears when unavailable', async ({ page }) => {
  const production = await page.request.get('/');
  expect(production.ok()).toBe(true);
  const html = '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Offer currency acceptance</title>'
    + '<script defer src="/__offer_currency_test.js"></script></head><body><main id="market"></main></body></html>';
  await page.route('**/__offer_currency_test.html', route => route.fulfill({ status: 200,
    headers: { ...production.headers(), 'content-length': String(Buffer.byteLength(html)) }, body: html }));
  await page.route('**/__offer_currency_test.js', route => route.fulfill({ contentType: 'application/javascript', body: bundle }));
  await page.goto('/__offer_currency_test.html');
  await page.evaluate(() => (window as unknown as FixtureWindow).__offerCurrencyTest.start());
  const market = page.locator('#market');
  const listing = market.getByLabel('Listing to make an offer on');
  const currency = market.getByLabel('Offer currency');

  await listing.selectOption('e');
  await expect(currency).toHaveValue('EUR');
  // Alternative currencies remain available by explicit choice.
  await currency.selectOption('BTC');
  await page.evaluate(() => (window as unknown as FixtureWindow).__offerCurrencyTest.refreshTitles());
  await expect(currency).toHaveValue('BTC');
  await listing.selectOption('u');
  await expect(currency).toHaveValue('USD');
  await page.evaluate(() => (window as unknown as FixtureWindow).__offerCurrencyTest.removeDollarListing());
  await expect(listing).toHaveValue('');
  await expect(currency).toHaveValue('');
  await listing.selectOption('x');
  await expect(currency).toHaveValue('');
  expect(await currency.evaluate(element => (element as HTMLSelectElement).validity.valueMissing)).toBe(true);
  await currency.selectOption('EUR');
  await expect(currency).toHaveValue('EUR');
  await listing.selectOption('');
  await expect(currency).toHaveValue('');
});
