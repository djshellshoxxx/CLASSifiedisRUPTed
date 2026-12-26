import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = path => readFileSync(new URL('../../' + path, import.meta.url), 'utf8');

test('listing creation offers every supported condition with translated labels', () => {
  const html = read('apps/pwa/index.html');
  const form = html.match(/<form\b[^>]*id="listing-form"[^>]*>([\s\S]*?)<\/form>/)?.[1];
  assert.ok(form, 'listing creation form');
  const field = form.match(/<select\b[^>]*name="condition"[^>]*>([\s\S]*?)<\/select>/)?.[1];
  assert.ok(field, 'condition selector');
  const options = [...field.matchAll(/<option value="([^"]+)" data-i18n="([^"]+)">([^<]+)<\/option>/g)];
  const expected = ['new', 'like_new', 'good', 'fair', 'poor', 'for_parts'];
  assert.deepEqual(options.map(option => option[1]).sort(), [...expected].sort());
  assert.equal(options[0][1], 'good', 'preserve existing default');
  for (const language of ['en', 'fr', 'de', 'es']) {
    const catalog = JSON.parse(read('packages/i18n/messages/' + language + '.json'));
    for (const [, value, key] of options) {
      assert.equal(key, 'shell.condition_' + value);
      assert.equal(typeof catalog[key], 'string');
      assert.ok(catalog[key].trim());
    }
  }
});
