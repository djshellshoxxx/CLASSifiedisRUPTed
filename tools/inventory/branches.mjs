#!/usr/bin/env node
// Branch map: what each remote branch holds relative to the base, which branches are stacked on which,
// and which independent branches touch the same files.
// Usage: node tools/inventory/branches.mjs [--base origin/main] [--remote origin] [--paths prefix,...] [--json] [--root dir]
// Exit 0 complete map, 1 map is incomplete (some branch could not be analysed), 2 usage or git error.
import { pathToFileURL } from 'node:url';
import { parseArgs, UsageError } from '../contracts/args.mjs';
import { GitError, compare, git, lines, nulList, resolveCommit, runTool, shallowCommits } from './lib.mjs';

/** for-each-ref knows %(ahead-behind:) from git 2.41. */
export function supportsAheadBehind(version) {
  const match = /^git version (\d+)\.(\d+)/.exec(version);
  if (!match) return false;
  const [major, minor] = [Number(match[1]), Number(match[2])];
  return major > 2 || (major === 2 && minor >= 41);
}

function remoteBranches(root, remote, base, aheadBehind) {
  const prefix = `refs/remotes/${remote}/`;
  const format = ['%(refname)', '%(objectname)', '%(symref)', ...(aheadBehind ? [`%(ahead-behind:${base})`] : [])].join('%00');
  const found = [];
  for (const line of lines(git(root, ['for-each-ref', `--format=${format}`, prefix]))) {
    const [ref, sha, symref, counts] = line.split('\0');
    if (symref) continue;
    let ahead;
    let behind;
    if (aheadBehind) {
      [ahead, behind] = counts.split(' ').map(Number);
    } else {
      [behind, ahead] = git(root, ['rev-list', '--left-right', '--count', `${base}...${sha}`]).trim().split(/\s+/).map(Number);
    }
    found.push({ ref, name: ref.slice(prefix.length), sha, ahead, behind });
  }
  return found.sort((a, b) => compare(a.name, b.name));
}

/**
 * For every unmerged branch, the other unmerged branches whose head reaches its head. One rev-list walk
 * (children before parents) carries a bitset of heads down the history instead of one git call per pair.
 */
function containment(root, base, open) {
  const mask = new Map();
  const add = (sha, bits) => mask.set(sha, (mask.get(sha) ?? 0n) | bits);
  open.forEach((branch, i) => add(branch.sha, 1n << BigInt(i)));
  if (open.length) {
    const input = [...open.map((b) => b.sha), `^${base}`].join('\n');
    for (const line of lines(git(root, ['rev-list', '--topo-order', '--parents', '--stdin'], { input }))) {
      const [sha, ...parents] = line.split(' ');
      for (const parent of parents) add(parent, mask.get(sha) ?? 0n);
    }
  }
  return new Map(open.map((branch) => [branch.name, open.filter((other, i) => other !== branch && (mask.get(branch.sha) >> BigInt(i)) & 1n)]));
}

/** Files changed between the merge base and the branch head, or null when there is no visible merge base. */
function changedFiles(root, base, sha) {
  try {
    return nulList(git(root, ['diff', '--name-only', '--no-renames', '--no-ext-diff', '-z', `${base}...${sha}`])).sort(compare);
  } catch (err) {
    if (err instanceof GitError && /no merge base/.test(err.stderr)) return null;
    throw err;
  }
}

function overlapping(open, related) {
  const touching = new Map();
  for (const branch of open) {
    for (const file of branch.files ?? []) {
      if (!touching.has(file)) touching.set(file, []);
      touching.get(file).push(branch.name);
    }
  }
  const pairs = new Map();
  for (const [file, names] of [...touching].sort((a, b) => compare(a[0], b[0]))) {
    for (let i = 0; i < names.length; i += 1) {
      for (let j = i + 1; j < names.length; j += 1) {
        if (related(names[i], names[j])) continue;
        const key = `${names[i]}\0${names[j]}`;
        if (!pairs.has(key)) pairs.set(key, { a: names[i], b: names[j], files: [] });
        pairs.get(key).files.push(file);
      }
    }
  }
  return [...pairs.values()].sort((x, y) => compare(x.a, y.a) || compare(x.b, y.b));
}

