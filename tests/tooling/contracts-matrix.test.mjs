import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { loadMatrix, validateMatrix } from '../../tools/contracts/matrix.mjs';

const REPO = fileURLToPath(new URL('../../', import.meta.url));

function tmpRoot() {
  const root = mkdtempSync(join(tmpdir(), 'contracts-matrix-'));
  put(root, 'src/a.ts', 'export const a = 1;\n');
  put(root, 'tests/a.test.ts', 'import "../src/a.ts";\n');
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
    owner: 'B',
    verification: 'tests/a.test.ts',
    evidence_basis: 'test-run',
    ...over,
  };
}
function matrix(entries) {
  return {
    schema_version: 1,
    protocol: { name: 'classrup-protocol', version: 'contracts-2026-11+ADR-0016', spec_paths: ['planning/contracts', 'planning/adr'] },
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
