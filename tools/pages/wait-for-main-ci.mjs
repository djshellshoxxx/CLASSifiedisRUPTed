import { pathToFileURL } from 'node:url';

export function mainRunState(runs, sha) {
  const run = runs.filter(item => item.head_sha === sha && item.head_branch === 'main' && ['push', 'workflow_dispatch'].includes(item.event))
    .sort((a, b) => b.run_number - a.run_number || b.run_attempt - a.run_attempt)[0];
  if (!run || run.status !== 'completed') return 'pending';
  return run.conclusion === 'success' ? 'success' : 'failure';
}

async function waitForMainCi() {
  const { GITHUB_REPOSITORY: repository, GITHUB_SHA: sha, GITHUB_REF: ref, GH_TOKEN: token } = process.env;
  if (ref !== 'refs/heads/main' || !/^[0-9a-f]{40}$/.test(sha ?? '') || !/^[\w.-]+\/[\w.-]+$/.test(repository ?? '') || !token) throw new Error('Main deployment requires an exact commit and GitHub Actions credentials.');
  const api = `https://api.github.com/repos/${repository}`;
  async function get(route) {
    const response = await fetch(`${api}${route}`, {
      headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28' },
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) throw new Error(`Cannot verify main deployment gates (HTTP ${response.status}).`);
    return response.json();
  }
  const workflows = ['alpha-checks.yml', 'cli-setup.yml'];
  const deadline = Date.now() + 35 * 60_000;
  while (Date.now() < deadline) {
    const current = await get('/git/ref/heads/main');
    if (current.object?.sha !== sha) throw new Error('Main moved. Only the newer commit may deploy.');
    const states = await Promise.all(workflows.map(async workflow => {
      const response = await get(`/actions/workflows/${workflow}/runs?branch=main&head_sha=${sha}&per_page=100`);
      return mainRunState(response.workflow_runs ?? [], sha);
    }));
    console.log(workflows.map((name, index) => `${name}: ${states[index]}`).join('; '));
    if (states.includes('failure')) throw new Error('An existing main verification workflow failed. Pages deployment is blocked.');
    if (states.every(state => state === 'success')) {
      if ((await get('/git/ref/heads/main')).object?.sha !== sha) throw new Error('Main moved. Only the newer commit may deploy.');
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 15000));
  }
  throw new Error('Timed out waiting for exact-source Alpha and CLI verification. Pages deployment is blocked.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await waitForMainCi();
