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
import type { ExtensionErrorCode, ExtensionResult } from '../port.ts';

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
  /**
   * The same for object members at any depth. Only for unsigned caller metadata (chain state): inside signed content an
   * `undefined` stays an error. An `undefined` array element is always an error.
   */
  readonly nestedUndefinedIsAbsent?: boolean;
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
    define(out, k, walk(desc.value, 1, maxDepth, active, options.nestedUndefinedIsAbsent === true));
  }
  return out;
}

function walk(value: unknown, depth: number, maxDepth: number, active: Set<object>, omitUndefined = false): unknown {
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
    if (Array.isArray(value)) return walkArray(value, proto, keys.length, nextDepth, maxDepth, active, omitUndefined);
    if (proto !== Object.prototype && proto !== null) return fail('domain', 'Not a plain JSON object');
    const out: Record<string, unknown> = {};
    for (const k of keys as string[]) {
      const desc = Object.getOwnPropertyDescriptor(value, k);
      if (!isDataEnumerable(desc)) return fail('domain', 'Accessor or non-enumerable property is not allowed');
      if (desc.value === undefined && omitUndefined) continue;
      define(out, k, walk(desc.value, nextDepth, maxDepth, active, omitUndefined));
    }
    return out;
  } finally {
    active.delete(value);
  }
}

function walkArray(value: unknown[], proto: unknown, keyCount: number, depth: number, maxDepth: number, active: Set<object>, omitUndefined: boolean): unknown[] {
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
    out.push(walk(desc.value, depth, maxDepth, active, omitUndefined));
  }
  return out;
}

/* ---------------------------------------------------------------- extension inputs (shared by both adapters) */

export type InputResult =
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly code: 'PORT_INVALID_INPUT' | 'PORT_LIMIT_EXCEEDED' | 'PORT_ENVELOPE_INVALID' | 'PORT_CANONICALIZATION_FAILED'; readonly message: string };

/** Largest row list the chain rules accept (the SDK's bound, twice the tenant buffer cap). */
const MAX_CHAIN_ROWS = 10_000;
const MAX_RELAY_ENVELOPES = 100;
const MAX_BATCH_ID_LENGTH = 128;
const ENVELOPE_DEPTH = 32;

type Check = (x: unknown) => boolean;

const isRecord = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === 'object' && !Array.isArray(x);
const text: Check = (x) => typeof x === 'string';
const named: Check = (x) => typeof x === 'string' && x.length > 0;
const int: Check = (x) => Number.isSafeInteger(x);
const uint: Check = (x) => Number.isSafeInteger(x) && (x as number) >= 0;
const bool: Check = (x) => typeof x === 'boolean';
const optional = (c: Check): Check => (x) => x === undefined || x === null || c(x);
const shape = (members: Readonly<Record<string, Check>>): Check => (x) =>
  isRecord(x) && Object.entries(members).every(([k, c]) => c(Object.hasOwn(x, k) ? x[k] : undefined));
const rows = (c: Check): Check => (x) => Array.isArray(x) && x.every(c);

const linkMembers = { cid: named, author: named, signerKey: named, stream: named, seq: int, prev: optional(named) };
/** `prev` is absent exactly at `seq` 1. */
const chained: Check = (x) => {
  const r = x as Record<string, unknown>;
  return (r['seq'] as number) >= 1 && (r['seq'] === 1) === ((r['prev'] ?? null) === null);
};
const link: Check = (x) => shape(linkMembers)(x) && chained(x);
const buffered: Check = (x) =>
  shape({ ...linkMembers, id: named, source: text, isFreshAuthor: bool, receivedAtMs: int, bufferedUntilMs: int, heldOnFork: optional(bool) })(x) && chained(x);
const head = shape({ seq: uint, cid: text });
const version = shape({ registryVersion: optional(uint), author: text, signerKey: text, stream: text, seq: uint });

const CHAIN_INPUTS = {
  chainDecide: shape({
    source: named,
    nowMs: int,
    view: shape({
      head: optional(head),
      knownCids: optional(rows(text)),
      neighbours: optional(rows(shape({ cid: text, seq: uint, prev: optional(text) }))),
      openForks: optional(shape({ cids: rows(text), conflictSeqs: optional(rows(uint)) })),
      authorAnchoredAtMs: optional(int),
      authorAcceptedCount: optional(uint),
      bufferedEntries: optional(rows(buffered)),
    }),
  }),
  chainDrain: shape({ head, bufferedEntries: rows(buffered) }),
  chainExpired: shape({
    bufferedEntries: rows(buffered),
    nowMs: int,
    headSeq: optional(uint),
    headSeqByChain: optional((x) => isRecord(x) && Object.values(x).every(uint)),
    lastObservedNowMs: optional(int),
    heldOnForkIds: optional(rows(text)),
  }),
  chainVerify: shape({ links: rows(link) }),
  tombstoneEffect: shape({
    type: text,
    author: text,
    signerKey: text,
    signerAuthorized: optional(bool),
    signerIsRelay: optional(bool),
    targetAuthor: optional(text),
    issuerPending: optional(uint),
    tenantPending: optional(uint),
    receiver: (x) => x === 'issuing_relay' || x === 'peer_relay' || x === 'vault',
  }),
  checkRecordTime: shape({ createdAtMs: int, nowMs: int, maxAgeMs: optional(uint), ownImport: optional(bool) }),
  recordSupersedes: shape({ newer: version, older: version }),
} as const;

