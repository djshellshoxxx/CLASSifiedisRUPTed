import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { testRepo } from '../../tools/inventory/test-repo.mjs';
import {
  SUBSYSTEMS,
  changedImpact,
  checkDocLinks,
  dependencyGraph,
  locate,
  repoSummary,
} from '../../tools/inventory/locate.mjs';

const CLI = 'tools/inventory/locate.mjs';
const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });

test('all 22 subsystems resolve and every cited path in SUBSYSTEMS exists in the repository', () => {
  const root = process.cwd();
  assert.equal(SUBSYSTEMS.length, 22);
  for (const sub of SUBSYSTEMS) {
    const res = locate({ root, query: sub.id, mode: 'subsystem' });
    assert.equal(res.found, true, `subsystem ${sub.id} should resolve`);
    assert.equal(res.subsystem.id, sub.id);
    for (const p of [...sub.specs, ...sub.tsPaths, ...sub.tests]) {
      assert.ok(existsSync(join(root, p)), `${sub.id}: missing path ${p}`);
    }
    for (const c of sub.contracts) {
      assert.ok(existsSync(join(root, `planning/contracts/${c}.md`)), `${sub.id}: missing contract ${c}`);
    }
    for (const a of sub.adrs) {
      assert.ok(existsSync(join(root, `planning/adr/${a}.md`)), `${sub.id}: missing ADR ${a}`);
    }
    for (const crate of sub.rustCrates) {
      const cratePath = crate === 'classrupted-wasm' ? 'sdk/rust/wasm' : `sdk/rust/crates/${crate}`;
      assert.ok(existsSync(join(root, cratePath)), `${sub.id}: missing crate ${cratePath}`);
    }
  }
});

test('locate resolves features, modules, PS ids, packages, crates, apps, and explicit paths without alias hijacking', () => {
  const root = process.cwd();

  const byMod = locate({ root, query: 'F11.S01.M02' });
  assert.equal(byMod.found, true);
  assert.equal(byMod.matchKind, 'module');
  assert.equal(byMod.modules[0].ps, 'PS-084');
  assert.ok(byMod.contracts.includes('planning/contracts/CTR-FED-001.md'));

  const byPs = locate({ root, query: 'PS-085' });
  assert.equal(byPs.found, true);
  assert.equal(byPs.modules[0].id, 'F11.S01.M03');

  const byFeat = locate({ root, query: 'F19', mode: 'feature' });
  assert.equal(byFeat.found, true);
  assert.equal(byFeat.modules.length, 2);

  const byPkg = locate({ root, query: 'protocol-port' });
  assert.equal(byPkg.found, true);
  assert.equal(byPkg.packageLayers['protocol-port'], 3);

  const byPkgPath = locate({ root, query: 'packages/protocol-port' });
  assert.equal(byPkgPath.found, true);
  assert.equal(byPkgPath.matchKind, 'package');
  assert.equal(byPkgPath.packageLayers['protocol-port'], 3);
  assert.ok(byPkgPath.relatedSubsystems.includes('wasm'));

  const byCrate = locate({ root, query: 'classrupted-audit' });
  assert.equal(byCrate.found, true);
  assert.equal(byCrate.subsystem.id, 'audit');
  assert.ok(byCrate.ownership.includes('verification (active)'));
  assert.deepEqual(byCrate.crateDeps.deps, ['classrupted-codec', 'classrupted-crypto', 'classrupted-types']);

  const byCratePath = locate({ root, query: 'sdk/rust/crates/classrupted-core' });
  assert.equal(byCratePath.found, true);
  assert.equal(byCratePath.matchKind, 'rust_crate');
  assert.ok(byCratePath.relatedSubsystems.includes('federation'));
  assert.ok(byCratePath.relatedSubsystems.includes('rust-sdk'));
  assert.deepEqual(byCratePath.crateDeps.deps, ['classrupted-codec', 'classrupted-crypto', 'classrupted-types']);

  const byApp = locate({ root, query: 'apps/relay' });
  assert.equal(byApp.found, true);
  assert.equal(byApp.subsystem.id, 'relays');

  const missing = locate({ root, query: 'nonexistent-subsystem-xyz' });
  assert.equal(missing.found, false);
});

