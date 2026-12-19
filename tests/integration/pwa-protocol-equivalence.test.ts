// W4-PORT equivalence: the PWA's direct legacy path (federation `verifyEnvelope`, hex CID, plain-Error messages: T-02)
// versus the ProtocolPort path behind the app boundary (`createAppProtocol({ wire: 'protocol-b64url-cid' })`).
// Same logical envelope, same key, same mutation, built once per wire format. Compared: accept/reject verdict and
// the thrown message. Synthetic data only. `@classrup/*` does not resolve from the repo root: relative barrels.
//
// FINDING pinned here (blocker B1 for rewiring the live callers): the two paths verify DIFFERENT wire formats.
// The port speaks CTR-FED-001 (base64url CID); every PWA record today carries a hex CID (IR-002). The cross-format
// cases below prove each side rejects the other's valid envelope.
import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../../packages/kernel/src/index.ts';
import {
  decodeBase64url,
  didFromPublicKey,
  ed25519GetPublicKey,
  ed25519Sign,
  encodeBase64url,
  type StatementSigner,
} from '../../packages/security/src/index.ts';
import { signEnvelope, strictCanonicalJson, verifyEnvelope } from '../../packages/federation/src/index.ts';
import { createLegacyTsPort, type PortErrorCode, type PortResult } from '../../packages/protocol-port/src/index.ts';
import { appProtocol } from '../../apps/pwa/src/protocol.ts';
import { createAppProtocol } from '../../apps/pwa/src/protocol-port-wire.ts';

const NOW_ISO = '2026-11-09T12:00:00.000Z';
const NOW = Date.parse(NOW_ISO);
const secretKey = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const did = didFromPublicKey(ed25519GetPublicKey(secretKey));
const otherSecret = Uint8Array.from({ length: 32 }, (_, i) => 200 - i);
const otherDid = didFromPublicKey(ed25519GetPublicKey(otherSecret));
const signer: StatementSigner = { principal: did, sign: async (b) => ed25519Sign(b, secretKey), lock() {} };
const identityKey = Uint8Array.from({ length: 32 }, (_, i) => (i === 0 ? 1 : 0));
const identityDid = didFromPublicKey(identityKey);

const port = createLegacyTsPort();
const portVerify = createAppProtocol({ wire: 'protocol-b64url-cid' }).verifyEnvelope;

interface Fields {
  readonly v: 1;
  readonly author: string;
  readonly type: string;
  readonly createdAt: string;
  readonly seq: number;
  readonly prev: string | null;
  readonly payload: unknown;
  readonly ext: Record<string, unknown>;
}
const base: Fields = { v: 1, author: did, type: 'classrup.test.equivalence/v1', createdAt: NOW_ISO, seq: 1, prev: null, payload: { note: 'synthetic', n: 1 }, ext: {} };

const ok = <T>(r: PortResult<T>): T => {
  if (!r.ok) throw new Error(`test setup: port failed ${r.error.code}`);
  return r.value;
};
const hexToBytes = (hex: string): Uint8Array => Uint8Array.from(hex.match(/../g) ?? [], (h) => Number.parseInt(h, 16));

type Sign = (message: Uint8Array) => Uint8Array | Promise<Uint8Array>;
const signWith = (key: Uint8Array): Sign => (m) => ed25519Sign(m, key);

/** Legacy (alpha) wire: hex CID over JCS(content), signature over JCS(envelope minus sig). */
async function alphaEnvelope(fields: Fields, sign: Sign): Promise<Record<string, unknown>> {
  const cid = `sha256-${await sha256Hex(strictCanonicalJson(fields))}`;
  const unsigned = { ...fields, cid };
  return { ...unsigned, sig: encodeBase64url(await sign(new TextEncoder().encode(strictCanonicalJson(unsigned)))) };
}
/** Protocol (CTR-FED-001) wire: base64url CID, same signed-bytes rule. Built through the port, not the app boundary. */
async function protocolEnvelope(fields: Fields, sign: Sign): Promise<Record<string, unknown>> {
  const cid = ok(await port.cidOf(fields));
  const unsigned = { ...fields, cid };
  return { ...unsigned, sig: encodeBase64url(await sign(ok(await port.canonicalize(unsigned)))) };
}

