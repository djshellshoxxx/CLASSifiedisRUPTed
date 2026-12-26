#!/usr/bin/env node
// Differential vector generator for BlindMatch local matching
// (packages/blindmatch/src/local_matching/matcher/index.ts, `matchLocalCandidates`).
//
// It calls the repository's TypeScript matcher directly (the oracle for existing behaviour) and records
// its verdicts as language-neutral vectors. Output is byte-reproducible: all data comes from fixed
// constants and one seeded LCG, the clock is the constant NOW, and nothing host-dependent is written.
//
//   node protocol/tools/vectorgen/blindmatch/gen-local-matcher-vectors.mjs                  # JSON to stdout
//   node protocol/tools/vectorgen/blindmatch/gen-local-matcher-vectors.mjs --out FILE       # write FILE
//   node protocol/tools/vectorgen/blindmatch/gen-local-matcher-vectors.mjs --check FILE     # exit 1 unless identical
//
// Prerequisites: Node >= 22.18 (native TypeScript type stripping), a git checkout and the workspace
// links created by `corepack pnpm install --frozen-lockfile` (the matcher imports `zod` through
// `@classrup/kernel` and `@classrup/discovery`). The install only populates git-ignored `node_modules`.
import { createHash, createPrivateKey, createPublicKey } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../../..');
const load = async (rel) => {
  try { return await import(pathToFileURL(path.join(repoRoot, rel)).href); } catch (e) {
    process.stderr.write(`cannot import ${rel}: ${e.message}\nRun \`corepack pnpm install --frozen-lockfile\` in ${repoRoot} first.\n`);
    process.exit(2);
  }
};
const { matchLocalCandidates } = await load('packages/blindmatch/src/local_matching/matcher/index.ts');
const { publicListingSchema } = await load('packages/discovery/src/search/index.ts');
const { didFromPublicKey } = await load('packages/kernel/src/ids/did-key.ts');
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

// ---------------------------------------------------------------------------------------------
const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const didCache = new Map();
/** Deterministic synthetic Ed25519 did:key derived from a synthetic seed (valid under CRP-DID-002 and CRP-DID-006). */
function didFor(label) {
  let cached = didCache.get(label);
  if (cached) return cached;
  const seed = createHash('sha256').update(`blindmatch-local-vector:${label}`).digest();
  const priv = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: 'der', type: 'pkcs8' });
  const spki = createPublicKey(priv).export({ format: 'der', type: 'spki' });
  cached = didFromPublicKey(new Uint8Array(spki.subarray(spki.length - 32)));
  didCache.set(label, cached);
  return cached;
}

