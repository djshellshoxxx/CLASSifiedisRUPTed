// Shared helpers for the federation differential vector generators.
//
// The generators drive the repository's canonical TypeScript implementation headlessly (Node >= 22.18
// strips types natively) and record its verdicts as language-neutral vectors. They are READ-ONLY with
// respect to application code. Prerequisite: `corepack pnpm install --frozen-lockfile` at the repo
// root (workspace links + @noble/*), exactly as for the TS test suite.
//
// Determinism: fixed seeds, a fixed injected clock, a local PRNG, no OS randomness, no wall clock.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

export const REPO = new URL('../../../../', import.meta.url);
export const OUT_DIR = new URL('protocol/test-vectors/federation/', REPO);

/** Injected clock of every vector: 2026-11-04T10:00:00.000Z (the repo golden `clock`). */
export const NOW_MS = 1793786400000;

export async function loadTs() {
  const sig = await import(new URL('packages/federation/src/protocol/signatures/index.ts', REPO).href);
  const sec = await import(new URL('packages/security/src/index.ts', REPO).href);
  return { sig, sec };
}

export function loadGolden() {
  return JSON.parse(readFileSync(new URL('envelope-golden.json', OUT_DIR), 'utf8'));
}

export const enc = new TextEncoder();
export const hex = (u) => Buffer.from(u).toString('hex');
export const unhex = (s) => new Uint8Array(Buffer.from(s, 'hex'));

/** mulberry32: small deterministic PRNG. */
export function makeRng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n) => Math.floor(next() * n);
  const pick = (arr) => arr[int(arr.length)];
  return { next, int, pick };
}

/** sha256 hex of the oracle sources, so a TS change is detected as vector drift. */
export function oracleDigest(paths) {
  const out = {};
  for (const p of paths) out[p] = createHash('sha256').update(readFileSync(new URL(p, REPO))).digest('hex');
  return out;
}

/** One case per line keeps diffs reviewable and the files small. */
export function serialize(doc) {
  const { cases, ...rest } = doc;
  const head = JSON.stringify(rest, null, 1).replace(/\n}$/, '');
  const body = cases.map((c) => '  ' + JSON.stringify(c)).join(',\n');
  return `${head},\n "cases": [\n${body}\n ]\n}\n`;
}

/** Writes `name` under protocol/test-vectors/federation/, or with `--check` compares to disk. */
export function emit(name, doc, argv = process.argv.slice(2)) {
  const text = serialize(doc);
  const file = new URL(name, OUT_DIR);
  if (argv.includes('--check')) {
    const disk = existsSync(file) ? readFileSync(file, 'utf8') : null;
    if (disk !== text) {
      console.error(`DRIFT: ${name} differs from the generator output (regenerate and review).`);
      process.exit(1);
    }
    console.log(`ok: ${name} up to date (${doc.cases.length} cases)`);
    return;
  }
  writeFileSync(file, text);
  console.log(`wrote ${name}: ${doc.cases.length} cases, ${text.length} bytes`);
}

export function utf8Text(bytes) {
  // The text form if the bytes are valid UTF-8 without a leading BOM that a decoder would strip.
  try {
    const t = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    if (t.startsWith('﻿')) return null;
    return Buffer.from(enc.encode(t)).equals(Buffer.from(bytes)) ? t : null;
  } catch {
    return null;
  }
}

/**
 * Compact form for very long inputs: `envelope_parts` is a list of `{text}` and `{repeat, times}`
 * parts whose concatenation is the wire text. Used only for runs of >= 512 identical characters
 * (size/depth boundary cases); everything else is stored verbatim.
 */
export function toParts(text) {
  const MIN_RUN = 512;
  const parts = [];
  let i = 0;
  let lit = '';
  let any = false;
  const chars = Array.from(text);
  while (i < chars.length) {
    let j = i + 1;
    while (j < chars.length && chars[j] === chars[i]) j++;
    if (j - i >= MIN_RUN) {
      if (lit) { parts.push({ text: lit }); lit = ''; }
      parts.push({ repeat: chars[i], times: j - i });
      any = true;
    } else {
      lit += chars.slice(i, j).join('');
    }
    i = j;
  }
  if (!any) return null;
  if (lit) parts.push({ text: lit });
  return parts;
}

/** The generators compare against V8 `Date.parse`, whose no-offset forms depend on the local zone. */
export function assertUtc() {
  if (new Date(2026, 0, 1).getTimezoneOffset() !== 0 || new Date(2026, 6, 1).getTimezoneOffset() !== 0) {
    console.error('Run with TZ=UTC (the oracle parses offset-less date-times in local time).');
    process.exit(2);
  }
}

export const v8Finite = (s) => Number.isFinite(Date.parse(s));

/**
 * Independent model of the `createdAt` COMPAT grammar implemented by the Rust verifier: the part of V8's
 * `Date.parse` that is the ES5 ISO 8601 profile (plus lower-case `t`/`z`). Soundness (every string the
 * model accepts is accepted by V8) is asserted by the generators; V8-accepted strings outside the model
 * are legacy-parser forms (KD-07) that the Rust compat policy rejects.
 *
 *   iso  = date [ ("T"|"t") time [ tz ] ]
 *   date = year [ "-" MM [ "-" DD ] ]       year = 4DIGIT | ("+"|"-") 6DIGIT  ("-000000" rejected)
 *   time = HH ":" mm [ ":" ss [ "." 1*DIGIT ] ]    tz = "Z"|"z"|("+"|"-") HH ":" mm
 *   MM 01-12, DD 01-31 (no calendar check), HH 00-23 or 24 only as 24:00[:00[.0*]], mm/ss 00-59,
 *   offset HH 00-23 / mm 00-59; the instant (after the offset) must lie within +-8.64e15 ms.
 */
