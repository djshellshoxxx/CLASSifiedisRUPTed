#!/usr/bin/env node
// Duplicate and superseded work: commits of a range whose patch already exists, under another commit id,
// in the base or in another remote branch.
// Usage: node tools/inventory/commit-provenance.mjs <from>..<to> [--base origin/main] [--remote origin] [--json] [--root dir]
// Matching uses git patch-id --stable, which ignores whitespace and line numbers: treat a hit as a lead to
// read, not proof of identical content. Merge commits are not compared.
// Exit 0 no duplicates, 1 duplicates found or the comparison was incomplete, 2 usage or git error.
import { pathToFileURL } from 'node:url';
import { parseArgs, UsageError } from '../contracts/args.mjs';
import { compare, git, lines, resolveCommit, runTool, shallowCommits } from './lib.mjs';

const BATCH = 200;

export function parseRange(range) {
  const parts = String(range ?? '').split('..');
  if (parts.length !== 2 || parts.some((p) => !p || p.startsWith('-') || p.startsWith('.'))) {
    throw new UsageError(`expected a range <from>..<to>, got: ${range ?? 'nothing'}`);
  }
  return parts;
}

const revList = (root, revisions) => lines(git(root, ['rev-list', '--no-merges', '--stdin'], { input: revisions.join('\n') }));

/** Map sha -> patch id. Commits without a textual change (empty commits) have none. */
function patchIds(root, shas) {
  const ids = new Map();
  for (let i = 0; i < shas.length; i += BATCH) {
    const log = git(root, ['log', '--no-walk=unsorted', '--stdin', '-p', '--format=commit %H', '--full-index', '--no-renames',
      '--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/'], { input: shas.slice(i, i + BATCH).join('\n') });
    for (const line of lines(git(root, ['patch-id', '--stable'], { input: log }))) {
      const [id, sha] = line.split(' ');
      ids.set(sha, id);
    }
  }
  return ids;
}

export function provenance({ root = process.cwd(), range, base = 'origin/main', remote = 'origin' }) {
  const [from, to] = parseRange(range).map((ref) => resolveCommit(root, ref));
  const baseSha = resolveCommit(root, base);
  if (!/^[\w][\w./-]*$/.test(remote)) throw new UsageError(`invalid remote name: ${remote}`);
  const prefix = `refs/remotes/${remote}/`;
  const branches = lines(git(root, ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)', prefix]))
    .map((line) => line.split('\0'))
    .filter(([, , symref]) => !symref)
    .map(([ref, sha]) => ({ name: ref.slice(prefix.length), sha }));

  // A shallow boundary commit diffs as if it created the whole tree, so its patch id would be meaningless.
  const cut = shallowCommits(root);
  const inRange = revList(root, [to, `^${from}`]).reverse();
  // Anything older than the fork of the range predates it and cannot be a copy of its work.
  let fork;
  try {
    fork = git(root, ['merge-base', from, to]).trim();
  } catch (err) {
    if (err.status !== 1) throw err;
  }
  const since = fork ? [`^${fork}`] : [];
  const inBase = new Set(revList(root, [baseSha, ...since]));
  const everywhere = revList(root, [baseSha, ...branches.map((b) => b.sha), ...since]);
  const own = new Set(inRange);
  const comparable = (sha) => !cut.has(sha);
  const rangeIds = patchIds(root, inRange.filter(comparable));
  const otherIds = patchIds(root, everywhere.filter((sha) => !own.has(sha) && comparable(sha)));

  const byId = new Map();
  for (const [sha, id] of otherIds) {
    if (!byId.has(id)) byId.set(id, []);
    byId.get(id).push(sha);
  }
  const baseName = git(root, ['rev-parse', '--symbolic-full-name', base]).trim();
  const holding = (sha) => {
    const holders = new Set(lines(git(root, ['for-each-ref', `--contains=${sha}`, '--format=%(refname)', prefix])));
    return branches.filter((b) => holders.has(`${prefix}${b.name}`) && `${prefix}${b.name}` !== baseName).map((b) => b.name).sort(compare);
  };
  const isBaseAncestor = (sha) => git(root, ['rev-list', '--max-count=1', sha, `^${baseSha}`]).trim() === '';

  const duplicates = [];
  for (const sha of inRange) {
    const alreadyMerged = isBaseAncestor(sha);
    const matches = (byId.get(rangeIds.get(sha)) ?? []).sort(compare)
      .map((match) => ({ sha: match, inBase: inBase.has(match), branches: holding(match) }));
    if (!alreadyMerged && !matches.length) continue;
    duplicates.push({ sha, subject: git(root, ['log', '-1', '--format=%s', sha]).trim(), inBase: alreadyMerged, matches });
  }
  const skipped = [...new Set([...inRange, ...everywhere])].filter((sha) => cut.has(sha)).length;
  const warnings = cut.size ? [`shallow clone: ${skipped} boundary commits not compared and older history is invisible; run git fetch --unshallow`] : [];
  return { range, base, commits: inRange.length, complete: !cut.size, duplicates, warnings };
}

export function render(report) {
  const out = report.warnings.map((w) => `WARNING: ${w}`);
  for (const d of report.duplicates) {
    out.push(`${d.sha.slice(0, 8)} ${d.subject}${d.inBase ? ' (already in base)' : ''}`);
    for (const m of d.matches) out.push(`  same patch as ${m.sha.slice(0, 8)} in ${[...(m.inBase ? ['base'] : []), ...m.branches].join(', ')}`);
  }
  out.push(`${report.duplicates.length} of ${report.commits} commits in ${report.range} already exist elsewhere`);
  return `${out.join('\n')}\n`;
}

function main(argv) {
  const rest = [...argv];
  const at = rest.findIndex((arg, i) => !arg.startsWith('--') && !['--root', '--base', '--remote'].includes(rest[i - 1]));
  const [range] = at < 0 ? [] : rest.splice(at, 1);
  const { root, flags, values } = parseArgs(rest, { flags: ['json'], values: ['base', 'remote'], fallback: process.cwd() });
  const report = provenance({ root, range, base: values.get('base'), remote: values.get('remote') });
  process.stdout.write(flags.has('json') ? `${JSON.stringify(report, null, 2)}\n` : render(report));
  return report.complete && !report.duplicates.length ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = runTool(main, process.argv.slice(2));
