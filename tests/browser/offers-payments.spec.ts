// F01.S04 / F09.S01 wiring: two vaults in separate browser contexts trade only through downloaded signed files.
import { expect, test, type Download, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';

const password = 'correct horse local alpha 2026';

async function open(page: Page, name: string, button: 'Create a new vault' | 'Unlock') {
  await page.locator('[name="vault"]').fill(name);
  await page.locator('[name="passphrase"]').fill(password);
  await page.getByRole('button', { name: button, exact: true }).click();
  await expect(page.locator('#status')).toHaveText(/Vault unlocked/);
}
async function downloaded(page: Page, trigger: () => Promise<unknown>): Promise<Buffer> {
  // On a timeout, say what the app showed: a refused action and a lost download need different fixes.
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
async function publishListing(page: Page, title: string) {
  const form = page.locator('#listing-form');
  await form.getByLabel('Title', { exact: true }).fill(title);
  await form.getByLabel('Description', { exact: true }).fill('A locally persisted item, available for an explicit exchange.');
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
const offerCard = (page: Page, title: string) => page.locator('#market article').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
const confirm = (page: Page, name: string) => downloaded(page, () => page.locator('.a11y-dialog').getByRole('button', { name, exact: true }).click());

test('offer, counter-offer, acceptance, payment record and acknowledgement travel between two vaults as signed files', async ({ browser }) => {
  const seller = await (await browser.newContext()).newPage();
  const buyer = await (await browser.newContext()).newPage();
  for (const page of [seller, buyer]) await page.goto('/');
  await open(seller, 'seller', 'Create a new vault');
  await open(buyer, 'buyer', 'Create a new vault');

  for (const title of ['Trading bicycle', 'Trading camera']) {
    const listing = await publishListing(seller, title);
    await buyer.locator('#peer-file').setInputFiles(file(listing));
    await expect(buyer.locator('#peers')).toContainText(title);
  }

  // Cash: offer, accept, record, acknowledge.
  await give(seller, await makeOffer(buyer, 'Trading bicycle', '11000', 'CAD'));
  const sold = offerCard(seller, 'Trading bicycle');
  await expect(sold).toContainText('waiting for an answer');
  await expect(seller.locator('#notifications')).toContainText('Someone made an offer on your listing.');
  await sold.getByRole('button', { name: 'Accept offer', exact: true }).click();
  const accepted = await confirm(seller, 'Accept offer');
  await expect(sold).toContainText('Status: accepted');
  await expect(sold).toContainText('Agreement for');

  const bought = offerCard(buyer, 'Trading bicycle');
  await give(buyer, accepted);
  await expect(bought).toContainText('Status: accepted');
  await expect(bought).toContainText('Agreement for');
  await expect(buyer.locator('#notifications')).toContainText('A deal was opened with you.');
  const sent = await downloaded(buyer, () => bought.getByRole('button', { name: 'Record that I sent payment' }).click());
  await expect(bought).toContainText('the payer says it was sent. Not verified.');

  // A restart must not lose the statement chain positions that later files depend on.
  await buyer.getByRole('button', { name: 'Lock vault', exact: true }).click();
  await open(buyer, 'buyer', 'Unlock');

  await give(seller, sent);
  await expect(seller.locator('#notifications')).toContainText('Payment reported, not verified');
  await expect(sold).toContainText('the payer says it was sent. Not verified.');
  await sold.getByRole('button', { name: 'Confirm I received it', exact: true }).click();
  const acknowledged = await confirm(seller, 'Confirm I received it');
  await expect(sold).toContainText('the payee says it was received.');
  const completed = await downloaded(buyer, () => give(buyer, acknowledged));
  await expect(bought).toContainText('the payee says it was received.');
  await expect(bought).toContainText('closed after the payee acknowledged receipt');
  await expect(buyer.locator('#notifications')).toContainText('The other party acknowledged receiving your payment.');
  // Files are cumulative: statements already held must not be reported as failures.
  await expect(buyer.locator('#status')).toHaveText('File processed. A reply file was downloaded; send it back.');
  await give(seller, completed);
  await expect(sold).toContainText('closed after the payee acknowledged receipt');
  await expect(seller.locator('#status')).toHaveText('File processed.');

  // Crypto: counter-offer, buyer accepts the round, payee requests payment, claim stays unverified.
  await give(seller, await makeOffer(buyer, 'Trading camera', '40000', 'BTC'));
  const camera = offerCard(seller, 'Trading camera');
  await camera.getByLabel('Counter-offer amount').fill('50000');
  const countered = await downloaded(seller, () => camera.getByRole('button', { name: 'Send counter-offer' }).click());
  const wanted = offerCard(buyer, 'Trading camera');
  await give(buyer, countered);
  await expect(buyer.locator('#notifications')).toContainText('You received a counter-offer.');
  await wanted.getByRole('button', { name: 'Accept latest amount', exact: true }).click();
  const agreed = await confirm(buyer, 'Accept latest amount');
  const reply = await downloaded(seller, () => give(seller, agreed));
  await expect(camera).toContainText('Agreement for');
  await give(buyer, reply);
  await expect(wanted).toContainText('Agreement for');

  await camera.getByLabel('Your receiving address').fill('bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq');
  const request = await downloaded(seller, () => camera.getByRole('button', { name: 'Create payment request' }).click());
  await give(buyer, request);
  await expect(wanted).toContainText('Address: bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq');
  await expect(wanted).toContainText('Not verified');
  await wanted.getByLabel('Reference or transaction ID').fill('a'.repeat(64));
  // Without a chain verifier the payer has to vouch for the transaction ID.
  await wanted.getByRole('button', { name: 'Record that I sent payment' }).click();
  await expect(buyer.locator('#error')).toContainText('Confirm that you copied the transaction ID');
  await wanted.getByLabel('I copied this transaction ID from my own wallet').check();
  const claimed = await downloaded(buyer, () => wanted.getByRole('button', { name: 'Record that I sent payment' }).click());
  await give(seller, claimed);
  await expect(camera).toContainText('the payer says it was sent. Not verified.');
  await expect(camera.getByRole('button', { name: 'Confirm I received it' })).toHaveCount(0);

  // No local subscriber is left failing on the new events.
  for (const page of [seller, buyer]) await expect(page.locator('#notification-delivery-status')).toBeEmpty();

  // The new record types survive an encrypted backup restored into a new, empty vault.
  await seller.locator('#backup-password').fill(password);
  const backup = await downloaded(seller, () => seller.getByRole('button', { name: 'Download encrypted backup' }).click());
  // Exercises the >64 KiB signed backup envelope path that previously crashed WebKit/libgcrypt.
  expect(backup.length).toBeGreaterThan(65_536);
  await seller.getByRole('button', { name: 'Lock vault', exact: true }).click();
  await seller.locator('#access details summary').click();
  await seller.locator('[name="restore-name"]').fill('restored');
  await seller.locator('[name="restore-password"]').fill(password);
  await seller.locator('#restore-file').setInputFiles(file(backup));
  await seller.getByRole('button', { name: 'Restore backup', exact: true }).click();
  await expect(seller.locator('#status')).toContainText('Backup restored');
  await expect(offerCard(seller, 'Trading bicycle')).toContainText('the payee says it was received.');
  await expect(offerCard(seller, 'Trading camera')).toContainText('Address: bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq');
  await expect(seller.locator('#error')).toBeHidden();

  // CTR-IOX-001 IOX-1: the full export of a vault that holds offers, deals and sent statements.
  const exported = await downloaded(seller, () => seller.getByRole('button', { name: 'Export all my data', exact: true }).click());
  const { counts } = JSON.parse(exported.toString().split('\n')[0]!) as { counts: Record<string, number> };
  for (const section of ['bazaar.offers', 'commerce.deals', 'pwa.statements']) expect(counts[section], section).toBeGreaterThan(0);
});

async function agree(seller: Page, buyer: Page, title: string, currency: string) {
  await buyer.locator('#peer-file').setInputFiles(file(await publishListing(seller, title)));
  await expect(buyer.locator('#peers')).toContainText(title);
  await give(seller, await makeOffer(buyer, title, '9000', currency));
  await offerCard(seller, title).getByRole('button', { name: 'Accept offer', exact: true }).click();
  await give(buyer, await confirm(seller, 'Accept offer'));
  await expect(offerCard(buyer, title)).toContainText('Agreement for');
}

test('CTR-UX-001:UX-2 a payment dispute, a mutual deal cancellation and a payment request cancellation travel as signed files', async ({ browser }) => {
  const seller = await (await browser.newContext()).newPage();
  const buyer = await (await browser.newContext()).newPage();
  for (const page of [seller, buyer]) await page.goto('/');
  await open(seller, 'seller', 'Create a new vault');
  await open(buyer, 'buyer', 'Create a new vault');

  await agree(seller, buyer, 'Disputed lamp', 'CAD');
  const lamp = offerCard(seller, 'Disputed lamp');
  await expect(lamp).toContainText('(exact, as signed)');
  const sent = await downloaded(buyer, () => offerCard(buyer, 'Disputed lamp').getByRole('button', { name: 'Record that I sent payment' }).click());
  await expect(offerCard(buyer, 'Disputed lamp')).toContainText('Waiting for the other person.');
  await give(seller, sent);
  await lamp.getByLabel('Reason for the dispute').selectOption('not_received');
  await lamp.getByRole('button', { name: 'Open a dispute', exact: true }).click();
  await give(buyer, await confirm(seller, 'Open a dispute'));
  await expect(lamp).toContainText('disputed');
  await expect(offerCard(buyer, 'Disputed lamp')).toContainText('disputed');

  await agree(seller, buyer, 'Cancelled chair', 'CAD');
  const chair = offerCard(seller, 'Cancelled chair');
  const theirs = offerCard(buyer, 'Cancelled chair');
  await chair.getByRole('button', { name: 'Cancel agreement', exact: true }).click();
  await give(buyer, await confirm(seller, 'Cancel agreement'));
  await expect(chair).toContainText('You asked to cancel.');
  await expect(theirs).toContainText('The other person asked to cancel this agreement.');
  await theirs.getByRole('button', { name: 'Agree to cancel', exact: true }).click();
  await give(seller, await confirm(buyer, 'Agree to cancel'));
  for (const card of [chair, theirs]) await expect(card).toContainText(/Agreement for .*: cancelled/);

  await agree(seller, buyer, 'Crypto clock', 'BTC');
  const clock = offerCard(seller, 'Crypto clock');
  await clock.getByLabel('Your receiving address').fill('bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq');
  await give(buyer, await downloaded(seller, () => clock.getByRole('button', { name: 'Create payment request' }).click()));
  await expect(offerCard(buyer, 'Crypto clock')).toContainText('waiting for a payment record');
  await clock.getByRole('button', { name: 'Cancel payment request', exact: true }).click();
  await give(buyer, await confirm(seller, 'Cancel payment request'));
  for (const card of [clock, offerCard(buyer, 'Crypto clock')]) await expect(card).toContainText(/Payment request .*: cancelled/);
  for (const page of [seller, buyer]) await expect(page.locator('#error')).toBeHidden();
});

test('PS-011-04.R03 buyer inspects materially changed listing terms, reconfirms with signed file, and seller accepts', async ({ browser }) => {
  const seller = await (await browser.newContext()).newPage();
  const buyer = await (await browser.newContext()).newPage();
  for (const page of [seller, buyer]) await page.goto('/');
  await open(seller, 'reconfirm-seller', 'Create a new vault');
  await open(buyer, 'reconfirm-buyer', 'Create a new vault');

  const listing = await publishListing(seller, 'Vintage guitar');
  await buyer.locator('#peer-file').setInputFiles(file(listing));
  await expect(buyer.locator('#peers')).toContainText('Vintage guitar');

  // Buyer makes an initial offer on revision 1; seller imports it.
  await give(seller, await makeOffer(buyer, 'Vintage guitar', '11000', 'CAD'));
  const sellerInitial = offerCard(seller, 'Vintage guitar');
  await expect(sellerInitial).toContainText('waiting for an answer');
  await expect(sellerInitial.getByRole('button', { name: 'Accept offer', exact: true })).toBeEnabled();

  // Seller materially edits condition (Good -> Fair) and declared value (12500 -> 15000).
  const sellerListing = seller.locator('#listings article').filter({ has: seller.getByRole('heading', { name: 'Vintage guitar', exact: true }) });
  await sellerListing.getByRole('button', { name: 'Edit listing', exact: true }).click();
  const editor = seller.locator('#listing-editor');
  await expect(editor).toBeVisible();
  await editor.getByLabel('Edit condition', { exact: true }).selectOption('fair');
  await editor.getByLabel('Edit declared value (minor units)', { exact: true }).fill('15000');
  await editor.getByRole('button', { name: 'Save listing changes', exact: true }).click();
  await expect(editor).toBeHidden();
  // Focus returns cleanly to the saved listing card heading rather than dropping to <body>.
  await expect(sellerListing.getByRole('heading', { name: 'Vintage guitar', exact: true })).toBeFocused();

  // Seller's open offer is flagged and Accept is disabled until buyer reconfirms.
  await expect(sellerInitial).toContainText('The listing changed after this offer.');
  const sellerAccept = sellerInitial.getByRole('button', { name: 'Accept offer', exact: true });
  await expect(sellerAccept).toBeDisabled();
  await expect(sellerAccept).toHaveAttribute('aria-describedby', /market-changed-/);

  // Seller republishes the updated signed listing; buyer imports it.
  const republished = await downloaded(seller, () => sellerListing.getByRole('button', { name: 'Publish changes', exact: true }).click());
  await buyer.locator('#peer-file').setInputFiles(file(republished));

  const buyerOffer = offerCard(buyer, 'Vintage guitar');
  await expect(buyerOffer).toContainText(/The listing terms changed after your offer \(revision \d+ to \d+\)\./);
  await expect(buyerOffer).toContainText('Condition: Good → Fair');
  await expect(buyerOffer).toContainText(/Declared value: .*125\.00.*→.*150\.00/);

  // Invalid reconfirm amount reports an accessible alert and focuses #error without opening a dialog.
  const reconfirmInput = buyerOffer.getByLabel('Offer amount to reconfirm (CAD, minor units)');
  await expect(reconfirmInput).toHaveValue('11000');
  await reconfirmInput.fill('0');
  const reconfirmBtn = buyerOffer.getByRole('button', { name: 'Reconfirm offer', exact: true });
  await reconfirmBtn.click();
  await expect(buyer.locator('#error')).toBeVisible();
  await expect(buyer.locator('#error')).toBeFocused();
  await expect(buyer.locator('.a11y-dialog')).toHaveCount(0);

  // Valid adjusted amount opens confirmation dialog; Escape and Cancel both restore focus cleanly to the trigger button.
  await reconfirmInput.fill('10500');
  await reconfirmBtn.click();
  const dialog = buyer.locator('.a11y-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('Condition: Good → Fair');
  await expect(dialog).toContainText('105.00');
  await buyer.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(reconfirmBtn).toBeFocused();

  await reconfirmBtn.click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(reconfirmBtn).toBeFocused();

  // Confirming withdraws the old offer, creates the replacement offer, and exports one ordered signed file.
  await reconfirmBtn.click();
  const reconfirmFile = await confirm(buyer, 'Reconfirm offer');
  await expect(buyer.locator('#status')).toContainText('Previous offer withdrawn and new offer saved');
  await expect(buyer.locator('#market article').filter({ hasText: 'Status: withdrawn' })).toHaveCount(1);
  const buyerReplacement = buyer.locator('#market article').filter({ hasText: '105.00' });
  await expect(buyerReplacement).toHaveCount(1);
  await expect(buyerReplacement).toContainText('Status: waiting for an answer');
  await expect(buyerReplacement.getByRole('heading', { name: 'Vintage guitar', exact: true })).toBeFocused();
  await expect(buyer.locator('#download-fallback')).toBeVisible();

  // Seller imports the single reconfirmation file: old offer withdraws and new offer is ready to accept with zero failures.
  await give(seller, reconfirmFile);
  await expect(seller.locator('#status')).toHaveText('File processed.');
  await expect(seller.locator('#market article').filter({ hasText: 'Status: withdrawn' })).toHaveCount(1);
  const sellerReplacement = seller.locator('#market article').filter({ hasText: '105.00' });
  await expect(sellerReplacement).toHaveCount(1);
  await expect(sellerReplacement).toContainText('Status: waiting for an answer');
  const acceptReplacement = sellerReplacement.getByRole('button', { name: 'Accept offer', exact: true });
  await expect(acceptReplacement).toBeEnabled();
  await acceptReplacement.click();
  const accepted = await confirm(seller, 'Accept offer');
  await expect(sellerReplacement).toContainText('Status: accepted');
  await expect(sellerReplacement).toContainText('Agreement for');

  await give(buyer, accepted);
  await expect(buyerReplacement).toContainText('Status: accepted');
  await expect(buyerReplacement).toContainText('Agreement for');
  for (const page of [seller, buyer]) await expect(page.locator('#error')).toBeHidden();
});
