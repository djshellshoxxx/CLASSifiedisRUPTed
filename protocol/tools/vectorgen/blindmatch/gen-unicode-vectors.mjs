#!/usr/bin/env node
// Unicode-table vectors for the BlindMatch local matcher.
//
// The matcher's observable behaviour depends on three pieces of the JavaScript runtime's Unicode data:
//   * `/[\p{Cc}\p{Cf}]/u` (control and format characters are rejected in queries, titles and tags),
//   * `String.prototype.normalize('NFC')` (queries/titles/tags must already be NFC; the searched text is
//     normalized), and
//   * `String.prototype.toLowerCase()` (full default case mapping including the final-sigma rule).
// This generator records the runtime's answers so that a port can prove it uses equivalent tables, and so
// that Unicode-version drift between the oracle runtime and the Rust toolchain is visible, not silent.
//
//   node protocol/tools/vectorgen/blindmatch/gen-unicode-vectors.mjs [--out FILE | --check FILE]
//
// Output depends on the Node/ICU build's Unicode version, which is recorded under `source.runtime`.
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
const ccList = [], cfList = [], lower = [], nfcSingle = [];
for (let cp = 0; cp <= 0x10ffff; cp++) {
  if (!scalar(cp)) continue;
  const s = String.fromCodePoint(cp);
  if (cc.test(s)) ccList.push(cp);
  if (cf.test(s)) cfList.push(cp);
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
    note: 'Code points are given as numbers; strings in `nfc`/`lowercase_sequences` as UTF-8 JSON strings. Surrogate code points are omitted. The tables depend on the runtime Unicode version above.',
  },
  cc_ranges: ranges(ccList),
  cf_ranges: ranges(cfList),
  lowercase_single: lower,
  nfc_single: nfcSingle,
  nfc_sequences: nfc,
  lowercase_sequences: lowers,
};
const output = `{${Object.entries(doc).map(([k, v]) => `${JSON.stringify(k)}:${JSON.stringify(v)}`).join(',\n')}}\n`;
const args = process.argv.slice(2);
if (args[0] === '--out') writeFileSync(args[1], output);
else if (args[0] === '--check') {
  const same = readFileSync(args[1], 'utf8') === output;
  process.stderr.write(same ? 'OK identical\n' : 'DIFFERENT: regenerate with --out\n');
  process.exit(same ? 0 : 1);
} else process.stdout.write(output);
