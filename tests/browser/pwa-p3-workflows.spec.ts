// Browser E2E acceptance for P3 PWA workflows: vault passphrase rotation, persistent block list &
// filtering, disputed non-crypto claim confirmation + signed completion export, offer notification
// preferences, and mounted market recovery/warning controls.
import { expect, test, type Download, type Page } from '@playwright/test';
import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const password = 'correct horse local alpha 2026';
const nextPassword = 'rotated horse local alpha 2026';

async function open(page: Page, name: string, button: 'Create a new vault' | 'Unlock', pass = password) {
  await page.locator('[name="vault"]').fill(name);
  await page.locator('[name="passphrase"]').fill(pass);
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
async function give(page: Page, buffer: Buffer) {
  await page.getByLabel('Import an offer or payment file').setInputFiles(file(buffer));
}
async function publishListing(page: Page, title: string, barterOptIn = false) {
  const form = page.locator('#listing-form');
  await form.getByLabel('Title', { exact: true }).fill(title);
  await form.getByLabel('Description', { exact: true }).fill('A locally persisted item, available for an explicit exchange.');
  await form.getByLabel('Declared value').fill('12500');
  if (barterOptIn) await form.locator('[name="barter"]').check();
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
const offerCard = (page: Page, title: string) => page.locator('#market article').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
const confirm = (page: Page, name: string) => downloaded(page, () => page.locator('.a11y-dialog').getByRole('button', { name, exact: true }).click());

test('vault passphrase rotation validates confirmation, re-encrypts storage, rejects the old passphrase and unlocks with the new one', async ({ page }) => {
  await page.goto('/');
  await open(page, 'rotate-vault', 'Create a new vault');
  await publishListing(page, 'Rotated bookshelf');
  await expect(page.locator('#listings')).toContainText('Rotated bookshelf');

  const panel = page.locator('#rotate-passphrase-panel');
  await panel.locator('summary').click();

  // Mismatched confirmation fails cleanly without changing the passphrase.
  await page.locator('#rotate-current-passphrase').fill(password);
  await page.locator('#rotate-next-passphrase').fill(nextPassword);
  await page.locator('#rotate-confirm-passphrase').fill('different passphrase 2026');
  await page.getByRole('button', { name: 'Update vault passphrase', exact: true }).click();
  await expect(page.locator('#error')).toContainText('do not match');
  await expect(page.locator('#rotate-current-passphrase')).toHaveValue('');

  // Wrong current passphrase fails cleanly.
  await page.locator('#rotate-current-passphrase').fill('wrong current passphrase 2026');
  await page.locator('#rotate-next-passphrase').fill(nextPassword);
  await page.locator('#rotate-confirm-passphrase').fill(nextPassword);
  await page.getByRole('button', { name: 'Update vault passphrase', exact: true }).click();
  await expect(page.locator('#error')).toBeVisible();

  // Valid rotation succeeds, collapses the panel, and clears all inputs.
  await page.locator('#rotate-current-passphrase').fill(password);
  await page.locator('#rotate-next-passphrase').fill(nextPassword);
  await page.locator('#rotate-confirm-passphrase').fill(nextPassword);
  await page.getByRole('button', { name: 'Update vault passphrase', exact: true }).click();
  await expect(page.locator('#status')).toContainText('Vault passphrase updated');
  await expect(panel).not.toHaveAttribute('open', '');
  await expect(page.locator('#rotate-current-passphrase')).toHaveValue('');

  // Lock and verify old passphrase fails while new passphrase unlocks with records intact.
  await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
  await expect(page.locator('#access')).toBeVisible();
  await page.locator('[name="vault"]').fill('rotate-vault');
  await page.locator('[name="passphrase"]').fill(password);
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await expect(page.locator('#error')).toBeVisible();

  await open(page, 'rotate-vault', 'Unlock', nextPassword);
  await expect(page.locator('#listings')).toContainText('Rotated bookshelf');
});

test('passphrases from 12 to 1024 UTF-8 bytes (>256 ASCII and multibyte boundaries) round-trip through backup, restore, lock, reopen and export while invalid lengths fail explicitly', async ({ page }) => {
  await page.goto('/');

  // Invalid lengths (<12 bytes, >1024 ASCII bytes, >1024 multibyte UTF-8 bytes) fail explicitly without silent truncation.
  for (const invalid of ['short-11-by', 'a'.repeat(1025), 'é'.repeat(513)]) {
    await page.locator('[name="vault"]').fill('invalid-pass-vault');
    await page.locator('[name="passphrase"]').fill(invalid);
    await page.getByRole('button', { name: 'Create a new vault', exact: true }).click();
    await expect(page.locator('#error')).toContainText('12–1024 UTF-8 bytes');
  }

  // Round-trip >256 ASCII (300 bytes) and exact 1024-byte multibyte UTF-8 (512 x 2-byte chars) passphrases.
  const cases = [
    { name: 'long-ascii', restored: 'long-ascii-restored', title: 'Long ASCII Item', pass: `${'a'.repeat(290)}-end-2026!` },
    { name: 'multibyte-1024', restored: 'multibyte-1024-restored', title: 'Multibyte 1024 Item', pass: 'é'.repeat(512) },
    { name: 'multibyte-12', restored: 'multibyte-12-restored', title: 'Multibyte 12 Item', pass: '日本語の' },
  ] as const;

  for (const entry of cases) {
    await open(page, entry.name, 'Create a new vault', entry.pass);
    await publishListing(page, entry.title);
    await expect(page.locator('#listings')).toContainText(entry.title);

    // Backup export must reject invalid length explicitly and preserve exact >256 / multibyte passphrase.
    await page.locator('#backup-password').fill('é'.repeat(513));
    await page.getByRole('button', { name: 'Download encrypted backup', exact: true }).click();
    await expect(page.locator('#error')).toContainText('12–1024 UTF-8 bytes');

    await page.locator('#backup-password').fill(entry.pass);
    const backup = await downloaded(page, () => page.getByRole('button', { name: 'Download encrypted backup', exact: true }).click());
    await expect(page.locator('#status')).toContainText('Encrypted backup downloaded');

    await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
    await expect(page.locator('#access')).toBeVisible();

    const restoreDetails = page.locator('#access details');
    if (await restoreDetails.getAttribute('open') === null) await restoreDetails.locator('summary').click();
    await page.locator('[name="restore-name"]').fill(entry.restored);
    await page.locator('[name="restore-password"]').fill(entry.pass);
    await page.locator('#restore-file').setInputFiles(file(backup));
    await page.getByRole('button', { name: 'Restore backup', exact: true }).click();
    await expect(page.locator('#status')).toContainText('Backup restored');
    await expect(page.locator('#listings')).toContainText(entry.title);

    // Lock, reopen restored vault with exact passphrase, and export encrypted backup again.
    await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
    await open(page, entry.restored, 'Unlock', entry.pass);
    await expect(page.locator('#listings')).toContainText(entry.title);

    await page.locator('#backup-password').fill(entry.pass);
    const reExported = await downloaded(page, () => page.getByRole('button', { name: 'Download encrypted backup', exact: true }).click());
    expect(reExported.byteLength).toBeGreaterThan(0);

    await page.getByRole('button', { name: 'Lock vault', exact: true }).click();
    await expect(page.locator('#access')).toBeVisible();
  }
});

test('persistent block list hides blocked peers across search, barter and lock/unlock and closes open offers', async ({ browser }) => {
  const seller = await (await browser.newContext()).newPage();
  const buyer = await (await browser.newContext()).newPage();
  for (const page of [seller, buyer]) await page.goto('/');
  await open(seller, 'block-seller', 'Create a new vault');
  await open(buyer, 'block-buyer', 'Create a new vault');
  const sellerDid = (await seller.locator('#principal').textContent())!.trim();
  const buyerDid = (await buyer.locator('#principal').textContent())!.trim();

  const listing = await publishListing(seller, 'Blocked speaker', true);
  await buyer.locator('#peer-file').setInputFiles(file(listing));
  await expect(buyer.locator('#peers')).toContainText('Blocked speaker');
  await expect(buyer.locator('#barter select').nth(1)).toContainText('Blocked speaker');

  // Buyer sends an offer; seller blocks buyer -> open offer closes locally.
  await give(seller, await makeOffer(buyer, 'Blocked speaker', '11000', 'CAD'));
  await expect(offerCard(seller, 'Blocked speaker')).toContainText('waiting for an answer');
  await seller.locator('#barter textarea').fill(buyerDid);
  await seller.locator('#barter').getByRole('button', { name: 'Save block list', exact: true }).click();
  await expect(seller.locator('#status')).toContainText('Blocked identities saved');
  await expect(offerCard(seller, 'Blocked speaker')).toContainText('Status: declined');

  // Buyer blocks seller -> retained listing disappears from peers and barter want choices, and persists across lock/unlock.
  await buyer.locator('#barter textarea').fill(sellerDid);
  await buyer.locator('#barter').getByRole('button', { name: 'Save block list', exact: true }).click();
  await expect(buyer.locator('#status')).toContainText('Blocked identities saved');
  await expect(buyer.locator('#peers')).not.toContainText('Blocked speaker');
  await expect(buyer.locator('#barter select').nth(1)).not.toContainText('Blocked speaker');

  await buyer.getByRole('button', { name: 'Lock vault', exact: true }).click();
  await open(buyer, 'block-buyer', 'Unlock');
  await expect(buyer.locator('#barter textarea')).toHaveValue(sellerDid);
  await expect(buyer.locator('#peers')).not.toContainText('Blocked speaker');
});

test('disputed CAD claim can be confirmed by the payee, completed deal exports signed proof, and offer notification preference persists', async ({ browser }) => {
  const seller = await (await browser.newContext()).newPage();
  const buyer = await (await browser.newContext()).newPage();
  for (const page of [seller, buyer]) await page.goto('/');
  await open(seller, 'dispute-seller', 'Create a new vault');
  await open(buyer, 'dispute-buyer', 'Create a new vault');

  const listing = await publishListing(seller, 'Dispute recovery desk');
  await buyer.locator('#peer-file').setInputFiles(file(listing));
  await expect(buyer.locator('#peers')).toContainText('Dispute recovery desk');

  await give(seller, await makeOffer(buyer, 'Dispute recovery desk', '12000', 'CAD'));
  const sold = offerCard(seller, 'Dispute recovery desk');
  await sold.getByRole('button', { name: 'Accept offer', exact: true }).click();
  await give(buyer, await confirm(seller, 'Accept offer'));

  const bought = offerCard(buyer, 'Dispute recovery desk');
  await expect(bought).toContainText('Agreement for');
  await expect(buyer.locator('#status')).toContainText('File processed');
  const sent = await downloaded(buyer, () => bought.getByRole('button', { name: 'Record that I sent payment' }).click());

  // Importing a payment claim before its deal arrives warns that it is only buffered in memory,
  // including when the same file is imported again before the deal arrives.
  const observer = await (await browser.newContext()).newPage();
  await observer.goto('/');
  await open(observer, 'buffer-observer', 'Create a new vault');
  await give(observer, sent);
  await expect(observer.locator('#status')).toContainText('Waiting in memory for an earlier offer or agreement file: 1 payment statement(s)');
  await give(observer, sent);
  await expect(observer.locator('#status')).toContainText('Waiting in memory for an earlier offer or agreement file: 1 payment statement(s)');

  await give(seller, sent);
  await sold.getByLabel('Reason for the dispute').selectOption('not_received');
  await sold.getByRole('button', { name: 'Open a dispute', exact: true }).click();
  await give(buyer, await confirm(seller, 'Open a dispute'));
  await expect(sold).toContainText('disputed');

  // Payee can still confirm receipt on the disputed non-crypto claim to complete the agreement.
  await sold.getByRole('button', { name: 'Confirm I received it', exact: true }).click();
  const acknowledged = await confirm(seller, 'Confirm I received it');
  const reply = await downloaded(buyer, () => give(buyer, acknowledged));
  await give(seller, reply);
  await expect(sold).toContainText('closed after the payee acknowledged receipt');

  // Completed deal exposes signed completion record download.
  await sold.getByRole('button', { name: 'Download completion record', exact: true }).click();
  const completionBuf = await confirm(seller, 'Download completion record');
  const completion = JSON.parse(completionBuf.toString()) as { format: string; signatures: unknown[] };
  expect(completion.format).toBe('classrup-deal-completion/v1');
  expect(completion.signatures).toHaveLength(2);
  await expect(seller.locator('#status')).toContainText('Signed completion record downloaded');

  // Offers notification preference toggle persists across lock/unlock and resets to default.
  const offersToggle = seller.locator('#notify-offers');
  await expect(offersToggle).toBeChecked();
  await offersToggle.uncheck();
  await seller.locator('#notifications').getByRole('button', { name: 'Save notification preferences', exact: true }).click();
  await expect(seller.locator('#status')).toContainText('Local notification preferences saved');
  await seller.getByRole('button', { name: 'Lock vault', exact: true }).click();
  await open(seller, 'dispute-seller', 'Unlock');
  await expect(seller.locator('#notify-offers')).not.toBeChecked();
  await seller.locator('#notifications').getByRole('button', { name: 'Reset notification preferences to defaults', exact: true }).click();
  await seller.locator('.a11y-dialog').getByRole('button', { name: 'Reset preferences', exact: true }).click();
  await expect(seller.locator('#notify-offers')).toBeChecked();
  await expect(seller.locator('#notify-cycles')).toBeChecked();
});

let marketFixtureBundle = '';
test.beforeAll(async () => {
  const result = await build({
    stdin: {
      contents: `
        import { mountMarket, EXCHANGE_FORMAT } from './apps/pwa/src/market.ts';
        import { mountBarter } from './apps/pwa/src/barter.ts';
        const commands = [];
        const downloads = [];
        const messages = [];
        let buffered = 0;
        let currentPolicy = { enabled: false, blockedOwners: [] };
        let failPersist = false;
        let failPostRefresh = false;
        let lastActionError = '';
        const me = 'did:key:z6Mkseller00000000000000000000000000000000000001';
        const buyer1 = 'did:key:z6Mkbuyer000000000000000000000000000000000000001';
        const buyer2 = 'did:key:z6Mkbuyer000000000000000000000000000000000000002';
        const offerFrozen1 = '0195aaaa-0000-7000-8000-000000000101';
        const offerFrozen2 = '0195aaaa-0000-7000-8000-000000000102';
        const offerNeg = '0195aaaa-0000-7000-8000-000000000103';
        const offerCrypto = '0195aaaa-0000-7000-8000-000000000104';
        const negHold = '0195aaaa-0000-7000-8000-000000000201';
        const negChanged = '0195aaaa-0000-7000-8000-000000000202';
        const dealFrozen = '0195aaaa-0000-7000-8000-000000000301';
        const dealCrypto = '0195aaaa-0000-7000-8000-000000000302';
        const listingId = '0195aaaa-0000-7000-8000-000000000401';
        const mkStmt = (stream, seq) => ({
          stream,
          envelope: { v: 1, cid: 'sha256-' + String(seq).padStart(64, '0'), type: 'classrup.bazaar.offer/v1', author: me, seq, prev: null, createdAt: '2026-12-28T00:00:00.000Z', payload: {}, sig: 'sig' },
        });
        const overview = {
          listings: [
            { listingId, listingCid: 'cid-cad', title: 'CAD Item', currency: 'CAD' },
            { listingId: '0195aaaa-0000-7000-8000-000000000402', listingCid: 'cid-btc', title: 'BTC Item', currency: 'BTC' },
          ],
          offers: [
            { id: offerFrozen1, revision: 2, title: 'Frozen Offer A', data: { localRole: 'seller', listingId, sellerId: me, buyerId: buyer1, amount: { amount: '1000', currency: 'CAD' }, status: 'frozen', dealId: dealFrozen, streamId: 's-f1', expiresAt: '2027-01-01T00:00:00.000Z', listingRevisionAtOffer: 1, listingTerms: { categoryId: 'c' } } },
            { id: offerFrozen2, revision: 2, title: 'Frozen Offer B', data: { localRole: 'seller', listingId, sellerId: me, buyerId: buyer2, amount: { amount: '1100', currency: 'CAD' }, status: 'frozen', dealId: '0195aaaa-0000-7000-8000-000000000399', streamId: 's-f2', expiresAt: '2027-01-01T00:00:00.000Z', listingRevisionAtOffer: 1, listingTerms: { categoryId: 'c' } } },
            { id: offerNeg, revision: 1, title: 'Negotiated Item', data: { localRole: 'seller', listingId, sellerId: me, buyerId: buyer1, amount: { amount: '1000', currency: 'CAD' }, status: 'rejected', decisionReason: 'countered', streamId: 's-neg', expiresAt: '2027-01-01T00:00:00.000Z', listingRevisionAtOffer: 1, listingTerms: { categoryId: 'c' } } },
            { id: offerCrypto, revision: 1, title: 'Crypto Item', data: { localRole: 'seller', listingId, sellerId: me, buyerId: buyer1, amount: { amount: '5000', currency: 'BTC' }, status: 'accepted', dealId: dealCrypto, streamId: 's-btc', expiresAt: '2027-01-01T00:00:00.000Z', listingRevisionAtOffer: 1, listingTerms: { categoryId: 'c' } } },
          ],
          negotiations: [
            { id: negHold, revision: 3, holdActive: true, data: { rootOfferId: offerNeg, status: 'frozen', frozenReason: 'hold_fork', awaiting: me, lastRoundNo: 1, lastRoundCid: 'r1', listingRevision: 1, currency: 'CAD', listingChangedSinceRound: false }, rounds: [{ roundNo: 1, proposerId: buyer1, amount: { amount: '1000', currency: 'CAD' }, statementCid: 'r1' }] },
            { id: negChanged, revision: 2, holdActive: false, data: { rootOfferId: offerNeg, status: 'open', awaiting: me, lastRoundNo: 1, lastRoundCid: 'r2', listingRevision: 1, currency: 'CAD', listingChangedSinceRound: true }, rounds: [{ roundNo: 1, proposerId: buyer1, amount: { amount: '1050', currency: 'CAD' }, statementCid: 'r2' }] },
          ],
          deals: [
            { id: dealFrozen, revision: 1, data: { status: 'open', frozen: true, contextRef: { id: offerFrozen1 }, obligations: [{ obligationId: 'ob1', payerId: buyer1, payeeId: me, amount: { amount: '1000', currency: 'CAD' }, allowedMethods: ['cash'] }], cancelSigners: [], parties: [{ did: me }, { did: buyer1 }] } },
            { id: dealCrypto, revision: 1, data: { status: 'open', contextRef: { id: offerCrypto }, obligations: [{ obligationId: 'ob2', payerId: buyer1, payeeId: me, amount: { amount: '5000', currency: 'BTC' }, asset: { kind: 'crypto', code: 'BTC', chainId: 'bitcoin-mainnet' }, allowedMethods: ['crypto'] }], cancelSigners: [], parties: [{ did: me }, { did: buyer1 }] } },
          ],
          claims: [],
          requests: [],
          statements: [mkStmt('s-f1', 1), mkStmt('s-f2', 2), mkStmt('s-neg', 3)],
        };
        export async function start() {
          const view = mountMarket({
            container: document.getElementById('market'),
            me,
            async query(name) {
              if (name === 'market.pwa.overview') return overview;
              if (name === 'commerce.statement.diagnostics') return { buffered };
              return { listings: false, offers: false, negotiations: false, payments: false, coordinations: false, notifications: false };
            },
            async command(name, input) {
              commands.push({ name, input });
              if (name === 'commerce.statement.ingest') { buffered++; return { outcome: 'buffered' }; }
              return {};
            },
            async action(fn) { await fn(); },
            message(text) { messages.push(text); },
            download(name, content) { downloads.push({ name, content }); },
          });
          await view.refresh();
          mountBarter({
            container: document.getElementById('barter'),
            session: { principal: me, identity: { principal: me, sign: async () => new Uint8Array(64), lock() {} } },
            async query() { return { own: [], retained: [], wants: [], coordinations: [], holds: [], unsentListingIds: [] }; },
            async command() { return {}; },
            async action(fn) { try { await fn(); } catch (err) { lastActionError = err instanceof Error ? err.message : String(err); } },
            message(text) { messages.push(text); },
            download() {},
            setMatchingPolicy(p) { currentPolicy = p; },
            async saveBlockedOwners() { if (failPersist) throw new Error('PERSIST_FAILED'); },
            async afterBlockedOwnersSaved() { if (failPostRefresh) throw new Error('RATE_LIMITED'); },
          });
          return { commands, downloads, messages, EXCHANGE_FORMAT };
        }
        export function setBlockFailureMode(persist, refresh) { failPersist = persist; failPostRefresh = refresh; lastActionError = ''; }
        export function inspect() { return { commands, downloads, messages, currentPolicy, lastActionError }; }
      `,
      loader: 'ts',
      resolveDir: fileURLToPath(new URL('../../', import.meta.url)),
    },
    bundle: true,
    platform: 'browser',
    target: 'es2022',
    format: 'iife',
    globalName: '__marketP3Test',
    write: false,
  });
  marketFixtureBundle = result.outputFiles[0]!.text;
});

test('market UI renders crypto warnings, frozen offer/negotiation/deal recovery controls, listing-changed guard, and barter block-policy retention on post-commit refresh failure', async ({ page }) => {
  const production = await page.request.get('/');
  expect(production.ok()).toBe(true);
  const html = '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Market P3</title>'
    + '<script defer src="/__market_p3_test.js"></script></head><body><main id="market"></main><section id="barter"></section></body></html>';
  await page.route('**/__market_p3_test.html', route => route.fulfill({
    status: 200,
    headers: { ...production.headers(), 'content-length': String(Buffer.byteLength(html)) },
    body: html,
  }));
  await page.route('**/__market_p3_test.js', route => route.fulfill({ contentType: 'application/javascript', body: marketFixtureBundle }));
  await page.goto('/__market_p3_test.html');
  await page.evaluate(() => (window as unknown as { __marketP3Test: { start(): Promise<void> } }).__marketP3Test.start());

  const market = page.locator('#market');
  // Reactive crypto warning on offer form.
  const offerCryptoWarn = market.getByText('No blockchain verifier is configured in this alpha. Crypto payment claims stay unverified');
  await expect(offerCryptoWarn).toBeHidden();
  await market.getByLabel('Listing to make an offer on').selectOption('cid-btc');
  await expect(offerCryptoWarn).toBeVisible();
  await market.getByLabel('Offer currency').selectOption('CAD');
  await expect(offerCryptoWarn).toBeHidden();

  // Open crypto deal displays no-verifier notice.
  await expect(offerCard(page, 'Crypto Item')).toContainText('No blockchain verifier is configured in this alpha. A crypto payment claim cannot complete this agreement automatically');

  // Frozen deal displays paused notice and hides deal cancellation controls.
  const frozenCardA = offerCard(page, 'Frozen Offer A');
  await expect(frozenCardA).toContainText('This agreement is frozen while a conflict is unresolved');
  await expect(frozenCardA.getByRole('button', { name: 'Cancel agreement' })).toHaveCount(0);

  // Seller resolves frozen offer conflict: invokes resolve_conflict and downloads dropped + kept files.
  await frozenCardA.getByRole('button', { name: 'Keep this offer and drop conflicts', exact: true }).click();
  await page.locator('.a11y-dialog').getByRole('button', { name: 'Keep this offer and drop conflicts', exact: true }).click();
  const afterResolve = await page.evaluate(() => (window as unknown as { __marketP3Test: { inspect(): { commands: { name: string; input: unknown }[]; downloads: { name: string }[]; messages: string[] } } }).__marketP3Test.inspect());
  expect(afterResolve.commands.some(c => c.name === 'bazaar.offer.resolve_conflict')).toBe(true);
  expect(afterResolve.downloads.length).toBeGreaterThanOrEqual(2);
  expect(afterResolve.messages.some(m => m.includes('Conflict resolved'))).toBe(true);

  // Frozen negotiation with active hold exposes Keep and Discard; changed open negotiation disables Accept.
  const negCard = offerCard(page, 'Negotiated Item');
  await expect(negCard.getByRole('button', { name: 'Keep this negotiation', exact: true })).toBeVisible();
  await expect(negCard.getByRole('button', { name: 'Discard frozen negotiation', exact: true })).toBeVisible();
  await expect(negCard).toContainText('The listing changed during this negotiation');
  await expect(negCard.getByRole('button', { name: 'Accept latest amount', exact: true })).toBeDisabled();

  await negCard.getByRole('button', { name: 'Keep this negotiation', exact: true }).click();
  await page.locator('.a11y-dialog').getByRole('button', { name: 'Keep this negotiation', exact: true }).click();
  const afterKeep = await page.evaluate(() => (window as unknown as { __marketP3Test: { inspect(): { commands: { name: string }[] } } }).__marketP3Test.inspect());
  expect(afterKeep.commands.some(c => c.name === 'bazaar.negotiation.keep_frozen')).toBe(true);

  // Barter block list rolls back on persistence failure, but retains committed policy if only post-commit refresh fails.
  const validPeerDid = 'did:key:z6MkiTBz1ymuepAQ4HEHYSF1H8quG5GLVVQR3djdX3mDooWp';
  type FixtureApi = { setBlockFailureMode(p: boolean, r: boolean): void; inspect(): { currentPolicy: { blockedOwners: string[] }; lastActionError: string } };
  await page.evaluate(() => (window as unknown as { __marketP3Test: FixtureApi }).__marketP3Test.setBlockFailureMode(true, false));
  await page.locator('#barter textarea').fill(validPeerDid);
  await page.locator('#barter').getByRole('button', { name: 'Save block list', exact: true }).click();
  const afterPersistFail = await page.evaluate(() => (window as unknown as { __marketP3Test: FixtureApi }).__marketP3Test.inspect());
  expect(afterPersistFail.lastActionError).toBe('PERSIST_FAILED');
  expect(afterPersistFail.currentPolicy.blockedOwners).toEqual([]);

  await page.evaluate(() => (window as unknown as { __marketP3Test: FixtureApi }).__marketP3Test.setBlockFailureMode(false, true));
  await page.locator('#barter').getByRole('button', { name: 'Save block list', exact: true }).click();
  const afterRefreshFail = await page.evaluate(() => (window as unknown as { __marketP3Test: FixtureApi }).__marketP3Test.inspect());
  expect(afterRefreshFail.lastActionError).toBe('RATE_LIMITED');
  expect(afterRefreshFail.currentPolicy.blockedOwners).toEqual([validPeerDid]);
});
