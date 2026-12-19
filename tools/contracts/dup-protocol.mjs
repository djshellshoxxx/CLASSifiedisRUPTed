#!/usr/bin/env node
// Ratchet: flags DEFINITIONS of protocol primitives (canonical JSON, Ed25519 verification, base64url codecs,
// sha256 helpers, did:key codecs, minor-unit money grammar) in non-test sources.
// Existing findings live in planning/compliance/baselines/dup-protocol.json. New findings fail;
// baseline entries whose definition vanished also fail, so the baseline only shrinks.
//
// Detected shapes (all on text with comments blanked out and `a?.b` / `a['b']` / `a!.b` / `(a as T).b` access normalised to `a.b`):
//  - function declarations (incl. export default, async, generator), const arrow and generic-arrow functions,
//    class members with modifiers (static, public, private, protected, readonly, override, get, set, async; the
//    parameter list may span lines), class-property and indented assignments of an ARROW or `function` value
//    (`canonicalJson = (v) => ...`; a parenthesised expression or a call on the right is not a function),
//    pure alias assignments of a protocol name, object/class method shorthand, `export { local as name }`;
//  - kind ed25519-webcrypto-verify: any `.verify` reached through `subtle`, through a name bound to
//    `crypto.subtle` (const/let/assignment, `as` cast, `{ subtle: s } = crypto`, a parameter typed SubtleCrypto,
//    alias of alias, a `this.field` or class property holding it), a destructured `{ verify } = subtle`, or
//    `subtle.verify` detached with bind/call/apply. The call is skipped only when its first argument is a literal
//    naming another algorithm (HMAC, ECDSA, RSASSA-PKCS1-v1_5, RSA-PSS), closed and followed by `,` `)` or `}`,
//    AND the file never mentions Ed25519. A variable, built or unknown algorithm is treated as Ed25519, so a file
//    that never spells the word `ed25519` no longer evades the scan;
//  - kind ed25519-library-verify: `verify`, `verifyAsync` (and tweetnacl `sign.open`) reached through a binding
//    imported/required from @noble/ed25519, @noble/curves/ed25519, @stablelib/ed25519 or tweetnacl, including
//    named imports of verify/verifyAsync and aliases of the imported object. Point math, sign and key derivation
//    are not verification and are not flagged (the strict implementation in @classrup/security uses them);
//  - kind ed25519-node-crypto-verify: `verify(...)` of node:crypto (`crypto.verify(null, data, key, sig)` is the
//    one-shot Ed25519 verification), by namespace/default import or named import, unless its first argument is a
//    digest-name literal and the file never mentions Ed25519. `createVerify` cannot verify Ed25519 and is ignored;
//  - kind ed25519-curve-math: the Curve25519 field prime (2^255 - 19) spelled as `2n ** 255n - 19n`,
//    `(1n << 255n) - 19n`, `BigInt(2) ** BigInt(255) - BigInt(19)`, the decimal or the 0x7fff...ffed literal. A hand-rolled
//    verifier needs the prime for its own point math even when it never calls a function with a protocol name.
//    The group order is not a signature: @classrup/security exports ED25519_ORDER and uses a vetted library for the
//    curve, so it stays out of the baseline. Both new kinds add ZERO findings to the committed baseline.
// Scanned: .ts .tsx .mts .js .mjs under packages/*/src and apps/pwa/src, excluding test and spec files and .d.ts.
// Excluded: EXCLUDED_PATHS, recorded in the baseline with a reason; the gate fails when the baseline's list differs from
// the code's. A file under an excluded path is exempt ONLY when its first line is exactly ORACLE_HEADER (trailing
// whitespace and CR ignored); a headerless or near-miss file there is scanned like any other.
// Comments are blanked by stripComments, a scanner and not a parser. After `)` `]` `}` the character `/` is division or
// the start of a regex literal and only a parser can tell, so the text is scanned under BOTH readings and the findings are
// unioned: a misreading can blank real code under one reading, never under both. The price is a possible extra finding
// from comment text that one reading keeps (a false positive fails closed).
//
// Known limits (heuristic, name-based; the gate cannot prove two definitions are semantically equal):
//  - Inline regex literals are not seen (for example zod .regex(/.../) in the money grammar), so minor-unit
//    grammar only yields findings for a named const regex. Tracked as DIV-07 in the compliance matrix.
//  - Indirect re-implementations under unrelated names are invisible, including a verifier that implements Ed25519
//    without the field prime spelled as above (a prime taken from an import or computed some other way) and a
//    name-based kind for verifiers (an `ed25519Verify*` name is NOT flagged: the vetted ed25519VerifyStrict in
//    @classrup/security would need a baseline entry, and baselines only shrink); so are object-literal property
//    functions (`{ canonicalJson: (v) => ... }`, too noisy because ProtocolPort adapters legitimately expose such
//    members), computed or dynamically built property names (`crypto['sub' + 'tle']`, `Reflect.get(crypto, 'subtle')`),
//    `eval`/`new Function`, a verify function reached only through a parameter, a callback or promise parameter
//    (`getSubtle().verify(...)`, `p.then((s) => s.verify(...))`) or a function return value, nested destructuring
//    (`{ subtle: { verify } }`), WebCrypto reached through another module's export, a verifier imported from an
//    Ed25519 library other than the four above (WASM bundles, libsodium, elliptic), and default values containing
//    two levels of parentheses in a method's parameter list.
//  - Alias detection is by NAME across the whole file (no scope analysis), so an unrelated variable that reuses
//    a name bound to crypto.subtle elsewhere in the file can be a false positive.
//  - Text inside string literals is scanned as code (a string holding `crypto.subtle.verify(` is a false positive).
//  - Files outside packages/*/src and apps/pwa/src (tools, scripts, tests) are out of scope by design.
// Usage: node tools/contracts/dup-protocol.mjs [--update-baseline] [--root <dir>]
import { readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, runMain } from './args.mjs';
import { walkFiles, findSymlinks } from './walk.mjs';
import { stripComments, strippedReadings } from './strip-comments.mjs';
export { stripComments };
import { ROOT } from './matrix.mjs';
import { readBaseline, writeBaseline, ratchet } from './baseline.mjs';

