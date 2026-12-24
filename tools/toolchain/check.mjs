#!/usr/bin/env node
// Checks that every toolchain and dependency pin in the repository agrees. Reads files only.
// Usage: node tools/toolchain/check.mjs [--json] [--root <dir>]
// Exit 0: consistent. Exit 1: findings. Exit 2: usage error or unreadable input.
// Accepted mismatches go in tools/toolchain/exceptions.json as { "id", "reason" }; a stale entry is a finding.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const EXACT = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];

// Optional at import time so that doctor.mjs can read pins before packages are installed.
const YAML = await import('yaml').then((m) => m.default, () => null);

export class InputError extends Error {}

function read(root, file) {
  try {
    return readFileSync(join(root, file), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new InputError(`cannot read ${file} (${error.code})`);
  }
}
function required(root, file) {
  const text = read(root, file);
  if (text === null) throw new InputError(`missing ${file}`);
  return text;
}
function json(text, file) {
  try {
    return JSON.parse(text);
  } catch {
    throw new InputError(`${file} is not valid JSON`);
  }
}

/** `key = value` lines of one TOML table. The pinned manifests are line-structured, so no TOML parser is needed. */
function tomlTable(text, table) {
  const entries = new Map();
  let current = '';
  for (const line of text.split(/\r?\n/)) {
    const head = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/.exec(line);
    if (head) current = head[1].trim();
    const pair = current === table ? /^\s*([A-Za-z0-9_.-]+)\s*=\s*(.+?)\s*$/.exec(line) : null;
    if (pair) entries.set(pair[1], pair[2]);
  }
  return entries;
}
const tomlString = (value) => /^"([^"]*)"/.exec(value ?? '')?.[1] ?? null;

/** The versions the repository pins; null where a pin is absent or not in the expected form. */
export function readPins(root = ROOT) {
  const toolchain = tomlTable(read(root, 'sdk/rust/rust-toolchain.toml') ?? '', 'toolchain');
  const channel = tomlString(toolchain.get('channel'));
  const bindgen = tomlString(tomlTable(read(root, 'sdk/rust/wasm/Cargo.toml') ?? '', 'dependencies').get('wasm-bindgen'));
  const manifest = json(read(root, 'package.json') ?? '{}', 'package.json');
  return {
    rust: channel !== null && EXACT.test(channel) ? channel : null,
    rustExtraKeys: [...toolchain.keys()].filter((key) => key !== 'channel').sort(),
    msrv: tomlString(tomlTable(read(root, 'sdk/rust/Cargo.toml') ?? '', 'workspace.package').get('rust-version')),
    wasmBindgen: bindgen?.startsWith('=') && EXACT.test(bindgen.slice(1)) ? bindgen.slice(1) : null,
    packageManager: manifest.packageManager ?? null,
    pnpm: /^pnpm@(\d+\.\d+\.\d+)(?:\+sha\d+\.[0-9a-f]+)?$/.exec(manifest.packageManager ?? '')?.[1] ?? null,
    nodeEngine: manifest.engines?.node ?? null,
  };
}

/** Every value of `key` anywhere in a parsed workflow. */
function valuesOf(node, key, out = []) {
  if (node === null || typeof node !== 'object') return out;
  for (const [name, value] of Object.entries(node)) {
    if (name === key) out.push(value);
    valuesOf(value, key, out);
  }
  return out;
}

function loadWorkflows(root) {
  const dir = '.github/workflows';
  if (!existsSync(join(root, dir))) return [];
  if (YAML === null) throw new InputError('the yaml package is not installed; run: corepack pnpm install --frozen-lockfile');
  return readdirSync(join(root, dir))
    .filter((name) => /\.ya?ml$/.test(name))
    .sort()
    .map((name) => {
      const file = `${dir}/${name}`;
      try {
        // The failsafe schema keeps every scalar a string, so a version is never read as a number.
        return { file, doc: YAML.parse(required(root, file), { schema: 'failsafe' }) };
      } catch (error) {
        if (error instanceof InputError) throw error;
        throw new InputError(`${file} is not valid YAML`);
      }
    });
}

function loadPackages(root) {
  const found = [];
  for (const folder of ['apps', 'packages']) {
    if (!existsSync(join(root, folder))) continue;
    for (const name of readdirSync(join(root, folder)).sort()) {
      const file = `${folder}/${name}/package.json`;
      const text = read(root, file);
      if (text !== null) found.push({ file, manifest: json(text, file) });
    }
  }
  return found;
}

