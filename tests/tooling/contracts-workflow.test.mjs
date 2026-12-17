// Static checks of .github/workflows/protocol-compliance.yml (no YAML dependency: the file is line-structured).
// Guards: path filters cover every file class the gates read, least-privilege permissions, pinned action SHAs,
// cancel-in-progress concurrency, and the pull_request-only baseline prune-only steps.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const TEXT = readFileSync(`${REPO}.github/workflows/protocol-compliance.yml`, 'utf8');

/** Lines of a top-level block: from `<key>:` until the next line indented no deeper than the key. */
function block(text, key, indent = 0) {
  const lines = text.split('\n');
  const head = `${' '.repeat(indent)}${key}:`;
  const start = lines.findIndex((l) => l.startsWith(head) && (l.trimEnd() === head || l.startsWith(`${head} `)));
  if (start < 0) return null;
  const out = [lines[start]];
  for (let i = start + 1; i < lines.length; i += 1) {
    const l = lines[i];
    if (l.trim() !== '' && l.length - l.trimStart().length <= indent) break;
    out.push(l);
  }
  return out;
}
const listItems = (lines) => lines.filter((l) => /^\s+- /.test(l)).map((l) => l.replace(/^\s+- /, '').replace(/^'|'$/g, ''));
const on = block(TEXT, 'on');
function pathsOf(event) {
  const evt = block(on.join('\n'), event, 2);
  return listItems(block(evt.join('\n'), 'paths', 4));
}
const stepsText = block(TEXT, 'steps', 4).join('\n');
const steps = stepsText.split(/\n(?=      - )/).slice(1);

const covers = (patterns, path) => patterns.some((p) => p === path || (p.endsWith('/**') && path.startsWith(p.slice(0, -2))));
const REQUIRED = [
  'planning/contracts/**', 'planning/compliance/**', 'planning/adr/**', 'packages/protocol-port/**', 'packages/**', 'apps/**',
  'docs/compliance/**', 'docs/protocol/**', 'tools/contracts/**', 'tools/lib/**',
  'tests/fixtures/**', 'tests/compat/**', 'tests/browser/**', 'tests/tooling/contracts-*.test.mjs',
  'package.json', '.github/workflows/protocol-compliance.yml',
];

test('push and pull_request path filters are identical and cover every file class the gates read', () => {
  const push = pathsOf('push');
  const pr = pathsOf('pull_request');
  assert.deepEqual([...push].sort(), [...pr].sort(), 'push and pull_request path lists must not drift');
  for (const required of REQUIRED) {
    assert.ok(covers(pr, required), `pull_request paths do not cover ${required}`);
    assert.ok(covers(push, required), `push paths do not cover ${required}`);
  }
  assert.ok(pr.includes('tests/compat/**') && pr.includes('tests/browser/**') && pr.includes('planning/adr/**'), 'new filters are listed explicitly');
});

test('concurrency cancels superseded runs per pull request', () => {
  const c = block(TEXT, 'concurrency', 0).join('\n');
  assert.match(c, /cancel-in-progress: true/);
  assert.match(c, /pull_request.*pr-\{0\}.*github\.event\.pull_request\.number/s);
});

test('permissions are read-only at the workflow level and no job widens them', () => {
  const perms = block(TEXT, 'permissions', 0);
  assert.deepEqual(perms.map((l) => l.trim()).filter(Boolean), ['permissions:', 'contents: read']);
  assert.doesNotMatch(TEXT, /^\s{4,}permissions:/m, 'a job-level permissions block would be able to widen the token');
  assert.doesNotMatch(TEXT, /:\s*write\b/);
});

test('every action is pinned to a full commit SHA and only first-party checkout/setup-node are used', () => {
  const uses = [...TEXT.matchAll(/^\s+- uses: (\S+)|^\s+uses: (\S+)/gm)].map((m) => m[1] ?? m[2]);
  assert.ok(uses.length >= 2);
  for (const u of uses) {
    assert.match(u, /^actions\/(checkout|setup-node)@[0-9a-f]{40}$/, `unpinned or unexpected action: ${u}`);
  }
  assert.match(TEXT, /persist-credentials: false/);
});

test('the gates still run: tooling tests and check.mjs', () => {
  assert.match(TEXT, /run: node --test tests\/tooling\/contracts-\*\.test\.mjs/);
  assert.match(TEXT, /run: node tools\/contracts\/check\.mjs\s*$/m);
});

test('baseline prune-only: a pull_request-only step fetches the base with plain git and runs the gate', () => {
  const fetchStep = steps.find((s) => /git .*fetch/.test(s));
  const pruneStep = steps.find((s) => /--baseline-base=/.test(s));
  assert.ok(fetchStep, 'no git fetch step for the base branch');
  assert.ok(pruneStep, 'no --baseline-base step');
  for (const s of [fetchStep, pruneStep]) {
    assert.match(s, /if: github\.event_name == 'pull_request'/, 'must be pull_request only');
    assert.doesNotMatch(s, /\buses:/, 'no third-party or first-party action in the base-ref steps');
    assert.match(s, /BASE_REF: \$\{\{ github\.base_ref \}\}/, 'base ref comes through env');
  }
  assert.match(fetchStep, /fetch --no-tags --depth=1 origin "\+refs\/heads\/\$\{BASE_REF\}:refs\/remotes\/origin\/\$\{BASE_REF\}"/);
  assert.match(pruneStep, /node tools\/contracts\/(check|baseline-prune)\.mjs .*--baseline-base="refs\/remotes\/origin\/\$\{BASE_REF\}"/);
  // The base ref reaches the shell only as an env variable, never interpolated into the script text.
  for (const s of [fetchStep, pruneStep]) {
    const run = s.slice(s.indexOf('run:'));
    assert.doesNotMatch(run, /\$\{\{/, 'no ${{ }} expression inside run: (script injection)');
  }
  // The token exists only in the fetch step; the step that executes repository code never sees it.
  assert.match(fetchStep, /GITHUB_TOKEN: \$\{\{ github\.token \}\}/);
  assert.doesNotMatch(pruneStep, /TOKEN|token/);
  assert.ok(steps.indexOf(fetchStep) < steps.indexOf(pruneStep), 'fetch must precede the check');
  // Review finding: PR-controlled code must not run before the token-bearing fetch (it could rewrite .git/config).
  const firstRepoCode = steps.findIndex((s) => /run:\s*(\||>)?\s*[\s\S]*\bnode\b/.test(s) && !/git .*fetch/.test(s));
  assert.ok(steps.indexOf(fetchStep) < firstRepoCode, 'the token-bearing fetch must run before any step that executes repository code');
});

test('the always-on gate steps are not pull_request-gated', () => {
  const gate = steps.find((s) => /run: node tools\/contracts\/check\.mjs\s*$/m.test(s));
  assert.doesNotMatch(gate, /\bif:/);
});

test('job has a timeout and runs on a hosted runner', () => {
  assert.match(TEXT, /timeout-minutes: \d+/);
  assert.match(TEXT, /runs-on: ubuntu-latest/);
});
