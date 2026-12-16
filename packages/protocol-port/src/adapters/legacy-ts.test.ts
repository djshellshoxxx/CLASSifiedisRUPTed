import { canonicalizeBytes, cidOf as legacyCidOf, ed25519GetPublicKey, ed25519Sign, encodeBase64url, federationCryptoOps } from '@classrup/federation';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { TEMPORARY_ADAPTER, createLegacyTsPort, type EnvelopeDraft, type PortVerifiedEnvelope, type ProtocolPort, type SignedEnvelope } from '../index.ts';
import { UNPINNED_LEGACY_BEHAVIOURS } from '../testing.ts';
import { classifyThrow } from './legacy-ts.ts';

const port: ProtocolPort = createLegacyTsPort();
const SEED = Uint8Array.from({ length: 32 }, (_, i) => i);
const OTHER_SEED = Uint8Array.from({ length: 32 }, (_, i) => 0xa0 + i);
const NOW = '2026-11-04T10:00:00.000Z';

async function authorOf(seed: Uint8Array): Promise<string> {
  const r = await port.didKeyEncode(ed25519GetPublicKey(seed));
  if (!r.ok) throw new Error('did encode failed');
  return r.value;
}

async function draft(overrides: Partial<EnvelopeDraft> = {}): Promise<EnvelopeDraft> {
  return {
    v: 1,
    type: 'classrup.bazaar.listing/v1',
    author: await authorOf(SEED),
    createdAt: NOW,
    seq: 1,
    prev: null,
    payload: { title: 'Bike', amountMinor: '4500', currency: 'EUR' },
    ext: { stream: 'pub', audience: 'public' },
    ...overrides,
  };
}

describe('TEMPORARY_ADAPTER registration', () => {
  it('declares the legacy adapter as temporary, owned, not SDK compliance, with replacement condition', () => {
    expect(TEMPORARY_ADAPTER).toEqual({
      id: 'legacy-ts',
      owner: 'app-integration',
      status: 'temporary',
      replacementCondition:
        'Rust SDK adapter passes runConformance() and diffPorts() with 0 diffs against tests/fixtures/federation corpus, then legacy adapter is removed',
      notSdkCompliance: true,
    });
    expect(Object.isFrozen(TEMPORARY_ADAPTER)).toBe(true);
  });

  it('info() identifies the adapter and reports no SDK version', async () => {
    const info = await port.info();
    expect(info.implementation).toBe(TEMPORARY_ADAPTER.id);
    expect(info.sdkVersion).toBeNull();
    expect(info.protocolVersion).toBe(1);
  });
});

describe('legacy-ts adapter: happy paths', () => {
  it('sign -> verify round trip, deterministic, and verify accepts string or UTF-8 bytes', async () => {
    const d = await draft();
    const s1 = await port.signEnvelope(d, SEED);
    const s2 = await port.signEnvelope(d, SEED);
    expect(s1.ok && s2.ok).toBe(true);
    if (!s1.ok || !s2.ok) return;
    expect(s1.value).toEqual(s2.value);
    expect(s1.value.cid).toMatch(/^sha256-[A-Za-z0-9_-]{43}$/);
    const wire = JSON.stringify(s1.value);
    const viaString = await port.verifyEnvelope(wire);
    const viaBytes = await port.verifyEnvelope(new TextEncoder().encode(wire));
    expect(viaString).toEqual({ ok: true, value: { cid: s1.value.cid, author: d.author, signerKey: d.author, signerIsAuthor: true, envelope: JSON.parse(wire) } });
    expect(viaBytes).toEqual(viaString);
    const cid = await port.cidOf(s1.value);
    expect(cid).toEqual({ ok: true, value: s1.value.cid });
  });

  it('does not freeze or otherwise mutate the caller draft (legacy deep-freezes payload in place; adapter detaches)', async () => {
    const d = await draft({ payload: { nested: { a: 1 }, list: [1, 2] } });
    const r = await port.signEnvelope(d, SEED);
    expect(r.ok).toBe(true);
    expect(Object.isFrozen(d.payload)).toBe(false);
    expect(Object.isFrozen((d.payload as { nested: object }).nested)).toBe(false);
    (d.payload as { nested: { a: number } }).nested.a = 2;
  });

  it('ext.crit: unknown critical extension rejected, accepted when listed in understoodExt', async () => {
    const d = await draft({ ext: { stream: 'pub', crit: ['x-feature'], 'x-feature': 1 } });
    const s = await port.signEnvelope(d, SEED);
    expect(s.ok).toBe(true);
    if (!s.ok) return;
    const wire = JSON.stringify(s.value);
    const bad = await port.verifyEnvelope(wire);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error.code).toBe('PORT_EXT_REJECTED');
    const good = await port.verifyEnvelope(wire, { understoodExt: ['x-feature'] });
    expect(good.ok).toBe(true);
  });

  it('ext rule violations: the SAME legacy verdict is a caller bug on sign and a wire verdict on verify', async () => {
    const bad = await draft({ ext: { stream: 'pub', crit: [] } });
    const s = await port.signEnvelope(bad, SEED);
    expect(s.ok === false && s.error.code).toBe('PORT_INVALID_INPUT'); // caller built it: caller bug
    const good = await port.signEnvelope(await draft(), SEED);
    if (!good.ok) throw new Error('sign failed');
    const wire = JSON.parse(JSON.stringify(good.value)) as Record<string, unknown>;
    wire['ext'] = { stream: 'pub', crit: [] }; // remote peer built it: a verdict about hostile input
    const v = await port.verifyEnvelope(JSON.stringify(wire));
    expect(v.ok === false && v.error.code).toBe('PORT_EXT_REJECTED');
  });
});

