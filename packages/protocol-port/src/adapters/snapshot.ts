// One-pass snapshot of a CALLER structure (draft, envelope, canonicalize input, understoodExt).
//
// Why: the JSON-domain check of legacy JCS reads own property DESCRIPTORS, while JSON.stringify and the `canonicalize`
// library read through [[Get]] (so a `get` trap can offer a toJSON that the check never saw) and each pass asks the object
// for its keys again (so a Proxy can answer differently the second time). Validate-then-serialize over the ORIGINAL is
// therefore a time-of-check/time-of-use gap. Here every structural fact is read exactly once:
//   Object.getPrototypeOf (once per object), Reflect.ownKeys (once per object), getOwnPropertyDescriptor (once per key).
// `get` is never invoked, accessors are never run. The result is plain data (fresh objects, own data properties only,
// built with defineProperty so a member literally named "__proto__" stays an ordinary own member). Everything after this
// point (JSON-domain validation, canonicalization, hashing, signing) operates on the snapshot only, never on the original.
//
// The walker mirrors the legacy JSON-domain rules (same texts, same depth counting) so a snapshot that survives it is a
// value legacy would also accept; legacy validation still runs on the snapshot (non-finite numbers, lone surrogates).
// Nothing here is a protocol primitive: no canonicalization, hashing or encoding.

export type SnapshotErrorKind =
  /** A nesting limit was hit (depth). */
  | 'limit'
  /** The value is outside the JSON domain (undefined, function, Date, cycle, accessor, symbol, sparse array...). */
  | 'domain'
  /** A top-level member that the caller's rules forbid (unknown draft member, reserved "__proto__", symbol key). */
  | 'member'
  /** The top-level value is not a plain, non-array object (only for snapshotRecord). */
  | 'not-record';

export class SnapshotError extends Error {
  readonly kind: SnapshotErrorKind;
  constructor(kind: SnapshotErrorKind, message: string) {
    super(message);
    this.name = 'SnapshotError';
    this.kind = kind;
  }
}

export interface RecordOptions {
  /** Top-level string keys that may appear. Any other own key (or any symbol key) is a 'member' error, before any value is read. */
  readonly allowedKeys?: ReadonlySet<string>;
  /** Top-level keys that are an error whatever the rest of the rules say (reserved names). */
  readonly forbiddenKeys?: ReadonlySet<string>;
  /** Top-level keys that are ignored entirely: their descriptors are never read and they do not appear in the snapshot. */
  readonly skipKeys?: ReadonlySet<string>;
  /** A top-level member whose value is `undefined` counts as ABSENT (the snapshot omits it) instead of a domain error. */
  readonly undefinedIsAbsent?: boolean;
}

const fail = (kind: SnapshotErrorKind, message: string): never => {
  throw new SnapshotError(kind, message);
};

const define = (target: Record<string, unknown>, key: string, value: unknown): void => {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
};

function isDataEnumerable(desc: PropertyDescriptor | undefined): desc is PropertyDescriptor & { value: unknown } {
  return desc !== undefined && 'value' in desc && desc.enumerable === true;
}

export function snapshotValue(value: unknown, maxDepth: number): unknown {
  return walk(value, 0, maxDepth, new Set<object>());
}

export function snapshotRecord(value: unknown, maxDepth: number, options: RecordOptions = {}): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return fail('not-record', 'not a plain object');
  if (maxDepth < 1) return fail('limit', 'JSON depth exceeded');
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return fail('not-record', 'Not a plain JSON object');
  const keys = Reflect.ownKeys(value);
  const strings: string[] = [];
  for (const k of keys) {
    if (typeof k === 'symbol') {
      fail(options.allowedKeys !== undefined ? 'member' : 'domain', options.allowedKeys !== undefined ? 'symbol-keyed member is not allowed' : 'Symbols are not allowed');
    } else {
      if (options.forbiddenKeys?.has(k) === true) fail('member', `reserved member name ${JSON.stringify(k)}`);
      if (options.allowedKeys !== undefined && !options.allowedKeys.has(k)) fail('member', `unknown member ${JSON.stringify(k.length > 40 ? `${k.slice(0, 40)}...` : k)}`);
      strings.push(k);
    }
  }
  const out: Record<string, unknown> = {};
  const active = new Set<object>([value]);
  for (const k of strings) {
    if (options.skipKeys?.has(k) === true) continue;
    const desc = Object.getOwnPropertyDescriptor(value, k);
    if (!isDataEnumerable(desc)) return fail('domain', 'Accessor or non-enumerable property is not allowed');
    if (desc.value === undefined && options.undefinedIsAbsent === true) continue;
    define(out, k, walk(desc.value, 1, maxDepth, active));
  }
  return out;
}

function walk(value: unknown, depth: number, maxDepth: number, active: Set<object>): unknown {
  if (value === null || typeof value === 'boolean' || typeof value === 'string' || typeof value === 'number') return value;
  if (typeof value !== 'object') return fail('domain', 'Not a JSON value');
  const nextDepth = depth + 1;
  if (nextDepth > maxDepth) return fail('limit', 'JSON depth exceeded');
  if (active.has(value)) return fail('domain', 'Cyclic JSON');
  active.add(value);
  try {
    const proto: unknown = Object.getPrototypeOf(value);
    const keys = Reflect.ownKeys(value);
    if (keys.some((k) => typeof k === 'symbol')) return fail('domain', 'Symbols are not allowed');
    if (Array.isArray(value)) return walkArray(value, proto, keys.length, nextDepth, maxDepth, active);
    if (proto !== Object.prototype && proto !== null) return fail('domain', 'Not a plain JSON object');
    const out: Record<string, unknown> = {};
    for (const k of keys as string[]) {
      const desc = Object.getOwnPropertyDescriptor(value, k);
      if (!isDataEnumerable(desc)) return fail('domain', 'Accessor or non-enumerable property is not allowed');
      define(out, k, walk(desc.value, nextDepth, maxDepth, active));
    }
    return out;
  } finally {
    active.delete(value);
  }
}

function walkArray(value: unknown[], proto: unknown, keyCount: number, depth: number, maxDepth: number, active: Set<object>): unknown[] {
  const lengthDesc = Object.getOwnPropertyDescriptor(value, 'length');
  const length: unknown = lengthDesc !== undefined && 'value' in lengthDesc ? lengthDesc.value : undefined;
  // length + 1 own keys (every index and 'length') BEFORE any allocation: a sparse 2^31-length array dies here.
  if (proto !== Array.prototype || typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0 || keyCount !== length + 1) {
    return fail('domain', 'Sparse or decorated array is not allowed');
  }
  const out: unknown[] = [];
  for (let i = 0; i < length; i++) {
    const desc = Object.getOwnPropertyDescriptor(value, String(i));
    if (!isDataEnumerable(desc)) return fail('domain', 'Invalid array element');
    out.push(walk(desc.value, depth, maxDepth, active));
  }
  return out;
}
