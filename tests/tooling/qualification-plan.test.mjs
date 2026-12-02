import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { ALL_BROWSERS, ALL_OS, plan } from '../../tools/ci/plan.mjs';
const pr = (...files) => plan({ event: 'pull_request', files });
for (const file of ['tests/qualification/blindmatch-device.ts', 'tests/qualification/blindmatch-device-page.ts', 'tests/qualification/build-blindmatch-device.mjs', 'tests\\qualification\\blindmatch-device.ts']) {
  test(`qualification-only PR selects every browser: ${file}`, () => {
    assert.deepEqual(pr(file).browsers, ALL_BROWSERS);
    assert.equal(pr(file).projects, '--project=chromium --project=firefox --project=webkit');
    assert.deepEqual(pr(file).os, ['ubuntu-latest']);
  });
}
test('unrelated domain and similarly named directories remain Chromium-only', () => {
  for (const file of ['packages/bazaar/src/index.ts', 'tests/qualification-other/check.ts', 'tests/tooling/ci-plan.test.mjs']) assert.deepEqual(pr(file).browsers, ['chromium']);
});
test('current consolidation CSS and browser tests already select every engine', () => {
  assert.deepEqual(pr('apps/pwa/public/styles.css','tests/browser/theme-focus.spec.ts').browsers, ALL_BROWSERS);
  assert.deepEqual(pr('apps/pwa/public/styles.css','tests/browser/theme-focus.spec.ts').os, ALL_OS);
});
test('actual command output selects each browser for isolated qualification change', () => {
  const result = spawnSync(process.execPath, ['tools/ci/plan.mjs', 'pull_request'], {input:'tests/qualification/blindmatch-device.ts\n',encoding:'utf8'});
  assert.equal(result.status,0);
  assert.match(result.stdout,/^browsers=chromium firefox webkit$/m);
  assert.match(result.stdout,/^projects=--project=chromium --project=firefox --project=webkit$/m);
});

// The package uses native randomUUID, encrypted storage and AbortController in
// the same browser fixture; changes to it must not silently omit two engines.
for (const file of [
  'packages/blindmatch/src/intents/local/index.ts',
  'packages/blindmatch/src/local_matching/session/index.ts',
  'packages/blindmatch/src/local_matching/matcher/index.ts',
  'packages\\blindmatch\\src\\index.ts',
]) {
  test(`BlindMatch package-only PR selects every browser: ${file}`, () => {
    assert.deepEqual(pr(file), {
      os: ['ubuntu-latest'], browsers: ALL_BROWSERS,
      projects: '--project=chromium --project=firefox --project=webkit', key: 'chromium-firefox-webkit',
    });
  });
}
test('similarly named packages remain Chromium-only', () => {
  assert.deepEqual(pr('packages/blindmatch-other/src/index.ts').browsers, ['chromium']);
});
test('actual command output includes all engines for a BlindMatch-only change', () => {
  const result = spawnSync(process.execPath, ['tools/ci/plan.mjs', 'pull_request'], {
    input: 'packages/blindmatch/src/local_matching/session/index.ts\n', encoding: 'utf8',
  });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /^browsers=chromium firefox webkit$/m);
  assert.match(result.stdout, /^key=chromium-firefox-webkit$/m);
});
