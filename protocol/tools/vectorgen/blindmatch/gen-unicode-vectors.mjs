#!/usr/bin/env node
// Unicode-table vectors for the BlindMatch local matcher.
//
// The matcher's observable behaviour depends on three pieces of the JavaScript runtime's Unicode data:
//   * `/[\p{Cc}\p{Cf}]/u` (control and format characters are rejected in queries, titles and tags),
//   * `String.prototype.normalize('NFC')` (queries/titles/tags must already be NFC; the searched text is
//     normalized), and
//   * `String.prototype.toLowerCase()` (full default case mapping including the final-sigma rule).
// This generator records the runtime's answers so that a port can prove it uses equivalent tables, and so
// that Unicode-version drift between the oracle runtime and a port's toolchain is visible, not silent.
// The Rust crate does not use the compiler's Unicode tables for lowercase: it embeds the tables recorded
// here (`protocol/tools/gen-rust-unicode-tables.mjs` turns this file into
// `sdk/rust/crates/classrupted-matching/src/local/unicode_tables.rs`), so `lowercase_single`,
// `cased_ranges` and `case_ignorable_ranges` are normative inputs of that generator.
//
//   node protocol/tools/vectorgen/blindmatch/gen-unicode-vectors.mjs [--out FILE | --check FILE]
//
// Output depends on the Node/ICU build's Unicode version, which is recorded under `source.runtime`.
// `--check` compares everything except `source.gitCommit`, which is provenance only (the last commit that
// touched this generator, or `uncommitted`) and legitimately changes with history, not with the tables.
// Prerequisite: Node >= 22.18. No install.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../../..');
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const hex = (cp) => cp.toString(16).toUpperCase().padStart(4, '0');

// Collapses a sorted list of code points into inclusive [lo, hi] ranges.
function ranges(cps) {
  const out = [];
  for (const cp of cps) {
    const last = out[out.length - 1];
    if (last && last[1] + 1 === cp) last[1] = cp; else out.push([cp, cp]);
  }
  return out;
}
const scalar = (cp) => !(cp >= 0xd800 && cp <= 0xdfff);
const cc = /^\p{Cc}$/u, cf = /^\p{Cf}$/u;
// Final_Sigma context properties of toLowerCase (Unicode default case conversion, table 3-17).
const cased = /^\p{Cased}$/u, caseIgnorable = /^\p{Case_Ignorable}$/u;
const ccList = [], cfList = [], casedList = [], caseIgnorableList = [], lower = [], nfcSingle = [];
for (let cp = 0; cp <= 0x10ffff; cp++) {
  if (!scalar(cp)) continue;
  const s = String.fromCodePoint(cp);
  if (cc.test(s)) ccList.push(cp);
  if (cf.test(s)) cfList.push(cp);
  if (cased.test(s)) casedList.push(cp);
  if (caseIgnorable.test(s)) caseIgnorableList.push(cp);
  const l = s.toLowerCase();
  if (l !== s) lower.push([cp, [...l].map((c) => c.codePointAt(0))]);
  const n = s.normalize('NFC');
  if (n !== s) nfcSingle.push([cp, [...n].map((c) => c.codePointAt(0))]);
}

// Deterministic NFC sequence corpus.
const bases = ['a', 'e', 'i', 'o', 'u', 'A', 'E', 'O', 'c', 'n', 'N', 'z', 'q', 'Ꙁ', 'ა', 'ก', 'क', 'ᄀ', 'ᅡ'];
const marks = [];
for (let cp = 0x300; cp <= 0x36f; cp++) marks.push(cp);
for (const cp of [0x483, 0x591, 0x5b0, 0x64b, 0x93c, 0x94d, 0xe38, 0x1ab0, 0x1dc0, 0x20d0, 0x3099, 0x309a, 0xfe20]) marks.push(cp);
const nfcSeq = [];
for (const b of bases) for (const m of marks) nfcSeq.push(b + String.fromCodePoint(m));
const reorder = [[0x307, 0x323], [0x323, 0x307], [0x31b, 0x323, 0x301], [0x301, 0x31b, 0x323], [0x5b0, 0x591], [0x591, 0x5b0], [0x316, 0x301, 0x316], [0x35c, 0x300]];
for (const b of ['q', 'o', 'a']) for (const r of reorder) nfcSeq.push(b + String.fromCodePoint(...r));
// Hangul: L V (T) jamo compose; syllables are fixed points; decomposed syllables recompose
for (const [l, v, t] of [[0x1100, 0x1161, 0x11a8], [0x1112, 0x1161, 0x11ab], [0x1112, 0x1161, 0], [0x1100, 0x1175, 0x11c2], [0x110b, 0x1175, 0], [0x1103, 0x116e, 0x11bc]]) nfcSeq.push(String.fromCodePoint(l, v, ...(t ? [t] : [])));
for (const cp of [0xac00, 0xd55c, 0xd7a3]) { nfcSeq.push(String.fromCodePoint(cp)); nfcSeq.push(String.fromCodePoint(cp).normalize('NFD')); }
nfcSeq.push('Å', 'K', 'Ω', 'ẛ̣', '̈́', 'क़', '⾡d', 'ﬁ', 'ḍ̇', 'ḍ̇', 'ẹ́', 'Å', 'Å', 'à́', 'ཱི', 'ཱི');
const nfc = nfcSeq.map((input) => [input, input.normalize('NFC')]);

