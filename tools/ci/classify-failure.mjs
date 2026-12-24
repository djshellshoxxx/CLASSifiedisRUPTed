#!/usr/bin/env node
// Names the cause of a failed CI log so a person knows whether a retry is worth it.
// Usage: node tools/ci/classify-failure.mjs [--json] [<log file>]   (stdin without a file)
// Exit 0: classified (including "unknown"). Exit 2: usage error or unreadable input.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const MAX_LINE = 200;

// Order matters only when two rules match the same line.
const RULES = [
  ['disk_full', /No space left on device|\bENOSPC\b|\bos error 28\b|Disk quota exceeded/],
  ['out_of_memory', /JavaScript heap out of memory|\b(fatal error|error|LLVM ERROR): .*out of memory|Cannot allocate memory|\bENOMEM\b|memory allocation of \d+ bytes failed|signal: 9, SIGKILL|Killed signal terminated|terminated with signal 9/],
  ['runner_shutdown', /runner has received a shutdown signal|lost communication with the server|[Tt]he self-hosted runner.*(lost|shut ?down)/],
  ['timeout', /exceeded the maximum execution time|The (action|job|step).* has timed out|The operation was canceled/],
  ['dependency_lock_drift', /ERR_PNPM_OUTDATED_LOCKFILE|ERR_PNPM_LOCKFILE_CONFIG_MISMATCH|lock file .*needs to be updated but --(locked|frozen)|cannot update the lock file .*because --(locked|frozen)/],
  ['network', /spurious network error|\b(ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND)\b|ERR_PNPM_FETCH|ERR_SOCKET_TIMEOUT|Could not resolve host|failed to download|error sending request|RPC failed|unable to access 'https?:|Connection (reset by peer|timed out|refused)|\b50[234] (Bad Gateway|Service Unavailable|Gateway Time-?out)/],
  ['toolchain_missing', /toolchain '[^']+' is not installed|can't find crate for `(core|std)`|target may not be installed|\b(cargo|rustc|rustup|node|pnpm|corepack|wasm-bindgen|git|cc): (command )?not found|linker `[^`]+` not found|no such command: `|ERR_PNPM_UNSUPPORTED_ENGINE|requires rustc \d|is not supported by the following packages?:/],
  ['secret_scan', /secret-scan \([^)]*\): FAILED/],
  ['vector_drift', /^DRIFT |\b\d+ drift finding|[Vv]ectors? (have drifted|drift(ed)? detected|are (stale|out of date)|differs? from)|does not reproduce .*\.json/],
  ['lint', /^Diff in .+:\d+:|✖ \d+ problems?\b/],
  ['compile_error', /^error\[E\d{4}\]|\berror TS\d+:|^SyntaxError:|\bERR_MODULE_NOT_FOUND\b/],
  ['test_failure', /^test .+ \.\.\. FAILED|test result: FAILED|^not ok \d+|^\s*✖ |^\s*FAIL\s|\bAssertionError\b|^thread '.*' panicked at|Tests\s+\d+ failed|^(# |ℹ )fail [1-9]/],
];
// Summaries that follow a cause; used only when no line names one.
const SUMMARIES = [
  ['compile_error', /could not compile `|linking with `[^`]+` failed/],
  ['test_failure', /^error: test failed/],
];
const RETRY = new Set(['runner_shutdown', 'timeout', 'network']);
export const CLASSES = Object.freeze([...new Set(RULES.map(([name]) => name)), 'unknown']);

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const TIMESTAMP = /^\uFEFF?\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z /;
const PASSED = /\.\.\. (ok|ignored)\s*$|^\s*(✔|✓|ok \d)/;

/** True when the `error:` block starting at `index` is explained by a lint note further down. */
function isLint(lines, index) {
  if (!/^error: /.test(lines[index]) || /could not compile/.test(lines[index])) return false;
  for (let i = index + 1; i < Math.min(lines.length, index + 30) && !/^(error|warning)(\[|: )/.test(lines[i]); i += 1) {
    if (/rust-clippy|clippy::|implied by `-D warnings`|`-D [a-z_-]+`/.test(lines[i])) return true;
  }
  return false;
}

export function classify(log) {
  const raw = log.split(/\r?\n/);
  const lines = raw.map((l) => l.replace(ANSI, '').replace(TIMESTAMP, '').replace(/^##\[error\]/, ''));
  const has = (pattern) => lines.some((l) => !PASSED.test(l) && pattern.test(l));
  const pattern = (name) => RULES.find(([n]) => n === name)[1];
  const compiler = has(/\b(cc|cc1|cc1plus|clang|rustc|ld|collect2)\b/);
  // A shutdown or a timeout also ends a step with 143 or "Killed"; then those are not memory evidence.
  const stopped = has(pattern('runner_shutdown')) || has(pattern('timeout'));
  const memoryHint = (line) => !stopped
    && (/(exit code|exit status|exited with( code)?) 143\b/.test(line) || (compiler && /(^|[\s:[])Killed($|[\s\]:])/.test(line)));

  const first = (match) => {
    for (let i = 0; i < lines.length; i += 1) {
      if (PASSED.test(lines[i])) continue;
      const name = match(lines[i], i);
      if (name) return { class: name, line: i + 1, retry: RETRY.has(name), text: raw[i] };
    }
    return null;
  };
  return first((line, i) => RULES.find(([, p]) => p.test(line))?.[0] ?? (memoryHint(line) ? 'out_of_memory' : null) ?? (isLint(lines, i) ? 'lint' : null))
    ?? first((line) => SUMMARIES.find(([, p]) => p.test(line))?.[0])
    ?? { class: 'unknown', line: null, retry: false, text: null };
}

/** The log line as printed: unaltered apart from terminal control characters and a visible truncation. */
function printable(text) {
  const clean = text.replace(ANSI, '').replace(/[\u0000-\u001f\u007f-\u009f]/g, '?');
  return clean.length > MAX_LINE ? `${clean.slice(0, MAX_LINE - 3)}...` : clean;
}

export function main(argv = process.argv.slice(2)) {
  const json = argv.includes('--json');
  const files = argv.filter((a) => a !== '--json');
  if (files.length > 1 || files.some((f) => f.startsWith('--'))) {
    console.error('usage: node tools/ci/classify-failure.mjs [--json] [<log file>]');
    return 2;
  }
  let log;
  try {
    log = readFileSync(files[0] ?? 0, 'utf8');
  } catch (error) {
    console.error(`classify-failure: cannot read the log (${error.code ?? 'error'})`);
    return 2;
  }
  const result = classify(log);
  const text = result.text === null ? null : printable(result.text);
  if (json) console.log(JSON.stringify({ class: result.class, line: result.line, retry: result.retry, text }));
  else {
    console.log([`class: ${result.class}`, `line: ${result.line ?? 'none'}`, `retry may help: ${result.retry ? 'yes' : 'no'}`, ...(text === null ? [] : [`log: ${text}`])].join('\n'));
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main();
