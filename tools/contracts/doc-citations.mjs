#!/usr/bin/env node
// Doc citation gate: every `path[:line[-end]]` citation in docs/protocol/*.md and docs/compliance/*.md
// must name an existing file inside the repository (no `..` segment), a range must not be reversed, and a line or
// range end must not exceed that file's length.
// Globs, templates and placeholders (`*`, `{`, `<`, `...`) are skipped. This gate is ratchet-free:
// it must be clean, because a stale citation is a doc error, not a known debt.
// Usage: node tools/contracts/doc-citations.mjs [--root <dir>]
import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { walkFiles } from './walk.mjs';
import { parseArgs, runMain } from './args.mjs';
import { ROOT, isSafeRel } from './matrix.mjs';

export const DOC_DIRS = ['docs/protocol', 'docs/compliance'];
// Repo-rooted path, optional :line or :start-end. Lookbehind/lookahead stop matches inside URLs and words.
const CITATION = /(?<![\w./-])((?:packages|apps|tools|tests|docs|planning|\.github)\/[A-Za-z0-9_./-]*?\.[A-Za-z0-9]+)(?::(\d+)(?:-(\d+))?)?(?![\w/]|\.[A-Za-z0-9])/g;
const PLACEHOLDER = /[*{}<>$]|\.\.\./;

/** Every citation in the two doc folders: { doc, line, path, lineRef, endRef }. */
export function scanDocCitations(root = ROOT) {
  const citations = [];
  for (const dir of DOC_DIRS) {
    const abs = join(root, dir);
    for (const file of walkFiles(abs, (p) => p.endsWith('.md')).sort()) {
      const doc = relative(root, file).split(sep).join('/');
      const lines = readFileSync(file, 'utf8').split('\n');
      lines.forEach((text, i) => {
        for (const m of text.matchAll(CITATION)) {
          if (PLACEHOLDER.test(m[1])) continue;
          citations.push({
            doc,
            line: i + 1,
            path: m[1],
            lineRef: m[2] === undefined ? null : Number(m[2]),
            endRef: m[3] === undefined ? null : Number(m[3]),
          });
        }
      });
    }
  }
  return citations;
}

const lengthCache = new Map();
function fileLength(root, rel) {
  const key = `${root}\0${rel}`;
  if (!lengthCache.has(key)) {
    const text = readFileSync(join(root, rel), 'utf8');
    lengthCache.set(key, text.endsWith('\n') ? text.split('\n').length - 1 : text.split('\n').length);
  }
  return lengthCache.get(key);
}

/** Returns { ok, count, failures } where each failure has doc, line, citation and reason. */
export function runDocCitations(root = ROOT) {
  const citations = scanDocCitations(root);
  const failures = [];
  for (const c of citations) {
    const cite = c.lineRef === null ? c.path : `${c.path}:${c.lineRef}${c.endRef === null ? '' : `-${c.endRef}`}`;
    const fail = (reason) => failures.push({ doc: c.doc, line: c.line, citation: cite, reason });
    if (!isSafeRel(c.path)) {
      fail('unsafe path (.. or non-normalized segment): a citation must stay inside the repository');
      continue;
    }
    const abs = join(root, c.path);
    if (existsSync(abs) && lstatSync(abs).isSymbolicLink()) {
      fail('cited path is a symlink: a citation must name a regular file inside the repository');
      continue;
    }
    if (!existsSync(abs) || !statSync(abs).isFile()) {
      fail('cited file does not exist');
      continue;
    }
    if (c.lineRef === null) continue;
    if (c.endRef !== null && c.endRef < c.lineRef) {
      fail(`reversed range ${c.lineRef}-${c.endRef}`);
      continue;
    }
    const length = fileLength(root, c.path);
    const top = c.endRef ?? c.lineRef;
    if (c.lineRef < 1 || top > length) fail(`line ${top} > file length ${length}`);
  }
  return { ok: failures.length === 0, count: citations.length, failures };
}

function main(argv) {
  const { root } = parseArgs(argv.slice(2));
  const res = runDocCitations(root);
  if (res.ok) {
    console.log(`PASS doc-citations: ${res.count} citations resolve`);
    return 0;
  }
  console.log(`FAIL doc-citations: ${res.failures.length} of ${res.count} citations do not resolve`);
  for (const f of res.failures) console.log(`  ${f.doc}:${f.line} ${f.citation} -> ${f.reason}`);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = runMain(main, process.argv);
}
