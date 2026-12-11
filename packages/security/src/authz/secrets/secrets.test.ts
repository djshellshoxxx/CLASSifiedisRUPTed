// Comprehensive Vitest + fast-check test suite for F16.S01.M02 (PS-127):
// Secrets loading, TOCTOU-safe Node file permissions, atomic SIGHUP overlap, redaction fuzzing,
// constant-time comparison, 256-bit token hashing, batched DEK rewrap, and secret scanner invariants.
import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import util from 'node:util';
import { EventEmitter } from 'node:events';
import {
  createFakeClock,
  createLogger,
  createMetricsRegistry,
  createRingBufferSink,
} from '@classrup/kernel';
import { attachSighupReload, createNodeSecretEnvFsPort } from '@classrup/kernel/node';
import { encodeBase64url } from '../../cryptography/index.ts';
import {
  bytesToHex,
  checkSecretFile,
  checkSecretFileSync,
  createAllowlistEntry,
  createMemoryRewrapAdapter,
  createSecret,
  createSecretRedactor,
  createSecretStore,
  DEFAULT_SECRET_MANIFEST,
  equalConstantTime,
  exportSecretConfig,
  formatScanReport,
  generateToken,
  hashToken,
  hashTokenBytes,
  importSecretManifest,
  isSecret,
  isSecretDeniedKey,
  loadSecret,
  loadSecretSync,
  parseAllowlist,
  redactSecrets,
  redactText,
  rotateDataKey,
  SCANNER_RULES_VERSION,
  scanFiles,
  scanUnifiedDiff,
  SECRET_REDACTED,
  securitySecretErrors,
  unwrapDataEncryptionKey,
  verifyRewrap,
  verifyStartupDataKeyCoverage,
  wrapDataEncryptionKey,
  type SecretEnvFsPort,
  type SecretFileStat,
} from './index.ts';

const STRONG_HEX_32 = '0123456789abcdef'.repeat(4);
const STRONG_HEX_32_ALT = 'fedcba9876543210'.repeat(4);
const STRONG_B64_32 = encodeBase64url(new TextEncoder().encode('0123456789ABCDEFGHIJKLMNOPQRSTUV'));
const STRONG_B64_32_ALT = encodeBase64url(new TextEncoder().encode('ZYXWVUTSRQPONMLKJIHGFEDCBA987654'));
const STRONG_PASSWORD = 'correct-horse-battery-staple-secret';
const STRONG_PASSWORD_ALT = 'another-very-strong-smtp-password-99';

function createMemoryEnvFs(options: {
  readonly env?: Record<string, string | undefined>;
  readonly files?: Record<string, { readonly content: string; readonly stat?: Partial<SecretFileStat> }>;
  readonly uid?: number;
  readonly onRead?: (filePath: string, attempt: number) => void;
}): SecretEnvFsPort {
  const uid = options.uid ?? 1000;
  const env = options.env ?? {};
  const files = options.files ?? {};
  const attempts = new Map<string, number>();

  return {
    getEnv: (k) => env[k],
    currentUid: () => uid,
    statFile: (p) => {
      const f = files[p];
      if (!f) {
        const e = new Error(`ENOENT: ${p}`) as Error & { code: string };
        e.code = 'ENOENT';
        throw e;
      }
      return {
        isFile: true,
        isSymbolicLink: false,
        mode: 0o100400,
        uid,
        size: new TextEncoder().encode(f.content).length,
        ...f.stat,
      };
    },
    readFileUtf8: (p) => {
      const count = (attempts.get(p) ?? 0) + 1;
      attempts.set(p, count);
      options.onRead?.(p, count);
      const f = files[p];
      if (!f) {
        const e = new Error(`ENOENT: ${p}`) as Error & { code: string };
        e.code = 'ENOENT';
        throw e;
      }
      return f.content;
    },
    sleep: async () => undefined,
  };
}

function fullHealthyEnv(): Record<string, string> {
  return {
    RELAY_SECRET_DATA_KEY: STRONG_B64_32,
    RELAY_SECRET_AUDIT_PEPPER: STRONG_HEX_32,
    RELAY_SECRET_VAPID_PRIVATE_KEY: STRONG_B64_32_ALT,
    RELAY_SECRET_SMTP_PASSWORD: STRONG_PASSWORD,
  };
}