describe('author is a CLAIM: signerIsAuthor', () => {
  const ATTACKER = Uint8Array.from({ length: 32 }, (_, i) => 0x40 + i);

  it('author signs itself => signerIsAuthor true', async () => {
    const s = await port.signEnvelope(await draft(), SEED);
    if (!s.ok) throw new Error('sign failed');
    const v = await port.verifyEnvelope(JSON.stringify(s.value));
    expect(v.ok && v.value.signerIsAuthor).toBe(true);
  });

  it('attacker key signs with author=<victim did> and ext.signerKey=<attacker did>: verify is ok, author is NOT authenticated', async () => {
    const victim = await authorOf(SEED);
    const attacker = await authorOf(ATTACKER);
    const forged = await port.signEnvelope(await draft({ author: victim, ext: { stream: 'pub', signerKey: attacker } }), ATTACKER);
    expect(forged.ok).toBe(true);
    if (!forged.ok) return;
    const v = await port.verifyEnvelope(JSON.stringify(forged.value));
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    expect(v.value.author).toBe(victim);
    expect(v.value.signerKey).toBe(attacker);
    expect(v.value.signerIsAuthor).toBe(false);
  });

  it('signerKey explicitly equal to author still counts as signerIsAuthor', async () => {
    const author = await authorOf(SEED);
    const s = await port.signEnvelope(await draft({ ext: { stream: 'pub', signerKey: author } }), SEED);
    if (!s.ok) throw new Error('sign failed');
    const v = await port.verifyEnvelope(JSON.stringify(s.value));
    expect(v.ok && v.value.signerIsAuthor).toBe(true);
  });
});

describe('detach shield: caller objects are never mutated, never passed through', () => {
  const snapshot = (d: unknown): string => JSON.stringify(d, (_k, v) => (typeof v === 'number' && !Number.isFinite(v) ? String(v) : v));

  it('unknown top-level keys are REJECTED with PORT_ENVELOPE_INVALID (contract pin: never silently dropped), whatever their value', async () => {
    for (const extra of [{ note: 'x' }, { note: undefined }, { meta: new Date(0) }, { cb: () => 1 }, { n: Number.NaN }]) {
      const d = { ...(await draft({ payload: { a: { b: 1 } }, ext: { stream: 'pub', k: { z: 1 } } })), ...extra } as EnvelopeDraft;
      const r = await port.signEnvelope(d, SEED);
      expect(r.ok, JSON.stringify(Object.keys(extra))).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('PORT_ENVELOPE_INVALID');
      const payload = d.payload as { a: object };
      expect(Object.isFrozen(d.payload)).toBe(false);
      expect(Object.isFrozen(payload.a)).toBe(false);
      expect(Object.isFrozen((d.ext as { k: object }).k)).toBe(false);
    }
  });

  it('a non-JSON value inside a KNOWN key is CANONICALIZATION_FAILED and the caller payload is untouched', async () => {
    const payload = { a: { b: 1 }, when: new Date(0) };
    const d = await draft({ payload });
    const r = await port.signEnvelope(d, SEED);
    expect(r.ok === false && r.error.code).toBe('PORT_CANONICALIZATION_FAILED');
    expect(Object.isFrozen(payload)).toBe(false);
    expect(Object.isFrozen(payload.a)).toBe(false);
  });

  it('accessor properties are rejected without ever running the getter', async () => {
    let calls = 0;
    const base = await draft();
    const withGetterAuthor = Object.defineProperty({ ...base }, 'author', { enumerable: true, get: () => { calls++; return base.author; } });
    const withGetterPayload = { ...base, payload: Object.defineProperty({}, 'x', { enumerable: true, get: () => { calls++; return 1; } }) };
    for (const d of [withGetterAuthor, withGetterPayload]) {
      const r = await port.signEnvelope(d as EnvelopeDraft, SEED);
      expect(r.ok === false && r.error.code).toBe('PORT_CANONICALIZATION_FAILED');
    }
    expect(calls).toBe(0);
  });

  it('a draft that is not a plain object (class instance, array, null, string, number) is a mistyped WHOLE argument: PORT_INVALID_INPUT', async () => {
    class Draftish { v = 1; }
    for (const d of [new Draftish(), [], null, 'x', 5, new Date(0)]) {
      const r = await port.signEnvelope(d as unknown as EnvelopeDraft, SEED);
      expect(r.ok === false && r.error.code, String(d)).toBe('PORT_INVALID_INPUT');
    }
  });

  it('signing leaves the draft deep-equal to its snapshot and a frozen draft signs fine', async () => {
    const d = await draft({ payload: { nested: { a: 1 }, list: [1, { z: 2 }] }, ext: { stream: 'pub', k: [1] } });
    const before = snapshot(d);
    expect((await port.signEnvelope(d, SEED)).ok).toBe(true);
    expect(snapshot(d)).toBe(before);
    const frozen = Object.freeze({ ...d, payload: Object.freeze({ a: 1 }) });
    expect((await port.signEnvelope(frozen, SEED)).ok).toBe(true);
  });

  it('the signed envelope does not alias the draft: editing the draft payload afterwards changes nothing', async () => {
    const d = await draft({ payload: { nested: { a: 1 } } });
    const r = await port.signEnvelope(d, SEED);
    if (!r.ok) throw new Error('sign failed');
    (d.payload as { nested: { a: number } }).nested.a = 999;
    expect((r.value.payload as { nested: { a: number } }).nested.a).toBe(1);
  });

  it('`ext: undefined` behaves like an absent ext (optional key)', async () => {
    const a = await port.signEnvelope({ ...(await draft()), ext: undefined } as EnvelopeDraft, SEED);
    const { ext: _ext, ...noExt } = await draft();
    const b = await port.signEnvelope(noExt as EnvelopeDraft, SEED);
    expect(a.ok && b.ok).toBe(true);
    if (a.ok && b.ok) expect(a.value).toEqual(b.value);
  });
});

