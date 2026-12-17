#!/usr/bin/env node
// Automated IP-Boundary & Dependency Policy Verifier (IP-BOUNDARY.md §§1, 3, 5, 6).
//
// Enforces:
//   1. CRP-IP-001 / §5 Dependency direction:
//      - `classrupted-parser-api` normal+build dependencies (direct and transitive) are ONLY
//        `classrupted-types` (zero codec/crypto/core/matching/external parser dependencies).
//      - Portable protocol crates (`classrupted-types`, `classrupted-codec`, `classrupted-crypto`,
//        `classrupted-core`, `classrupted-matching`) NEVER depend on `classrupted-parser-api`
//        (directly or transitively, including dev/build edges).
//   2. OD-01 / CRP-IP-011 Publication guard:
//      - Every workspace crate in `sdk/rust` has `publish = false` (`publish: []` in cargo metadata).
//   3. CRP-IP-001 / CRP-IP-010 Source & registry policy:
//      - No crate uses `git+` sources, paths outside the repository, or unapproved registries
//        (only `registry+https://github.com/rust-lang/crates.io-index` is allowed, per deny.toml).
//   4. CRP-IP-009 Public surface & synthetic vector provenance:
//      - No tracked binary artifacts (*.wasm, *.node, *.so, *.dll, *.dylib, *.exe) under
//        `protocol/` or `sdk/rust/`, and no `.gitmodules`.
//      - Every vector file under `protocol/test-vectors/` is listed in `manifest.json`, passes
//        exact byte-size and SHA-256 verification, carries `synthetic: true`, and has valid
//        provenance (`generator`, `oracle`/`oracleFiles`, or byte-identical `mirrorOf`).
//   5. CRP-IP-010 Third-party inventory (when present):
//      - If `protocol/schemas/third-party-inventory.json` exists, verifies that every external
//        crate in `sdk/rust/Cargo.lock` is recorded with name, version, and licence.
//
// Usage:
//   node protocol/tools/check-ip-boundary.mjs [--json]
// Exit 0 iff all checks pass; exit 1 on policy violation; exit 2 on usage/environment error.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 18)) {
  process.stderr.write(`check-ip-boundary: Node >= 22.18 required, found ${process.versions.node}\n`);
  process.exit(2);
}

