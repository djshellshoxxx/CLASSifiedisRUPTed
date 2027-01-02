// .github/workflows/verifier.yml properties and the standalone consumption script it runs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { CRATES, unlockedPackages, workspaceManifest } from '../../tools/toolchain/standalone-verifier.mjs';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const read = (file) => readFileSync(join(REPO, file), 'utf8');
const TEXT = read('.github/workflows/verifier.yml');
const workflow = YAML.parse(TEXT);
const runs = (job) => job.steps.map((s) => s.run ?? '').join('\n');
const linux = workflow.jobs.verifier;
const release = workflow.jobs.release;

test('pull requests and pushes to main are limited to the verifier inputs', () => {
  assert.deepEqual(Object.keys(workflow.on).sort(), ['pull_request', 'push', 'workflow_dispatch']);
  assert.deepEqual(workflow.on.pull_request.paths, [
    ...['audit', 'verify', 'types', 'codec', 'crypto'].map((c) => `sdk/rust/crates/classrupted-${c}/**`),
    'sdk/rust/Cargo.toml', 'sdk/rust/Cargo.lock', 'sdk/rust/rust-toolchain.toml',
    'packages/security/src/authz/authorization/**', 'packages/security/scripts/**',
    'tools/toolchain/**', 'tools/supply/**', 'tools/boundary/**',
    'package.json', 'pnpm-lock.yaml', '.github/workflows/verifier.yml',
  ]);
  assert.deepEqual(workflow.on.push, { branches: ['main'], paths: workflow.on.pull_request.paths });
});

test('least privilege, stale-run cancellation, and the same pinned first-party actions as the other workflows', () => {
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.doesNotMatch(TEXT, /:\s*write\b|secrets\.|github\.token/);
  const sdk = YAML.parse(read('.github/workflows/rust-sdk.yml'));
  assert.deepEqual(workflow.concurrency, sdk.concurrency);
  const known = new Set([...(read('.github/workflows/rust-sdk.yml') + read('.github/workflows/alpha-checks.yml')).matchAll(/uses: (\S+)/g)].map((m) => m[1]));
  for (const job of Object.values(workflow.jobs)) {
    for (const step of job.steps.filter((s) => s.uses)) {
      assert.match(step.uses, /^actions\/(checkout|setup-node|cache|upload-artifact)@[0-9a-f]{40}$/);
      assert.ok(known.has(step.uses), `${step.uses} is not a pin already in use`);
      if (step.uses.startsWith('actions/checkout@')) assert.deepEqual(step.with, { 'fetch-depth': 1, 'persist-credentials': false });
    }
  }
});

test('only cargo sources are cached, with the key rust-sdk.yml uses', () => {
  const caches = (w) => Object.values(w.jobs).flatMap((j) => j.steps).filter((s) => s.uses?.startsWith('actions/cache@'));
  const expected = caches(YAML.parse(read('.github/workflows/rust-sdk.yml')))[0].with;
  const own = caches(workflow);
  assert.equal(own.length, 2);
  for (const step of own) assert.deepEqual(step.with, expected);
});