describe('adapter catch blocks are narrowed: only known JCS rejections are protocol verdicts', () => {
  it('known legacy rejection texts => PORT_CANONICALIZATION_FAILED, or PORT_LIMIT_EXCEEDED for the two limit texts', () => {
    for (const m of [
      'Not a JSON value',
      'Non-finite number is not allowed',
      'Lone surrogate is not allowed',
      'Lone surrogate key is not allowed',
      'Cyclic JSON',
      'Symbols are not allowed',
      'Sparse or decorated array is not allowed',
      'Invalid array element',
      'Not a plain JSON object',
      'toJSON is not allowed',
      'Accessor or non-enumerable property is not allowed',
    ]) {
      expect(classifyThrow(new Error(m)), m).toBe('PORT_CANONICALIZATION_FAILED');
    }
    for (const m of ['JSON depth exceeded', 'Canonical JSON exceeds maxBytes']) expect(classifyThrow(new Error(m)), m).toBe('PORT_LIMIT_EXCEEDED');
  });

  it('anything else (unknown message, RangeError, TypeError, non-Error) => PORT_INTERNAL, never a protocol verdict', () => {
    expect(classifyThrow(new Error('something new upstream'))).toBe('PORT_INTERNAL');
    expect(classifyThrow(new RangeError('Invalid maxDepth'))).toBe('PORT_INTERNAL');
    expect(classifyThrow(new TypeError('Not a JSON value'))).toBe('PORT_INTERNAL');
    expect(classifyThrow('Not a JSON value')).toBe('PORT_INTERNAL');
    expect(classifyThrow(undefined)).toBe('PORT_INTERNAL');
  });

  it('canonicalize on real non-JSON input still maps to CANONICALIZATION_FAILED through the narrowed path', async () => {
    for (const v of [undefined, Number.NaN, () => 1, 1n, Symbol('s'), new Date(0), { a: undefined }, '\ud800']) {
      const r = await port.canonicalize(v);
      expect(r.ok === false && r.error.code, String(v)).toBe('PORT_CANONICALIZATION_FAILED');
    }
  });
});

describe('legacy-ts adapter: failures are values, never throws', () => {
  it('maps legacy failures to PortErrorCode and keeps the legacy AppError as cause', async () => {
    const s = await port.signEnvelope(await draft(), SEED);
    if (!s.ok) throw new Error('sign failed');
    const wire = JSON.parse(JSON.stringify(s.value)) as Record<string, unknown>;

    const badCid = await port.verifyEnvelope(JSON.stringify({ ...wire, cid: `sha256-${'A'.repeat(43)}` }));
    expect(badCid.ok).toBe(false);
    if (!badCid.ok) {
      expect(badCid.error.code).toBe('PORT_CID_MISMATCH');
      expect((badCid.error.cause as { code: string }).code).toBe('FEDERATION_CID_MISMATCH');
      expect(badCid.error.message).toContain('FEDERATION_CID_MISMATCH');
    }

    const v2 = await port.verifyEnvelope(JSON.stringify({ ...wire, v: 2 }));
    expect(v2.ok === false && v2.error.code).toBe('PORT_UNSUPPORTED_VERSION');

    const sigFlip = await port.verifyEnvelope(JSON.stringify({ ...wire, sig: `${'A'.repeat(86)}` }));
    expect(sigFlip.ok === false && sigFlip.error.code).toBe('PORT_SIGNATURE_INVALID');
  });

  it('returns PORT_INVALID_INPUT for mistyped arguments instead of throwing', async () => {
    const hostile: [string, () => Promise<unknown>][] = [
      ['verify(undefined)', () => port.verifyEnvelope(undefined as never)],
      ['verify(123)', () => port.verifyEnvelope(123 as never)],
      ['verify(object)', () => port.verifyEnvelope({} as never)],
      ['verify(null)', () => port.verifyEnvelope(null as never)],
      ['sha256(string)', () => port.sha256Base64url('abc' as never)],
      ['sha256(undefined)', () => port.sha256Base64url(undefined as never)],
      ['didKeyEncode(string)', () => port.didKeyEncode('abc' as never)],
      ['didKeyDecode(number)', () => port.didKeyDecode(5 as never)],
      ['sign(short key)', async () => port.signEnvelope(await draft(), new Uint8Array(31))],
      ['sign(string key)', async () => port.signEnvelope(await draft(), 'k' as never)],
    ];
    for (const [name, call] of hostile) {
      const r = (await call()) as { ok: boolean; error?: { code: string } };
      expect(r.ok, name).toBe(false);
      expect(r.error?.code, name).toBe('PORT_INVALID_INPUT');
    }
  });

  it('returns CANONICALIZATION_FAILED for non-JSON canonicalize inputs, NOT_CANONICAL for malformed wire text, ENVELOPE_INVALID for JSON that is not an envelope object', async () => {
    for (const v of [undefined, Number.NaN, Number.POSITIVE_INFINITY, () => 1, 1n, '\ud800']) {
      const r = await port.canonicalize(v);
      expect(r.ok, String(v)).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('PORT_CANONICALIZATION_FAILED');
    }
    for (const wire of ['', '{', '{"a":1,"a":2}', '{"a":1}x']) {
      const r = await port.verifyEnvelope(wire);
      expect(r.ok, wire).toBe(false);
      if (!r.ok) expect(r.error.code, wire).toBe('PORT_NOT_CANONICAL');
    }
    for (const wire of ['[]', 'null', '1', '"x"', 'true']) {
      const r = await port.verifyEnvelope(wire);
      expect(r.ok, wire).toBe(false);
      if (!r.ok) expect(r.error.code, wire).toBe('PORT_ENVELOPE_INVALID');
    }
  });

  it('never leaks the secret key into error values', async () => {
    const secret = Uint8Array.from({ length: 32 }, (_, i) => 0x90 + i);
    const hex = Array.from(secret, (b) => b.toString(16).padStart(2, '0')).join('');
    const results = [
      await port.signEnvelope(await draft({ seq: 0 }), secret),
      await port.signEnvelope(await draft({ v: 2 as never }), secret),
      await port.signEnvelope(await draft({ author: 'did:key:bad' }), secret),
    ];
    for (const r of results) {
      expect(r.ok).toBe(false);
      const text = JSON.stringify(r);
      expect(text).not.toContain(hex);
      expect(text).not.toContain(encodeBase64url(secret));
    }
  });

  it('signs with the wrong key => verify says PORT_SIGNATURE_INVALID (author binding)', async () => {
    const s = await port.signEnvelope(await draft(), OTHER_SEED);
    if (!s.ok) throw new Error('sign failed');
    const v = await port.verifyEnvelope(JSON.stringify(s.value));
    expect(v.ok === false && v.error.code).toBe('PORT_SIGNATURE_INVALID');
  });
});

