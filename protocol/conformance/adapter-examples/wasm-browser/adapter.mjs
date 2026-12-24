#!/usr/bin/env node
/**
 * ClassRupted conformance adapter (ADAPTER-PROTOCOL.md v1) that answers every case inside a real
 * browser engine, running `classrupted-wasm` under the PWA's CSP plus `'wasm-unsafe-eval'`.
 *
 * Environment: see `host.mjs`.
 */
import { createInterface } from 'node:readline';
import { appCsp, openBrowserSdk } from './host.mjs';

const host = await openBrowserSdk({ csp: appCsp({ wasm: true }) });
process.stderr.write(`browser: ${host.name} ${host.version}\n`);

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
try {
  // One request at a time, so responses keep request order.
  for await (const line of rl) {
    if (!line.trim()) continue;
    process.stdout.write((await host.page.evaluate((text) => globalThis.crHandleLine(text), line)) + '\n');
  }
} finally {
  await host.close();
}
