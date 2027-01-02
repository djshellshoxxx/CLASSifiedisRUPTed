#!/usr/bin/env node
// Generates protocol/test-vectors/manifest.json: the integrity and index file of the
// conformance vectors. Zero dependencies, deterministic (sorted, no timestamps), Node >= 22.18.
//
//   node protocol/tools/gen-manifest.mjs            write the manifest
//   node protocol/tools/gen-manifest.mjs --check    exit 1 if the committed manifest is stale
//
// One entry per `*.json` file under protocol/test-vectors (the `gen/` generator folders and the
// manifest itself are not vectors). Fields: see the `fields` member of the output.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 18)) {
  process.stderr.write(`gen-manifest: Node >= 22.18 required, found ${process.versions.node}\n`);
  process.exit(2);
}

const ROOT = join(import.meta.dirname, '..', '..');
const VECTORS = join(ROOT, 'protocol', 'test-vectors');
const SPECS = join(ROOT, 'protocol', 'specifications');
const MANIFEST = join(VECTORS, 'manifest.json');

/** Vector files that are not produced by a generator but pinned from elsewhere. */
const PINNED = {
  'federation/envelope-golden.json': {
    kind: 'app-fixture-mirror',
    mirrorOf: 'tests/fixtures/federation/envelope-golden.json',
    suite: 'envelope-golden',
  },
  'federation/rfc8032.json': {
    kind: 'rfc',
    mirrorOf: 'tests/fixtures/federation/rfc8032.json',
    suite: 'rfc8032',
    oracle: 'RFC 8032 section 7.1 test vectors plus the malleable and small-order sets of CRP-SIG-003/005',
  },
  'federation/rfc8785.json': {
    kind: 'rfc',
    mirrorOf: 'tests/fixtures/federation/rfc8785.json',
    suite: 'rfc8785',
    oracle: 'RFC 8785 appendix examples and number samples',
  },
  'federation/rfc9421.json': {
    kind: 'app-fixture-mirror',
    mirrorOf: 'tests/fixtures/federation/rfc9421.json',
    suite: 'rfc9421',
    oracle: 'RFC 9421 appendix B.2.6, RFC 9530 digests and one ClassRupted device request',
  },
};

/**
 * Rule references for files whose cases carry no rule id in `covers`. `PREFIX-*` means every
 * rule of that prefix defined in the specifications; `A..B` is an inclusive range of one prefix.
 *
 * These references are **by file**, not by case: they name the rules the file as a whole is meant
 * to exercise, and no case is required to cite each of them. In `specRefs` they therefore overstate
 * per-rule coverage (a file can list a rule that none of its cases pins), and they omit rules the
 * file exercises but that are not in the list (for example `rfc9421` lists CRP-SIG-040..048 although
 * the CC-5 class also rests on CRP-SIG-049..064 and 071..073). Per-case `covers` ids are the
 * precise statement; where a file has them (`coverIds`), they are unioned in on top.
 */
const STATIC_REFS = {
  'codec-differential': ['CRP-SER-001..052'],
  rfc8785: ['CRP-SER-020..026'],
  rfc8032: ['CRP-SIG-001..007'],
  'ed25519-strict': ['CRP-SIG-001..007'],
  'did-key': ['CRP-DID-*'],
  'did-key-strict': ['CRP-DID-*', 'CRP-SIG-003'],
  'ts-constants': ['CRP-LIM-*', 'CRP-SIG-064'],
  'created-at-differential': ['CRP-ENV-005'],
  'envelope-golden': ['CRP-ENV-001..016'],
  rfc9421: ['CRP-SIG-040..048'],
  'mutiny-cycle-discovery': ['CRP-CYC-*'],
  'blindmatch-local-matcher': ['CRP-LOC-001..089'],
  'blindmatch-unicode-text': ['CRP-LOC-022..024'],
};

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