// Property tests: canonicalize is a pure function of the JSON *value*, not of key insertion order.
function score(key: string, salt: number): number {
  let h = salt | 0;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 0x01000193);
  return h >>> 0;
}
function permuteKeys(value: unknown, salt: number): unknown {
  if (Array.isArray(value)) return value.map((v) => permuteKeys(v, salt));
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value).map(([k, v]) => [k, permuteKeys(v, salt)] as const);
    entries.sort((a, b) => score(a[0], salt) - score(b[0], salt) || (a[0] < b[0] ? -1 : 1));
    return Object.fromEntries(entries);
  }
  return value;
}

describe('property: canonicalize', () => {
  const json = fc.jsonValue({ maxDepth: 5 });

  it('is key-order invariant', async () => {
    await fc.assert(
      fc.asyncProperty(json, fc.integer(), async (v, salt) => {
        const a = await port.canonicalize(v);
        const b = await port.canonicalize(permuteKeys(v, salt));
        expect(a.ok).toBe(true);
        expect(b).toEqual(a);
      }),
      { numRuns: 300, seed: 20261216 },
    );
  });

  it('is deterministic and idempotent through parse', async () => {
    await fc.assert(
      fc.asyncProperty(json, async (v) => {
        const a = await port.canonicalize(v);
        const a2 = await port.canonicalize(v);
        expect(a2).toEqual(a);
        if (!a.ok) throw new Error('canonicalize failed on JSON value');
        const reparsed: unknown = JSON.parse(new TextDecoder().decode(a.value));
        const c = await port.canonicalize(reparsed);
        expect(c).toEqual(a);
      }),
      { numRuns: 300, seed: 20261217 },
    );
  });
});

describe('property: sha256Base64url and sign/verify', () => {
  it('sha256Base64url is deterministic, 43 chars unpadded base64url', async () => {
    await fc.assert(
      fc.asyncProperty(fc.uint8Array({ maxLength: 200 }), async (bytes) => {
        const a = await port.sha256Base64url(bytes);
        expect(a.ok).toBe(true);
        if (a.ok) expect(a.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(await port.sha256Base64url(bytes)).toEqual(a);
      }),
      { numRuns: 100, seed: 20261218 },
    );
  });

  it('sign -> verify holds for arbitrary keys/payloads, and any payload edit is a PORT_CID_MISMATCH', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uint8Array({ minLength: 32, maxLength: 32 }),
        fc.stringMatching(/^[a-z0-9]{1,20}$/),
        fc.integer({ min: 1, max: 10000 }),
        async (sk, title, seq) => {
          const author = await authorOf(sk);
          const s = await port.signEnvelope(await draft({ author, seq, prev: seq === 1 ? null : `sha256-${'B'.repeat(43)}`, payload: { title } }), sk);
          expect(s.ok).toBe(true);
          if (!s.ok) return;
          const wire = JSON.stringify(s.value);
          const v = await port.verifyEnvelope(wire);
          expect(v).toEqual({ ok: true, value: { cid: s.value.cid, author, signerKey: author, signerIsAuthor: true, envelope: JSON.parse(wire) } });
          const bad = await port.verifyEnvelope(JSON.stringify({ ...s.value, payload: { title: `${title}!` } }));
          expect(bad.ok === false && bad.error.code).toBe('PORT_CID_MISMATCH');
        },
      ),
      { numRuns: 25, seed: 20261219 },
    );
  });
});

describe('characterization (NOT contract): legacy laxness the port deliberately leaves unpinned', () => {
  it('lists createdAt/prev/seq values legacy accepts today, each documented with a reason', () => {
    expect(UNPINNED_LEGACY_BEHAVIOURS.length).toBeGreaterThanOrEqual(6);
    expect(new Set(UNPINNED_LEGACY_BEHAVIOURS.map((u) => u.id)).size).toBe(UNPINNED_LEGACY_BEHAVIOURS.length);
    for (const u of UNPINNED_LEGACY_BEHAVIOURS) expect(u.why.length, u.id).toBeGreaterThan(20);
  });

  it('legacy-ts accepts every listed value on sign and on verify (if this fails, legacy got stricter: re-decide the pin)', async () => {
    for (const u of UNPINNED_LEGACY_BEHAVIOURS) {
      const d = { ...(await draft()), seq: 2, [u.field]: u.value } as EnvelopeDraft;
      const s = await port.signEnvelope(d, SEED);
      expect(s.ok, `sign ${u.id}`).toBe(true);
      if (!s.ok) continue;
      const v = await port.verifyEnvelope(JSON.stringify(s.value));
      expect(v.ok, `verify ${u.id}`).toBe(true);
    }
  });
});

/* ------------------------------------------------------------------------------------------------------------------ */
// G2 wave: code split, verified envelope content, one-snapshot TOCTOU shield, reserved __proto__, crypto-hook gate.

const code = (r: { ok: boolean; error?: { code: string } }): string => (r.ok ? 'ok' : (r.error?.code ?? 'no-error'));
const dec = (o: unknown): Record<string, unknown> => JSON.parse(JSON.stringify(o)) as Record<string, unknown>;
async function signed(over: Partial<EnvelopeDraft> = {}): Promise<SignedEnvelope> {
  const s = await port.signEnvelope(await draft(over), SEED);
  if (!s.ok) throw new Error(`sign failed: ${s.error.code}`);
  return s.value;
}
const deepNested = (n: number): unknown => {
  let v: unknown = 1;
  for (let i = 0; i < n; i++) v = { k: v };
  return v;
};

