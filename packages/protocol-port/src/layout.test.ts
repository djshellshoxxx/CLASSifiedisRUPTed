// Guards the package layout contract with worker A's dup-protocol ratchet (tools/contracts/dup-protocol.mjs):
//   - production src (everything except src/oracles/** and *.test.ts) defines NO protocol primitive
//     (canonical JSON, base64url codec, sha256 helper, did:key codec, WebCrypto Ed25519 verify);
//   - deliberately independent test oracles live ONLY in src/oracles/ and say so in their first line.
// The regexes below MIRROR the scanner heuristics. The authoritative gate is `node tools/contracts/check.mjs`.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = import.meta.dirname;
const ORACLE_HEADER = '// independent test oracle: intentionally not shared with production code';

const NAME_KINDS: readonly (readonly [string, RegExp])[] = [
  ['canonical-json', /^(canonical(Json|JSON)\w*|canonicalize\w*|jcs\w*|strictCanonical\w*|stableStringify\w*)$/i],
  ['base64url-codec', /base64url|b64url/i],
  ['sha256-helper', /sha256/i],
  ['did-key-codec', /did_?key/i],
];
const FUNCTION_DECL = /(?:^|\n)[ \t]*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g;
const CONST_FN_DECL = /(?:^|\n)[ \t]*(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*(?:async\s+)?(?:function\b|\(|[A-Za-z_$][\w$]*\s*=>)/g;
const WEBCRYPTO_ED25519_VERIFY = /subtle\.verify\s*\(/g;

function listTs(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return listTs(p);
    return p.endsWith('.ts') ? [p] : [];
  });
}

const isOracle = (file: string): boolean => relative(SRC, file).split(/[\\/]/)[0] === 'oracles';
const isTest = (file: string): boolean => /\.(test|spec)\.ts$/.test(file);

function findings(file: string): string[] {
  const text = readFileSync(file, 'utf8');
  const out: string[] = [];
  const decls: { index: number; name: string }[] = [];
  for (const re of [FUNCTION_DECL, CONST_FN_DECL]) for (const m of text.matchAll(re)) decls.push({ index: m.index ?? 0, name: m[1] ?? '' });
  for (const d of decls) {
    const hit = NAME_KINDS.find(([, re]) => re.test(d.name));
    if (hit) out.push(`${hit[0]} ${d.name}`);
  }
  if (/Ed25519/.test(text) && WEBCRYPTO_ED25519_VERIFY.test(text)) out.push('ed25519-webcrypto-verify');
  WEBCRYPTO_ED25519_VERIFY.lastIndex = 0;
  return out;
}

describe('package layout vs dup-protocol ratchet', () => {
  const all = listTs(SRC);
  const production = all.filter((f) => !isOracle(f) && !isTest(f));
  const oracles = all.filter(isOracle);

  it('production src defines no protocol primitive (they are imported from @classrup/security)', () => {
    const bad = production.flatMap((f) => findings(f).map((x) => `${relative(SRC, f)}: ${x}`));
    expect(bad).toEqual([]);
  });

  it('scanner mirror self-test: it flags a deliberate violation', () => {
    const probe = 'export function b64urlEncode(b: Uint8Array): string { return ""; }\nexport const stableStringify = (v: unknown): string => "";\n';
    const names = [...probe.matchAll(FUNCTION_DECL), ...probe.matchAll(CONST_FN_DECL)].map((m) => m[1] ?? '');
    expect(names.filter((n) => NAME_KINDS.some(([, re]) => re.test(n)))).toEqual(['b64urlEncode', 'stableStringify']);
  });

  it('oracles live in src/oracles/ and every file declares itself in line 1', () => {
    expect(existsSync(join(SRC, 'oracles'))).toBe(true);
    expect(oracles.length).toBeGreaterThanOrEqual(4);
    for (const f of oracles) expect(readFileSync(f, 'utf8').split('\n')[0], relative(SRC, f)).toBe(ORACLE_HEADER);
  });

  it('the known deliberately-independent oracles moved there', () => {
    const text = oracles.map((f) => readFileSync(f, 'utf8')).join('\n');
    for (const name of ['stableStringify', 'didKeyFromMulticodec', 'jcsCodePointOrder', 'textbookEd25519Verify', 'ed25519VerifyVariant', 'classifyPointEncoding']) {
      expect(text, name).toMatch(new RegExp(`function ${name}\\b`));
    }
  });

  it('every oracle file is exactly the pinned set (adding or removing one is a reviewed edit of this list)', () => {
    expect(oracles.map((f) => relative(SRC, f).split('\\').join('/')).sort()).toEqual([
      'oracles/did-key.ts',
      'oracles/ed25519-textbook.ts',
      'oracles/ed25519-variants.ts',
      'oracles/ed25519.ts',
      'oracles/engine-verify.ts',
      'oracles/jcs-codepoint-order.ts',
      'oracles/stable-stringify.ts',
    ]);
  });

  it('only harness files import src/oracles/**: the adapter, the contract and the port never do (production code shares nothing with its oracles)', () => {
    const importsOracle = (f: string): boolean => /from\s*'(?:\.{1,2}\/)+oracles\//.test(readFileSync(f, 'utf8'));
    const importers = production.filter(importsOracle).map((f) => relative(SRC, f).split('\\').join('/')).sort();
    expect(importers).toEqual(['conformance.ts', 'differential.ts', 'mutants.ts', 'vectors-base.ts', 'vectors-boundary.ts', 'vectors-forgery.ts', 'vectors.ts']);
    for (const f of production.filter((x) => /(^|[\\/])(adapters|index|port|errors)(\.ts|[\\/])/.test(relative(SRC, x)))) expect(importsOracle(f), relative(SRC, f)).toBe(false);
  });

  it('production code imports base64url from @classrup/security, never a local codec', () => {
    const bytes = readFileSync(join(SRC, 'bytes.ts'), 'utf8');
    expect(bytes).not.toMatch(/b64url/i);
    const users = production.filter((f) => /encodeBase64url|decodeBase64url/.test(readFileSync(f, 'utf8')));
    for (const f of users) expect(readFileSync(f, 'utf8'), relative(SRC, f)).toMatch(/from '@classrup\/security'/);
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
// Barrel split: '.' = the contract only; './testing' = conformance / differential / mutants / vectors / oracles.

const RELATIVE_IMPORT = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)'(\.{1,2}\/[^']+)'/g;

/** Every file reachable from `entry` through relative import / re-export specifiers (static and dynamic). */
function reachable(entry: string): Set<string> {
  const seen = new Set<string>();
  const stack = [entry];
  while (stack.length > 0) {
    const file = stack.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(RELATIVE_IMPORT)) stack.push(resolve(dirname(file), m[1] ?? ''));
  }
  return seen;
}

describe('barrel split: src/index.ts is the contract, src/testing.ts is the harness', () => {
  const pkg = JSON.parse(readFileSync(join(SRC, '..', 'package.json'), 'utf8')) as { exports?: Record<string, string>; sideEffects?: unknown };
  const fromIndex = [...reachable(join(SRC, 'index.ts'))].map((f) => relative(SRC, f).split('\\').join('/')).sort();
  const HARNESS = /^(?:oracles\/|conformance|differential|mutants|vectors|corpus|unpinned|bytes|testing)/;

  it('the reachability walker self-test: it follows re-exports and dynamic imports', () => {
    const probeDir = join(SRC, 'adapters');
    expect([...reachable(join(probeDir, 'legacy-ts.ts'))].some((f) => f.endsWith('errors.ts'))).toBe(true);
  });

  it('src/oracles/** is NOT reachable from the "." entry (no deliberately broken or non-strict code in a consumer bundle)', () => {
    expect(fromIndex.filter((f) => f.startsWith('oracles/'))).toEqual([]);
  });

  it('nothing of the harness (conformance, differential, mutants, vectors, corpus, unpinned) is reachable from the "." entry', () => {
    expect(fromIndex.filter((f) => HARNESS.test(f))).toEqual([]);
  });

  it('the "." entry reaches exactly: index, port, errors and the legacy/rust-sdk adapters', () => {
    expect(fromIndex).toEqual(['adapters/legacy-ts.ts', 'adapters/rust-sdk.ts', 'adapters/snapshot.ts', 'errors.ts', 'index.ts', 'port.ts']);
  });

  it('src/testing.ts exists and reaches the harness (conformance, differential, mutants, vectors, oracles)', () => {
    expect(existsSync(join(SRC, 'testing.ts'))).toBe(true);
    const files = [...reachable(join(SRC, 'testing.ts'))].map((f) => relative(SRC, f).split('\\').join('/'));
    for (const want of ['conformance.ts', 'differential.ts', 'mutants.ts', 'vectors.ts', 'corpus.ts', 'unpinned.ts', 'oracles/ed25519-textbook.ts']) expect(files, want).toContain(want);
  });

  it('package.json: exports map is exactly { ".", "./testing" } and sideEffects is false', () => {
    expect(pkg.exports).toEqual({ '.': './src/index.ts', './testing': './src/testing.ts' });
    expect(pkg.sideEffects).toBe(false);
  });

  it('the "." entry exports the contract surface only (no harness symbol leaks through a star re-export)', async () => {
    const root = await import('./index.ts');
    expect(Object.keys(root).sort()).toEqual(
      [
        'CODE_DIVERGENCES',
        'LEGACY_CODE_MAP',
        'PORT_ERROR_CODES',
        'PORT_ERROR_MEANING',
        'RUST_SDK_ADAPTER_CONTRACT',
        'RUST_SDK_DECLARED_DIVERGENCES',
        'SDK_ERROR_MAP',
        'TEMPORARY_ADAPTER',
        'createLegacyTsPort',
        'createRustSdkPort',
        'mapLegacyCode',
        'portErr',
        'portOk',
      ].sort(),
    );
  });
});
