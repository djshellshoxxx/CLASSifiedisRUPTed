import canonicalize from 'canonicalize';
import { describe, expect, it } from 'vitest';
import { jcs } from './primitives.ts';

describe('JCS delegation', () => {
  it('DIV-04 jcs output (kernel serializer) is byte-identical to the RFC 8785 reference library on its input domain', () => {
    const value = { '\u20ac': 'Euro', '\r': 'CR', '1': [1e30, 4.5, 2e-3, -0, 1e-27], '\ud83d\ude00': '\u000f\n"\\', __proto__x: null, z: { b: true, a: [] } };
    for (const v of [value, JSON.parse('{"__proto__":1,"a":{}}'), [value, 'x', 333333333.33333329]]) {
      expect(jcs(v)).toBe(canonicalize(v));
    }
  });
});
