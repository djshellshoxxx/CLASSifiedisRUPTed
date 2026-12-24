// Records the verdicts of the TypeScript chain reference (packages/federation/src/relay_sync/dedup)
// as `chain-order` vectors (CR-PROTO-0003 CRP-ENV-070/071). Deterministic: fixed seeds and clock.
//
//   node protocol/test-vectors/federation/gen/gen-chain-order.mjs            write
//   node protocol/test-vectors/federation/gen/gen-chain-order.mjs --check    exit 1 on drift
//
// `expect` is what TypeScript returns. A case with `rust` is a documented divergence: `rust` is
// what a conforming implementation returns and `divergence` says why.
import { readFileSync, writeFileSync } from 'node:fs';
import { loadTs, oracleDigest, serialize, unhex, NOW_MS, OUT_DIR, REPO } from '../../../tools/vectorgen/federation/lib.mjs';

const { sig, sec } = await loadTs();
const ts = await import(new URL('packages/federation/src/relay_sync/dedup/index.ts', REPO).href);

const DAY = 86_400_000;
const did = (seed) => sec.didFromPublicKey(sec.ed25519GetPublicKey(unhex(seed)));
const AUTHOR_SEED = '01'.repeat(32);
const DEVICE_SEED = '02'.repeat(32);
const AUTHOR = did(AUTHOR_SEED);
const DEVICE = did(DEVICE_SEED);
const STREAM = 'pub';

/** A signed envelope of chain (AUTHOR, DEVICE, stream). */
function sign(seq, prev, { n = seq, stream = STREAM, signerKey = true } = {}) {
  const draft = {
    v: 1,
    type: 'classrup.test.record/v1',
    author: AUTHOR,
    createdAt: '2026-11-04T10:00:00.000Z',
    seq,
    prev,
    payload: { n },
    ext: stream === null ? {} : { stream },
  };
  const r = sig.signProtocolEnvelope(draft, unhex(signerKey ? DEVICE_SEED : AUTHOR_SEED), signerKey ? DEVICE : undefined);
  if (!r.ok) throw new Error(`sign: ${r.error.code}`);
  return r.value;
}

// e[1..8]: one clean chain.
const e = [null];
for (let seq = 1; seq <= 8; seq += 1) e.push(sign(seq, seq === 1 ? null : e[seq - 1].cid));
const at = (seq, prev = `sha256-unseen-${seq - 1}`, opts) => sign(seq, prev, opts);

const stub = (x) => ({ cid: x.cid, seq: x.seq, prev: x.prev });
const headOf = (x) => ({ seq: x.seq, cid: x.cid });
const row = (id, over = {}) => ({
  id,
  cid: `sha256-${id}`,
  author: AUTHOR,
  signerKey: DEVICE,
  stream: STREAM,
  seq: 2,
  prev: 'sha256-p',
  source: 'peer:a',
  isFreshAuthor: false,
  receivedAtMs: NOW_MS,
  bufferedUntilMs: NOW_MS + DAY,
  ...over,
});

/** Compact bulk rows; every consumer expands them the same way. */
const fill = (count, prefix, over = {}) => ({ count, prefix, author: `did:fill:${prefix}`, source: `peer:${prefix}`, isFreshAuthor: false, receivedAtMs: NOW_MS - 1000, ...over });
export function expandFill(list) {
  return (list ?? []).flatMap((f) =>
    Array.from({ length: f.count }, (_, i) => ({
      id: `${f.prefix}-${i}`,
      cid: `sha256-${f.prefix}-${i}`,
      author: f.author,
      signerKey: f.author,
      stream: 'fill',
      seq: 2 + i,
      prev: `sha256-${f.prefix}-p${i}`,
      source: f.source,
      isFreshAuthor: f.isFreshAuthor,
      receivedAtMs: f.receivedAtMs + i,
      bufferedUntilMs: f.receivedAtMs + i + DAY,
    })),
  );
}

const errorOf = (error) => ({
  code: error.code,
  ...(error.params?.reason !== undefined ? { reason: error.params.reason } : {}),
  ...(error.params?.cap !== undefined ? { cap: error.params.cap } : {}),
  ...(error.fields !== undefined ? { fields: error.fields.map((f) => ({ path: f.path, code: f.code })) } : {}),
});

