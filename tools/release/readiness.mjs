#!/usr/bin/env node
// Release readiness: runs the configured existing gates (tools/release/gates.json, argument arrays, no shell) and adds
// static blockers from the owner decisions. It reports only; it never publishes, tags or pushes.
// Usage: node tools/release/readiness.mjs [--only a,b] [--skip c] [--gates FILE] [--root DIR] [--json]
// Gate status is pass, fail or not_run. Exit 0 ready, 1 not ready, 2 usage or configuration error.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, UsageError } from '../contracts/args.mjs';

const DEFAULT_GATES = fileURLToPath(new URL('./gates.json', import.meta.url));
const DECISIONS = 'protocol/specifications/OWNER-DECISIONS.md';
const FORBIDDEN_ARGS = new Set(['publish', 'push', 'tag', 'deploy']);
const isArgv = (v) => Array.isArray(v) && v.every((a) => typeof a === 'string') && Boolean(v[0]);

export function loadGates(file = DEFAULT_GATES) {
  let config;
  try {
    config = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new UsageError(`cannot read gate config ${file}: ${err.code ?? err.message}`);
  }
  const { schema, gates } = config;
  if (schema !== 'classrup.release_gates/v1' || !Array.isArray(gates) || gates.length === 0) throw new UsageError(`not a gate config: ${file}`);
  const ids = new Set();
  for (const gate of gates) {
    const argvs = [gate.command, ...(gate.probe === undefined ? [] : [gate.probe])];
    if (typeof gate.id !== 'string' || !/^[a-z0-9-]+$/.test(gate.id) || ids.has(gate.id)) throw new UsageError(`bad or repeated gate id: ${gate.id}`);
    if (typeof gate.required !== 'boolean' || !Number.isInteger(gate.timeoutMs) || gate.timeoutMs <= 0 || !argvs.every(isArgv)) {
      throw new UsageError(`gate ${gate.id}: needs required, a positive timeoutMs and argument arrays`);
    }
    if (argvs.flat().some((a) => FORBIDDEN_ARGS.has(a))) throw new UsageError(`gate ${gate.id}: readiness must not publish, tag, push or deploy`);
    ids.add(gate.id);
  }
  return gates;
}

/** OD-01 is open unless its entry carries "**Status.** Closed (D<n>)" and the header no longer says all are open. */
export function ownerBlockers(text) {
  const entry = /^## OD-01\b.*$([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(text ?? '')?.[1];
  const closed = entry !== undefined && /^- \*\*Status\.\*\* Closed \(D\d+\)/m.test(entry) && !/all entries OPEN/i.test(text);
  if (closed) return [];
  const why = entry === undefined ? `not found in ${DECISIONS}` : 'open';
  return [{ id: 'OD-01', message: `owner decision OD-01 (licence, copyright, brand) is ${why}: publication is blocked` }];
}

function run(argv, cwd, timeoutMs) {
  return new Promise((resolve) => {
    const [name, ...args] = argv;
    // Own process group, so a timeout also stops whatever the gate started.
    const child = spawn(name === 'node' ? process.execPath : name, args, { cwd, stdio: 'ignore', detached: true, shell: false });
    let timedOut = false;
    const kill = () => {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL'); // No process group (Windows) or it already exited.
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    const interrupted = (signal) => {
      kill();
      process.kill(process.pid, signal);
    };
    process.once('SIGINT', interrupted).once('SIGTERM', interrupted);
    const done = (result) => {
      clearTimeout(timer);
      process.off('SIGINT', interrupted).off('SIGTERM', interrupted);
      resolve(result);
    };
    child.once('error', (err) => done({ status: 'not_run', reason: `could not start: ${err.code ?? err.message}` }));
    child.once('close', (code, signal) => {
      if (timedOut) done({ status: 'fail', reason: 'timeout' });
      else if (code === 0) done({ status: 'pass' });
      else done({ status: 'fail', reason: signal ? `signal ${signal}` : `exit ${code}` });
    });
  });
}

export async function runReadiness({ root, gates, blockers, only, skip = [] }) {
  const known = new Set(gates.map((g) => g.id));
  const unknown = [...(only ?? []), ...skip].find((id) => !known.has(id));
  if (unknown !== undefined) throw new UsageError(`unknown gate: ${unknown}`);
  const results = [];
  // One at a time: the heavy gates share build directories.
  for (const gate of gates) {
    const cwd = path.join(root, gate.cwd ?? '.');
    let result;
    if ((only && !only.includes(gate.id)) || skip.includes(gate.id)) result = { status: 'not_run', reason: 'not selected' };
    else if (gate.probe && (await run(gate.probe, cwd, gate.timeoutMs)).status !== 'pass') result = { status: 'not_run', reason: 'prerequisite missing' };
    else result = await run(gate.command, cwd, gate.timeoutMs);
    results.push({ id: gate.id, required: gate.required, ...result });
  }
  const ready = blockers.length === 0 && results.every((r) => !r.required || r.status === 'pass');
  return { schema: 'classrup.release_readiness/v1', ready, gates: results, blockers };
}

async function main(argv) {
  const { root, flags, values } = parseArgs(argv, { flags: ['json'], values: ['only', 'skip', 'gates'] });
  const list = (name) => values.get(name)?.split(',');
  let decisions;
  try {
    decisions = readFileSync(path.join(root, DECISIONS), 'utf8');
  } catch {
    decisions = undefined; // ownerBlockers treats an unreadable file as open.
  }
  const report = await runReadiness({
    root,
    gates: loadGates(values.get('gates')),
    blockers: ownerBlockers(decisions),
    only: list('only'),
    skip: list('skip'),
  });
  if (flags.has('json')) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    for (const g of report.gates) console.log(`${g.status.padEnd(7)} ${g.id}${g.required ? '' : ' (optional)'}${g.reason ? `: ${g.reason}` : ''}`);
    for (const b of report.blockers) console.log(`BLOCKER ${b.id}: ${b.message}`);
    console.log(report.ready ? 'READY' : 'NOT READY');
  }
  return report.ready ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    console.error(`usage error: ${err.message}`);
    process.exitCode = 2;
  }
}