test('the pull request job is one Linux job with a 15 minute limit that does not repeat the workspace gate', () => {
  assert.equal(linux.if, "github.event_name == 'pull_request'");
  assert.equal(linux['runs-on'], 'ubuntu-latest');
  assert.equal(linux['timeout-minutes'], 15);
  const script = runs(linux);
  for (const command of [
    'corepack pnpm install --frozen-lockfile',
    'corepack pnpm toolchain:check',
    'node packages/security/scripts/gen-audit-evidence-vectors.mjs --check',
    'cargo build --release --locked -p classrupted-verify --jobs 4',
    'for target in thumbv7em-none-eabi wasm32-unknown-unknown',
    'cargo build --locked --jobs 4 --target "$target" --no-default-features -p classrupted-audit',
    'cargo test --locked --jobs 4 -p classrupted-audit -p classrupted-verify',
    'node tools/toolchain/standalone-verifier.mjs',
  ]) assert.ok(script.includes(command), `missing: ${command}`);
  assert.doesNotMatch(script, /cargo (fmt|clippy)|--workspace/);
  assert.doesNotMatch(script, /\$\{\{/, 'no expression interpolation in shell text');
});

test('main and manual runs build, test and upload cr-verify with a checksum on three systems', () => {
  assert.equal(release.if, "github.event_name != 'pull_request'");
  assert.deepEqual(release.strategy.matrix.os, ['ubuntu-latest', 'macos-latest', 'windows-latest']);
  assert.equal(release.strategy['fail-fast'], false);
  assert.ok(Number.isInteger(release['timeout-minutes']));
  const script = runs(release);
  assert.match(script, /cargo build --release --locked -p classrupted-verify/);
  assert.match(script, /cargo test --locked .*-p classrupted-verify/);
  assert.match(script, /sha256sum|shasum -a 256/);
  const upload = release.steps.find((s) => s.uses?.startsWith('actions/upload-artifact@'));
  assert.equal(upload.with['if-no-files-found'], 'error');
});

test('audit vector files are checked out with LF endings', () => {
  assert.match(read('.gitattributes'), /^\/sdk\/rust\/crates\/classrupted-audit\/tests\/vectors\/\*\* text eol=lf$/m);
});

const MANIFEST = `[workspace]
resolver = "2"
members = ["crates/*"]

[workspace.package]
edition = "2021"

[workspace.dependencies]
${CRATES.map((c) => `${c} = { path = "crates/${c}" }`).join('\n')}
classrupted-core = { path = "crates/classrupted-core" }
`;

test('the standalone workspace lists only the four crates', () => {
  const out = workspaceManifest(MANIFEST);
  assert.match(out, /members = \["crates\/classrupted-audit", "crates\/classrupted-types", "crates\/classrupted-codec", "crates\/classrupted-crypto", "consumer"\]/);
  assert.doesNotMatch(out, /classrupted-core/);
  assert.throws(() => workspaceManifest('[workspace]\n'), /members/);
});

test('only registry versions already in the repository lock are accepted', () => {
  const entry = (name, version) => `[[package]]\nname = "${name}"\nversion = "${version}"\n`;
  const before = entry('sha2', '0.11.3') + entry('zeroize', '1.9.2');
  const after = entry('sha2', '0.11.3') + entry('zeroize', '1.9.3') + entry('classrupted-audit', '0.1.0') + entry('standalone-consumer', '0.0.0');
  assert.deepEqual(unlockedPackages(before, after), ['zeroize 1.9.3']);
});

const hasCargo = spawnSync('cargo', ['--version']).status === 0;

/** A miniature repository with the four crates and no registry dependencies. */
function fixture(t, { auditExtra = '', auditLib = 'pub fn ok() {}\n' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'standalone-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (file, text) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  };
  put('sdk/rust/Cargo.toml', MANIFEST);
  for (const crate of [...CRATES, 'classrupted-core']) {
    const audit = crate === 'classrupted-audit';
    put(`sdk/rust/crates/${crate}/Cargo.toml`, `[package]\nname = "${crate}"\nversion = "0.1.0"\nedition.workspace = true\n[dependencies]\n${audit ? auditExtra : ''}`);
    put(`sdk/rust/crates/${crate}/src/lib.rs`, audit ? auditLib : '');
  }
  return root;
}
const standalone = (root) => spawnSync(process.execPath, [join(REPO, 'tools/toolchain/standalone-verifier.mjs'), '--root', root], { encoding: 'utf8' });

test('standalone consumption succeeds for self-contained crates', { skip: !hasCargo }, (t) => {
  const run = standalone(fixture(t));
  assert.equal(run.status, 0, run.stderr);
});

test('standalone consumption fails when a crate needs another part of the repository', { skip: !hasCargo }, (t) => {
  assert.equal(standalone(fixture(t, { auditExtra: 'classrupted-core.workspace = true\n' })).status, 1);
  assert.equal(standalone(fixture(t, { auditLib: 'pub const X: &str = include_str!("../../classrupted-core/src/lib.rs");\n' })).status, 1);
});

test('standalone consumption refuses a path dependency that leaves the copy, and symlinks', { skip: !hasCargo }, (t) => {
  const root = fixture(t);
  const manifest = join(root, 'sdk/rust/crates/classrupted-audit/Cargo.toml');
  writeFileSync(manifest, `${readFileSync(manifest, 'utf8')}outside = { package = "classrupted-core", path = "${join(root, 'sdk/rust/crates/classrupted-core').replaceAll('\\', '/')}" }\n`);
  assert.equal(standalone(root).status, 1);
  const linked = fixture(t);
  symlinkSync(join(linked, 'sdk/rust/Cargo.toml'), join(linked, 'sdk/rust/crates/classrupted-audit/link'));
  assert.equal(standalone(linked).status, 1);
});

test('missing crates exit 2', (t) => {
  const root = fixture(t);
  rmSync(join(root, 'sdk/rust/crates/classrupted-audit'), { recursive: true });
  assert.equal(standalone(root).status, 2);
});
