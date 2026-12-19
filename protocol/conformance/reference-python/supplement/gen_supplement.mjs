#!/usr/bin/env node
// Supplemental conformance cases for CR-PROTO-0004 / CR-PROTO-0005 (inputs the committed vectors do not contain).
//
// Like protocol/tools/vectorgen/*, it calls the repository's TypeScript code (the oracle for existing behaviour) and records what
// it returned, in the case format of the committed vector files:
//   cycle-supplement.json  {id, covers, input:{op:'discover', now, edges, options, clock}, expect:{result|error}}
//   local-supplement.json  {id, covers, input:{criteria, candidates, options}, expect:{ok:true,value}|{ok:false,code}}
// A case with `knownDivergence` records an input on which the specification (Proposed strictness or code-point semantics) and the
// TS code intentionally differ; run_vectors.py expects the Python reference to DISAGREE with `expect` on those and reports them separately.
//
//   node gen_supplement.mjs --out-dir DIR      write both files        node gen_supplement.mjs --check DIR   exit 1 unless identical
// Prerequisites: Node >= 22.18 and `corepack pnpm install --frozen-lockfile` once (workspace links for the blindmatch case).
import { register } from 'node:module';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../../..');
// The matcher needs the pnpm workspace links; import it BEFORE registering the zero-install resolver that the Mutiny engine uses.
const { matchLocalCandidates } = await import(`file://${repoRoot}/packages/blindmatch/src/local_matching/matcher/index.ts`);
register(new URL(`file://${repoRoot}/protocol/tools/vectorgen/mutiny/resolve.mjs`));
const { discoverCycles } = await import(`file://${repoRoot}/packages/mutiny/src/cycle_matching/index.ts`);

const NOW = 2_000_000_000_000, DAY = 86_400_000;
const edge = (g, r, o = {}) => ({ giverId: g, receiverId: r, inventoryItemId: `item:${g.slice(0, 16)}`, listingCid: `listing:${g.slice(0, 16)}`, wantCid: `want:${r.slice(0, 16)}`, valueMinor: '100', currency: 'CAD', distanceBucket: 0, wantCreatedAt: NOW - DAY, ...o });
const makeClock = (c) => (c.kind === 'zero' ? () => 0 : (() => { throw new Error('clock'); })());
const failure = (e) => ({ error: { type: e.constructor.name, message: e.message } });

const cycleCases = [];
async function cyc(id, covers, edges, options = {}, extra = {}) {
  const now = extra.now ?? NOW;
  const input = { op: 'discover', now, edges, options, clock: { kind: 'zero' } };
  let expect;
  try {
    const r = await discoverCycles(edges, { now, ...options, monotonicNow: makeClock(input.clock) });
    expect = { result: { suggestions: r.suggestions, inputHash: r.inputHash, stats: r.stats } };
  } catch (e) { expect = failure(e); }
  cycleCases.push({ id, covers, input, expect, ...(extra.knownDivergence ? { knownDivergence: extra.knownDivergence } : {}) });
}
const A = '\u{1F600}';                      // supplementary character: 2 UTF-16 units
// ---- id length: accept side (the committed id-* vectors derive item ids from the giver id and only exercise rejection)
for (const [label, id] of [['512-units-ascii', 'a'.repeat(512)], ['513-units-ascii', 'a'.repeat(513)], ['256-astral', A.repeat(256)], ['257-astral', A.repeat(257)]]) {
  await cyc(`supp-id-${label}`, ['id-length', 'accept-side'], [edge(id, 'b', { inventoryItemId: 'item-a', listingCid: 'l-a', wantCid: 'w-b' }), edge('b', id, { wantCid: 'w-a', inventoryItemId: 'item-b', listingCid: 'l-b' })]);
}
// ---- null options mean "default" (four options); null localPrincipal is invalid
const ring = [edge('a', 'b'), edge('b', 'a')];
await cyc('supp-null-lmax', ['options-null'], ring, { lmax: null });
await cyc('supp-null-all-four', ['options-null'], ring, { lmax: null, expansionBudget: null, timeBudgetMs: null, maxSuggestions: null });
await cyc('supp-explicit-defaults-same-hash', ['options-null', 'input-hash'], ring, { lmax: 5, expansionBudget: 100000, timeBudgetMs: 250, maxSuggestions: 500 });
await cyc('supp-null-local-principal', ['options-null'], ring, { localPrincipal: null });
await cyc('supp-null-now-is-error', ['options-null'], ring, {}, { now: null });
await cyc('supp-float-token-integers', ['numbers'], ring, { lmax: 5.0, maxSuggestions: 1e0 });
await cyc('supp-fractional-lmax', ['numbers'], ring, { lmax: 2.5 });
await cyc('supp-string-lmax', ['numbers'], ring, { lmax: '5' });
// ---- want timestamp boundary
await cyc('supp-want-created-at-equals-now', ['timestamp'], [edge('a', 'b', { wantCreatedAt: NOW }), edge('b', 'a', { wantCreatedAt: NOW })]);
await cyc('supp-want-created-at-now-plus-one', ['timestamp'], [edge('a', 'b', { wantCreatedAt: NOW + 1 }), edge('b', 'a')]);
await cyc('supp-now-max-safe', ['now'], [edge('a', 'b', { wantCreatedAt: 0 }), edge('b', 'a', { wantCreatedAt: 0 })], {}, { now: Number.MAX_SAFE_INTEGER });
// ---- unknown edge members: TS accepts, copies and hashes them (Proposed: reject, CRP-CYC-012, KD-30)
await cyc('supp-unknown-edge-member', ['unknown-member'], [edge('a', 'b', { extra: 1 }), edge('b', 'a')], {}, { knownDivergence: 'KD-30' });
// ---- receiverOfferingListingCid is not validated beyond equality (CRP-CYC-013, KD-31)
await cyc('supp-offer-matching', ['offer'], [edge('a', 'b', { receiverOfferingListingCid: 'listing:b' }), edge('b', 'a')]);
await cyc('supp-offer-number-drops-ring', ['offer'], [edge('a', 'b', { receiverOfferingListingCid: 5 }), edge('b', 'a')]);
await cyc('supp-offer-null-drops-ring', ['offer'], [edge('a', 'b', { receiverOfferingListingCid: null }), edge('b', 'a')]);
// ---- JS coercion artefact: one-element array passes the currency regex (CRP-CYC-014, KD-31)
await cyc('supp-currency-array-coerced', ['coercion'], [edge('a', 'b', { currency: ['CAD'] }), edge('b', 'a', { currency: ['CAD'] })], {}, { knownDivergence: 'KD-31' });