function walk(dir, out = []) {
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name !== 'gen') walk(p, out);
    } else if (name.endsWith('.json') && p !== MANIFEST) {
      out.push(p);
    }
  }
  return out;
}

/** Rule ids defined (bold) in the specifications, grouped by prefix. */
function definedRules() {
  const ids = new Set();
  for (const name of readdirSync(SPECS).sort()) {
    if (!/^CR-PROTO-\d{4}.*\.md$/.test(name)) continue;
    const text = readFileSync(join(SPECS, name), 'utf8');
    for (const m of text.matchAll(/\*\*(CRP-[A-Z]+-\d{3}[a-z]?)\*\*/g)) ids.add(m[1]);
  }
  return ids;
}

function expandRef(ref, defined) {
  const star = /^(CRP-[A-Z]+)-\*$/.exec(ref);
  if (star) return [...defined].filter((id) => id.startsWith(`${star[1]}-`));
  const range = /^(CRP-[A-Z]+)-(\d{3})\.\.(\d{3})$/.exec(ref);
  if (range) {
    const lo = Number(range[2]);
    const hi = Number(range[3]);
    return [...defined].filter((id) => {
      if (!id.startsWith(`${range[1]}-`)) return false;
      const numMatch = /(\d{3})[a-z]?$/.exec(id);
      if (!numMatch) return false;
      const n = Number(numMatch[1]);
      return n >= lo && n <= hi;
    });
  }
  return [ref];
}

const sum = (arrays) => arrays.reduce((n, a) => n + a.length, 0);
const arraysOf = (obj) => Object.values(obj).filter(Array.isArray);
const leaves = (v) =>
  v !== null && typeof v === 'object' ? Object.values(v).reduce((n, x) => n + leaves(x), 0) : 1;

/** Case counting rule per suite: [count, human-readable basis]. */
function countCases(suite, doc) {
  switch (suite) {
    case 'codec-differential':
      return [
        sum([doc.strict_json, doc.jcs_numbers, ...arraysOf(doc.base64url), ...arraysOf(doc.base64_std)]),
        'strict_json + jcs_numbers + base64url.{encode,decode} + base64_std.{encode,decode}',
      ];
    case 'did-key':
      return [sum([doc.encode, doc.encode_wrong_length, doc.decode]), 'encode + encode_wrong_length + decode'];
    case 'rfc8032':
      return [
        sum([doc.vectors, doc.malleableVectors, doc.smallOrderPublicKeys]),
        'vectors + malleableVectors + smallOrderPublicKeys',
      ];
    case 'rfc8785':
      return [sum([doc.vectors, doc.numberSamples]), 'vectors + numberSamples'];
    case 'ts-constants':
      return [leaves(doc.limits) + leaves(doc.strings) + leaves(doc.errors), 'leaf values of limits, strings, errors'];
    case 'envelope-golden':
      return [
        Object.keys(doc.federationEnvelopes).length + Object.keys(doc.securityEnvelopes).length,
        'federationEnvelopes + securityEnvelopes members',
      ];
    case 'rfc9421':
      return [Object.keys(doc).length, 'top-level sections'];
    case 'blindmatch-unicode-text':
      return [sum(arraysOf(doc)), 'sum of the top-level arrays (ranges and code point tables)'];
    default:
      if (!Array.isArray(doc.cases)) throw new Error(`suite ${suite}: no counting rule and no cases array`);
      if (doc.caseCount !== undefined && doc.caseCount !== doc.cases.length) {
        throw new Error(`suite ${suite}: caseCount ${doc.caseCount} != cases.length ${doc.cases.length}`);
      }
      return [doc.cases.length, 'cases.length'];
  }
}

function coverIds(doc) {
  const ids = new Set();
  const visit = (v) => {
    if (Array.isArray(v)) v.forEach(visit);
    else if (v !== null && typeof v === 'object') {
      if ('covers' in v) {
        for (const c of Array.isArray(v.covers) ? v.covers : [v.covers]) {
          if (typeof c === 'string' && /^CRP-[A-Z]+-\d{3}[a-z]?$/.test(c)) ids.add(c);
        }
      }
      Object.values(v).forEach(visit);
    }
  };
  visit(doc);
  return ids;
}