let seed = 20261127;
const rnd = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
const ri = (n) => Math.floor(rnd() * n);
const pick = (a) => a[ri(a.length)];
const NOW = Date.UTC(2026, 10, 26);
const ME = didFor('me');
// Canonical prime-order Ed25519 did:key differing from ME solely in ASCII letter case at index 31 ('h' -> 'H').
const ME_CASE_TWIN = `${ME.slice(0, 31)}H${ME.slice(32)}`;
const OTHER_OWNER = didFor('other');
const u7 = (n) => `0195aaaa-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
const iso = (ms) => new Date(ms).toISOString();

// Seven distinct canonical Ed25519 did:keys spanning digits, uppercase, and lowercase in their suffix.
const OWNERS = Array.from({ length: 7 }, (_, i) => didFor(`owner-${i}`));
const TITLES = ['Bicycle', 'ΟΔΟΣ bike', 'İstanbul', 'Café stand', 'ΣΑΣ', 'Straße tisch', 'ǅ toy', 'BIKE', 'Ⅷ roman', 'Kelvin'];
const DESCRIPTIONS = ['A public description for testing.', 'a café stand here', 'Kelvin K sign and Å angstrom', 'Hangul 한 text here', 'q̣̇ reorder test text', 'plain bike for sale today'];
const TAGS = [[], ['bike'], ['x1', 'Bike'], ['ÉCOLE', 'ßß'], ['ǅx', 'tag two']];
const QUERIES = ['bike', 'BIKE 1', 'ς', 'σ', 'i̇', 'café', 'ǆ', 'å', 'k', '한', 'ⅷ', 'a public', '1 a', 'stand here', 'ss', 'ο', ' ', 'zzz'];

/** A projection exactly as `publicListingSchema` would accept it (parsed through the real schema). */
function projection(n, o = {}) {
  const kind = o.kind ?? 'sell';
  const p = {
    listingId: u7(n), ownerId: OWNERS[0], revision: 1, kind, title: `Bicycle ${n}`, description: 'A public description for testing.',
    categoryId: u7(900), tags: ['bike'], locale: 'en', regionCell: 'u4pru', barterOptIn: false, availability: 'available',
    expiresAt: iso(NOW + 60000), ...(kind !== 'wanted' ? { condition: 'good' } : {}), ...(kind === 'sell' ? { value: { amount: '100', currency: 'CAD' } } : {}),
    ...o,
  };
  for (const k of Object.keys(p)) if (p[k] === undefined) delete p[k];
  return publicListingSchema.parse(p);
}
/** A retained-listing candidate around a (valid) projection. `c` overrides candidate-level fields. */
function cand(n, o = {}, c = {}) {
  const p = projection(n, o);
  const base = { ownerId: p.ownerId, listingId: p.listingId, remoteRevision: p.revision, cid: `cid-${n}`, envelopes: [{ synthetic: true }], projection: p, observedAt: iso(NOW - 1000), conflicted: false, evidenceCids: [`cid-${n}`] };
  const out = { ...base, ...c };
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out;
}
/** A candidate whose projection bypasses the schema (so it can be invalid). `pRaw` replaces the projection. */
function rawCand(n, pRaw, c = {}) {
  const base = cand(n);
  const out = { ...base, projection: pRaw, ...c };
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out;
}
const rawProjection = (n, o = {}) => {
  const p = { ...projection(n), ...o };
  for (const k of Object.keys(p)) if (p[k] === undefined) delete p[k];
  return p;
};
const without = (obj, key) => { const c = { ...obj }; delete c[key]; return c; };

const cases = [];
const ids = new Set();
function add(id, covers, criteria, candidates, options = {}) {
  if (ids.has(id)) throw new Error(`duplicate id ${id}`);
  ids.add(id);
  const input = JSON.parse(JSON.stringify({ criteria, candidates, options: { ownerId: ME, now: NOW, ...options } }));
  const run = { ...input.options };
  if (run.signal === 'aborted') { const ac = new AbortController(); ac.abort(); run.signal = ac.signal; }
  else delete run.signal;
  const out = matchLocalCandidates(input.criteria, input.candidates, run);
  cases.push({ id, covers, input, expect: out.ok ? { ok: true, value: out.value } : { ok: false, code: out.error.code } });
}
const P = { currency: 'CAD' };

// ---- 1. hard filters, one at a time ----------------------------------------------------------------
{
  const rows = [cand(1, { kind: 'sell' }), cand(2, { kind: 'wanted' }), cand(3, { kind: 'giveaway' })];
  add('empty-criteria-all', ['filters'], {}, rows);
  add('empty-candidates', ['filters'], {}, []);
  for (const kind of ['sell', 'wanted', 'giveaway']) add(`filter-kind-${kind}`, ['filter:kind'], { kind }, rows);
  const conds = ['new', 'like_new', 'good', 'fair', 'poor', 'for_parts'];
  const crow = conds.map((condition, i) => cand(10 + i, { condition })).concat([cand(20, { kind: 'wanted' }), cand(21, { kind: 'giveaway', condition: 'good' })]);
  for (const condition of conds) add(`filter-condition-${condition}`, ['filter:condition'], { condition }, crow);
  const cat = [cand(30, { categoryId: u7(900) }), cand(31, { categoryId: u7(901) }), cand(32, { categoryId: u7(900) })];
  add('filter-category-hit', ['filter:category'], { categoryId: u7(900) }, cat);
  add('filter-category-miss', ['filter:category'], { categoryId: u7(902) }, cat);
  const reg = [cand(40, { regionCell: 'u4pru' }), cand(41, { regionCell: 'u4pr' }), cand(42, { regionCell: 'u4prv' }), cand(43, { regionCell: 'c2b2' }), cand(44, { regionCell: 'ezs42' })];
  for (const regionCell of ['u4pr', 'u4pru', 'u4prv', 'c2b2', 'u4pru0', 'ezs4', 'ezs42', 'zzzz']) add(`filter-region-${regionCell}`, ['filter:region'], { regionCell: regionCell.length === 6 ? 'u4pru' : regionCell }, reg);
  add('filter-region-5-vs-4-cell', ['filter:region', 'prefix'], { regionCell: 'u4pru' }, [cand(41, { regionCell: 'u4pr' })]);
  add('filter-region-4-vs-5-cell', ['filter:region', 'prefix'], { regionCell: 'u4pr' }, [cand(40, { regionCell: 'u4pru' })]);
}

// ---- 2. price -------------------------------------------------------------------------------------------
{
  const amounts = ['0', '1', '9', '10', '99', '100', '101', '1000', '9007199254740993', '9'.repeat(78)];
  const rows = amounts.map((amount, i) => cand(100 + i, { value: { amount, currency: 'CAD' } }));
  rows.push(cand(120, { value: { amount: '100', currency: 'USD' } }), cand(121, { kind: 'giveaway' }), cand(122, { kind: 'wanted' }), cand(123, { kind: 'wanted', value: { amount: '50', currency: 'CAD' } }), cand(124, { kind: 'giveaway', value: { amount: '0', currency: 'CAD' } }));
  const prices = [
    { currency: 'CAD' }, { currency: 'USD' }, { currency: 'EUR' }, { currency: 'CAD', min: '0' }, { currency: 'CAD', max: '0' }, { currency: 'CAD', min: '100' }, { currency: 'CAD', max: '100' },
    { currency: 'CAD', min: '100', max: '100' }, { currency: 'CAD', min: '10', max: '100' }, { currency: 'CAD', min: '9', max: '99' }, { currency: 'CAD', min: '99', max: '101' },
    { currency: 'CAD', min: '9007199254740993', max: '9007199254740993' }, { currency: 'CAD', max: '9007199254740992' }, { currency: 'CAD', min: '9007199254740994' },
    { currency: 'CAD', min: '9'.repeat(78) }, { currency: 'CAD', max: '9'.repeat(78) }, { currency: 'CAD', min: '1', max: '9'.repeat(78) }, { currency: 'USD', min: '100', max: '100' },
    { currency: 'CAD', min: '2', max: '10' }, { currency: 'CAD', min: '10', max: '10' },
  ];
  prices.forEach((price, i) => add(`price-${i}`, ['filter:price'], { price }, rows));
  add('price-and-kind', ['filter:price', 'and'], { kind: 'giveaway', price: { currency: 'CAD', max: '0' } }, rows);
  add('price-currency-case-sensitive', ['filter:price'], { price: { currency: 'CAD', min: '1' } }, [cand(130, { value: { amount: '5', currency: 'CAD' } }), cand(131, { value: { amount: '5', currency: 'CAD0' } })]);
  add('price-currency-long', ['filter:price'], { price: { currency: 'USDC1234AB' } }, [cand(132, { value: { amount: '5', currency: 'USDC1234AB' } }), cand(133, { value: { amount: '5', currency: 'USDC' } })]);
}

// ---- 3. text query: lowercase, NFC, joins ------------------------------------------------------------------
{
  const rows = TITLES.flatMap((title, i) => [cand(200 + i, { title, description: DESCRIPTIONS[i % DESCRIPTIONS.length], tags: TAGS[i % TAGS.length] })]);
  rows.push(cand(220, { title: 'Tail ΟΔΟΣ', description: 'ΟΔΟΣ ends here ok', tags: [] }), cand(221, { title: 'Sigma Σ', description: 'single Σ in the middle ΑΣ', tags: ['ΑΣ'] }));
  for (const q of QUERIES) add(`query-${[...q].map((c) => c.codePointAt(0).toString(16)).join('_')}`, ['filter:query', 'unicode'], { query: q }, rows);
  for (const q of ['Σ', 'σ', 'ς', 'ΟΔΟΣ', 'οδος', 'οδοσ', 'ασ', 'ας', 'σα', 'ǅ', 'ǆ', 'Ǆ', 'ß', 'ẞ', 'ſ', 'Ⅷ', 'ⅷ', 'İ', 'ı', 'I', 'K', 'Å']) add(`query-case-${[...q].map((c) => c.codePointAt(0).toString(16)).join('_')}`, ['filter:query', 'lowercase'], { query: q }, rows);
  const cross = [cand(230, { title: 'First title', description: 'second part of text', tags: ['tag one', 'tag two'] })];
  for (const q of ['first title second', 'text tag one', 'tag one tag two', 'title  second', 'e second', 'FIRST TITLE', 'part of text tag']) add(`query-join-${q.replace(/\W+/g, '-')}`, ['filter:query', 'haystack-join'], { query: q }, cross);
  add('query-empty-string', ['filter:query'], { query: '' }, cross);
  add('query-with-other-filters', ['filter:query', 'and'], { query: 'bike', kind: 'sell', regionCell: 'u4pr', price: { currency: 'CAD', max: '100' } }, [cand(231), cand(232, { tags: [] }), cand(233, { kind: 'giveaway', tags: ['bike'] })]);
  // title/description/tag content that is not found in the haystack because only the criteria is lowercased
  add('query-nfd-description-hit', ['filter:query', 'nfc'], { query: 'café' }, [cand(234, { description: 'a café stand here' })]);
  add('query-nfc-description-hangul', ['filter:query', 'nfc'], { query: '한' }, [cand(235, { description: 'Hangul 한 text here' })]);
  add('query-singleton-angstrom', ['filter:query', 'nfc'], { query: 'å' }, [cand(236, { description: 'Angstrom Å sign here' })]);
  add('query-kelvin-sign', ['filter:query', 'nfc', 'lowercase'], { query: 'k' }, [cand(237, { description: 'Kelvin K sign here', title: 'Zzz', tags: [] })]);
  // Final_Sigma edges (ECMAScript / ICU): a character that is both Cased and Case_Ignorable (U+02B0) counts as
  // ignorable; supplementary-plane, apostrophe/colon (MidLetter/MidNumLet) and U+0130 neighbours. The Rust port
  // pins its own Unicode 17.0 case tables, so these hold on every compiler. (Unicode 17-only case pairs such as
  // U+A7CE are deliberately not vectors: the Python references run on Unicode 15.1 and cannot reproduce them;
  // `classrupted-matching/tests/local_vectors.rs` checks every pair of unicode-text.json through the matcher.)
  const sigmaRows = [
    cand(254, { description: 'Listing text for the case: x \u0391\u02B0\u03A3 y ok', title: 'Zzz', tags: [] }),
    cand(255, { description: 'Listing text for the case: x \u0391\u03A3\u02B0\u0391 y ok', title: 'Zzz', tags: [] }),
    cand(256, { description: 'Listing text for the case: x \u02B0\u03A3 y ok', title: 'Zzz', tags: [] }),
    cand(257, { description: 'Listing text for the case: x \u0391\u2019\u03A3 y ok', title: 'Zzz', tags: [] }),
    cand(258, { description: 'Listing text for the case: x \u0391\u03A3\u{E0100}\u0391 y ok', title: 'Zzz', tags: [] }),
    cand(259, { description: 'Listing text for the case: x \u0130\u03A3 y ok', title: 'Zzz', tags: [] }),
  ];
  for (const q of ['\u03B1\u02B0\u03C2', '\u03B1\u02B0\u03C3', '\u03B1\u03C3\u02B0\u03B1', '\u03B1\u03C2\u02B0\u03B1', '\u02B0\u03C3', '\u02B0\u03C2', '\u03B1\u2019\u03C2', '\u03B1\u03C3\u{E0100}\u03B1', 'i\u0307\u03C2', 'i\u0307\u03C3']) {
    add(`query-final-sigma-${[...q].map((c) => c.codePointAt(0).toString(16)).join('_')}`, ['filter:query', 'lowercase', 'final-sigma'], { query: q }, sigmaRows);
  }
  add('query-reordered-marks', ['filter:query', 'nfc'], { query: 'q̣̇' }, [cand(238, { description: 'q̣̇ reorder test text', title: 'Zzz', tags: [] })]);
  add('query-reordered-marks-nfd-input-rejected', ['filter:query', 'nfc', 'error'], { query: 'q̣̇' }, [cand(238, { description: 'q̣̇ reorder test text' })]);
  add('query-decomposed-rejected', ['filter:query', 'nfc', 'error'], { query: 'café' }, [cand(239)]);
  add('query-hangul-jamo-rejected', ['filter:query', 'nfc', 'error'], { query: '한' }, [cand(239)]);
  add('query-compat-ligature-ok', ['filter:query', 'nfc'], { query: 'ﬁ' }, [cand(239, { description: 'ﬁne print here ok' })]);
  add('query-120-units', ['filter:query', 'limit:query-length'], { query: 'b'.repeat(120) }, [cand(240, { description: 'b'.repeat(130) })]);
  add('query-121-units', ['filter:query', 'limit:query-length', 'error'], { query: 'b'.repeat(121) }, [cand(240)]);
  add('query-60-astral', ['filter:query', 'limit:query-length', 'utf16-units'], { query: '😀'.repeat(60) }, [cand(241, { description: '😀'.repeat(70) })]);
  add('query-61-astral', ['filter:query', 'limit:query-length', 'utf16-units', 'error'], { query: '😀'.repeat(61) }, [cand(241)]);
  add('query-control-char', ['filter:query', 'error'], { query: 'a\u0007b' }, [cand(242)]);
  add('query-del-char', ['filter:query', 'error'], { query: 'a\u007fb' }, [cand(242)]);
  add('query-c1-char', ['filter:query', 'error'], { query: 'a\u0085b' }, [cand(242)]);
  add('query-zwsp-format-char', ['filter:query', 'error'], { query: 'a​b' }, [cand(242)]);
  add('query-bom-format-char', ['filter:query', 'error'], { query: '﻿a' }, [cand(242)]);
  add('query-soft-hyphen-format-char', ['filter:query', 'error'], { query: 'a­b' }, [cand(242)]);
  add('query-line-separator-allowed', ['filter:query'], { query: 'a b' }, [cand(243, { description: 'text a b here ok' })]);
  add('query-nbsp-allowed', ['filter:query'], { query: 'a b' }, [cand(244, { description: 'text a b here ok' })]);
  add('query-private-use-allowed', ['filter:query'], { query: '' }, [cand(245, { description: 'text  here ok' })]);
  add('query-not-string', ['filter:query', 'error'], { query: 5 }, [cand(246)]);
  add('query-null', ['filter:query', 'error'], { query: null }, [cand(246)]);
}

// ---- 4. candidate disposition (skips, not errors) ---------------------------------------------------------
{
  const blockedN = (n) => Array.from({ length: n }, (_, i) => didFor(`blocked-${i}`));
  add('skip-unavailable', ['skip'], {}, [cand(300, { availability: 'unavailable' }), cand(301)]);
  add('skip-expired-equal-now', ['skip', 'boundary'], {}, [cand(302, { expiresAt: iso(NOW) }), cand(303, { expiresAt: iso(NOW + 1) }), cand(304, { expiresAt: iso(NOW - 1) })]);
  add('skip-tombstone', ['skip'], {}, [rawCand(305, null), cand(306)]);
  add('skip-conflicted', ['skip'], {}, [cand(307, {}, { conflicted: true, envelopes: [{}, {}], evidenceCids: ['cid-307', 'other'] }), cand(308)]);
  add('skip-own', ['skip'], {}, [cand(309, { ownerId: ME }), cand(310)]);
  add('skip-blocked', ['skip'], {}, [cand(311, { ownerId: OWNERS[1] }), cand(312, { ownerId: OWNERS[0] })], { blockedOwners: [OWNERS[1], OTHER_OWNER] });
  add('blocked-empty-list', ['skip'], {}, [cand(311, { ownerId: OWNERS[1] })], { blockedOwners: [] });
  add('blocked-2000-ok', ['limit:blocked'], {}, [cand(311, { ownerId: OWNERS[1] })], { blockedOwners: blockedN(2000) });
  add('blocked-2000-hit-last', ['limit:blocked', 'skip'], {}, [cand(311, { ownerId: OWNERS[1] })], { blockedOwners: [...blockedN(1999), OWNERS[1]] });
  add('blocked-2001', ['limit:blocked', 'error'], {}, [cand(311)], { blockedOwners: blockedN(2001) });
  add('blocked-invalid-entry', ['options', 'error'], {}, [cand(311)], { blockedOwners: ['not-a-did'] });
  add('blocked-short-entry', ['options', 'error'], {}, [cand(311)], { blockedOwners: ['did:key'] });
  add('blocked-not-array', ['options', 'error'], {}, [cand(311)], { blockedOwners: OWNERS[1] });
  add('blocked-entry-129-units', ['options', 'error'], {}, [cand(311)], { blockedOwners: [`did:key:${'x'.repeat(121)}`] });
  add('blocked-entry-128-units', ['options', 'did-key', 'error'], {}, [cand(311)], { blockedOwners: [`did:key:${'x'.repeat(120)}`] });
  add('blocked-undecodable-short', ['options', 'did-key', 'error'], {}, [cand(311)], { blockedOwners: ['did:key:zBlocked'] });
  add('blocked-wrong-multicodec-secp256k1', ['options', 'did-key', 'error'], {}, [cand(311)], { blockedOwners: ['did:key:zQ3shokFTS3brHcDQrn82RUDfCZESWL1ZdCEJwekUDPQiYBme'] });
  add('blocked-non-canonical-leading-1', ['options', 'did-key', 'error'], {}, [cand(311)], { blockedOwners: [`did:key:z1${OWNERS[1].slice(9)}`] });
  add('own-vs-listing-owner-case', ['skip'], {}, [cand(313, { ownerId: ME_CASE_TWIN })]);
  add('filters-after-skips-keep-order', ['skip', 'order'], { kind: 'sell' }, [cand(314, { availability: 'unavailable' }), cand(316), cand(315)]);
  add('input-contains-only-skips', ['skip'], {}, [rawCand(317, null), cand(318, { availability: 'unavailable' })]);
}

// ---- 5. ordering -------------------------------------------------------------------------------------------------------
{
  const owners = [OWNERS[4], OWNERS[2], OWNERS[5], OWNERS[1], OWNERS[0], OWNERS[6], OWNERS[3]];
  const rows = owners.map((ownerId, i) => cand(400 + i, { ownerId }));
  add('order-codepoint-vs-utf16', ['order:codepoint'], {}, rows);
  add('order-codepoint-vs-utf16-rev', ['order:codepoint', 'order-independence'], {}, [...rows].reverse());
  add('order-codepoint-pair', ['order:codepoint'], {}, [cand(407, { ownerId: OWNERS[4] }), cand(408, { ownerId: OWNERS[2] })]);
  add('order-owner-prefix', ['order:codepoint'], {}, [cand(409, { ownerId: OWNERS[1] }), cand(410, { ownerId: OWNERS[0] })]);
  add('order-same-owner-by-listing', ['order:codepoint'], {}, [cand(5), cand(3), cand(4), cand(1), cand(2)]);
  add('order-same-owner-by-listing-hex', ['order:codepoint'], {}, [cand(0xb), cand(0xa), cand(0x10), cand(0xf)]);
  add('order-owner-then-listing', ['order:codepoint'], {}, [cand(2, { ownerId: OWNERS[1] }), cand(1, { ownerId: OWNERS[1] }), cand(4, { ownerId: OWNERS[0] }), cand(3, { ownerId: OWNERS[0] })]);
  add('order-ignores-revision-and-cid', ['order:codepoint'], {}, [cand(2, { revision: 9 }, { cid: 'aaa', evidenceCids: ['aaa'] }), cand(1, { revision: 1 }, { cid: 'zzz', evidenceCids: ['zzz'] })]);
  add('revision-max-safe', ['revision'], {}, [cand(500, { revision: 2 ** 53 - 1 })]);
  add('output-fields-minimal', ['output'], { query: 'bicycle' }, [cand(501, { revision: 7 }, { cid: 'cid-with-details', evidenceCids: ['cid-with-details'] })]);
  add('observed-at-unused', ['output'], {}, [cand(502, {}, { observedAt: '0000-01-01T00:00:00.000Z' }), cand(503, {}, { observedAt: '9999-12-31T23:59:59.999Z' })]);
  add('envelopes-opaque', ['output'], {}, [cand(504, {}, { envelopes: [null], evidenceCids: ['cid-504'] }), cand(505, {}, { envelopes: [[1, 2], 'x'], evidenceCids: ['cid-505', 'cid-505'] })]);
}

// ---- 6. limits and precedence of failures -----------------------------------------------------------------------------------
{
  const many = (n) => Array.from({ length: n }, (_, i) => cand(1000 + i, { ownerId: didFor(`cand-${i}`) }));
  add('limit-128-ok', ['limit:candidates'], { kind: 'sell' }, many(128));
  add('limit-128-none-match', ['limit:candidates'], { kind: 'wanted' }, many(128));
  add('limit-129', ['limit:candidates', 'error'], {}, [...many(128), cand(2000)]);
  add('limit-129-empty-objects', ['limit:candidates', 'error'], {}, Array.from({ length: 129 }, () => ({})));
  add('limit-129-before-criteria', ['limit:candidates', 'precedence'], { nope: 1 }, Array.from({ length: 129 }, () => ({})));
  add('limit-129-before-options', ['limit:candidates', 'precedence'], {}, Array.from({ length: 129 }, () => ({})), { now: -1 });
  add('limit-129-before-undecodable-options-owner', ['limit:candidates', 'did-key', 'precedence'], {}, Array.from({ length: 129 }, () => ({})), { ownerId: 'did:key:me' });
  add('limit-129-before-aborted', ['limit:candidates', 'precedence'], {}, Array.from({ length: 129 }, () => ({})), { signal: 'aborted' });
  add('candidates-not-array-object', ['error'], {}, { 0: cand(1), length: 1 });
  add('candidates-not-array-null', ['error'], {}, null);
  add('candidates-not-array-string', ['error'], {}, 'abc');
  add('aborted-ok-input', ['signal'], {}, [cand(1)], { signal: 'aborted' });
  add('aborted-empty', ['signal'], {}, [], { signal: 'aborted' });
  add('aborted-before-candidate-validation', ['signal', 'precedence'], {}, [{ junk: true }], { signal: 'aborted' });
  add('aborted-before-undecodable-candidate-owner', ['signal', 'did-key', 'precedence'], {}, [rawCand(1, rawProjection(1, { ownerId: 'did:key:zA' }), { ownerId: 'did:key:zA' })], { signal: 'aborted' });
  add('aborted-after-criteria-validation', ['signal', 'precedence'], { nope: 1 }, [cand(1)], { signal: 'aborted' });
  add('aborted-after-options-validation', ['signal', 'precedence'], {}, [cand(1)], { signal: 'aborted', now: -1 });
  add('aborted-after-undecodable-options-owner', ['signal', 'did-key', 'precedence'], {}, [cand(1)], { signal: 'aborted', ownerId: 'did:key:me' });
  add('duplicate-pair', ['duplicate'], {}, [cand(1), cand(1)]);
  add('duplicate-pair-different-cid-rev', ['duplicate'], {}, [cand(1), cand(1, { revision: 2 }, { cid: 'other', evidenceCids: ['other'] })]);
  add('duplicate-pair-tombstoned', ['duplicate'], {}, [cand(1), rawCand(1, null)]);
  add('duplicate-pair-own-listing', ['duplicate'], {}, [cand(1, { ownerId: ME }), cand(1, { ownerId: ME })]);
  add('duplicate-pair-filtered-out', ['duplicate'], { kind: 'wanted' }, [cand(1), cand(1)]);
  add('duplicate-same-listing-other-owner-ok', ['duplicate'], {}, [cand(1, { ownerId: OWNERS[0] }), cand(1, { ownerId: OWNERS[1] })]);
  add('duplicate-same-owner-other-listing-ok', ['duplicate'], {}, [cand(1), cand(2)]);
  add('duplicate-before-later-invalid', ['duplicate', 'precedence'], {}, [cand(1), cand(1), { junk: true }]);
  add('invalid-before-later-duplicate', ['duplicate', 'precedence'], {}, [cand(1), { junk: true }, cand(1)]);
  add('duplicate-precedence-undecodable-did-fails-at-c2', ['duplicate', 'did-key', 'precedence'], {}, [rawCand(1, null, { ownerId: 'did:key:zDup' }), rawCand(1, null, { ownerId: 'did:key:zDup' })]);
  add('duplicate-then-missing-projection-key', ['duplicate', 'precedence'], {}, [cand(1), without(cand(1), 'projection')]);
  add('duplicate-before-own-projection-check', ['duplicate', 'precedence'], {}, [cand(1), rawCand(1, { junk: true })]);
  add('dup-detected-before-projection-invalid', ['duplicate', 'precedence'], {}, [cand(1), cand(1, {}, { projection: { junk: true } })]);
  add('duplicate-before-own-non-object-projection', ['duplicate', 'precedence'], {}, [cand(1), rawCand(1, 'not-an-object')]);
  add('duplicate-before-own-array-projection', ['duplicate', 'precedence'], {}, [cand(1), rawCand(1, [])]);
  add('first-invalid-of-many', ['precedence'], {}, [cand(1), cand(2, {}, { cid: '' }), { junk: true }]);
  add('invalid-after-skips', ['precedence'], {}, [cand(1, { availability: 'unavailable' }), { junk: true }]);
  add('invalid-in-skipped-own', ['precedence'], {}, [cand(1, { ownerId: ME }, { cid: '' })]);
  add('invalid-projection-in-blocked-owner', ['precedence'], {}, [rawCand(1, { ...rawProjection(1, { ownerId: OWNERS[1] }), title: 'x' }, { ownerId: OWNERS[1] })], { blockedOwners: [OWNERS[1]] });
}

// ---- 7. malformed criteria / options -------------------------------------------------------------------------------------------
{
  const ok = [cand(1)];
  for (const [name, criteria] of [
    ['unknown-key', { nope: 1 }], ['null', null], ['array', []], ['string', 'x'], ['number', 5], ['categoryId-uppercase', { categoryId: u7(900).toUpperCase() }], ['categoryId-v4', { categoryId: '0195aaaa-0000-4000-8000-000000000384' }],
    ['categoryId-not-string', { categoryId: 7 }], ['kind-invalid', { kind: 'trade' }], ['condition-invalid', { condition: 'mint' }], ['region-3', { regionCell: 'u4p' }], ['region-6', { regionCell: 'u4pru0' }], ['region-upper', { regionCell: 'U4PRU' }],
    ['region-bad-char-a', { regionCell: 'u4pa' }], ['region-bad-char-i', { regionCell: 'u4pi' }], ['region-bad-char-l', { regionCell: 'u4pl' }], ['region-bad-char-o', { regionCell: 'u4po' }], ['region-trailing-newline', { regionCell: 'u4pr\n' }],
    ['price-not-object', { price: 5 }], ['price-null', { price: null }], ['price-no-currency', { price: { min: '1' } }], ['price-lower-currency', { price: { currency: 'cad' } }], ['price-short-currency', { price: { currency: 'CA' } }],
    ['price-long-currency', { price: { currency: 'ABCDEFGHIJK' } }], ['price-digit-first-currency', { price: { currency: '1AD' } }], ['price-currency-trailing-newline', { price: { currency: 'CAD\n' } }], ['price-unknown-key', { price: { currency: 'CAD', extra: 1 } }],
    ['price-min-leading-zero', { price: { currency: 'CAD', min: '01' } }], ['price-min-negative', { price: { currency: 'CAD', min: '-1' } }], ['price-min-decimal', { price: { currency: 'CAD', min: '1.5' } }], ['price-min-empty', { price: { currency: 'CAD', min: '' } }],
    ['price-min-number', { price: { currency: 'CAD', min: 1 } }], ['price-min-79-digits', { price: { currency: 'CAD', min: '9'.repeat(79) } }], ['price-max-leading-zero', { price: { currency: 'CAD', max: '00' } }],
    ['price-min-gt-max', { price: { currency: 'CAD', min: '2', max: '1' } }], ['price-min-gt-max-len', { price: { currency: 'CAD', min: '10', max: '9' } }], ['price-min-gt-max-same-len', { price: { currency: 'CAD', min: '90', max: '89' } }],
    ['query-too-long', { query: 'x'.repeat(121) }], ['query-seven-keys', { query: 'a', categoryId: u7(900), kind: 'sell', condition: 'good', regionCell: 'u4pr', price: { currency: 'CAD' }, extra: 1 }],
  ]) add(`criteria-${name}`, ['validation', 'criteria'], criteria, ok);
  add('criteria-all-six-keys-ok', ['criteria'], { query: 'bicycle', categoryId: u7(900), kind: 'sell', condition: 'good', regionCell: 'u4pr', price: { currency: 'CAD', min: '1', max: '1000' } }, ok);
  add('criteria-price-min-eq-max-ok', ['criteria'], { price: { currency: 'CAD', min: '100', max: '100' } }, ok);
  add('criteria-price-len-order-ok', ['criteria'], { price: { currency: 'CAD', min: '9', max: '10' } }, ok);
  for (const [name, options] of [
    ['now-negative', { now: -1 }], ['now-fraction', { now: 1.5 }], ['now-max', { now: 8_640_000_000_000_000 }], ['now-above-max', { now: 8_640_000_000_000_001 }], ['now-zero', { now: 0 }], ['now-string', { now: '5' }], ['now-null', { now: null }],
    ['owner-short', { ownerId: 'did:key' }], ['owner-9', { ownerId: 'did:key:z' }], ['owner-8', { ownerId: 'did:key:' }], ['owner-no-prefix', { ownerId: 'did:web:example' }], ['owner-128', { ownerId: `did:key:${'x'.repeat(120)}` }], ['owner-129', { ownerId: `did:key:${'x'.repeat(121)}` }],
    ['owner-undecodable-short', { ownerId: 'did:key:me' }],
    ['owner-non-base58-chars', { ownerId: `did:key:z6Mk${'0OIl'.repeat(11)}` }],
    ['owner-wrong-multicodec-secp256k1', { ownerId: 'did:key:zQ3shokFTS3brHcDQrn82RUDfCZESWL1ZdCEJwekUDPQiYBme' }],
    ['owner-wrong-multicodec-x25519', { ownerId: 'did:key:z6LSbysY2xFMRpGMhb7tFTLMpeuPRaqaWM1yECx2AtzE3KCc' }],
    ['owner-non-canonical-leading-1', { ownerId: `did:key:z1${ME.slice(9)}` }],
    ['owner-fragment', { ownerId: `${ME}#key-1` }],
    ['owner-trailing-space', { ownerId: `${ME} ` }],
    ['owner-trailing-newline', { ownerId: `${ME}\n` }],
    ['owner-astral-68-points-128-units', { ownerId: `did:key:${'\u{10000}'.repeat(60)}` }], ['owner-astral-69-points-130-units', { ownerId: `did:key:${'\u{10000}'.repeat(61)}` }],
    ['owner-astral-128-points', { ownerId: `did:key:${'\u{10000}'.repeat(120)}` }], ['owner-astral-129-points', { ownerId: `did:key:${'\u{10000}'.repeat(121)}` }],
    ['owner-not-string', { ownerId: 7 }], ['unknown-option', { extra: true }], ['signal-aborted', { signal: 'aborted' }],
  ]) add(`options-${name}`, ['validation', 'options'], {}, ok, options);
  add('options-now-max-everything-expired', ['options'], {}, [cand(1, { expiresAt: '9999-12-31T23:59:59.999Z' })], { now: 8_640_000_000_000_000 });
  add('options-now-zero-expiry-epoch', ['options', 'boundary'], {}, [cand(1, { expiresAt: '1970-01-01T00:00:00.000Z' }), cand(2, { expiresAt: '1970-01-01T00:00:00.001Z' })], { now: 0 });
  add('options-now-before-epoch-expiry', ['options', 'timestamp'], {}, [cand(1, { expiresAt: '1969-12-31T23:59:59.999Z' }), cand(2, { expiresAt: '0000-01-01T00:00:00.000Z' }), cand(3, { expiresAt: '0001-01-01T00:00:00.000Z' })], { now: 0 });
}