const localCases = [];
const NOW_L = 1795651200000;
const lid = (n) => `0195aaaa-0000-7000-8000-${String(n).padStart(12, '0')}`;
const proj = (n, over = {}) => ({ listingId: lid(n), ownerId: 'did:key:zA', revision: 1, kind: 'sell', title: 'Bicycle ' + n, description: 'A public description for testing.', categoryId: lid(900), condition: 'good', tags: ['bike'], locale: 'en', regionCell: 'u4pru', barterOptIn: false, availability: 'available', value: { amount: '100', currency: 'CAD' }, expiresAt: '2026-11-26T00:01:00.000Z', ...over });
const clean = (o) => JSON.parse(JSON.stringify(o));      // drops `undefined` members like the JSON file does
const cand = (n, p = {}, c = {}) => clean({ ownerId: 'did:key:zA', listingId: lid(n), remoteRevision: 1, cid: 'c' + n, envelopes: [{ synthetic: true }], projection: p === null ? null : proj(n, p), observedAt: '2026-11-25T23:59:59.000Z', conflicted: false, evidenceCids: ['c' + n], ...c });
function loc(id, covers, criteria, candidates, options = {}, extra = {}) {
  const input = { criteria, candidates, options: { ownerId: 'did:key:zMe', now: NOW_L, ...options } };
  const r = matchLocalCandidates(criteria, candidates, input.options);
  const expect = r.ok ? { ok: true, value: r.value } : { ok: false, code: r.error.code };
  localCases.push({ id, covers, input, expect, ...(extra.knownDivergence ? { knownDivergence: extra.knownDivergence } : {}) });
}
loc('supp-price-currency-only', ['filter:price'], { price: { currency: 'CAD' } }, [cand(1)]);
loc('supp-price-currency-only-other', ['filter:price'], { price: { currency: 'USD' } }, [cand(1)]);
loc('supp-price-min-only', ['filter:price'], { price: { currency: 'CAD', min: '100' } }, [cand(1)]);
loc('supp-price-78-digit-bound', ['filter:price'], { price: { currency: 'CAD', min: '1'.repeat(78) } }, [cand(1)]);
loc('supp-query-null-invalid', ['filter:query'], { query: null }, [cand(1)]);
loc('supp-query-trailing-space-no-tags', ['filter:query', 'haystack-join'], { query: 'testing. ' }, [cand(1, { tags: [] })]);
loc('supp-query-trailing-space-with-tag', ['filter:query', 'haystack-join'], { query: 'testing. ' }, [cand(1)]);
loc('supp-query-single-space', ['filter:query'], { query: ' ' }, [cand(1)]);
loc('supp-query-u0130-matches-title', ['filter:query', 'lowercase'], { query: 'İ' }, [cand(1, { title: 'Biİke' })]);
loc('supp-query-i-dot-matches-u0130-title', ['filter:query', 'lowercase'], { query: 'i̇' }, [cand(1, { title: 'Biİke' })]);
loc('supp-tags-duplicates-allowed', ['projection-schema'], {}, [cand(1, { tags: ['bike', 'bike'] })]);
loc('supp-locale-one-astral-too-short', ['code-points'], {}, [cand(1, { locale: '\u{10000}' })]);
loc('supp-locale-two-astral-ok', ['code-points'], {}, [cand(1, { locale: '\u{10000}\u{10000}' })]);
loc('supp-title-two-astral-too-short', ['code-points'], {}, [cand(1, { title: '\u{10000}\u{10000}' })]);
loc('supp-description-nine-astral-too-short', ['code-points'], {}, [cand(1, { description: '\u{10000}'.repeat(9) })]);
loc('supp-description-ten-astral-ok', ['code-points'], {}, [cand(1, { description: '\u{10000}'.repeat(10) })]);
loc('supp-envelope-elements-opaque', ['envelopes'], {}, [cand(1, {}, { envelopes: [null, 5], evidenceCids: ['c1', 'c1'] })]);
loc('supp-blocked-duplicates-ok', ['limit:blocked'], {}, [cand(1)], { blockedOwners: ['did:key:zA', 'did:key:zA'] });
loc('supp-blocked-null-invalid', ['limit:blocked'], {}, [cand(1)], { blockedOwners: null });
loc('supp-options-null-invalid', ['options'], {}, [cand(1)], { ownerId: null });
loc('supp-wanted-no-condition-ok', ['projection-schema'], {}, [cand(1, { kind: 'wanted', condition: undefined })]);
loc('supp-sell-without-value-invalid', ['projection-schema'], {}, [cand(1, { value: undefined })]);
loc('supp-value-minus-zero-invalid', ['projection-schema'], {}, [cand(1, { value: { amount: '-0', currency: 'CAD' } })]);
loc('supp-currency-ten-chars-ok', ['projection-schema'], {}, [cand(1, { value: { amount: '1', currency: 'ABCDEFGHI1' } })]);
loc('supp-observed-at-unused-year-0000', ['observed-at'], {}, [cand(1, {}, { observedAt: '0000-01-01T00:00:00.000Z' })]);
// lone surrogates: accepted by TS (CRP-LOC-018 Proposed: reject); a lone low-surrogate query matches inside an astral character by UTF-16 search (KD-46)
loc('supp-cid-lone-surrogate', ['lone-surrogate'], {}, [cand(1, {}, { cid: 'c\ud800', evidenceCids: ['c\ud800'] })], {}, { knownDivergence: 'KD-46' });
loc('supp-query-lone-low-surrogate-matches-astral', ['lone-surrogate'], { query: '\ude00' }, [cand(1, { title: 'Bike \u{1F600}' })], {}, { knownDivergence: 'KD-46' });

