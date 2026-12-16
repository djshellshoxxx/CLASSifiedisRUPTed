#!/usr/bin/env node
// Validates planning/compliance/compliance-matrix.json (protocol compliance matrix).
// Structural only: passing proves the matrix is well formed, not that the code complies.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const MATRIX_PATH = 'planning/compliance/compliance-matrix.json';

export const COMPLIANCE_STATUSES = [
  'compliant', 'partially_compliant', 'noncompliant', 'not_implemented',
  'blocked_by_sdk', 'blocked_by_specification', 'not_applicable', 'unverified',
];
export const SEVERITIES = ['P0', 'P1', 'P2', 'P3', 'none'];
export const EVIDENCE_BASES = ['test-run', 'static-read', 'scout-grep-unverified'];
export const OWNERS = ['A', 'B', 'C', 'D', 'E', 'F', 'protocol-team'];
const ENTRY_FIELDS = [
  'requirement_id', 'protocol_version', 'application_component', 'sdk_interface', 'compliance_status',
  'severity', 'evidence', 'current_behavior', 'expected_behavior', 'remediation', 'owner', 'verification',
  'evidence_basis',
];
const REQUIREMENT_ID = /^(CTR-[A-Z]+-\d{3}:[A-Z]+-\d+|DIV-\d{2})$/;

/** Loads the committed matrix JSON from a repository root. */
export function loadMatrix(root = ROOT) {
  return JSON.parse(readFileSync(join(root, MATRIX_PATH), 'utf8'));
}

/** Strips a trailing :line suffix from an evidence reference. */
export function evidencePath(ref) {
  return String(ref).replace(/:\d+$/, '');
}

function fileExists(root, rel) {
  if (typeof rel !== 'string' || rel.startsWith('/') || rel.split('/').includes('..')) return false;
  const p = join(root, rel);
  return existsSync(p) && statSync(p).isFile();
}

/** Returns a list of human-readable errors (empty when valid). */
export function validateMatrix(m, { root = ROOT } = {}) {
  const errors = [];
  if (!m || typeof m !== 'object') return ['matrix is not an object'];
  if (m.schema_version !== 1) errors.push(`schema_version must be 1, got ${m.schema_version}`);
  if (!m.protocol || typeof m.protocol !== 'object') {
    errors.push('protocol block missing');
  } else {
    for (const k of ['name', 'version']) if (typeof m.protocol[k] !== 'string') errors.push(`protocol.${k} must be a string`);
    if (!Array.isArray(m.protocol.spec_paths)) errors.push('protocol.spec_paths must be an array');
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
      const p = evidencePath(e.evidence);
      if (!fileExists(root, p)) errors.push(`${where}: evidence path does not exist: ${p}`);
    }
    if (e?.compliance_status === 'compliant') {
      if (e.evidence_basis !== 'test-run') errors.push(`${where}: compliant requires evidence_basis test-run`);
      if (e.verification === 'none' || !fileExists(root, e.verification)) {
        errors.push(`${where}: compliant requires an existing verification test path, got ${e.verification}`);
      }
      if (e.severity !== 'none') errors.push(`${where}: compliant must have severity none`);
    } else if (e?.severity === 'none' && e?.compliance_status !== 'not_applicable') {
      errors.push(`${where}: severity none only allowed for compliant or not_applicable`);
    }
    if (typeof e?.verification === 'string' && e.verification !== 'none' && !fileExists(root, e.verification)) {
      errors.push(`${where}: verification path does not exist: ${e.verification}`);
    }
  });
  return errors;
}
