import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { loadMatrix, validateMatrix, validateCoverage, testTitles, ruleIdToken, LEGACY_UNTITLED, OWNERS } from '../../tools/contracts/matrix.mjs';

const REPO = fileURLToPath(new URL('../../', import.meta.url));

function tmpRoot() {
  const root = mkdtempSync(join(tmpdir(), 'contracts-matrix-'));
  put(root, 'src/a.ts', 'export const a = 1;\n');
  put(root, 'tests/a.test.ts', 'import "../src/a.ts";\nit(\'X-1 exports a\', () => {});\n');
  mkdirSync(join(root, 'planning/contracts'), { recursive: true });
  mkdirSync(join(root, 'planning/adr'), { recursive: true });
  return root;
}
function put(root, rel, text) {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
}
function entry(over = {}) {
  return {
    requirement_id: 'CTR-X-001:X-1',
    protocol_version: 'contracts-2026-11+ADR-0016',
    application_component: 'kernel',
    sdk_interface: 'none-yet',
    compliance_status: 'compliant',
    severity: 'none',
    evidence: 'src/a.ts:1',
    current_behavior: 'exports a',
    expected_behavior: 'exports a',
    remediation: 'none',
    owner: 'kernel',
    verification: 'tests/a.test.ts',
    evidence_basis: 'test-run',
    ...over,
  };
}
function matrix(entries) {
  return {
    schema_version: 1,
    protocol: { name: 'classrup-protocol', version: 'contracts-2026-11+ADR-0016', version_is_label: true, spec_paths: ['planning/contracts', 'planning/adr'] },
    sdk: { name: 'classrup-rust-sdk', version: null, pin: null, status: 'not-available-in-repo-or-accessible-remotes' },
    entries,
  };
}

