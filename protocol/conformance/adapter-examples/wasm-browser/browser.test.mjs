/**
 * Browser-engine checks for the compiled `classrupted-wasm` module that the `cr-conformance`
 * adapter cannot express: CSP behaviour (IR-009) and the strict `did:key` vectors (IR-010).
 *
 * Environment: see `host.mjs`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { appCsp, openBrowserSdk, repoRoot } from './host.mjs';

test('instantiates under the app CSP plus wasm-unsafe-eval', async (t) => {
  const host = await openBrowserSdk({ csp: appCsp({ wasm: true }) });
  t.after(() => host.close());
  const info = await host.page.evaluate(() => globalThis.crSdk.sdkInfo());
  assert.equal(info.ok, true);
});

test('IR-009: the app CSP without wasm-unsafe-eval blocks the module', async () => {
  await assert.rejects(openBrowserSdk({ csp: appCsp({ wasm: false }) }), /wasm did not instantiate: CompileError/);
});

test('strict did:key vectors give the same verdicts in the browser', async (t) => {
  const { cases } = JSON.parse(
    readFileSync(resolve(repoRoot, 'protocol/test-vectors/crypto/did-key-strict.json'), 'utf8'),
  );
  assert.equal(cases.length, 59);
  const host = await openBrowserSdk({ csp: appCsp({ wasm: true }) });
  t.after(() => host.close());
  const verdicts = await host.page.evaluate(
    (dids) =>
      dids.map((did) => {
        const res = globalThis.crSdk.didKeyDecodeStrict(did);
        return res.ok ? { accept: true, pk: res.value.publicKeyHex } : { accept: false, code: res.error.code };
      }),
    cases.map((c) => c.did),
  );
  cases.forEach((c, i) => {
    const want =
      c.expect_strict === 'accept'
        ? { accept: true, pk: c.pk_hex }
        : { accept: false, code: 'FEDERATION_DID_UNSUPPORTED' };
    assert.deepEqual(verdicts[i], want, c.id);
  });
});