export function isoCompatModel(s) {
  if (typeof s !== 'string') return false;
  const m = /^([+-]\d{6}|\d{4})(?:-(\d{2})(?:-(\d{2}))?)?(?:[Tt](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?([Zz]|[+-]\d{2}:\d{2})?)?$/.exec(s);
  if (!m) return false;
  if (m[3] !== undefined && m[2] === undefined) return false;
  const year = m[1].length === 4 ? Number(m[1]) : (m[1][0] === '-' ? -1 : 1) * Number(m[1].slice(1));
  if (m[1] === '-000000') return false;
  const mo = m[2] === undefined ? 1 : Number(m[2]);
  const d = m[3] === undefined ? 1 : Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  let ms = 0;
  if (m[4] !== undefined) {
    const h = Number(m[4]);
    const mi = Number(m[5]);
    const se = m[6] === undefined ? 0 : Number(m[6]);
    const frac = m[7] ?? '';
    if (h > 24 || mi > 59 || se > 59) return false;
    if (h === 24 && (mi !== 0 || se !== 0 || /[1-9]/.test(frac))) return false;
    const f3 = Number((frac + '00').slice(0, 3));
    ms = h * 3600000 + mi * 60000 + se * 1000 + f3;
    const tz = m[8];
    if (tz !== undefined && tz !== 'Z' && tz !== 'z') {
      const oh = Number(tz.slice(1, 3));
      const om = Number(tz.slice(4, 6));
      if (oh > 23 || om > 59) return false;
      const off = (oh * 60 + om) * 60000;
      ms -= tz[0] === '-' ? -off : off;
    }
  }
  const y = mo <= 2 ? year - 1 : year;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const doy = Math.floor((153 * (mo + (mo > 2 ? -3 : 9)) + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  const days = era * 146097 + doe - 719468;
  const t = days * 86400000 + ms;
  return Math.abs(t) <= 8.64e15;
}

const RFC3339 = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?(Z|[+-](\d{2}):(\d{2}))$/;
/**
 * CRP-ENV-005 portable grammar: `YYYY-MM-DD"T"hh:mm:ss[.f+](Z|+-hh:mm)`, upper-case `T`/`Z`, month 01-12,
 * day 01-31 (no calendar check), hour 00-23, minute 00-59, second 00-59, offset 00-23:00-59.
 */
export function rfc3339Ok(s) {
  if (typeof s !== 'string') return false;
  const m = RFC3339.exec(s);
  if (!m) return false;
  const [mo, d, h, mi, se] = [m[2], m[3], m[4], m[5], m[6]].map(Number);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || se > 59) return false;
  if (m[8] !== 'Z' && (Number(m[9]) > 23 || Number(m[10]) > 59)) return false;
  return true;
}

/**
 * KD-14 request-target predicate: `true` iff `s` is an `http`/`https` URI already in WHATWG normal form
 * within the grammar the Rust `classrupted-core` request module supports (lower-case ASCII host that is a
 * domain or a canonical dotted-quad, no user-info, no default/zero-padded port, a path starting with `/`,
 * no dot segments, only characters the URL parser leaves untouched, no fragment). For such URIs the
 * derived components are plain substrings, so TS (WHATWG parser) and Rust agree; for every other URI TS
 * normalizes and Rust fails closed. Written independently of the Rust implementation (regex based).
 */
export function isNormalHttpUri(s) {
  const m = /^(https?):\/\/([^/]*)(\/.*)$/s.exec(s);
  if (!m) return false;
  const [, scheme, authority, tail] = m;
  const colon = authority.indexOf(':');
  const host = colon < 0 ? authority : authority.slice(0, colon);
  const port = colon < 0 ? undefined : authority.slice(colon + 1);
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(host)) return false;
  const labels = host.split('.');
  if (labels.some((l) => l.startsWith('xn--'))) return false;
  const last = labels[labels.length - 1];
  if (last.startsWith('0x')) return false;
  if (/^[0-9]+$/.test(last)) {
    const quad = labels.length === 4 && labels.every((l) => /^(0|[1-9][0-9]{0,2})$/.test(l) && Number(l) <= 255);
    if (!quad) return false;
  }
  if (port !== undefined) {
    const def = scheme === 'https' ? '443' : '80';
    if (!/^(0|[1-9][0-9]{0,4})$/.test(port) || Number(port) > 65535 || port === def) return false;
  }
  const q = tail.indexOf('?');
  const path = q < 0 ? tail : tail.slice(0, q);
  const query = q < 0 ? undefined : tail.slice(q + 1);
  const PCT = '%[0-9A-Fa-f]{2}';
  const BASE = "A-Za-z0-9\\-._~!$&()*+,;=:@";
  if (!new RegExp(`^(?:[${BASE}/']|${PCT})*$`).test(path)) return false;
  if (path.split('/').some((seg) => ['.', '..', '%2e', '.%2e', '%2e.', '%2e%2e'].includes(seg.toLowerCase()))) return false;
  if (query !== undefined && !new RegExp(`^(?:[${BASE}/?]|${PCT})*$`).test(query)) return false;
  return true;
}
