import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));

export async function buildBlindMatchDevice(outputDirectory) {
  const output = await build({
    entryPoints: [resolve(root, 'tests/qualification/blindmatch-device-page.ts')],
    platform: 'browser', target: 'es2022', format: 'esm', bundle: true, write: false,
  });
  const script = output.outputFiles[0].contents;
  const digest = createHash('sha256').update(script).digest('hex');
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).trim();
  const source = commit + (dirty ? ' (working tree modified)' : '');

  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'none'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{font:1rem/1.5 system-ui,sans-serif;max-width:48rem;margin:auto;padding:1rem}button{font:inherit;padding:.5rem 1rem}pre{white-space:pre-wrap;overflow-wrap:anywhere}</style>
<title>BlindMatch device qualification</title></head><body><main>
<h1>BlindMatch device qualification</h1>
<p>This test creates an isolated encrypted vault with 128 synthetic signed listings.
It checks the first match, five warm matches, cancellation during verification and an explicit retry.
Keep this tab visible until the run finishes.</p>
<button id="run" type="button" disabled>Run qualification</button>
<p id="status" role="status">Loading qualification fixture.</p>
<pre id="result" data-source="${source}" data-sha256="${digest}"></pre>
</main><script type="module" src="./device.js"></script></body></html>`;
  await mkdir(outputDirectory, { recursive: true });
  await writeFile(resolve(outputDirectory, 'device.js'), script);
  await writeFile(resolve(outputDirectory, 'index.html'), html);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const directory = resolve(root, '.classrup/qualification/blindmatch');
  await buildBlindMatchDevice(directory);
  console.log(`Built the synthetic qualification page in ${directory}`);
}
