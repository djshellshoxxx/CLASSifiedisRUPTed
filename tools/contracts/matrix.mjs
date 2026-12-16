#!/usr/bin/env node
// Validates planning/compliance/compliance-matrix.json (protocol compliance matrix) and its coverage of
// planning/contracts/CTR-*.md. Structural only: passing proves the matrix is well formed and complete,
// not that the code complies. `compliant` rows must cite a test file that references the rule.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const MATRIX_PATH = 'planning/compliance/compliance-matrix.json';
export const CONTRACTS_DIR = 'planning/contracts';

export const COMPLIANCE_STATUSES = [
  'compliant', 'partially_compliant', 'noncompliant', 'not_implemented',
  'blocked_by_sdk', 'blocked_by_specification', 'not_applicable', 'unverified',
];
export const SEVERITIES = ['P0', 'P1', 'P2', 'P3', 'none'];
export const EVIDENCE_BASES = ['test-run', 'static-read', 'scout-grep-unverified'];
// Durable owners (packages or teams). `unassigned` is explicit; session-scoped labels are not allowed.
export const OWNERS = [
  'kernel', 'security', 'federation', 'commerce', 'privacy', 'platform', 'comms', 'identity',
  'protocol-team', 'app-pwa', 'unassigned',
];
const ENTRY_FIELDS = [
  'requirement_id', 'protocol_version', 'application_component', 'sdk_interface', 'compliance_status',
  'severity', 'evidence', 'current_behavior', 'expected_behavior', 'remediation', 'owner', 'verification',
  'evidence_basis',
];
const REQUIREMENT_ID = /^(CTR-[A-Z]+-\d{3}:[A-Z]+-\d+|DIV-\d{2})$/;
// A compliant row must be backed by a test or spec file, in the same shape the test runner uses.
const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$|\.py$/;
// Contract bullet: `- **ID-n**` or `- **ID-n (ALIAS-m)**` (an ADR amendment naming an earlier rule).
const BULLET = /^- \*\*([A-Z]+-\d+)(?: \(([A-Z]+-\d+)\))?\*\*/;

/** Loads the committed matrix JSON from a repository root. */
export function loadMatrix(root = ROOT) {
  return JSON.parse(readFileSync(join(root, MATRIX_PATH), 'utf8'));
}

/** Strips a trailing :line suffix from an evidence reference. */
export function evidencePath(ref) {
  return String(ref).replace(/:\d+$/, '');
}

/** Splits `path[:line]` into { path, line } (line is null when absent). */
export function parseRef(ref) {
  const m = /^(.*?)(?::(\d+))?$/.exec(String(ref));
  return { path: m[1], line: m[2] === undefined ? null : Number(m[2]) };
}

/** A repo-relative, normalized path with no `..` segment and no leading slash. */
export function isSafeRel(rel) {
  if (typeof rel !== 'string' || rel === '' || rel.startsWith('/') || rel.includes('\\')) return false;
  if (rel.split('/').some((seg) => seg === '..' || seg === '')) return false;
  return posix.normalize(rel) === rel;
}

function fileText(root, rel) {
  if (!isSafeRel(rel)) return null;
  const p = join(root, rel);
  if (!existsSync(p) || !statSync(p).isFile()) return null;
  return readFileSync(p, 'utf8');
}

function lineCount(text) {
  return text.endsWith('\n') ? text.split('\n').length - 1 : text.split('\n').length;
}

/** Short rule id from a requirement id: CTR-FED-001:FED-2 -> FED-2. */
const shortId = (requirementId) => requirementId.split(':').pop();

/** Identifiers a compliant claim cites: camelCase or UPPER_SNAKE tokens in current_behavior. */
export function citedSymbols(text) {
  const tokens = String(text).match(/\b[A-Za-z_][A-Za-z0-9_]*\b/g) ?? [];
  return [...new Set(tokens.filter((t) => /^[a-z]+[A-Z][A-Za-z0-9]*$/.test(t) || /^[A-Z][A-Z0-9]*(_[A-Z0-9]+)+$/.test(t)))];
}

