import { pathToFileURL } from 'node:url';

const OS = ['ubuntu-latest', 'windows-latest', 'macos-latest'];
const NODE = ['22.18.0', '24.x'];

// Stable, explicitly named functional steps from cli-setup.yml. A green job
// alone is insufficient: a conditional or missing mandatory step can be skipped.
const PLAN_STEPS = ['Decide which operating systems this change needs'];
const INSTALL_STEPS = [
  'Install pinned toolchain dependencies', 'CLI negative and repeat-setup tests',
  'Non-interactive setup', 'Repeat setup', 'Diagnose local prerequisites',
  'Production build', 'Locate the browser cache', 'Restore the pinned browser download',
  'Install browser', 'Real development and production browser smoke', 'Tracked files remain unchanged',
];

function verifyRequiredSteps(job, required) {
  if (!Array.isArray(job.steps)) throw new Error('Missing CLI step evidence.');
  const receipts = new Map();
  const names = new Set(required);
  for (const step of job.steps) {
    if (!step || typeof step.name !== 'string') throw new Error('Malformed CLI step evidence.');
    if (!names.has(step.name)) continue;
    if (receipts.has(step.name) || step.status !== 'completed' || step.conclusion !== 'success' ||
        !Number.isSafeInteger(step.number) || step.number < 1) {
      throw new Error('CLI step did not provide unique successful evidence.');
    }
    receipts.set(step.name, step.number);
  }
  let previous = 0;
  for (const name of required) {
    const number = receipts.get(name);
    if (number === undefined || number <= previous) throw new Error('Missing or out-of-order CLI step evidence.');
    previous = number;
  }
}

export function verifyCliJobs(body, { os, run, head }) {
  if (!Array.isArray(os) || !(os.length === 1 || os.length === OS.length) || !os.includes(OS[0]) || new Set(os).size !== os.length || os.some(x => !OS.includes(x))) throw new Error('Invalid CLI platform plan.');
  if (!/^[1-9][0-9]*$/.test(run) || !/^[0-9a-f]{40}$/.test(head)) throw new Error('Invalid CLI run identity.');
  if (!body || !Array.isArray(body.jobs) || body.total_count !== body.jobs.length || body.total_count > 100) throw new Error('Incomplete CLI job evidence.');
  const expected = new Set(['plan', ...os.flatMap(platform => NODE.map(node => `clean-install (${platform}, ${node})`))]);
  const seen = new Set();
  for (const job of body.jobs) {
    if (!job || String(job.run_id) !== run || job.head_sha !== head) throw new Error('Unexpected CLI run identity.');
    if (seen.has(job.name)) throw new Error('Duplicate CLI job evidence.');
    seen.add(job.name);
    if (job.name === 'classrup-cli-gate') continue;
    if (!expected.delete(job.name) || job.status !== 'completed' || job.conclusion !== 'success') throw new Error('CLI job did not provide required successful evidence.');
    verifyRequiredSteps(job, job.name === 'plan' ? PLAN_STEPS : INSTALL_STEPS);
  }
  if (expected.size) throw new Error('Missing CLI job evidence.');
}

export async function fetchCliJobs(env, request = fetch) {
  const { GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: run, GH_TOKEN: token } = env;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? '') || repo.split('/').some(x => x === '.' || x === '..') || !/^[1-9][0-9]*$/.test(run ?? '') || !token) throw new Error('Missing or invalid CLI gate context.');
  const response = await request(`https://api.github.com/repos/${repo}/actions/runs/${run}/jobs?filter=latest&per_page=100`, {
    headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28' },
    redirect: 'error', signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`Cannot verify CLI jobs (HTTP ${response.status}).`);
  return response.json();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  if (env.PLAN_RESULT !== 'success' || env.MATRIX_RESULT !== 'success') throw new Error('CLI prerequisites did not succeed.');
  verifyCliJobs(await fetchCliJobs(env), { os: JSON.parse(env.EXPECTED_OS), run: env.GITHUB_RUN_ID, head: env.EXPECTED_HEAD });
  console.log('All selected CLI jobs supplied successful run-bound evidence.');
}