function tsDecide(envelope, input) {
  const { fill: bulk, bufferedEntries = [], neighbours = [], ...view } = input.view;
  const r = ts.decide(
    envelope,
    {
      knownCids: [],
      ...view,
      head: view.head ?? null,
      neighbours: Object.fromEntries(neighbours.map((n) => [n.seq, n])),
      bufferedEntries: [...bufferedEntries, ...expandFill(bulk)],
    },
    { source: input.source, nowMs: input.nowMs },
  );
  return r.ok ? r.value : { error: errorOf(r.error) };
}

const cases = [];
const RULES = {
  decide: ['CRP-ENV-006', 'CRP-ENV-007', 'CRP-ENV-014', 'CRP-ENV-043'],
  other: ['CRP-ENV-006', 'CRP-ENV-007'],
};

function decide(id, envelope, view, extra = {}) {
  const input = { view, source: extra.source ?? 'peer:in', nowMs: NOW_MS };
  cases.push({
    id,
    op: 'decide',
    covers: RULES.decide,
    rules: ['CRP-ENV-070', 'CRP-ENV-071'],
    envelope,
    input,
    expect: tsDecide(envelope, input),
    ...(extra.rust !== undefined ? { rust: extra.rust, divergence: extra.divergence } : {}),
  });
}

function other(id, op, input, expect, extra = {}) {
  cases.push({ id, op, covers: RULES.other, rules: ['CRP-ENV-070'], input, expect, ...extra });
}

const history = { authorAnchoredAtMs: NOW_MS - 2 * DAY, authorAcceptedCount: 20 };

// ---- placement -----------------------------------------------------------------------------
decide('anchor-first-sight', at(37), {});
decide('anchor-seq-1', e[1], {});
decide('next', e[2], { head: headOf(e[1]), neighbours: [stub(e[1])] });
decide('duplicate', e[2], { head: headOf(e[2]), knownCids: [e[1].cid, e[2].cid] });
decide('backfill', e[2], { head: headOf(e[5]), neighbours: [stub(e[1]), stub(e[3])] });
decide('backfill-no-neighbours', e[2], { head: headOf(e[5]) });
decide('fork-collision-neighbour', at(2, e[1].cid, { n: 99 }), { head: headOf(e[3]), neighbours: [stub(e[2])] });
decide('fork-collision-head', at(3, e[2].cid, { n: 99 }), { head: headOf(e[3]) });
decide('fork-prev-mismatch-behind', at(4), { head: headOf(e[3]) });
decide('fork-prev-mismatch-ahead', at(2, e[1].cid, { n: 99 }), { head: headOf(e[3]), neighbours: [stub(e[3])] });
decide('fork-open-conflict-seq', at(5), { head: headOf(e[3]), openForks: { cids: ['sha256-candidate'], conflictSeqs: [5] } });
decide('held-on-fork-direct', e[4], { head: headOf(e[2]), openForks: { cids: [e[3].cid], conflictSeqs: [3] } });
decide('held-on-fork-through-buffer', e[5], {
  head: headOf(e[2]),
  openForks: { cids: [e[3].cid], conflictSeqs: [3] },
  bufferedEntries: [row('four', { cid: e[4].cid, seq: 4, prev: e[3].cid })],
});

// ---- gap buffer -----------------------------------------------------------------------------
decide('buffer-gap-1', e[3], { head: headOf(e[1]), ...history });
decide('buffer-gap-100', at(102), { head: headOf(e[1]), ...history });
decide('reanchor-gap-101', at(103), { head: headOf(e[1]), ...history });
decide('buffer-fresh-author-fifth', e[3], { head: headOf(e[1]), fill: [fill(4, 'own', { author: AUTHOR })] });
decide('cap-fresh-author-sixth', e[3], { head: headOf(e[1]), fill: [fill(5, 'own', { author: AUTHOR })] });
decide('buffer-history-author-50th', e[3], { head: headOf(e[1]), ...history, fill: [fill(49, 'own', { author: AUTHOR })] });
decide('cap-history-author-51st', e[3], { head: headOf(e[1]), ...history, fill: [fill(50, 'own', { author: AUTHOR })] });
decide('cap-source', e[3], { head: headOf(e[1]), ...history, fill: [fill(500, 's', { source: 'peer:in' })] });
const tenSources = Array.from({ length: 10 }, (_, i) => fill(500, `t${i}`));
decide('cap-tenant', e[3], { head: headOf(e[1]), ...history, fill: tenSources });
decide('evict-offending-source', e[3], {
  head: headOf(e[1]),
  ...history,
  fill: [fill(501, 'big', { receivedAtMs: NOW_MS - 5000 }), ...Array.from({ length: 9 }, (_, i) => fill(i === 8 ? 499 : 500, `t${i}`))],
});
decide('cap-fresh-share', e[3], { head: headOf(e[1]), fill: [fill(500, 'f0', { isFreshAuthor: true }), fill(500, 'f1', { isFreshAuthor: true })] });

