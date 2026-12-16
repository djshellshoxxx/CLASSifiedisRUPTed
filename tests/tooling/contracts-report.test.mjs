import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { renderReport, writeReport, checkReport, renderCountsBlock, REPORT_PATH, COUNTS_DOC, COUNTS_BEGIN, COUNTS_END } from '../../tools/contracts/report.mjs';
import { loadMatrix } from '../../tools/contracts/matrix.mjs';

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

// --- Counts in docs/protocol/COORDINATION.md are generated from the matrix, never hand-typed. ---

const coordination = (body) => `# Coordination\n\nintro\n\n${COUNTS_BEGIN}\n${body}\n${COUNTS_END}\n\noutro\n`;

test('renderCountsBlock derives every number from the matrix: totals, CTR and DIV status counts, DIV status table', () => {
  const block = renderCountsBlock(matrix(ENTRIES));
  assert.match(block, /Entries: 4 \(contract rules: 3, divergences: 1\)/);
  assert.match(block, /CTR rows \(3\): 1 `compliant`, 1 `partially_compliant`, 1 `noncompliant` \(sums to 3\)/);
  assert.match(block, /DIV rows \(1\): 1 `noncompliant` \(sums to 1\)/);
  assert.match(block, /\| DIV-01 \| P1 \| noncompliant \|/);
  // changing one status changes the block
  const flipped = renderCountsBlock(matrix(ENTRIES.map((e) => (e.requirement_id === 'DIV-01' ? { ...e, compliance_status: 'unverified' } : e))));
  assert.notEqual(flipped, block);
  assert.match(flipped, /\| DIV-01 \| P1 \| unverified \|/);
  assert.equal(renderCountsBlock(matrix([...ENTRIES].reverse())), block, 'order independent');
});

test('write fills the COORDINATION.md counts block and check fails when the block is hand-edited or stale', () => {
  const root = tmpRoot();
  try {
    writeFileSync(join(root, 'planning/compliance/compliance-matrix.json'), JSON.stringify(matrix(ENTRIES), null, 2));
    mkdirSync(join(root, 'docs/protocol'), { recursive: true });
    writeFileSync(join(root, COUNTS_DOC), coordination('PLACEHOLDER'));
    writeReport(root);
    const filled = readFileSync(join(root, COUNTS_DOC), 'utf8');
    assert.ok(filled.includes(renderCountsBlock(matrix(ENTRIES))));
    assert.ok(filled.startsWith('# Coordination\n\nintro\n') && filled.endsWith('\noutro\n'), 'text outside the markers is untouched');
    assert.equal(checkReport(root).ok, true);
    // hand-typed number
    writeFileSync(join(root, COUNTS_DOC), filled.replace('1 `compliant`', '5 `compliant`'));
    const hand = checkReport(root);
    assert.equal(hand.ok, false);
    assert.match(hand.message, /docs\/protocol\/COORDINATION\.md counts block is stale/);
    writeReport(root);
    assert.equal(checkReport(root).ok, true);
    // matrix changes, doc not regenerated
    writeFileSync(join(root, 'planning/compliance/compliance-matrix.json'), JSON.stringify(matrix([...ENTRIES, row('CTR-Z-001:Z-9', 'not_implemented', 'P2')]), null, 2));
    writeFileSync(join(root, REPORT_PATH), renderReport(matrix([...ENTRIES, row('CTR-Z-001:Z-9', 'not_implemented', 'P2')])));
    assert.match(checkReport(root).message, /counts block is stale/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a COORDINATION.md without the counts markers fails check and write (no silent skip), a missing file is allowed', () => {
  const root = tmpRoot();
  try {
    writeFileSync(join(root, 'planning/compliance/compliance-matrix.json'), JSON.stringify(matrix(ENTRIES), null, 2));
    writeReport(root);
    assert.equal(checkReport(root).ok, true, 'no COORDINATION.md: nothing to check');
    mkdirSync(join(root, 'docs/protocol'), { recursive: true });
    writeFileSync(join(root, COUNTS_DOC), '# Coordination\n\nno markers here\n');
    const res = checkReport(root);
    assert.equal(res.ok, false);
    assert.match(res.message, /has no matrix-counts block/);
    assert.throws(() => writeReport(root), /has no matrix-counts block/);
    writeFileSync(join(root, COUNTS_DOC), `${COUNTS_BEGIN}\nx\n${COUNTS_BEGIN}\ny\n${COUNTS_END}\n`);
    assert.match(checkReport(root).message, /has no matrix-counts block|exactly one/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('committed COORDINATION.md counts equal the committed matrix (derived, not hand-typed)', () => {
  const m = loadMatrix(REPO);
  const doc = readFileSync(join(REPO, COUNTS_DOC), 'utf8');
  assert.ok(doc.includes(renderCountsBlock(m)), 'run node tools/contracts/report.mjs --write');
  const ctr = m.entries.filter((e) => e.requirement_id.startsWith('CTR-'));
  const compliant = ctr.filter((e) => e.compliance_status === 'compliant').length;
  assert.ok(doc.includes(`CTR rows (${ctr.length}): ${compliant} \`compliant\``));
});
