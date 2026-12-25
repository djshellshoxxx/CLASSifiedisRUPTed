import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const LANDING_ASSETS = Object.freeze(['index.html', 'styles.css', 'icon.svg']);
export const APP_ASSETS = Object.freeze(['index.html', 'app.js', 'matching-worker.js', 'styles.css', 'manifest.webmanifest', 'icon.svg', 'sw.js']);
export const PAGES_ASSETS = Object.freeze([...LANDING_ASSETS, ...APP_ASSETS.map(name => `app/${name}`), '.nojekyll']);
export const APP_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; worker-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'";
const ROOT = fileURLToPath(new URL('../../', import.meta.url));

/** Code-split chunks are public only when the service worker names them. */
export function chunkNames(worker) {
  return [...worker.matchAll(/"\.\/(chunks\/[A-Za-z0-9_-]+\.js)"/g)].map(match => match[1]);
}

async function directory(name) {
  const stat = await fs.lstat(name);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Pages inputs and output must use real directories.');
}

async function publicFiles(folder, names) {
  await directory(folder);
  const files = new Map();
  for (const name of names) {
    const file = path.join(folder, name);
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Pages public asset must be a regular file: ${name}`);
    files.set(name, await fs.readFile(file));
  }
  return files;
}

function demoHtml(source) {
  if (!source.includes('<head>') || !source.includes('<main id="main">')) throw new Error('The app shell changed; review the Pages demo notice insertion.');
  // The shell may already declare the same hosting policy (it is the app's own);
  // accept an identical declaration and only refuse a conflicting one.
  const csp = source.match(/http-equiv=["']Content-Security-Policy["'][^>]*content="([^"]*)"/i);
  const hasReferrer = /name=["']referrer["'][^>]*content=["']no-referrer["']/i.test(source);
  if ((csp && csp[1] !== APP_CSP) || (/name=["']referrer/i.test(source) && !hasReferrer)) throw new Error('The app shell declares a different hosting policy; reconcile it before packaging.');
  const policy = [
    csp ? '' : `<meta http-equiv="Content-Security-Policy" content="${APP_CSP}">`,
    hasReferrer ? '' : '<meta name="referrer" content="no-referrer">',
  ].filter(Boolean).join('\n');
  return source.replace('<head>', policy ? `<head>\n${policy}` : '<head>')
    .replace('<main id="main">', `<main id="main">\n<section id="pages-demo-notice" aria-labelledby="pages-demo-title">\n<h2 id="pages-demo-title">Development demo · fictional data only</h2>\n<p>Try the real local app with a separate demo vault and fictional listings. Your vault is saved in this browser. Publishing downloads a signed file; it does not send it to a marketplace. This unfinished alpha is for evaluation.</p>\n<p><a href="../">Back to the demo guide</a></p>\n</section>`);
}

/** Package only named public assets; never recurse through build/config/export folders. */
export async function packagePages(root = ROOT) {
  await directory(root);
  const work = path.join(root, '.classrup');
  await fs.mkdir(work, { recursive: true });
  await directory(work);
  // A single output directory needs a single writer, including the interval
  // between parking the old artifact and installing (or restoring) its replacement.
  const lock = path.join(work, 'pages-package.lock');
  try { await fs.mkdir(lock); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw Object.assign(new Error(`Pages packaging is busy or interrupted. Inspect ${lock} before retrying.`, { cause: error }),
      { code: 'PAGES_PACKAGE_BUSY', lockPath: lock });
  }
  let failed = false;
  let failure;
  try { return await packageLocked(root, work); }
  catch (error) { failed = true; failure = error; throw error; }
  finally {
    // Remove only our empty lock, never recursively delete unknown recovery data.
    // Do not silently steal a lock left after an interrupted process.
    try { await fs.rmdir(lock); }
    catch (releaseError) {
      if (!failed) throw new Error(`Pages artifact installed, but packaging lock release failed: ${lock}`, { cause: releaseError });
      const combined = new AggregateError([failure, releaseError],
        `Pages packaging and lock release failed: ${failure.message}. Inspect ${lock}`);
      if (failure.recoveryPath) combined.recoveryPath = failure.recoveryPath;
      throw combined;
    }
  }
}

async function packageLocked(root, work) {
  await directory(path.join(root, 'apps'));
  const landing = await publicFiles(path.join(root, 'apps/demo'), LANDING_ASSETS);
  const app = await publicFiles(path.join(root, 'dist'), APP_ASSETS);
  app.set('index.html', Buffer.from(demoHtml(app.get('index.html').toString('utf8'))));

  // Nothing else in dist/ is read.
  const chunks = chunkNames(app.get('sw.js').toString('utf8'));
  if (chunks.length) for (const [name, content] of await publicFiles(path.join(root, 'dist/chunks'), chunks.map(name => path.basename(name)))) app.set(`chunks/${name}`, content);

  // The public app cache identity must describe the final, hosted HTML as well as its assets.
  const worker = app.get('sw.js').toString('utf8');
  const identity = /const BUILD_ID = '(?:__BUILD_ID__|[0-9a-f]{64})';/g;
  if ([...worker.matchAll(identity)].length !== 1) throw new Error('The service-worker build identity changed; review Pages packaging.');
  const normalizedWorker = worker.replace(identity, "const BUILD_ID = '__BUILD_ID__';");
  const hash = createHash('sha256').update(normalizedWorker);
  for (const name of APP_ASSETS.filter(name => name !== 'sw.js')) hash.update(name).update(app.get(name));
  const buildId = hash.digest('hex');
  app.set('sw.js', Buffer.from(normalizedWorker.replace('__BUILD_ID__', buildId)));

  const stage = await fs.mkdtemp(path.join(work, 'pages-'));
  const output = path.join(root, 'dist-pages');
  const previous = path.join(work, `pages-previous-${randomUUID()}`);
  let hadPrevious = false;
  try {
    await fs.mkdir(path.join(stage, 'app'));
    if (chunks.length) await fs.mkdir(path.join(stage, 'app/chunks'));
    for (const [name, content] of landing) await fs.writeFile(path.join(stage, name), content);
    for (const [name, content] of app) await fs.writeFile(path.join(stage, 'app', name), content);
    await fs.writeFile(path.join(stage, '.nojekyll'), '');
    try {
      await directory(output);
      await fs.rename(output, previous);
      hadPrevious = true;
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    try { await fs.rename(stage, output); }
    catch (error) {
      if (hadPrevious) {
        try { await fs.rename(previous, output); }
        catch (rollbackError) {
          // Keep both failures and identify the retained complete artifact for recovery.
          // Never remove the parked artifact when restoration fails.
          const failure = new AggregateError([error, rollbackError],
            `Pages installation and restoration failed. Previous complete artifact retained at ${previous}`);
          failure.recoveryPath = previous;
          throw failure;
        }
      }
      throw error;
    }
    if (hadPrevious) await fs.rm(previous, { recursive: true, force: true });
  } catch (error) {
    try { await fs.rm(stage, { recursive: true, force: true }); }
    catch (cleanupError) {
      // A staging cleanup error must not replace the original recovery diagnostic.
      const failure = new AggregateError([error, cleanupError],
        `Pages packaging failed and staging cleanup failed: ${error.message}`);
      if (error.recoveryPath) failure.recoveryPath = error.recoveryPath;
      throw failure;
    }
    throw error;
  }
  await fs.rm(stage, { recursive: true, force: true });
  return { output, buildId, files: [...PAGES_ASSETS, ...chunks.map(name => `app/${name}`)] };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await packagePages();
  console.log(`Packaged ${result.files.length} public files in dist-pages/. App cache: ${result.buildId}`);
}