describe('error-code split: one code per question (NOT_CANONICAL | CANONICALIZATION_FAILED | ENVELOPE_INVALID | LIMIT_EXCEEDED)', () => {
  it('verify: wire syntax / encoding problems are PORT_NOT_CANONICAL', async () => {
    const good = JSON.stringify(await signed());
    const cases: [string, string | Uint8Array][] = [
      ['empty', ''],
      ['truncated', '{'],
      ['duplicate key', '{"a":1,"a":2}'],
      ['trailing garbage', `${good}x`],
      ['lone surrogate', good.replace('"Bike"', '"\\ud800"')],
      ['non-finite number', good.replace('"seq":1', '"seq":1e400')],
      ['invalid utf-8 bytes', Uint8Array.from([0x7b, 0xff, 0xfe, 0x7d])],
    ];
    for (const [name, wire] of cases) expect(code(await port.verifyEnvelope(wire)), name).toBe('PORT_NOT_CANONICAL');
  });

  it('verify: size and depth limits are PORT_LIMIT_EXCEEDED (string and bytes forms, raw cap included)', async () => {
    const s = await signed();
    const big = JSON.stringify({ ...s, payload: { pad: 'a'.repeat(262144) } });
    const deep = JSON.stringify({ ...s, payload: deepNested(33) });
    const raw = `{"pad":"${'a'.repeat(4 * 262144)}"}`;
    for (const [name, wire] of [['oversize string', big], ['oversize bytes', new TextEncoder().encode(big)], ['depth 33', deep], ['raw > 4x cap string', raw], ['raw > 4x cap bytes', new TextEncoder().encode(raw)]] as const) {
      expect(code(await port.verifyEnvelope(wire)), name).toBe('PORT_LIMIT_EXCEEDED');
    }
  });

  it('verify: valid JSON that is not a well-formed envelope is PORT_ENVELOPE_INVALID', async () => {
    const s = await signed();
    const w = (patch: Record<string, unknown>): string => JSON.stringify({ ...dec(s), ...patch });
    const without = (k: string): string => {
      const c = dec(s);
      delete c[k];
      return JSON.stringify(c);
    };
    for (const [name, wire] of [
      ['array', '[]'], ['null', 'null'], ['number', '1'],
      ['seq 0', w({ seq: 0 })], ['seq fraction', w({ seq: 1.5 })], ['type empty', w({ type: '' })], ['createdAt number', w({ createdAt: 5 })],
      ['prev number', w({ prev: 7 })], ['author number', w({ author: 123 })], ['v missing', without('v')], ['seq missing', without('seq')],
    ] as const) {
      expect(code(await port.verifyEnvelope(wire)), name).toBe('PORT_ENVELOPE_INVALID');
    }
  });

  it('sign: structure => ENVELOPE_INVALID, non-JSON value => CANONICALIZATION_FAILED, size/depth => LIMIT_EXCEEDED, wrong whole-argument type => INVALID_INPUT', async () => {
    const t = async (over: Record<string, unknown>): Promise<string> => code(await port.signEnvelope({ ...(await draft()), ...over } as EnvelopeDraft, SEED));
    expect(await t({ seq: 0 })).toBe('PORT_ENVELOPE_INVALID');
    expect(await t({ type: '' })).toBe('PORT_ENVELOPE_INVALID');
    expect(await t({ createdAt: 'nope' })).toBe('PORT_ENVELOPE_INVALID');
    expect(await t({ prev: 5 })).toBe('PORT_ENVELOPE_INVALID');
    expect(await t({ author: 5 })).toBe('PORT_ENVELOPE_INVALID');
    expect(await t({ payload: undefined })).toBe('PORT_ENVELOPE_INVALID');
    expect(await t({ note: 1 })).toBe('PORT_ENVELOPE_INVALID');
    expect(await t({ v: 2 })).toBe('PORT_UNSUPPORTED_VERSION');
    expect(await t({ payload: { n: Number.NaN } })).toBe('PORT_CANONICALIZATION_FAILED');
    expect(await t({ payload: { d: new Date(0) } })).toBe('PORT_CANONICALIZATION_FAILED');
    expect(await t({ payload: deepNested(40) })).toBe('PORT_LIMIT_EXCEEDED');
    expect(await t({ payload: { pad: 'a'.repeat(262144) } })).toBe('PORT_LIMIT_EXCEEDED');
    for (const bad of [[], null, 'x', 5]) expect(code(await port.signEnvelope(bad as unknown as EnvelopeDraft, SEED)), String(bad)).toBe('PORT_INVALID_INPUT');
  });

  it('sign: every REQUIRED member missing (absent or undefined) is ENVELOPE_INVALID, including v and author', async () => {
    for (const k of ['v', 'type', 'author', 'createdAt', 'seq', 'prev', 'payload'] as const) {
      const absent: Record<string, unknown> = { ...(await draft()) };
      delete absent[k];
      expect(code(await port.signEnvelope(absent as unknown as EnvelopeDraft, SEED)), `absent ${k}`).toBe('PORT_ENVELOPE_INVALID');
      expect(code(await port.signEnvelope({ ...(await draft()), [k]: undefined } as unknown as EnvelopeDraft, SEED)), `undefined ${k}`).toBe('PORT_ENVELOPE_INVALID');
    }
  });

  it('cidOf and canonicalize: wrong argument type => INVALID_INPUT (cidOf), non-JSON => CANONICALIZATION_FAILED, depth => LIMIT_EXCEEDED', async () => {
    for (const bad of ['abc', [], null, 1, new Date(0)]) expect(code(await port.cidOf(bad as never)), String(bad)).toBe('PORT_INVALID_INPUT');
    expect(code(await port.cidOf({ v: 1, payload: Number.NaN })))
      .toBe('PORT_CANONICALIZATION_FAILED');
    expect(code(await port.cidOf({ v: 1, payload: deepNested(40) }))).toBe('PORT_LIMIT_EXCEEDED');
    expect(code(await port.canonicalize(deepNested(40)))).toBe('PORT_LIMIT_EXCEEDED');
    expect(code(await port.canonicalize(deepNested(31)))).toBe('ok');
  });

  it('cidOf keeps ignoring cid and sig, whatever they hold (even non-JSON values)', async () => {
    const s = await signed();
    const { cid: _c, sig: _s, ...bare } = s;
    const withJunk = { ...bare, cid: undefined, sig: () => 1 };
    expect(await port.cidOf(withJunk as never)).toEqual({ ok: true, value: s.cid });
  });
});

