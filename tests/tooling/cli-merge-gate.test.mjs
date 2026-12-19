import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verifyCliJobs, fetchCliJobs } from '../../tools/ci/cli-merge-gate.mjs';

const head = 'a'.repeat(40);
const run = '12345';
const linux = ['ubuntu-latest'];
const all = ['ubuntu-latest', 'windows-latest', 'macos-latest'];
// Match the named functional steps in the actual CLI workflow, not implicit post-action cleanup.
const planSteps = ['Decide which operating systems this change needs'];
const installSteps = ['Install pinned toolchain dependencies', 'CLI negative and repeat-setup tests',
  'Non-interactive setup', 'Repeat setup', 'Diagnose local prerequisites', 'Production build',
  'Locate the browser cache', 'Restore the pinned browser download', 'Install browser',
  'Real development and production browser smoke', 'Tracked files remain unchanged'];
const stepsFor = name => (name === 'plan' ? planSteps : name.startsWith('clean-install (') ? installSteps : [])
  .map((name, i) => ({ name, number: i + 4, status: 'completed', conclusion: 'success' }));
const receipt = (name, extra = {}) => ({ name, run_id: Number(run), head_sha: head, status: 'completed', conclusion: 'success', steps: stepsFor(name), ...extra });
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


test('reject a green planner job without its successful decision step', () => {
  for (const steps of [undefined, [], [{...stepsFor('plan')[0], conclusion: 'skipped'}]]) {
    const jobs = matrix(); jobs[0].steps = steps; assert.throws(() => verify(jobs));
  }
});

test('reject any missing mandatory step inside a successful matrix job', () => {
  for (const name of installSteps) {
    const jobs = matrix(all); jobs[1].steps = jobs[1].steps.filter(step => step.name !== name);
    assert.throws(() => verify(jobs, all), name);
  }
});

for (const conclusion of ['failure', 'skipped', 'cancelled', 'neutral', 'timed_out', null]) {
  test(`reject a green job with mandatory step conclusion ${conclusion}`, () => {
    const jobs = matrix(); jobs[2].steps[1].conclusion = conclusion;
    assert.throws(() => verify(jobs));
  });
}

test('reject a pending, duplicate, or invalidly numbered mandatory step', () => {
  for (const change of [steps => { steps[0].status = 'in_progress'; },
    steps => { steps.push({...steps[0], number: 100}); },
    steps => { steps[1].number = steps[0].number; },
    steps => { steps[0].number = 0; },
    steps => { steps[0].number = '4'; },
    steps => { steps[0] = null; }]) {
    const jobs = matrix(); change(jobs[1].steps); assert.throws(() => verify(jobs));
  }
});

test('reject a mandatory step with reversed execution order', () => {
  const jobs = matrix(); [jobs[1].steps[0].number, jobs[1].steps[1].number] = [jobs[1].steps[1].number, jobs[1].steps[0].number];
  assert.throws(() => verify(jobs));
});

test('allow unrelated cleanup receipts and a reordered API list when execution order is intact', () => {
  const jobs = matrix(all);
  for (const job of jobs.slice(0, -1)) {
    job.steps.push({name: 'Post cleanup', status: 'completed', conclusion: 'skipped', number: 100});
    job.steps.reverse();
  }
  assert.doesNotThrow(() => verify(jobs, all));
});
