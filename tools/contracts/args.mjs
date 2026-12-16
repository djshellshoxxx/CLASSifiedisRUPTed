// Shared CLI helpers for the protocol structural gates: strict option parsing and usage-error handling.
// A mistyped option must never run the gate against the real repository and print a false PASS, so every
// option is declared, unknown ones are rejected, and --root must name an existing directory.
import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { ROOT } from './matrix.mjs';

/** Thrown for bad command-line usage; runMain prints it to stderr and exits 2. */
export class UsageError extends Error {}

/**
 * Parses args against a declared option set.
 *   flags:  boolean options, e.g. ['json']          (--json; a value as in --json=x is an error)
 *   values: options that take a value, e.g. ['baseline-base']  (--baseline-base <v> or --baseline-base=<v>)
 * --root <dir> / --root=<dir> is always accepted. Returns { root, flags: Set, values: Map }.
 * Unknown options, stray positional arguments, a repeated option, a missing value and a --root that is
 * not an existing directory are usage errors (never a silent default).
 */
export function parseArgs(args, { flags = [], values = [], fallback = ROOT } = {}) {
  const flagNames = new Set(flags);
  const valueNames = new Set(['root', ...values]);
  const out = { root: fallback, flags: new Set(), values: new Map() };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg.startsWith('--')) throw new UsageError(`unexpected argument: ${arg}`);
    const eq = arg.indexOf('=');
    const name = arg.slice(2, eq < 0 ? undefined : eq);
    if (flagNames.has(name)) {
      if (eq >= 0) throw new UsageError(`--${name} takes no value`);
      out.flags.add(name);
    } else if (valueNames.has(name)) {
      let value;
      if (eq >= 0) {
        value = arg.slice(eq + 1);
      } else {
        value = args[i + 1];
        if (value !== undefined && !value.startsWith('--')) i += 1;
        else value = undefined;
      }
      if (value === undefined || value === '') {
        throw new UsageError(name === 'root' ? '--root requires a directory argument' : `--${name} requires a value`);
      }
      if (out.values.has(name)) throw new UsageError(`--${name} given more than once`);
      out.values.set(name, value);
    } else {
      throw new UsageError(`unknown option --${name}`);
    }
  }
  if (out.values.has('root')) {
    const dir = resolve(out.values.get('root'));
    if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new UsageError(`--root ${out.values.get('root')} is not an existing directory`);
    out.root = dir;
  }
  out.values.delete('root');
  return out;
}

/** Returns the directory given by --root (either form), or fallback when absent. Other options are not checked. */
export function rootArg(args, fallback = ROOT) {
  const rest = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--root') {
      rest.push(arg);
      if (args[i + 1] !== undefined && !args[i + 1].startsWith('--')) { rest.push(args[i + 1]); i += 1; }
    } else if (arg.startsWith('--root=')) {
      rest.push(arg);
    }
  }
  return parseArgs(rest, { fallback }).root;
}

/** Runs main(argv) and maps a UsageError to exit status 2 with a message on stderr. */
export function runMain(main, argv) {
  try {
    return main(argv);
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`usage error: ${err.message}`);
      return 2;
    }
    throw err;
  }
}