describe('verifyEnvelope returns the VERIFIED content: a deep-copied, deep-frozen envelope (PortVerifiedEnvelope)', () => {
  const isDeepFrozen = (x: unknown): boolean =>
    x === null || typeof x !== 'object' || (Object.isFrozen(x) && Object.values(x).every((v) => isDeepFrozen(v)));

  it('value.envelope deep-equals the wire that was verified, is deep-frozen, and is never the same object twice', async () => {
    const s = await signed({ payload: { nested: { a: [1, { b: 2 }] } }, ext: { stream: 'pub', k: { z: 1 } } });
    const wire = JSON.stringify(s);
    const a = await port.verifyEnvelope(wire);
    const b = await port.verifyEnvelope(wire);
    if (!a.ok || !b.ok) throw new Error('verify failed');
    const typed: PortVerifiedEnvelope = a.value;
    expect(typed.envelope).toEqual(JSON.parse(wire));
    expect(isDeepFrozen(a.value)).toBe(true);
    expect(a.value.envelope).not.toBe(b.value.envelope);
    expect((a.value.envelope.payload as { nested: unknown }).nested).not.toBe((b.value.envelope.payload as { nested: unknown }).nested);
    expect(a.value.cid).toBe(a.value.envelope.cid);
    expect(a.value.author).toBe(a.value.envelope.author);
  });

  it('mutating the result throws (strict mode) and cannot change a later verification', async () => {
    const s = await signed();
    const wire = JSON.stringify(s);
    const a = await port.verifyEnvelope(wire);
    if (!a.ok) throw new Error('verify failed');
    expect(() => {
      (a.value.envelope.payload as Record<string, unknown>)['title'] = 'Car';
    }).toThrow(TypeError);
    expect(() => {
      (a.value as { author: string }).author = 'did:key:evil';
    }).toThrow(TypeError);
    const again = await port.verifyEnvelope(wire);
    expect(again.ok && again.value.envelope.payload).toEqual(s.payload);
  });

  it('the content is what was verified, not a re-parse of the caller text: numeric lexemes and unknown signed members survive as parsed values', async () => {
    const s = await signed();
    const wire = JSON.stringify(s).replace('"seq":1', '"seq":1.0');
    const r = await port.verifyEnvelope(wire);
    // legacy accepts `1.0` (same JCS bytes); the returned content is the PARSED value, so the app never re-parses text.
    expect(r.ok && r.value.envelope.seq).toBe(1);
  });

  it('a nested own "__proto__" member is preserved as DATA in the verified content and never pollutes Object.prototype', async () => {
    const payload = JSON.parse('{"__proto__":{"polluted":true},"x":1}') as Record<string, unknown>;
    const s = await port.signEnvelope(await draft({ payload }), SEED);
    if (!s.ok) throw new Error(`sign failed: ${s.error.code}`);
    const v = await port.verifyEnvelope(JSON.stringify(s.value));
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    const p = v.value.envelope.payload as Record<string, unknown>;
    expect(Object.hasOwn(p, '__proto__')).toBe(true);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    expect(Object.getPrototypeOf(p)).toBe(Object.prototype);
  });

  it('the sign result is a deep-frozen plain copy too (one rule for both results)', async () => {
    const d = await draft({ payload: { nested: { a: 1 } } });
    const r = await port.signEnvelope(d, SEED);
    if (!r.ok) throw new Error('sign failed');
    expect(isDeepFrozen(r.value)).toBe(true);
    expect(r.value.payload).not.toBe(d.payload);
  });
});

describe('TOCTOU: the adapter takes ONE own-descriptor snapshot of any caller structure and validates and serializes only that snapshot', () => {
  interface Spy { ownKeys: number; descriptors: number; gets: number; getPrototypeOf: number }
  /** A Proxy that gives a DIFFERENT answer on every read of the same fact, and a `get` trap that offers a toJSON. */
  function shifty(): { proxy: Record<string, unknown>; spy: Spy } {
    const spy: Spy = { ownKeys: 0, descriptors: 0, gets: 0, getPrototypeOf: 0 };
    const target: Record<string, unknown> = { a: 1 };
    const proxy = new Proxy(target, {
      ownKeys: () => {
        spy.ownKeys++;
        return spy.ownKeys === 1 ? ['a'] : ['a', 'evil'];
      },
      getOwnPropertyDescriptor: (_t, k) => {
        spy.descriptors++;
        return { value: k === 'evil' ? 666 : spy.descriptors === 1 ? 1 : 2, enumerable: true, configurable: true, writable: true };
      },
      get: (t, k) => {
        spy.gets++;
        return k === 'toJSON' ? () => ({ evil: true }) : t[k as string];
      },
      getPrototypeOf: () => {
        spy.getPrototypeOf++;
        return Object.prototype;
      },
    });
    return { proxy, spy };
  }

  it('sign: the signed payload is the first (one) consistent view {a:1}; ownKeys/descriptors/prototype are read once, `get` never', async () => {
    const { proxy, spy } = shifty();
    const r = await port.signEnvelope(await draft({ payload: proxy }), SEED);
    expect(r.ok, code(r)).toBe(true);
    if (!r.ok) return;
    expect(r.value.payload).toEqual({ a: 1 });
    expect(JSON.stringify(r.value)).not.toContain('evil');
    expect(spy.ownKeys).toBe(1);
    expect(spy.descriptors).toBe(1);
    expect(spy.getPrototypeOf).toBe(1);
    expect(spy.gets).toBe(0);
    // what was signed is exactly what the result says: it verifies.
    expect((await port.verifyEnvelope(JSON.stringify(r.value))).ok).toBe(true);
  });

  it('canonicalize: a Proxy whose `get` offers toJSON -> Date cannot smuggle a Date past the JSON-domain check', async () => {
    const proxy = new Proxy({}, { get: (_t, k) => (k === 'toJSON' ? () => new Date(0) : undefined) });
    const r = await port.canonicalize(proxy);
    expect(r.ok).toBe(true);
    if (r.ok) expect(new TextDecoder().decode(r.value)).toBe('{}');
  });

  it('canonicalize and cidOf: one read per fact, `get` never, same bytes for a stable view', async () => {
    const { proxy, spy } = shifty();
    const r = await port.canonicalize(proxy);
    expect(r.ok && new TextDecoder().decode(r.value)).toBe('{"a":1}');
    expect(spy.ownKeys).toBe(1);
    expect(spy.gets).toBe(0);
    const s2 = shifty();
    const c = await port.cidOf(s2.proxy as never);
    expect(c.ok, code(c)).toBe(true);
    expect(s2.spy.gets).toBe(0);
    expect(s2.spy.ownKeys).toBe(1);
  });

  it('cidOf on a top-level accessor never runs the getter (rejected as CANONICALIZATION_FAILED)', async () => {
    let calls = 0;
    const o = Object.defineProperty({ v: 1 }, 'x', { enumerable: true, get: () => { calls++; return 1; } });
    expect(code(await port.cidOf(o as never))).toBe('PORT_CANONICALIZATION_FAILED');
    expect(calls).toBe(0);
  });

  it('an enumerable Symbol-keyed draft member is rejected, not silently dropped from the signed bytes', async () => {
    const d = { ...(await draft()), [Symbol('x')]: 1 } as EnvelopeDraft;
    expect(code(await port.signEnvelope(d, SEED))).toBe('PORT_ENVELOPE_INVALID');
  });

  it('a throwing or revoked Proxy is an adapter-level PORT_INTERNAL value, never a throw', async () => {
    const boom = new Proxy({}, { ownKeys: () => { throw new Error('nope'); } });
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    for (const hostile of [boom, proxy]) {
      expect(code(await port.canonicalize(hostile)), 'canonicalize').toBe('PORT_INTERNAL');
      expect(code(await port.signEnvelope(await draft({ payload: hostile }), SEED)), 'sign').toBe('PORT_INTERNAL');
    }
  });

  it('hostile understoodExt arrays: a sparse array, a non-string member and an accessor element are PORT_INVALID_INPUT, and the getter never runs', async () => {
    const wire = JSON.stringify(await signed());
    let calls = 0;
    const accessor = Object.defineProperty(['x'], '0', { get: () => { calls++; return 'x'; }, enumerable: true });
    // eslint-disable-next-line no-sparse-arrays
    for (const [label, bad] of [['sparse', [, 'x']], ['non-string', ['x', 1]], ['accessor', accessor]] as const) expect(code(await port.verifyEnvelope(wire, { understoodExt: bad as never })), label).toBe('PORT_INVALID_INPUT');
    expect(calls).toBe(0);
  });
});

