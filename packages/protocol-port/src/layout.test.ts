// Guards the package layout contract with worker A's dup-protocol ratchet (tools/contracts/dup-protocol.mjs):
//   - production src (everything except src/oracles/** and *.test.ts) defines NO protocol primitive
//     (canonical JSON, base64url codec, sha256 helper, did:key codec, WebCrypto Ed25519 verify);
//   - deliberately independent test oracles live ONLY in src/oracles/ and say so in their first line.
// The regexes below MIRROR the scanner heuristics. The authoritative gate is `node tools/contracts/check.mjs`.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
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
    for (const name of ['stableStringify', 'didKeyFromMulticodec', 'jcsCodePointOrder', 'textbookEd25519Verify']) {
      expect(text, name).toMatch(new RegExp(`function ${name}\\b`));
    }
  });

  it('production code imports base64url from @classrup/security, never a local codec', () => {
    const bytes = readFileSync(join(SRC, 'bytes.ts'), 'utf8');
    expect(bytes).not.toMatch(/b64url/i);
    const users = production.filter((f) => /encodeBase64url|decodeBase64url/.test(readFileSync(f, 'utf8')));
    for (const f of users) expect(readFileSync(f, 'utf8'), relative(SRC, f)).toMatch(/from '@classrup\/security'/);
  });
});
