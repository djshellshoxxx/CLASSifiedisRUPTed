// Node.js filesystem/env and SIGHUP adapter for isomorphic secrets handling (F16.S01.M02 / PS-127).
import * as fs from 'node:fs';
import type { Stats } from 'node:fs';

export interface NodeSecretFileStat {
  readonly isFile: boolean;
  readonly isSymbolicLink: boolean;
  readonly mode: number;
  readonly uid: number;
  readonly size: number;
  readonly dev?: number;
  readonly ino?: number;
}

export interface NodeSecretEnvFsPort {
  getEnv(key: string): string | undefined;
  currentUid(): number;
  statFile(path: string): NodeSecretFileStat;
  readFileUtf8(path: string): string;
  readSecretFileSecure(
    path: string,
    maxBytes: number,
    expectedUid: number,
  ): { readonly stat: NodeSecretFileStat; readonly content: string };
  sleep(ms: number): Promise<void>;
}

function toSecretStat(st: Stats): NodeSecretFileStat {
  return {
    isFile: st.isFile(),
    isSymbolicLink: st.isSymbolicLink(),
    mode: st.mode,
    uid: st.uid,
    size: st.size,
    dev: st.dev,
    ino: st.ino,
  };
}

function makeErrno(code: string, message: string): NodeJS.ErrnoException {
  const error: NodeJS.ErrnoException = new Error(message);
  error.code = code;
  return error;
}

export interface CreateNodeSecretEnvFsOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly getUid?: () => number;
}

/**
 * Creates a Node.js SecretEnvFsPort enforcing atomic lstat -> O_NOFOLLOW open -> fstat
 * verification so symlinks, non-regular files, wrong ownership, loose permissions,
 * TOCTOU swaps, and oversized files are rejected before secret bytes are returned.
 */
export function createNodeSecretEnvFsPort(options: CreateNodeSecretEnvFsOptions = {}): NodeSecretEnvFsPort {
  const env = options.env ?? process.env;
  const getUid = options.getUid ?? (() => (typeof process.getuid === 'function' ? process.getuid() : 0));

  return {
    getEnv: (key) => env[key],
    currentUid: () => getUid(),
    statFile: (filePath) => toSecretStat(fs.lstatSync(filePath)),
    readFileUtf8: (filePath) => fs.readFileSync(filePath, 'utf8'),
    readSecretFileSecure: (filePath, maxBytes, expectedUid) => {
      const lstat = fs.lstatSync(filePath);
      if (lstat.isSymbolicLink() || !lstat.isFile()) {
        return { stat: toSecretStat(lstat), content: '' };
      }

      const oNoFollow = fs.constants.O_NOFOLLOW ?? 0;
      const oNonBlock = fs.constants.O_NONBLOCK ?? 0;
      const fd = fs.openSync(filePath, fs.constants.O_RDONLY | oNoFollow | oNonBlock);
      try {
        const fstat = fs.fstatSync(fd);
        if (fstat.dev !== lstat.dev || fstat.ino !== lstat.ino) {
          throw makeErrno('ELOOP', `Secret file inode swapped between lstat and open: ${filePath}`);
        }
        const secretStat = toSecretStat(fstat);
        const perms = secretStat.mode & 0o777;
        if (
          secretStat.isSymbolicLink ||
          !secretStat.isFile ||
          secretStat.uid !== expectedUid ||
          (perms !== 0o400 && perms !== 0o600) ||
          secretStat.size > maxBytes
        ) {
          return { stat: secretStat, content: '' };
        }

        const cap = maxBytes + 1;
        const buf = Buffer.allocUnsafe(cap);
        let offset = 0;
        while (offset < cap) {
          const n = fs.readSync(fd, buf, offset, cap - offset, null);
          if (n === 0) break;
          offset += n;
        }
        if (offset > maxBytes) {
          buf.fill(0);
          return {
            stat: { ...secretStat, size: offset },
            content: '',
          };
        }
        const content = buf.subarray(0, offset).toString('utf8');
        buf.fill(0);
        return { stat: secretStat, content };
      } finally {
        fs.closeSync(fd);
      }
    },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}

export interface SighupReloadable {
  reload(): Promise<unknown>;
}

export interface AttachSighupReloadOptions {
  readonly target?: Pick<NodeJS.Process, 'on' | 'off'>;
  readonly onReloaded?: (result: unknown) => void;
  readonly onError?: (error: unknown) => void;
}

/** Attaches a SIGHUP handler that triggers an atomic secret reload; returns a cleanup detach function. */
export function attachSighupReload(
  store: SighupReloadable,
  options: AttachSighupReloadOptions = {},
): () => void {
  const proc = options.target ?? process;
  let inFlight = false;
  const listener = (): void => {
    if (inFlight) return;
    inFlight = true;
    void store
      .reload()
      .then((res) => {
        options.onReloaded?.(res);
      })
      .catch((err) => {
        options.onError?.(err);
      })
      .finally(() => {
        inFlight = false;
      });
  };
  proc.on('SIGHUP', listener);
  return () => {
    proc.off('SIGHUP', listener);
  };
}