// ---- invalid input --------------------------------------------------------------------------
decide('invalid-blank-source', e[2], { head: headOf(e[1]) }, { source: '  ' });
decide('invalid-seq-1-with-prev', at(1, 'sha256-x'), {});
decide('invalid-no-stream', at(2, e[1].cid, { stream: null }), {});

// ---- documented divergences -----------------------------------------------------------------
{
  const noSignerKey = at(1, null, { signerKey: false });
  decide('diverge-no-ext-signer-key', noSignerKey, {}, {
    rust: { kind: 'anchor', cid: noSignerKey.cid, seq: 1, head: { seq: 1, cid: noSignerKey.cid } },
    divergence: 'CRP-ENV-014: signerKey is author when ext.signerKey is absent, so the chain key is complete. TS requires ext.signerKey.',
  });
  decide('diverge-neighbour-redelivered', e[3], { head: headOf(e[5]), neighbours: [stub(e[3])], ...history }, {
    rust: { kind: 'duplicate', cid: e[3].cid },
    divergence:
      'CRP-ENV-071: an envelope already stored is a duplicate, and a neighbour is stored. TS checks only knownCids and head.cid, so it answers backfill. The legacy ProtocolPort adapter counts neighbour cids as known.',
  });
  decide('head-redelivered', e[3], { head: headOf(e[3]), ...history });
  const incoming = at(5);
  decide(
    'open-conflict-other-chain',
    incoming,
    { head: headOf(e[3]), openForks: { cids: ['sha256-candidate'], conflictSeqs: [5] }, bufferedEntries: [row('elsewhere', { stream: 'thr:other', seq: 5 })] },
  );
}

// ---- drain ----------------------------------------------------------------------------------
const link = (id, seq, prev, over = {}) => row(id, { seq, prev, ...over });
const HEAD = { seq: 1, cid: 'sha256-a1' };
const idsOf = (list) => list.map((x) => x.id);
const forksOf = (list) => list.map(({ reason, seq, cid, existingCid, expectedPrev, actualPrev }) => ({ reason, seq, cid, existingCid, expectedPrev, actualPrev }));
function tsDrain(input) {
  const r = ts.drain(input.bufferedEntries, input.head);
  return { accepted: idsOf(r.accepted), skippedDuplicates: idsOf(r.skippedDuplicates), forks: forksOf(r.forks), remaining: idsOf(r.remaining), head: r.head };
}
function drain(id, rows, extra, head = HEAD) {
  const input = { head, bufferedEntries: rows };
  other(id, 'drain', input, tsDrain(input), extra);
}
drain('drain-out-of-order-run', [link('a4', 4, 'sha256-a3'), link('a2', 2, 'sha256-a1'), link('a3', 3, 'sha256-a2')]);
drain('drain-stops-at-gap', [link('a2', 2, 'sha256-a1'), link('a5', 5, 'sha256-a4'), link('a4', 4, 'sha256-a3')]);
drain('drain-head-duplicate-and-collision', [link('a1', 1, null, { seq: 1, prev: null }), link('x1', 1, null, { prev: null }), link('a2', 2, 'sha256-a1')]);
drain('drain-collision-in-buffer', [link('b2', 2, 'sha256-a1'), link('a2', 2, 'sha256-a1'), link('a3', 3, 'sha256-a2')]);
drain('drain-prev-mismatch', [link('a2', 2, 'sha256-zz'), link('a3', 3, 'sha256-a2')]);
drain('drain-repeated-row', [link('a2', 2, 'sha256-a1'), link('dup', 2, 'sha256-a1', { cid: 'sha256-a2' }), link('a3', 3, 'sha256-a2')]);
drain('drain-below-head-stays', [link('a2', 2, 'sha256-a1'), link('a4', 4, 'sha256-a3')], undefined, { seq: 3, cid: 'sha256-a3' });
drain('drain-cid-order', [link('a2', 2, 'sha256-a1'), link('B2', 2, 'sha256-a1')]);