const out = {
  'cycle-supplement.json': { suite: 'cycle-supplement', version: 1, source: { generator: 'protocol/conformance/reference-python/supplement/gen_supplement.mjs', engine: 'packages/mutiny/src/cycle_matching/index.ts', note: 'Synthetic data only; same case format as protocol/test-vectors/matching/cycle-discovery.json (clock kind zero only).' }, caseCount: cycleCases.length, cases: cycleCases },
  'local-supplement.json': { suite: 'local-supplement', version: 1, source: { generator: 'protocol/conformance/reference-python/supplement/gen_supplement.mjs', matcher: 'packages/blindmatch/src/local_matching/matcher/index.ts', note: 'Synthetic data only; same case format as protocol/test-vectors/blindmatch/local-matcher.json; now = 1795651200000.' }, caseCount: localCases.length, cases: localCases },
};
const text = (o) => JSON.stringify(o, null, 1) + '\n';
const args = process.argv.slice(2);
const flag = (f) => args.indexOf(f) >= 0 ? args[args.indexOf(f) + 1] : null;
if (flag('--check')) {
  let bad = 0;
  for (const [n, o] of Object.entries(out)) { let cur = ''; try { cur = readFileSync(path.join(flag('--check'), n), 'utf8'); } catch {} if (cur !== text(o)) { console.error('differs: ' + n); bad++; } }
  process.exit(bad ? 1 : 0);
}
const dir = flag('--out-dir') ?? here;
mkdirSync(dir, { recursive: true });
for (const [n, o] of Object.entries(out)) writeFileSync(path.join(dir, n), text(o));
console.error(`wrote ${cycleCases.length} cycle and ${localCases.length} local cases to ${dir}`);
