#!/usr/bin/env node
import { promises as fs, constants } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createProbe } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';

export const DEFAULTS = Object.freeze({ schemaVersion: 1, host: '127.0.0.1', port: 4173, base: '/' });
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CONFIG = '.classrup/local.json';
const COMMANDS = ['setup', 'configure', 'doctor', 'dev', 'build', 'preview', 'record', 'listing', 'search'];
// Help lives in this one file so --help and --version work with nothing else installed.
const HELP = `ClassRup local tools: set up, check, build and run the ClassRup browser app, and
inspect signed public listing files. No account, server or relay is needed.

Quick start (run these in the project folder):
  corepack pnpm install --frozen-lockfile   install the exact packages the project pins
  corepack pnpm run setup                   save local settings (safe to repeat)
  corepack pnpm run doctor                  check that everything is ready
  corepack pnpm dev                         build and start the app, then open the address it prints

Commands:
  setup       Create .classrup/local.json (host, port, base path). Never overwrites it.
  configure   Change host, port or base path in the existing settings.
  doctor      Check Node, pnpm, installed packages, settings and the port.
  dev         Build, then serve the app on this computer. Stop with Ctrl+C.
  build       Build the public files into dist/ for HTTPS hosting.
  preview     Serve an existing dist/ build on this computer. Stop with Ctrl+C.
  record      Verify one signed listing or withdrawal file.
  listing     List or show listings found in signed public files.
  search      Search listings found in signed public files.
  --version   Show the checkout version.
Run "node tools/cli/classrup.mjs COMMAND --help" for the options of one command.

Usage:
  pnpm run setup [--host HOST] [--port PORT] [--base /path/] [--non-interactive]
  pnpm run configure [--host HOST] [--port PORT] [--base /path/]
  pnpm run doctor | pnpm dev | pnpm build | pnpm preview
  node tools/cli/classrup.mjs --version [--json]
  node tools/cli/classrup.mjs record verify --file FILE [--json]
  node tools/cli/classrup.mjs listing list --file FILE [--file FILE ...] [--limit N] [--offset N] [--snapshot HASH] [--include-unavailable] [--json]
  node tools/cli/classrup.mjs listing show --file FILE [--file FILE ...] --owner DID --id UUID [--json]
  node tools/cli/classrup.mjs search --file FILE [--file FILE ...] [--query TEXT] [--region CELL] [--category UUID] [--kind KIND] [--condition CONDITION]
       [--currency CODE] [--min-price MINOR_UNITS] [--max-price MINOR_UNITS] [--barter-only] [--include-unavailable] [--limit N] [--offset N] [--snapshot HASH] [--json]
  node tools/cli/classrup.mjs COMMAND --help

Good to know:
  Setup preserves existing settings. Defaults: localhost, port 4173, base /.
  Other devices on your network can connect only if you choose --host 0.0.0.0 or ::.
  Browsers allow the app's encryption only on localhost or over HTTPS.
  No relay, server account, secret or browser key is created. Install packages
  explicitly: corepack pnpm install --frozen-lockfile.
  Version reports the tracked unreleased checkout version without setup or installed
  packages. It does not identify a released or standalone executable.
  Record verification accepts signed listing/withdrawal files up to 1 MiB, without
  setup, private keys, persistence or network requests. Chain history and revocation
  are unchecked.
  Listing/search uses at most 128 explicit public files and 16 MiB total, without
  private keys, browser storage or persistent writes. Each file must pass current
  expiry checks. Conflicting selected histories fail; unseen revisions, chain and
  revocation remain unchecked. Page size: 1-100 (default 20); offset: 0-128.
  'pnpm setup' and 'pnpm doctor' are pnpm built-ins; use 'pnpm run setup' and 'pnpm run doctor'.
  Stuck? Run the command again with CLASSRUP_DEBUG=1 to add one line with the technical cause.
  It never prints secrets, and your checkout and home folders are shortened.

Exit codes:
  setup, configure, doctor, dev, build, preview: 0 success, 1 a problem (the message says how to fix it).
  record, listing, search: 0 success (an empty list or search is success), 2 invalid input or rejected
  file, 3 file unreadable or tools unavailable, 4 listing show found no match.`;
