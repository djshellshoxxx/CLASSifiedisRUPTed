#!/usr/bin/env node
// Dependency and release-leakage boundary for the audit verifier. Complements protocol/tools/check-ip-boundary.mjs
// (parser-api and publication rules), which this does not repeat. Rules: tools/boundary/rules.json.
// Usage: node tools/boundary/check.mjs [--only rust,typescript,artifact] [--artifact DIR] [--file-list FILE]
//                                      [--metadata FILE] [--rules FILE] [--root DIR] [--json]
// The artifact check runs when --artifact is given; --file-list limits it to the listed paths, relative to DIR.
// Findings name paths and rule ids, never file content. Exit 0 clean, 1 violation, 2 usage or environment error.
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, runMain, UsageError } from '../contracts/args.mjs';
import { strippedReadings } from '../contracts/strip-comments.mjs';
import { loadCargoMetadata } from '../supply/sbom.mjs';

const DEFAULT_RULES = fileURLToPath(new URL('./rules.json', import.meta.url));
const CHECKS = ['rust', 'typescript', 'artifact'];
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new UsageError(`cannot read JSON ${file}: ${err.code ?? err.message}`);
  }
}

export function loadRules(file = DEFAULT_RULES) {
  const rules = readJson(file);
  if (rules.schema !== 'classrup.boundary_rules/v1' || !rules.rust || !rules.typescript || !rules.artifact) {
    throw new UsageError(`not a boundary rules file: ${file}`);
  }
  return rules;
}

/** Normal + build closure per crate; forbidden crates are also searched through the crate's own dev edges. */
export function checkRustClosure(meta, rules) {
  const packages = new Map(meta.packages.map((p) => [p.id, p]));
  const nodes = new Map((meta.resolve?.nodes ?? []).map((n) => [n.id, n]));
  const workspace = new Map(meta.workspace_members.map((id) => [packages.get(id)?.name, id]));
  const shipped = (d) => d.dep_kinds.length === 0 || d.dep_kinds.some((k) => k.kind !== 'dev');
  const closure = (rootId, includeRootDev) => {
    const seen = new Set([rootId]);
    for (const id of seen) {
      const node = nodes.get(id);
      if (!node) throw new UsageError(`cargo metadata has no resolve node for ${id}`);
      for (const d of node.deps) if (shipped(d) || (includeRootDev && id === rootId)) seen.add(d.pkg);
    }
    seen.delete(rootId);
    return [...seen].map((id) => packages.get(id));
  };
  const findings = [];
  for (const { name, allowed } of rules.crates) {
    const add = (code, dependency, message) => findings.push({ check: 'rust', code, subject: name, ...(dependency ? { dependency } : {}), message });
    const id = workspace.get(name);
    if (id === undefined) {
      add('BOUNDARY_CRATE_MISSING', undefined, `${name} is not a workspace crate`);
      continue;
    }
    const permitted = new Set();
    for (const allowedName of allowed) {
      const allowedId = workspace.get(allowedName);
      if (allowedId === undefined) continue; // Reported through the crate's own entry, or as not reachable at all.
      if (allowedName === 'classrupted-audit') continue; // Its externals are judged by its own entry, not trusted here.
      for (const p of closure(allowedId, false)) if (p.source !== null) permitted.add(p.id);
    }
    const forbidden = new Set(rules.forbidden);
    for (const p of closure(id, true)) if (forbidden.has(p.name)) add('BOUNDARY_CRATE_FORBIDDEN', p.name, `${name} reaches ${p.name}`);
    for (const p of closure(id, false)) {
      if (forbidden.has(p.name)) continue;
      if (p.source === null) {
        if (!allowed.includes(p.name)) add('BOUNDARY_WORKSPACE_NOT_ALLOWED', p.name, `${name} depends on ${p.name}`);
      } else if (!permitted.has(p.id)) {
        add('BOUNDARY_EXTERNAL_NOT_ALLOWED', p.name, `${name} depends on ${p.name}, which no allowed protocol crate needs`);
      }
    }
  }
  return findings;
}

