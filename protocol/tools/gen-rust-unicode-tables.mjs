#!/usr/bin/env node
// Generates the Unicode tables embedded in the Rust crate `classrupted-matching` from the reference
// runtime's recorded answers, so that the local matcher's observable behaviour never depends on the Unicode
// version of the Rust compiler that builds it (std's `str::to_lowercase` follows rustc: Unicode 16.0 on the
// MSRV 1.88, 17.0 on 1.97, while the oracle - Node 22 / ICU 78 - is Unicode 17.0).
//
//   node protocol/tools/gen-rust-unicode-tables.mjs            write sdk/rust/crates/classrupted-matching/src/local/unicode_tables.rs
//   node protocol/tools/gen-rust-unicode-tables.mjs --check    exit 1 if the committed Rust file is not what this would write
//   node protocol/tools/gen-rust-unicode-tables.mjs --stdout   print instead of writing
//
// Input : protocol/test-vectors/blindmatch/unicode-text.json (produced by
//         protocol/tools/vectorgen/blindmatch/gen-unicode-vectors.mjs; fields `lowercase_single`,
//         `cased_ranges`, `case_ignorable_ranges`, `cf_ranges`, `source.runtime`).
// Output: sorted arrays only (binary-search lookups live in `text.rs`); no timestamps or host data, so the
//         file is reproducible byte for byte. `source.gitCommit` is deliberately not used.
// Prerequisite: Node >= 22. No install.
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');
const input = path.join(repoRoot, 'protocol/test-vectors/blindmatch/unicode-text.json');
const target = path.join(repoRoot, 'sdk/rust/crates/classrupted-matching/src/local/unicode_tables.rs');

const doc = JSON.parse(readFileSync(input, 'utf8'));
const fail = (msg) => {
  process.stderr.write(`gen-rust-unicode-tables: ${msg}\n`);
  process.exit(2);
};

const isScalar = (cp) => Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff);
const ch = (cp) => {
  if (!isScalar(cp)) fail(`not a Unicode scalar value: ${cp}`);
  return `'\\u{${cp.toString(16).toUpperCase()}}'`;
};
const str = (cps) => `"${cps.map((cp) => ch(cp).slice(1, -1)).join('')}"`;
const strictlyAscending = (keys, what) => {
  for (let i = 1; i < keys.length; i++) if (!(keys[i - 1] < keys[i])) fail(`${what} is not strictly ascending at index ${i}`);
};
const rangesOk = (rs, what) => {
  rs.forEach(([lo, hi], i) => {
    if (!isScalar(lo) || !isScalar(hi)) fail(`${what}[${i}] has a non-scalar bound`);
    if (lo > hi) fail(`${what}[${i}] is inverted`);
    if (i > 0 && rs[i - 1][1] + 1 >= lo) fail(`${what}[${i}] overlaps or touches its predecessor (ranges must be maximal)`);
  });
};
// Lines of at most `per` items, indented by four spaces.
const lines = (items, per) => {
  const out = [];
  for (let i = 0; i < items.length; i += per) out.push(`    ${items.slice(i, i + per).join(' ')}`);
  return out.join('\n');
};

const single = [], multi = [];
for (const [cp, to] of doc.lowercase_single) {
  if (!isScalar(cp) || !Array.isArray(to) || to.length === 0) fail(`bad lowercase_single entry for ${cp}`);
  (to.length === 1 ? single : multi).push([cp, to]);
}
strictlyAscending(doc.lowercase_single.map((e) => e[0]), 'lowercase_single');
for (const name of ['cased_ranges', 'case_ignorable_ranges', 'cf_ranges']) {
  if (!Array.isArray(doc[name]) || doc[name].length === 0) fail(`${name} missing from ${input}; regenerate unicode-text.json`);
  rangesOk(doc[name], name);
}
const rt = doc.source.runtime;
const [major, minor] = String(rt.unicode).split('.').map(Number);
if (!Number.isInteger(major) || !Number.isInteger(minor)) fail(`bad runtime unicode version ${rt.unicode}`);

const ranges = (rs) => lines(rs.map(([lo, hi]) => `(${ch(lo)}, ${ch(hi)}),`), 4);
const output = `//! Unicode ${rt.unicode} tables for the local matcher's \`toLowerCase\` and \`/[\\p{Cc}\\p{Cf}]/u\`.
//!
//! GENERATED FILE - do not edit. Regenerate with \`node protocol/tools/gen-rust-unicode-tables.mjs\` (check with
//! \`--check\`) from \`protocol/test-vectors/blindmatch/unicode-text.json\`, which records the answers of the
//! reference runtime (${rt.engine} ${rt.version}, Unicode ${rt.unicode}, ICU ${rt.icu}) for every scalar value. The
//! Rust compiler's own Unicode tables are NOT used for these decisions: they follow the compiler version
//! (MSRV 1.88: Unicode 16.0), whereas the protocol is pinned to the oracle's version.

/// Unicode version of every table in this file (\`major, minor, update\`).
pub const UNICODE_VERSION: (u8, u8, u8) = (${major}, ${minor}, 0);

/// Single-code-point lowercase mappings \`(from, to)\`, ascending by \`from\`, for every scalar value whose
/// \`toLowerCase()\` is a different single scalar value. \`U+03A3\` is listed with its non-final form (\`U+03C3\`);
/// the Final_Sigma context rule is applied by the caller.
#[rustfmt::skip]
pub(crate) const LOWER_SINGLE: &[(char, char)] = &[
${lines(single.map(([cp, to]) => `(${ch(cp)}, ${ch(to[0])}),`), 4)}
];

/// Lowercase mappings that expand to several scalar values \`(from, to)\`, ascending by \`from\`
/// (unconditional SpecialCasing entries: \`U+0130\` becomes \`i\` + \`U+0307\`).
#[rustfmt::skip]
pub(crate) const LOWER_MULTI: &[(char, &str)] = &[
${multi.map(([cp, to]) => `    (${ch(cp)}, ${str(to)}),`).join('\n')}
];

/// Inclusive ranges of the Unicode \`Cased\` property (Final_Sigma context), ascending, maximal.
#[rustfmt::skip]
pub(crate) const CASED: &[(char, char)] = &[
${ranges(doc.cased_ranges)}
];

/// Inclusive ranges of the Unicode \`Case_Ignorable\` property (Final_Sigma context), ascending, maximal.
#[rustfmt::skip]
pub(crate) const CASE_IGNORABLE: &[(char, char)] = &[
${ranges(doc.case_ignorable_ranges)}
];

/// Inclusive ranges of general category Cf (format), ascending, maximal. Cc (control) is
/// \`char::is_control\`, which is frozen by the Unicode stability policy.
#[rustfmt::skip]
pub(crate) const CF: &[(char, char)] = &[
${ranges(doc.cf_ranges)}
];
`;

const args = process.argv.slice(2);
if (args.length === 0) {
  writeFileSync(target, output);
  process.stderr.write(`wrote ${path.relative(repoRoot, target)}\n`);
} else if (args[0] === '--stdout') {
  process.stdout.write(output);
} else if (args[0] === '--check') {
  let current = null;
  try { current = readFileSync(target, 'utf8'); } catch { /* missing */ }
  const same = current === output;
  process.stderr.write(same ? `OK ${path.relative(repoRoot, target)} is up to date\n` : `DIFFERENT: ${path.relative(repoRoot, target)} is stale; run node protocol/tools/gen-rust-unicode-tables.mjs\n`);
  process.exit(same ? 0 : 1);
} else {
  fail('usage: gen-rust-unicode-tables.mjs [--check | --stdout]');
}
