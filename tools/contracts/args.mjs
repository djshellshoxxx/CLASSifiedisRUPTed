// Shared CLI helpers for the protocol structural gates: --root parsing and usage-error handling.
import { resolve } from 'node:path';
import { ROOT } from './matrix.mjs';

/** Thrown for bad command-line usage; runMain prints it to stderr and exits 2. */
export class UsageError extends Error {}

/**
 * Returns the directory given by --root, or fallback when the flag is absent.
 * A missing value (end of argv, or another flag next) is a usage error, never a silent default.
 */
export function rootArg(args, fallback = ROOT) {
  const i = args.indexOf('--root');
  if (i < 0) return fallback;
  const value = args[i + 1];
  if (value === undefined || value.startsWith('--')) throw new UsageError('--root requires a directory argument');
  return resolve(value);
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
