// tools/ci/classify-failure.mjs against short excerpts shaped like real CI logs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CLASSES, classify } from '../../tools/ci/classify-failure.mjs';

const SCRIPT = fileURLToPath(new URL('../../tools/ci/classify-failure.mjs', import.meta.url));
const stamp = '2026-01-02T03:04:05.1234567Z ';

const CASES = [
  ['out_of_memory', 1, false, ['cc: fatal error: Killed signal terminated program cc1plus']],
  ['out_of_memory', 2, false, ['error: could not compile `serde` (lib)', '  process didn\'t exit successfully: `rustc --crate-name serde` (signal: 9, SIGKILL: kill)']],
  ['out_of_memory', 2, false, ['Compiling x (cc build)', '##[error]Process completed with exit code 143.']],
  ['out_of_memory', 2, false, ['     Running `rustc --crate-name a`', '/bin/bash: line 1:  4242 Killed                  cargo build']],
  ['out_of_memory', 1, false, ['FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory']],
  ['runner_shutdown', 1, true, ['##[error]The runner has received a shutdown signal.', '##[error]Process completed with exit code 143.']],
  ['timeout', 1, true, ['##[error]The job running on runner x has exceeded the maximum execution time of 15 minutes.']],
  ['network', 1, true, ['warning: spurious network error (3 tries remaining): [28] Timeout was reached', 'error: test failed']],
  ['network', 2, true, ['Progress', ' ERR_PNPM_FETCH_503  GET https://registry.example/x: Service Unavailable']],
  ['disk_full', 1, false, ['error: failed to write x.rlib: No space left on device (os error 28)', 'error: could not compile `x`']],
  ['toolchain_missing', 1, false, ["error: toolchain '1.97.0-x86_64-unknown-linux-gnu' is not installed"]],
  ['toolchain_missing', 1, false, ["error[E0463]: can't find crate for `core`"]],
  ['dependency_lock_drift', 1, false, [' ERR_PNPM_OUTDATED_LOCKFILE  Cannot install with "frozen-lockfile"']],
  ['dependency_lock_drift', 1, false, ['error: the lock file /w/Cargo.lock needs to be updated but --locked was passed to prevent this']],
  ['lint', 1, false, ['error: used `unwrap()` on a `Result` value', ' --> src/lib.rs:3:5', '  = help: for further information visit https://rust-lang.github.io/rust-clippy/master/index.html#unwrap_used', 'error: could not compile `x` (lib)']],
  ['lint', 1, false, ['Diff in /w/sdk/rust/crates/x/src/lib.rs:12:']],
  ['compile_error', 1, false, ['error[E0308]: mismatched types', 'error: could not compile `x`']],
  ['compile_error', 1, false, ['src/a.ts(3,1): error TS2322: Type string is not assignable.']],
  ['compile_error', 2, false, ['Compiling x', 'error: could not compile `x` (lib) due to 1 previous error']],
  ['test_failure', 2, false, ['running 2 tests', 'test a::b ... FAILED', 'test result: FAILED. 1 passed; 1 failed']],
  ['test_failure', 1, false, ['not ok 3 - rejects bad input']],
  ['vector_drift', 2, false, ['ok    mirror a', 'DRIFT manifest: sha256 mismatch', '1 drift finding(s)']],
  ['secret_scan', 1, false, ['secret-scan (v1): FAILED (1 finding(s))']],
  ['unknown', null, false, ['all fine', 'test network_timeout_is_retried ... ok', '✔ reports out of memory (2ms)', '##[error]Process completed with exit code 1.']],
];

for (const [cls, line, retry, lines] of CASES) {
  test(`${cls}: ${lines.at(-1).slice(0, 60)}`, () => {
    for (const log of [lines.join('\n'), lines.map((l) => stamp + l).join('\r\n')]) {
      const result = classify(log);
      assert.deepEqual([result.class, result.line, result.retry], [cls, line, retry]);
    }
  });
}

test('every class has an example', () => {
  assert.deepEqual([...new Set(CASES.map((c) => c[0]))].sort(), [...CLASSES].sort());
});

test('the first real error wins over later ones', () => {
  assert.equal(classify('test a ... FAILED\nerror: spurious network error').class, 'test_failure');
  assert.equal(classify('error: spurious network error\ntest a ... FAILED').class, 'network');
});

test('command line reads stdin or a file and prints at most one log line of 200 characters', () => {
  const long = `error[E0308]: ${'x'.repeat(500)}\u001b[31m\u0007`;
  const run = spawnSync(process.execPath, [SCRIPT], { input: `${long}\nsecond error[E0001]: y\n`, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const out = run.stdout.trimEnd().split('\n');
  assert.deepEqual(out.slice(0, 3), ['class: compile_error', 'line: 1', 'retry may help: no']);
  assert.equal(out.length, 4);
  assert.equal(out[3].length, 'log: '.length + 200);
  assert.ok(out[3].endsWith('...'), 'truncation is visible');
  const json = spawnSync(process.execPath, [SCRIPT, '--json', SCRIPT.replace('tools/ci/classify-failure.mjs', 'package.json')], { encoding: 'utf8' });
  assert.equal(JSON.parse(json.stdout).class, 'unknown');
});

test('unreadable input and bad usage exit 2', () => {
  for (const args of [['/no/such/log'], ['--nope'], ['a', 'b']]) {
    assert.equal(spawnSync(process.execPath, [SCRIPT, ...args], { input: '', encoding: 'utf8' }).status, 2, args.join(' '));
  }
});