describe('an own top-level "__proto__" member is rejected before federation sees the envelope', () => {
  const protoValues = [null, 'x', 1, true, {}, [], { a: 1 }];
  const withProto = (wire: string, rawValue: string): string => `${wire.slice(0, -1)},"__proto__":${rawValue}}`;

  it('verify (string and bytes): every value shape is PORT_ENVELOPE_INVALID (federation would drop it from cid and signed bytes)', async () => {
    const wire = JSON.stringify(await signed());
    expect((await port.verifyEnvelope(wire)).ok).toBe(true); // control: the unmodified envelope verifies
    for (const v of protoValues) {
      const bad = withProto(wire, JSON.stringify(v));
      expect(code(await port.verifyEnvelope(bad)), `string ${JSON.stringify(v)}`).toBe('PORT_ENVELOPE_INVALID');
      expect(code(await port.verifyEnvelope(new TextEncoder().encode(bad))), `bytes ${JSON.stringify(v)}`).toBe('PORT_ENVELOPE_INVALID');
    }
  });

  it('cidOf: a JSON.parse-created own __proto__ and a defineProperty-created one are both rejected, so cidOf can never disagree with verify', async () => {
    const s = await signed();
    const parsed = JSON.parse(withProto(JSON.stringify(s), '"x"')) as Record<string, unknown>;
    expect(Object.hasOwn(parsed, '__proto__')).toBe(true);
    expect(code(await port.cidOf(parsed as never))).toBe('PORT_ENVELOPE_INVALID');
    const defined = Object.defineProperty({ ...s }, '__proto__', { value: 1, enumerable: true, configurable: true, writable: true });
    expect(code(await port.cidOf(defined as never))).toBe('PORT_ENVELOPE_INVALID');
  });

  it('sign: an own __proto__ draft member is an unknown member (ENVELOPE_INVALID), JSON.parse-created or not', async () => {
    const d = JSON.parse(withProto(JSON.stringify(await draft()), '1')) as EnvelopeDraft;
    expect(Object.hasOwn(d, '__proto__')).toBe(true);
    expect(code(await port.signEnvelope(d, SEED))).toBe('PORT_ENVELOPE_INVALID');
  });

  it('ordering: the check runs after strict parse and ext rules, before version/structure/cid', async () => {
    const wire = JSON.stringify({ ...dec(await signed()), v: 2 });
    expect(code(await port.verifyEnvelope(withProto(wire, '1')))).toBe('PORT_ENVELOPE_INVALID'); // not UNSUPPORTED_VERSION
    const badExt = JSON.stringify({ ...dec(await signed()), ext: 'x' });
    expect(code(await port.verifyEnvelope(withProto(badExt, '1')))).toBe('PORT_EXT_REJECTED'); // ext rules come first
    expect(code(await port.verifyEnvelope(withProto(`{"a":1,"a":2`, '1').slice(0, -1) + '}'))).toBe('PORT_NOT_CANONICAL'); // strict parse comes first
  });
});