/** Returns a list of human-readable errors (empty when valid). Coverage is checked by validateCoverage. */
export function validateMatrix(m, { root = ROOT } = {}) {
  const errors = [];
  if (!m || typeof m !== 'object') return ['matrix is not an object'];
  if (m.schema_version !== 1) errors.push(`schema_version must be 1, got ${m.schema_version}`);
  if (!m.protocol || typeof m.protocol !== 'object') {
    errors.push('protocol block missing');
  } else {
    for (const k of ['name', 'version']) if (typeof m.protocol[k] !== 'string') errors.push(`protocol.${k} must be a string`);
    if (m.protocol.version_is_label !== true) {
      errors.push('protocol.version_is_label must be true: protocol.version is a label, not a constant from the repository');
    }
    if (!Array.isArray(m.protocol.spec_paths)) {
      errors.push('protocol.spec_paths must be an array');
    } else {
      for (const p of m.protocol.spec_paths) {
        const ok = isSafeRel(p) && existsSync(join(root, p)) && statSync(join(root, p)).isDirectory();
        if (!ok) errors.push(`protocol.spec_paths entry does not exist as a directory: ${p}`);
      }
    }
  }
  if (!m.sdk || typeof m.sdk !== 'object') {
    errors.push('sdk block missing');
  } else {
    if (typeof m.sdk.name !== 'string') errors.push('sdk.name must be a string');
    if (typeof m.sdk.status !== 'string') errors.push('sdk.status must be a string');
    if (!('version' in m.sdk) || !('pin' in m.sdk)) errors.push('sdk.version and sdk.pin must be present (null allowed)');
  }
  if (!Array.isArray(m.entries)) return [...errors, 'entries must be an array'];

  const seen = new Set();
  m.entries.forEach((e, i) => {
    const id = e?.requirement_id ?? `#${i}`;
    const where = `entry ${id}`;
    for (const f of ENTRY_FIELDS) if (typeof e?.[f] !== 'string') errors.push(`${where}: field ${f} must be a string`);
    for (const k of Object.keys(e ?? {})) if (!ENTRY_FIELDS.includes(k)) errors.push(`${where}: unexpected field ${k}`);
    if (typeof e?.requirement_id === 'string') {
      if (!REQUIREMENT_ID.test(e.requirement_id)) errors.push(`${where}: requirement_id has invalid format`);
      if (seen.has(e.requirement_id)) errors.push(`duplicate requirement_id ${e.requirement_id}`);
      seen.add(e.requirement_id);
    }
    if (!COMPLIANCE_STATUSES.includes(e?.compliance_status)) errors.push(`${where}: compliance_status invalid: ${e?.compliance_status}`);
    if (!SEVERITIES.includes(e?.severity)) errors.push(`${where}: severity invalid: ${e?.severity}`);
    if (!OWNERS.includes(e?.owner)) errors.push(`${where}: owner invalid: ${e?.owner}`);
    if (!EVIDENCE_BASES.includes(e?.evidence_basis)) errors.push(`${where}: evidence_basis invalid: ${e?.evidence_basis}`);

    if (typeof e?.evidence === 'string') {
      const { path, line } = parseRef(e.evidence);
      if (!isSafeRel(path)) {
        errors.push(`${where}: unsafe evidence path (no .. or absolute paths): ${e.evidence}`);
      } else if (!existsSync(join(root, path)) || !statSync(join(root, path)).isFile()) {
        errors.push(`${where}: evidence path does not exist: ${path}`);
      } else {
        const count = lineCount(fileText(root, path));
        if (line !== null && (line < 1 || line > count)) {
          errors.push(`${where}: evidence line ${line} outside 1..${count} in ${path} (${e.evidence})`);
        }
      }
    }

    if (e?.compliance_status === 'compliant') {
      if (e.evidence_basis !== 'test-run') errors.push(`${where}: compliant requires evidence_basis test-run`);
      if (e.severity !== 'none') errors.push(`${where}: compliant must have severity none`);
      if (e.verification === 'none') {
        errors.push(`${where}: compliant requires an existing verification test path, got ${e.verification}`);
      } else if (!isSafeRel(e.verification)) {
        errors.push(`${where}: unsafe verification path (no .. or absolute paths): ${e.verification}`);
      } else if (!TEST_FILE.test(e.verification)) {
        errors.push(`${where}: compliant verification must be a test or spec file, got ${e.verification}`);
      } else {
        const text = fileText(root, e.verification);
        if (text === null) {
          errors.push(`${where}: compliant requires an existing verification test path, got ${e.verification}`);
        } else {
          const cites = citedSymbols(e.current_behavior);
          const referenced = text.includes(shortId(e.requirement_id)) || cites.some((sym) => text.includes(sym));
          if (!referenced) {
            errors.push(`${where}: verification ${e.verification} does not reference rule ${shortId(e.requirement_id)} or any cited symbol (${cites.join(', ') || 'none'})`);
          }
        }
      }
    } else if (e?.severity === 'none' && e?.compliance_status !== 'not_applicable') {
      errors.push(`${where}: severity none only allowed for compliant or not_applicable`);
    }
    if (typeof e?.verification === 'string' && e.verification !== 'none' && e.compliance_status !== 'compliant') {
      if (!isSafeRel(e.verification)) errors.push(`${where}: unsafe verification path: ${e.verification}`);
      else if (!fileText(root, e.verification)) errors.push(`${where}: verification path does not exist: ${e.verification}`);
    }
  });
  return errors;
}