const IMPORT = /\b(?:import|export)\b[^'"`;()]*?\bfrom\s*['"]([^'"]+)['"]|(?<![\w$.])import\s*['"]([^'"]+)['"]|(?<![\w$.])(?:import|require)\s*\(\s*['"]([^'"]+)['"]\s*[,)]/g;
// `require(name: string)` declares a method; no call has an identifier followed by a colon there.
const CALL = /(?<![\w$.])(?:import|require)\s*\(\s*(?!['"][^'"]*['"]\s*[,)])(?![A-Za-z_$][\w$]*\??\s*:)/;

/** Static scan of the evidence sources and every file they reach through relative imports. */
export function checkTypeScriptImports(root, rules) {
  const directory = path.join(root, rules.directory);
  const pattern = new RegExp(rules.sourcePattern);
  const queue = existsSync(directory) ? readdirSync(directory).filter((n) => pattern.test(n)).sort().map((n) => path.join(directory, n)) : [];
  const findings = [];
  const add = (code, file, dependency, message) => findings.push({ check: 'typescript', code, subject: path.relative(root, file).split(path.sep).join('/'), ...(dependency ? { dependency } : {}), message });
  if (queue.length === 0) add('BOUNDARY_TS_NO_SOURCES', directory, undefined, 'no evidence sources to check');
  const forbiddenDirs = [...rules.forbiddenDirectories, ...rules.forbiddenPackages.map((p) => `packages/${p}`)];
  const isFile = (f) => existsSync(f) && statSync(f).isFile();
  const seen = new Set(queue);
  for (const file of queue) {
    const readings = strippedReadings(readFileSync(file, 'utf8'));
    if (readings.some((text) => CALL.test(text))) add('BOUNDARY_IMPORT_DYNAMIC', file, undefined, 'import() or require() with a non-literal specifier cannot be checked');
    const specifiers = new Set(readings.flatMap((text) => [...text.matchAll(IMPORT)].map((m) => m[1] ?? m[2] ?? m[3])));
    for (const spec of [...specifiers].sort()) {
      const relative = spec.startsWith('.') || spec.startsWith('/');
      const target = relative ? path.resolve(path.dirname(file), spec) : undefined;
      const repoPath = relative ? path.relative(root, target).split(path.sep).join('/') : undefined;
      const forbidden = relative
        ? forbiddenDirs.some((d) => repoPath === d || repoPath.startsWith(`${d}/`))
        : [...rules.forbiddenPackages, 'pwa', 'demo'].some((p) => spec === `@classrup/${p}` || spec.startsWith(`@classrup/${p}/`));
      if (forbidden) add('BOUNDARY_IMPORT_FORBIDDEN', file, spec, `imports ${spec}`);
      else if (relative) {
        const resolved = [target, `${target}.ts`, path.join(target, 'index.ts')].find(isFile);
        if (!resolved) add('BOUNDARY_IMPORT_UNRESOLVED', file, spec, `cannot resolve ${spec}`);
        else if (!seen.has(resolved)) {
          seen.add(resolved);
          queue.push(resolved);
        }
      }
    }
  }
  return findings;
}

function sourceMapRule(text) {
  try {
    const map = JSON.parse(text);
    const contents = [map, ...(map.sections ?? []).map((s) => s.map)].flatMap((m) => m?.sourcesContent ?? []);
    return contents.some((c) => c !== null) ? 'sourcemap-content' : undefined;
  } catch {
    return 'sourcemap-unreadable';
  }
}

function contentRules(rel, bytes, markers) {
  const found = new Set(markers.filter((m) => bytes.includes(m.parts.join(''))).map((m) => m.id));
  if (/\.map$/i.test(rel)) found.add(sourceMapRule(bytes.toString('utf8')));
  for (const m of bytes.toString('latin1').matchAll(/sourceMappingURL=data:([^,\s'"]*),([^\s'"*]+)/g)) {
    let text;
    try {
      text = /;base64$/i.test(m[1]) ? Buffer.from(m[2], 'base64').toString('utf8') : decodeURIComponent(m[2]);
    } catch {
      text = '';
    }
    found.add(sourceMapRule(text));
  }
  found.delete(undefined);
  return [...found];
}

/** files: optional list of paths relative to dir; without it the whole directory is walked. */
export function checkArtifact(dir, rules, files) {
  const pathRules = rules.pathRules.map((r) => ({ id: r.id, regex: new RegExp(r.pattern, 'i') }));
  const hits = new Map();
  const add = (rel, rule) => hits.set(`${rel}\0${rule}`, { check: 'artifact', code: 'BOUNDARY_ARTIFACT_LEAK', path: rel, rule });
  const examine = (rel) => {
    for (const r of pathRules) if (r.regex.test(rel)) add(rel, r.id);
    for (const id of contentRules(rel, readFileSync(path.join(dir, rel)), rules.markers)) add(rel, id);
  };
  let count = 0;
  const walk = (prefix) => {
    for (const name of readdirSync(path.join(dir, prefix)).sort()) {
      const rel = prefix ? `${prefix}/${name}` : name;
      const stat = lstatSync(path.join(dir, rel));
      count += 1;
      if (stat.isDirectory()) walk(rel);
      else if (stat.isFile()) examine(rel);
      else add(rel, stat.isSymbolicLink() ? 'symlink' : 'special-file');
    }
  };
  const listed = (entry) => {
    count += 1;
    const rel = path.posix.normalize(entry);
    if (path.isAbsolute(entry) || rel === '..' || rel.startsWith('../')) return add(entry, 'outside-artifact');
    const parts = rel.split('/');
    for (let i = 1; i <= parts.length; i += 1) {
      const current = parts.slice(0, i).join('/');
      const stat = lstatSync(path.join(dir, current), { throwIfNoEntry: false });
      if (!stat) return add(rel, 'missing-file');
      if (stat.isSymbolicLink()) return add(current, 'symlink');
      if (i === parts.length) return stat.isFile() ? examine(rel) : add(rel, 'special-file');
    }
    return undefined;
  };
  if (files) files.forEach(listed);
  else walk('');
  if (count === 0) return [{ check: 'artifact', code: 'BOUNDARY_ARTIFACT_EMPTY', path: '.', rule: 'empty-artifact' }];
  return [...hits.keys()].sort(compare).map((k) => hits.get(k));
}

function main(argv) {
  const { root, flags, values } = parseArgs(argv, { flags: ['json'], values: ['only', 'artifact', 'file-list', 'metadata', 'rules'] });
  const rules = loadRules(values.get('rules'));
  const artifact = values.get('artifact');
  const selected = values.get('only')?.split(',') ?? CHECKS.filter((c) => c !== 'artifact' || artifact !== undefined);
  const unknown = selected.find((c) => !CHECKS.includes(c));
  if (unknown !== undefined) throw new UsageError(`unknown check: ${unknown}`);
  if (selected.includes('artifact') !== (artifact !== undefined)) throw new UsageError('the artifact check and --artifact go together');
  if (values.has('file-list') && artifact === undefined) throw new UsageError('--file-list needs --artifact');

  const findings = [];
  if (selected.includes('rust')) {
    const meta = values.has('metadata') ? readJson(values.get('metadata')) : loadCargoMetadata(root);
    findings.push(...checkRustClosure(meta, rules.rust));
  }
  if (selected.includes('typescript')) findings.push(...checkTypeScriptImports(root, rules.typescript));
  if (selected.includes('artifact')) {
    if (!lstatSync(artifact, { throwIfNoEntry: false })?.isDirectory()) throw new UsageError(`--artifact ${artifact} is not a real directory`);
    let files;
    if (values.has('file-list')) {
      try {
        files = readFileSync(values.get('file-list'), 'utf8').split(/\r?\n/).filter(Boolean);
      } catch (err) {
        throw new UsageError(`cannot read the file list: ${err.code ?? err.message}`);
      }
    }
    try {
      findings.push(...checkArtifact(artifact, rules.artifact, files));
    } catch (err) {
      throw new UsageError(`cannot scan the artifact: ${err.code ?? err.message}`);
    }
  }

  const ok = findings.length === 0;
  if (flags.has('json')) {
    process.stdout.write(`${JSON.stringify({ ok, checks: selected, findings }, null, 2)}\n`);
  } else {
    console.log(`${ok ? 'PASS' : 'FAIL'} boundary (${selected.join(', ')}): ${findings.length} finding(s)`);
    for (const f of findings) console.log(f.check === 'artifact' ? `  ${f.code} ${f.path} [${f.rule}]` : `  ${f.code} ${f.subject}: ${f.message}`);
  }
  return ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = runMain(main, process.argv.slice(2));
}
