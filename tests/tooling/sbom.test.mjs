// Tooling tests for tools/supply/sbom.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { buildSbom, integrityHashes, parseCargoLock, npmInventory, rustInventory } from '../../tools/supply/sbom.mjs';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const REGISTRY = 'registry+https://github.com/rust-lang/crates.io-index';
const SUM = 'a'.repeat(64);

const pkg = (name, version, { source = REGISTRY, license = 'MIT' } = {}) => ({ id: `${name}@${version}`, name, version, source, license });
const dep = (id, ...kinds) => ({ pkg: id, dep_kinds: kinds.map((kind) => ({ kind })) });
const META = {
  workspace_members: ['app@0.1.0', 'other@0.1.0'],
  packages: [
    pkg('app', '0.1.0', { source: null, license: null }),
    pkg('other', '0.1.0', { source: null, license: null }),
    pkg('normal', '1.0.0', { license: 'MIT OR Apache-2.0' }),
    pkg('builder', '1.0.0'),
    pkg('devonly', '1.0.0'),
    pkg('unlicensed', '2.0.0', { license: null }),
  ],
  resolve: {
    nodes: [
      { id: 'app@0.1.0', deps: [dep('normal@1.0.0', null), dep('builder@1.0.0', 'build'), dep('devonly@1.0.0', 'dev')] },
      { id: 'other@0.1.0', deps: [dep('unlicensed@2.0.0', null)] },
      { id: 'normal@1.0.0', deps: [] },
      { id: 'builder@1.0.0', deps: [] },
      { id: 'devonly@1.0.0', deps: [] },
      { id: 'unlicensed@2.0.0', deps: [] },
    ],
  },
};
const LOCK = ['normal@1.0.0', 'builder@1.0.0', 'devonly@1.0.0', 'unlicensed@2.0.0']
  .map((k) => `[[package]]\nname = "${k.split('@')[0]}"\nversion = "${k.split('@')[1]}"\nsource = "${REGISTRY}"\nchecksum = "${SUM}"\n`)
  .join('\n');

const names = (inv) => inv.components.map((c) => c.name).sort();

test('package closure keeps normal and build edges only', () => {
  const inv = rustInventory(META, parseCargoLock(LOCK), { packageName: 'app' });
  assert.deepEqual(names(inv), ['builder', 'normal']);
  assert.equal(inv.subject.name, 'app');
});

test('whole workspace includes dev dependencies and first-party crates', () => {
  const inv = rustInventory(META, parseCargoLock(LOCK));
  assert.deepEqual(names(inv), ['app', 'builder', 'devonly', 'normal', 'other', 'unlicensed']);
});

test('licences come from cargo metadata, unknown ones are omitted, first-party ones carry OD-01', () => {
  const byName = new Map(rustInventory(META, parseCargoLock(LOCK)).components.map((c) => [c.name, c]));
  assert.deepEqual(byName.get('normal').licenses, [{ expression: 'MIT OR Apache-2.0' }]);
  assert.equal(byName.get('normal').purl, 'pkg:cargo/normal@1.0.0');
  assert.deepEqual(byName.get('normal').hashes, [{ alg: 'SHA-256', content: SUM }]);
  assert.equal('licenses' in byName.get('unlicensed'), false);
  assert.equal('licenses' in byName.get('app'), false);
  assert.ok(byName.get('app').properties.some((p) => p.value.includes('OD-01')));
});

test('unknown package and a registry crate missing from Cargo.lock fail', () => {
  assert.throws(() => rustInventory(META, parseCargoLock(LOCK), { packageName: 'nope' }), /nope/);
  assert.throws(() => rustInventory(META, parseCargoLock('')), /Cargo\.lock/);
});

test('npm integrity is converted to hex and malformed values are rejected', () => {
  const b64 = Buffer.alloc(64, 0xab).toString('base64');
  assert.deepEqual(integrityHashes(`sha512-${b64}`), [{ alg: 'SHA-512', content: 'ab'.repeat(64) }]);
  assert.throws(() => integrityHashes('sha512-AAAA'), /integrity/);
  assert.throws(() => integrityHashes('md4-AAAA'), /integrity/);
});

test('npm inventory maps lock packages, scoped purls, aliases, peers and workspace links', () => {
  const integrity = `sha512-${Buffer.alloc(64, 1).toString('base64')}`;
  const lock = {
    lockfileVersion: '9.0',
    importers: {
      '.': { devDependencies: { '@s/a': { version: '1.0.0(b@2.0.0)' }, local: { version: 'link:packages/local' } } },
      'packages/local': {},
    },
    packages: { '@s/a@1.0.0': { resolution: { integrity } }, 'b@2.0.0': { resolution: {} } },
    snapshots: { '@s/a@1.0.0(b@2.0.0)': { dependencies: { alias: 'b@2.0.0' } }, 'b@2.0.0': {} },
  };
  const manifests = { '.': { name: 'root', version: '0.0.0' }, 'packages/local': { name: 'local', version: '0.0.1' } };
  const inv = npmInventory(lock, (dir) => manifests[dir]);
  const a = inv.components.find((c) => c.name === '@s/a');
  assert.equal(a.purl, 'pkg:npm/%40s/a@1.0.0');
  assert.equal('licenses' in a, false);
  assert.equal(inv.components.find((c) => c.name === 'b').hashes, undefined);
  assert.deepEqual(inv.dependencies.get('pkg:npm/%40s/a@1.0.0'), ['pkg:npm/b@2.0.0']);
  assert.deepEqual(inv.dependencies.get('pkg:npm/root@0.0.0'), ['pkg:npm/%40s/a@1.0.0', 'pkg:npm/local@0.0.1']);
});

test('the BOM has no timestamp or serial unless given, counts unknown licences, and is stable', () => {
  const inv = rustInventory(META, parseCargoLock(LOCK));
  const bom = buildSbom([inv]);
  assert.equal(bom.bomFormat, 'CycloneDX');
  assert.equal(bom.specVersion, '1.6');
  assert.equal('serialNumber' in bom, false);
  assert.equal('timestamp' in bom.metadata, false);
  assert.equal(bom.metadata.properties.find((p) => p.name === 'classrup:unknown-licence-count').value, '1');
  assert.equal(JSON.stringify(bom), JSON.stringify(buildSbom([rustInventory(META, parseCargoLock(LOCK))])));
  const stamped = buildSbom([inv], { serial: 'urn:uuid:3e671687-395b-41f5-a30f-a58921a69b79', timestamp: '2026-01-02T03:04:05Z' });
  assert.equal(stamped.serialNumber, 'urn:uuid:3e671687-395b-41f5-a30f-a58921a69b79');
  assert.equal(stamped.metadata.timestamp, '2026-01-02T03:04:05Z');
});

test('CLI usage errors exit 2', () => {
  for (const args of [['--nope'], ['--serial', 'abc'], ['--timestamp', 'yesterday'], ['--rust-package']]) {
    const res = spawnSync(process.execPath, [path.join(ROOT, 'tools/supply/sbom.mjs'), ...args], { encoding: 'utf8' });
    assert.equal(res.status, 2, args.join(' '));
  }
});