// ---- 8. malformed candidates (all -> VALIDATION_FAILED) --------------------------------------------------------------------------------
{
  const good = cand(1);
  const bad = (id, covers, c) => add(`bad-candidate-${id}`, ['validation', 'candidate', ...covers], {}, [c]);
  const badOwnerBoth = (id, ownerId) => bad(id, ['owner', 'did-key'], { ...good, ownerId, projection: { ...good.projection, ownerId } });
  for (const key of Object.keys(good)) bad(`missing-${key}`, ['missing-key'], without(good, key));
  bad('extra-key', ['extra-key'], { ...good, extra: 1 });
  bad('not-object-null', ['type'], null);
  bad('not-object-array', ['type'], [good]);
  bad('not-object-string', ['type'], 'x');
  bad('owner-no-prefix', ['owner'], { ...good, ownerId: 'did:web:example.com' });
  bad('owner-short', ['owner'], { ...good, ownerId: 'did:key:' });
  bad('owner-129', ['owner'], { ...good, ownerId: `did:key:${'x'.repeat(121)}` });
  bad('owner-not-string', ['owner'], { ...good, ownerId: 5 });
  badOwnerBoth('owner-undecodable-short', 'did:key:zA');
  badOwnerBoth('owner-non-base58-chars', `did:key:z6Mk${'0OIl'.repeat(11)}`);
  badOwnerBoth('owner-wrong-multicodec-secp256k1', 'did:key:zQ3shokFTS3brHcDQrn82RUDfCZESWL1ZdCEJwekUDPQiYBme');
  badOwnerBoth('owner-wrong-multicodec-x25519', 'did:key:z6LSbysY2xFMRpGMhb7tFTLMpeuPRaqaWM1yECx2AtzE3KCc');
  badOwnerBoth('owner-non-canonical-leading-1', `did:key:z1${OWNERS[0].slice(9)}`);
  badOwnerBoth('owner-fragment', `${OWNERS[0]}#k`);
  badOwnerBoth('owner-trailing-newline', `${OWNERS[0]}\n`);
  bad('owner-tombstone-undecodable', ['owner', 'did-key'], rawCand(1, null, { ownerId: 'did:key:zTombstone' }));
  bad('listing-v4', ['listing-id'], { ...good, listingId: '0195aaaa-0000-4000-8000-000000000001' });
  bad('listing-uppercase', ['listing-id'], { ...good, listingId: good.listingId.toUpperCase() });
  bad('listing-bad-variant', ['listing-id'], { ...good, listingId: '0195aaaa-0000-7000-c000-000000000001' });
  bad('listing-short', ['listing-id'], { ...good, listingId: '0195aaaa-0000-7000-8000-00000000001' });
  bad('listing-trailing-newline', ['listing-id'], { ...good, listingId: `${good.listingId}\n` });
  bad('revision-zero', ['revision'], { ...good, remoteRevision: 0 });
  bad('revision-negative', ['revision'], { ...good, remoteRevision: -1 });
  bad('revision-fraction', ['revision'], { ...good, remoteRevision: 1.5 });
  bad('revision-unsafe', ['revision'], { ...good, remoteRevision: 2 ** 53 });
  bad('revision-string', ['revision'], { ...good, remoteRevision: '1' });
  bad('cid-empty', ['cid'], { ...good, cid: '', evidenceCids: [''] });
  bad('cid-201', ['cid'], { ...good, cid: 'c'.repeat(201), evidenceCids: ['c'.repeat(201)] });
  add('candidate-cid-200-ok', ['validation', 'candidate', 'cid'], {}, [{ ...good, cid: 'c'.repeat(200), evidenceCids: ['c'.repeat(200)] }]);
  bad('cid-not-string', ['cid'], { ...good, cid: 5 });
  bad('envelopes-empty', ['envelopes'], { ...good, envelopes: [], evidenceCids: [] });
  bad('envelopes-3', ['envelopes'], { ...good, envelopes: [{}, {}, {}], evidenceCids: ['cid-1', 'cid-1', 'cid-1'] });
  bad('envelopes-not-array', ['envelopes'], { ...good, envelopes: {} });
  bad('evidence-len-mismatch-1-2', ['evidence'], { ...good, envelopes: [{}], evidenceCids: ['cid-1', 'cid-1'] });
  bad('evidence-len-mismatch-2-1', ['evidence'], { ...good, envelopes: [{}, {}], evidenceCids: ['cid-1'] });
  bad('evidence-first-not-cid', ['evidence'], { ...good, evidenceCids: ['other'] });
  bad('evidence-empty-cid', ['evidence'], { ...good, evidenceCids: [''] });
  bad('evidence-not-array', ['evidence'], { ...good, evidenceCids: 'cid-1' });
  bad('evidence-conflict-flag-false-differing', ['evidence'], { ...good, envelopes: [{}, {}], evidenceCids: ['cid-1', 'other'], conflicted: false });
  bad('evidence-conflict-flag-true-identical', ['evidence'], { ...good, envelopes: [{}, {}], evidenceCids: ['cid-1', 'cid-1'], conflicted: true });
  bad('evidence-conflict-flag-true-single', ['evidence'], { ...good, conflicted: true });
  bad('conflicted-not-bool', ['evidence'], { ...good, conflicted: 'false' });
  add('candidate-two-identical-evidence-not-conflicted-ok', ['validation', 'candidate', 'evidence'], {}, [{ ...good, envelopes: [{}, {}], evidenceCids: ['cid-1', 'cid-1'] }]);
  bad('observed-at-no-ms', ['observed-at'], { ...good, observedAt: '2026-11-26T00:00:00Z' });
  bad('observed-at-offset', ['observed-at'], { ...good, observedAt: '2026-11-26T00:00:00.000+00:00' });
  bad('observed-at-feb-30', ['observed-at'], { ...good, observedAt: '2026-02-30T00:00:00.000Z' });
  bad('observed-at-hour-24', ['observed-at'], { ...good, observedAt: '2026-11-26T24:00:00.000Z' });
  bad('observed-at-sec-60', ['observed-at'], { ...good, observedAt: '2026-11-26T23:59:60.000Z' });
  bad('observed-at-month-13', ['observed-at'], { ...good, observedAt: '2026-13-01T00:00:00.000Z' });
  bad('observed-at-lowercase-t', ['observed-at'], { ...good, observedAt: '2026-11-26t00:00:00.000Z' });
  bad('observed-at-not-string', ['observed-at'], { ...good, observedAt: 5 });
  add('candidate-observed-at-leap-day-ok', ['validation', 'candidate', 'observed-at'], {}, [{ ...good, observedAt: '2024-02-29T12:00:00.000Z' }]);
  bad('observed-at-non-leap-feb-29', ['observed-at'], { ...good, observedAt: '2026-02-29T00:00:00.000Z' });
  bad('observed-at-1900-feb-29', ['observed-at'], { ...good, observedAt: '1900-02-29T00:00:00.000Z' });
  add('candidate-observed-at-2000-feb-29-ok', ['validation', 'candidate', 'observed-at'], {}, [{ ...good, observedAt: '2000-02-29T00:00:00.000Z' }]);
  bad('projection-undefined-like-missing', ['projection'], without(good, 'projection'));
  bad('projection-array', ['projection'], { ...good, projection: [] });
  bad('projection-string', ['projection'], { ...good, projection: 'x' });
  bad('projection-owner-binding', ['binding'], { ...good, projection: { ...good.projection, ownerId: OWNERS[1] } });
  bad('projection-owner-undecodable', ['projection-schema', 'did-key'], { ...good, projection: { ...good.projection, ownerId: 'did:key:zUndecodable' } });
  bad('projection-listing-binding', ['binding'], { ...good, projection: { ...good.projection, listingId: u7(77) } });
  bad('projection-revision-binding', ['binding'], { ...good, projection: { ...good.projection, revision: 2 } });
  // projection (public listing) schema violations
  const pbad = (id, mutate) => { const p = JSON.parse(JSON.stringify(good.projection)); mutate(p); bad(`projection-${id}`, ['projection-schema'], { ...good, projection: p }); };
  pbad('extra-key', (p) => { p.extra = 1; });
  for (const key of Object.keys(good.projection)) pbad(`missing-${key}`, (p) => { delete p[key]; });
  pbad('kind-invalid', (p) => { p.kind = 'trade'; });
  pbad('title-2-points', (p) => { p.title = 'ab'; });
  pbad('title-121-points', (p) => { p.title = 'x'.repeat(121); });
  pbad('title-nfd', (p) => { p.title = 'Café stand'; });
  pbad('title-control', (p) => { p.title = 'Bad\u0007 title'; });
  pbad('title-format-char', (p) => { p.title = 'Bad​ title'; });
  pbad('title-241-units', (p) => { p.title = '\u{10000}'.repeat(121); });
  pbad('title-not-string', (p) => { p.title = 5; });
  for (const [name, d] of [['9-points', 'x'.repeat(9)], ['5001-points', 'x'.repeat(5001)], ['10001-units', 'x'.repeat(10001)], ['not-string', 7]]) pbad(`description-${name}`, (p) => { p.description = d; });
  pbad('category-v4', (p) => { p.categoryId = '0195aaaa-0000-4000-8000-000000000384'; });
  pbad('condition-invalid', (p) => { p.condition = 'mint'; });
  pbad('tags-11', (p) => { p.tags = Array.from({ length: 11 }, (_, i) => `tag${i}`); });
  pbad('tags-not-array', (p) => { p.tags = 'bike'; });
  pbad('tag-1-point', (p) => { p.tags = ['a']; });
  pbad('tag-31-points', (p) => { p.tags = ['x'.repeat(31)]; });
  pbad('tag-nfd', (p) => { p.tags = ['café']; });
  pbad('tag-control', (p) => { p.tags = ['a\u0000b']; });
  pbad('tag-not-string', (p) => { p.tags = [5]; });
  pbad('locale-1-unit', (p) => { p.locale = 'e'; });
  pbad('locale-36-units', (p) => { p.locale = 'e'.repeat(36); });
  pbad('region-3', (p) => { p.regionCell = 'u4p'; });
  pbad('region-6', (p) => { p.regionCell = 'u4pru0'; });
  pbad('region-upper', (p) => { p.regionCell = 'U4PRU'; });
  pbad('barter-string', (p) => { p.barterOptIn = 'false'; });
  pbad('availability-invalid', (p) => { p.availability = 'sold'; });
  pbad('value-negative', (p) => { p.value.amount = '-1'; });
  pbad('value-leading-zero', (p) => { p.value.amount = '01'; });
  pbad('value-79-digits', (p) => { p.value.amount = '9'.repeat(79); });
  pbad('value-currency-lower', (p) => { p.value.currency = 'cad'; });
  pbad('value-currency-2', (p) => { p.value.currency = 'CA'; });
  pbad('value-currency-11', (p) => { p.value.currency = 'ABCDEFGHIJK'; });
  pbad('value-extra-key', (p) => { p.value.extra = 1; });
  pbad('value-missing-amount', (p) => { delete p.value.amount; });
  pbad('value-not-object', (p) => { p.value = 5; });
  pbad('value-null', (p) => { p.value = null; });
  pbad('sell-without-value', (p) => { delete p.value; });
  pbad('giveaway-without-condition', (p) => { p.kind = 'giveaway'; delete p.condition; });
  pbad('sell-without-condition', (p) => { delete p.condition; });
  pbad('expires-no-ms', (p) => { p.expiresAt = '2026-11-26T00:01:00Z'; });
  pbad('expires-not-string', (p) => { p.expiresAt = 5; });
  pbad('revision-zero', (p) => { p.revision = 0; });
  pbad('owner-prefix', (p) => { p.ownerId = 'x'; });
  pbad('keys-16', (p) => { p.a = 1; p.b = 2; });
  add('candidate-wanted-without-condition-ok', ['validation', 'candidate'], {}, [cand(1, { kind: 'wanted' })]);
  add('candidate-giveaway-with-value-ok', ['validation', 'candidate'], {}, [cand(1, { kind: 'giveaway', value: { amount: '0', currency: 'EUR' } })]);
  add('candidate-wanted-with-condition-ok', ['validation', 'candidate'], {}, [cand(1, { kind: 'wanted', condition: 'new' })]);
  add('candidate-tags-10-ok', ['validation', 'candidate'], {}, [cand(1, { tags: Array.from({ length: 10 }, (_, i) => `tag${i}`) })]);
  add('candidate-title-120-points-ok', ['validation', 'candidate', 'limit:title'], { query: 'x' }, [cand(1, { title: 'x'.repeat(120) })]);
  add('candidate-title-120-astral-points-ok', ['validation', 'candidate', 'limit:title', 'code-points'], { query: '\u{10000}' }, [cand(1, { title: '\u{10000}'.repeat(120) })]);
  add('candidate-title-3-points-ok', ['validation', 'candidate', 'limit:title'], {}, [cand(1, { title: 'abc' })]);
  add('candidate-description-5000-points-ok', ['validation', 'candidate', 'limit:description'], {}, [cand(1, { description: 'd'.repeat(5000) })]);
  add('candidate-description-10-points-ok', ['validation', 'candidate', 'limit:description'], {}, [cand(1, { description: 'd'.repeat(10) })]);
  add('candidate-description-astral-4000-ok', ['validation', 'candidate', 'limit:description', 'code-points'], {}, [cand(1, { description: '\u{10000}'.repeat(5000) })]);
  add('candidate-description-with-control-ok', ['validation', 'candidate', 'description-not-cleaned'], { query: 'x' }, [cand(1, { description: 'with\u0007 control and x char' })]);
  add('candidate-description-with-format-ok', ['validation', 'candidate', 'description-not-cleaned'], {}, [cand(1, { description: 'with​ format char here' })]);
  add('candidate-tag-30-points-ok', ['validation', 'candidate', 'limit:tag'], {}, [cand(1, { tags: ['x'.repeat(30)] })]);
  add('candidate-tag-2-points-ok', ['validation', 'candidate', 'limit:tag'], {}, [cand(1, { tags: ['xy'] })]);
  add('candidate-locale-35-ok', ['validation', 'candidate'], {}, [cand(1, { locale: 'e'.repeat(35) })]);
  add('candidate-locale-2-ok', ['validation', 'candidate'], {}, [cand(1, { locale: 'en' })]);
  add('candidate-value-78-digits-ok', ['validation', 'candidate'], {}, [cand(1, { value: { amount: '9'.repeat(78), currency: 'ABCDEFGHI0' } })]);
  add('candidate-year-0000-expiry', ['validation', 'candidate', 'timestamp'], {}, [cand(1, { expiresAt: '0000-12-31T23:59:59.999Z' })], { now: 0 });
  add('candidate-year-9999-expiry', ['validation', 'candidate', 'timestamp'], {}, [cand(1, { expiresAt: '9999-12-31T23:59:59.999Z' })]);
  badOwnerBoth('owner-128-units', `did:key:${'x'.repeat(120)}`);
  badOwnerBoth('owner-128-points-astral', `did:key:${'\u{10000}'.repeat(120)}`);
  bad('owner-129-points-astral', ['owner', 'code-points'], { ...good, ownerId: `did:key:${'\u{10000}'.repeat(121)}` });
  add('candidate-cid-200-points-astral-ok', ['validation', 'candidate', 'cid', 'code-points'], {}, [{ ...good, cid: '\u{1F600}'.repeat(200), evidenceCids: ['\u{1F600}'.repeat(200)] }]);
  bad('cid-201-points-astral', ['cid', 'code-points'], { ...good, cid: '\u{1F600}'.repeat(201), evidenceCids: ['\u{1F600}'.repeat(201)] });
  add('candidate-locale-35-points-astral-ok', ['validation', 'candidate', 'code-points'], {}, [cand(1, { locale: '\u{1F600}'.repeat(35) })]);
  pbad('locale-36-points-astral', (p) => { p.locale = '\u{1F600}'.repeat(36); });
  pbad('locale-1-point-astral', (p) => { p.locale = '\u{1F600}'; });
  add('candidate-projection-owner-129-points-astral', ['validation', 'candidate', 'code-points'], {}, [(() => { const o = `did:key:${'\u{10000}'.repeat(121)}`; const c = cand(1); return { ...c, ownerId: o, projection: { ...c.projection, ownerId: o } }; })()]);
}

