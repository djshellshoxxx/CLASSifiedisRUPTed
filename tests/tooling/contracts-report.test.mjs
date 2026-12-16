import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { renderReport, writeReport, checkReport, REPORT_PATH } from '../../tools/contracts/report.mjs';

const REPO = fileURLToPath(new URL('../../', import.meta.url));

function row(id, status, severity, owner = 'B') {
  return {
    requirement_id: id,
    protocol_version: 'contracts-2026-11+ADR-0016',
    application_component: 'kernel',
    sdk_interface: 'none-yet',
    compliance_status: status,
    severity,
    evidence: 'src/a.ts',
    current_behavior: 'x',
    expected_behavior: 'y',
    remediation: 'z',
    owner,
    verification: 'none',
    evidence_basis: 'scout-grep-unverified',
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
const ENTRIES = [
  row('CTR-B-001:B-2', 'partially_compliant', 'P1'),
  row('CTR-A-001:A-1', 'noncompliant', 'P0', 'D'),
  { ...row('CTR-C-001:C-1', 'compliant', 'none'), evidence_basis: 'test-run' },
  row('DIV-01', 'noncompliant', 'P1', 'protocol-team'),
];
function tmpRoot() {
  const root = mkdtempSync(join(tmpdir(), 'contracts-report-'));
  mkdirSync(join(root, 'planning/compliance'), { recursive: true });
  return root;
}

test('renderReport is deterministic regardless of entry order', () => {
  const a = renderReport(matrix(ENTRIES));
  const b = renderReport(matrix([...ENTRIES].reverse()));
  assert.equal(a, b);
  assert.equal(renderReport(matrix(ENTRIES)), a);
});

test('renderReport carries counts, P0/P1 table, DIV list and the unverified disclaimer', () => {
  const text = renderReport(matrix(ENTRIES));
  assert.match(text, /partially_compliant/);
  assert.match(text, /\| *P0 *\|/);
  assert.match(text, /CTR-A-001:A-1/);
  assert.match(text, /CTR-B-001:B-2/);
  assert.match(text, /DIV-01/);
  assert.match(text, /scout-derived rows are unverified/i);
  assert.match(text, /passing does NOT prove behavioural/i);
});

test('writeReport then checkReport passes; editing the matrix makes checkReport fail (stale)', () => {
  const root = tmpRoot();
  try {
    writeFileSync(join(root, 'planning/compliance/compliance-matrix.json'), JSON.stringify(matrix(ENTRIES), null, 2));
    assert.equal(checkReport(root).ok, false, 'missing report must be stale');
    writeReport(root);
    assert.ok(existsSync(join(root, REPORT_PATH)));
    assert.equal(checkReport(root).ok, true);
    const changed = matrix([...ENTRIES, row('CTR-Z-001:Z-9', 'not_implemented', 'P2')]);
    writeFileSync(join(root, 'planning/compliance/compliance-matrix.json'), JSON.stringify(changed, null, 2));
    const res = checkReport(root);
    assert.equal(res.ok, false);
    assert.match(res.message, /stale/i);
    writeReport(root);
    assert.equal(checkReport(root).ok, true);
    assert.equal(readFileSync(join(root, REPORT_PATH), 'utf8'), renderReport(changed));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('CLI --check exits 1 on stale report and 0 on the committed report', () => {
  const root = tmpRoot();
  try {
    writeFileSync(join(root, 'planning/compliance/compliance-matrix.json'), JSON.stringify(matrix(ENTRIES), null, 2));
    const script = join(REPO, 'tools/contracts/report.mjs');
    const stale = spawnSync(process.execPath, [script, '--check', '--root', root], { encoding: 'utf8' });
    assert.equal(stale.status, 1, stale.stdout + stale.stderr);
    const w = spawnSync(process.execPath, [script, '--write', '--root', root], { encoding: 'utf8' });
    assert.equal(w.status, 0, w.stdout + w.stderr);
    const ok = spawnSync(process.execPath, [script, '--check', '--root', root], { encoding: 'utf8' });
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('committed docs/compliance/COMPLIANCE_REPORT.md is not stale', () => {
  const res = checkReport(REPO);
  assert.equal(res.ok, true, res.message);
});

// --- Wave 1 review item 9: status x evidence_basis table, severity heuristic note, version label. ---
test('renderReport has a status x evidence_basis table with a cell per combination', () => {
  const out = renderReport(matrix(ENTRIES));
  assert.match(out, /## Status by evidence basis/);
  assert.match(out, /\| status \| test-run \| static-read \| scout-grep-unverified \| total \|/);
  // compliant has one test-run row; partially_compliant has one scout row.
  assert.match(out, /\| compliant \| 1 \| 0 \| 0 \| 1 \|/);
  assert.match(out, /\| partially_compliant \| 0 \| 0 \| 1 \| 1 \|/);
});

test('renderReport states that severity is a heuristic and that protocol.version is a label', () => {
  const m = matrix(ENTRIES);
  m.protocol.version_is_label = true;
  const out = renderReport(m);
  assert.match(out, /Severity is a heuristic/);
  assert.match(out, /version `contracts-2026-11\+ADR-0016` is a label/);
});
