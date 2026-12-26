// Tooling tests for tools/boundary/check.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkRustClosure, checkTypeScriptImports, checkArtifact, loadRules } from '../../tools/boundary/check.mjs';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const CLI = path.join(ROOT, 'tools/boundary/check.mjs');
const rules = loadRules(path.join(ROOT, 'tools/boundary/rules.json'));

const dep = (name, kind = null) => ({ pkg: name, dep_kinds: [{ kind }] });
/** graph: { crate: [dep(...)] }; names starting with "classrupted-" are workspace crates. */
function metadata(graph) {
  const all = new Set([...Object.keys(graph), ...Object.values(graph).flat().map((d) => d.pkg)]);
  return {
    packages: [...all].map((n) => ({ id: n, name: n, source: n.startsWith('classrupted-') ? null : 'registry+x' })),
    workspace_members: [...all].filter((n) => n.startsWith('classrupted-')),
    resolve: { nodes: [...all].map((n) => ({ id: n, deps: graph[n] ?? [] })) },
  };
}
const CLEAN = {
  'classrupted-types': [],
  'classrupted-codec': [dep('classrupted-types'), dep('serde_json')],
  'classrupted-crypto': [dep('classrupted-types'), dep('sha2')],
  'classrupted-audit': [dep('classrupted-types'), dep('classrupted-codec'), dep('classrupted-crypto'), dep('proptest', 'dev')],
  'classrupted-verify': [dep('classrupted-audit'), dep('serde_json')],
};
const codes = (findings) => findings.map((f) => f.code).sort();

test('the allowed crate closure passes', () => {
  assert.deepEqual(checkRustClosure(metadata(CLEAN), rules.rust), []);
});

test('missing crates fail with a clear code', () => {
  const { 'classrupted-audit': _a, 'classrupted-verify': _v, ...rest } = CLEAN;
  const found = checkRustClosure(metadata(rest), rules.rust);
  assert.deepEqual(codes(found), ['BOUNDARY_CRATE_MISSING', 'BOUNDARY_CRATE_MISSING']);
});

test('forbidden, unlisted workspace and unexplained external dependencies fail', () => {
  const bad = {
    ...CLEAN,
    'classrupted-sdk': [],
    'classrupted-audit': [...CLEAN['classrupted-audit'], dep('leftpad'), dep('classrupted-bench'), dep('classrupted-sdk', 'dev')],
  };
  const found = checkRustClosure(metadata(bad), rules.rust);
  const of = (crate) => found.filter((f) => f.subject === crate).map((f) => `${f.code} ${f.dependency}`).sort();
  assert.deepEqual(of('classrupted-audit'), [
    'BOUNDARY_CRATE_FORBIDDEN classrupted-sdk',
    'BOUNDARY_EXTERNAL_NOT_ALLOWED leftpad',
    'BOUNDARY_WORKSPACE_NOT_ALLOWED classrupted-bench',
  ]);
  // verify inherits audit's closure.
  assert.ok(of('classrupted-verify').includes('BOUNDARY_EXTERNAL_NOT_ALLOWED leftpad'));
});

function tree(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'classrup-boundary-'));
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  return dir;
}
const AUTH = 'packages/security/src/authz/authorization';

test('evidence sources may not reach matching, marketplace or app code, however imported', () => {
  const root = tree({
    [`${AUTH}/evidence.ts`]: [
      "import { a } from './types.ts';",
      "// import x from '@classrup/blindmatch';",
      "export * from '@classrup/mutiny';",
      "const b = await import('@classrup/bazaar/x');",
      "import '../../../../../apps/pwa/src/main.ts';",
      "export { c } from './helper.ts';",
      'const d = await import(name);',
    ].join('\n'),
    [`${AUTH}/types.ts`]: 'export const a = 1;\nexport interface Store { require(name: string): number }\n',
    [`${AUTH}/helper.ts`]: "export { c } from '../../../../rentals/src/index.ts';\n",
  });
  const found = checkTypeScriptImports(root, rules.typescript);
  assert.deepEqual(found.map((f) => `${f.code} ${f.dependency ?? ''}`.trim()).sort(), [
    'BOUNDARY_IMPORT_DYNAMIC',
    'BOUNDARY_IMPORT_FORBIDDEN ../../../../../apps/pwa/src/main.ts',
    'BOUNDARY_IMPORT_FORBIDDEN ../../../../rentals/src/index.ts',
    'BOUNDARY_IMPORT_FORBIDDEN @classrup/bazaar/x',
    'BOUNDARY_IMPORT_FORBIDDEN @classrup/mutiny',
  ]);
});