const args = process.argv.slice(2);
const jsonMode = args.includes('--json');
const unknownArgs = args.filter((a) => a !== '--json');
if (unknownArgs.length > 0) {
  process.stderr.write(`usage: check-ip-boundary.mjs [--json]\nunknown argument: ${unknownArgs[0]}\n`);
  process.exit(2);
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const RUST_MANIFEST = path.join(ROOT, 'sdk/rust/Cargo.toml');
const RUST_LOCK = path.join(ROOT, 'sdk/rust/Cargo.lock');
const VECTORS_DIR = path.join(ROOT, 'protocol/test-vectors');
const MANIFEST_PATH = path.join(VECTORS_DIR, 'manifest.json');
const INVENTORY_PATH = path.join(ROOT, 'protocol/schemas/third-party-inventory.json');

const ALLOWED_REGISTRY = 'registry+https://github.com/rust-lang/crates.io-index';
const PORTABLE_CRATES = [
  'classrupted-types',
  'classrupted-codec',
  'classrupted-crypto',
  'classrupted-core',
  'classrupted-matching',
];
const PARSER_API_CRATE = 'classrupted-parser-api';
const ALLOWED_PARSER_API_DEPS = new Set(['classrupted-types']);
const FORBIDDEN_BINARY_EXTS = new Set(['.wasm', '.node', '.so', '.dll', '.dylib', '.exe']);

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

const checks = [];
const notes = [];
const failures = [];

function record(id, ok, detail) {
  checks.push({ id, ok, detail });
  if (!ok) failures.push({ id, detail });
}

function isInside(parentDir, childPath) {
  const rel = path.relative(path.resolve(parentDir), path.resolve(childPath));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

// ---- 1. Load cargo metadata --------------------------------------------------------------------
let meta;
try {
  const raw = execFileSync(
    'cargo',
    ['metadata', '--manifest-path', RUST_MANIFEST, '--locked', '--format-version', '1'],
    { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  meta = JSON.parse(raw);
} catch (e) {
  process.stderr.write(`check-ip-boundary: failed to run cargo metadata: ${e.message}\n`);
  process.exit(2);
}

const pkgById = new Map(meta.packages.map((p) => [p.id, p]));
const resolveById = new Map((meta.resolve?.nodes ?? []).map((n) => [n.id, n]));
const workspaceIds = new Set(meta.workspace_members ?? []);
const workspacePkgs = [...workspaceIds].map((id) => pkgById.get(id)).filter(Boolean);
const workspaceByName = new Map(workspacePkgs.map((p) => [p.name, p]));

/** Collect transitive dependency package names from resolve graph; if includeDev=false, skip dev-only edges. */
function transitiveDeps(rootId, { includeDev }) {
  const visited = new Set();
  const stack = [rootId];
  while (stack.length > 0) {
    const cur = stack.pop();
    const node = resolveById.get(cur);
    if (!node) continue;
    for (const dep of node.deps ?? []) {
      const kinds = dep.dep_kinds ?? [];
      const active = includeDev || kinds.length === 0 || kinds.some((k) => k.kind !== 'dev');
      if (!active) continue;
      if (!visited.has(dep.pkg)) {
        visited.add(dep.pkg);
        stack.push(dep.pkg);
      }
    }
  }
  return [...visited].map((id) => pkgById.get(id)?.name ?? id).sort();
}

// ---- 2. CRP-IP-001: classrupted-parser-api depends ONLY on classrupted-types -------------------
{
  const parserApi = workspaceByName.get(PARSER_API_CRATE);
  if (!parserApi) {
    record('ip-001-parser-api-deps', false, `workspace crate ${PARSER_API_CRATE} not found`);
  } else {
    const directNormal = parserApi.dependencies
      .filter((d) => d.kind !== 'dev')
      .map((d) => d.name)
      .sort();
    const transitiveNormal = transitiveDeps(parserApi.id, { includeDev: false });
    const badDirect = directNormal.filter((n) => !ALLOWED_PARSER_API_DEPS.has(n));
    const badTransitive = transitiveNormal.filter((n) => !ALLOWED_PARSER_API_DEPS.has(n));
    const ok = badDirect.length === 0 && badTransitive.length === 0 && directNormal.includes('classrupted-types');
    record(
      'ip-001-parser-api-deps',
      ok,
      ok
        ? `${PARSER_API_CRATE} normal/build closure is strictly [${transitiveNormal.join(', ')}]`
        : `${PARSER_API_CRATE} has disallowed normal/build deps: direct=[${badDirect.join(', ')}] transitive=[${badTransitive.join(', ')}]`,
    );
  }
}

// ---- 3. CRP-IP-001: portable protocol crates MUST NOT depend on classrupted-parser-api ---------
{
  const violations = [];
  for (const name of PORTABLE_CRATES) {
    const pkg = workspaceByName.get(name);
    if (!pkg) {
      violations.push(`${name}: missing from workspace`);
      continue;
    }
    const allTransitive = transitiveDeps(pkg.id, { includeDev: true });
    if (allTransitive.includes(PARSER_API_CRATE)) {
      violations.push(`${name} depends on ${PARSER_API_CRATE}`);
    }
  }
  record(
    'ip-001-portable-no-parser-api',
    violations.length === 0,
    violations.length === 0
      ? `none of [${PORTABLE_CRATES.join(', ')}] depend on ${PARSER_API_CRATE} (direct or transitive, incl. dev)`
      : violations.join('; '),
  );
}

// ---- 4. OD-01: every workspace crate has publish = false ---------------------------------------
{
  const publishable = [];
  for (const pkg of workspacePkgs) {
    // In cargo metadata, `publish = false` is represented as `publish: []`; `null` means crates.io allowed.
    if (!Array.isArray(pkg.publish) || pkg.publish.length !== 0) {
      publishable.push(`${pkg.name} (publish=${JSON.stringify(pkg.publish)})`);
    }
  }
  record(
    'od-01-publish-false',
    publishable.length === 0,
    publishable.length === 0
      ? `all ${workspacePkgs.length} workspace crates have publish = false`
      : `workspace crates missing publish = false: ${publishable.join(', ')}`,
  );
}

// ---- 5. CRP-IP-001 / CRP-IP-010: no git, outside-repo path, or unapproved registry deps --------
{
  const badSources = [];
  for (const pkg of meta.packages) {
    if (pkg.source === null) {
      if (!isInside(ROOT, pkg.manifest_path)) {
        badSources.push(`${pkg.name}@${pkg.version}: path outside repo (${pkg.manifest_path})`);
      }
    } else if (pkg.source.startsWith('git+')) {
      badSources.push(`${pkg.name}@${pkg.version}: git dependency (${pkg.source})`);
    } else if (pkg.source !== ALLOWED_REGISTRY) {
      badSources.push(`${pkg.name}@${pkg.version}: unapproved registry (${pkg.source})`);
    }
  }
  for (const pkg of workspacePkgs) {
    for (const dep of pkg.dependencies) {
      if (dep.source && dep.source.startsWith('git+')) {
        badSources.push(`${pkg.name} -> ${dep.name}: git source (${dep.source})`);
      } else if (dep.source && dep.source !== ALLOWED_REGISTRY) {
        badSources.push(`${pkg.name} -> ${dep.name}: unapproved registry (${dep.source})`);
      }
      if (dep.path && !isInside(ROOT, dep.path)) {
        badSources.push(`${pkg.name} -> ${dep.name}: path outside repo (${dep.path})`);
      }
    }
  }
  record(
    'ip-001-approved-sources',
    badSources.length === 0,
    badSources.length === 0
      ? `all ${meta.packages.length} resolved packages use in-repo paths or ${ALLOWED_REGISTRY}`
      : badSources.join('; '),
  );
}

// ---- 6. CRP-IP-009: no tracked binary artifacts under protocol/ or sdk/rust/, no .gitmodules ---
{
  const binaryViolations = [];
  if (existsSync(path.join(ROOT, '.gitmodules'))) {
    binaryViolations.push('.gitmodules present');
  }
  try {
    const tracked = execFileSync('git', ['ls-files', '--', 'protocol', 'sdk/rust'], {
      cwd: ROOT,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    })
      .split('\n')
      .filter(Boolean);
    for (const rel of tracked) {
      const ext = path.extname(rel).toLowerCase();
      if (FORBIDDEN_BINARY_EXTS.has(ext)) {
        binaryViolations.push(`tracked binary artifact: ${rel}`);
      }
    }
  } catch (e) {
    binaryViolations.push(`git ls-files failed: ${e.message}`);
  }
  record(
    'ip-009-no-binaries-or-submodules',
    binaryViolations.length === 0,
    binaryViolations.length === 0
      ? 'no tracked binary artifacts under protocol/ or sdk/rust/ and no .gitmodules'
      : binaryViolations.join('; '),
  );
}

// ---- 7. CRP-IP-009: manifest.json sha256, coverage, synthetic marker & provenance --------------
{
  const vecIssues = [];
  if (!existsSync(MANIFEST_PATH)) {
    vecIssues.push('protocol/test-vectors/manifest.json missing');
  } else {
    const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
    if (manifest.hash !== 'sha256' || !Array.isArray(manifest.vectors)) {
      vecIssues.push('manifest.json malformed (missing hash=sha256 or vectors array)');
    } else {
      const walkVectors = (dir, out = []) => {
        for (const name of readdirSync(dir).sort()) {
          const p = path.join(dir, name);
          if (statSync(p).isDirectory()) {
            if (name !== 'gen') walkVectors(p, out);
          } else if (name.endsWith('.json') && p !== MANIFEST_PATH) {
            out.push(path.relative(VECTORS_DIR, p).split(path.sep).join('/'));
          }
        }
        return out;
      };
      const onDisk = new Set(walkVectors(VECTORS_DIR));
      const inManifest = new Set();

      for (const entry of manifest.vectors) {
        inManifest.add(entry.path);
        const full = path.join(VECTORS_DIR, entry.path);
        if (!existsSync(full)) {
          vecIssues.push(`${entry.path}: file missing on disk`);
          continue;
        }
        const bytes = readFileSync(full);
        if (bytes.length !== entry.bytes) {
          vecIssues.push(`${entry.path}: size ${bytes.length} != manifest ${entry.bytes}`);
        }
        const digest = sha256(bytes);
        if (digest !== entry.sha256) {
          vecIssues.push(`${entry.path}: sha256 ${digest} != manifest ${entry.sha256}`);
        }
        if (entry.synthetic !== true) {
          vecIssues.push(`${entry.path}: missing synthetic: true in manifest.json`);
        }
        if (!['oracle-derived', 'rfc', 'app-fixture-mirror'].includes(entry.kind)) {
          vecIssues.push(`${entry.path}: unknown kind ${JSON.stringify(entry.kind)}`);
        }
        if (entry.kind === 'oracle-derived') {
          if (!Array.isArray(entry.generator) || entry.generator.length === 0) {
            vecIssues.push(`${entry.path}: oracle-derived vector has no generator recorded`);
          } else {
            for (const g of entry.generator) {
              if (!existsSync(path.join(ROOT, g))) {
                vecIssues.push(`${entry.path}: generator ${g} does not exist`);
              }
            }
          }
          if (!entry.oracle || typeof entry.oracle !== 'string') {
            vecIssues.push(`${entry.path}: oracle-derived vector has no oracle description`);
          }
        }
        if (entry.mirrorOf) {
          const mirrorFull = path.join(ROOT, entry.mirrorOf);
          if (!existsSync(mirrorFull)) {
            vecIssues.push(`${entry.path}: mirrorOf ${entry.mirrorOf} does not exist`);
          } else if (!bytes.equals(readFileSync(mirrorFull))) {
            vecIssues.push(`${entry.path}: differs from mirrorOf ${entry.mirrorOf}`);
          }
        }
        for (const ofile of entry.oracleFiles ?? []) {
          if (!existsSync(path.join(ROOT, ofile))) {
            vecIssues.push(`${entry.path}: oracleFile ${ofile} does not exist`);
          }
        }
      }

      for (const rel of onDisk) {
        if (!inManifest.has(rel)) {
          vecIssues.push(`${rel}: vector file on disk is not listed in manifest.json`);
        }
      }
    }
  }
  record(
    'ip-009-vector-manifest-provenance',
    vecIssues.length === 0,
    vecIssues.length === 0
      ? `all ${JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')).vectors.length} vector files verified (sha256, bytes, synthetic=true, provenance)`
      : vecIssues.join('; '),
  );
}

// ---- 8. CRP-IP-010: third-party-inventory.json coverage of sdk/rust/Cargo.lock -----------------
function parseCargoLockExternal(lockText) {
  const pkgs = [];
  let cur = null;
  for (const rawLine of lockText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '[[package]]') {
      if (cur && cur.source) pkgs.push(cur);
      cur = {};
      continue;
    }
    if (!cur) continue;
    const m = /^([a-zA-Z0-9_-]+)\s*=\s*"([^"]*)"$/.exec(line);
    if (m) cur[m[1]] = m[2];
  }
  if (cur && cur.source) pkgs.push(cur);
  return pkgs;
}

function extractInventoryRustEntries(doc) {
  const candidates = [];
  const collect = (arr) => {
    for (const item of arr) {
      if (!item || typeof item !== 'object') continue;
      const eco = String(item.ecosystem ?? item.kind ?? item.type ?? '').toLowerCase();
      if (eco && eco !== 'rust' && eco !== 'cargo' && eco !== 'crate') continue;
      if (typeof item.name === 'string') {
        candidates.push({
          name: item.name,
          version: typeof item.version === 'string' ? item.version : null,
          license: item.license ?? item.licence ?? item.spdx ?? null,
        });
      }
    }
  };
  if (Array.isArray(doc)) collect(doc);
  else if (doc && typeof doc === 'object') {
    for (const key of ['rustCrates', 'rust', 'crates', 'cargo', 'packages', 'dependencies', 'entries', 'items']) {
      if (Array.isArray(doc[key])) collect(doc[key]);
      else if (doc[key] && typeof doc[key] === 'object') {
        for (const [name, val] of Object.entries(doc[key])) {
          if (val && typeof val === 'object') {
            candidates.push({
              name: val.name ?? name,
              version: typeof val.version === 'string' ? val.version : null,
              license: val.license ?? val.licence ?? val.spdx ?? null,
            });
          }
        }
      }
    }
  }
  return candidates;
}

{
  if (!existsSync(INVENTORY_PATH)) {
    const lockExternal = existsSync(RUST_LOCK) ? parseCargoLockExternal(readFileSync(RUST_LOCK, 'utf8')).length : 0;
    const msg = `protocol/schemas/third-party-inventory.json not present in this checkout (${lockExternal} external crates in sdk/rust/Cargo.lock); skipped gracefully until merged`;
    notes.push(msg);
    record('ip-010-third-party-inventory', true, `SKIPPED (not yet merged): ${msg}`);
  } else {
    const invDoc = JSON.parse(readFileSync(INVENTORY_PATH, 'utf8'));
    const invEntries = extractInventoryRustEntries(invDoc);
    const lockExternal = parseCargoLockExternal(readFileSync(RUST_LOCK, 'utf8'));
    const byNameVer = new Map();
    const byName = new Map();
    for (const e of invEntries) {
      if (e.version) byNameVer.set(`${e.name}@${e.version}`, e);
      byName.set(e.name, e);
    }
    const missing = [];
    const unlicensed = [];
    for (const pkg of lockExternal) {
      const key = `${pkg.name}@${pkg.version}`;
      const hit = byNameVer.get(key) ?? byName.get(pkg.name);
      if (!hit) {
        missing.push(key);
      } else if (hit.version && hit.version !== pkg.version) {
        missing.push(`${key} (inventory has ${hit.version})`);
      } else if (!hit.license || typeof hit.license !== 'string' || hit.license.trim() === '') {
        unlicensed.push(key);
      }
    }
    const invIssues = [];
    if (missing.length > 0) invIssues.push(`missing from inventory (${missing.length}): ${missing.slice(0, 10).join(', ')}`);
    if (unlicensed.length > 0) invIssues.push(`missing licence (${unlicensed.length}): ${unlicensed.slice(0, 10).join(', ')}`);
    record(
      'ip-010-third-party-inventory',
      invIssues.length === 0,
      invIssues.length === 0
        ? `all ${lockExternal.length} external crates in sdk/rust/Cargo.lock accounted for in third-party-inventory.json`
        : invIssues.join('; '),
    );
  }
}

// ---- Report ------------------------------------------------------------------------------------
const ok = failures.length === 0;
if (jsonMode) {
  process.stdout.write(JSON.stringify({ ok, checks, notes, failures }, null, 2) + '\n');
} else {
  for (const c of checks) {
    process.stdout.write(`${c.ok ? 'PASS' : 'FAIL'}  ${c.id}: ${c.detail}\n`);
  }
  for (const n of notes) {
    process.stdout.write(`NOTE  ${n}\n`);
  }
  process.stdout.write(`RESULT ${ok ? 'PASS' : 'FAIL'} (${checks.length - failures.length}/${checks.length} checks passed)\n`);
}
process.exit(ok ? 0 : 1);