const FILE_INPUT = `Each --file is one signed public file of at most 1 MiB. Nothing is written, no network is used,
and no private key is needed. Chain history and revocation are not checked.`;
const TOPICS = {
  setup: `Usage: corepack pnpm run setup [--host HOST] [--port PORT] [--base /path/] [--non-interactive]

Create .classrup/local.json with your local settings. Safe to repeat: setup preserves an
existing file and never overwrites it. No account, relay, secret or browser key is created,
and browser vault data is untouched.
  --host HOST        localhost, 127.0.0.1 or ::1 (this computer only; default 127.0.0.1),
                     or 0.0.0.0 or :: (other devices on your network can connect)
  --port PORT        whole number from 1 to 65535 (default 4173)
  --base /path/      where the app is served: / or a path such as /classrup/ (default /)
  --non-interactive  accepted for scripts; setup never asks questions
Example: corepack pnpm run setup --port 4180
To change settings later: corepack pnpm run configure --port 4181`,
  configure: `Usage: corepack pnpm run configure [--host HOST] [--port PORT] [--base /path/]

Change settings in the existing .classrup/local.json. Run setup first. Only the options you
give are changed; the file is replaced in one step and the settings hold no secrets.
Without options, nothing changes and the current settings are shown.
Example: corepack pnpm run configure --port 4181
Then run: corepack pnpm run doctor`,
  doctor: `Usage: corepack pnpm run doctor

Check that this computer is ready: supported Node version, the pinned pnpm, installed
packages, valid settings, a writable folder, and a free port. It changes nothing.
The first problem found is shown with the command that fixes it.
If the port is taken, stop the other program or pick another: corepack pnpm run configure --port 4181`,
  dev: `Usage: corepack pnpm dev

Build the app once, then serve it on this computer at the address printed (default
http://127.0.0.1:4173/). Open that address in your browser. Stop with Ctrl+C.
Restart it after changing source files; it builds only at startup.
For trying the app locally, not for public hosting. Change the port with: corepack pnpm run configure --port 4181`,
  build: `Usage: corepack pnpm build

Build the public app files into dist/. They contain no keys or vault data. Publish dist/ to
a static host that uses HTTPS: browser encryption and offline use need a secure address.
To try the build locally first: corepack pnpm preview`,
  preview: `Usage: corepack pnpm preview

Serve the existing dist/ build on this computer. Run corepack pnpm build first. Stop with
Ctrl+C. For trying the build locally, not for public hosting.`,
  record: `Usage: node tools/cli/classrup.mjs record verify --file FILE [--json]

Check one signed listing or withdrawal file. ${FILE_INPUT}
It checks the content hash, signature, author, payload and listing expiry; it does not
prove who owns the listing now.
  --json   print one JSON object instead of text
Exit codes: 0 verified, 2 invalid input or rejected file, 3 file unreadable or tools unavailable.
Example: node tools/cli/classrup.mjs record verify --file listing.json`,
  listing: `Usage: node tools/cli/classrup.mjs listing list --file FILE [--file FILE ...] [--limit N] [--offset N] [--snapshot HASH] [--include-unavailable] [--json]
       node tools/cli/classrup.mjs listing show --file FILE [--file FILE ...] --owner DID --id UUID [--json]

List listings found in the files you name (at most 128 files, 16 MiB total). ${FILE_INPUT}
  --limit N / --offset N   page size 1-100 (default 20) and start position 0-128
  --snapshot HASH          continue a previous page; copy source.snapshot from its --json result
  --owner DID --id UUID    which listing to show; copy both from a --json list result
Exit codes: 0 success (an empty list is success), 2 invalid input, 3 unreadable or unavailable, 4 show found no match.
Example: node tools/cli/classrup.mjs listing list --file bicycle.json --file boots.json`,
  search: `Usage: node tools/cli/classrup.mjs search --file FILE [--file FILE ...] [--query TEXT] [--region CELL] [--category UUID] [--kind KIND] [--condition CONDITION]
       [--currency CODE] [--min-price MINOR_UNITS] [--max-price MINOR_UNITS] [--barter-only] [--include-unavailable] [--limit N] [--offset N] [--snapshot HASH] [--json]

Search listings found in the files you name (at most 128 files, 16 MiB total). ${FILE_INPUT}
  --query TEXT      words to find in title, description or tags (up to 120 characters)
  --kind KIND       sell, wanted or giveaway
  --condition       new, like_new, good, fair, poor or for_parts
  --min-price/--max-price  smallest currency unit (for example cents); need --currency
Exit codes: 0 success (no match is success), 2 invalid input, 3 unreadable or unavailable.
Example: node tools/cli/classrup.mjs search --file bicycle.json --query winter --json`,
};
/** Global help, or the focused help of one command. */
export function helpText(topic) {
  return Object.hasOwn(TOPICS, topic ?? '') ? TOPICS[topic] : HELP;
}