export const BASELINE_PATH = 'planning/compliance/baselines/dup-protocol.json';

/** First line every independent oracle must carry (also guarded by packages/protocol-port/src/layout.test.ts). */
export const ORACLE_HEADER = '// independent test oracle: intentionally not shared with production code';

/**
 * Source paths the scan deliberately skips. Matched as a path prefix (directory with trailing slash). A file under
 * the prefix is exempt only when its first line equals ORACLE_HEADER, so a production helper cannot hide there. The list is
 * recorded in the baseline and the gate fails when the two differ (an added exclusion blinds the gate: it must be reviewed).
 */
export const EXCLUDED_PATHS = [{
  path: 'packages/protocol-port/src/oracles/',
  reason: 'Independent test oracles: they re-implement protocol primitives on purpose so the port conformance suite is not circular. Must not be ratcheted as duplicates.',
}];

const NAME_KINDS = [
  ['canonical-json', /^(canonical(Json|JSON)\w*|canonicalize\w*|jcs\w*|strictCanonical\w*|stableStringify\w*)$/i],
  ['base64url-codec', /base64url|b64url/i],
  ['sha256-helper', /sha256/i],
  ['did-key-codec', /did_?key/i],
];
const FUNCTION_DECL = /(?:^|\n)[ \t]*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/g;
const CONST_FN_DECL = /(?:^|\n)[ \t]*(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*(?:async\s+)?(?:function\b|<[^>\n]*>\s*\(|\(|[A-Za-z_$][\w$]*\s*=>)/g;
const MEMBER_MODIFIERS = '(?:(?:public|private|protected|static|readonly|override|abstract|async|get|set)\\s+)*';
// A parameter list may span lines and hold one level of nested parentheses (`(a = f(), b)`); the bound keeps each attempt linear.
const PARAMS = String.raw`\((?:[^()]|\([^()]*\)){0,600}\)`;
const METHOD_DECL = new RegExp(`(?:^|\\n)[ \\t]+${MEMBER_MODIFIERS}(?!(?:if|for|while|switch|catch|return|function|with)\\b)([A-Za-z_$][\\w$]*)\\s*(?:<[^>\\n]*>)?\\s*${PARAMS}\\s*(?::[^{\\n]+)?\\{`, 'g');
// Class-property and indented assignments of a function value: `canonicalJson = (v) => ...`, `static x = function () {}`.
// The right side must be a function: `function`, or an arrow (`(params) =>`, `<T>(params) =>`, `x =>`, optional return type).
// A bare `(` is NOT enough: `total = (a + b) * 2` is an expression, not a definition.
const PROPERTY_FN_DECL = new RegExp(`(?:^|\\n)[ \\t]+${MEMBER_MODIFIERS}([A-Za-z_$][\\w$]*)\\s*(?::[^=\\n]+)?=\\s*(?:async\\s+)?(?:function\\b|(?:<[^>\\n]*>\\s*)?${PARAMS}\\s*(?::[^;=]{0,160})?=>|[A-Za-z_$][\\w$]*\\s*=>)`, 'g');
const ALIAS_DECL = /(?:^|\n)[ \t]*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*([A-Za-z_$][\w$]*)\s*;/g;
// Only local renames count: `export { impl as name }` without `from`. Plain re-exports are not definitions.
// `[^{}]*` (not `[^}]*`): an export list holds no braces, and the narrower class keeps the scan linear when a file
// has many unterminated `export {` lines (each attempt used to run to end of file).
const EXPORT_LIST = /(?:^|\n)[ \t]*export\s*\{([^{}]*)\}(?!\s*from\b)/g;
const CONST_REGEX_DECL = /(?:^|\n)[ \t]*(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*\/[^\n]+\//g;
const IDENT = '[A-Za-z_$][\\w$]*';
// Anchored on both sides: the literal must be exactly one of these names and the argument must end there (`'HMAC' + x` is not).
const NON_ED25519_ALGORITHM = /^\s*\(\s*(?:\{\s*name\s*:\s*)?(['"`])(?:HMAC|ECDSA|RSASSA-PKCS1-v1_5|RSA-PSS)\1\s*[,)}]/i;
// Modules whose verify is an Ed25519 verification. `open` (tweetnacl sign.open) verifies too, but only for nacl.
const ED25519_LIBRARIES = String.raw`@noble/ed25519|@noble/curves/ed25519(?:\.js)?|@stablelib/ed25519|tweetnacl`;
const LIBRARY_IMPORT = new RegExp(String.raw`import\s+(?:type\s+)?([^;'"\s][^;'"]{0,1499}?)\s+from\s*['"](${ED25519_LIBRARIES})['"]`, 'g');
const LIBRARY_REQUIRE = new RegExp(String.raw`(?:const|let|var)\s+(${IDENT}|\{[^{}]{0,1500}\})\s*=\s*(?:await\s+)?(?:require|import)\(\s*['"](${ED25519_LIBRARIES})['"]\s*\)`, 'g');
const LIBRARY_INLINE_VERIFY = new RegExp(String.raw`(?:\brequire|\(\s*await\s+import)\(\s*['"](${ED25519_LIBRARIES})['"]\s*\)\s*\)?\s*\.\s*(?:sign\s*\.\s*open|verify|verifyAsync|verifySync|open)(?![\w$])`, 'g');
const NODE_CRYPTO = String.raw`(?:node:)?crypto`;
const NODE_CRYPTO_IMPORT = new RegExp(String.raw`import\s+(?:type\s+)?([^;'"\s][^;'"]{0,1499}?)\s+from\s*['"](${NODE_CRYPTO})['"]`, 'g');
const NODE_CRYPTO_REQUIRE = new RegExp(String.raw`(?:const|let|var)\s+(${IDENT}|\{[^{}]{0,1500}\})\s*=\s*(?:await\s+)?(?:require|import)\(\s*['"](${NODE_CRYPTO})['"]\s*\)`, 'g');
const NODE_CRYPTO_INLINE_VERIFY = new RegExp(String.raw`(?:\brequire|\(\s*await\s+import)\(\s*['"](${NODE_CRYPTO})['"]\s*\)\s*\)?\s*\.\s*verify(?![\w$])`, 'g');
// A digest-name literal as first argument: RSA/ECDSA verification, not Ed25519 (which uses `null`).
const NODE_DIGEST_ARGUMENT = /^\s*\(\s*(['"`])[A-Za-z0-9_-]+\1\s*,/;
// The Curve25519 field prime 2^255 - 19, in the spellings a hand-rolled verifier uses. Numeric separators are handled without shifting offsets.
const FIELD_PRIME = [
  /(?<![\w$.])(?:\(\s*)?2n?\s*\*\*\s*255n?(?:\s*\))?\s*-\s*19n?(?![\w$])/g,
  /\(\s*1n\s*<<\s*255n\s*\)\s*-\s*19n?(?![\w$])/g,
  /BigInt\(\s*2\s*\)\s*\*\*\s*BigInt\(\s*255\s*\)\s*-\s*BigInt\(\s*19\s*\)/g,
  /(?<![\w$])57896044618658097711785492504343953926634992332820282019728792003956564819949n?(?![\w$])/g,
  /(?<![\w$])0[xX]7[fF]{61}[eE][dD]n?(?![\w$])/g,
];

const SOURCE_EXT = /\.(ts|tsx|mts|js|mjs)$/;
const isExcluded = (rel) => EXCLUDED_PATHS.find((e) => rel.startsWith(e.path));
/** A file under an excluded path is exempt only when its first line is the independent-oracle header. */
function isExempt(rel, text) {
  return isExcluded(rel) !== undefined && text.split('\n', 1)[0].trimEnd() === ORACLE_HEADER;
}
const isInScope = (rel) => (
  (/^packages\/[^/]+\/src\/.+$/.test(rel) || /^apps\/pwa\/src\/.+$/.test(rel))
  && SOURCE_EXT.test(rel)
  && !/\.(test|spec)\.(ts|tsx|mts|js|mjs)$|\.d\.ts$/.test(rel)
  && !/(^|\/)(test|__tests__)\//.test(rel)
);

/** Lists non-test .ts sources that the scan covers, as repo-relative POSIX paths. */
function scopedFiles(root) {
  return walkFiles(join(root, 'packages'), () => true)
    .concat(walkFiles(join(root, 'apps', 'pwa', 'src'), () => true))
    .map((abs) => relative(root, abs).split(sep).join('/'))
    .filter(isInScope)
    .sort();
}

/**
 * Rewrites `a?.b`, `a?.(`, `a['b']`, `a?.['b']`, the TypeScript non-null `a!.b` and a parenthesised/cast chain
 * `(a.b as T).c` to `a.b.c` / `a(` so one regex family covers every access form.
 */
function normalizeAccess(text) {
  return text
    .replace(/(?<=[\w$)\]])!(?=\s*(?:\.|\[|\(|\?\.))/g, '')
    .replace(new RegExp(String.raw`\(\s*((?:${IDENT}\s*\.\s*)*${IDENT})(?:\s+(?:as|satisfies)\s+[^()]+?)?\s*\)(?=\s*\.)`, 'g'), '$1')
    .replace(new RegExp(String.raw`(?<=[\w$)\]])(?:\?\.)?\[\s*(['"\`])(${IDENT})\1\s*\]`, 'g'), '.$2')
    .replace(/\?\.(?!\d)/g, '.')
    .replace(/\.\s*(?=\()/g, '');
}

// A file that binds more names than this to the roots is not analysed further (a regex alternation over thousands of
// names is quadratic): the scan reports it as a finding with symbol <alias-limit> instead of silently giving up.
const ALIAS_LIMIT = 400;
const tooMany = (names) => names.size > ALIAS_LIMIT;

/** Names bound (directly or through other aliases) to any root, by assignment or destructuring rename. */
function collectAliases(text, roots, { subtleParams = false } = {}) {
  const names = new Set(roots);
  for (let pass = 0; pass < 4 && !tooMany(names); pass += 1) {
    const before = names.size;
    const alt = [...names].map((r) => r.replace(/[$]/g, '\\$&')).join('|');
    // The right-hand side may be a bare root, a member chain ending in one, a cast, or a fallback/conditional that
    // contains one. A root followed by `.method(` is a call on the root (`crypto.subtle.digest(...)`), not an alias.
    const assign = new RegExp(String.raw`(?<![\w$.])(?:this\s*\.\s*)?(${IDENT})\s*(?::[^=\n;]{1,200})?=(?![=>])[^;\n]{0,300}?(?<![\w$])(?:${alt})(?![\w$])(?!\s*\.\s*[\w$]+\s*\()`, 'g');
    for (const m of text.matchAll(assign)) names.add(m[1]);
    const rename = new RegExp(String.raw`\{[^{}]{0,300}?(?<![\w$])(?:${alt})\s*:\s*(${IDENT})[^{}]{0,300}\}\s*(?::[^=\n;]{1,200})?=`, 'g');
    for (const m of text.matchAll(rename)) names.add(m[1]);
    if (subtleParams) for (const m of text.matchAll(new RegExp(String.raw`(?<![\w$.])(${IDENT})(?:\s*\?)?\s*:\s*SubtleCrypto\b`, 'g'))) names.add(m[1]);
    if (names.size === before) break;
  }
  return names;
}

const alternation = (names) => [...names].map((r) => r.replace(/[$]/g, '\\$&')).join('|');

/** Findings for WebCrypto verify: `{ index, symbolIndex }` of each reach of subtle.verify that is Ed25519 or unknown. */
function webcryptoVerifyHits(text, mentionsEd25519) {
  const roots = collectAliases(text, ['subtle'], { subtleParams: true });
  if (tooMany(roots)) return [-1];
  const alias = [...roots].filter((r) => r !== 'subtle');
  const alt = alternation(alias);
  const reach = new RegExp(String.raw`(?:(?<![\w$])subtle${alias.length ? `|(?<![\w$.])(?:this\s*\.\s*)?(?:${alt})` : ''})\s*\.\s*verify(?![\w$])`, 'g');
  const hits = [];
  for (const m of text.matchAll(reach)) {
    const before = text.slice(Math.max(0, m.index - 24), m.index);
    const rest = text.slice(m.index + m[0].length);
    const isCall = /^\s*\(/.test(rest);
    if (!isCall && (/\btypeof\s+$/.test(before) || /(?:===|!==|==|!=)\s*$/.test(before) || /^\s*(?:===|!==|==|!=)/.test(rest) || /^\s*\.\s*(?:name|length)(?![\w$])/.test(rest))) {
      continue;
    }
    const otherAlgorithm = isCall && NON_ED25519_ALGORITHM.test(rest);
    if (!otherAlgorithm || mentionsEd25519) hits.push(m.index);
  }
  const rootAlt = alternation(roots);
  const destructured = new RegExp(String.raw`\{[^{}]{0,300}(?<![\w$])verify(?![\w$])[^{}]{0,300}\}\s*(?::[^=\n;]{1,200})?=\s*(?:${IDENT}\s*\.\s*)*(?:${rootAlt})(?![\w$])`, 'g');
  for (const m of text.matchAll(destructured)) hits.push(m.index);
  return hits;
}

/** Bindings imported or required from an Ed25519 library: { names:Set, module, verifyImported } per import. */
function libraryBindings(text, importRe = LIBRARY_IMPORT, requireRe = LIBRARY_REQUIRE) {
  const out = [];
  for (const m of text.matchAll(importRe)) {
    const names = new Set();
    const verifyLocals = new Set();
    let verifyImported = false;
    for (const part of m[1].split(/,(?![^{]*\})/)) {
      const clause = part.trim();
      const braced = /^\{([^}]*)\}$/.exec(clause);
      if (braced) {
        for (const item of braced[1].split(',')) {
          const [imported, local] = item.trim().split(/\s+as\s+/);
          if (!imported) continue;
          names.add(local ?? imported);
          if (/^(?:verify|verifyAsync|verifySync)$/.test(imported)) {
            verifyImported = true;
            verifyLocals.add(local ?? imported);
          }
        }
      } else if (clause.startsWith('*')) {
        names.add(clause.replace(/^\*\s*as\s+/, '').trim());
      } else if (clause !== '') {
        names.add(clause);
      }
    }
    out.push({ names, verifyLocals, module: m[2], verifyImported, index: m.index });
  }
  for (const m of text.matchAll(requireRe)) {
    const names = new Set();
    const verifyLocals = new Set();
    let verifyImported = false;
    if (m[1].startsWith('{')) {
      for (const item of m[1].slice(1, -1).split(',')) {
        const [imported, local] = item.trim().split(/\s*:\s*/);
        if (!imported) continue;
        names.add(local ?? imported);
        if (/^(?:verify|verifyAsync|verifySync)$/.test(imported)) {
          verifyImported = true;
          verifyLocals.add(local ?? imported);
        }
      }
    } else {
      names.add(m[1]);
    }
    out.push({ names, verifyLocals, module: m[2], verifyImported, index: m.index });
  }
  return out;
}

function libraryVerifyHits(text) {
  const hits = [];
  const byModule = new Map(); // one alias pass per module, however many import statements the file has
  for (const binding of libraryBindings(text)) {
    if (binding.verifyImported) hits.push(binding.index);
    const names = byModule.get(binding.module) ?? new Set();
    for (const n of binding.names) if (n !== '') names.add(n);
    byModule.set(binding.module, names);
  }
  for (const [module, imported] of byModule) {
    if (tooMany(imported)) {
      hits.push(-1);
      continue;
    }
    const names = collectAliases(text, [...imported]);
    if (names.size === 0) continue;
    if (tooMany(names)) {
      hits.push(-1);
      continue;
    }
    const verbs = module === 'tweetnacl' ? 'verify|verifyAsync|verifySync|open' : 'verify|verifyAsync|verifySync';
    const rootAlt = alternation(names);
    const reach = new RegExp(String.raw`(?<![\w$.])(?:${rootAlt})\s*(?:\.\s*${IDENT}\s*)*\.\s*(?:${verbs})(?![\w$])`, 'g');
    for (const m of text.matchAll(reach)) hits.push(m.index);
    const destructured = new RegExp(String.raw`\{[^{}]{0,300}(?<![\w$])(?:${verbs})(?![\w$])[^{}]{0,300}\}\s*(?::[^=\n;]{1,200})?=\s*(?:${IDENT}\s*\.\s*)*(?:${rootAlt})(?![\w$])`, 'g');
    for (const m of text.matchAll(destructured)) hits.push(m.index);
  }
  for (const m of text.matchAll(LIBRARY_INLINE_VERIFY)) hits.push(m.index);
  return hits;
}

/** node:crypto verify: `crypto.verify(null, ...)` / a named `verify` import. A digest-name literal first argument is RSA/ECDSA. */
function nodeCryptoVerifyHits(text, mentionsEd25519) {
  const hits = [];
  const accept = (index, length) => {
    const rest = text.slice(index + length);
    if (!/^\s*\(/.test(rest)) return false;
    return !NODE_DIGEST_ARGUMENT.test(rest) || mentionsEd25519;
  };
  const imported = new Set();
  const verifyLocals = new Set();
  const importSites = new Set();
  for (const binding of libraryBindings(text, NODE_CRYPTO_IMPORT, NODE_CRYPTO_REQUIRE)) {
    importSites.add(binding.index);
    for (const n of binding.names) if (n !== '') (binding.verifyLocals.has(n) ? verifyLocals : imported).add(n);
  }
  if (tooMany(imported) || tooMany(verifyLocals)) return [-1];
  const namespaces = imported.size > 0 ? collectAliases(text, [...imported]) : imported;
  if (tooMany(namespaces)) return [-1];
  if (namespaces.size > 0) {
    const nsAlt = alternation(namespaces);
    const reach = new RegExp(String.raw`(?<![\w$.])(?:this\s*\.\s*)?(?:${nsAlt})\s*\.\s*verify(?![\w$])`, 'g');
    for (const m of text.matchAll(reach)) if (accept(m.index, m[0].length)) hits.push(m.index);
    const destructured = new RegExp(String.raw`\{[^{}]{0,300}(?<![\w$])verify(?![\w$])[^{}]{0,300}\}\s*(?::[^=\n;]{1,200})?=\s*(?:${IDENT}\s*\.\s*)*(?:${nsAlt})(?![\w$])`, 'g');
    for (const m of text.matchAll(destructured)) hits.push(m.index);
  }
  if (verifyLocals.size > 0) {
    const callable = collectAliases(text, [...verifyLocals]);
    if (tooMany(callable)) return [-1];
    const bare = new RegExp(String.raw`(?<![\w$.])(?:${alternation(callable)})(?![\w$])`, 'g');
    for (const m of text.matchAll(bare)) {
      const after = text.slice(m.index + m[0].length);
      if (/^\s*(?:as\b|,|\})/.test(after) || !accept(m.index, m[0].length)) continue; // the import clause itself, not a call
      hits.push(m.index);
    }
  }
  for (const m of text.matchAll(NODE_CRYPTO_INLINE_VERIFY)) {
    if (accept(m.index, m[0].length)) hits.push(m.index);
  }
  return hits;
}

/** Index of each spelling of the Curve25519 field prime 2^255 - 19, mapped back to original text offsets. */
function curveMathHits(text) {
  const isHex = (ch) => ch !== undefined && /[0-9a-fA-F]/.test(ch);
  let bare = '';
  const offsets = [];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '_' && isHex(text[i - 1]) && isHex(text[i + 1])) continue;
    offsets.push(i);
    bare += text[i];
  }
  const hits = [];
  for (const re of FIELD_PRIME) {
    for (const m of bare.matchAll(re)) hits.push(offsets[m.index] ?? m.index);
  }
  return hits;
}

/** Findings under both readings of an ambiguous `/` (see stripComments): the union, so a misreading hides nothing. */
export function scanText(file, rawText) {
  const out = new Map();
  for (const stripped of strippedReadings(rawText)) {
    for (const f of scanStripped(file, rawText, normalizeAccess(stripped))) out.set(keyOf(f), f);
  }
  return [...out.values()];
}

/** Returns the findings for one reading of a file's text: { file, kind, symbol }. */
function scanStripped(file, rawText, text) {
  const decls = [];
  for (const re of [FUNCTION_DECL, CONST_FN_DECL, METHOD_DECL, PROPERTY_FN_DECL]) {
    for (const m of text.matchAll(re)) decls.push({ index: m.index, name: m[1] });
  }
  decls.sort((a, b) => a.index - b.index);
  const out = new Map();
  const add = (kind, symbol) => out.set(`${file}|${kind}|${symbol}`, { file, kind, symbol });
  const kindOf = (name) => NAME_KINDS.find(([, re]) => re.test(name))?.[0];
  for (const d of decls) {
    const kind = kindOf(d.name);
    if (kind) add(kind, d.name);
  }
  // Pure aliases: const local = protocolName;  (the alias itself is the definition)
  for (const m of text.matchAll(ALIAS_DECL)) {
    const kind = kindOf(m[2]);
    if (kind) add(kind, m[1]);
  }
  // export { impl as protocolName }: the exported name is the definition
  for (const m of text.matchAll(EXPORT_LIST)) {
    for (const part of m[1].split(',')) {
      const [local, exported] = part.trim().split(/\s+as\s+/);
      if (!exported || local === exported) continue;
      const kind = kindOf(exported);
      if (kind) add(kind, exported);
    }
  }
  for (const m of text.matchAll(CONST_REGEX_DECL)) {
    if (/minor/i.test(m[1])) add('minor-unit-money-regex', m[1]);
  }
  const enclosing = (index) => decls.filter((d) => d.index <= index).pop()?.name ?? '<module>';
  const mentionsEd25519 = /ed25519/i.test(rawText);
  const addHits = (kind, hits) => { for (const index of hits) add(kind, index < 0 ? '<alias-limit>' : enclosing(index)); };
  addHits('ed25519-webcrypto-verify', webcryptoVerifyHits(text, mentionsEd25519));
  addHits('ed25519-library-verify', libraryVerifyHits(text));
  addHits('ed25519-node-crypto-verify', nodeCryptoVerifyHits(text, mentionsEd25519));
  addHits('ed25519-curve-math', curveMathHits(text));
  return [...out.values()];
}

/** Scans the repository (or a temp root) and returns every finding, sorted by key. */
export function scanDuplicates(root = ROOT) {
  const findings = [];
  for (const file of scopedFiles(root)) {
    const text = readFileSync(join(root, file), 'utf8');
    if (isExempt(file, text)) continue;
    findings.push(...scanText(file, text));
  }
  return findings.sort((a, b) => keyOf(a).localeCompare(keyOf(b)));
}

export const keyOf = (f) => `${f.file}|${f.kind}|${f.symbol}`;

/** Deterministic JSON (sorted object keys) for comparing the baseline's exclusion list with the code's. */
function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}

/** Runs the ratchet. update=true rewrites the baseline from the current scan. */
export function runDupProtocol(root = ROOT, { update = false } = {}) {
  const findings = scanDuplicates(root);
  const symlinks = [...findSymlinks(join(root, 'packages'), root), ...findSymlinks(join(root, 'apps', 'pwa', 'src'), root)];
  const path = join(root, BASELINE_PATH);
  if (update) {
    writeBaseline(path, 'dup-protocol', findings, { excluded_paths: EXCLUDED_PATHS });
    return { ok: symlinks.length === 0, count: findings.length, added: [], vanished: [], symlinks, updated: true };
  }
  const baseline = readBaseline(path);
  const { added, vanished } = ratchet(findings, baseline, keyOf);
  // The exclusion list is part of the baseline: code and baseline must agree, so widening it is a reviewed baseline change.
  const excludedMismatch = stableJson(baseline.excluded_paths ?? null) !== stableJson(EXCLUDED_PATHS);
  return { ok: added.length === 0 && vanished.length === 0 && symlinks.length === 0 && !excludedMismatch, count: findings.length, added, vanished, symlinks, excludedMismatch, updated: false };
}

function main(argv) {
  const { root, flags } = parseArgs(argv.slice(2), { flags: ['update-baseline'] });
  const res = runDupProtocol(root, { update: flags.has('update-baseline') });
  if (res.updated) {
    console.log(`PASS dup-protocol: baseline updated with ${res.count} findings`);
    return 0;
  }
  if (res.ok) {
    console.log(`PASS dup-protocol: ${res.count} findings match baseline`);
    return 0;
  }
  console.log(`FAIL dup-protocol: ${res.count} findings`);
  for (const l of res.symlinks) console.log(`  symlink under a scanned tree (hides code from the scan): ${l}`);
  if (res.excludedMismatch) console.log('  baseline excluded_paths differs from EXCLUDED_PATHS in tools/contracts/dup-protocol.mjs (an added exclusion blinds the gate: review it, then --update-baseline)');
  for (const f of res.added) console.log(`  new duplicate definition: ${f.file} ${f.kind} ${f.symbol}`);
  for (const f of res.vanished) console.log(`  baseline entry no longer found (remove it via --update-baseline): ${f.file} ${f.kind} ${f.symbol}`);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = runMain(main, process.argv);
}