function generatorsOf(source) {
  if (!source || source.generator === undefined) return [];
  const g = source.generator;
  return (Array.isArray(g) ? g.map((x) => (typeof x === 'string' ? x : x.path)) : [g]).slice().sort();
}

function oracleFilesOf(source) {
  if (!source) return [];
  const files = new Set();
  if (Array.isArray(source.files)) {
    for (const f of source.files) files.add(typeof f === 'string' ? f : f.path);
  }
  if (source.oracle_sha256 && typeof source.oracle_sha256 === 'object') {
    for (const k of Object.keys(source.oracle_sha256)) files.add(k);
  }
  return [...files].sort();
}

function oracleTextOf(source) {
  if (!source) return null;
  if (typeof source.oracle === 'string') return source.oracle;
  if (source.runtime) {
    const r = source.runtime;
    return `${r.engine} ${r.version} (Unicode ${r.unicode}, ICU ${r.icu})`;
  }
  if (Array.isArray(source.files)) return 'the TypeScript sources in oracleFiles, recorded verbatim by the generator';
  return null;
}

function build() {
  const defined = definedRules();
  const vectors = [];
  const problems = [];
  for (const file of walk(VECTORS)) {
    const rel = relative(VECTORS, file).split(sep).join('/');
    const bytes = readFileSync(file);
    let doc;
    try {
      doc = JSON.parse(bytes.toString('utf8'));
    } catch (e) {
      problems.push(`${rel}: not valid JSON (${e.message})`);
      continue;
    }
    const pinned = PINNED[rel];
    const suite = doc.suite ?? pinned?.suite;
    if (typeof suite !== 'string' || suite === '') {
      problems.push(`${rel}: no suite id (header \`suite\` missing and not pinned)`);
      continue;
    }
    const kind = pinned?.kind ?? 'oracle-derived';
    const [caseCount, caseCountBasis] = countCases(suite, doc);
    const refs = new Set();
    for (const id of coverIds(doc)) {
      if (!defined.has(id)) problems.push(`${rel}: covers ${id}, not defined in protocol/specifications`);
      refs.add(id);
    }
    for (const r of STATIC_REFS[suite] ?? []) {
      const expanded = expandRef(r, defined);
      if (expanded.length === 0) problems.push(`${rel}: static ref ${r} matches no defined rule`);
      for (const id of expanded) refs.add(id);
    }
    const entry = {
      path: rel,
      suite,
      kind,
      synthetic: true,
      sha256: sha256(bytes),
      bytes: bytes.length,
      caseCount,
      caseCountBasis,
      specRefs: [...refs].sort(),
      generator: generatorsOf(doc.source),
      oracle: pinned?.oracle ?? oracleTextOf(doc.source),
      oracleFiles: oracleFilesOf(doc.source),
    };
    if (pinned?.mirrorOf) {
      entry.mirrorOf = pinned.mirrorOf;
      if (!existsSync(join(ROOT, pinned.mirrorOf))) {
        problems.push(`${rel}: mirrorOf ${pinned.mirrorOf} does not exist (run from a full checkout)`);
      }
    }
    for (const g of entry.generator) {
      if (!existsSync(join(ROOT, g))) problems.push(`${rel}: generator ${g} does not exist`);
    }
    vectors.push(entry);
  }
  vectors.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const suites = vectors.map((v) => v.suite);
  const dup = suites.find((s, i) => suites.indexOf(s) !== i);
  if (dup) problems.push(`suite id ${dup} appears in more than one file`);
  return { problems, vectors };
}

