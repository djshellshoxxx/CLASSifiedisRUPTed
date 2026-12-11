import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyWaivers,
  lintCssSource,
  lintTemplateSource,
  parseWaiversYaml,
  validateWaiver,
} from '../../apps/pwa/src/a11y/keyboard/lint.ts';
import { A11Y_RULE_CODES } from '../../apps/pwa/src/a11y/keyboard/types.ts';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..');

function walkTsFiles(dir) {
  const results = [];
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

test('V01/V02/V04/V05/V07 template lint catches evasions and passes compliant fixtures', () => {
  const badTabindex = lintTemplateSource('<button tabindex="3">Save</button>', 'fixture.html');
  assert.equal(badTabindex[0]?.rule, 'V01');
  assert.equal(badTabindex[0]?.code, A11Y_RULE_CODES.V01);

  const badClick = lintTemplateSource('<div onclick="go()">Go</div>', 'fixture.html');
  assert.equal(badClick[0]?.rule, 'V02');
  assert.equal(badClick[0]?.code, A11Y_RULE_CODES.V02);

  // V02 beyond 240 chars and on <img> / <svg> / <h2>
  const padding = ' '.repeat(300);
  const longJsClick = lintTemplateSource(
    `const pic = document.createElement('img');\n${padding}\npic.addEventListener('click', () => {});`,
    'long.ts',
  );
  assert.equal(longJsClick[0]?.rule, 'V02');
  assert.equal(longJsClick[0]?.code, A11Y_RULE_CODES.V02);

  const goodDivRoleKey = lintTemplateSource(
    "const card = doc.createElement('div'); card.setAttribute('role', 'button'); card.addEventListener('keydown', () => {}); card.addEventListener('click', () => {});",
    'good-div.ts',
  );
  assert.deepEqual(goodDivRoleKey, []);

  const badDrag = lintTemplateSource('<li draggable="true">Photo 1</li>', 'fixture.html');
  assert.equal(badDrag[0]?.rule, 'V04');
  assert.equal(badDrag[0]?.code, A11Y_RULE_CODES.V04);

  // V05 scoped modal exemption: unrelated trap in a file that also calls openDialog still fails V05
  const mixedTrap = lintTemplateSource(
    `
    async function confirmAction() { return openDialog({ title: 'Ok' }); }
    window.addEventListener('keydown', (e) => { if (e.key === 'Tab') e.preventDefault(); });
    `,
    'mixed-trap.ts',
  );
  assert.equal(mixedTrap.some((v) => v.rule === 'V05' && v.code === A11Y_RULE_CODES.V05), true);

  // V07: catches both registerShortcut(...) and registry.register(...) even with nested braces in handler
  const badShortcut1 = lintTemplateSource(
    "registerShortcut({ key: 'k', handler: () => { log({ ok: true }); } });",
    'fixture.ts',
  );
  assert.equal(badShortcut1[0]?.rule, 'V07');
  assert.equal(badShortcut1[0]?.code, A11Y_RULE_CODES.V07);

  const badShortcut2 = lintTemplateSource(
    "registry.register({ id: 'next', key: 'j', description: 'Next', handler: () => { helper({ ctrl: true }); } });",
    'fixture2.ts',
  );
  assert.equal(badShortcut2[0]?.rule, 'V07');
  assert.equal(badShortcut2[0]?.code, A11Y_RULE_CODES.V07);

  const okShortcut = lintTemplateSource(
    "registry.register({ id: 'next', key: 'j', allowDisable: true, description: 'Next', handler: () => { helper({}); } });",
    'fixture3.ts',
  );
  assert.deepEqual(okShortcut, []);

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

test('V03/V06 CSS lint enforces --target-min: 44px, interactive primitive min-inline/block-size, and scroll-padding', () => {
  const missingToken = lintCssSource('button { height: 40px; }', 'bad.css');
  assert.ok(missingToken.some((v) => v.rule === 'V03' && v.code === A11Y_RULE_CODES.V03));

  const smallButton = lintCssSource(':root { --target-min: 44px; } button { height: 40px; }', 'bad2.css');
  assert.equal(smallButton.length, 1);
  assert.equal(smallButton[0]?.rule, 'V03');
  assert.equal(smallButton[0]?.code, A11Y_RULE_CODES.V03);

  // Missing min-block-size on interactive primitive even when --target-min: 44px is defined
  const missingBlockMin = lintCssSource(
    ':root { --target-min: 44px; } .a11y-btn { min-inline-size: var(--target-min); }',
    'missing-block.css',
  );
  assert.equal(missingBlockMin.some((v) => v.rule === 'V03'), true);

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

test('Real apps/pwa templates, styles, and TypeScript modules pass static lint (with tests/a11y/waivers.yaml if present)', () => {
  const waiversPath = join(ROOT, 'tests/a11y/waivers.yaml');
  const waivers = existsSync(waiversPath) ? parseWaiversYaml(readFileSync(waiversPath, 'utf8')) : [];
  for (const w of waivers) {
    assert.deepEqual(validateWaiver(w), [], `Invalid waiver in tests/a11y/waivers.yaml: ${JSON.stringify(w)}`);
  }

  const allFindings = [];
  const indexHtml = readFileSync(join(ROOT, 'apps/pwa/index.html'), 'utf8');
  assert.match(indexHtml, /<meta\s+http-equiv="Content-Security-Policy"/i);
  assert.doesNotMatch(indexHtml, /<script\b(?![^>]*\bsrc=)[^>]*>/i, 'no inline script allowed in index.html');
  assert.doesNotMatch(indexHtml, /\sstyle\s*=/i, 'no inline style attribute allowed in index.html');
  allFindings.push(...lintTemplateSource(indexHtml, 'apps/pwa/index.html'));

  const stylesCss = readFileSync(join(ROOT, 'apps/pwa/public/styles.css'), 'utf8');
  assert.match(stylesCss, /--target-min\s*:\s*44px/);
  assert.match(stylesCss, /--focus-outline-width\s*:\s*2px/);
  assert.match(stylesCss, /scroll-padding-top/);
  assert.match(stylesCss, /scroll-padding-bottom/);
  allFindings.push(...lintCssSource(stylesCss, 'apps/pwa/public/styles.css'));

  const tsFiles = walkTsFiles(join(ROOT, 'apps/pwa/src'));
  assert.ok(tsFiles.length > 0);
  for (const file of tsFiles) {
    const rel = relative(ROOT, file).replace(/\\/g, '/');
    if (rel === 'apps/pwa/src/a11y/keyboard/lint.ts') continue;
    allFindings.push(...lintTemplateSource(readFileSync(file, 'utf8'), rel));
  }

  const evaluation = applyWaivers(allFindings, waivers);
  assert.deepEqual(evaluation.invalidWaivers, []);
  assert.deepEqual(evaluation.activeViolations, [], `Unexpected lint findings: ${JSON.stringify(evaluation.activeViolations)}`);
});

test('Waiver schema rejects expired, >90-day, multi-target, and missing-owner/reason waivers (F14.S01.M03 V04)', () => {
  const violation = lintTemplateSource('<div onclick="x()">x</div>', 'apps/pwa/src/demo.ts', 'DemoCard')[0];
  assert.ok(violation);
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
  - rule: V02
    target:
      component: Over90Card
    reason: Too long
    owner: a11y-team
    created: "2026-12-01"
    expires: "2027-04-01"
  - rule: V02
    target:
      component: MultiCard
      glob: apps/pwa/src/*.ts
    reason: Ambiguous target
    owner: a11y-team
    created: "2026-12-01"
    expires: "2027-01-01"
  - rule: V02
    target:
      component: NoOwnerCard
    reason: Missing owner
    created: "2026-12-01"
    expires: "2027-01-01"
`;
  const waivers = parseWaiversYaml(waiversYaml);
  const validEval = applyWaivers([violation], waivers, new Date('2026-12-10T00:00:00Z'));
  assert.equal(validEval.activeViolations.length, 0);
  assert.equal(validEval.waivedViolations.length, 1);
  assert.ok(validEval.invalidWaivers.length >= 3);

  for (const [comp, file] of [
    ['ExpiredCard', 'apps/pwa/src/exp.ts'],
    ['Over90Card', 'apps/pwa/src/over90.ts'],
    ['MultiCard', 'apps/pwa/src/multi.ts'],
    ['NoOwnerCard', 'apps/pwa/src/noowner.ts'],
  ]) {
    const v = lintTemplateSource('<div onclick="x()">x</div>', file, comp)[0];
    assert.ok(v);
    const res = applyWaivers([v], waivers, new Date('2026-12-10T00:00:00Z'));
    assert.equal(res.activeViolations.length, 1, `Expected ${comp} waiver to be rejected`);
    assert.equal(res.activeViolations[0]?.code, A11Y_RULE_CODES.V02);
  }
});