export function assertRuntime(version = process.versions.node) {
  const parts = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!parts || +parts[1] < 22 || (+parts[1] === 22 && +parts[2] < 18)) {
    throw new Error(`Node ${version} is unsupported. ClassRup needs Node 22.18.0 or newer. Install it from https://nodejs.org, then check with: node --version`);
  }
}
export function assertPackageManager(agent = process.env.npm_config_user_agent) {
  if (agent && !/^pnpm\/10\.28\.0(?:\s|$)/.test(agent)) {
    // Echo only a recognised tool name and version; the agent string is otherwise untrusted.
    const found = /^(pnpm|npm|yarn|bun)\/(\d+(?:\.\d+){0,2})(?:\s|$)/.exec(agent);
    const used = found ? `${found[1]} ${found[2]}` : 'another package manager';
    throw new Error(`This project needs the pinned pnpm 10.28.0, but it was started with ${used}. Run it through Corepack instead: corepack pnpm run setup (or corepack pnpm run doctor, corepack pnpm dev).`);
  }
}
// Characters a terminal can act on or that hide text: DEL and the C1 controls (U+009B is a one-character CSI),
// format characters such as the bidirectional overrides, and the line and paragraph separators.
const UNSAFE = /[\u007f-\u009f\p{Cf}\p{Zl}\p{Zp}]/gu;
const escapeUnsafe = text => text.replace(UNSAFE, character => {
  const code = character.codePointAt(0);
  return code > 0xffff ? `\\u{${code.toString(16)}}` : `\\u${code.toString(16).padStart(4, '0')}`;
});
// Mistyped input is quoted with JSON escaping (which covers the C0 controls) plus the escapes above.
const quote = value => escapeUnsafe(JSON.stringify(String(value).slice(0, 40)));
// Text from the file system or the environment: any control or hidden character becomes "?" (newline and tab stay).
const plainText = text => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\p{Cf}\p{Zl}\p{Zp}]/gu, '?');
const OPTION_EXAMPLES = { '--host': '--host 127.0.0.1', '--port': '--port 4180', '--base': '--base /classrup/' };
export function parseOptions(args) {
  const options = {};
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (key === '--non-interactive') continue;
    if (!key.startsWith('--')) throw new Error(`Unexpected argument ${quote(key)}. Setup and configure take options only, for example --port 4180. See --help.`);
    if (!Object.hasOwn(OPTION_EXAMPLES, key)) throw new Error(`Unknown option ${quote(key)}. Valid options: --host, --port, --base, --non-interactive.`);
    const value = args[i + 1];
    if (!value || value.startsWith('--')) throw new Error(`${key} needs a value, for example ${OPTION_EXAMPLES[key]}.`);
    if (Object.hasOwn(options, key.slice(2))) throw new Error(`Duplicate option: ${key}. Give each option once.`);
    i++;
    if (key === '--port' && !/^\d+$/.test(value)) throw new Error('Port must be a whole number from 1 to 65535, for example --port 4180.');
    options[key.slice(2)] = key === '--port' ? Number(value) : value;
  }
  return options;
}
export function validateConfig(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config) || Object.keys(config).sort().join(',') !== 'base,host,port,schemaVersion') throw new Error('Invalid configuration keys. Expected schemaVersion, host, port, base.');
  if (config.schemaVersion !== 1) throw new Error('Unsupported configuration version.');
  if (!['localhost', '127.0.0.1', '::1', '0.0.0.0', '::'].includes(config.host)) throw new Error('Host must be one of localhost, 127.0.0.1 or ::1 (this computer only), or 0.0.0.0 or :: (other devices on your network can connect).');
  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) throw new Error('Port must be a whole number from 1 to 65535.');
  if (typeof config.base !== 'string' || !/^\/(?:[A-Za-z0-9_-]+\/)*$/.test(config.base)) throw new Error('Base path must be / or start and end with / and use only letters, digits, - and _, for example /classrup/.');
  return config;
}
export async function readConfig(root = ROOT) {
  const target = path.join(root, CONFIG);
  let content;
  try {
    if (!(await fs.lstat(path.dirname(target))).isDirectory()) throw new Error('Configuration directory must be a real directory.');
    const stat = await fs.lstat(target);
    if (!stat.isFile() || stat.size > 4096) throw new Error('Configuration must be a regular file smaller than 4 KB.');
    content = await fs.readFile(target, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('Missing local configuration. Run corepack pnpm run setup.');
    throw error;
  }
  let parsed;
  try { parsed = JSON.parse(content); }
  catch { throw new Error(`Invalid ${CONFIG}: malformed JSON (contents omitted). Fix the file, or delete it and run corepack pnpm run setup to start again.`); }
  try { return validateConfig(parsed); }
  catch (error) { throw new Error(`Invalid ${CONFIG}: ${error.message} Fix the file, or delete it and run corepack pnpm run setup to start again.`); }
}
export async function setup(root = ROOT, options = {}) {
  const desired = validateConfig({ ...DEFAULTS, ...options });
  const directory = path.join(root, '.classrup');
  await fs.mkdir(directory, { recursive: true });
  if (!(await fs.lstat(directory)).isDirectory()) throw new Error('Configuration directory must not be a symlink.');
  const target = path.join(root, CONFIG);
  try {
    await fs.lstat(target);
    const current = await readConfig(root);
    for (const key of Object.keys(options)) {
      if (current[key] !== desired[key]) throw new Error(`Existing ${key} is ${current[key]}, but ${desired[key]} was requested. Setup preserves existing settings. To change it, run: corepack pnpm run configure --${key} ${desired[key]}`);
    }
    return { created: false, config: current };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  // A complete temporary file is linked atomically; concurrent setup cannot overwrite.
  const temporary = path.join(directory, `.setup-${randomUUID()}.tmp`);
  try {
    const handle = await fs.open(temporary, 'wx', 0o600);
    try { await handle.writeFile(`${JSON.stringify(desired, null, 2)}\n`); await handle.sync(); }
    finally { await handle.close(); }
    try { await fs.link(temporary, target); }
    catch (error) { if (error.code !== 'EEXIST') throw error; return setup(root, options); }
  } finally { await fs.rm(temporary, { force: true }); }
  return { created: true, config: desired };
}
export async function configure(root = ROOT, options = {}) {
  const directory = path.join(root, '.classrup');
  const entry = await fs.lstat(directory).catch(error => {
    if (error.code === 'ENOENT') throw new Error('Missing local configuration. Run corepack pnpm run setup.');
    throw error;
  });
  if (!entry.isDirectory()) throw new Error('Configuration directory must not be a symlink.');
  const lock = path.join(directory, '.configure.lock');
  const handle = await fs.open(lock, 'wx', 0o600).catch(error => {
    if (error.code === 'EEXIST') throw new Error('Configuration update is already in progress. If an earlier process was interrupted, remove .classrup/.configure.lock and retry.');
    throw error;
  });
  const temporary = path.join(directory, `.configure-${randomUUID()}.tmp`);
  try {
    const config = validateConfig({ ...await readConfig(root), ...options });
    const writer = await fs.open(temporary, 'wx', 0o600);
    try { await writer.writeFile(`${JSON.stringify(config, null, 2)}\n`); await writer.sync(); }
    finally { await writer.close(); }
    await fs.rename(temporary, path.join(root, CONFIG));
    return config;
  } finally {
    await handle.close();
    await fs.rm(temporary, { force: true });
    await fs.rm(lock, { force: true });
  }
}
/** Plain-language port guidance. The suggested command always names a different port. */
export function portProblem({ host, port, code } = {}) {
  const where = port ? `Port ${port}${host ? ` on ${host}` : ''}` : 'The port ClassRup wants';
  const other = Number(port) === 4181 ? 4182 : 4181;
  const choose = `choose another port: corepack pnpm run configure --port ${other}`;
  if (code === 'EACCES') return `${where} needs permissions this account does not have. Ports below 1024 are usually reserved; ${choose}`;
  // EAFNOSUPPORT: the computer has no support for this kind of address (for example IPv6 turned off).
  if (code === 'EADDRNOTAVAIL' || code === 'EAFNOSUPPORT') return `${host ? `This computer has no address ${host}` : 'The configured host is not available on this computer'}. Use 127.0.0.1 (this computer only): corepack pnpm run configure --host 127.0.0.1`;
  if (code === 'EADDRINUSE' || code === undefined) return `${where} is already in use by another program. Stop the conflicting service (it may be another ClassRup window), or ${choose}`;
  return `${where} cannot be used. Try another port: corepack pnpm run configure --port ${other}`;
}
export async function checkPort({ host, port }) {
  const server = createProbe();
  await new Promise((resolve, reject) => {
    server.once('error', error => reject(new Error(portProblem({ host, port, code: error.code }), { cause: error })));
    server.listen({ host, port, exclusive: true }, resolve);
  });
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}
export async function doctor(root = ROOT) {
  assertRuntime(); assertPackageManager();
  const config = await readConfig(root);
  await fs.access(path.join(root, '.classrup'), constants.W_OK);
  await fs.access(root, constants.W_OK);
  const manifest = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  if (manifest.packageManager !== 'pnpm@10.28.0') throw new Error('package.json must pin pnpm@10.28.0 in its packageManager field. Restore package.json from Git.');
  await fs.access(path.join(root, 'pnpm-lock.yaml')).catch(() => { throw new Error('Missing pnpm-lock.yaml. Restore it from Git (git checkout -- pnpm-lock.yaml) before installing.'); });
  const packageRoots = [root];
  for (const folder of ['packages', 'apps']) {
    const entries = await fs.readdir(path.join(root, folder), { withFileTypes: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
    packageRoots.push(...entries.filter(entry => entry.isDirectory()).map(entry => path.join(root, folder, entry.name)));
  }
  for (const packageRoot of packageRoots) {
    let local;
    try { local = JSON.parse(await fs.readFile(path.join(packageRoot, 'package.json'), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    for (const [name, expected] of Object.entries({ ...local.dependencies, ...local.devDependencies })) {
      let installed;
      try { installed = JSON.parse(await fs.readFile(path.join(packageRoot, 'node_modules', name, 'package.json'), 'utf8')); }
      catch { throw new Error(`Packages are not installed (missing ${name} for ${local.name}). Run: corepack pnpm install --frozen-lockfile`); }
      if (/^\d+\.\d+\.\d+$/.test(expected) && installed.version !== expected) throw new Error(`Package ${name} is version ${installed.version} but ${expected} is required. Reinstall with: corepack pnpm install --frozen-lockfile`);
    }
  }
  await fs.access(path.join(root, 'apps/pwa/src/main.ts')).catch(() => { throw new Error('The app source apps/pwa/src/main.ts is missing. Restore it from Git (git status shows what changed).'); });
  await checkPort(config);
  return config;
}
async function assertSafePublicAssets(directory, optional = false) {
  let stat;
  try { stat = await fs.lstat(directory); }
  catch (error) { if (optional && error.code === 'ENOENT') return; throw error; }
  if (stat.isSymbolicLink()) throw new Error('Public build assets must not contain symbolic links.');
  if (!stat.isDirectory()) throw new Error('Public build assets must be regular files in real directories.');
  for (const name of await fs.readdir(directory)) {
    const asset = path.join(directory, name);
    const entry = await fs.lstat(asset);
    if (entry.isSymbolicLink()) throw new Error('Public build assets must not contain symbolic links.');
    if (entry.isDirectory()) await assertSafePublicAssets(asset);
    else if (!entry.isFile()) throw new Error('Public build assets must contain only regular files.');
  }
}
export async function build(root = ROOT) {
  const config = await readConfig(root);
  let bundle;
  try { ({ build: bundle } = await import('esbuild')); }
  catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND') throw new Error('The build tool (esbuild) is not installed. Run: corepack pnpm install --frozen-lockfile');
    throw error;
  }
  const source = path.join(root, 'apps/pwa');
  const output = path.join(root, 'dist');
  const staging = path.join(root, `.classrup/build-${randomUUID()}`);
  await assertSafePublicAssets(path.join(source, 'public'), true);
  await fs.mkdir(staging, { recursive: true });
  try {
    const html = await fs.readFile(path.join(source, 'index.html'), 'utf8');
    const shared = { outdir: staging, bundle: true, format: 'esm', platform: 'browser', target: ['es2022'], minify: true, sourcemap: false, write: true };
    // CTR-OBS-001 OBS-5: the app is code split. The matching worker stays one self-contained file.
    await bundle({ ...shared, entryPoints: { app: path.join(source, 'src/main.ts') }, splitting: true, chunkNames: 'chunks/[name]-[hash]' });
    await bundle({ ...shared, entryPoints: { 'matching-worker': path.join(source, 'src/matching-worker.ts') } });
    const chunks = (await fs.readdir(path.join(staging, 'chunks')).catch(error => { if (error.code === 'ENOENT') return []; throw error; })).sort();
    await fs.cp(path.join(source, 'public'), staging, { recursive: true }).catch(error => { if (error.code !== 'ENOENT') throw error; });
    // A source may change during copying: check the staged tree before reading or rewriting sw.js.
    await assertSafePublicAssets(staging);
    await fs.writeFile(path.join(staging, 'index.html'), html);
    const workerPath = path.join(staging, 'sw.js');
    let worker;
    try { worker = await fs.readFile(workerPath, 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (worker !== undefined) {
      worker = worker.replace('/*__CHUNKS__*/', chunks.map(name => JSON.stringify(`./chunks/${name}`)).join(', '));
      const hash = createHash('sha256');
      hash.update(worker);
      for (const asset of ['index.html', 'app.js', 'matching-worker.js', 'styles.css', 'manifest.webmanifest', 'icon.svg']) {
        hash.update(asset); hash.update(await fs.readFile(path.join(staging, asset)));
      }
      await fs.writeFile(workerPath, worker.replaceAll('__BUILD_ID__', hash.digest('hex')));
    }
    // Output contains generated public assets only. Never touch browser/user vaults.
    const previous = path.join(root, `.classrup/previous-build-${randomUUID()}`);
    let hadPrevious = false;
    try {
      const stat = await fs.lstat(output);
      if (!stat.isDirectory()) throw new Error('Build output dist must be a directory, not a symlink or file.');
      await fs.rename(output, previous);
      hadPrevious = true;
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    try { await fs.rename(staging, output); }
    catch (error) { if (hadPrevious) await fs.rename(previous, output); throw error; }
    if (hadPrevious) await fs.rm(previous, { recursive: true, force: true });
  } finally { await fs.rm(staging, { recursive: true, force: true }); }
  return { output, config };
}
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
export async function serve(root = ROOT) {
  const config = await readConfig(root);
  const output = await fs.realpath(path.join(root, 'dist')).catch(() => { throw new Error('No production build yet. Run: corepack pnpm build'); });
  await fs.access(path.join(output, 'index.html'));
  const server = createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; worker-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    if (!['GET', 'HEAD'].includes(req.method)) { res.writeHead(405, { Allow: 'GET, HEAD' }); res.end(); return; }
    try {
      const raw = (req.url ?? '/').split('?')[0];
      const pathname = decodeURIComponent(raw);
      if (!pathname.startsWith(config.base) || pathname.includes('\\') || pathname.includes('\0')) { res.writeHead(404); res.end(); return; }
      const relative = pathname.slice(config.base.length) || 'index.html';
      if (relative.split('/').some(segment => segment === '..' || segment.startsWith('.'))) { res.writeHead(404); res.end(); return; }
      const file = await fs.realpath(path.join(output, relative));
      if (!file.startsWith(output + path.sep) || !(await fs.stat(file)).isFile()) { res.writeHead(404); res.end(); return; }
      const data = await fs.readFile(file);
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream', 'Content-Length': data.length });
      res.end(req.method === 'HEAD' ? undefined : data);
    } catch (error) { res.writeHead(error instanceof URIError ? 400 : 404); res.end(); }
  });
  await new Promise((resolve, reject) => {
    server.once('error', error => reject(new Error(portProblem({ host: config.host, port: config.port, code: error.code }), { cause: error })));
    server.listen({ host: config.host, port: config.port, exclusive: true }, resolve);
  });
  return { server, config };
}
async function printVersion(args) {
  const json = args.includes('--json');
  const fail = (code, exitCode, message) => {
    if (json) console.log(JSON.stringify({ schemaVersion: 1, command: 'version', ok: false, error: { code, message } }));
    else console.error(`ClassRup: ${code}: ${message}`);
    process.exitCode = exitCode;
  };
  if (args.length > 1 || (args.length === 1 && args[0] !== '--json')) {
    fail('USAGE', 2, 'Use --version [--json]. See --help.');
    return;
  }
  try {
    // Resolve tracked metadata from this entry point, never the caller's cwd.
    // This path needs only Node built-ins, even before dependencies are installed.
    const filename = path.join(ROOT, 'package.json');
    const stat = await fs.lstat(filename);
    if (!stat.isFile() || stat.size > 64 * 1024) throw new Error('Invalid checkout metadata');
    const manifest = JSON.parse(await fs.readFile(filename, 'utf8'));
    const version = manifest?.version;
    if (manifest?.name !== 'classrup' || typeof version !== 'string' || version.length > 64
      || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?(?:\+[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/.test(version)) {
      throw new Error('Invalid checkout version');
    }
    console.log(json ? JSON.stringify({ schemaVersion: 1, command: 'version', ok: true,
      name: 'classrup', version, releaseStatus: 'unreleased' }) : `ClassRup ${version} (unreleased checkout)`);
    process.exitCode = 0;
  } catch {
    fail('INFRASTRUCTURE_FAILURE', 3, 'Checkout version is unavailable. Restore the tracked package.json.');
  }
}
// [what happened, what to do]. A checkout-relative path, when known, is placed between the two.
// The second item may be a function of the path and the failing command, for guidance that depends on them.
const DENIED = ['Permission denied. ClassRup could not read or write a file it needs.', 'Use a project folder you own (no administrator rights are needed) and make sure it is not read-only.'];
const NOT_INSTALLED = ['A required package is not installed.', 'Run: corepack pnpm install --frozen-lockfile'];
const SYSTEM_GUIDANCE = Object.freeze({
  EACCES: DENIED,
  EPERM: DENIED,
  ENOSPC: ['The disk is full.', 'Free some space, then try again.'],
  EROFS: ['The folder is read-only.', 'Move the project to a writable folder, then try again.'],
  ENOENT: ['A file or folder that ClassRup needs was not found.', ({ command }) => command === 'doctor'
    ? 'Check that you are in the project folder and that the checkout is complete (git status shows missing files).'
    : 'Run corepack pnpm run doctor to see what is missing.'],
  ENOTDIR: ['A path that should be a folder is not a folder.', ({ inside }) => inside === undefined
    ? 'Check that the folders in your project path are real folders, not files.'
    : 'Check that every part of this path is a folder, not a file.'],
  EEXIST: ['A file is in the way of a folder or file that ClassRup needs to create.', 'Move or delete it, or check that .classrup is a normal folder, then try again.'],
  EBUSY: ['A file is in use by another program.', 'Close the other program, then try again.'],
  EISDIR: ['A path that should be a file is a folder.', 'Move or delete the folder, then try again.'],
  ERR_MODULE_NOT_FOUND: NOT_INSTALLED,
  MODULE_NOT_FOUND: NOT_INSTALLED,
});
const UNKNOWN_SYSTEM_ERROR = 'A file or system operation failed. Run corepack pnpm run doctor to check your setup. For technical details, run the command again with CLASSRUP_DEBUG=1.';
const SAFE_TOKEN = /^[A-Za-z0-9_]{1,40}$/;
const PORT_CODES = ['EADDRINUSE', 'EADDRNOTAVAIL', 'EAFNOSUPPORT'];
/** os.homedir() throws when HOME is unset and the account has no passwd entry (some containers); guidance must still print. */
function homeFolder() {
  try { return os.homedir(); } catch { return ''; }
}
function redact(text, root, home) {
  let result = String(text);
  // A home folder that is empty or the file system root ('/', 'C:\\') would rewrite unrelated text, so it is never shortened.
  const homePlaces = home && path.dirname(home) !== home ? [[home + path.sep, '~/'], [home, '~']] : [];
  // Node reports module failures as file:// URLs, which percent-encode unusual characters in the location.
  const places = [...(root.length > 1 ? [[pathToFileURL(root + path.sep).href, '']] : []), [root + path.sep, ''], [root, '.'], ...homePlaces];
  for (const [prefix, replacement] of places) if (prefix.length > 1) result = result.split(prefix).join(replacement);
  return plainText(result);
}
/** The opt-in CLASSRUP_DEBUG=1 line. It names the original error, never the environment, arguments or call stack. */
function technicalDetails(error, plain, root, home) {
  const parts = [];
  const token = (label, value) => { if (typeof value === 'string' && SAFE_TOKEN.test(value)) parts.push(`${label}=${value}`); };
  token('type', error.name);
  token('code', error.code);
  token('syscall', error.syscall);
  if (Number.isInteger(error.errno)) parts.push(`errno=${error.errno}`);
  const shown = value => JSON.stringify(redact(value, root, home).slice(0, 300));
  const message = redact(error.message, root, home);
  if (message !== plain) parts.push(`message=${shown(error.message)}`);
  const cause = error.cause;
  if (cause instanceof Error) { token('cause_code', cause.code); token('cause_syscall', cause.syscall); parts.push(`cause=${shown(cause.message)}`); }
  else if (typeof cause === 'string') parts.push(`cause=${shown(cause)}`);
  return `\nTechnical details (CLASSRUP_DEBUG=1): ${parts.join('; ')}`;
}
/**
 * Turn any error into guidance without raw error codes, the checkout location or the home folder.
 * CLASSRUP_DEBUG=1 appends a sanitised technical line for every error; it is off by default.
 */
export function explainError(error, { root = ROOT, home = homeFolder(), command, debug = process.env.CLASSRUP_DEBUG === '1' } = {}) {
  const plain = explainWithoutDetails(error, { root, home, command });
  return debug && error instanceof Error ? plain + technicalDetails(error, plain, root, home) : plain;
}
function explainWithoutDetails(error, { root, home, command }) {
  if (!(error instanceof Error)) return 'Something unexpected went wrong. Run corepack pnpm run doctor, then try again.';
  if (PORT_CODES.includes(error.code) || (error.code === 'EACCES' && error.syscall === 'listen')) return portProblem({ host: error.address, port: error.port, code: error.code });
  const known = typeof error.code === 'string' && (Object.hasOwn(SYSTEM_GUIDANCE, error.code) || /^(E[A-Z0-9]+|ERR_[A-Z0-9_]+)$/.test(error.code));
  if (known) {
    // A path inside the checkout helps debugging. Anything outside it (the home folder, other drives) stays private.
    const relative = typeof error.path === 'string' && path.isAbsolute(error.path) ? path.relative(root, error.path) : undefined;
    const inside = relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative) ? plainText(relative) : undefined;
    if (Object.hasOwn(SYSTEM_GUIDANCE, error.code)) {
      const [what, next] = SYSTEM_GUIDANCE[error.code];
      return [what, ...(inside === undefined ? [] : [`Path: ${inside}.`]), typeof next === 'function' ? next({ inside, command }) : next].join(' ');
    }
    return UNKNOWN_SYSTEM_ERROR;
  }
  return redact(error.message, root, home);
}
/** The settings in words a first-time user can act on. They contain no secrets. */
export function describeSettings(config) {
  const reach = ['0.0.0.0', '::'].includes(config.host) ? 'other devices on your network can connect' : 'this computer only';
  return `host ${config.host} (${reach}), port ${config.port}, base path ${config.base}`;
}
const NEXT_AFTER_SETTINGS = 'Next: corepack pnpm run doctor (checks your setup), then corepack pnpm dev (starts the app).';
// Domain commands print fixed, path-free diagnostics. In human mode only, say which cause applies, and only
// assert missing packages when Node reported a missing package: any other start-up failure gets a hedged hint.
function infrastructureHint(error) {
  try { assertRuntime(); } catch { return `Your Node.js is too old (${process.versions.node}). Install Node 22.18.0 or newer, then check with: node --version`; }
  try { assertPackageManager(); } catch { return 'This was started by a package manager other than the pinned pnpm 10.28.0. Run it directly with node, or through corepack pnpm.'; }
  if (error?.code === 'ERR_MODULE_NOT_FOUND' && /Cannot find package/.test(String(error.message))) return 'Packages are not installed. Run: corepack pnpm install --frozen-lockfile';
  return 'The tool could not start. Run corepack pnpm run doctor to check your setup; for technical details, run the command again with CLASSRUP_DEBUG=1.';
}
function reportInfrastructureFailure(json, name, message, error) {
  if (json) console.log(JSON.stringify({ schemaVersion: 1, command: name, ok: false, error: { code: 'INFRASTRUCTURE_FAILURE', message } }));
  else {
    const details = process.env.CLASSRUP_DEBUG === '1' && error instanceof Error ? technicalDetails(error, '', ROOT, homeFolder()) : '';
    console.error(`ClassRup: INFRASTRUCTURE_FAILURE: ${message}\nNext step: ${infrastructureHint(error)}${details}`);
  }
  process.exitCode = 3;
}
export async function main(args = process.argv.slice(2)) {
  const [command, ...rest] = args;
  if (rest.includes('--help') || command === '--help') { console.log(helpText(command)); return; }
  if (command === '--version') { await printVersion(rest); return; }
  if (command === 'listing' || command === 'search') {
    const json = rest.includes('--json');
    try {
      assertRuntime(); assertPackageManager();
      const { runPublicListingCommand, formatPublicListingResult } = await import('./listings.mjs');
      const { exitCode, result } = await runPublicListingCommand(command, rest);
      (json || exitCode === 0 ? console.log : console.error)(formatPublicListingResult(result, json));
      process.exitCode = exitCode;
    } catch (error) {
      const name = command === 'search' ? 'search' : rest[0] === 'list' ? 'listing.list' : rest[0] === 'show' ? 'listing.show' : 'listing';
      reportInfrastructureFailure(json, name, 'Public listing queries are unavailable. Check Node >=22.18.0 and the installed pinned dependencies.', error);
    }
    return;
  }
  if (command === 'record') {
    const json = rest.includes('--json');
    try {
      assertRuntime(); assertPackageManager();
      const { runRecordCommand, formatRecordResult } = await import('./records.mjs');
      const { exitCode, result } = await runRecordCommand(rest);
      (json || exitCode === 0 ? console.log : console.error)(formatRecordResult(result, json));
      process.exitCode = exitCode;
    } catch (error) {
      reportInfrastructureFailure(json, 'record.verify', 'Record verification is unavailable. Check Node >=22.18.0 and the installed pinned dependencies.', error);
    }
    return;
  }
  if (!COMMANDS.includes(command)) {
    const known = `Commands: ${COMMANDS.join(', ')}. Run: node tools/cli/classrup.mjs --help`;
    throw new Error(command === undefined ? `No command given. New here? Start with: corepack pnpm run setup\n${known}` : `Unknown command ${quote(command)}.\n${known}`);
  }
  assertRuntime(); assertPackageManager();
  if (command === 'configure') {
    const options = parseOptions(rest);
    if (Object.keys(options).length) {
      const config = await configure(ROOT, options);
      console.log(`Updated ${CONFIG}. Browser vault data is untouched.\nSettings: ${describeSettings(config)}\n${NEXT_AFTER_SETTINGS}`);
    } else {
      // Nothing to write: read and check the settings, and show them.
      console.log(`No option given; settings left as they are. Current settings: ${describeSettings(await readConfig())}\nTo change one, for example: corepack pnpm run configure --port 4181`);
    }
  } else if (command === 'setup') {
    const result = await setup(ROOT, parseOptions(rest));
    console.log(`${result.created ? 'Created' : 'Preserved'} ${CONFIG} (settings only, no secrets). Browser vault data is untouched.\nSettings: ${describeSettings(result.config)}\n${NEXT_AFTER_SETTINGS}`);
  } else {
    if (rest.length) throw new Error(`The ${command} command takes no options (found ${quote(rest[0])}). Change the host, port or base path with: corepack pnpm run configure --port 4181`);
    if (command === 'doctor') {
      const config = await doctor();
      console.log(`All checks passed: Node ${process.versions.node} is supported, packages are installed, settings are valid and port ${config.port} is free.\nNo relay or server account is needed.\nNext: corepack pnpm dev`);
    } else if (command === 'build') {
      await build();
      console.log('Built dist/ (public files only; no keys or vault data).\nNext: corepack pnpm preview to try it on this computer, or publish dist/ to a static host that uses HTTPS.');
    } else {
      if (command === 'dev') {
        // Fail on a taken port before spending time on a build.
        await checkPort(await readConfig());
        console.log('Building the app...');
        await build();
      }
      const { server, config } = await serve();
      const displayHost = config.host.includes(':') ? `[${config.host}]` : config.host;
      console.log(`ClassRup: http://${displayHost}:${config.port}${config.base}`);
      console.log('Open this address in your browser. Press Ctrl+C to stop.');
      console.log('This server is for trying the app on this computer, not for public hosting.');
      if (['0.0.0.0', '::'].includes(config.host)) console.log('Other devices on your network can connect. Browsers allow the app\'s encryption only on localhost or over HTTPS, so use HTTPS for those devices.');
      for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { console.log('Server stopped.'); server.close(); server.closeAllConnections(); });
    }
  }
}
// Node resolves entry-module symlinks by default, but argv[1] may retain them
// (notably macOS temporary directories under /var). Keep ordinary imports inert.
const modulePath = fileURLToPath(import.meta.url);
const entryPath = process.argv[1] && path.resolve(process.argv[1]);
const isEntry = entryPath && (entryPath === modulePath
  || await Promise.all([fs.realpath(entryPath), fs.realpath(modulePath)])
    .then(([entry, own]) => entry === own, () => false));
if (isEntry) {
  main().catch(error => { console.error(`ClassRup: ${explainError(error, { command: process.argv[2] })}`); process.exitCode = 1; });
}