// ---- 9. seeded random mixtures (many matches, all filters, shuffled input) ----------------------------------------------------------------------
for (let i = 0; i < 170; i++) {
  const count = 1 + ri(10);
  const rows = Array.from({ length: count }, (_, k) => {
    const kind = pick(['sell', 'sell', 'wanted', 'giveaway']);
    const o = {
      kind, ownerId: pick(OWNERS), title: `${pick(TITLES)} ${k + 1}`, description: pick(DESCRIPTIONS), categoryId: u7(pick([900, 900, 901])), tags: pick(TAGS), regionCell: pick(['u4pru', 'u4pru', 'u4prv', 'u4pr', 'c2b2']),
      availability: pick(['available', 'available', 'available', 'available', 'available', 'unavailable']), expiresAt: iso(NOW + pick([-1, 0, 1, 60000, 60000, 86400000, 86400000])),
    };
    if (kind !== 'wanted') o.condition = pick(['new', 'good', 'good', 'poor']);
    if (kind === 'sell' || ri(2) === 0) o.value = { amount: pick(['0', '99', '100', '100', '101', '9007199254740993', '9'.repeat(78)]), currency: pick(['CAD', 'CAD', 'CAD', 'USD']) };
    return cand(k + 1, o);
  });
  for (let k = rows.length - 1; k > 0; k--) { const j = ri(k + 1); [rows[k], rows[j]] = [rows[j], rows[k]]; }
  const criteria = {};
  const makers = {
    query: () => { criteria.query = pick(QUERIES); },
    kind: () => { criteria.kind = pick(['sell', 'sell', 'wanted', 'giveaway']); },
    condition: () => { criteria.condition = pick(['new', 'good', 'good']); },
    category: () => { criteria.categoryId = u7(900); },
    region: () => { criteria.regionCell = pick(['u4pr', 'u4pru', 'u4pru', 'c2b2']); },
    price: () => {
      criteria.price = { currency: pick(['CAD', 'CAD', 'CAD', 'USD']) };
      if (ri(3) !== 0) criteria.price.min = pick(['0', '99', '100']);
      if (ri(3) !== 0) criteria.price.max = pick(['100', '101', '9'.repeat(78)]);
    },
  };
  const names = Object.keys(makers);
  for (let f = ri(3); f > 0; f--) { const n = names.splice(ri(names.length), 1)[0]; makers[n](); }
  const options = {};
  if (ri(3) === 0) options.blockedOwners = [pick(OWNERS)];
  if (ri(30) === 0) options.signal = 'aborted';
  add(`random-${i}`, ['random', 'mixture'], criteria, rows, options);
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
function gitCommit(files) {
  try { return execFileSync('git', ['log', '-1', '--format=%H', '--', ...files], { cwd: repoRoot, encoding: 'utf8' }).trim() || 'uncommitted'; } catch { return 'unknown'; }
}
const sourceFiles = ['packages/blindmatch/src/local_matching/matcher/index.ts', 'packages/blindmatch/src/intents/local/index.ts', 'packages/discovery/src/search/index.ts', 'packages/kernel/src/validation/schemas.ts', 'packages/kernel/src/ids/did-key.ts', 'packages/kernel/src/ids/uuidv7.ts'];
const generatorFiles = ['protocol/tools/vectorgen/blindmatch/gen-local-matcher-vectors.mjs'];
const casesJson = cases.map((c) => JSON.stringify(c));
const header = {
  suite: 'blindmatch-local-matcher',
  version: 1,
  synthetic: true,
  source: {
    files: sourceFiles.map((p) => ({ path: p, sha256: sha256(readFileSync(path.join(repoRoot, p))) })),
    gitCommit: gitCommit(sourceFiles),
    generator: generatorFiles.map((p) => ({ path: p, sha256: sha256(readFileSync(path.join(repoRoot, p))) })),
    casesSha256: sha256(`[${casesJson.join(',')}]`),
    note: `Synthetic data only. now = ${NOW} (Date.UTC(2026,10,26)). options.signal is the string "aborted" for an already-aborted AbortSignal. expect = {ok:true,value} | {ok:false,code} with the AppError code.`,
  },
  caseCount: cases.length,
};
const head = JSON.stringify(header).slice(0, -1);
const output = `${head},"cases":[\n${casesJson.join(',\n')}\n]}\n`;

// `source.gitCommit` is provenance only (depends on commit history); --check compares all content hashes & cases.
const withoutGitCommit = (text) => {
  const d = JSON.parse(text);
  delete d.source.gitCommit;
  return JSON.stringify(d);
};

const args = process.argv.slice(2);
if (args[0] === '--out') writeFileSync(args[1], output);
else if (args[0] === '--check') {
  const same = withoutGitCommit(readFileSync(args[1], 'utf8')) === withoutGitCommit(output);
  process.stderr.write(same ? `OK ${cases.length} cases identical\n` : 'DIFFERENT: regenerate with --out\n');
  process.exit(same ? 0 : 1);
} else process.stdout.write(output);