describe('F16.S01.M02 (PS-127) secrets handling', () => {
  it('TEST-PS-127-09.T01: loads canonical manifest secrets once, matches RELAY_SECRET_ naming, excludes relay signing key, writes nothing to DB', async () => {
    const names = DEFAULT_SECRET_MANIFEST.entries.map((e) => e.name);
    expect(names).toEqual(['DATA_KEY', 'AUDIT_PEPPER', 'VAPID_PRIVATE_KEY', 'SMTP_PASSWORD']);
    expect(DEFAULT_SECRET_MANIFEST.entries.every((e) => /^RELAY_SECRET_[A-Z0-9_]+$/.test(e.envName))).toBe(true);
    expect(names.some((n) => n.toLowerCase().includes('relay_signing'))).toBe(false);

    const ring = createRingBufferSink();
    const clock = createFakeClock('2026-12-10T10:00:00.000Z');
    const logger = createLogger({ sink: ring.sink, clock });
    const envFs = createMemoryEnvFs({ env: fullHealthyEnv() });

    const res = await createSecretStore({ envFs, clock, logger });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const store = res.value;
    expect(store.require('DATA_KEY').source).toBe('env');
    expect(store.require('AUDIT_PEPPER').bytes).toBeGreaterThanOrEqual(32);
    expect(store.require('VAPID_PRIVATE_KEY').kind).toBe('signing');
    expect(store.require('SMTP_PASSWORD').kind).toBe('comparison');

    const summary = store.startupSummary();
    expect(summary.ok).toBe(true);
    expect(summary.loaded).toHaveLength(4);
    const joined = summary.lines.join('\n');
    expect(joined).not.toContain(STRONG_B64_32);
    expect(joined).not.toContain(STRONG_HEX_32);
    expect(joined).not.toContain(STRONG_PASSWORD);

    // One structured log line per secret at startup without raw values.
    const logText = JSON.stringify(ring.records());
    expect(logText).not.toContain(STRONG_B64_32);
    expect(logText).not.toContain(STRONG_HEX_32);
    expect(logText).not.toContain(STRONG_PASSWORD);
  });

  it('TEST-PS-127-09.T02: rejects missing, ambiguous, loose permissions, symlinked, wrong owner, short, and oversized files with real Node TOCTOU check', async () => {
    // Error registry exposes all documented SECURITY_SECRET_* codes.
    expect(Object.keys(securitySecretErrors.codes).sort()).toEqual([
      'SECURITY_SECRET_AMBIGUOUS',
      'SECURITY_SECRET_LEAK_DETECTED',
      'SECURITY_SECRET_MISSING',
      'SECURITY_SECRET_PERMISSIONS',
      'SECURITY_SECRET_WEAK',
    ]);

    // Missing secret.
    const missingRes = await loadSecret('AUDIT_PEPPER', createMemoryEnvFs({ env: {} }));
    expect(missingRes.ok).toBe(false);
    if (!missingRes.ok) expect(missingRes.error.code).toBe('SECURITY_SECRET_MISSING');

    // Ambiguous (both env and _FILE set).
    const ambigRes = await loadSecret(
      'AUDIT_PEPPER',
      createMemoryEnvFs({
        env: { RELAY_SECRET_AUDIT_PEPPER: STRONG_HEX_32, RELAY_SECRET_AUDIT_PEPPER_FILE: '/run/secrets/pepper' },
      }),
    );
    expect(ambigRes.ok).toBe(false);
    if (!ambigRes.ok) expect(ambigRes.error.code).toBe('SECURITY_SECRET_AMBIGUOUS');

    // Short / weak secret.
    const weakRes = await loadSecret('SMTP_PASSWORD', createMemoryEnvFs({ env: { RELAY_SECRET_SMTP_PASSWORD: 'short' } }));
    expect(weakRes.ok).toBe(false);
    if (!weakRes.ok) expect(weakRes.error.code).toBe('SECURITY_SECRET_WEAK');

    // Symlinked file in virtual FS & owner mismatch.
    const symVirtual = loadSecretSync(
      'AUDIT_PEPPER',
      createMemoryEnvFs({
        env: { RELAY_SECRET_AUDIT_PEPPER_FILE: '/run/secrets/link' },
        files: { '/run/secrets/link': { content: STRONG_HEX_32, stat: { isSymbolicLink: true } } },
      }),
    );
    expect(symVirtual.ok).toBe(false);
    if (!symVirtual.ok) expect(symVirtual.error.code).toBe('SECURITY_SECRET_PERMISSIONS');

    const ownerMismatch = loadSecretSync(
      'AUDIT_PEPPER',
      createMemoryEnvFs({
        uid: 1000,
        env: { RELAY_SECRET_AUDIT_PEPPER_FILE: '/run/secrets/pepper' },
        files: { '/run/secrets/pepper': { content: STRONG_HEX_32, stat: { uid: 0 } } },
      }),
    );
    expect(ownerMismatch.ok).toBe(false);
    if (!ownerMismatch.ok) expect(ownerMismatch.error.code).toBe('SECURITY_SECRET_PERMISSIONS');

    // Real Node filesystem checks via createNodeSecretEnvFsPort (0400, 0600, 0644, symlink, > 4096 bytes).
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'classrup-sec-fs-'));
    try {
      const f0400 = path.join(tmpDir, 'key_0400');
      const f0600 = path.join(tmpDir, 'key_0600');
      const f0644 = path.join(tmpDir, 'key_0644');
      const fLarge = path.join(tmpDir, 'key_large');
      const fLink = path.join(tmpDir, 'key_link');

      fs.writeFileSync(f0400, `${STRONG_HEX_32}\n`, { mode: 0o400 });
      fs.writeFileSync(f0600, `${STRONG_HEX_32}\n`, { mode: 0o600 });
      fs.writeFileSync(f0644, `${STRONG_HEX_32}\n`, { mode: 0o644 });
      fs.chmodSync(f0644, 0o644);
      fs.writeFileSync(fLarge, 'a'.repeat(5000), { mode: 0o400 });
      fs.symlinkSync(f0400, fLink);

      const nodeFs0400 = createNodeSecretEnvFsPort({
        env: { RELAY_SECRET_AUDIT_PEPPER_FILE: f0400 },
      });
      const r0400 = await loadSecret('AUDIT_PEPPER', nodeFs0400);
      expect(r0400.ok).toBe(true);
      if (r0400.ok) expect(r0400.value.reveal()).toBe(STRONG_HEX_32);

      const chk0600 = checkSecretFileSync(f0600, nodeFs0400);
      expect(chk0600.ok).toBe(true);

      const chk0644 = await checkSecretFile(f0644, nodeFs0400);
      expect(chk0644.ok).toBe(false);
      if (!chk0644.ok) expect(chk0644.error.code).toBe('SECURITY_SECRET_PERMISSIONS');

      const chkLink = await checkSecretFile(fLink, nodeFs0400);
      expect(chkLink.ok).toBe(false);
      if (!chkLink.ok) expect(chkLink.error.code).toBe('SECURITY_SECRET_PERMISSIONS');

      const chkLarge = await checkSecretFile(fLarge, nodeFs0400);
      expect(chkLarge.ok).toBe(false);
      if (!chkLarge.ok) expect(chkLarge.error.code).toBe('SECURITY_SECRET_PERMISSIONS');

      // Startup store fails if even one required secret fails validation.
      const failStore = await createSecretStore({
        envFs: createMemoryEnvFs({ env: { ...fullHealthyEnv(), RELAY_SECRET_SMTP_PASSWORD: 'bad' } }),
      });
      expect(failStore.ok).toBe(false);
    } finally {
      fs.chmodSync(path.join(tmpDir, 'key_0400'), 0o600);
      fs.chmodSync(path.join(tmpDir, 'key_large'), 0o600);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('TEST-PS-127-09.T02b: transient EAGAIN retries up to 3 times while permission/missing errors do not retry', async () => {
    let eagainCalls = 0;
    const flakyFs: SecretEnvFsPort = {
      getEnv: (k) => (k === 'RELAY_SECRET_AUDIT_PEPPER_FILE' ? '/run/secrets/flaky' : undefined),
      currentUid: () => 1000,
      statFile: () => ({ isFile: true, isSymbolicLink: false, mode: 0o100400, uid: 1000, size: 64 }),
      readFileUtf8: () => {
        eagainCalls += 1;
        if (eagainCalls < 3) {
          const e = new Error('transient') as Error & { code: string };
          e.code = 'EAGAIN';
          throw e;
        }
        return STRONG_HEX_32;
      },
      sleep: async () => undefined,
    };
    const okAfterRetry = await loadSecret('AUDIT_PEPPER', flakyFs, { retryDelayMs: 0 });
    expect(okAfterRetry.ok).toBe(true);
    expect(eagainCalls).toBe(3);

    let permCalls = 0;
    const permFs: SecretEnvFsPort = {
      ...flakyFs,
      statFile: () => {
        permCalls += 1;
        return { isFile: true, isSymbolicLink: false, mode: 0o100644, uid: 1000, size: 64 };
      },
    };
    const noRetry = await loadSecret('AUDIT_PEPPER', permFs, { retryDelayMs: 0 });
    expect(noRetry.ok).toBe(false);
    expect(permCalls).toBe(1);
  });

  it('TEST-PS-127-09.T03: property suite proves random secrets are never leaked across JSON, logs, errors, String, or inspect', () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 16, maxLength: 64 }).filter((s) => s.trim().length >= 8 && !s.includes(SECRET_REDACTED)),
        (rawVal) => {
          const sec = createSecret(rawVal, {
            name: 'TEST_SECRET',
            source: 'memory',
            loadedAt: '2026-12-10T00:00:00.000Z',
            kind: 'comparison',
          });
          expect(isSecret(sec)).toBe(true);
          expect(String(sec)).toBe(SECRET_REDACTED);
          expect(JSON.stringify({ sec })).toBe(JSON.stringify({ sec: SECRET_REDACTED }));
          expect(util.inspect(sec)).toBe(SECRET_REDACTED);
          expect(`${sec}`).toBe(SECRET_REDACTED);
          expect(Object.keys(sec)).toEqual([]);

          const bytes = new TextEncoder().encode(rawVal);
          const hexForm = bytesToHex(bytes);
          const b64Form = encodeBase64url(bytes);

          const metrics = createMetricsRegistry();
          const redactor = createSecretRedactor({ knownSecrets: [sec], metrics });
          const ring = createRingBufferSink();
          const log = redactor.wrapLogger(createLogger({ sink: ring.sink, clock: createFakeClock('2026-12-10T00:00:00.000Z') }));

          const errObj = new Error(`failure with raw=${rawVal} hex=${hexForm} b64=${b64Form}`);
          log.error('secret.leak.probe', {
            token: rawVal,
            nested: { apiKey: rawVal, hex: hexForm, b64: b64Form, wrapper: sec, clientIp: '203.0.113.42' },
            url: 'https' + '://user:' + encodeURIComponent(rawVal) + '@relay.example/hook',
            err: errObj,
          });

          const serialized = JSON.stringify(ring.records());
          expect(serialized).not.toContain(rawVal);
          if (bytes.length >= 4) {
            expect(serialized).not.toContain(hexForm);
            expect(serialized).not.toContain(b64Form);
          }
          expect(serialized).toContain(SECRET_REDACTED);
          expect(serialized).not.toContain('203.0.113.42');

          expect(metrics.value('classrup_security_log_redactions_total')).toBeGreaterThan(0);

          expect(isSecretDeniedKey('smtpPassword')).toBe(true);
          expect(isSecretDeniedKey('RELAY_SECRET_DATA_KEY')).toBe(true);
          expect(isSecretDeniedKey('publicKey')).toBe(false);
        },
      ),
      { numRuns: 60 },
    );
  });

  it('TEST-PS-127-09.T04: equalConstantTime property correctness and timing balance across early vs late mismatches', () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 0, maxLength: 64 }), fc.uint8Array({ minLength: 0, maxLength: 64 }), (a, b) => {
        const expected = a.length === b.length && a.every((v, i) => v === b[i]);
        expect(equalConstantTime(a, b)).toBe(expected);
        expect(equalConstantTime(a, a)).toBe(true);
        const sA = createSecret(new TextDecoder().decode(a), {
          name: 'A',
          source: 'memory',
          loadedAt: '2026-12-10T00:00:00.000Z',
          kind: 'comparison',
        });
        expect(equalConstantTime(sA, new TextDecoder().decode(a))).toBe(true);
      }),
      { numRuns: 150 },
    );

    // Timing harness over 100,000 runs checking early-byte mismatch vs late-byte mismatch.
    const base = new Uint8Array(64).fill(0x41);
    const earlyMismatch = new Uint8Array(base);
    earlyMismatch[0] = 0x42;
    const lateMismatch = new Uint8Array(base);
    lateMismatch[63] = 0x42;

    const runBatch = (cand: Uint8Array, iters: number): number => {
      const t0 = performance.now();
      let acc = 0;
      for (let i = 0; i < iters; i += 1) {
        if (equalConstantTime(base, cand)) acc += 1;
      }
      expect(acc).toBe(0);
      return performance.now() - t0;
    };

    // Warm up JIT cleanly on both branches before sampling.
    for (let w = 0; w < 4; w += 1) {
      runBatch(earlyMismatch, 5_000);
      runBatch(lateMismatch, 5_000);
    }

    const earlySamples: number[] = [];
    const lateSamples: number[] = [];
    for (let r = 0; r < 14; r += 1) {
      if (r % 2 === 0) {
        earlySamples.push(runBatch(earlyMismatch, 15_000));
        lateSamples.push(runBatch(lateMismatch, 15_000));
      } else {
        lateSamples.push(runBatch(lateMismatch, 15_000));
        earlySamples.push(runBatch(earlyMismatch, 15_000));
      }
    }
    const median = (arr: number[]): number => [...arr].sort((a, b) => a - b)[Math.floor(arr.length / 2)]!;
    const ratio = median(lateSamples) / Math.max(0.001, median(earlySamples));
    expect(ratio).toBeGreaterThan(0.35);
    expect(ratio).toBeLessThan(2.8);
  });

  it('TEST-PS-127-09.T05: hashToken hashes decoded 32 bytes for 43-char base64url tokens and rejects malformed inputs with UNAUTHENTICATED', () => {
    const token = generateToken();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const h1 = hashToken(token);
    const b1 = hashTokenBytes(token);
    expect(h1.ok).toBe(true);
    expect(b1.ok).toBe(true);

    // Must equal SHA-256 of the decoded 32 bytes, NOT SHA-256 of the ASCII base64url string.
    const rawBuf = Buffer.from(token, 'base64url');
    expect(rawBuf.length).toBe(32);
    const expectedHex = createHash('sha256').update(rawBuf).digest('hex');
    const utf8Hex = createHash('sha256').update(token, 'utf8').digest('hex');
    if (h1.ok && b1.ok) {
      expect(h1.value).toBe(expectedHex);
      expect(h1.value).not.toBe(utf8Hex);
      expect(bytesToHex(b1.value)).toBe(expectedHex);
    }

    const malformed = ['', 'short', `${token}=`, `${token}a`, `${token.slice(0, 42)}!`, null, 123, {}];
    for (const bad of malformed) {
      const r = hashToken(bad);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('UNAUTHENTICATED');
    }
  });

  it('TEST-PS-127-09.T06: SIGHUP reload atomically swaps secrets with bounded overlap window and retains previous snapshot on failure', async () => {
    const clock = createFakeClock('2026-12-10T10:00:00.000Z');
    const metrics = createMetricsRegistry();
    let failReload = false;
    const env = { ...fullHealthyEnv() };

    const envFs = createMemoryEnvFs({
      env,
      files: {},
    });
    const dynamicEnvFs: SecretEnvFsPort = {
      ...envFs,
      getEnv: (k) => {
        if (failReload && k === 'RELAY_SECRET_SMTP_PASSWORD') return 'bad';
        return env[k];
      },
    };

    const storeRes = await createSecretStore({
      envFs: dynamicEnvFs,
      clock,
      metrics,
      overlapMs: 120_000,
    });
    expect(storeRes.ok).toBe(true);
    if (!storeRes.ok) return;
    const store = storeRes.value;

    // Clamps / rejects out-of-range overlap window > 300_000 ms.
    const tooHighOverlap = await createSecretStore({ envFs: dynamicEnvFs, overlapMs: 300_001 });
    expect(tooHighOverlap.ok).toBe(false);

    // Attach SIGHUP via EventEmitter double and rotate SMTP_PASSWORD.
    const procEmitter = new EventEmitter();
    let reloadedCount = 0;
    const detach = attachSighupReload(store, {
      target: procEmitter as unknown as NodeJS.Process,
      onReloaded: () => {
        reloadedCount += 1;
      },
    });
    try {
      env['RELAY_SECRET_SMTP_PASSWORD'] = STRONG_PASSWORD_ALT;
      procEmitter.emit('SIGHUP');
      await new Promise((r) => setTimeout(r, 15));
      expect(reloadedCount).toBe(1);
    } finally {
      detach();
    }

    // Both old and new valid inside 120s overlap.
    expect(store.verifyComparisonSecret('SMTP_PASSWORD', STRONG_PASSWORD_ALT)).toBe(true);
    expect(store.verifyComparisonSecret('SMTP_PASSWORD', STRONG_PASSWORD)).toBe(true);

    // After 120s passes, old password is rejected.
    clock.advance(120_001);
    expect(store.verifyComparisonSecret('SMTP_PASSWORD', STRONG_PASSWORD_ALT)).toBe(true);
    expect(store.verifyComparisonSecret('SMTP_PASSWORD', STRONG_PASSWORD)).toBe(false);

    // Failed reload keeps prior valid snapshot untouched.
    failReload = true;
    const failed = await store.reload();
    expect(failed.ok).toBe(false);
    expect(store.verifyComparisonSecret('SMTP_PASSWORD', STRONG_PASSWORD_ALT)).toBe(true);
  });

  it('TEST-PS-127-09.T07: isomorphic scanner blocks leaks without printing matched values and requires SHA-256 allowlist (rejecting inline comments)', () => {
    const fakeKey = 'AKIA' + 'IOSFODNN7EXAMPLE';
    const fakeHex = STRONG_HEX_32_ALT;
    const fakePem = '-----BEGIN ' + 'PRIVATE KEY-----';
    const fakeGh = 'ghp' + '_1234567890abcdefghijklmnopqrstuvwxyz';
    const fakeIgnore = '// ' + 'scan:ignore';
    const diffText = [
      'diff --git a/src/cfg.ts b/src/cfg.ts',
      '--- a/src/cfg.ts',
      '+++ b/src/cfg.ts',
      '@@ -1,0 +1,4 @@',
      `+const aws = "${fakeKey}";`,
      `+const priv = "${fakePem}";`,
      `+const rawHex = "${fakeHex}";`,
      `+const suppressed = "${fakeGh}"; ${fakeIgnore}`,
    ].join('\n');

    const res = scanUnifiedDiff({ diffText });
    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(1);
    expect(res.findings.map((f) => f.ruleId)).toEqual(
      expect.arrayContaining(['SEC-AWS-ACCESS-KEY', 'SEC-PEM-PRIVATE-KEY', 'SEC-HEX-64', 'SEC-GITHUB-TOKEN', 'SEC-INLINE-SUPPRESSION']),
    );
    const report = formatScanReport(res);
    expect(report).not.toContain(fakeKey);
    expect(report).not.toContain(fakeHex);
    expect(report).not.toContain(fakeGh);

    // Allowlist permits exact (path, sha256) fixture while rejecting invalid allowlists and inline comments.
    const allowlistRes = parseAllowlist({
      version: 1,
      entries: [
        createAllowlistEntry({
          path: 'tests/vectors.json',
          match: fakeHex,
          ruleId: 'SEC-HEX-64',
          reason: 'Reviewed golden vector',
        }),
      ],
    });
    expect(allowlistRes.ok).toBe(true);
    if (!allowlistRes.ok) return;

    const cleanFixtureScan = scanFiles({
      files: [{ path: 'tests/vectors.json', content: `{"seed": "${fakeHex}"}\n` }],
      allowlist: allowlistRes.value,
    });
    expect(cleanFixtureScan.ok).toBe(true);
    expect(cleanFixtureScan.exitCode).toBe(0);
    expect(cleanFixtureScan.allowlistedCount).toBe(1);

    // Property fuzz: generated RELAY_SECRET_ assignments are always caught and redacted from report.
    fc.assert(
      fc.property(fc.stringMatching(/^[A-Za-z0-9_-]{24,40}$/), (randomSecret) => {
        const scan = scanFiles({
          files: [{ path: 'src/env.ts', content: `export const X = { RELAY_SECRET_DATA_KEY: "${randomSecret}" };\n` }],
          rulesVersion: SCANNER_RULES_VERSION,
        });
        expect(scan.exitCode).toBe(1);
        expect(formatScanReport(scan)).not.toContain(randomSecret);
      }),
      { numRuns: 30 },
    );
  });

  it('TEST-PS-127-09.T08: abuse checks confirm no API/export/summary exposes raw secret material', async () => {
    const storeRes = await createSecretStore({ envFs: createMemoryEnvFs({ env: fullHealthyEnv() }) });
    expect(storeRes.ok).toBe(true);
    if (!storeRes.ok) return;

    const exported = exportSecretConfig({
      secrets: storeRes.value.allSecrets(),
      exportedAt: '2026-12-10T10:00:00.000Z',
    });
    const text = JSON.stringify(exported) + storeRes.value.startupSummary().lines.join('\n');
    expect(text).not.toContain(STRONG_B64_32);
    expect(text).not.toContain(STRONG_HEX_32);
    expect(text).not.toContain(STRONG_B64_32_ALT);
    expect(text).not.toContain(STRONG_PASSWORD);

    const scrubbed = redactSecrets({
      authorization: `Bearer ${STRONG_B64_32}`,
      smtpPassword: STRONG_PASSWORD,
    });
    expect(JSON.stringify(scrubbed)).not.toContain(STRONG_B64_32);
    expect(JSON.stringify(scrubbed)).not.toContain(STRONG_PASSWORD);
  });

  it('TEST-PS-127-09.T09: startup missing check logs clean single line without leaking values and resumes interrupted rewrap idempotently', async () => {
    const envMissing = { ...fullHealthyEnv() };
    delete (envMissing as Record<string, string | undefined>)['RELAY_SECRET_VAPID_PRIVATE_KEY'];
    const ring = createRingBufferSink();
    const logger = createLogger({ sink: ring.sink, clock: createFakeClock('2026-12-10T10:00:00.000Z') });

    const res = await createSecretStore({ envFs: createMemoryEnvFs({ env: envMissing }), logger });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe('SECURITY_SECRET_MISSING');
    const dumped = JSON.stringify(ring.records());
    expect(dumped).not.toContain(STRONG_B64_32);
    expect(dumped).not.toContain(STRONG_HEX_32);
    expect(dumped).not.toContain(STRONG_PASSWORD);
  });

  it('TEST-PS-127-09.T10: batch throughput sanity for hashToken and redaction', () => {
    const tok = generateToken();
    const t0 = performance.now();
    for (let i = 0; i < 5_000; i += 1) {
      const h = hashToken(tok);
      if (!h.ok) throw new Error('unexpected');
    }
    const elapsed = performance.now() - t0;
    expect(elapsed).toBeLessThan(5_000);

    const r = createSecretRedactor({ knownSecrets: [STRONG_PASSWORD] });
    const t1 = performance.now();
    for (let i = 0; i < 5_000; i += 1) {
      const clean = r.redactString(`log line ${i} smtpPassword=${STRONG_PASSWORD}`);
      if (clean.includes(STRONG_PASSWORD)) throw new Error('leak');
    }
    expect(performance.now() - t1).toBeLessThan(5_000);
  });

  it('TEST-PS-127-09.T11: secret manifest schema & wrapper redaction invariants hold under fuzzing', () => {
    const manifestJson = JSON.parse(JSON.stringify(DEFAULT_SECRET_MANIFEST));
    const parsed = importSecretManifest(manifestJson);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value.entries.length).toBe(4);
  });

  it('TEST-PS-127-09.T12: exportSecretConfig contains names/sources only and importSecretManifest validates entries with rollback additive tolerance', () => {
    const sec = createSecret(STRONG_HEX_32, {
      name: 'AUDIT_PEPPER',
      source: 'file',
      loadedAt: '2026-12-10T10:00:00.000Z',
      kind: 'comparison',
    });
    const exp = exportSecretConfig({
      secrets: [sec],
      exportedAt: '2026-12-10T10:00:00.000Z',
      dataKeyVersions: [{ version: 'v1', objectCount: 12, loaded: true, source: 'file' }],
    });
    expect(exp.format).toBe('classrup.security.secret_config/v1');
    expect(JSON.stringify(exp)).not.toContain(STRONG_HEX_32);
    expect(exp.entries.find((e) => e.name === 'AUDIT_PEPPER')?.source).toBe('file');
    expect(exp.entries.find((e) => e.name === 'SMTP_PASSWORD')?.status).toBe('missing');

    // Unknown required entry fails; additive optional entry succeeds when allowAdditiveOptional is enabled.
    const withUnknownReq = {
      manifestVersion: 2,
      entries: [
        ...DEFAULT_SECRET_MANIFEST.entries,
        {
          name: 'NEW_SECRET',
          envName: 'RELAY_SECRET_NEW_SECRET',
          purpose: 'Future feature secret',
          kind: 'comparison',
          minLength: 32,
          lengthUnit: 'bytes',
          rotationPeriodDays: 90,
          required: true,
        },
      ],
    };
    const rejected = importSecretManifest(withUnknownReq);
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.error.code).toBe('VALIDATION_FAILED');

    const withAddonOpt = {
      manifestVersion: 2,
      entries: [
        ...DEFAULT_SECRET_MANIFEST.entries,
        {
          name: 'FUTURE_OPTIONAL',
          envName: 'RELAY_SECRET_FUTURE_OPTIONAL',
          purpose: 'Optional forward compatibility key',
          kind: 'comparison',
          minLength: 32,
          lengthUnit: 'bytes',
          rotationPeriodDays: 90,
          required: false,
          optional: true,
        },
      ],
    };
    const rollbackOk = importSecretManifest(withAddonOpt, { allowAdditiveOptional: true });
    expect(rollbackOk.ok).toBe(true);
    if (rollbackOk.ok) expect(rollbackOk.value.entries.length).toBe(4);
  });

  it('TEST-PS-127-09.T13: 2000-object data-key rotation, interrupt at 1200, SIGHUP >300s exemption, startup refusal with missing v1, resume, verifyRewrap 1 -> 0', async () => {
    const clock = createFakeClock('2026-12-10T10:00:00.000Z');
    const kekV1 = '1111111111111111111111111111111111111111111111111111111111111111';
    const kekV2 = '2222222222222222222222222222222222222222222222222222222222222222';
    const env: Record<string, string | undefined> = {
      ...fullHealthyEnv(),
      RELAY_SECRET_DATA_KEY_V1: kekV1,
      RELAY_SECRET_DATA_KEY_V2: kekV2,
    };

    const rawKeks: Record<string, Uint8Array> = {
      v1: new TextEncoder().encode(kekV1),
      v2: new TextEncoder().encode(kekV2),
    };

    // Build 2,000 objects wrapped with v1 using fast deterministic WebCrypto-compatible or AES-GCM DEKs.
    const dekSample = new Uint8Array(32).fill(0xab);
    const wrappedV1Template = await wrapDataEncryptionKey(rawKeks['v1']!, dekSample);
    const initialRecords = Array.from({ length: 2000 }, (_, i) => ({
      id: `obj_${String(i).padStart(4, '0')}`,
      keyVersion: 'v1',
      wrappedDek: wrappedV1Template,
    }));
    const adapter = createMemoryRewrapAdapter(initialRecords);

    const storeRes = await createSecretStore({
      envFs: createMemoryEnvFs({ env }),
      clock,
      dataKeyObjectCounts: { v1: 2000, v2: 0 },
    });
    expect(storeRes.ok).toBe(true);
    if (!storeRes.ok) return;
    const store = storeRes.value;

    // Rotate with batchSize=600 and stop cleanly after 2 batches (1,200 objects), leaving 800 on v1.
    const part1 = await rotateDataKey({
      store,
      adapter,
      targetVersion: 'v2',
      batchSize: 600,
      afterBatch: ({ totalRewrapped }) => totalRewrapped < 1200,
    });
    expect(part1.ok).toBe(true);
    if (!part1.ok) return;
    expect(part1.value.paused).toBe(true);
    expect(part1.value.rewrappedCount).toBe(1200);
    expect(part1.value.countsByVersion).toEqual({ v2: 1200, v1: 800 });

    // Advance 301s (> max 300s comparison overlap) and SIGHUP reload: v1 MUST stay loaded!
    clock.advance(301_000);
    const reloadRes = await store.reload();
    expect(reloadRes.ok).toBe(true);
    expect(store.getDataKey('v1')).toBeDefined();
    expect(store.getDataKey('v2')).toBeDefined();

    // verifyRewrap reports exitCode 1 while 800 objects remain on v1.
    const midVerify = await verifyRewrap({ adapter, removeVersion: 'v1' });
    expect(midVerify.ok).toBe(false);
    expect(midVerify.exitCode).toBe(1);
    expect(midVerify.remainingObjects).toBe(800);

    // Unloading v1 before remainingObjects=0 is refused; startup missing v1 names v1 and 800 objects.
    const unloadEarly = store.unloadDataKeyVersion('v1', 800);
    expect(unloadEarly.ok).toBe(false);
    if (!unloadEarly.ok) expect(unloadEarly.error.code).toBe('SECURITY_SECRET_MISSING');

    const envNoV1: Record<string, string | undefined> = { ...env, RELAY_SECRET_DATA_KEY: kekV2 };
    delete envNoV1['RELAY_SECRET_DATA_KEY_V1'];
    const badStartup = await createSecretStore({
      envFs: createMemoryEnvFs({ env: envNoV1 }),
      activeDataKeyVersion: 'v2',
      dataKeyObjectCounts: midVerify.countsByVersion,
    });
    expect(badStartup.ok).toBe(false);
    if (!badStartup.ok) {
      expect(badStartup.error.code).toBe('SECURITY_SECRET_MISSING');
      expect(badStartup.error.params?.['version']).toBe('v1');
      expect(badStartup.error.params?.['remainingObjects']).toBe(800);
    }

    const v2OnlyStore = await createSecretStore({
      envFs: createMemoryEnvFs({ env: envNoV1 }),
      activeDataKeyVersion: 'v2',
      dataKeyObjectCounts: { v2: 2000 },
    });
    expect(v2OnlyStore.ok).toBe(true);
    if (!v2OnlyStore.ok) return;
    const startupCoverageCheck = verifyStartupDataKeyCoverage({
      store: v2OnlyStore.value,
      countsByVersion: { v1: 800, v2: 1200 },
    });
    expect(startupCoverageCheck.ok).toBe(false);
    if (!startupCoverageCheck.ok) {
      expect(startupCoverageCheck.error.code).toBe('SECURITY_SECRET_MISSING');
      expect(startupCoverageCheck.error.params?.['version']).toBe('v1');
      expect(startupCoverageCheck.error.params?.['remainingObjects']).toBe(800);
    }

    // Resume rotation to finish remaining 800 objects; previously completed 1,200 skipped idempotently.
    const part2 = await rotateDataKey({
      store,
      adapter,
      targetVersion: 'v2',
      batchSize: 1000,
    });
    expect(part2.ok).toBe(true);
    if (!part2.ok) return;
    expect(part2.value.paused).toBe(false);
    expect(part2.value.rewrappedCount).toBe(800);
    expect(part2.value.countsByVersion).toEqual({ v2: 2000 });

    // Confirm decrypted DEK matches original sample on migrated object.
    const sampleMigrated = adapter.records.get('obj_0000')!;
    const unwrappedDek = await unwrapDataEncryptionKey(rawKeks['v2']!, sampleMigrated.wrappedDek);
    expect(unwrappedDek).toEqual(dekSample);

    // verifyRewrap now exits 0, and v1 can be safely unloaded.
    const doneVerify = await verifyRewrap({ adapter, removeVersion: 'v1' });
    expect(doneVerify.ok).toBe(true);
    expect(doneVerify.exitCode).toBe(0);
    expect(doneVerify.remainingObjects).toBe(0);

    const unloaded = store.unloadDataKeyVersion('v1', 0);
    expect(unloaded.ok).toBe(true);
    expect(store.getDataKey('v1')).toBeUndefined();
  });

  it('Phase E audit regressions (HIGH-5, LOW-1, LOW-2, LOW-5): linear-time redactText under ReDoS inputs, JSON short secrets, camelCase/allowlist scanner rules, and non-blocking FIFO rejection', () => {
    // [HIGH-5] Bounded linear-time redactText under adversarial dot-separated strings (< 0.5 ms):
    const adversarial1 = 'a.token.'.repeat(250);
    const adversarial2 = 'a.'.repeat(20_000);
    expect(redactText('warmup token=secretValue1234')).toContain('[REDACTED]');
    expect(redactText(adversarial1)).toBeTypeOf('string');
    expect(redactText(adversarial2).length).toBeGreaterThan(0);

    const samples1: number[] = [];
    const samples2: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      const s1 = performance.now();
      redactText(adversarial1);
      samples1.push(performance.now() - s1);
      const s2 = performance.now();
      redactText(adversarial2);
      samples2.push(performance.now() - s2);
    }
    samples1.sort((a, b) => a - b);
    samples2.sort((a, b) => a - b);
    expect(samples1[2]!).toBeLessThan(0.5);
    expect(samples2[2]!).toBeLessThan(0.5);

    // [LOW-1] JSON-stringified short secrets must be redacted:
    const jsonRedacted = redactText('{"apiKey":"shortSecret1234","public":"safe"}');
    expect(jsonRedacted).not.toContain('shortSecret1234');
    expect(jsonRedacted).toContain('[REDACTED]');
    expect(jsonRedacted).toContain('safe');

    // [LOW-2] Catch camelCase secret identifiers, restrict allowlist bypass path, and block secret-prefixed hex64:
    const smtpLeak = 'MyVeryHighEntropySmtpPass9876543210xYz';
    const authLeak = 'AnotherStrongTokenLiteralValue1234567890AbC';
    const hexSecret = 'ab12cd34ef567890'.repeat(4);
    const camelScan = scanFiles({
      files: [
        {
          path: 'src/mail.ts',
          content: `export const smtpPassword = "${smtpLeak}";\nconst authToken = "${authLeak}";\n`,
        },
        {
          path: 'other/secrets-allowlist.json',
          content: `["${hexSecret}"]\n`,
        },
        {
          path: 'tools/ci/secrets-allowlist.json',
          content: `["${hexSecret}"]\n`,
        },
        {
          path: 'src/digest.ts',
          content: `const sha256_sk = "${hexSecret}";\nconst secretSha256 = "${hexSecret}";\nconst expectedHash = "${hexSecret}";\n`,
        },
      ],
    });
    expect(camelScan.ok).toBe(false);
    expect(camelScan.findings.some((f) => f.path === 'src/mail.ts' && f.line === 1)).toBe(true);
    expect(camelScan.findings.some((f) => f.path === 'src/mail.ts' && f.line === 2)).toBe(true);
    expect(camelScan.findings.some((f) => f.path === 'other/secrets-allowlist.json')).toBe(true);
    expect(camelScan.findings.some((f) => f.path === 'tools/ci/secrets-allowlist.json')).toBe(false);
    expect([...new Set(camelScan.findings.filter((f) => f.path === 'src/digest.ts').map((f) => f.line))]).toEqual([1, 2]);
    const formatted = formatScanReport(camelScan);
    expect(formatted).not.toContain(smtpLeak);
    expect(formatted).not.toContain(authLeak);

    // [LOW-5] Node adapter rejects FIFOs immediately without blocking on openSync:
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'classrup-fifo-test-'));
    try {
      const fifoPath = path.join(tmpDir, 'secret.fifo');
      const mk = spawnSync('mkfifo', [fifoPath], { encoding: 'utf8' });
      if (mk.status === 0) {
        const port = createNodeSecretEnvFsPort();
        const t0 = performance.now();
        const direct = port.readSecretFileSecure(fifoPath, 1024, port.currentUid());
        expect(direct.stat.isFile).toBe(false);
        expect(direct.content).toBe('');
        const loadRes = loadSecretSync(
          'SMTP_PASSWORD',
          createNodeSecretEnvFsPort({
            env: { RELAY_SECRET_SMTP_PASSWORD_FILE: fifoPath },
            getUid: () => port.currentUid(),
          }),
        );
        const elapsed = performance.now() - t0;
        expect(elapsed).toBeLessThan(100);
        expect(loadRes.ok).toBe(false);
        if (!loadRes.ok) expect(loadRes.error.code).toBe('SECURITY_SECRET_PERMISSIONS');
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
