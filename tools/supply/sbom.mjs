#!/usr/bin/env node
// CycloneDX 1.6 software inventory from `cargo metadata` + sdk/rust/Cargo.lock and from pnpm-lock.yaml.
// Field names follow the official 1.6 JSON schema:
//   https://cyclonedx.org/docs/1.6/json/
//   https://github.com/CycloneDX/specification/blob/master/schema/bom-1.6.schema.json
// Usage: node tools/supply/sbom.mjs [--rust-package NAME] [--npm] [--out FILE] [--json]
//                                   [--serial urn:uuid:...] [--timestamp RFC3339] [--root DIR]
// Neither --rust-package nor --npm: whole Rust workspace and npm. --rust-package alone: that closure only.
// --npm alone: npm only. Exit 0 written, 1 the inputs are inconsistent, 2 usage or environment error.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { parseArgs, runMain, UsageError } from '../contracts/args.mjs';

/** The inputs disagree with each other or are malformed: a finding, not a usage error. */
export class InventoryError extends Error {}

const OD01_PROPERTIES = Object.freeze([
  Object.freeze({ name: 'classrup:first-party', value: 'true' }),
  Object.freeze({ name: 'classrup:licence', value: 'none declared: owner decision OD-01 is open' }),
]);
const byRef = (a, b) => (a['bom-ref'] < b['bom-ref'] ? -1 : a['bom-ref'] > b['bom-ref'] ? 1 : 0);

export function loadCargoMetadata(root) {
  const args = ['metadata', '--manifest-path', join(root, 'sdk/rust/Cargo.toml'), '--locked', '--all-features', '--format-version', '1'];
  const run = (extra) => execFileSync('cargo', [...args, ...extra], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    return JSON.parse(run(['--offline']));
  } catch {
    try {
      return JSON.parse(run([]));
    } catch (err) {
      throw new UsageError(`cargo metadata failed: ${String(err.stderr || err.message).trim()}`);
    }
  }
}

/** Map of "name@version" to { checksum, source } for every [[package]] in Cargo.lock. */
export function parseCargoLock(text) {
  const out = new Map();
  for (const block of text.split(/^\[\[package\]\]\s*$/m).slice(1)) {
    const field = (key) => new RegExp(`^${key} = "([^"]*)"$`, 'm').exec(block)?.[1];
    out.set(`${field('name')}@${field('version')}`, { checksum: field('checksum'), source: field('source') });
  }
  return out;
}

function cargoComponent(pkg, firstParty, lock) {
  const purl = `pkg:cargo/${pkg.name}@${encodeURIComponent(pkg.version)}`;
  const component = { type: 'library', 'bom-ref': purl, name: pkg.name, version: pkg.version, purl };
  if (firstParty) {
    component.properties = [...OD01_PROPERTIES];
    return component;
  }
  if (pkg.source?.startsWith('registry+')) {
    const checksum = lock.get(`${pkg.name}@${pkg.version}`)?.checksum;
    if (!/^[0-9a-f]{64}$/.test(checksum ?? '')) throw new InventoryError(`no Cargo.lock checksum for ${pkg.name}@${pkg.version}`);
    component.hashes = [{ alg: 'SHA-256', content: checksum }];
  }
  // Cargo's legacy "A/B" form means "A OR B"; anything else is passed through as declared.
  if (pkg.license) component.licenses = [{ expression: pkg.license.replaceAll('/', ' OR ') }];
  return component;
}

/** Whole resolve graph, or with packageName only its normal + build closure. */
export function rustInventory(meta, lock, { packageName } = {}) {
  const packages = new Map(meta.packages.map((p) => [p.id, p]));
  const nodes = new Map((meta.resolve?.nodes ?? []).map((n) => [n.id, n]));
  const members = new Set(meta.workspace_members);
  const shipped = (d) => d.dep_kinds.length === 0 || d.dep_kinds.some((k) => k.kind !== 'dev');
  let ids = [...packages.keys()];
  let rootId;
  if (packageName !== undefined) {
    rootId = [...members].find((id) => packages.get(id)?.name === packageName);
    if (rootId === undefined) throw new UsageError(`no workspace package named ${packageName}`);
    const seen = new Set([rootId]);
    for (const id of seen) {
      const node = nodes.get(id);
      if (!node) throw new InventoryError(`cargo metadata has no resolve node for ${id}`);
      for (const d of node.deps.filter(shipped)) seen.add(d.pkg);
    }
    ids = [...seen];
  }
  const included = new Set(ids);
  const components = new Map();
  for (const id of ids) {
    const pkg = packages.get(id);
    if (!pkg) throw new InventoryError(`cargo metadata has no package for ${id}`);
    components.set(id, cargoComponent(pkg, members.has(id) || pkg.source === null, lock));
  }
  if (new Set([...components.values()].map((c) => c['bom-ref'])).size !== components.size) {
    throw new InventoryError('two different crates share one name and version');
  }
  const dependencies = new Map();
  for (const id of ids) {
    const deps = (nodes.get(id)?.deps ?? []).filter((d) => included.has(d.pkg) && (rootId === undefined || shipped(d)));
    dependencies.set(components.get(id)['bom-ref'], [...new Set(deps.map((d) => components.get(d.pkg)['bom-ref']))].sort());
  }
  const subject = rootId === undefined ? undefined : components.get(rootId);
  components.delete(rootId);
  return { subject, components: [...components.values()], dependencies };
}