function render(vectors) {
  const doc = {
    manifest: 1,
    hash: 'sha256',
    generatedBy: 'protocol/tools/gen-manifest.mjs',
    description:
      'Integrity and index of the ClassRupted conformance vectors. A runner MUST verify sha256 and bytes of a file before using it. Regenerate with `node protocol/tools/gen-manifest.mjs`; CI runs it with --check.',
    fields: {
      path: 'relative to protocol/test-vectors, "/" separated',
      suite: 'suite id, the `suite` member of the file or the pinned id of an RFC/golden file',
      kind:
        'oracle-derived: recorded from the TypeScript oracle by a generator; rfc: published reference values; app-fixture-mirror: byte copy of a fixture owned by the TypeScript application tests',
      synthetic: 'true: all keys and fixtures are synthetic or public RFC test vectors (CRP-IP-009)',
      sha256: 'lower-case hex SHA-256 of the file bytes',
      bytes: 'file size in bytes',
      caseCount: 'number of cases by caseCountBasis',
      specRefs:
        'rule ids of CR-PROTO-0002..0008 the file exercises: the union of the per-case `covers` ids and, for a suite listed in STATIC_REFS of gen-manifest.mjs, a static list that applies to the file as a whole (BY FILE, not by case: it says which rules the file is meant to exercise, not that every listed rule has a case that pins it, so it can overstate per-rule coverage and can omit a rule the file exercises)',
      generator: 'repository paths of the scripts that regenerate the file ([] for pinned files)',
      oracle: 'free-text description of the oracle',
      oracleFiles: 'repository paths of the oracle sources recorded by the generator',
      mirrorOf: 'repository path of the application fixture this file must equal byte for byte',
    },
    vectors,
  };
  return `${JSON.stringify(doc, null, 2)}\n`;
}

function describeDrift(oldText, newVectors) {
  const lines = [];
  let old;
  try {
    old = JSON.parse(oldText).vectors ?? [];
  } catch {
    return ['committed manifest is not valid JSON'];
  }
  const byPath = new Map(old.map((v) => [v.path, v]));
  for (const v of newVectors) {
    const o = byPath.get(v.path);
    if (!o) lines.push(`+ ${v.path}: not in the manifest`);
    else if (o.sha256 !== v.sha256) lines.push(`~ ${v.path}: sha256 ${o.sha256.slice(0, 12)} -> ${v.sha256.slice(0, 12)}`);
    else if (JSON.stringify(o) !== JSON.stringify(v)) lines.push(`~ ${v.path}: metadata changed`);
    byPath.delete(v.path);
  }
  for (const p of byPath.keys()) lines.push(`- ${p}: in the manifest but not on disk`);
  return lines;
}

const args = process.argv.slice(2);
const check = args.includes('--check');
const unknown = args.filter((a) => a !== '--check');
if (unknown.length > 0) {
  process.stderr.write(`usage: gen-manifest.mjs [--check]\nunknown argument: ${unknown[0]}\n`);
  process.exit(2);
}

const { problems, vectors } = build();
if (problems.length > 0) {
  process.stderr.write(`gen-manifest: ${problems.length} problem(s)\n${problems.map((p) => `  ${p}`).join('\n')}\n`);
  process.exit(1);
}
const next = render(vectors);
if (check) {
  const current = existsSync(MANIFEST) ? readFileSync(MANIFEST, 'utf8') : '';
  if (current === next) {
    process.stdout.write(`manifest.json up to date (${vectors.length} files, ${vectors.reduce((n, v) => n + v.caseCount, 0)} cases)\n`);
    process.exit(0);
  }
  const drift = describeDrift(current, vectors);
  process.stderr.write(`manifest.json is stale:\n${drift.map((l) => `  ${l}`).join('\n') || '  (formatting or header differs)'}\nrun: node protocol/tools/gen-manifest.mjs\n`);
  process.exit(1);
}
writeFileSync(MANIFEST, next);
process.stdout.write(`wrote ${relative(ROOT, MANIFEST)} (${vectors.length} files)\n`);