function collectFindings(root, pins, workflows) {
  const findings = [];
  const add = (id, file, message) => findings.push({ id, file, message });
  const toolchainFile = 'sdk/rust/rust-toolchain.toml';

  if (pins.rust === null) add('rust-toolchain-channel', toolchainFile, 'channel must be an exact x.y.z version');
  for (const key of pins.rustExtraKeys) add(`rust-toolchain-extra:${key}`, toolchainFile, `only channel is allowed, found ${key}`);
  if (pins.wasmBindgen === null) add('wasm-bindgen-pin', 'sdk/rust/wasm/Cargo.toml', 'wasm-bindgen must be pinned as "=x.y.z"');
  if (pins.pnpm === null) add('package-manager', 'package.json', `packageManager must be an exact pnpm version, found ${pins.packageManager}`);

  const msrv = /^\d+\.\d+$/.test(pins.msrv ?? '') ? `${pins.msrv}.0` : pins.msrv;
  const expected = [
    ['RUST_TOOLCHAIN', 'rust-toolchain', pins.rust, toolchainFile],
    ['MSRV_TOOLCHAIN', 'msrv', msrv, 'rust-version in sdk/rust/Cargo.toml'],
    ['WASM_BINDGEN_VERSION', 'wasm-bindgen', pins.wasmBindgen, 'sdk/rust/wasm/Cargo.toml'],
  ];
  for (const [variable, rule, want, source] of expected) {
    let seen = 0;
    for (const { file, doc } of workflows) {
      for (const value of valuesOf(doc, variable)) {
        seen += 1;
        if (value !== want) add(`${rule}:${file}`, file, `${variable} is ${value} but ${source} says ${want}`);
      }
    }
    // A renamed variable must not turn the comparison into a silent no-op.
    if (seen === 0) add(`${rule}:unset`, '.github/workflows', `no workflow sets ${variable}`);
  }

  for (const { file, doc } of workflows) {
    for (const use of valuesOf(doc, 'uses')) {
      if (!/^[^@\s]+@[0-9a-f]{40}$/.test(use) || use.startsWith('docker:')) {
        add(`unpinned-action:${file}:${use}`, file, `${use} is not pinned to a full commit SHA`);
      }
    }
    if (!doc || typeof doc !== 'object' || (doc.permissions ?? '') === '') {
      add(`permissions:${file}`, file, 'no top-level permissions block');
    }
  }

  const rootManifest = json(required(root, 'package.json'), 'package.json');
  for (const [name, version] of Object.entries(rootManifest.devDependencies ?? {})) {
    if (!version.startsWith('workspace:') && !EXACT.test(version)) add(`dev-dependency:${name}`, 'package.json', `${name} is ${version}, not an exact version`);
  }

  const packages = loadPackages(root);
  const versions = new Map();
  for (const { file, manifest } of packages) {
    for (const field of DEPENDENCY_FIELDS) {
      for (const [name, version] of Object.entries(manifest[field] ?? {})) {
        if (version.startsWith('workspace:')) continue;
        if (!versions.has(name)) versions.set(name, new Map());
        const users = versions.get(name);
        users.set(version, [...(users.get(version) ?? []), file]);
      }
    }
  }
  for (const [name, users] of versions) {
    if (users.size < 2) continue;
    const detail = [...users].sort().map(([version, files]) => `${version} in ${files.join(', ')}`);
    add(`dependency-version:${name}`, 'package.json', `${name} differs: ${detail.join('; ')}`);
  }
  for (const { file, manifest } of packages) {
    const node = manifest.engines?.node ?? null;
    if (node !== pins.nodeEngine) add(`engines-node:${file}`, file, `engines.node is ${node}, the root says ${pins.nodeEngine}`);
  }
  return findings;
}

function loadExceptions(root) {
  const file = 'tools/toolchain/exceptions.json';
  const text = read(root, file);
  if (text === null) return [];
  const list = json(text, file)?.exceptions;
  const valid = Array.isArray(list)
    && list.every((e) => typeof e?.id === 'string' && typeof e.reason === 'string' && e.reason.trim() !== '');
  if (!valid) throw new InputError(`${file} must be {"exceptions":[{"id","reason"}]} with a reason for each`);
  return list;
}

export function runCheck(root = ROOT) {
  const workflows = loadWorkflows(root);
  const found = collectFindings(root, readPins(root), workflows);
  const exceptions = loadExceptions(root);
  const reasons = new Map(exceptions.map((e) => [e.id, e.reason]));
  const findings = found.filter((f) => !reasons.has(f.id));
  const excepted = found.filter((f) => reasons.has(f.id)).map((f) => ({ ...f, reason: reasons.get(f.id) }));
  for (const { id } of exceptions) {
    if (!found.some((f) => f.id === id)) {
      findings.push({ id: `stale-exception:${id}`, file: 'tools/toolchain/exceptions.json', message: `exception ${id} matches nothing; remove it` });
    }
  }
  const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return { ok: findings.length === 0, findings: findings.sort(byId), excepted: excepted.sort(byId) };
}

function parseArgs(argv) {
  const options = { root: ROOT, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--json') options.json = true;
    else if (argv[i] === '--root' && argv[i + 1] && !argv[i + 1].startsWith('--')) options.root = argv[++i];
    else throw new InputError('usage: node tools/toolchain/check.mjs [--json] [--root <dir>]');
  }
  return options;
}

export function main(argv = process.argv.slice(2)) {
  try {
    const [major, minor] = process.versions.node.split('.').map(Number);
    if (major < 22 || (major === 22 && minor < 18)) throw new InputError('Node 22.18.0 or newer is required');
    const { root, json: asJson } = parseArgs(argv);
    const result = runCheck(root);
    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      for (const f of result.findings) console.log(`FAIL      ${f.id} (${f.file}): ${f.message}`);
      for (const f of result.excepted) console.log(`EXCEPTION ${f.id}: ${f.message} [accepted: ${f.reason}]`);
      console.log(result.ok ? 'toolchain pins are consistent' : `${result.findings.length} finding(s)`);
    }
    return result.ok ? 0 : 1;
  } catch (error) {
    console.error(`toolchain check: ${error.message}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main();