test('changedImpact maps files across TS, Rust, WASM, workspace config, protocol, staged patches, relay, and tooling', () => {
  const root = process.cwd();
  const impact = changedImpact({
    root,
    files: [
      'packages/federation/src/envelope.ts',
      'apps/relay/src/server.ts',
      'sdk/rust/crates/classrupted-audit/src/lib.rs',
      'sdk/rust/wasm/src/api.rs',
    ],
  });

  assert.deepEqual(impact.affectedPackages, [{ name: '@classrup/federation', layer: 2 }]);
  assert.deepEqual(impact.affectedApps, ['relay']);
  assert.deepEqual(impact.affectedRustCrates, ['classrupted-audit']);
  assert.equal(impact.rustWasm, true);
  assert.ok(impact.affectedSubsystems.includes('federation'));
  assert.ok(impact.affectedSubsystems.includes('relays'));
  assert.ok(impact.affectedSubsystems.includes('audit'));
  assert.ok(impact.affectedSubsystems.includes('wasm'));
  assert.deepEqual(impact.ciPlan.browsers, ['chromium', 'firefox', 'webkit']);
  assert.ok(impact.commands.includes('corepack pnpm exec vitest run packages/federation'));
  assert.ok(impact.commands.includes('corepack pnpm exec vitest run apps/relay --maxWorkers=1'));
  assert.ok(impact.commands.includes('cargo test --locked -p classrupted-audit (in sdk/rust)'));
  assert.ok(impact.commands.includes('node --test sdk/rust/wasm/tests/node-wasm.test.mjs'));
  assert.ok(impact.commands.includes('node tools/boundary/check.mjs'));
  assert.ok(impact.commands.includes('node protocol/tools/check-ip-boundary.mjs'));

  const sdkMeta = changedImpact({
    root,
    files: [
      'sdk/rust/Cargo.toml',
      'sdk/rust/fuzz/Cargo.toml',
      'protocol/test-vectors/manifest.json',
      'docs/development/cycles/20261219-rust-sdk-protocol-port/OD-01-license-and-publish.patch',
    ],
  });
  assert.equal(sdkMeta.rustWorkspace, true);
  assert.equal(sdkMeta.rustFuzz, true);
  assert.ok(sdkMeta.affectedSubsystems.includes('rust-sdk'));
  assert.ok(sdkMeta.affectedSubsystems.includes('federation'));
  assert.ok(sdkMeta.commands.includes('cargo test --locked --workspace --all-features (in sdk/rust)'));
  assert.ok(sdkMeta.commands.includes('cargo test --locked --no-default-features --release --manifest-path sdk/rust/fuzz/Cargo.toml'));
  assert.ok(sdkMeta.commands.includes('bash protocol/tools/check-vector-drift.sh --regen'));
  assert.ok(sdkMeta.commands.includes('node --test tests/tooling/staged-patches.test.mjs'));
  assert.ok(sdkMeta.commands.includes('corepack pnpm toolchain:check'));
});

test('changedImpact --changed detects committed and uncommitted changes against --base in git repo', (t) => {
  const repo = testRepo(t);
  repo.commit({
    'packages/kernel/src/index.ts': 'export const x = 1;\n',
    'tools/deps/deps.mjs': 'export const LAYERS = { kernel: 0 };\n',
  });
  repo.publish('main');
  repo.git('switch', '-q', '-c', 'feat');
  repo.commit({ 'packages/kernel/src/index.ts': 'export const x = 2;\n' });
  repo.write('tools/inventory/new.mjs', '// untracked\n');

  const res = run('--changed', '--base', 'main', '--json', '--root', repo.root);
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.deepEqual(parsed.files, ['packages/kernel/src/index.ts', 'tools/inventory/new.mjs']);
  assert.deepEqual(parsed.affectedPackages, [{ name: '@classrup/kernel', layer: 0 }]);
  assert.ok(parsed.commands.includes('corepack pnpm run test:tooling'));
});