export type ChainOperation = keyof typeof CHAIN_INPUTS;

/** A list anywhere in the input longer than the row bound. */
function oversized(x: unknown): boolean {
  if (Array.isArray(x)) return x.length > MAX_CHAIN_ROWS || x.some(oversized);
  return isRecord(x) && Object.values(x).some(oversized);
}

function snapshotInput(input: unknown, maxDepth: number, nestedUndefinedIsAbsent = false): InputResult {
  try {
    return { ok: true, value: snapshotRecord(input, maxDepth, { undefinedIsAbsent: true, nestedUndefinedIsAbsent }) };
  } catch (e) {
    if (!(e instanceof SnapshotError)) throw e;
    return { ok: false, code: e.kind === 'limit' ? 'PORT_LIMIT_EXCEEDED' : 'PORT_INVALID_INPUT', message: e.message };
  }
}

/** The caller's chain input as one validated snapshot. Chain state is caller-owned, so every defect is a caller bug. */
export function snapshotChainInput(operation: ChainOperation, input: unknown): InputResult {
  // Chain inputs hold no signed content, so `{x: undefined}` means what the declared optional `x?` means.
  const snap = snapshotInput(input, ENVELOPE_DEPTH, true);
  if (!snap.ok) return snap;
  if (oversized(snap.value)) return { ok: false, code: 'PORT_LIMIT_EXCEEDED', message: `${operation}: more than ${MAX_CHAIN_ROWS} rows` };
  return CHAIN_INPUTS[operation](snap.value) ? snap : { ok: false, code: 'PORT_INVALID_INPUT', message: `${operation}: malformed input` };
}

const hasNonFinite = (x: unknown): boolean =>
  typeof x === 'number' ? !Number.isFinite(x) : x !== null && typeof x === 'object' && Object.values(x).some(hasNonFinite);

/** The caller's relay batch as one validated snapshot; `value.envelopes` are plain objects (1..100). */
export function snapshotRelayBatch(input: unknown): InputResult {
  const invalid = (message: string): InputResult => ({ ok: false, code: 'PORT_INVALID_INPUT', message });
  // Two levels (the input and its list) above the envelopes.
  const snap = snapshotInput(input, ENVELOPE_DEPTH + 2);
  if (!snap.ok) return snap;
  const { targetUri, keyid, batchId, nowMs, expiresInSec, envelopes } = snap.value;
  if (typeof targetUri !== 'string' || typeof keyid !== 'string' || keyid.length === 0) return invalid('targetUri and keyid must be strings');
  if (typeof batchId !== 'string' || batchId.length === 0 || batchId.length > MAX_BATCH_ID_LENGTH || /\p{Cs}/u.test(batchId)) {
    return invalid(`batchId must be 1..${MAX_BATCH_ID_LENGTH} characters`);
  }
  if (!uint(nowMs)) return invalid('nowMs must be a non-negative integer');
  if (expiresInSec !== undefined && !int(expiresInSec)) return invalid('expiresInSec must be an integer');
  if (!Array.isArray(envelopes) || envelopes.length === 0) return invalid('envelopes must be a non-empty array');
  if (envelopes.length > MAX_RELAY_ENVELOPES) return { ok: false, code: 'PORT_LIMIT_EXCEEDED', message: `more than ${MAX_RELAY_ENVELOPES} envelopes` };
  if (!envelopes.every(isRecord) || envelopes.some((e) => Object.hasOwn(e, '__proto__'))) {
    return { ok: false, code: 'PORT_ENVELOPE_INVALID', message: 'every envelope must be a plain object without a reserved member' };
  }
  if (hasNonFinite(envelopes)) return { ok: false, code: 'PORT_CANONICALIZATION_FAILED', message: 'an envelope contains a non-finite number' };
  return snap;
}

export const extensionErr = (code: ExtensionErrorCode, message: string, cause?: unknown): ExtensionResult<never> => ({
  ok: false,
  error: cause === undefined ? { code, message } : { code, message, cause },
});

/** The extension operations' last-resort net: a throw is an adapter defect, never a protocol verdict, never escapes. */
export async function guardExtension<T>(adapter: string, fn: () => ExtensionResult<T> | Promise<ExtensionResult<T>>): Promise<ExtensionResult<T>> {
  try {
    return await fn();
  } catch (e) {
    return extensionErr('PORT_INTERNAL', `${adapter} adapter threw ${e instanceof Error ? e.name : typeof e}`, e);
  }
}