test('valid minimal matrix has no errors', () => {
  const root = tmpRoot();
  try {
    assert.deepEqual(validateMatrix(matrix([entry()]), { root }), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('bad compliance_status enum is rejected', () => {
  const root = tmpRoot();
  try {
    const errs = validateMatrix(matrix([entry({ compliance_status: 'kinda' })]), { root });
    assert.ok(errs.some((e) => /compliance_status/.test(e) && /kinda/.test(e)), errs.join('\n'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('bad severity and owner enums are rejected', () => {
  const root = tmpRoot();
  try {
    const errs = validateMatrix(matrix([entry({ severity: 'P9', owner: 'Z' })]), { root });
    assert.ok(errs.some((e) => /severity/.test(e)), errs.join('\n'));
    assert.ok(errs.some((e) => /owner/.test(e)), errs.join('\n'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('duplicate requirement_id is rejected', () => {
  const root = tmpRoot();
  try {
    const errs = validateMatrix(matrix([entry(), entry()]), { root });
    assert.ok(errs.some((e) => /duplicate/i.test(e) && /CTR-X-001:X-1/.test(e)), errs.join('\n'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('compliant entry without test-run evidence basis is rejected', () => {
  const root = tmpRoot();
  try {
    const errs = validateMatrix(matrix([entry({ evidence_basis: 'scout-grep-unverified' })]), { root });
    assert.ok(errs.some((e) => /test-run/.test(e)), errs.join('\n'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('compliant entry without a verification test path is rejected', () => {
  const root = tmpRoot();
  try {
    const errs = validateMatrix(matrix([entry({ verification: 'none' })]), { root });
    assert.ok(errs.some((e) => /verification/.test(e)), errs.join('\n'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('compliant entry whose verification file does not exist is rejected', () => {
  const root = tmpRoot();
  try {
    const errs = validateMatrix(matrix([entry({ verification: 'tests/nope.test.ts' })]), { root });
    assert.ok(errs.some((e) => /verification/.test(e) && /tests\/nope\.test\.ts/.test(e)), errs.join('\n'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('missing evidence path is rejected, :line suffix is stripped before the check', () => {
  const root = tmpRoot();
  try {
    const errs = validateMatrix(matrix([entry({ evidence: 'src/missing.ts:42' })]), { root });
    assert.ok(errs.some((e) => /evidence/.test(e) && /src\/missing\.ts/.test(e)), errs.join('\n'));
    assert.equal(validateMatrix(matrix([entry({ evidence: 'src/a.ts:1' })]), { root }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('missing top-level sdk pin block is rejected', () => {
  const root = tmpRoot();
  try {
    const m = matrix([entry()]);
    delete m.sdk;
    const errs = validateMatrix(m, { root });
    assert.ok(errs.some((e) => /sdk/.test(e)), errs.join('\n'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('committed matrix loads and validates with 110 contract rules plus 12 DIV entries', () => {
  const m = loadMatrix(REPO);
  assert.equal(m.schema_version, 1);
  assert.equal(m.entries.length, 122);
  assert.equal(m.entries.filter((e) => e.requirement_id.startsWith('DIV-')).length, 12);
  assert.equal(m.entries.filter((e) => e.requirement_id.startsWith('CTR-')).length, 110);
  assert.deepEqual(validateMatrix(m, { root: REPO }), []);
});

// --- Wave 1 review items 2-4: line ranges, safe paths, compliant proof, owners, label, coverage. ---
function putLines(root, rel, n) {
  put(root, rel, Array.from({ length: n }, (_, i) => `// line ${i + 1} verifyThing`).join('\n') + '\n');
}

test('evidence line must be within the file line count (1 <= line <= length)', () => {
  const root = tmpRoot();
  try {
    const over = validateMatrix(matrix([entry({ evidence: 'src/a.ts:2' })]), { root });
    assert.ok(over.some((e) => /src\/a\.ts:2/.test(e) && /line/.test(e)), over.join('\n'));
    const zero = validateMatrix(matrix([entry({ evidence: 'src/a.ts:0' })]), { root });
    assert.ok(zero.some((e) => /line/.test(e)), zero.join('\n'));
    assert.deepEqual(validateMatrix(matrix([entry({ evidence: 'src/a.ts:1' })]), { root }), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('evidence and verification paths with .. segments or absolute paths are rejected', () => {
  const root = tmpRoot();
  try {
    const errs = validateMatrix(matrix([entry({ evidence: '../secret.ts:1', verification: '/etc/x.test.ts' })]), { root });
    assert.ok(errs.some((e) => /unsafe/.test(e) && /\.\.\/secret/.test(e)), errs.join('\n'));
    assert.ok(errs.some((e) => /unsafe/.test(e) && /\/etc\/x\.test\.ts/.test(e)), errs.join('\n'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('compliant verification must be a test or spec file (not a plain source file)', () => {
  const root = tmpRoot();
  try {
    const errs = validateMatrix(matrix([entry({ verification: 'src/a.ts' })]), { root });
    assert.ok(errs.some((e) => /verification/.test(e) && /test|spec/.test(e)), errs.join('\n'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('compliant verification must name the rule id in a test or describe title; symbols and comments do not count', () => {
  const root = tmpRoot();
  try {
    // tests/a.test.ts has a title naming X-1 only. A row for Q-1 citing handleWidget must not pass on it.
    const q = { requirement_id: 'CTR-Q-001:Q-1' };
    put(root, 'tests/a.test.ts', 'import { handleWidget } from "../src/a.ts";\nit(\'X-1 handles widget\', () => { handleWidget(); });\n');
    const bySymbol = validateMatrix(matrix([entry({ ...q, current_behavior: 'exports handleWidget' })]), { root });
    assert.ok(bySymbol.some((e) => /names no test or describe title with rule Q-1/.test(e)), bySymbol.join('\n'));
    put(root, 'tests/b.test.ts', '// covers Q-1\nit(\'something else\', () => {});\n');
    const byComment = validateMatrix(matrix([entry({ ...q, verification: 'tests/b.test.ts' })]), { root });
    assert.ok(byComment.some((e) => /names no test or describe title with rule Q-1/.test(e)), byComment.join('\n'));
    put(root, 'tests/c.test.ts', 'describe(\'Q-1 widgets\', () => { it(\'works\', () => {}); });\n');
    assert.deepEqual(validateMatrix(matrix([entry({ ...q, verification: 'tests/c.test.ts' })]), { root }), []);
    put(root, 'tests/d.test.ts', 'it(\'Q-1: works\', () => {});\n');
    assert.deepEqual(validateMatrix(matrix([entry({ ...q, verification: 'tests/d.test.ts' })]), { root }), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('compliant verification: rule id is matched as a whole token, so FED-1 does not match FED-10 or FED-11', () => {
  const root = tmpRoot();
  try {
    const fed1 = { requirement_id: 'CTR-FED-001:FED-1', verification: 'tests/fed.test.ts' };
    put(root, 'tests/fed.test.ts', [
      "it('FED-10 relay profile', () => {});",
      "it('FED-11 something else', () => {});",
      "it('XFED-1 prefixed', () => {});",
      "it('FED-1a suffixed', () => {});",
      "it('FED-12', () => {});",
      '',
    ].join('\n'));
    const errs = validateMatrix(matrix([entry(fed1)]), { root });
    assert.ok(errs.some((e) => /names no test or describe title with rule FED-1\b/.test(e)), errs.join('\n'));
    put(root, 'tests/fed.test.ts', "it('FED-10 relay profile', () => {});\nit('FED-1 rejects an unsigned export', () => {});\n");
    assert.deepEqual(validateMatrix(matrix([entry(fed1)]), { root }), []);
    // The reverse direction: a FED-10 row must not pass on a title that only names FED-1.
    put(root, 'tests/fed.test.ts', "it('FED-1 only', () => {});\n");
    const rev = validateMatrix(matrix([entry({ requirement_id: 'CTR-FED-001:FED-10', verification: 'tests/fed.test.ts' })]), { root });
    assert.ok(rev.some((e) => /rule FED-10/.test(e)), rev.join('\n'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('ruleIdToken matches only whole tokens', () => {
  const re = ruleIdToken('FED-1');
  for (const ok of ['FED-1', 'FED-1 x', '(FED-1)', 'FED-1.', 'FED-1:', 'a FED-1, b', 'CTR-FED-001:FED-1', 'FED-1-cid-encoding']) assert.ok(re.test(ok), ok);
  for (const bad of ['FED-10', 'FED-11 x', 'XFED-1', 'FED-1a', 'FED-1_x', 'x-FED-1', 'FED-12']) assert.ok(!re.test(bad), bad);
  assert.ok(ruleIdToken('DIV-03').test('DIV-03-cid-encoding legacy cid'));
});

test('ruleIdToken is symmetric: neither a -digit nor a .digit suffix extends the id into another rule (FED-2 vs FED-2-1, FED-2.1)', () => {
  const re = ruleIdToken('FED-2');
  for (const bad of ['FED-2-1', 'FED-2-1 sub-rule', 'FED-2.1', 'FED-2.10 x', '(FED-2.3)']) assert.ok(!re.test(bad), bad);
  for (const ok of ['FED-2.', 'FED-2. Next sentence', 'FED-2, FED-3', 'FED-2-x', 'FED-2-x1', 'FED-2 .1']) assert.ok(re.test(ok), ok);
  assert.ok(ruleIdToken('DIV-03').test('DIV-03.'), 'a trailing dot is punctuation');
  assert.ok(!ruleIdToken('DIV-03').test('DIV-03.4'));
});

test('testTitles extracts it/test/describe titles (quotes, modifiers, multi-line) and ignores comments and bodies', () => {
  const text = [
    "describe('A-1 suite', () => {",
    '  it("B-2 double quoted", () => {});',
    '  it.only(`C-3 template`, () => {});',
    "  test.skip('D-4 skipped', () => {});",
    '  it(',
    "    'E-5 on the next line',",
    '    () => {},',
    '  );',
    "  it('F-6 it\\'s escaped', () => {});",
    "  // it('G-7 commented out', () => {});",
    "  /* it('H-8 block commented', () => {}); */",
    "  const s = 'I-9 only in a string';",
    '  expect(x).toBe(1); // J-10 trailing comment',
    '});',
    '',
  ].join('\n');
  const titles = testTitles(text, 'x.test.ts');
  assert.deepEqual(titles, ['A-1 suite', 'B-2 double quoted', 'C-3 template', 'E-5 on the next line', "F-6 it\\'s escaped"]); // D-4 is skipped, so it is not a title
  assert.deepEqual(testTitles("def test_x():\n    pass\n@pytest.mark.rule('FED-2')\ndef test_y():\n    pass\n", 'a.py'), ['def test_x():', "@pytest.mark.rule('FED-2')", 'def test_y():']);
});

test('testTitles drops tests that never run: .skip, .todo, .skipIf, .fails, .fixme, xit/xtest/xdescribe, and everything inside a skipped describe', () => {
  const text = [
    "it.skip('S-1 skipped', () => {});",
    "test.todo('S-2 todo');",
    "it.skipIf(process.env.CI)('S-3 conditionally skipped', () => {});",
    "it.fails('S-4 expected to fail', () => {});",
    "it.fixme('S-5 fixme', () => {});",
    "xit('S-6 jest xit', () => {});",
    "xtest('S-7 jest xtest', () => {});",
    "xdescribe('S-8 jest xdescribe', () => { it('S-9 inside xdescribe', () => {}); });",
    "describe.skip('S-10 skipped block', () => {",
    "  it('S-11 inside the skipped block (also (parens) and \")\" strings)', () => { expect(f(')')).toBe(1); });",
    "  describe('S-12 nested', () => { it('S-13 deep', () => {}); });",
    '});',
    "describe.concurrent.skip('S-14 chained modifiers', () => { it('S-15 inside', () => {}); });",
    "it.only('R-1 only still runs', () => {});",
    "it.each([[1, 2]])('R-2 each runs %s', () => {});",
    "describe.runIf(true)('R-3 runIf runs', () => { it('R-4 inside', () => {}); });",
    "it('R-5 after the skipped blocks', () => {});",
    '',
  ].join('\n');
  assert.deepEqual(testTitles(text, 'x.test.ts'), ['R-1 only still runs', 'R-2 each runs %s', 'R-3 runIf runs', 'R-4 inside', 'R-5 after the skipped blocks']);
  // An unterminated skipped call hides the rest of the file: fewer titles, never more (fail closed).
  assert.deepEqual(testTitles("describe.skip('S-1', () => {\n it('S-2', () => {});\n", 'x.test.ts'), []);
});

test('testTitles: a regex literal holding a backtick or quote cannot turn a commented-out title into a live one', () => {
  const hostile = [
    "const r = /`/;\n// it('FED-2 fake', () => {});\nconst s = `x`;\n",
    "const r = /'/;\n/* it('FED-2 fake', () => {}); */\n",
    "if (ok) /`/.test(s);\n// it('FED-2 fake', () => {});\nconst s = `x`;\n",
    "const f = (a) => a / 2; const r = /\\/\\//;\n// it('FED-2 fake', () => {});\n",
  ];
  for (const text of hostile) assert.deepEqual(testTitles(text, 'x.test.ts'), [], text);
  // Real titles around the same constructs still count.
  assert.deepEqual(testTitles("const r = /`/;\nit('FED-2 real', () => {});\nconst s = `x`;\n", 'x.test.ts'), ['FED-2 real']);
  assert.deepEqual(testTitles("const a = (x + y) / 2;\nit('FED-2 real', () => { const b = (a) / 3; });\n", 'x.test.ts'), ['FED-2 real']);
});

test('a compliant row cannot be proven by a skipped or todo test (only a title of a test that runs counts)', () => {
  const root = tmpRoot();
  try {
    const q = { requirement_id: 'CTR-Q-001:Q-1', verification: 'tests/a.test.ts' };
    for (const body of [
      "it.skip('Q-1 works', () => {});",
      "test.todo('Q-1 works');",
      "describe.skip('Q-1 suite', () => { it('works', () => {}); });",
      "xit('Q-1 works', () => {});",
      "it.skipIf(true)('Q-1 works', () => {});",
    ]) {
      put(root, 'tests/a.test.ts', `${body}\n`);
      const errs = validateMatrix(matrix([entry(q)]), { root, titleExempt: new Map() });
      assert.ok(errs.some((e) => /names no test or describe title with rule Q-1/.test(e)), `${body}: ${errs.join('\n')}`);
    }
    put(root, 'tests/a.test.ts', "it.skip('Q-1 skipped', () => {});\nit('Q-1 runs', () => {});\n");
    assert.deepEqual(validateMatrix(matrix([entry(q)]), { root, titleExempt: new Map() }), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('legacy untitled rows pass by cited symbol or comment; the exemption is explicit, reasoned, and goes stale', () => {
  const root = tmpRoot();
  try {
    const row = entry({ requirement_id: 'CTR-Q-001:Q-1', current_behavior: 'exports handleWidget', verification: 'tests/legacy.test.ts' });
    put(root, 'tests/legacy.test.ts', "import { handleWidget } from '../src/a.ts';\nit('widgets work', () => handleWidget());\n");
    const none = validateMatrix(matrix([row]), { root, titleExempt: new Map() });
    assert.ok(none.some((e) => /names no test or describe title with rule Q-1/.test(e)), none.join('\n'));
    const exempt = new Map([['CTR-Q-001:Q-1', 'legacy test has no rule id in a title (IR-099)']]);
    assert.deepEqual(validateMatrix(matrix([row]), { root, titleExempt: exempt }), []);
    // An exempt row still needs the symbol (or the rule id) somewhere in the file.
    put(root, 'tests/legacy.test.ts', "it('widgets work', () => {});\n");
    const unproven = validateMatrix(matrix([row]), { root, titleExempt: exempt });
    assert.ok(unproven.some((e) => /does not reference rule Q-1 or any cited symbol/.test(e)), unproven.join('\n'));
    // Once the title exists, the exemption must be removed.
    put(root, 'tests/legacy.test.ts', "it('Q-1 widgets work', () => {});\n");
    const stale = validateMatrix(matrix([row]), { root, titleExempt: exempt });
    assert.ok(stale.some((e) => /exemption for CTR-Q-001:Q-1 is stale/.test(e)), stale.join('\n'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the committed legacy exemptions are exactly the compliant rows whose tests name no rule id in a title', () => {
  const m = loadMatrix(REPO);
  const compliant = m.entries.filter((e) => e.compliance_status === 'compliant').map((e) => e.requirement_id).sort();
  for (const id of LEGACY_UNTITLED.keys()) assert.ok(compliant.includes(id), `exemption for non-compliant or missing row ${id}`);
  for (const [id, reason] of LEGACY_UNTITLED) assert.ok(reason.length > 30, `${id} needs a real reason`);
});

test('spec_paths must exist and protocol.version must be declared as a label', () => {
  const root = tmpRoot();
  try {
    const m = matrix([entry()]);
    m.protocol.spec_paths = ['planning/contracts', 'planning/nope'];
    const errs = validateMatrix(m, { root });
    assert.ok(errs.some((e) => /spec_paths/.test(e) && /planning\/nope/.test(e)), errs.join('\n'));
    const m2 = matrix([entry()]);
    m2.protocol.spec_paths = [];
    delete m2.protocol.version_is_label;
    const errs2 = validateMatrix(m2, { root });
    assert.ok(errs2.some((e) => /version_is_label/.test(e)), errs2.join('\n'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('owners are durable names; session labels A-F and unknown names are rejected', () => {
  assert.deepEqual([...OWNERS].sort(), ['app-pwa', 'comms', 'commerce', 'federation', 'identity', 'kernel', 'platform', 'privacy', 'protocol-team', 'security', 'unassigned'].sort());
  const root = tmpRoot();
  try {
    for (const bad of ['A', 'B', 'F', 'session-7']) {
      const errs = validateMatrix(matrix([entry({ owner: bad })]), { root });
      assert.ok(errs.some((e) => /owner invalid/.test(e)), `${bad}: ${errs.join('\n')}`);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('coverage: every contract bullet has a row and every CTR row has a bullet (alias bullets resolve explicitly)', () => {
  const root = tmpRoot();
  try {
    put(root, 'planning/contracts/CTR-X-001.md', [
      '# X', '- **X-1** first rule.', '- **X-2** second rule.', '- **X-3 (X-1)** amendment of X-1.', '',
    ].join('\n'));
    const m = matrix([
      entry({ requirement_id: 'CTR-X-001:X-1' }),
      entry({ requirement_id: 'CTR-X-001:X-3' }),
    ]);
    const cov = validateCoverage(m, { root });
    assert.equal(cov.missingRows.length, 1, JSON.stringify(cov));
    assert.match(cov.missingRows[0], /CTR-X-001:X-2/);
    assert.equal(cov.missingBullets.length, 0, JSON.stringify(cov));
    assert.deepEqual(cov.aliases, [{ bullet: 'CTR-X-001:X-3', alias: 'X-1' }]);
    assert.equal(cov.errors.length, 1);
    // A row with no bullet is also a mismatch.
    const cov2 = validateCoverage(matrix([entry({ requirement_id: 'CTR-X-001:X-9' })]), { root });
    assert.ok(cov2.missingBullets.some((x) => /CTR-X-001:X-9/.test(x)), JSON.stringify(cov2));
    // An alias that names no bullet in its own file is an error, not a silent loosening.
    put(root, 'planning/contracts/CTR-Y-001.md', '- **Y-1 (Z-9)** dangling alias.\n');
    const cov3 = validateCoverage(matrix([entry({ requirement_id: 'CTR-Y-001:Y-1' })]), { root });
    assert.ok(cov3.errors.some((e) => /alias Z-9/.test(e)), JSON.stringify(cov3));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('coverage does not crash on an entry whose requirement_id is missing or not a string (validateMatrix reports it instead)', () => {
  const root = tmpRoot();
  try {
    put(root, 'planning/contracts/CTR-X-001.md', '- **X-1** first rule.\n');
    const bad = matrix([entry({ requirement_id: 'CTR-X-001:X-1' }), entry({ requirement_id: 42 }), entry({ requirement_id: undefined }), null]);
    let cov;
    assert.doesNotThrow(() => { cov = validateCoverage(bad, { root }); });
    assert.deepEqual(cov.errors, []);
    assert.ok(validateMatrix(bad, { root }).some((e) => /requirement_id/.test(e)));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('committed matrix: coverage is complete (0 missing rows, 0 missing bullets) and the 5 FED aliases resolve', () => {
  const cov = validateCoverage(loadMatrix(REPO), { root: REPO });
  assert.deepEqual(cov.errors, []);
  assert.equal(cov.aliases.length, 5);
  assert.ok(cov.aliases.every((a) => /^CTR-FED-001:FED-(7|8|9|10|11)$/.test(a.bullet)), JSON.stringify(cov.aliases));
});

test('W8 R2 E-R2-6 / E2-5: closingParen handles regex literals holding unbalanced parens inside skipped describe', () => {
  assert.deepEqual(
    testTitles("describe.skip('suite', () => {\n  const re = /\\)/;\n  it('FED-2 inside skipped', () => {});\n});\n", 'x.test.ts'),
    [],
  );
  assert.deepEqual(
    testTitles("describe.skip('suite', () => {\n  const re = /\\(/;\n  it('FED-2 inside skipped', () => {});\n});\n", 'x.test.ts'),
    [],
  );
  assert.deepEqual(
    testTitles("describe.skip('suite', () => {\n  const re = /\\)/;\n  it('FED-2 inside skipped', () => {});\n});\nit('FED-2 live', () => {});\n", 'x.test.ts'),
    ['FED-2 live'],
  );
});

test('W8 R2 E-R2-9 / E2-4: postfix !, ++, and -- before / do not leak commented-out test titles', () => {
  for (const src of [
    "const r = total! / count; // it('FED-2 fake', () => {});\n",
    "let n = i++ / 2; // it('FED-2 fake', () => {});\n",
    "let n = i-- / 2; /* it('FED-2 fake', () => {}); */\n",
  ]) {
    assert.deepEqual(testTitles(src, 'x.test.ts'), [], src);
  }
});

test('testTitles and stripComments run in linear time on hostile 200k-character inputs', () => {
  const hostile = [
    ['dotted modifiers', `${'it.'.repeat(70000)}x`],
    ['many unfinished calls', `${'test('.repeat(40000)}`],
    ['unterminated quotes', `it('${'a'.repeat(200000)}`],
    ['unterminated block comment', `/*${' '.repeat(200000)}`],
    ['paren runs', `it.each(${'('.repeat(100000)}`],
  ];
  for (const [name, text] of hostile) {
    const t0 = performance.now();
    testTitles(text, 'x.test.ts');
    const ms = performance.now() - t0;
    assert.ok(ms < 1500, `${name}: ${ms.toFixed(0)} ms (budget 1500)`);
  }
});