interface Pair { readonly alpha: unknown; readonly protocol: unknown }
const bothFormats = async (fields: Fields, sign: Sign): Promise<Pair> => ({ alpha: await alphaEnvelope(structuredClone(fields), sign), protocol: await protocolEnvelope(structuredClone(fields), sign) });
const mutate = (pair: Pair, f: (e: Record<string, unknown>) => Record<string, unknown>): Pair => ({ alpha: f(pair.alpha as Record<string, unknown>), protocol: f(pair.protocol as Record<string, unknown>) });

type Verdict = { readonly ok: true } | { readonly ok: false; readonly message: string };
async function run(fn: () => Promise<unknown>): Promise<Verdict> {
  try { await fn(); return { ok: true }; } catch (e) { return { ok: false, message: e instanceof Error ? e.message : String(e) }; }
}
const oldPath = (e: unknown, o: { now?: number } = { now: NOW }) => run(() => verifyEnvelope(e, o));
const newPath = (e: unknown, o: { now?: number } = { now: NOW }) => run(() => portVerify(e, o));
const portDirect = async (e: unknown): Promise<PortErrorCode | 'OK'> => {
  const r = await port.verifyEnvelope(typeof e === 'string' ? e : JSON.stringify(e));
  return r.ok ? 'OK' : r.error.code;
};

/** malleable S+L: S is the little-endian scalar in sig[32..64]; S+L < 2^256 so it still fits. */
function addGroupOrder(sigB64: string): string {
  const L = (1n << 252n) + 27742317777372353535851937790883648493n;
  const raw = decodeBase64url(sigB64, 64).slice();
  let s = 0n;
  for (let i = 63; i >= 32; i--) s = (s << 8n) | BigInt(raw[i]!);
  s += L;
  for (let i = 32; i < 64; i++) { raw[i] = Number(s & 0xffn); s >>= 8n; }
  return encodeBase64url(raw);
}
const flipFirstChar = (cid: string): string => `sha256-${cid[7] === 'a' ? 'b' : 'a'}${cid.slice(8)}`;

