#!/usr/bin/env node
// Path ownership from docs/development/OWNERSHIP.json.
// Usage: node tools/inventory/ownership.mjs check --owner <area> [--base origin/main] [--json] [--root dir]
//        node tools/inventory/ownership.mjs who <path> [--json] [--root dir]
//        node tools/inventory/ownership.mjs validate [--json] [--root dir]
// Exit 0 clean, 1 findings (paths outside the area, unowned or contested path, invalid map), 2 usage or git error.
// Globs: literal paths, "*" and "?" within one segment, and a trailing "/**" (or "**" alone) for a whole tree.
import { existsSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, UsageError } from '../contracts/args.mjs';
import { GitError, compare, git, nulList, resolveCommit, runTool } from './lib.mjs';

export const OWNERSHIP_FILE = 'docs/development/OWNERSHIP.json';
const STATUSES = ['active', 'frozen', 'external'];

const badGlob = (glob) => typeof glob !== 'string' || !glob || /[[\]{}!\\]/.test(glob) || glob.startsWith('/') || glob.endsWith('/') ||
  glob.replace(/(^|\/)\*\*$/, '').includes('**');

export function globRegExp(glob) {
  const source = glob.replace(/\*\*|\*|\?|[^*?]+/g, (part) => (part === '**' ? '.*' : part === '*' ? '[^/]*' : part === '?' ? '[^/]' : part.replace(/[.+^$()|]/g, '\\$&')));
  return new RegExp(`^${source}$`);
}

/** Whether some path could match both globs, so that overlaps are found before any such file exists. */
export function globsIntersect(left, right) {
  const tokens = (glob) => glob.match(/\*\*|[^]/g);
  const [a, b] = [tokens(left), tokens(right)];
  const seen = new Set();
  const isStar = (t) => t === '*' || t === '**';
  const takes = (star, t) => star === '**' || t !== '/';
  const from = (i, j) => {
    const key = i * (b.length + 1) + j;
    if (seen.has(key)) return false;
    seen.add(key);
    if (i === a.length && j === b.length) return true;
    if (isStar(a[i])) return from(i + 1, j) || (j < b.length && (isStar(b[j]) ? from(i, j + 1) : takes(a[i], b[j]) && from(i, j + 1)));
    if (isStar(b[j])) return from(i, j + 1) || (i < a.length && takes(b[j], a[i]) && from(i + 1, j));
    if (i === a.length || j === b.length) return false;
    const same = a[i] === b[j] || (a[i] === '?' && b[j] !== '/') || (b[j] === '?' && a[i] !== '/');
    return same && from(i + 1, j + 1);
  };
  return from(0, 0);
}

export function parseOwnership(text) {
  const fail = (why) => { throw new Error(`invalid ownership file: ${why}`); };
  let data;
  try { data = JSON.parse(text); } catch (err) { fail(err.message); }
  if (data?.version !== 1 || !Array.isArray(data.areas) || !data.areas.length) fail('expected {"version":1,"areas":[...]}');
  const names = new Set();
  return data.areas.map((area) => {
    const { name, status, contact, paths } = area ?? {};
    if (typeof name !== 'string' || !name || names.has(name)) fail(`missing or repeated area name ${name}`);
    names.add(name);
    if (!STATUSES.includes(status)) fail(`${name}: status must be one of ${STATUSES.join(', ')}`);
    if (typeof contact !== 'string' || !contact) fail(`${name}: contact role is required`);
    if (!Array.isArray(paths) || !paths.length) fail(`${name}: paths must be a non-empty list`);
    const globs = paths.map((entry) => {
      const { glob, pending = false, ...rest } = typeof entry === 'string' ? { glob: entry } : entry ?? {};
      if (badGlob(glob) || typeof pending !== 'boolean' || Object.keys(rest).length) fail(`${name}: bad path entry ${JSON.stringify(entry)}`);
      return { glob, pending, match: globRegExp(glob) };
    });
    return { name, status, contact, paths: globs };
  });
}

const claiming = (areas, path) => areas.filter((area) => area.paths.some((p) => p.match.test(path)));
const workingCopy = (root) => {
  const file = join(root, OWNERSHIP_FILE);
  if (!existsSync(file)) throw new Error(`invalid ownership file: ${OWNERSHIP_FILE} does not exist`);
  return parseOwnership(readFileSync(file, 'utf8'));
};

/** Every path differing from the merge base: committed, staged, unstaged and untracked. */
function changedPaths(root, mergeBase) {
  const tracked = nulList(git(root, ['diff', '--name-only', '--no-renames', '--no-ext-diff', '-z', mergeBase]));
  const untracked = nulList(git(root, ['ls-files', '--others', '--exclude-standard', '-z']));
  return [...new Set([...tracked, ...untracked])].sort(compare);
}