const INTEGRITY = { sha1: ['SHA-1', 20], sha256: ['SHA-256', 32], sha384: ['SHA-384', 48], sha512: ['SHA-512', 64] };

export function integrityHashes(integrity) {
  return String(integrity).trim().split(/\s+/).map((entry) => {
    const match = /^([a-z0-9]+)-([A-Za-z0-9+/]+={0,2})$/.exec(entry);
    const known = match && INTEGRITY[match[1]];
    const bytes = known && Buffer.from(match[2], 'base64');
    if (!known || bytes.length !== known[1]) throw new InventoryError(`malformed npm integrity: ${entry}`);
    return { alg: known[0], content: bytes.toString('hex') };
  });
}

function npmPurl(name, version) {
  const path = name.startsWith('@') ? `%40${name.slice(1)}` : name;
  return `pkg:npm/${path}@${encodeURIComponent(version)}`;
}

const withoutPeers = (key) => key.split('(')[0];

/** readManifest(importerDir) returns that workspace package's parsed package.json. */
export function npmInventory(lock, readManifest) {
  if (lock?.lockfileVersion !== '9.0') throw new InventoryError(`unsupported pnpm lockfileVersion: ${lock?.lockfileVersion}`);
  const components = new Map();
  const refs = new Map();
  for (const [key, entry] of Object.entries(lock.packages ?? {})) {
    const at = key.lastIndexOf('@');
    const name = key.slice(0, at);
    const version = key.slice(at + 1);
    if (at <= 0 || !/^\d+\.\d+\.\d+/.test(version)) throw new InventoryError(`unsupported pnpm package key: ${key}`);
    const purl = npmPurl(name, version);
    const component = { type: 'library', 'bom-ref': purl, name, version, purl };
    if (entry?.resolution?.integrity) component.hashes = integrityHashes(entry.resolution.integrity);
    components.set(purl, component);
    refs.set(key, purl);
  }
  const importers = new Map();
  for (const dir of Object.keys(lock.importers ?? {})) {
    const manifest = readManifest(dir);
    if (!manifest?.name) throw new InventoryError(`no package name for workspace importer ${dir}`);
    const version = manifest.version ?? '0.0.0';
    const purl = npmPurl(manifest.name, version);
    importers.set(dir, purl);
    const type = dir === '.' || dir.startsWith('apps/') ? 'application' : 'library';
    components.set(purl, { type, 'bom-ref': purl, name: manifest.name, version, purl, properties: [...OD01_PROPERTIES] });
  }
  const resolve = (name, spec, fromDir) => {
    if (spec.startsWith('link:')) {
      const target = join(fromDir, spec.slice(5)).replaceAll('\\', '/');
      const ref = importers.get(target);
      if (!ref) throw new InventoryError(`unresolved workspace link ${name} -> ${target}`);
      return ref;
    }
    const version = withoutPeers(spec);
    const ref = refs.get(`${name}@${version}`) ?? refs.get(version);
    if (!ref) throw new InventoryError(`unresolved dependency ${name}@${spec}`);
    return ref;
  };
  const edges = new Map([...components.keys()].map((ref) => [ref, new Set()]));
  const add = (from, deps, dir, pick) => {
    for (const [name, value] of Object.entries(deps ?? {})) edges.get(from).add(resolve(name, pick(value), dir));
  };
  for (const [dir, importer] of Object.entries(lock.importers ?? {})) {
    for (const group of ['dependencies', 'devDependencies', 'optionalDependencies']) add(importers.get(dir), importer?.[group], dir, (v) => v.version);
  }
  for (const [key, snapshot] of Object.entries(lock.snapshots ?? {})) {
    const from = refs.get(withoutPeers(key));
    if (!from) throw new InventoryError(`snapshot without a package entry: ${key}`);
    for (const group of ['dependencies', 'optionalDependencies']) add(from, snapshot?.[group], '.', (v) => v);
  }
  const dependencies = new Map([...edges].map(([ref, set]) => [ref, [...set].sort()]));
  return { subject: undefined, components: [...components.values()], dependencies };
}

