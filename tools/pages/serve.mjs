import { createServer } from 'node:http';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PAGES_ASSETS } from './package.mjs';

// Preview the actual project subpath, without adding headers unavailable on GitHub Pages.
const base = '/CLASSifiedisRUPTed/';
const root = fileURLToPath(new URL('../../dist-pages/', import.meta.url));
const allowed = new Set(PAGES_ASSETS);
const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' };
await fs.access(path.join(root, 'index.html'));
const server = createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!['GET', 'HEAD'].includes(req.method)) { res.writeHead(405, { Allow: 'GET, HEAD' }); res.end(); return; }
  try {
    const pathname = decodeURIComponent(new URL(req.url, 'http://127.0.0.1:4187').pathname);
    const relative = pathname.startsWith(base) ? pathname.slice(base.length) : null;
    const asset = relative === '' ? 'index.html' : relative === 'app/' ? 'app/index.html' : relative;
    if (!allowed.has(asset)) { res.writeHead(404); res.end(); return; }
    const file = path.join(root, asset);
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Not a public file');
    const data = await fs.readFile(file);
    res.writeHead(200, { 'Content-Type': mime[path.extname(file)] ?? 'application/octet-stream', 'Content-Length': data.length });
    res.end(req.method === 'HEAD' ? undefined : data);
  } catch (error) { res.writeHead(error instanceof URIError ? 400 : 404); res.end(); }
});
server.on('error', error => { console.error(error.message); process.exitCode = 1; });
server.listen(4187, '127.0.0.1', () => console.log(`ClassRup Pages preview: http://127.0.0.1:4187${base}`));
