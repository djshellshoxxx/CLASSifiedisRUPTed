#!/usr/bin/env node
// CI & pre-commit secret scanner for F16.S01.M02 (PS-127-02, TEST-PS-127-09.T09/T10).
// Invokes the isomorphic scanner engine from @classrup/security/authz/secrets.
// Supports --diff [range], --staged, --history [range], --files <paths...>, --all,
// --allowlist <path>, --rules-version <v1|v0>, --json, --cwd <dir>.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const SCANNER_URL = pathToFileURL(path.join(REPO_ROOT, 'packages/security/src/authz/secrets/scanner.ts')).href;

const BINARY_EXT = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.ico', '.svg',
  '.woff', '.woff2', '.ttf', '.eot', '.pdf', '.zip', '.gz',
  '.wasm', '.sqlite', '.sqlite3', '.db', '.bin',
]);

function parseArgs(argv) {
  const opts = {
    mode: 'auto',
    diffTarget: undefined,
    historyTarget: undefined,
    files: [],
    allowlistPath: undefined,
    rulesVersion: undefined,
    json: false,
    cwd: process.cwd(),
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      continue;
    } else if (arg === '--diff') {
      opts.mode = 'diff';
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        opts.diffTarget = next;
        i += 1;
      }
    } else if (arg === '--staged') {
      opts.mode = 'diff';
      opts.diffTarget = '--cached';
    } else if (arg === '--history') {
      opts.mode = 'history';
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        opts.historyTarget = next;
        i += 1;
      }
    } else if (arg === '--all') {
      opts.mode = 'all';
    } else if (arg === '--files') {
      opts.mode = 'files';
      while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        opts.files.push(argv[i + 1]);
        i += 1;
      }
    } else if (arg === '--allowlist') {
      opts.allowlistPath = argv[i + 1];
      i += 1;
    } else if (arg === '--rules-version') {
      opts.rulesVersion = argv[i + 1];
      i += 1;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--cwd') {
      opts.cwd = path.resolve(argv[i + 1]);
      i += 1;
    } else if (!arg.startsWith('--')) {
      if (opts.mode === 'auto') opts.mode = 'files';
      opts.files.push(arg);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (opts.mode === 'auto') {
    opts.mode = opts.files.length > 0 ? 'files' : 'all';
  }
  return opts;
}

function runGit(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
}

function readFilesForScan(cwd, relPaths, isForbiddenSecretFilename) {
  const inputs = [];
  for (const rel of relPaths) {
    const abs = path.resolve(cwd, rel);
    if (!fs.existsSync(abs)) continue;
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink() || !st.isFile()) continue;
    const ext = path.extname(rel).toLowerCase();
    if (BINARY_EXT.has(ext) || isForbiddenSecretFilename(rel)) {
      inputs.push({ path: rel, content: '' });
      continue;
    }
    const buf = fs.readFileSync(abs);
    if (buf.includes(0)) continue;
    inputs.push({ path: rel, content: buf.toString('utf8') });
  }
  return inputs;
}

async function main() {
  const scanner = await import(SCANNER_URL);
  const {
    SCANNER_RULES_VERSION,
    SUPPORTED_SCANNER_RULES_VERSIONS,
    parseAllowlist,
    isForbiddenSecretFilename,
    scanFiles,
    scanUnifiedDiff,
    formatScanReport,
  } = scanner;

  const opts = parseArgs(process.argv.slice(2));
  const rulesVersion = opts.rulesVersion ?? SCANNER_RULES_VERSION;
  if (!SUPPORTED_SCANNER_RULES_VERSIONS.includes(rulesVersion)) {
    console.error(`Unsupported rules version: ${rulesVersion}`);
    process.exit(1);
  }

  const defaultAllowlist = path.join(REPO_ROOT, 'tools/ci/secrets-allowlist.json');
  const resolvedAllowlistPath = opts.allowlistPath
    ? path.resolve(opts.cwd, opts.allowlistPath)
    : fs.existsSync(defaultAllowlist)
      ? defaultAllowlist
      : undefined;

  let allowlist;
  if (resolvedAllowlistPath) {
    if (!fs.existsSync(resolvedAllowlistPath)) {
      console.error(`Allowlist file not found: ${resolvedAllowlistPath}`);
      process.exit(1);
    }
    const rawAllowlist = JSON.parse(fs.readFileSync(resolvedAllowlistPath, 'utf8'));
    const parsed = parseAllowlist(rawAllowlist);
    if (!parsed.ok) {
      console.error(`Invalid allowlist format: ${resolvedAllowlistPath}`);
      process.exit(1);
    }
    allowlist = parsed.value;
  }

  let result;
  if (opts.mode === 'diff') {
    const baseArgs = ['diff', '-U0', '--no-color'];
    const targetParts = opts.diffTarget ? opts.diffTarget.split(/\s+/).filter(Boolean) : ['HEAD'];
    let diffText = '';
    try {
      diffText = runGit([...baseArgs, ...targetParts], opts.cwd);
    } catch {
      // Safe fallback for shallow CI clones or single-commit repos lacking merge-base / HEAD~N:
      // scan the commit patch at HEAD (if any) plus working-tree/staged changes against HEAD.
      const parts = [];
      if (opts.diffTarget === '--cached') {
        try {
          parts.push(runGit([...baseArgs, '--cached'], opts.cwd));
        } catch {
          // ignore if index unavailable
        }
      } else {
        try {
          parts.push(runGit(['log', '-n', '1', '-p', '-U0', '--no-color', 'HEAD'], opts.cwd));
        } catch {
          // unborn HEAD (no commits yet)
        }
        try {
          parts.push(runGit([...baseArgs, 'HEAD'], opts.cwd));
        } catch {
          try {
            parts.push(runGit([...baseArgs, '--cached'], opts.cwd));
          } catch {
            // empty repo
          }
        }
      }
      diffText = parts.join('\n');
    }
    result = scanUnifiedDiff({ diffText, allowlist, rulesVersion });
  } else if (opts.mode === 'history') {
    const args = ['log', '-p', '-U0', '--no-color'];
    if (opts.historyTarget) {
      args.push(opts.historyTarget);
    } else {
      args.push('--all');
    }
    const diffText = runGit(args, opts.cwd);
    result = scanUnifiedDiff({ diffText, allowlist, rulesVersion });
  } else if (opts.mode === 'files') {
    const files = readFilesForScan(opts.cwd, opts.files, isForbiddenSecretFilename);
    result = scanFiles({ files, allowlist, rulesVersion });
  } else {
    const tracked = runGit(['ls-files', '-z'], opts.cwd)
      .split('\0')
      .filter((p) => p.length > 0);
    const files = readFilesForScan(opts.cwd, tracked, isForbiddenSecretFilename);
    result = scanFiles({ files, allowlist, rulesVersion });
  }

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatScanReport(result)}\n`);
  }

  process.exitCode = result.exitCode;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