test('no evidence sources and an unresolvable relative import fail', () => {
  assert.deepEqual(codes(checkTypeScriptImports(tree({ 'x.ts': '' }), rules.typescript)), ['BOUNDARY_TS_NO_SOURCES']);
  const root = tree({ [`${AUTH}/evidence.ts`]: "import './gone.ts';\n" });
  assert.deepEqual(codes(checkTypeScriptImports(root, rules.typescript)), ['BOUNDARY_IMPORT_UNRESOLVED']);
});

const PEM = ['-----BEGIN ', 'PRIVATE KEY-----'].join('');

test('a clean artifact passes and leaks are reported by path and rule only', () => {
  const clean = tree({ 'lib/index.js': 'export const ok = 1;\n', 'lib/index.js.map': '{"version":3,"sources":["a.ts"]}' });
  assert.deepEqual(checkArtifact(clean, rules.artifact), []);

  const inline = Buffer.from('{"version":3,"sourcesContent":["secret-body"]}').toString('base64');
  const leaky = tree({
    'packages/blindmatch/a.js': '',
    'parsers/p.js': '',
    'planning/TODO.md': '',
    'docs/audits/a.md': '',
    'lib/a.test.js': '',
    '.env.local': '',
    'keys/server.pem': '',
    'lib/a.js.map': '{"version":3,"sourcesContent":["secret-body"]}',
    'lib/b.js.map': 'not json secret-body',
    'lib/c.js': `//# sourceMappingURL=data:application/json;base64,${inline}\n`,
    'lib/d.txt': `${PEM}\nsecret-body\n`,
    'dist.tgz': '',
  });
  const found = checkArtifact(leaky, rules.artifact);
  assert.deepEqual(found.map((f) => `${f.path} ${f.rule}`), [
    '.env.local env-file',
    'dist.tgz opaque-archive',
    'docs/audits/a.md internal-audits',
    'keys/server.pem key-file',
    'lib/a.js.map sourcemap-content',
    'lib/a.test.js test-file',
    'lib/b.js.map sourcemap-unreadable',
    'lib/c.js sourcemap-content',
    'lib/d.txt private-key-block',
    'packages/blindmatch/a.js matching-source',
    'parsers/p.js parser-content',
    'planning/TODO.md planning',
  ]);
  assert.equal(JSON.stringify(found).includes('secret-body'), false);
});

test('symlinks are reported and never followed, and file lists cannot escape', () => {
  const outside = tree({ 'planning/x.md': '' });
  const root = tree({ 'ok.js': '' });
  fs.symlinkSync(outside, path.join(root, 'link'));
  assert.deepEqual(checkArtifact(root, rules.artifact).map((f) => `${f.path} ${f.rule}`), ['link symlink']);
  const listed = checkArtifact(root, rules.artifact, ['ok.js', 'link/planning/x.md', '../escape', 'gone.js']);
  assert.deepEqual(listed.map((f) => `${f.path} ${f.rule}`), ['../escape outside-artifact', 'gone.js missing-file', 'link symlink']);
  assert.deepEqual(codes(checkArtifact(tree({}), rules.artifact)), ['BOUNDARY_ARTIFACT_EMPTY']);
});

test('CLI: exit codes, JSON output and fixture metadata', () => {
  const dir = tree({ 'meta.json': JSON.stringify(metadata(CLEAN)), 'art/.env': 'TOKEN=secret-body' });
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
  assert.equal(run('--only', 'rust', '--metadata', path.join(dir, 'meta.json')).status, 0);
  const bad = run('--only', 'artifact', '--artifact', path.join(dir, 'art'), '--json');
  assert.equal(bad.status, 1);
  assert.equal(JSON.parse(bad.stdout).ok, false);
  assert.equal(bad.stdout.includes('secret-body'), false);
  assert.equal(run('--only', 'artifact').status, 2);
  assert.equal(run('--only', 'nope').status, 2);
  assert.equal(run('--artifact', path.join(dir, 'missing')).status, 2);
});
