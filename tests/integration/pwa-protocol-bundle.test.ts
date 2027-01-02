// W4-PORT bundle guard. The live PWA bundle must not carry ProtocolPort, an adapter, or the port-wire boundary while the
// live wire is the hex-CID envelope (TEMP_ADAPTERS T-02): they add tens of KB to every page load for code that never runs.
// Pattern follows packages/commerce/test/money_bundle.mjs: one esbuild measurement, one explicit budget.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { describe, expect, it } from 'vitest';

const src = (p: string) => fileURLToPath(new URL(`../../apps/pwa/src/${p}`, import.meta.url));
const federation = fileURLToPath(new URL('../../packages/federation/src/index.ts', import.meta.url));
/** Allowed growth of the live protocol binding over importing federation's verifyEnvelope directly (the pre-change shape). */
export const LIVE_PROTOCOL_BUDGET_BYTES = 512;

async function bundle(entry: { entryPoints: string[] } | { stdin: { contents: string; resolveDir: string; loader: 'ts' } }) {
  const r = await build({ ...entry, bundle: true, minify: true, format: 'esm', platform: 'browser', target: ['es2022'], write: false, metafile: true, outdir: '/virtual' });
  return { text: r.outputFiles[0]!.text, bytes: r.outputFiles[0]!.contents.length, inputs: Object.keys(Object.values(r.metafile.outputs)[0]!.inputs) };
}
const PORT_MARKERS = ['legacy-ts', 'PORT_SIGNATURE_INVALID', 'tamper/small-order', 'verify-nonstrict-engine', 'Envelope verification unavailable'];

// Match this error code as a complete word: privacy IMPORT/EXPORT errors share its suffix.
function hasPortMarker(text: string, marker: string): boolean {
  return marker === 'PORT_SIGNATURE_INVALID' ? /\bPORT_SIGNATURE_INVALID\b/.test(text) : text.includes(marker);
}

describe('live PWA bundle carries no ProtocolPort code', () => {
  it('distinguishes the port signature error from privacy import/export error names', () => {
    const unrelated = '{PRIVACY_EXPORT_SIGNATURE_INVALID:1,PRIVACY_IMPORT_SIGNATURE_INVALID:1}';
    expect(hasPortMarker(unrelated, 'PORT_SIGNATURE_INVALID')).toBe(false);
    expect(hasPortMarker('{PORT_SIGNATURE_INVALID:1}', 'PORT_SIGNATURE_INVALID')).toBe(true);
    expect(hasPortMarker('"PORT_SIGNATURE_INVALID"', 'PORT_SIGNATURE_INVALID')).toBe(true);
    expect(hasPortMarker(unrelated + ',"PORT_SIGNATURE_INVALID"', 'PORT_SIGNATURE_INVALID')).toBe(true);
  });

  it('the production entry point (main.ts) pulls in no protocol-port module and none of its strings', async () => {
    const app = await bundle({ entryPoints: [src('main.ts')] });
    expect(app.inputs.filter((i) => /protocol-port|protocol-verify/.test(i))).toEqual([]);
    for (const marker of PORT_MARKERS) expect(hasPortMarker(app.text, marker), marker).toBe(false);
    expect(app.inputs.some((i) => /apps\/pwa\/src\/protocol\.ts$/.test(i))).toBe(true); // the guard sees the live binding
  });

  it(`the live binding costs at most ${LIVE_PROTOCOL_BUDGET_BYTES} B over federation verifyEnvelope itself`, async () => {
    const reference = await bundle({ stdin: { contents: `export { verifyEnvelope } from ${JSON.stringify(federation)}; `, resolveDir: fileURLToPath(new URL('.', import.meta.url)), loader: 'ts' } });
    const live = await bundle({ entryPoints: [src('protocol.ts')] });
    expect(live.bytes - reference.bytes).toBeLessThanOrEqual(LIVE_PROTOCOL_BUDGET_BYTES);
    expect(live.inputs.filter((i) => /protocol-port/.test(i))).toEqual([]);
  });

  it('non-vacuous: the same markers DO appear when the port wire is bundled, so the guard can see them', async () => {
    const wire = await bundle({ entryPoints: [src('protocol-port-wire.ts')] });
    expect(wire.text).toContain('legacy-ts');
    expect(hasPortMarker(wire.text, 'PORT_SIGNATURE_INVALID')).toBe(true);
    expect(wire.inputs.some((i) => /protocol-port\/src\/adapters\/legacy-ts/.test(i))).toBe(true);
  });
});

describe('the port wire (future cutover) does not ship the port test harness', () => {
  it('protocol-port declares itself side-effect free so bundlers can drop conformance, mutants, vectors and oracles', () => {
    const pkg = JSON.parse(readFileSync(new URL('../../packages/protocol-port/package.json', import.meta.url), 'utf8')) as { sideEffects?: unknown };
    expect(pkg.sideEffects).toBe(false);
  });
  it('bundling the port wire drops mutants, vectors and oracles', async () => {
    const wire = await bundle({ entryPoints: [src('protocol-port-wire.ts')] });
    expect(wire.inputs.filter((i) => /protocol-port\/src\/(mutants|conformance|differential|vectors|corpus|oracles)/.test(i))).toEqual([]);
    for (const marker of ['verify-nonstrict-engine', 'tamper/small-order']) expect(wire.text, marker).not.toContain(marker);
  });
});
