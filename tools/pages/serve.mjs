import { createServer } from 'node:http';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PAGES_ASSETS } from './package.mjs';

// Preview the actual project subpath, without adding headers unavailable on GitHub Pages.
const base = '/CLASSifiedisRUPTed/';
// Preserve the usual preview URL; test processes can request OS-assigned ports.
const portText = process.env.CLASSRUP_PAGES_PREVIEW_PORT ?? '4187';
if (!/^(0|[1-9]\d{0,4})$/.test(portText) || Number(portText) > 65535) {
  throw new Error('CLASSRUP_PAGES_PREVIEW_PORT must be an integer from 0 to 65535.');
}
const port = Number(portText);
const root = path.resolve(fileURLToPath(new URL('../../dist-pages/', import.meta.url)));
async function realDirectory(directory) {
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Not a public directory');
}
const allowed = new Set(PAGES_ASSETS);
const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' };
await realDirectory(root);
await fs.access(path.join(root, 'index.html'));
const server = createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!['GET', 'HEAD'].includes(req.method)) { res.writeHead(405, { Allow: 'GET, HEAD' }); res.end(); return; }
  try {
    const pathname = decodeURIComponent(new URL(req.url, 'http://127.0.0.1:4187').pathname);
    const relative = pathname.startsWith(base) ? pathname.slice(base.length) : null;
    const asset = relative === '' ? 'index.html' : relative === 'app/' ? 'app/index.html' : relative;
    if (!allowed.has(asset)) { res.writeHead(404); res.end(); return; }
    // Like packaging, require real directories as well as a regular leaf.
    // Recheck on every request: a preview can outlive a rebuilt artifact.
    await realDirectory(root);
    if (asset.startsWith('app/')) await realDirectory(path.join(root, 'app'));
    const file = path.join(root, asset);
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Not a public file');
    const data = await fs.readFile(file);
    res.writeHead(200, { 'Content-Type': mime[path.extname(file)] ?? 'application/octet-stream', 'Content-Length': data.length });
    res.end(req.method === 'HEAD' ? undefined : data);
  } catch (error) { res.writeHead(error instanceof URIError ? 400 : 404); res.end(); }
});
server.on('error', error => { console.error(error.message); process.exitCode = 1; });
server.listen(port, '127.0.0.1', () => console.log(`ClassRup Pages preview: http://127.0.0.1:${server.address().port}${base}`));
