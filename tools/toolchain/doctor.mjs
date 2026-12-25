#!/usr/bin/env node
// Reports whether this machine can build the repository at its pinned versions. Complements
// `classrup doctor` (packages, settings, port), which it does not repeat.
// Usage: node tools/toolchain/doctor.mjs [--json]
// Exit 0: compatible. Exit 1: problems. Exit 2: usage or environment error.
// Read-only: never installs or registers anything, and prints only parsed versions and sizes (no host
// name, user name, path or environment value), so the output can be shared.
import { execFileSync } from 'node:child_process';
import { statfsSync } from 'node:fs';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { assertRuntime } from '../cli/classrup.mjs';
import { ROOT, readPins } from './check.mjs';

const GIB = 1024 ** 3;
const BYTES_PER_HEAVY_JOB = 2 * GIB;
const MIN_FREE_DISK = 10 * GIB;
export const TARGETS = Object.freeze(['thumbv7em-none-eabi', 'wasm32-unknown-unknown']);

const version = (text, pattern = /(\d+\.\d+\.\d+)/) => pattern.exec(text ?? '')?.[1] ?? null;
const gib = (bytes) => (bytes === null ? null : Math.round((bytes / GIB) * 10) / 10);

/** Runs a version query with every auto-download switched off. Null when it cannot answer. */
function runTool(command, args) {
  try {
    return execFileSync(command, args, {
      cwd: command === 'corepack' ? ROOT : os.tmpdir(), // outside the repo, rustup sees no toolchain override
      env: { ...process.env, RUSTUP_AUTO_INSTALL: '0', COREPACK_ENABLE_NETWORK: '0', COREPACK_ENABLE_DOWNLOAD_PROMPT: '0', npm_config_manage_package_manager_versions: 'false' },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 20_000,
      shell: process.platform === 'win32' && command === 'corepack',
    });
  } catch {
    return null;
  }
}

function systemFacts() {
  let freeDisk = null;
  try {
    const stats = statfsSync(ROOT);
    freeDisk = stats.bavail * stats.bsize;
  } catch {
    // Reported as unknown, which is a problem below.
  }
  const limit = process.constrainedMemory?.() ?? 0;
  return {
    platform: os.platform(),
    release: os.release(),
    arch: os.arch(),
    cpus: os.availableParallelism(),
    totalMemory: limit > 0 ? Math.min(limit, os.totalmem()) : os.totalmem(),
    availableMemory: process.availableMemory?.() ?? os.freemem(),
    freeDisk,
    node: process.versions.node,
  };
}

/** Rust tools for the pinned toolchain, without ever selecting one that rustup would have to download. */
function rustFacts(pins, run) {
  const list = run('rustup', ['toolchain', 'list']);
  if (list === null) {
    return { rustup: false, toolchains: null, rustc: version(run('rustc', ['--version'])), cargo: version(run('cargo', ['--version'])), targets: null };
  }
  const toolchains = [...new Set(list.split('\n').map((line) => /^(\d+\.\d+\.\d+|stable|beta|nightly)/.exec(line)?.[1]).filter(Boolean))];
  if (pins.rust === null || !toolchains.includes(pins.rust)) return { rustup: true, toolchains, rustc: null, cargo: null, targets: null };
  const targets = run('rustup', ['target', 'list', '--installed', '--toolchain', pins.rust]);
  return {
    rustup: true,
    toolchains,
    rustc: version(run('rustup', ['run', pins.rust, 'rustc', '--version'])),
    cargo: version(run('rustup', ['run', pins.rust, 'cargo', '--version'])),
    targets: targets === null ? null : targets.split('\n').map((t) => t.trim()).filter((t) => /^[a-z0-9_.-]+$/.test(t)).sort(),
  };
}

