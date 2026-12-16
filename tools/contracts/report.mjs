#!/usr/bin/env node
// Renders docs/compliance/COMPLIANCE_REPORT.md from the compliance matrix, deterministically.
// Usage: node tools/contracts/report.mjs --write | --check [--root <dir>]
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { rootArg, runMain } from './args.mjs';
import { COMPLIANCE_STATUSES, EVIDENCE_BASES, loadMatrix, ROOT } from './matrix.mjs';

export const REPORT_PATH = 'docs/compliance/COMPLIANCE_REPORT.md';
const ATTENTION = ['noncompliant', 'partially_compliant', 'not_implemented'];

const cell = (v) => String(v).replace(/\|/g, '\\|').replace(/\s+/g, ' ');
const byId = (a, b) => (a.requirement_id < b.requirement_id ? -1 : a.requirement_id > b.requirement_id ? 1 : 0);

/** Pure function: matrix object in, markdown text out. Output depends only on matrix content. */
export function renderReport(m) {
  const entries = [...m.entries].sort(byId);
  const count = (pred) => entries.filter(pred).length;
  const lines = [];
  lines.push('# Protocol compliance report', '');
  lines.push('> Generated from `planning/compliance/compliance-matrix.json` by `node tools/contracts/report.mjs --write`. Do not edit by hand.');
  lines.push('>');
  lines.push('> Structural gates (`node tools/contracts/check.mjs`): passing does NOT prove behavioural protocol compliance.');
  lines.push('>');
  lines.push('> Caveat: scout-derived rows are unverified. Rows with `evidence_basis` `scout-grep-unverified` come from a grep-based pass and have not been executed.');
  lines.push('');
  lines.push(`- Protocol: \`${m.protocol.name}\`; version \`${m.protocol.version}\` is a label (not a repository constant)`);
  lines.push(`- SDK: \`${m.sdk.name}\`, status \`${m.sdk.status}\`, version ${m.sdk.version === null ? 'none' : `\`${m.sdk.version}\``}, pin ${m.sdk.pin === null ? 'none' : `\`${m.sdk.pin}\``}`);
  lines.push(`- Entries: ${entries.length} (contract rules: ${count((e) => e.requirement_id.startsWith('CTR-'))}, divergences: ${count((e) => e.requirement_id.startsWith('DIV-'))})`);
  lines.push(`- Scout-derived (unverified) rows: ${count((e) => e.evidence_basis === 'scout-grep-unverified')}`, '');

  lines.push('## Counts by compliance status', '', '| status | count |', '| --- | ---: |');
  for (const s of COMPLIANCE_STATUSES) lines.push(`| ${s} | ${count((e) => e.compliance_status === s)} |`);
  lines.push('');

  lines.push('## Status by evidence basis', '', `| status | ${EVIDENCE_BASES.join(' | ')} | total |`, `| --- | ${EVIDENCE_BASES.map(() => '---:').join(' | ')} | ---: |`);
  for (const s of COMPLIANCE_STATUSES) {
    const cells = EVIDENCE_BASES.map((b) => count((e) => e.compliance_status === s && e.evidence_basis === b));
    lines.push(`| ${s} | ${cells.join(' | ')} | ${count((e) => e.compliance_status === s)} |`);
  }
  lines.push('', 'Only `test-run` rows were executed. `static-read` rows were read but not run. `scout-grep-unverified` rows come from a grep pass.', '');

  lines.push('## Counts by severity', '', 'Severity is a heuristic: it is assigned from family tables, not measured, and is not a risk score.', '', '| severity | count |', '| --- | ---: |');
  for (const s of ['P0', 'P1', 'P2', 'P3', 'none']) lines.push(`| ${s} | ${count((e) => e.severity === s)} |`);
  lines.push('');

  lines.push('## P0/P1 entries needing work (noncompliant, partially compliant, not implemented)', '');
  lines.push('| requirement_id | status | severity | owner | evidence | evidence_basis |', '| --- | --- | --- | --- | --- | --- |');
  const attention = entries.filter((e) => ATTENTION.includes(e.compliance_status) && (e.severity === 'P0' || e.severity === 'P1'));
  for (const e of attention) {
    lines.push(`| ${cell(e.requirement_id)} | ${cell(e.compliance_status)} | ${cell(e.severity)} | ${cell(e.owner)} | ${cell(e.evidence)} | ${cell(e.evidence_basis)} |`);
  }
  if (attention.length === 0) lines.push('| none | | | | | |');
  lines.push('');

  lines.push('## Divergences (DIV)', '', '| id | severity | owner | summary |', '| --- | --- | --- | --- |');
  for (const e of entries.filter((x) => x.requirement_id.startsWith('DIV-'))) {
    lines.push(`| ${cell(e.requirement_id)} | ${cell(e.severity)} | ${cell(e.owner)} | ${cell(e.current_behavior)} |`);
  }
  lines.push('');
  return `${lines.join('\n')}\n`;
}

/** Writes the rendered report under root. */
export function writeReport(root = ROOT) {
  const out = join(root, REPORT_PATH);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, renderReport(loadMatrix(root)));
  return out;
}

/** Returns { ok, message }. Fails when the committed report is missing or differs from a fresh render. */
export function checkReport(root = ROOT) {
  const expected = renderReport(loadMatrix(root));
  const path = join(root, REPORT_PATH);
  const actual = existsSync(path) ? readFileSync(path, 'utf8') : null;
  if (actual === expected) return { ok: true, message: `${REPORT_PATH} is up to date` };
  return { ok: false, message: `${REPORT_PATH} is stale or missing; run node tools/contracts/report.mjs --write` };
}

function main(argv) {
  const args = argv.slice(2);
  const root = rootArg(args);
  if (args.includes('--write')) {
    console.log(`wrote ${writeReport(root)}`);
    return 0;
  }
  if (args.includes('--check')) {
    const res = checkReport(root);
    console.log(`${res.ok ? 'PASS' : 'FAIL'} report: ${res.message}`);
    return res.ok ? 0 : 1;
  }
  console.error('usage: node tools/contracts/report.mjs --write | --check [--root <dir>]');
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = runMain(main, process.argv);
}
