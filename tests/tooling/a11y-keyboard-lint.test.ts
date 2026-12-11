import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyWaivers,
  lintCssSource,
  lintTemplateSource,
  parseWaiversYaml,
} from '../../apps/pwa/src/a11y/keyboard/lint.ts';
import { A11Y_RULE_CODES } from '../../apps/pwa/src/a11y/keyboard/types.ts';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..');

function walkTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
      results.push(full);
    }
  }
  return results;
}

test('V01/V02/V04/V05/V07 template lint catches violations and passes compliant fixtures', () => {
  const badTabindex = lintTemplateSource('<button tabindex="3">Save</button>', 'fixture.html');
  assert.equal(badTabindex[0]?.rule, 'V01');
  assert.equal(badTabindex[0]?.code, A11Y_RULE_CODES.V01);

  const badClick = lintTemplateSource('<div onclick="go()">Go</div>', 'fixture.html');
  assert.equal(badClick[0]?.rule, 'V02');
  assert.equal(badClick[0]?.code, A11Y_RULE_CODES.V02);

  const badJsClick = lintTemplateSource(
    "const box = document.createElement('div'); box.addEventListener('click', () => {});",
    'fixture.ts',
  );
  assert.equal(badJsClick[0]?.rule, 'V02');

  const badDrag = lintTemplateSource('<li draggable="true">Photo 1</li>', 'fixture.html');
  assert.equal(badDrag[0]?.rule, 'V04');
  assert.equal(badDrag[0]?.code, A11Y_RULE_CODES.V04);

  const badTrap = lintTemplateSource(
    "el.addEventListener('keydown', e => { if (e.key === 'Tab') e.preventDefault(); });",
    'fixture.ts',
  );
  assert.equal(badTrap[0]?.rule, 'V05');
  assert.equal(badTrap[0]?.code, A11Y_RULE_CODES.V05);

  const badShortcut = lintTemplateSource(
    "registerShortcut({ key: 'k', handler: () => {} });",
    'fixture.ts',
  );
  assert.equal(badShortcut[0]?.rule, 'V07');
  assert.equal(badShortcut[0]?.code, A11Y_RULE_CODES.V07);

  const goodTemplate = `
    <a class="skip" href="#main">Skip to main content</a>
    <main id="main" tabindex="-1">
      <button type="button" tabindex="0">Continue</button>
      <div role="button" tabindex="0" onclick="ok()" onkeydown="ok()">Custom</div>
      <ul><li draggable="true">Photo 1 <button type="button">Move earlier</button></li></ul>
    </main>
  `;
  assert.deepEqual(lintTemplateSource(goodTemplate, 'good.html'), []);
});

test('V03/V06 CSS lint enforces --target-min: 44px, rejects smaller fixed interactive sizes, and requires scroll-padding for sticky bars', () => {
  const missingToken = lintCssSource('button { height: 40px; }', 'bad.css');
  assert.ok(missingToken.some((v) => v.rule === 'V03' && v.code === A11Y_RULE_CODES.V03));

  const smallButton = lintCssSource(':root { --target-min: 44px; } button { height: 40px; }', 'bad2.css');
  assert.equal(smallButton.length, 1);
  assert.equal(smallButton[0]?.rule, 'V03');
  assert.equal(smallButton[0]?.code, A11Y_RULE_CODES.V03);

  const stickyWithoutPad = lintCssSource(':root { --target-min: 44px; } nav { position: fixed; bottom: 0; }', 'sticky.css');
  assert.equal(stickyWithoutPad[0]?.rule, 'V06');
  assert.equal(stickyWithoutPad[0]?.code, A11Y_RULE_CODES.V06);

  const goodCss = `
    :root { --target-min: 44px; --scroll-pad-bottom: 72px; }
    html { scroll-padding-bottom: var(--scroll-pad-bottom); }
    button { min-inline-size: var(--target-min); min-block-size: var(--target-min); }
    .inline-link { min-height: 20px; }
    nav { position: sticky; bottom: 0; }
  `;
  assert.deepEqual(lintCssSource(goodCss, 'good.css'), []);
});

test('Real apps/pwa templates, styles, and TypeScript modules pass static keyboard & target-size lint', () => {
  const indexHtml = readFileSync(join(ROOT, 'apps/pwa/index.html'), 'utf8');
  assert.match(indexHtml, /<meta\s+http-equiv="Content-Security-Policy"/i);
  assert.doesNotMatch(indexHtml, /<script\b(?![^>]*\bsrc=)[^>]*>/i, 'no inline script allowed in index.html');
  assert.doesNotMatch(indexHtml, /\sstyle\s*=/i, 'no inline style attribute allowed in index.html');
  assert.deepEqual(lintTemplateSource(indexHtml, 'apps/pwa/index.html'), []);

  const stylesCss = readFileSync(join(ROOT, 'apps/pwa/public/styles.css'), 'utf8');
  assert.match(stylesCss, /--target-min\s*:\s*44px/);
  assert.match(stylesCss, /--focus-outline-width\s*:\s*2px/);
  assert.match(stylesCss, /scroll-padding-top/);
  assert.match(stylesCss, /scroll-padding-bottom/);
  assert.deepEqual(lintCssSource(stylesCss, 'apps/pwa/public/styles.css'), []);

  const tsFiles = walkTsFiles(join(ROOT, 'apps/pwa/src'));
  assert.ok(tsFiles.length > 0);
  for (const file of tsFiles) {
    const rel = relative(ROOT, file).replace(/\\/g, '/');
    // Skip linter self-definition regexes and dev-only overlay marker module.
    if (rel === 'apps/pwa/src/a11y/keyboard/lint.ts') continue;
    const src = readFileSync(file, 'utf8');
    const findings = lintTemplateSource(src, rel);
    assert.deepEqual(findings, [], `Unexpected lint findings in ${rel}: ${JSON.stringify(findings)}`);
  }
});

test('Waiver evaluation suppresses only valid unexpired matching target waivers', () => {
  const violation = lintTemplateSource('<div onclick="x()">x</div>', 'apps/pwa/src/demo.ts', 'DemoCard')[0]!;
  const waiversYaml = `
waivers:
  - rule: V02
    target:
      component: DemoCard
    reason: Legacy card migration
    owner: a11y-team
    created: "2026-12-01"
    expires: "2027-02-01"
  - rule: V02
    target:
      component: ExpiredCard
    reason: Expired entry
    owner: a11y-team
    created: "2025-01-01"
    expires: "2025-02-01"
`;
  const waivers = parseWaiversYaml(waiversYaml);
  const validEval = applyWaivers([violation], waivers, new Date('2026-12-10T00:00:00Z'));
  assert.equal(validEval.activeViolations.length, 0);
  assert.equal(validEval.waivedViolations.length, 1);

  const expiredViolation = lintTemplateSource('<div onclick="x()">x</div>', 'apps/pwa/src/exp.ts', 'ExpiredCard')[0]!;
  const expiredEval = applyWaivers([expiredViolation], waivers, new Date('2026-12-10T00:00:00Z'));
  assert.equal(expiredEval.activeViolations.length, 1);
  assert.equal(expiredEval.activeViolations[0]?.code, A11Y_RULE_CODES.V02);
});