export function collectReport({ pins = readPins(), system = systemFacts(), run = runTool } = {}) {
  const problems = [];
  const warnings = [];
  try {
    assertRuntime(system.node);
  } catch {
    problems.push(`Node ${version(system.node) ?? 'unknown'} is older than the required 22.18.0`);
  }
  const pnpm = version(run('corepack', ['pnpm', '--version']) ?? run('pnpm', ['--version']));
  if (pnpm !== pins.pnpm) problems.push(`pnpm ${pins.pnpm} is pinned, found ${pnpm ?? 'none available offline'}`);
  const git = version(run('git', ['--version']));
  if (git === null) problems.push('git was not found');

  const rust = rustFacts(pins, run);
  if (rust.rustc !== pins.rust) problems.push(`rustc ${pins.rust} is pinned, found ${rust.rustc ?? 'no installed copy'}`);
  if (rust.cargo === null) problems.push(`cargo for ${pins.rust} was not found`);
  if (rust.targets === null) warnings.push('installed Rust targets could not be listed');
  else for (const target of TARGETS) if (!rust.targets.includes(target)) problems.push(`Rust target ${target} is not installed for ${pins.rust}`);
  const msrv = /^\d+\.\d+$/.test(pins.msrv ?? '') ? `${pins.msrv}.0` : pins.msrv;
  if (rust.toolchains && !rust.toolchains.includes(msrv)) warnings.push(`MSRV toolchain ${msrv} is not installed (needed only for cargo +${msrv})`);

  if (system.freeDisk === null) problems.push('free disk space could not be read');
  else if (system.freeDisk < MIN_FREE_DISK) warnings.push(`less than ${MIN_FREE_DISK / GIB} GiB of disk is free`);

  return {
    ok: problems.length === 0,
    os: { platform: system.platform, release: version(system.release) },
    arch: system.arch,
    cpus: system.cpus,
    memoryGiB: { total: gib(system.totalMemory), available: gib(system.availableMemory) },
    freeDiskGiB: gib(system.freeDisk),
    tools: { node: version(system.node), pnpm, git, ...rust },
    pins: { rust: pins.rust, msrv, pnpm: pins.pnpm, node: pins.nodeEngine, targets: [...TARGETS] },
    parallelism: { heavyJobs: Math.max(1, Math.min(system.cpus, Math.floor(system.totalMemory / BYTES_PER_HEAVY_JOB))) },
    problems,
    warnings,
  };
}

export function formatReport(report) {
  const or = (value) => value ?? 'unknown';
  return [
    `os           ${report.os.platform} ${or(report.os.release)} ${report.arch}`,
    `cpus         ${report.cpus}`,
    `memory       ${report.memoryGiB.total} GiB total, ${report.memoryGiB.available} GiB available`,
    `free disk    ${or(report.freeDiskGiB)} GiB`,
    `node         ${or(report.tools.node)} (required ${report.pins.node})`,
    `pnpm         ${or(report.tools.pnpm)} (pinned ${report.pins.pnpm})`,
    `git          ${or(report.tools.git)}`,
    `rustc        ${or(report.tools.rustc)} (pinned ${report.pins.rust})`,
    `cargo        ${or(report.tools.cargo)}`,
    `rust targets ${report.tools.targets?.join(', ') ?? 'unknown'}`,
    `heavy jobs   ${report.parallelism.heavyJobs} in parallel (about one per 2 GiB, at most one per CPU)`,
    ...report.warnings.map((w) => `warning      ${w}`),
    ...report.problems.map((p) => `problem      ${p}`),
    report.ok ? 'compatible' : 'not compatible',
  ].join('\n');
}

export function main(argv = process.argv.slice(2)) {
  if (argv.some((a) => a !== '--json')) {
    console.error('usage: node tools/toolchain/doctor.mjs [--json]');
    return 2;
  }
  try {
    const report = collectReport();
    console.log(argv.includes('--json') ? JSON.stringify(report, null, 2) : formatReport(report));
    return report.ok ? 0 : 1;
  } catch {
    // The underlying message can carry a local path.
    console.error('toolchain doctor: cannot read the repository pins');
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main();
