// Tooling tests for tools/ci/scan-secrets.mjs (F16.S01.M02 / PS-127-02, T09, T10).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const SCAN_SCRIPT = path.join(REPO_ROOT, 'tools/ci/scan-secrets.mjs');

function runScanner(args, cwd = REPO_ROOT) {
  return spawnSync(process.execPath, [SCAN_SCRIPT, ...args], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
}

function initTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'classrup-secret-scan-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'ci@classrup.test'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'CI Test'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), '# Clean repo\n');
  execFileSync('git', ['add', 'README.md'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
  return dir;
}

test('TEST-PS-127-09.T09 tooling: --diff blocks 64-hex, AWS key, PEM header, RELAY_SECRET literal, and .env without echoing secrets', () => {
  const dir = initTempGitRepo();
  try {
    const fakeHex = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'.repeat(2);
    const fakeAws = 'AKIA' + 'IOSFODNN7EXAMPLE';
    const fakePem = '-----BEGIN ' + 'PRIVATE KEY-----';
    const fakePepper = 'SuperSecret' + 'PepperValueForTest12345';

    fs.writeFileSync(
      path.join(dir, 'leak.ts'),
      [
        `export const rawHex = "${fakeHex}";`,
        `export const aws = "${fakeAws}";`,
        `export const pem = "${fakePem}";`,
        `export const cfg = { RELAY_SECRET_AUDIT_PEPPER: "${fakePepper}" };`,
      ].join('\n') + '\n',
    );
    fs.writeFileSync(path.join(dir, '.env'), 'FOO=bar\n');
    execFileSync('git', ['add', 'leak.ts', '.env'], { cwd: dir });

    const res = runScanner(['--staged', '--cwd', dir]);
    assert.equal(res.status, 1, `expected exit 1, got ${res.status}: ${res.stdout} ${res.stderr}`);
    assert.match(res.stdout, /SEC-HEX-64/);
    assert.match(res.stdout, /SEC-AWS-ACCESS-KEY/);
    assert.match(res.stdout, /SEC-PEM-PRIVATE-KEY/);
    assert.match(res.stdout, /SEC-RELAY-SECRET-LITERAL/);
    assert.match(res.stdout, /SEC-FORBIDDEN-FILE/);
    assert.match(res.stdout, /fingerprint=[0-9a-f]{4}/);

    // Must never echo matched raw secret strings.
    assert.equal(res.stdout.includes(fakeHex), false);
    assert.equal(res.stdout.includes(fakeAws), false);
    assert.equal(res.stdout.includes(fakePepper), false);
    assert.equal(res.stderr.includes(fakeHex), false);

    // Clean JSON output also withholds matched values.
    const jsonRes = runScanner(['--staged', '--cwd', dir, '--json']);
    assert.equal(jsonRes.status, 1);
    const parsed = JSON.parse(jsonRes.stdout);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.findings.length >= 5, true);
    assert.equal(jsonRes.stdout.includes(fakeHex), false);
    assert.equal(jsonRes.stdout.includes(fakeAws), false);
    assert.equal(jsonRes.stdout.includes(fakePepper), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('TEST-PS-127-09.T09 tooling: .env.example template is allowed and --history catches committed-then-deleted secrets', () => {
  const dir = initTempGitRepo();
  try {
    fs.writeFileSync(path.join(dir, '.env.example'), 'RELAY_SECRET_DATA_KEY_FILE=/run/secrets/data_key\n');
    execFileSync('git', ['add', '.env.example'], { cwd: dir });
    execFileSync('git', ['commit', '-m', 'add template'], { cwd: dir });

    const cleanRes = runScanner(['--all', '--cwd', dir]);
    assert.equal(cleanRes.status, 0, cleanRes.stdout + cleanRes.stderr);

    // Commit a secret, then remove it in a subsequent commit; --history must catch it.
    const leaked = 'ghp' + '_1234567890abcdefghijklmnopqrstuvwxyz';
    fs.writeFileSync(path.join(dir, 'config.ts'), `export const gh = "${leaked}";\n`);
    execFileSync('git', ['add', 'config.ts'], { cwd: dir });
    execFileSync('git', ['commit', '-m', 'oops'], { cwd: dir });
    fs.writeFileSync(path.join(dir, 'config.ts'), `export const gh = "";\n`);
    execFileSync('git', ['add', 'config.ts'], { cwd: dir });
    execFileSync('git', ['commit', '-m', 'cleanup'], { cwd: dir });

    const allNow = runScanner(['--all', '--cwd', dir]);
    assert.equal(allNow.status, 0);

    const histRes = runScanner(['--history', '--cwd', dir]);
    assert.equal(histRes.status, 1);
    assert.match(histRes.stdout, /SEC-GITHUB-TOKEN/);
    assert.equal(histRes.stdout.includes(leaked), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('TEST-PS-127-09.T10 tooling: SHA-256 allowlist permits reviewed fixture and rejects inline suppression comments', () => {
  const dir = initTempGitRepo();
  try {
    const vector = '0f1e2d3c4b5a69788796a5b4c3d2e1f0'.repeat(2);
    const fixtureRel = 'fixtures/vector.json';
    fs.mkdirSync(path.join(dir, 'fixtures'), { recursive: true });
    fs.writeFileSync(path.join(dir, fixtureRel), JSON.stringify({ testSeed: vector }) + '\n');

    const digest = createHash('sha256').update(vector, 'utf8').digest('hex');
    const allowlistPath = path.join(dir, 'allowlist.json');
    fs.writeFileSync(
      allowlistPath,
      JSON.stringify({
        version: 1,
        entries: [{ path: fixtureRel, sha256: digest, ruleId: 'SEC-HEX-64', reason: 'Reviewed RFC vector' }],
      }),
    );

    const okRes = runScanner(['--files', fixtureRel, '--cwd', dir, '--allowlist', allowlistPath]);
    assert.equal(okRes.status, 0, okRes.stdout + okRes.stderr);

    // Inline suppression comment must fail regardless of allowlist.
    const ignoreMarker = '// ' + 'scan:ignore';
    fs.writeFileSync(
      path.join(dir, 'src.ts'),
      `${ignoreMarker}\nexport const x = "${vector}";\n`,
    );
    const badRes = runScanner(['--files', 'src.ts', '--cwd', dir, '--allowlist', allowlistPath]);
    assert.equal(badRes.status, 1);
    assert.match(badRes.stdout, /SEC-INLINE-SUPPRESSION/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('tooling: scan-secrets supports prior rules version v0 and passes cleanly across repository', () => {
  const resV0 = runScanner(['--all', '--rules-version', 'v0']);
  assert.equal(resV0.status, 0, resV0.stdout + resV0.stderr);

  const resV1 = runScanner(['--all']);
  assert.equal(resV1.status, 0, resV1.stdout + resV1.stderr);
  assert.match(resV1.stdout, /secret-scan \(v1\): ok/);
});

test('tooling: --diff safely falls back on shallow/single-commit repo without failing git diff range lookup', () => {
  const dir = initTempGitRepo();
  const shallowDir = fs.mkdtempSync(path.join(os.tmpdir(), 'classrup-shallow-clone-'));
  try {
    const fakeSecret = 'ShallowClone' + 'LeakSecretValue99887766';
    fs.writeFileSync(path.join(dir, 'app.ts'), `export const smtpPassword = '${fakeSecret}';\n`);
    execFileSync('git', ['add', 'app.ts'], { cwd: dir });
    execFileSync('git', ['commit', '-m', 'add leak'], { cwd: dir });

    // Create depth=1 shallow clone where HEAD~1 does not exist.
    execFileSync('git', ['clone', '--depth=1', `file://${dir}`, shallowDir]);
    const res = runScanner(['--diff', 'HEAD~1..HEAD'], shallowDir);
    assert.equal(res.status, 1, 'shallow-clone --diff fallback must detect secret introduced in HEAD');
    assert.ok(!res.stdout.includes(fakeSecret), 'scanner report must never print leaked secret');

    // Clean shallow clone passes --diff fallback with exit 0.
    const cleanDir = initTempGitRepo();
    const cleanShallow = fs.mkdtempSync(path.join(os.tmpdir(), 'classrup-shallow-clean-'));
    try {
      execFileSync('git', ['clone', '--depth=1', `file://${cleanDir}`, cleanShallow]);
      const cleanRes = runScanner(['--diff', 'HEAD~1..HEAD'], cleanShallow);
      assert.equal(cleanRes.status, 0, cleanRes.stdout + cleanRes.stderr);
    } finally {
      fs.rmSync(cleanShallow, { recursive: true, force: true });
      fs.rmSync(cleanDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(shallowDir, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('tooling: scan-secrets restricts allowlist file exemption strictly to tools/ci/secrets-allowlist.json', () => {
  const dir = initTempGitRepo();
  try {
    const fakeHex = 'b1c2d3e4f5a60718'.repeat(4);
    fs.mkdirSync(path.join(dir, 'evil'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'evil', 'secrets-allowlist.json'), JSON.stringify({ secretHex: fakeHex }));
    execFileSync('git', ['add', 'evil/secrets-allowlist.json'], { cwd: dir });
    execFileSync('git', ['commit', '-m', 'fake allowlist path'], { cwd: dir });

    const res = runScanner(['--all'], dir);
    assert.equal(res.status, 1, 'non-repo-root secrets-allowlist.json must NOT bypass SEC-HEX-64');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