export function check({ root = process.cwd(), owner, base = 'origin/main' }) {
  if (!owner) throw new UsageError('check needs --owner <area>');
  let mergeBase;
  try {
    mergeBase = git(root, ['merge-base', resolveCommit(root, base), 'HEAD']).trim();
  } catch (err) {
    if (err instanceof GitError && err.status === 1) throw new Error(`no merge base between ${base} and HEAD (shallow clone?)`);
    throw err;
  }
  // Rules come from the merge base when it has them, so a change cannot grant itself more paths.
  const atBase = git(root, ['ls-tree', '--name-only', mergeBase, '--', OWNERSHIP_FILE]).trim() !== '';
  const areas = atBase ? parseOwnership(git(root, ['show', `${mergeBase}:${OWNERSHIP_FILE}`])) : workingCopy(root);
  const area = areas.find((a) => a.name === owner);
  if (!area) throw new UsageError(`unknown area ${owner}; known: ${areas.map((a) => a.name).join(', ')}`);
  const changed = changedPaths(root, mergeBase);
  const outside = changed
    .map((path) => ({ path, areas: claiming(areas, path).map((a) => a.name) }))
    .filter((entry) => entry.areas.length !== 1 || entry.areas[0] !== owner);
  const frozen = area.status === 'frozen' && changed.length > 0;
  return { owner, status: area.status, base, mergeBase, rules: atBase ? 'merge-base' : 'working-tree', changed, outside, ok: !outside.length && !frozen };
}

export function who({ root = process.cwd(), path }) {
  const normal = posix.normalize(String(path ?? '').replaceAll('\\', '/'));
  if (!path || posix.isAbsolute(normal) || normal === '.' || normal.split('/').includes('..')) throw new UsageError('who needs a path inside the repository, relative to its root');
  return { path: normal, areas: claiming(workingCopy(root), normal).map(({ name, status, contact }) => ({ name, status, contact })) };
}

export function validate({ root = process.cwd() } = {}) {
  const areas = workingCopy(root);
  const files = nulList(git(root, ['ls-files', '-z']));
  const errors = [];
  const notes = [];
  for (let i = 0; i < areas.length; i += 1) {
    for (const other of areas.slice(i + 1)) {
      for (const a of areas[i].paths) {
        for (const b of other.paths) {
          if (globsIntersect(a.glob, b.glob)) errors.push(`areas ${areas[i].name} and ${other.name} overlap: ${a.glob} and ${b.glob}`);
        }
      }
    }
  }
  errors.sort(compare);
  const dead = [];
  for (const area of areas) {
    for (const { glob, pending, match } of area.paths) {
      const found = files.some((file) => match.test(file));
      if (pending) notes.push(`area ${area.name}: pending glob ${glob} ${found ? 'now matches files; drop the pending flag' : 'matches no tracked file yet'}`);
      else if (!found) dead.push(`area ${area.name}: glob ${glob} matches no tracked file`);
    }
  }
  return { areas: areas.map((a) => a.name).sort(compare), errors: [...errors, ...dead.sort(compare)], notes: notes.sort(compare) };
}

const COMMANDS = {
  check: {
    values: ['owner', 'base'],
    run: ({ root, values }) => check({ root, owner: values.get('owner'), base: values.get('base') }),
    ok: (r) => r.ok,
    text: (r) => [
      `owner ${r.owner} (${r.status}), ${r.changed.length} changed paths since ${r.mergeBase.slice(0, 8)}, rules from ${r.rules}`,
      ...r.outside.map((o) => `outside area: ${o.path} (${o.areas.length ? `claimed by ${o.areas.join(', ')}` : 'unowned'})`),
      r.ok ? 'ok' : r.status === 'frozen' ? 'FAIL: the area is frozen or the diff leaves it' : 'FAIL: the diff leaves the area',
    ],
  },
  who: {
    positional: true,
    run: ({ root, path }) => who({ root, path }),
    ok: (r) => r.areas.length === 1,
    text: (r) => (r.areas.length ? r.areas.map((a) => `${r.path}: ${a.name} (${a.status}), ask the ${a.contact}`) : [`${r.path}: unowned`]),
  },
  validate: {
    run: ({ root }) => validate({ root }),
    ok: (r) => !r.errors.length,
    text: (r) => [...r.errors.map((e) => `error: ${e}`), ...r.notes.map((n) => `note: ${n}`), `${r.areas.length} areas, ${r.errors.length} errors, ${r.notes.length} notes`],
  },
};

function main(argv) {
  const [name, ...rest] = argv;
  if (!Object.hasOwn(COMMANDS, name ?? '')) throw new UsageError(`expected a command: ${Object.keys(COMMANDS).join(', ')}`);
  const command = COMMANDS[name];
  const path = command.positional && !rest[0]?.startsWith('--') ? rest.shift() : undefined;
  const { root, flags, values } = parseArgs(rest, { flags: ['json'], values: command.values, fallback: process.cwd() });
  const report = command.run({ root, values, path });
  console.log(flags.has('json') ? JSON.stringify(report, null, 2) : command.text(report).join('\n'));
  return command.ok(report) ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = runTool(main, process.argv.slice(2));
