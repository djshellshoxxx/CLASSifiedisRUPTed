// Every domain error code has an exact, plain next step in human mode and nothing extra in JSON mode.
import test from 'node:test';
import assert from 'node:assert/strict';
import { formatRecordResult, humanHint } from '../../tools/cli/records.mjs';
import { formatPublicListingResult } from '../../tools/cli/listings.mjs';

const CLI = 'node tools/cli/classrup.mjs';
const failure = (command, code) => ({ schemaVersion: 1, command, ok: false, error: { code, message: `fixed message for ${code}` } });
const SHARED = {
  FILE_INVALID: 'Choose a normal file. Folders, links, devices and web addresses are not accepted.',
  FILE_TOO_LARGE: 'Signed listing files are small. Check that you chose the exported listing file.',
  FILE_UNREADABLE: 'Check the file path is spelled correctly and that you can read the file.',
  INVALID_JSON: 'Check that this is the signed file exported from ClassRup and that it was not edited or cut short.',
  INVALID_RECORD: 'The file may be damaged, edited, expired or not a ClassRup listing. Export it again from the app.',
};
const LISTING_ONLY = {
  INPUT_LIMIT: 'Choose fewer or smaller files and try again.',
  HISTORY_CONFLICT: 'Two selected files disagree about one listing. Choose only the files you trust.',
  SNAPSHOT_CHANGED: 'Run the first page again without --snapshot, then use the new snapshot value.',
  NOT_FOUND: `Run listing list with --json first and copy the exact owner (listing.ownerId) and listing ID. (${CLI} listing --help)`,
  QUERY_FAILED: 'Nothing was changed. Try again; if it keeps failing, run corepack pnpm run doctor.',
};
const USAGE = {
  'record.verify': `Example: ${CLI} record verify --file listing.json (details: ${CLI} record --help)`,
  listing: `Example: ${CLI} listing list --file listing.json (details: ${CLI} listing --help)`,
  'listing.list': `Example: ${CLI} listing list --file listing.json (details: ${CLI} listing --help)`,
  'listing.show': `Example: ${CLI} listing show --file listing.json --owner DID --id UUID (details: ${CLI} listing --help)`,
  search: `Example: ${CLI} search --file listing.json --query bicycle (details: ${CLI} search --help)`,
};

test('record verify: every error code prints its exact next step in human mode and nothing extra in JSON', () => {
  const codes = { ...SHARED, USAGE: USAGE['record.verify'] };
  for (const [code, hint] of Object.entries(codes)) {
    const result = failure('record.verify', code);
    assert.equal(formatRecordResult(result, false), `ClassRup: ${code}: fixed message for ${code}\nNext step: ${hint}`, code);
    assert.equal(formatRecordResult(result, true), JSON.stringify(result), code);
    assert.ok(!formatRecordResult(result, true).includes('Next step'), code);
  }
});

test('listing and search: every error code prints its exact next step in human mode and nothing extra in JSON', () => {
  const cases = [];
  for (const command of ['listing', 'listing.list', 'listing.show', 'search']) cases.push([command, 'USAGE', USAGE[command]]);
  for (const command of ['listing.list', 'listing.show', 'search']) {
    for (const [code, hint] of Object.entries({ ...SHARED, ...LISTING_ONLY })) cases.push([command, code, hint]);
  }
  for (const [command, code, hint] of cases) {
    const result = failure(command, code);
    assert.equal(formatPublicListingResult(result, false), `ClassRup: ${code}: fixed message for ${code}\nNext step: ${hint}`, `${command} ${code}`);
    assert.equal(formatPublicListingResult(result, true), JSON.stringify(result), `${command} ${code}`);
  }
});

test('an unknown code or command gets no invented hint, and the usage fallback is the listing example', () => {
  assert.equal(humanHint('SOMETHING_ELSE', 'search'), undefined);
  assert.equal(humanHint('USAGE', 'not-a-command'), USAGE.listing);
  assert.equal(formatRecordResult(failure('record.verify', 'SOMETHING_ELSE'), false), 'ClassRup: SOMETHING_ELSE: fixed message for SOMETHING_ELSE');
});