/**
 * Coverage: every `- **ID-n**` bullet in planning/contracts/CTR-*.md has a CTR row, and every CTR row has a
 * bullet. An alias `- **ID-n (ALIAS-m)**` is an ADR amendment: the bullet keeps its own row, and the alias must name
 * another bullet in the same contract file (otherwise it is an error). Returns the mismatches and the aliases.
 */
export function validateCoverage(m, { root = ROOT } = {}) {
  const bullets = new Map(); // requirement_id -> { alias }
  const dir = join(root, CONTRACTS_DIR);
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => /^CTR-.+\.md$/.test(f)).sort() : [];
  const aliasErrors = [];
  for (const f of files) {
    const stem = f.replace(/\.md$/, '').replace(/^CTR-/, '');
    const lines = readFileSync(join(dir, f), 'utf8').split('\n');
    const local = [];
    for (const line of lines) {
      const mm = BULLET.exec(line);
      if (mm) local.push({ id: mm[1], alias: mm[2] ?? null });
    }
    const localIds = new Set(local.map((b) => b.id));
    for (const b of local) {
      const reqId = `CTR-${stem}:${b.id}`;
      bullets.set(reqId, { alias: b.alias });
      if (b.alias !== null && !localIds.has(b.alias)) {
        aliasErrors.push(`alias ${b.alias} of ${reqId} names no bullet in ${CONTRACTS_DIR}/${f}`);
      }
    }
  }
  const rows = new Set((m.entries ?? []).map((e) => e.requirement_id).filter((id) => id.startsWith('CTR-')));
  const missingRows = [...bullets.keys()].filter((id) => !rows.has(id)).sort().map((id) => `contract bullet without matrix row: ${id}`);
  const missingBullets = [...rows].filter((id) => !bullets.has(id)).sort().map((id) => `matrix row without contract bullet: ${id}`);
  const aliases = [...bullets.entries()].filter(([, v]) => v.alias !== null).map(([id, v]) => ({ bullet: id, alias: v.alias }));
  return { missingRows, missingBullets, aliases, errors: [...missingRows, ...missingBullets, ...aliasErrors] };
}