export function inventory({ root = process.cwd(), base = 'origin/main', remote = 'origin', paths = [], aheadBehind } = {}) {
  if (!/^[\w][\w./-]*$/.test(remote)) throw new UsageError(`invalid remote name: ${remote}`);
  const baseSha = resolveCommit(root, base);
  const fullBase = git(root, ['rev-parse', '--symbolic-full-name', base]).trim();
  const batched = aheadBehind ?? supportsAheadBehind(git(root, ['version']));
  const all = remoteBranches(root, remote, baseSha, batched);
  if (!all.length) throw new UsageError(`no branches found for remote ${remote}`);
  const branches = all.filter((b) => b.ref !== fullBase);

  const open = branches.filter((b) => b.ahead > 0);
  const reachedBy = containment(root, baseSha, open);
  const wanted = (file) => !paths.length || paths.some((prefix) => file.startsWith(prefix));
  const rows = branches.map(({ name, sha, ahead, behind }) => {
    const merged = ahead === 0;
    const others = merged ? [] : reachedBy.get(name);
    const files = merged ? [] : changedFiles(root, baseSha, sha);
    return {
      name, sha, ahead, behind, merged,
      containedIn: merged ? null : others.filter((o) => o.sha !== sha).map((o) => o.name),
      sameAs: others.filter((o) => o.sha === sha).map((o) => o.name),
      files: files && files.filter(wanted),
    };
  });

  const unmerged = rows.filter((row) => !row.merged);
  // A branch always has strictly more unmerged ancestors than any branch it contains, so this is topological.
  const depth = new Map(unmerged.map((row) => [row.name, unmerged.filter((o) => o.containedIn.includes(row.name)).length]));
  const order = unmerged.map((row) => row.name).sort((a, b) => depth.get(a) - depth.get(b) || compare(a, b));
  const byName = new Map(unmerged.map((row) => [row.name, row]));
  const related = (a, b) => byName.get(a).containedIn.includes(b) || byName.get(b).containedIn.includes(a) || byName.get(a).sha === byName.get(b).sha;

  const shallow = shallowCommits(root).size > 0;
  const unknown = unmerged.filter((row) => row.files === null).map((row) => row.name);
  const warnings = [];
  if (shallow) warnings.push('shallow clone: ahead/behind counts, stacking and changed files may be wrong; run git fetch --unshallow');
  if (unknown.length) warnings.push(`no merge base with ${base}, changed files and overlaps unknown for ${unknown.length} branches: ${few(unknown)}`);
  return {
    base: { ref: base, sha: baseSha }, remote, shallow, complete: !shallow && !unknown.length,
    branches: rows, order, overlaps: overlapping(unmerged, related), warnings,
  };
}

const TOP_PAIRS = 20;
const few = (names) => `${names.slice(0, 5).join(', ')}${names.length > 5 ? ` +${names.length - 5} more` : ''}`;

export function render(report) {
  const open = report.branches.filter((b) => !b.merged);
  const byName = new Map(open.map((b) => [b.name, b]));
  const out = [
    ...report.warnings.map((w) => `WARNING: ${w}`),
    `base ${report.base.ref} ${report.base.sha.slice(0, 8)}: ${report.branches.length} branches, ${report.branches.length - open.length} contained in base, ${open.length} unmerged`,
    '', 'Unmerged, contained branches first:',
  ];
  for (const name of report.order) {
    const b = byName.get(name);
    const notes = [
      b.containedIn.length && `contained in ${few(b.containedIn)}`,
      b.sameAs.length && `same head as ${few(b.sameAs)}`,
    ].filter(Boolean);
    out.push(`  ${name} ${b.sha.slice(0, 8)} +${b.ahead}/-${b.behind}, ${b.files === null ? 'files unknown' : `${b.files.length} files`}${notes.length ? ` (${notes.join('; ')})` : ''}`);
  }
  const ranked = [...report.overlaps].sort((x, y) => y.files.length - x.files.length);
  out.push('', `Independent branches touching the same files: ${ranked.length} pairs${ranked.length > TOP_PAIRS ? `, top ${TOP_PAIRS} shown (--json lists all)` : ''}`);
  for (const pair of ranked.slice(0, TOP_PAIRS)) out.push(`  ${pair.a} <> ${pair.b}: ${pair.files.length} (${pair.files.slice(0, 3).join(', ')}${pair.files.length > 3 ? ', ...' : ''})`);
  return `${out.join('\n')}\n`;
}

function main(argv) {
  const { root, flags, values } = parseArgs(argv, { flags: ['json'], values: ['base', 'remote', 'paths'], fallback: process.cwd() });
  const paths = values.has('paths') ? values.get('paths').split(',').map((p) => p.trim()).filter(Boolean) : [];
  if (values.has('paths') && !paths.length) throw new UsageError('--paths needs at least one prefix');
  const report = inventory({ root, base: values.get('base'), remote: values.get('remote'), paths });
  process.stdout.write(flags.has('json') ? `${JSON.stringify(report, null, 2)}\n` : render(report));
  return report.complete ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = runTool(main, process.argv.slice(2));