// Lowercase: full mapping + final sigma context.
const lowerSeq = ['Σ', 'ΑΣ', 'ΑΣ.', 'ΑΣ ', 'Σ ΑΣ', 'ΑΣΑ', 'ΑΣͅ', 'ΆΣ', 'ΑΣ́Α', 'Α.Σ', 'ΑΣ.Α', 'Α­Σ', 'ΑΣ­Α', 'ΟΔΟΣ BIKE', 'ΟΔΟΣ', 'ΣΑΣ', 'ΑΣΣ', 'ΑΣ-Α', "ΑΣ'Α", 'A Σ', '1Σ', 'Σ1', 'ΑΣ1', 'İ', 'İSTANBUL', 'I', 'ı', 'ǅ', 'ǈ', 'ǋ', 'ǲ', 'ẞ', 'ß', 'Ⅷ', 'Ⓐ', 'K', 'Å', 'Ω', 'ᲀ', 'Ა', 'ᏸ', 'Ꭰ', '\u{10400}', '\u{1E900}', 'ŉ', 'ǰ', 'ΐ', 'ῼ', 'ᾈ'];
// Final_Sigma edge cases (escapes keep the invisible characters reviewable): characters that are both Cased
// and Case_Ignorable (U+02B0, modifier letters) count as ignorable, supplementary-plane and unassigned
// neighbours, variation selectors, runs of sigmas, apostrophes/colons (MidLetter / MidNumLet).
for (const input of [
  '\u0391\u02B0\u03A3', '\u02B0\u03A3', '\u0391\u03A3\u02B0', '\u0391\u03A3\u02B0\u0391', '\u0391\u03A3\u02B0\u02B1',
  '\u03A3\u03A3', '\u03A3\u03A3\u03A3', '\u0391\u03A3\u03A3\u0391', '\u0391\u0301\u03A3', '\u0391\u03A3\u0301\u0391',
  '\u0130\u03A3', '\u{10400}\u03A3', '\u0391\u{E0100}\u03A3', '\u0391\u03A3\u{E0100}\u0391', '\u0391\u0378\u03A3',
  '\u0391\u2019\u03A3', '\u0391:\u03A3', '\u0391\u03A3:\u0391', '\u0391\u03A3\u2019', '\u03C2\u03A3', '\u03C3\u03A3',
  '\u0391\u00AD\u03A3', '\u0391\u200B\u03A3', 'a\u03A3', 'a\u03A3b', '\u2160\u03A3', '\u24B6\u03A3', '\u{1E900}\u03A3',
]) lowerSeq.push(input);
const lowers = lowerSeq.map((input) => [input, input.toLowerCase()]);

function gitCommit(files) {
  try { return execFileSync('git', ['log', '-1', '--format=%H', '--', ...files], { cwd: repoRoot, encoding: 'utf8' }).trim() || 'uncommitted'; } catch { return 'unknown'; }
}
const doc = {
  suite: 'blindmatch-unicode-text',
  version: 1,
  source: {
    generator: [{ path: 'protocol/tools/vectorgen/blindmatch/gen-unicode-vectors.mjs', sha256: sha256(readFileSync(fileURLToPath(import.meta.url))) }],
    gitCommit: gitCommit(['protocol/tools/vectorgen/blindmatch/gen-unicode-vectors.mjs']),
    runtime: { engine: 'node', version: process.versions.node, unicode: process.versions.unicode, icu: process.versions.icu },
    note: 'Code points are given as numbers; strings in `nfc_sequences`/`lowercase_sequences` as UTF-8 JSON strings. Surrogate code points are omitted. `cased_ranges` and `case_ignorable_ranges` are the Final_Sigma context properties (\p{Cased}, \p{Case_Ignorable}). The tables depend on the runtime Unicode version above.',
  },
  cc_ranges: ranges(ccList),
  cf_ranges: ranges(cfList),
  cased_ranges: ranges(casedList),
  case_ignorable_ranges: ranges(caseIgnorableList),
  lowercase_single: lower,
  nfc_single: nfcSingle,
  nfc_sequences: nfc,
  lowercase_sequences: lowers,
};
const output = `{${Object.entries(doc).map(([k, v]) => `${JSON.stringify(k)}:${JSON.stringify(v)}`).join(',\n')}}\n`;
// `source.gitCommit` is provenance (last commit touching the generator); it must not make --check fail.
const withoutGitCommit = (text) => {
  const d = JSON.parse(text);
  delete d.source.gitCommit;
  return JSON.stringify(d);
};
const args = process.argv.slice(2);
if (args[0] === '--out') writeFileSync(args[1], output);
else if (args[0] === '--check') {
  const same = withoutGitCommit(readFileSync(args[1], 'utf8')) === withoutGitCommit(output);
  process.stderr.write(same ? 'OK identical (source.gitCommit ignored)\n' : 'DIFFERENT: regenerate with --out\n');
  process.exit(same ? 0 : 1);
} else process.stdout.write(output);
