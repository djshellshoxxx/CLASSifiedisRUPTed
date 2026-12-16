// independent test oracle: intentionally not shared with production code
// WRONG-ON-PURPOSE canonical form: sorts object keys by Unicode code point. RFC 8785 requires UTF-16 code unit
// order; the two differ for astral characters vs U+E000..U+FFFF. Feeds the `jcs-codepoint-key-order` mutant.
const byCodePoint = (a: string, b: string): number => {
  const x = [...a].map((c) => c.codePointAt(0) ?? 0);
  const y = [...b].map((c) => c.codePointAt(0) ?? 0);
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return (x[i] ?? 0) - (y[i] ?? 0);
  return x.length - y.length;
};

export function jcsCodePointOrder(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(jcsCodePointOrder).join(',')}]`;
  if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort(byCodePoint).map((k) => `${JSON.stringify(k)}:${jcsCodePointOrder(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}