export function buildSbom(inventories, { serial, timestamp } = {}) {
  const components = inventories.flatMap((i) => i.components).sort(byRef);
  const subject = inventories.find((i) => i.subject)?.subject
    ?? { type: 'application', 'bom-ref': 'classrup-workspace', name: 'classrup', properties: [...OD01_PROPERTIES] };
  const firstParty = (c) => c.properties?.some((p) => p.name === 'classrup:first-party') ?? false;
  const unknown = components.filter((c) => !firstParty(c) && !c.licenses).length;
  const unhashed = components.filter((c) => !firstParty(c) && !c.hashes).length;
  const dependencies = inventories
    .flatMap((i) => [...i.dependencies])
    .map(([ref, dependsOn]) => ({ ref, dependsOn }))
    .sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
  return {
    bomFormat: 'CycloneDX',
    specVersion: '1.6',
    ...(serial === undefined ? {} : { serialNumber: serial }),
    version: 1,
    metadata: {
      ...(timestamp === undefined ? {} : { timestamp }),
      tools: { components: [{ type: 'application', name: 'classrup-sbom' }] },
      component: subject,
      properties: [
        { name: 'classrup:unknown-licence-count', value: String(unknown) },
        { name: 'classrup:missing-hash-count', value: String(unhashed) },
      ],
    },
    components,
    dependencies,
  };
}

function readText(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch (err) {
    throw new UsageError(`cannot read ${file}: ${err.code ?? err.message}`);
  }
}

export function collectSbom(root, { rustPackage, npm = false, serial, timestamp } = {}) {
  const inventories = [];
  if (rustPackage !== undefined || !npm) {
    const lock = parseCargoLock(readText(join(root, 'sdk/rust/Cargo.lock')));
    inventories.push(rustInventory(loadCargoMetadata(root), lock, { packageName: rustPackage }));
  }
  if (npm || rustPackage === undefined) {
    const lock = parseYaml(readText(join(root, 'pnpm-lock.yaml')));
    inventories.push(npmInventory(lock, (dir) => JSON.parse(readText(join(root, dir, 'package.json')))));
  }
  return buildSbom(inventories, { serial, timestamp });
}

function main(argv) {
  const { root, flags, values } = parseArgs(argv, { flags: ['npm', 'json'], values: ['rust-package', 'out', 'serial', 'timestamp'] });
  const serial = values.get('serial');
  const timestamp = values.get('timestamp');
  if (serial !== undefined && !/^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(serial)) {
    throw new UsageError('--serial must be urn:uuid:<lower-case uuid>');
  }
  if (timestamp !== undefined && !(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/.test(timestamp) && !Number.isNaN(Date.parse(timestamp)))) {
    throw new UsageError('--timestamp must be an RFC 3339 date-time');
  }
  let bom;
  try {
    bom = collectSbom(root, { rustPackage: values.get('rust-package'), npm: flags.has('npm'), serial, timestamp });
  } catch (err) {
    if (!(err instanceof InventoryError)) throw err;
    console.error(`FAIL sbom: ${err.message}`);
    return 1;
  }
  const text = `${JSON.stringify(bom, null, 2)}\n`;
  const out = values.get('out');
  if (out !== undefined) {
    try {
      writeFileSync(out, text);
    } catch (err) {
      throw new UsageError(`cannot write ${out}: ${err.code ?? err.message}`);
    }
  }
  const summary = { components: bom.components.length, ...Object.fromEntries(bom.metadata.properties.map((p) => [p.name.slice('classrup:'.length), Number(p.value)])) };
  if (flags.has('json')) process.stdout.write(out === undefined ? text : `${JSON.stringify(summary)}\n`);
  else console.log(`PASS sbom: ${summary.components} components, ${summary['unknown-licence-count']} third-party without a known licence, ${summary['missing-hash-count']} without a hash${out === undefined ? ' (use --out or --json to get the BOM)' : ` -> ${out}`}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = runMain(main, process.argv.slice(2));
}
