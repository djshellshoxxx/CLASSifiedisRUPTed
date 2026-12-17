// independent test oracle: intentionally not shared with production code
// Deterministic JSON-ish text with sorted keys. Used ONLY to compare results across ports WITHOUT trusting any
// port's own canonicalizer (diffPorts) and to compare signed envelopes in conformance. Not RFC 8785: no number
// formatting rules, no UTF-16 key ordering guarantees beyond JS default sort; Uint8Array renders as hex.
const HEX = '0123456789abcdef';

function hexOf(bytes: Uint8Array): string {
  let out = '';
  for (const b of bytes) out += HEX[b >> 4]! + HEX[b & 15]!;
  return out;
}

export function stableStringify(value: unknown): string {
  if (value instanceof Uint8Array) return `bytes:${hexOf(value)}`;
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'undefined';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`).join(',')}}`;
}