describe('W4-PORT equivalence: direct legacy verify vs ProtocolPort path behind the app boundary', () => {
  it('valid envelope: both accept; the logical content is identical and the CIDs are the same digest in two encodings', async () => {
    const pair = await bothFormats(base, signWith(secretKey));
    const old = await verifyEnvelope(pair.alpha, { now: NOW });
    const neu = await portVerify(pair.protocol, { now: NOW });
    expect(old.cid).toMatch(/^sha256-[0-9a-f]{64}$/); // wire format and hex CID preserved on the live path
    expect(neu.cid).toMatch(/^sha256-[A-Za-z0-9_-]{43}$/);
    expect(neu.cid).toBe(`sha256-${encodeBase64url(hexToBytes(old.cid.slice(7)))}`);
    for (const k of ['v', 'type', 'author', 'createdAt', 'seq', 'prev', 'payload', 'ext'] as const) expect(neu[k]).toEqual(old[k]);
    expect(Object.isFrozen(neu)).toBe(true);
    expect(Object.isFrozen(neu.payload)).toBe(true);
    expect(Object.isFrozen(old)).toBe(true);
  });

  it('valid envelope: the returned value is the signed file itself (main.ts downloads the verified value)', async () => {
    const pair = await bothFormats(base, signWith(secretKey));
    const neu = await portVerify(pair.protocol, { now: NOW });
    expect(JSON.parse(JSON.stringify(neu))).toEqual(pair.protocol);
    expect(strictCanonicalJson(neu)).toBe(strictCanonicalJson(pair.protocol));
  });

  const rejects: ReadonlyArray<readonly [string, () => Promise<Pair>, string, PortErrorCode]> = [
    ['tampered payload (cid and sig unchanged)', async () => mutate(await bothFormats(base, signWith(secretKey)), (e) => ({ ...e, payload: { note: 'tampered', n: 1 } })), 'CID mismatch', 'PORT_CID_MISMATCH'],
    ['wrong author, cid and sig unchanged', async () => mutate(await bothFormats(base, signWith(secretKey)), (e) => ({ ...e, author: otherDid })), 'CID mismatch', 'PORT_CID_MISMATCH'],
    ['wrong author with a correct cid, signed by the real key', () => bothFormats({ ...base, author: otherDid }, signWith(secretKey)), 'Invalid signature', 'PORT_SIGNATURE_INVALID'],
    ['bad CID: well formed, wrong digest', async () => {
      const p = await bothFormats(base, signWith(secretKey));
      return { alpha: { ...(p.alpha as object), cid: flipFirstChar((p.alpha as { cid: string }).cid) }, protocol: { ...(p.protocol as object), cid: flipFirstChar((p.protocol as { cid: string }).cid) } };
    }, 'CID mismatch', 'PORT_CID_MISMATCH'],
    ['bad CID: malformed', async () => mutate(await bothFormats(base, signWith(secretKey)), (e) => ({ ...e, cid: 'sha256-nothex' })), 'Invalid envelope identity', 'PORT_CID_MISMATCH'],
    ['malleable signature S+L', async () => mutate(await bothFormats(base, signWith(secretKey)), (e) => ({ ...e, sig: addGroupOrder(e['sig'] as string) })), 'Invalid signature', 'PORT_SIGNATURE_INVALID'],
    ['small-order did:key forgery (A=identity, R=identity, S=0) with a correct cid', () => bothFormats({ ...base, author: identityDid }, () => Uint8Array.from({ length: 64 }, (_, i) => (i === 0 ? 1 : 0))), 'Invalid signature', 'PORT_SIGNATURE_INVALID'],
  ];
  it.each(rejects)('%s: both reject with the same user-visible message; the port code is pinned', async (_name, build, message, code) => {
    const pair = await build();
    expect(await oldPath(pair.alpha)).toEqual({ ok: false, message });
    expect(await newPath(pair.protocol)).toEqual({ ok: false, message });
    // what the port itself said (the boundary only translates it)
    expect(await portDirect(pair.protocol)).toBe(code);
  });

  it('the S+L and identity-forgery inputs are really the attack shapes (textbook-equivalent), not just any bad signature', async () => {
    const pair = await bothFormats(base, signWith(secretKey));
    const sig = (pair.protocol as { sig: string }).sig;
    const bumped = decodeBase64url(addGroupOrder(sig), 64);
    const original = decodeBase64url(sig, 64);
    expect(bumped.slice(0, 32)).toEqual(original.slice(0, 32)); // R untouched, only S moved by exactly L
    expect(bumped.slice(32)).not.toEqual(original.slice(32));
    expect(bumped[63]! < 0x20).toBe(true); // S+L < 2^253: still a 32-byte scalar a lax verifier would reduce mod L
  });

  describe('malformed JSON / non-JSON input', () => {
    it.each([['truncated text', '{"v":1,'], ['empty string', ''], ['json null as text', 'null'], ['array', []], ['number', 7], ['null', null]])(
      '%s: both reject with the same message (Invalid envelope fields)', async (_n, input) => {
        const a = await oldPath(input);
        expect(a).toEqual({ ok: false, message: 'Invalid envelope fields' });
        expect(await newPath(input)).toEqual(a);
      });

    it('undefined: both reject with Not a JSON value', async () => {
      const a = await oldPath(undefined);
      expect(a).toEqual({ ok: false, message: 'Not a JSON value' });
      expect(await newPath(undefined)).toEqual(a);
    });

    it('out-of-domain values (NaN, undefined member, cycle, lone surrogate) are rejected on both paths, never serialized away', async () => {
      const pair = await bothFormats(base, signWith(secretKey));
      const cyclic: Record<string, unknown> = { ...(pair.protocol as object) };
      cyclic['payload'] = cyclic;
      for (const poison of [{ n: Number.NaN }, { n: undefined }, { s: '\ud800' }]) {
        expect((await oldPath({ ...(pair.alpha as object), payload: poison })).ok).toBe(false);
        expect((await newPath({ ...(pair.protocol as object), payload: poison })).ok).toBe(false);
      }
      expect((await newPath(cyclic)).ok).toBe(false);
    });

    it('raw wire text at the port itself: truncated text and a duplicated member are PORT_NOT_CANONICAL (an object can never carry a duplicate key, text can)', async () => {
      const pair = await bothFormats(base, signWith(secretKey));
      const text = JSON.stringify(pair.protocol);
      expect(await portDirect('{"v":1,')).toBe('PORT_NOT_CANONICAL');
      expect(await portDirect(text.replace('"seq":1', '"seq":1,"seq":1'))).toBe('PORT_NOT_CANONICAL');
      expect(await portDirect(text)).toBe('OK');
    });
  });

  describe('BLOCKER B1 evidence: the two paths verify different wire formats (IR-002)', () => {
    it('a valid legacy hex-CID envelope is rejected by the port with PORT_CID_MISMATCH', async () => {
      const pair = await bothFormats(base, signWith(secretKey));
      expect(await oldPath(pair.alpha)).toEqual({ ok: true });
      expect(await portDirect(pair.alpha)).toBe('PORT_CID_MISMATCH');
    });
    it('through the app boundary the same input is rejected fail-closed before any crypto', async () => {
      const pair = await bothFormats(base, signWith(secretKey));
      expect(await newPath(pair.alpha)).toEqual({ ok: false, message: 'Invalid envelope identity' });
    });
    it('and the legacy path rejects a valid protocol envelope (pinned in tests/compat too)', async () => {
      const pair = await bothFormats(base, signWith(secretKey));
      expect(await oldPath(pair.protocol)).toEqual({ ok: false, message: 'Invalid envelope identity' });
      expect(await newPath(pair.protocol)).toEqual({ ok: true });
    });
    it('real signer round trip: federation signEnvelope output is hex and the port refuses it', async () => {
      const signed = await signEnvelope(signer, { type: base.type, createdAt: NOW_ISO, seq: 1, prev: null, payload: base.payload });
      expect(signed.cid).toMatch(/^sha256-[0-9a-f]{64}$/);
      expect(await portDirect(JSON.parse(JSON.stringify(signed)))).toBe('PORT_CID_MISMATCH');
    });
  });

  describe('app policy parity (messages, order, fail-closed)', () => {
    const both = async (fields: Fields = base) => bothFormats(fields, signWith(secretKey));
    const sameMessage = async (pair: Pair, message: string, options: { now?: number; expectedType?: string; expectedAuthor?: string; maxAgeMs?: number } = { now: NOW }) => {
      expect(await oldPath(pair.alpha, options)).toEqual({ ok: false, message });
      expect(await newPath(pair.protocol, options)).toEqual({ ok: false, message });
    };
    const bothOk = async (pair: Pair, options: { now?: number; expectedType?: string; expectedAuthor?: string; maxAgeMs?: number }) => {
      expect(await oldPath(pair.alpha, options)).toEqual({ ok: true });
      expect(await newPath(pair.protocol, options)).toEqual({ ok: true });
    };

    it('expectedType and expectedAuthor', async () => {
      const pair = await both();
      await bothOk(pair, { now: NOW, expectedType: base.type, expectedAuthor: did });
      await sameMessage(pair, 'Wrong statement type', { now: NOW, expectedType: 'classrup.other/v1' });
      await sameMessage(pair, 'Unauthorized author', { now: NOW, expectedAuthor: otherDid });
    });

    it('validity window: 5 minute future skew, maxAgeMs, and a non-finite clock', async () => {
      const pair = await both();
      await bothOk(pair, { now: NOW - 300_000 });
      await sameMessage(pair, 'Statement outside validity window', { now: NOW - 300_001 });
      await bothOk(pair, { now: NOW + 1000, maxAgeMs: 1000 });
      await sameMessage(pair, 'Statement outside validity window', { now: NOW + 1001, maxAgeMs: 1000 });
      await sameMessage(pair, 'Invalid verification clock', { now: Number.NaN });
      await sameMessage(pair, 'Invalid verification clock', { now: NOW, maxAgeMs: -1 });
      await sameMessage(pair, 'Invalid verification clock', { now: NOW, maxAgeMs: Number.NaN });
      await sameMessage(pair, 'Invalid verification clock', { now: NOW, maxAgeMs: Number.POSITIVE_INFINITY });
    });

    it('structure the legacy wire forbids stays forbidden on the port path (the port itself would accept some of these)', async () => {
      const pair = await both();
      const cases: ReadonlyArray<readonly [string, (e: Record<string, unknown>) => Record<string, unknown>, string]> = [
        ['unknown top-level member', (e) => ({ ...e, extra: 1 }), 'Invalid envelope fields'],
        ['missing ext', ({ ext: _ext, ...e }) => e, 'Invalid envelope fields'],
        ['bad type name', (e) => ({ ...e, type: 'Not.A.Type' }), 'Unsupported envelope type/version'],
        ['v is 2', (e) => ({ ...e, v: 2 }), 'Unsupported envelope type/version'],
        ['createdAt without milliseconds', (e) => ({ ...e, createdAt: '2026-11-09T12:00:00Z' }), 'Invalid timestamp'],
        ['seq 0', (e) => ({ ...e, seq: 0 }), 'Invalid sequence'],
        ['seq 2 with null prev', (e) => ({ ...e, seq: 2 }), 'Invalid previous CID'],
        ['ext is an array', (e) => ({ ...e, ext: [] }), 'Invalid extensions'],
      ];
      for (const [, f, message] of cases) await sameMessage(mutate(pair, f), message);
    });

    it('E-04: pairs of simultaneous faults report in the legacy order on both paths', async () => {
      const pair = await both();
      await sameMessage(pair, 'Wrong statement type', { now: NOW, expectedType: 'classrup.other/v1', expectedAuthor: otherDid });
      await sameMessage(pair, 'Unauthorized author', { now: NOW - 600_000, expectedAuthor: otherDid });
      await sameMessage(mutate(pair, (e) => ({ ...e, type: 'Not.A.Type', cid: 'sha256-nothex' })), 'Unsupported envelope type/version');
      await sameMessage(mutate(pair, (e) => ({ ...e, seq: 0, createdAt: 'bad' })), 'Invalid timestamp');
      await sameMessage(mutate(pair, (e) => ({ ...e, ext: [], createdAt: 'bad' })), 'Invalid timestamp');
    });

    it('rows re-signed (not by mutating a signed envelope): impossible date, negative/5-digit year (E-03), malformed prev, offset timestamp', async () => {
      const first = await both();
      const rows: ReadonlyArray<readonly [string, Fields, string, PortErrorCode | 'OK']> = [
        ['impossible calendar date', { ...base, createdAt: '2026-02-30T12:00:00.000Z' }, 'Invalid timestamp', 'OK'],
        ['month 13 (Date.parse is NaN)', { ...base, createdAt: '2026-13-01T12:00:00.000Z' }, 'Invalid timestamp', 'PORT_ENVELOPE_INVALID'],
        ['negative year (-000001) round-trips toISOString (E-03)', { ...base, createdAt: '-000001-01-01T00:00:00.000Z' }, 'Invalid timestamp', 'OK'],
        ['5-digit year (+010000) round-trips toISOString (E-03)', { ...base, createdAt: '+010000-01-01T00:00:00.000Z' }, 'Invalid timestamp', 'OK'],
        ['RFC 3339 offset form the port itself would accept', { ...base, createdAt: '2026-11-09T12:00:00.000+00:00' }, 'Invalid timestamp', 'OK'],
        ['seq 2 with a malformed prev', { ...base, seq: 2, prev: 'garbage' }, 'Invalid previous CID', 'OK'],
        ['seq 2 with an empty prev', { ...base, seq: 2, prev: '' }, 'Invalid previous CID', 'OK'],
        ['seq 1 with a non-null prev', { ...base, seq: 1, prev: (first.protocol as { cid: string }).cid }, 'Invalid previous CID', 'OK'],
      ];
      for (const [name, fields, message, expectedPort] of rows) {
        const pair = await bothFormats(fields, signWith(secretKey));
        expect(await portDirect(pair.protocol), name).toBe(expectedPort);
        await sameMessage(pair, message);
      }
    });

    it('seq beyond the safe integer range is rejected on both paths', async () => {
      const pair = mutate(await both(), (e) => ({ ...e, seq: 2 ** 60 }));
      await sameMessage(pair, 'Invalid sequence');
    });

    it('signature encoding errors are rejected on both paths (the port collapses the finer legacy message)', async () => {
      const pair = await both();
      for (const sig of ['AAAA', `${(pair.protocol as { sig: string }).sig}=`, '']) {
        const m = mutate(pair, (e) => ({ ...e, sig }));
        expect((await oldPath(m.alpha)).ok).toBe(false);
        expect(await newPath(m.protocol)).toEqual({ ok: false, message: 'Invalid signature' });
      }
    });

    it('unsupported did: same message', async () => {
      const m = mutate(await both(), (e) => ({ ...e, author: 'did:key:zQ3shNotEd25519' }));
      const a = await oldPath(m.alpha);
      const b = await newPath(m.protocol);
      expect(a.ok).toBe(false);
      expect(b).toEqual(a);
    });

    it('chained envelope (seq 2) verifies on both paths', async () => {
      const first = await both();
      const chain = await bothFormats({ ...base, seq: 2, prev: (first.alpha as { cid: string }).cid }, signWith(secretKey));
      const protoChain = await protocolEnvelope({ ...base, seq: 2, prev: (first.protocol as { cid: string }).cid }, signWith(secretKey));
      expect(await oldPath(chain.alpha)).toEqual({ ok: true });
      expect(await newPath(protoChain)).toEqual({ ok: true });
    });
  });

  describe('bounded work before any adapter call (port wire)', () => {
    const limited = async (payload: unknown) => {
      const pair = await bothFormats(base, signWith(secretKey));
      const calls: string[] = [];
      const spied: typeof port = { ...port, canonicalize: (v) => { calls.push('canonicalize'); return port.canonicalize(v); }, verifyEnvelope: (r, o) => { calls.push('verifyEnvelope'); return port.verifyEnvelope(r, o); } };
      const verify = createAppProtocol({ adapter: spied, wire: 'protocol-b64url-cid' }).verifyEnvelope;
      const started = performance.now();
      const neu = await run(() => verify({ ...(pair.protocol as object), payload }, { now: NOW }));
      const elapsed = performance.now() - started;
      const old = await oldPath({ ...(pair.alpha as object), payload });
      return { neu, old, calls, elapsed };
    };
    const nest = (depth: number): unknown => { let v: unknown = 'leaf'; for (let i = 0; i < depth; i++) v = { n: v }; return v; };

    it.each([
      ['oversized (1.1 MB string)', () => ({ blob: 'x'.repeat(1_100_000) }), 'Envelope too large'],
      ['oversized (many keys, each small)', () => Object.fromEntries(Array.from({ length: 40_000 }, (_, i) => [`k${'y'.repeat(30)}${i}`, 'v'.repeat(10)])), 'Envelope too large'],
      ['deep (40 levels)', () => nest(40), 'JSON complexity exceeded'],
      ['wide object (60,000 members)', () => Object.fromEntries(Array.from({ length: 60_000 }, (_, i) => [`k${i}`, i])), 'JSON complexity exceeded'],
    ] as const)('%s: same message as the legacy path, rejected before the adapter is asked anything', async (_name, build, message) => {
      const { neu, old, calls, elapsed } = await limited(build());
      expect(old).toEqual({ ok: false, message });
      expect(neu).toEqual({ ok: false, message });
      expect(calls).toEqual([]);
      expect(elapsed).toBeLessThan(1000);
    });

    it('wide array (60,000 elements) and a hostile sparse array length are rejected with the legacy message, without enumerating', async () => {
      for (const payload of [Array.from({ length: 60_000 }, (_, i) => i), new Array(2 ** 31)]) {
        const { neu, old, calls, elapsed } = await limited(payload);
        expect(old.ok).toBe(false);
        expect(neu).toEqual(old);
        expect(calls).toEqual([]);
        expect(elapsed).toBeLessThan(1000);
      }
    });

    it('E-02: shared sparse arrays are rejected immediately with the legacy message and zero adapter calls', async () => {
      const sparse = new Array(49_999);
      const payload = Array(1000).fill(sparse);
      const { neu, old, calls, elapsed } = await limited(payload);
      expect(old).toEqual({ ok: false, message: 'Sparse or decorated array' });
      expect(neu).toEqual(old);
      expect(calls).toEqual([]);
      expect(elapsed).toBeLessThan(200);
    });

    it('F3: array elements are bounded before any adapter call (oversized string, deep nesting, wide object, getter element)', async () => {
      const arrayWithGetter: unknown[] = [0];
      let getterCalled = false;
      Object.defineProperty(arrayWithGetter, '0', {
        enumerable: true,
        configurable: true,
        get() { getterCalled = true; return 1; },
      });
      const deepArray = (depth: number): unknown => { let v: unknown = 'leaf'; for (let i = 0; i < depth; i++) v = [v]; return v; };
      const rows: ReadonlyArray<readonly [string, () => unknown, string]> = [
        ['oversized string inside array', () => ['x'.repeat(1_100_000)], 'Envelope too large'],
        ['array nested > 32', () => deepArray(40), 'JSON complexity exceeded'],
        ['array holding wide object', () => [Object.fromEntries(Array.from({ length: 60_000 }, (_, i) => [`k${i}`, i]))], 'JSON complexity exceeded'],
        ['array getter element', () => arrayWithGetter, 'Invalid array element'],
      ];
      for (const [name, build, message] of rows) {
        const { neu, old, calls } = await limited(build());
        expect(old, name).toEqual({ ok: false, message });
        expect(neu, name).toEqual(old);
        expect(calls, name).toEqual([]);
      }
      expect(getterCalled).toBe(false);
    });

    it('a typed array or class instance is refused without being enumerated, like the legacy path', async () => {
      for (const payload of [new Uint8Array(5_000_000), new (class Boxed { x = 1; })(), new Map([['k', 1]])]) {
        const { neu, old, calls, elapsed } = await limited(payload);
        expect(old.ok).toBe(false);
        expect(neu).toEqual(old);
        expect(calls).toEqual([]);
        expect(elapsed).toBeLessThan(1000);
      }
    });

    it('a cycle is refused with the legacy message', async () => {
      const cyc: Record<string, unknown> = { a: 1 };
      cyc['self'] = cyc;
      const { neu, old } = await limited(cyc);
      expect(old).toEqual({ ok: false, message: 'Cyclic JSON' });
      expect(neu).toEqual(old);
    });

    it('a getter is never invoked by the bounded walk', async () => {
      let called = false;
      const payload = { get trap() { called = true; return 1; } };
      const { neu } = await limited(payload);
      expect(neu.ok).toBe(false);
      expect(called).toBe(false);
    });

    it('limits are not tighter than legacy for ordinary content: 28 nested levels and 10,000 nodes still verify', async () => {
      const fields = { ...base, payload: { tree: nest(28), list: Array.from({ length: 10_000 }, (_, i) => i) } };
      const pair = await bothFormats(fields, signWith(secretKey));
      expect(await oldPath(pair.alpha)).toEqual({ ok: true });
      expect(await newPath(pair.protocol)).toEqual({ ok: true });
    });

    it('between the port limit (256 KiB) and the legacy limit (1 MiB) the port wire is stricter: the port will not even hash it, legacy accepts it', async () => {
      const fields = { ...base, payload: { blob: 'z'.repeat(300_000) } };
      expect(await oldPath(await alphaEnvelope(fields, signWith(secretKey)))).toEqual({ ok: true });
      const hashed = await port.cidOf(fields);
      expect(hashed.ok ? 'OK' : hashed.error.code).toBe('PORT_LIMIT_EXCEEDED');
      const unsigned = { ...fields, cid: `sha256-${'A'.repeat(43)}`, sig: encodeBase64url(new Uint8Array(64)) };
      expect(await portDirect(unsigned)).toBe('PORT_LIMIT_EXCEEDED'); // the size verdict precedes cid and signature on the port
      expect(await newPath(unsigned)).toEqual({ ok: false, message: 'Envelope too large' }); // the legacy text for the same fault
      const error = await portVerify(unsigned, { now: NOW }).catch((e: unknown) => e);
      expect((error as { portCode?: string }).portCode).toBe('PORT_LIMIT_EXCEEDED');
    });
  });

  describe('live wire: options pass through appProtocol exactly as through the direct federation verifier', () => {
    const live = (e: unknown, o?: object) => run(() => appProtocol.verifyEnvelope(e, o));
    const direct = (e: unknown, o?: object) => run(() => verifyEnvelope(e, o));

    it.each([
      ['no options', { now: NOW }, { ok: true }],
      ['matching expectedType and expectedAuthor', { now: NOW, expectedType: base.type, expectedAuthor: did }, { ok: true }],
      ['expectedType mismatch', { now: NOW, expectedType: 'classrup.other/v1' }, { ok: false, message: 'Wrong statement type' }],
      ['expectedAuthor mismatch', { now: NOW, expectedAuthor: otherDid }, { ok: false, message: 'Unauthorized author' }],
      ['createdAt exactly 5 minutes ahead of now', { now: NOW - 300_000 }, { ok: true }],
      ['createdAt 5 minutes + 1 ms ahead of now', { now: NOW - 300_001 }, { ok: false, message: 'Statement outside validity window' }],
      ['createdAt 10 minutes ahead of now', { now: NOW - 600_000 }, { ok: false, message: 'Statement outside validity window' }],
      ['age exactly maxAgeMs', { now: NOW + 1000, maxAgeMs: 1000 }, { ok: true }],
      ['age maxAgeMs + 1', { now: NOW + 1001, maxAgeMs: 1000 }, { ok: false, message: 'Statement outside validity window' }],
      ['negative maxAgeMs', { now: NOW, maxAgeMs: -1 }, { ok: false, message: 'Invalid verification clock' }],
      ['non-finite clock', { now: Number.NaN }, { ok: false, message: 'Invalid verification clock' }],
    ] as const)('%s', async (_name, options, expected) => {
      const pair = await bothFormats(base, signWith(secretKey));
      expect(await direct(pair.alpha, options)).toEqual(expected);
      expect(await live(pair.alpha, options)).toEqual(expected);
    });

    it('the accepted value is identical to the direct verifier result', async () => {
      const pair = await bothFormats(base, signWith(secretKey));
      expect(await appProtocol.verifyEnvelope(pair.alpha, { now: NOW })).toEqual(await verifyEnvelope(pair.alpha, { now: NOW }));
    });

    it('a tampered envelope is rejected on the live wire with CID mismatch', async () => {
      const pair = mutate(await bothFormats(base, signWith(secretKey)), (e) => ({ ...e, payload: { note: 'tampered', n: 1 } }));
      expect(await live(pair.alpha, { now: NOW })).toEqual({ ok: false, message: 'CID mismatch' });
    });
  });
});
