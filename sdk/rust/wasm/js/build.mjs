#!/usr/bin/env node
// Builds the WASM bindings for Node (dist/node) and browsers (dist/web). Needs cargo, the
// wasm32-unknown-unknown target and wasm-bindgen-cli at the version pinned in ../Cargo.toml.
// CARGO_TARGET_DIR is honoured; without it the target folder is dist/target.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, 'dist');
const target = resolve(process.env.CARGO_TARGET_DIR || join(dist, 'target'));

execFileSync('cargo', ['build', '--locked', '--release', '--target', 'wasm32-unknown-unknown'], {
  cwd: join(here, '..'),
  env: { ...process.env, CARGO_TARGET_DIR: target },
  stdio: 'inherit',
});

const wasm = join(target, 'wasm32-unknown-unknown', 'release', 'classrupted_wasm.wasm');
for (const [kind, folder] of [['nodejs', 'node'], ['web', 'web']]) {
  execFileSync('wasm-bindgen', ['--target', kind, '--out-dir', join(dist, folder), wasm], { stdio: 'inherit' });
}
// The nodejs target emits CommonJS; this package is otherwise ESM.
writeFileSync(join(dist, 'node', 'package.json'), '{ "type": "commonjs" }\n');
console.log(`built ${join('dist', 'node')} and ${join('dist', 'web')}`);
