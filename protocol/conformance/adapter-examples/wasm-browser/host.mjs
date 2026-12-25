/**
 * Serves the `wasm-bindgen --target web` output of `classrupted-wasm` on 127.0.0.1 with a chosen
 * Content-Security-Policy and opens it in a real browser engine.
 *
 * Environment:
 *   WASM_WEB_DIR — output of `wasm-bindgen --target web` (required)
 *   CR_BROWSER   — chromium (default) | firefox | webkit
 *   CLASSRUP_CHROMIUM_EXECUTABLE — optional Chromium binary, as in playwright.config.ts
 */
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as playwright from '@playwright/test';

const here = dirname(fileURLToPath(import.meta.url));
export const repoRoot = resolve(here, '../../../..');

/** The PWA's own policy, with or without `'wasm-unsafe-eval'` in `script-src` (IR-009). */
export function appCsp({ wasm }) {
  const html = readFileSync(resolve(repoRoot, 'apps/pwa/index.html'), 'utf8');
  const match = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html);
  if (!match) throw new Error('apps/pwa/index.html has no Content-Security-Policy');
  const strict = match[1].replace(" 'wasm-unsafe-eval'", '');
  return wasm ? strict.replace("script-src 'self'", "script-src 'self' 'wasm-unsafe-eval'") : strict;
}

async function serve(csp, pkgDir) {
  // Fixed route table: the request path never reaches the file system.
  const routes = new Map([
    ['/', ['text/html', '<!doctype html><meta charset="utf-8"><script type="module" src="./page.mjs"></script>']],
    ['/page.mjs', ['text/javascript', readFileSync(resolve(here, 'page.mjs'))]],
    ['/js/index.mjs', ['text/javascript', readFileSync(resolve(repoRoot, 'sdk/rust/wasm/js/index.mjs'))]],
    ['/common/handle.mjs', ['text/javascript', readFileSync(resolve(here, '../wasm-common/handle.mjs'))]],
    ['/pkg/classrupted_wasm.js', ['text/javascript', readFileSync(resolve(pkgDir, 'classrupted_wasm.js'))]],
    ['/pkg/classrupted_wasm_bg.wasm', ['application/wasm', readFileSync(resolve(pkgDir, 'classrupted_wasm_bg.wasm'))]],
  ]);
  const server = createServer((req, res) => {
    const route = routes.get(req.url);
    if (!route) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'content-type': route[0], 'content-security-policy': csp });
    res.end(route[1]);
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return server;
}

export async function openBrowserSdk({ csp }) {
  if (!process.env.WASM_WEB_DIR) {
    throw new Error('WASM_WEB_DIR must be set to the directory containing wasm-bindgen --target web output.');
  }
  const name = process.env.CR_BROWSER || 'chromium';
  if (!['chromium', 'firefox', 'webkit'].includes(name)) throw new Error(`unknown CR_BROWSER: ${name}`);
  const server = await serve(csp, resolve(process.env.WASM_WEB_DIR));
  let browser;
  const close = async () => {
    await browser?.close();
    server.closeAllConnections();
    server.close();
  };
  try {
    const executablePath = name === 'chromium' ? process.env.CLASSRUP_CHROMIUM_EXECUTABLE : undefined;
    browser = await playwright[name].launch(executablePath ? { executablePath } : {});
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    // A DOM attribute, not waitForFunction: polling a predicate can itself need eval under this CSP.
    const root = await page.waitForSelector('html[data-cr-ready]', { state: 'attached', timeout: 30000 });
    const ready = await root.getAttribute('data-cr-ready');
    if (ready !== 'ok') throw new Error(`wasm did not instantiate: ${ready}`);
    return { page, name, version: browser.version(), close };
  } catch (err) {
    await close();
    throw err;
  }
}