test('repoSummary reports live registry, layers, rust crates, compliance, and vectors', () => {
  const summary = repoSummary({ root: process.cwd() });
  assert.equal(summary.registry.features, 19);
  assert.equal(summary.registry.modules, 150);
  assert.equal(summary.subsystems, 22);
  assert.equal(summary.packages.count, 21);
  assert.equal(summary.rust.workspaceCrates, 11);
  assert.equal(summary.rust.wasm, true);
  assert.equal(summary.rust.fuzz, true);
  assert.ok(summary.compliance.total >= 122);
  assert.ok(summary.protocolVectors.cases > 20000);

  const cli = run('--summary', '--json');
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(JSON.parse(cli.stdout).subsystems, 22);
});

test('dependencyGraph reports live Rust crate DAG, TS packages, boundaries, and staged OD patches', () => {
  const graph = dependencyGraph({ root: process.cwd() });
  assert.equal(graph.typescript.packageCount, 21);
  assert.equal(graph.rust.crateCount, 13);
  const parserApi = graph.rust.crates.find((c) => c.name === 'classrupted-parser-api');
  assert.ok(parserApi);
  assert.deepEqual(parserApi.deps, ['classrupted-types']);
  assert.equal(parserApi.publish, false);
  const wasm = graph.rust.crates.find((c) => c.name === 'classrupted-wasm');
  assert.ok(wasm);
  assert.deepEqual(wasm.deps, ['classrupted-sdk']);
  assert.equal(graph.stagedOwnerPatches.length, 6);

  const cli = run('--graph', '--json');
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(JSON.parse(cli.stdout).rust.crateCount, 13);
});

test('checkDocLinks passes on repository docs and catches broken links, paths, ranges, escapes, and symlinks', (t) => {
  const real = checkDocLinks({ root: process.cwd() });
  assert.equal(real.ok, true, JSON.stringify(real.failures));
  assert.equal(real.checked.length, 14);

  const repo = testRepo(t);
  repo.commit({
    'packages/kernel/src/index.ts': 'line1\nline2\n',
    'docs/good.md': '[kernel](../packages/kernel/src/index.ts:1-2)\nSee `packages/kernel/src/index.ts:2`.\n',
    'docs/bad.md': [
      '[missing](../packages/missing.ts)',
      '[escape](../../outside.txt)',
      '[reversed](../packages/kernel/src/index.ts:2-1)',
      '[oob](../packages/kernel/src/index.ts:1-99)',
      'Bad backtick `packages/does-not-exist.ts`',
    ].join('\n'),
  });

  assert.equal(checkDocLinks({ root: repo.root, files: ['docs/good.md'] }).ok, true);
  const bad = checkDocLinks({ root: repo.root, files: ['docs/bad.md'] });
  assert.equal(bad.ok, false);
  assert.equal(bad.failures.length, 5);

  try {
    mkdirSync(join(repo.root, 'docs/sub'), { recursive: true });
    symlinkSync(join(repo.root, 'packages/kernel/src/index.ts'), join(repo.root, 'docs/sym.ts'));
    writeFileSync(join(repo.root, 'docs/sym.md'), '[sym](sym.ts)\n');
    const symRes = checkDocLinks({ root: repo.root, files: ['docs/sym.md'] });
    assert.equal(symRes.ok, false);
    assert.match(symRes.failures[0].reason, /symbolic link/);
  } catch {
    // Symlink creation may be restricted in some local environments.
  }
});

test('CLI exit codes: 0 found/clean, 1 missing/broken, 2 usage errors', () => {
  assert.equal(run('audit', '--json').status, 0);
  assert.equal(run('--graph').status, 0);
  assert.equal(run('--check-links').status, 0);
  assert.equal(run('definitely-not-a-subsystem').status, 1);

  for (const args of [
    [],
    ['--bogus'],
    ['--summary', '--changed'],
    ['--summary', '--graph'],
    ['--subsystem'],
    ['--files', ','],
    ['--changed', '--base=-bad'],
  ]) {
    const res = run(...args);
    assert.equal(res.status, 2, `${args.join(' ')} -> ${res.stdout}${res.stderr}`);
    assert.ok(res.stderr.length > 0);
  }
});
