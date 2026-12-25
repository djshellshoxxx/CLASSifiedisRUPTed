#!/usr/bin/env node
// Proves the offline verifier library needs nothing else from this repository: copies its four crates to a
// temporary directory outside the checkout, builds a consumer example there, and checks what cargo resolved.
// Usage: node tools/toolchain/standalone-verifier.mjs [--root <dir>]
// Exit 0: builds standalone. Exit 1: it does not. Exit 2: usage error or missing input.
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT, readPins } from './check.mjs';

export const CRATES = Object.freeze(['classrupted-audit', 'classrupted-types', 'classrupted-codec', 'classrupted-crypto']);

/** The repository workspace manifest reduced to the four crates and the consumer. */
export function workspaceManifest(text) {
  const members = /^members\s*=\s*\[[^\]]*\]/m;
  if (!members.test(text)) throw new Error('sdk/rust/Cargo.toml has no members list');
  const list = [...CRATES.map((c) => `"crates/${c}"`), '"consumer"'].join(', ');
  return text
    .replace(members, `members = [${list}]`)
    .split('\n')
    // Path dependencies on crates that are not copied must go, so a use of one fails to resolve.
    .filter((line) => {
      const path = /\bpath\s*=\s*"crates\/([^"]+)"/.exec(line)?.[1];
      return path === undefined || CRATES.includes(path);
    })
    .join('\n');
}

const packages = (lock) => [...lock.matchAll(/^name = "([^"]+)"\r?\nversion = "([^"]+)"/gm)];

/** Packages in the standalone lock, other than the copied crates, that the repository lock does not hold. */
export function unlockedPackages(repositoryLock, standaloneLock) {
  const known = new Set(packages(repositoryLock).map(([, name, version]) => `${name} ${version}`));
  return packages(standaloneLock)
    .filter(([, name]) => !CRATES.includes(name) && name !== 'standalone-consumer')
    .map(([, name, version]) => `${name} ${version}`)
    .filter((entry) => !known.has(entry));
}
const isLink = (source) => {
  if (lstatSync(source).isSymbolicLink()) throw new Failure('a crate contains a symbolic link');
  return true;
};

class Failure extends Error {}

function build(root, work) {
  const rust = join(root, 'sdk/rust');
  for (const crate of CRATES) {
    cpSync(join(rust, 'crates', crate), join(work, 'crates', crate), {
      recursive: true,
      filter: (source) => source !== join(rust, 'crates', crate, 'target') && isLink(source),
    });
  }
  writeFileSync(join(work, 'Cargo.toml'), workspaceManifest(readFileSync(join(rust, 'Cargo.toml'), 'utf8')));
  const lock = join(rust, 'Cargo.lock');
  if (existsSync(lock)) cpSync(lock, join(work, 'Cargo.lock'));
  mkdirSync(join(work, 'consumer/examples'), { recursive: true });
  mkdirSync(join(work, 'consumer/src'));
  writeFileSync(join(work, 'consumer/Cargo.toml'),
    '[package]\nname = "standalone-consumer"\nversion = "0.0.0"\nedition = "2021"\npublish = false\n\n[dependencies]\nclassrupted-audit = { path = "../crates/classrupted-audit" }\n');
  writeFileSync(join(work, 'consumer/src/lib.rs'), '');
  writeFileSync(join(work, 'consumer/examples/standalone.rs'), 'use classrupted_audit as _;\n\nfn main() {}\n');

  const env = { ...process.env, CARGO_TARGET_DIR: join(work, 'target') };
  // The copy is outside the repository, so rustup would not see rust-toolchain.toml.
  const pinned = readPins(root).rust;
  if (pinned !== null && !env.RUSTUP_TOOLCHAIN) env.RUSTUP_TOOLCHAIN = pinned;
  const cargo = (args) => {
    const run = spawnSync('cargo', args, { cwd: work, env, stdio: ['ignore', 'inherit', 'inherit'] });
    if (run.error) throw new Error(`cargo could not be started (${run.error.code})`);
    if (run.status !== 0) throw new Failure(`cargo ${args[0]} failed`);
  };
  cargo(['build', '--jobs', '2', '-p', 'standalone-consumer', '--examples']);
  if (existsSync(join(work, 'crates/classrupted-audit/examples'))) cargo(['build', '--jobs', '2', '-p', 'classrupted-audit', '--examples']);

  let metadata;
  try {
    metadata = JSON.parse(execFileSync('cargo', ['metadata', '--format-version', '1'], { cwd: work, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
  } catch {
    throw new Failure('cargo metadata failed');
  }
  for (const pkg of metadata.packages) {
    if (pkg.source === null && !realpathSync(pkg.manifest_path).startsWith(work + sep)) {
      throw new Failure(`${pkg.name} is resolved from outside the standalone copy`);
    }
  }
  if (existsSync(lock)) {
    const [extra] = unlockedPackages(readFileSync(lock, 'utf8'), readFileSync(join(work, 'Cargo.lock'), 'utf8'));
    if (extra !== undefined) throw new Failure(`${extra} is not in sdk/rust/Cargo.lock`);
  }
}

export function main(argv = process.argv.slice(2)) {
  if (argv.length !== 0 && !(argv.length === 2 && argv[0] === '--root')) {
    console.error('usage: node tools/toolchain/standalone-verifier.mjs [--root <dir>]');
    return 2;
  }
  let work = null;
  try {
    const root = realpathSync(argv[1] ?? ROOT);
    for (const crate of CRATES) {
      if (!existsSync(join(root, 'sdk/rust/crates', crate, 'Cargo.toml'))) throw new Error(`crate ${crate} is missing`);
    }
    work = realpathSync(mkdtempSync(join(tmpdir(), 'cr-standalone-')));
    if (work.startsWith(root + sep)) throw new Error('the temporary directory is inside the repository');
    build(root, work);
    console.log(`standalone verifier: ${CRATES.join(', ')} build without the rest of the repository`);
    return 0;
  } catch (error) {
    console.error(`standalone verifier: ${error.message}`);
    return error instanceof Failure ? 1 : 2;
  } finally {
    if (work !== null) rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main();
