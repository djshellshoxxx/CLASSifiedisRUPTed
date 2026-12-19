// F04.S02.M02 input budget: bounds an untrusted JSON-like value BEFORE it is serialized or parsed further, so an oversized,
// deeply nested or cyclic object never costs more than the budget (PS-038-07 abuse controls, CTR-VAL-001 size limits).

/** Deepest nesting of a signed extension statement (envelope > payload / ext) with generous slack. */
export const MAX_ENVELOPE_DEPTH = 6;
/** Largest number of values (members and elements) a signed statement can need; the real envelope has about 30. */
export const MAX_ENVELOPE_NODES = 128;

/**
 * True when `value` is plain JSON (objects, arrays, strings, finite numbers, booleans, null) within the depth, node and
 * size budget. The size is a lower bound of the serialized UTF-8 length (every UTF-16 unit is at least one byte), so
 * nothing that fits is refused here and the exact byte check on the serialized text remains the final word. The walk
 * stops at the first violation, so its cost is bounded by the budget whatever the input looks like.
 */
export function jsonWithinBudget(value: unknown, maxBytes: number): boolean {
  try {
    let nodes = 0;
    let bytes = 0;
    const stack: Array<{ readonly v: unknown; readonly depth: number }> = [{ v: value, depth: 0 }];
    while (stack.length > 0) {
      const { v, depth } = stack.pop() as { v: unknown; depth: number };
      nodes += 1;
      if (nodes > MAX_ENVELOPE_NODES || depth > MAX_ENVELOPE_DEPTH) return false;
      if (v === null || typeof v === 'boolean') {
        bytes += 4;
      } else if (typeof v === 'string') {
        bytes += v.length;
      } else if (typeof v === 'number') {
        if (!Number.isFinite(v)) return false;
        bytes += 1;
      } else if (Array.isArray(v)) {
        if (v.length > MAX_ENVELOPE_NODES) return false;
        bytes += 1;
        for (const item of v) stack.push({ v: item, depth: depth + 1 });
      } else if (typeof v === 'object') {
        const proto = Object.getPrototypeOf(v) as unknown;
        if (proto !== Object.prototype && proto !== null) return false;
        let keyCount = 0;
        for (const key in v) {
          if (!Object.hasOwn(v, key)) continue;
          keyCount += 1;
          if (keyCount > MAX_ENVELOPE_NODES) return false;
          bytes += key.length + 3;
          stack.push({ v: (v as Record<string, unknown>)[key], depth: depth + 1 });
        }
      } else {
        return false; // undefined, function, symbol, bigint: not JSON
      }
      if (bytes > maxBytes) return false;
    }
    return true;
  } catch {
    return false;
  }
}
