// Parse-validates every protocol/diagrams/*.mmd with the real Mermaid parser (syntax only; no visual render check).
// Setup (outside the repo): mkdir /tmp/mm && cd /tmp/mm && npm init -y && npm i mermaid@11 jsdom@25, then copy or symlink this file there and run:
//   node check-diagrams.mjs /path/to/protocol/diagrams/*.mmd
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';
const dom = new JSDOM('<!DOCTYPE html><body></body>');
globalThis.window = dom.window; globalThis.document = dom.window.document;
try { Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true }); } catch {}
const mermaid = (await import('mermaid')).default;
let bad = 0;
for (const f of process.argv.slice(2)) {
  try { await mermaid.parse(readFileSync(f, 'utf8')); console.log('OK  ', f); }
  catch (e) { bad++; console.log('FAIL', f, String(e.message || e).split('\n').slice(0, 3).join(' | ')); }
}
process.exit(bad ? 1 : 0);