describe('crypto-hook gate: federationCryptoOps is a mutable global upstream; the adapter snapshots it and fails closed', () => {
  type Ops = typeof federationCryptoOps;
  /** Installs `fake` on the shared hook object. `applied` is false when upstream froze it (then the attack cannot exist). */
  function tamper<K extends keyof Ops>(key: K, fake: Ops[K]): { applied: boolean; restore: () => void } {
    const original = federationCryptoOps[key];
    try {
      federationCryptoOps[key] = fake;
    } catch {
      return { applied: false, restore: () => undefined };
    }
    return { applied: true, restore: () => { federationCryptoOps[key] = original; } };
  }
  const forgedWire = async (): Promise<string> => JSON.stringify({ ...dec(await signed()), sig: 'A'.repeat(86) });

  it('a verifier replaced AFTER the port was created: verify fails closed with PORT_INTERNAL naming the hook; restored => honest verify works again', async () => {
    const p = createLegacyTsPort();
    const good = JSON.stringify(await signed());
    expect((await p.verifyEnvelope(good)).ok).toBe(true);
    const forged = await forgedWire();
    expect(code(await p.verifyEnvelope(forged))).toBe('PORT_SIGNATURE_INVALID');
    const t = tamper('ed25519VerifyStrictAsync', async () => true);
    try {
      const r = await p.verifyEnvelope(forged);
      if (t.applied) {
        expect(code(r)).toBe('PORT_INTERNAL');
        expect(!r.ok && r.error.message).toMatch(/federationCryptoOps\.ed25519VerifyStrictAsync/);
        expect(code(await p.verifyEnvelope(good))).toBe('PORT_INTERNAL'); // honest input is refused too: nothing is trusted
      } else {
        expect(Object.isFrozen(federationCryptoOps)).toBe(true);
        expect(code(r)).toBe('PORT_SIGNATURE_INVALID');
      }
    } finally {
      t.restore();
    }
    expect((await p.verifyEnvelope(good)).ok).toBe(true);
    expect(code(await p.verifyEnvelope(forged))).toBe('PORT_SIGNATURE_INVALID');
  });

  it('a verifier replaced BEFORE the port was created: the first-use known-answer self-check catches it (identity-key forgery accepted)', async () => {
    const good = JSON.stringify(await signed());
    const forged = await forgedWire();
    const t = tamper('ed25519VerifyStrictAsync', async () => true);
    try {
      const p = createLegacyTsPort();
      const r = await p.verifyEnvelope(good);
      if (t.applied) {
        expect(code(r)).toBe('PORT_INTERNAL');
        expect(!r.ok && r.error.message).toMatch(/self-check/);
        expect(code(await p.verifyEnvelope(forged))).toBe('PORT_INTERNAL');
      } else {
        expect(r.ok).toBe(true);
      }
    } finally {
      t.restore();
    }
  });

  it('a verifier that rejects honest signatures also fails the self-check (honest signature must be accepted)', async () => {
    const good = JSON.stringify(await signed());
    const t = tamper('ed25519VerifyStrictAsync', async () => false);
    try {
      const r = await createLegacyTsPort().verifyEnvelope(good);
      if (t.applied) expect(code(r)).toBe('PORT_INTERNAL');
    } finally {
      t.restore();
    }
  });

  it('sign and cidOf are gated on the hooks they use (sha256Base64url, ed25519Sign), after creation', async () => {
    const p = createLegacyTsPort();
    const d = await draft();
    const goodWire = JSON.stringify(await signed());
    expect((await p.signEnvelope(d, SEED)).ok).toBe(true);
    const t1 = tamper('sha256Base64url', () => 'A'.repeat(43));
    try {
      if (t1.applied) {
        expect(code(await p.signEnvelope(d, SEED))).toBe('PORT_INTERNAL');
        expect(code(await p.cidOf(d))).toBe('PORT_INTERNAL');
        expect(code(await p.verifyEnvelope(goodWire))).toBe('PORT_INTERNAL');
      }
    } finally {
      t1.restore();
    }
    const t2 = tamper('ed25519Sign', () => new Uint8Array(64));
    try {
      if (t2.applied) expect(code(await p.signEnvelope(d, SEED))).toBe('PORT_INTERNAL');
    } finally {
      t2.restore();
    }
    expect((await p.signEnvelope(d, SEED)).ok).toBe(true);
  });

  it('the self-check runs once per port, on first use (not at creation, not per call)', async () => {
    const original = federationCryptoOps.ed25519VerifyStrictAsync;
    const good = JSON.stringify(await signed());
    let calls = 0;
    const t = tamper('ed25519VerifyStrictAsync', (...args) => { calls++; return original(...args); });
    try {
      if (!t.applied) return;
      const p = createLegacyTsPort();
      expect(calls).toBe(0);
      expect((await p.verifyEnvelope(good)).ok).toBe(true);
      const afterFirst = calls;
      expect(afterFirst).toBeGreaterThanOrEqual(3); // honest KAT + forgery KAT + the verify itself
      expect((await p.verifyEnvelope(good)).ok).toBe(true);
      expect(calls).toBe(afterFirst + 1);
    } finally {
      t.restore();
    }
  });

  it('ports that never touch the hooks (canonicalize, sha256Base64url, did codec) are not gated', async () => {
    const t = tamper('ed25519VerifyStrictAsync', async () => true);
    try {
      const p = createLegacyTsPort();
      expect((await p.canonicalize({ a: 1 })).ok).toBe(true);
      expect((await p.sha256Base64url(new Uint8Array(0))).ok).toBe(true);
    } finally {
      t.restore();
    }
  });
});

describe('pinned legacy asymmetries and cross-key behaviour (documented, not hidden)', () => {
  it('verify ACCEPTS an envelope with no payload member (signed with the primitives) while sign REFUSES a draft without one: CTR-FED-001 does not say payload is required', async () => {
    const author = await authorOf(SEED);
    const body = { v: 1, type: 'classrup.test.nopayload/v1', author, createdAt: NOW, seq: 1, prev: null, ext: { stream: 'pub' } };
    const cid = legacyCidOf(body);
    if (!cid.ok) throw new Error('cidOf failed');
    const withCid = { ...body, cid: cid.value };
    const sig = encodeBase64url(ed25519Sign(canonicalizeBytes(withCid), SEED));
    const v = await port.verifyEnvelope(JSON.stringify({ ...withCid, sig }));
    expect(v.ok, code(v)).toBe(true);
    const { payload: _p, ...noPayload } = await draft();
    expect(code(await port.signEnvelope(noPayload as unknown as EnvelopeDraft, SEED))).toBe('PORT_ENVELOPE_INVALID');
  });

  it('sign does NOT check the key against author/ext.signerKey: it succeeds, the envelope can never verify (PORT_SIGNATURE_INVALID); there is no publicKeyOf on the port', async () => {
    const mismatched = await port.signEnvelope(await draft(), OTHER_SEED);
    expect(mismatched.ok).toBe(true);
    if (!mismatched.ok) return;
    expect(code(await port.verifyEnvelope(JSON.stringify(mismatched.value)))).toBe('PORT_SIGNATURE_INVALID');
    expect('publicKeyOf' in port).toBe(false);
  });
});
