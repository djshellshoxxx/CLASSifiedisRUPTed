import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verifyCliJobs, fetchCliJobs } from '../../tools/ci/cli-merge-gate.mjs';

const head = 'a'.repeat(40);
const run = '12345';
const linux = ['ubuntu-latest'];
const all = ['ubuntu-latest', 'windows-latest', 'macos-latest'];
const receipt = (name, extra = {}) => ({ name, run_id: Number(run), head_sha: head, status: 'completed', conclusion: 'success', ...extra });
const matrix = (os = linux) => [receipt('plan'), ...os.flatMap(platform => ['22.18.0', '24.x'].map(node => receipt(`clean-install (${platform}, ${node})`))), receipt('classrup-cli-gate', { status: 'in_progress', conclusion: null })];
const payload = jobs => ({ total_count: jobs.length, jobs });
const verify = (jobs, os = linux, extra = {}) => verifyCliJobs(payload(jobs), { os, run, head, ...extra });

test('accept exact Linux-only and six-leg plans, ignoring the in-progress gate itself', () => {
  assert.doesNotThrow(() => verify(matrix()));
  assert.doesNotThrow(() => verify(matrix(all), all));
});
for (const conclusion of ['failure','cancelled','skipped','neutral','timed_out','action_required',null]) {
  test(`reject a matrix leg with conclusion ${conclusion}`, () => {
    const jobs = matrix(all); jobs[3].conclusion = conclusion;
    assert.throws(() => verify(jobs, all));
  });
}
test('reject planner failure and incomplete successful-looking leg', () => {
  const jobs = matrix(); jobs[0].conclusion = 'failure'; assert.throws(() => verify(jobs));
  jobs[0].conclusion = 'success'; jobs[1].status = 'in_progress'; assert.throws(() => verify(jobs));
});
test('reject missing, duplicate, and unexpected legs', () => {
  const jobs = matrix(); assert.throws(() => verify(jobs.filter((_, i) => i !== 1)));
  assert.throws(() => verify([...jobs, jobs[1]]));
  assert.throws(() => verify([...jobs, receipt('clean-install (windows-latest, 24.x)')]));
  assert.throws(() => verify(matrix(), all));
});
test('reject wrong run or wrong reported head even when green', () => {
  for (const extra of [{run_id: 999}, {head_sha: 'b'.repeat(40)}]) {
    const jobs = matrix(); Object.assign(jobs[1], extra); assert.throws(() => verify(jobs));
  }
});
test('reject unknown, empty, duplicated, or partial OS plans', () => {
  for (const os of [[], ['macos-latest'], ['ubuntu-latest','ubuntu-latest'], ['ubuntu-latest','windows-latest'], ['unknown'], null]) assert.throws(() => verify(matrix(), os));
});
test('reject malformed and truncated API receipts', () => {
  for (const body of [null, {}, {total_count: 101, jobs: matrix()}, {total_count: 1, jobs: matrix()}]) assert.throws(() => verifyCliJobs(body, {os: linux, run, head}));
});
test('fetch only latest jobs from fixed GitHub endpoint; reject API failure', async () => {
  const env = {GITHUB_REPOSITORY: 'owner/repo', GITHUB_RUN_ID: run, GH_TOKEN: 'synthetic-token'};
  let called = false;
  const result = await fetchCliJobs(env, async (url, options) => {
    called = true; assert.equal(url, `https://api.github.com/repos/owner/repo/actions/runs/${run}/jobs?filter=latest&per_page=100`);
    assert.equal(options.redirect, 'error'); assert.equal(options.headers.Authorization, 'Bearer synthetic-token');
    return {ok: true, json: async () => payload(matrix())};
  });
  assert.ok(called); assert.deepEqual(result, payload(matrix()));
  await assert.rejects(fetchCliJobs(env, async () => ({ok: false,status: 403})));
  await assert.rejects(fetchCliJobs({...env,GITHUB_REPOSITORY:'../bad'}, async () => assert.fail('must not fetch')));
  await assert.rejects(fetchCliJobs({...env,GH_TOKEN:''}, async () => assert.fail('must not fetch')));
});