// ---- expiry ---------------------------------------------------------------------------------
function expired(id, input) {
  const { bufferedEntries, nowMs, ...options } = input;
  const r = ts.expired(bufferedEntries, nowMs, options);
  if (!r.ok) throw new Error(`expired ${id}: ${r.error.code}`);
  other(id, 'expired', input, {
    released: r.value.released.map((x) => ({ id: x.entry.id, chainGap: x.chainGap })),
    remaining: idsOf(r.value.remaining),
    fetch: r.value.fetch,
    fetchByChain: r.value.fetchByChain,
    nextObservedNowMs: r.value.nextObservedNowMs,
  });
}
const due = (id, seq, bufferedUntilMs, over = {}) => link(id, seq, 'sha256-p', { bufferedUntilMs, ...over });
expired('expired-window-boundary', { nowMs: NOW_MS, headSeq: 1, bufferedEntries: [due('at', 3, NOW_MS), due('before', 5, NOW_MS + 60_000)] });
expired('expired-clock-moved-back', { nowMs: NOW_MS - DAY, lastObservedNowMs: NOW_MS, bufferedEntries: [due('at', 3, NOW_MS)] });
expired('expired-held-on-fork', {
  nowMs: NOW_MS,
  heldOnForkIds: ['by-id'],
  bufferedEntries: [due('flag', 3, NOW_MS, { heldOnFork: true }), due('by-id', 4, NOW_MS), due('free', 6, NOW_MS)],
});
expired('expired-fetch-per-chain', {
  nowMs: NOW_MS,
  headSeqByChain: { [`${AUTHOR}|${DEVICE}|pub`]: 2, [`${AUTHOR}|${DEVICE}|thr:x`]: 4 },
  bufferedEntries: [due('p6', 6, NOW_MS), due('p4', 4, NOW_MS), due('t9', 9, NOW_MS, { stream: 'thr:x' })],
});

// ---- stored chain audit ---------------------------------------------------------------------
const stored = (id, seq, prev, over) => {
  const { cid, author, signerKey, stream } = row(id, over);
  return { cid, author, signerKey, stream, seq, prev };
};
function verify(id, links) {
  const r = ts.verifyChain(links);
  if (!r.ok) throw new Error(`verify ${id}: ${r.error.code}`);
  other(id, 'verify_chain', { links }, { segments: r.value.segments, gaps: r.value.gaps, forks: forksOf(r.value.forks) });
}
verify('verify-empty', []);
verify('verify-clean-chain', [stored('a2', 2, 'sha256-a1'), stored('a1', 1, null), stored('a3', 3, 'sha256-a2'), stored('a3', 3, 'sha256-a2')]);
verify('verify-gaps-and-broken-link', [stored('a1', 1, null), stored('a4', 4, 'sha256-a3'), stored('a5', 5, 'sha256-zz'), stored('a9', 9, 'sha256-a8')]);
verify('verify-collision', [stored('a1', 1, null), stored('b2', 2, 'sha256-zz'), stored('a2', 2, 'sha256-a1'), stored('a3', 3, 'sha256-a2')]);

const doc = {
  suite: 'chain-order',
  synthetic: true,
  now_ms: NOW_MS,
  source: {
    generator: 'protocol/test-vectors/federation/gen/gen-chain-order.mjs',
    oracle: 'packages/federation/src/relay_sync/dedup (decide, drain, expired, verifyChain); envelopes signed by signProtocolEnvelope',
    oracle_sha256: oracleDigest([
      'packages/federation/src/protocol/signatures/envelope.ts',
      'packages/federation/src/relay_sync/dedup/constants.ts',
      'packages/federation/src/relay_sync/dedup/decide.ts',
    ]),
  },
  caseCount: cases.length,
  cases,
};
const out = new URL('chain-order.json', OUT_DIR);
const text = serialize(doc);
if (process.argv.includes('--check')) {
  if (readFileSync(out, 'utf8') !== text) {
    process.stderr.write('chain-order.json differs from the TypeScript oracle\n');
    process.exit(1);
  }
} else {
  writeFileSync(out, text);
}
process.stdout.write(`chain-order: ${cases.length} cases\n`);
