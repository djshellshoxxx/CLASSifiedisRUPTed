// Shared git access and CLI plumbing for the inventory tools. Every tool only reads the repository:
// git is run with argument arrays (never a shell) and refs that could be read as options are refused.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { UsageError } from '../contracts/args.mjs';

export class GitError extends Error {
  constructor(message, status, stderr) {
    super(message);
    this.status = status;
    this.stderr = stderr;
  }
}

export function git(root, args, { input } = {}) {
  try {
    return execFileSync('git', ['--no-optional-locks', '-C', root, '-c', 'core.quotePath=false', ...args],
      { encoding: 'utf8', input, maxBuffer: 512 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (err) {
    const stderr = String(err.stderr ?? '').trim();
    throw new GitError(`git ${args[0]} failed: ${stderr || err.message}`, err.status, stderr);
  }
}

export const lines = (text) => text.split('\n').filter(Boolean);
export const nulList = (text) => text.split('\0').filter(Boolean);
export const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export function resolveCommit(root, ref) {
  if (!ref || ref.startsWith('-')) throw new UsageError(`invalid ref: ${ref}`);
  try {
    return git(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).trim();
  } catch (err) {
    if (err instanceof GitError && err.status === 1) throw new UsageError(`unknown ref: ${ref}`);
    throw err;
  }
}

/** Commits at which a shallow clone's history was cut; ancestry beyond them is invisible. */
export function shallowCommits(root) {
  if (git(root, ['rev-parse', '--is-shallow-repository']).trim() !== 'true') return new Set();
  const file = git(root, ['rev-parse', '--path-format=absolute', '--git-path', 'shallow']).trim();
  return new Set(lines(readFileSync(file, 'utf8')));
}

/** Runs a tool: exit status 2 for bad usage or a failed environment, never a crash that reads as a finding. */
export function runTool(main, argv) {
  try {
    return main(argv);
  } catch (err) {
    console.error(`${err instanceof UsageError ? 'usage error' : 'error'}: ${err.message}`);
    return 2;
  }
}
