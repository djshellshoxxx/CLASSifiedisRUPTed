// Regression guard: verifies that every staged owner-gated patch in
// docs/development/cycles/20261219-rust-sdk-protocol-port/ still applies cleanly
// against the current working tree (without modifying anything) and that OD-01
// covers every Rust workspace member whose Cargo.toml inherits `publish.workspace = true`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const PATCH_DIR = join(REPO, 'docs/development/cycles/20261219-rust-sdk-protocol-port');
const CRATES_DIR = join(REPO, 'sdk/rust/crates');

test('all staged owner-decision patches pass git apply --check', () => {
  const patches = readdirSync(PATCH_DIR).filter((f) => f.endsWith('.patch')).sort();
  assert.ok(patches.length >= 6, `expected at least 6 staged patches, found ${patches.length}`);
  for (const patch of patches) {
    const abs = join(PATCH_DIR, patch);
    const res = spawnSync('git', ['apply', '--check', abs], { cwd: REPO, encoding: 'utf8' });
    assert.equal(res.status, 0, `${patch} failed git apply --check:\n${res.stderr}`);
  }
});

test('OD-01 staged patch updates every workspace crate that inherits publish.workspace = true', () => {
  const od01 = readFileSync(join(PATCH_DIR, 'OD-01-license-and-publish.patch'), 'utf8');
  const crates = readdirSync(CRATES_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  for (const crate of crates) {
    const manifest = readFileSync(join(CRATES_DIR, crate, 'Cargo.toml'), 'utf8');
    if (/^\s*publish\.workspace\s*=\s*true\b/m.test(manifest)) {
      assert.ok(
        od01.includes(`diff --git a/sdk/rust/crates/${crate}/Cargo.toml`),
        `OD-01 patch omits workspace crate ${crate} (which declares publish.workspace = true)`,
      );
    }
  }
});
