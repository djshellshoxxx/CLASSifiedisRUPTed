import { describe, expect, it } from 'vitest';
import { didFromPublicKey, ed25519GetPublicKey } from '@classrup/security';
import { signEnvelope, verifyEnvelope } from '../../envelope.ts';
import {
  cidOf,
  parseStrict,
  signProtocolEnvelope,
  verifyProtocolEnvelope,
  verifyProtocolEnvelopeAsync,
  type ProtocolEnvelopeDraft,
} from './envelope.ts';

const SECRET_KEY = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const PUBLIC_KEY = ed25519GetPublicKey(SECRET_KEY);
const AUTHOR = didFromPublicKey(PUBLIC_KEY);
const NOW = Date.parse('2026-12-16T12:00:00.000Z');

const PROTO_VALUES = ['null', '"x"', '1', 'true', '{}', '[]'] as const;

function baseDraft(): ProtocolEnvelopeDraft {
  return {
    v: 1,
    type: 'classrup.test.proto/v1',
    author: AUTHOR,
    createdAt: '2026-12-16T12:00:00.000Z',
    seq: 1,
    prev: null,
    payload: { note: 'synthetic' },
    ext: {},
  };
}

function appendTopLevelProto(wire: string, rawValue: string): string {
  return `${wire.slice(0, -1)},"__proto__":${rawValue}}`;
}

describe('IR-014 / KD-56: top-level own __proto__ member reservation (Option B)', () => {
  it('verifyProtocolEnvelope rejects unsigned top-level own __proto__ (string and bytes)', () => {
    const signed = signProtocolEnvelope(baseDraft(), SECRET_KEY);
    expect(signed.ok).toBe(true);
    if (!signed.ok) throw new Error('expected signed envelope');
    const wire = JSON.stringify(signed.value);
    expect(verifyProtocolEnvelope(wire).ok).toBe(true);

    const enc = new TextEncoder();
    for (const rawValue of PROTO_VALUES) {
      const tampered = appendTopLevelProto(wire, rawValue);
      const resStr = verifyProtocolEnvelope(tampered);
      expect(resStr.ok, `string ${rawValue}`).toBe(false);
      if (!resStr.ok) {
        expect(resStr.error.code, `string ${rawValue}`).toBe('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE');
        expect(resStr.error.params['reason'], `string ${rawValue}`).toBe('reserved_member');
      }
      const resBytes = verifyProtocolEnvelope(enc.encode(tampered));
      expect(resBytes.ok, `bytes ${rawValue}`).toBe(false);
      if (!resBytes.ok) {
        expect(resBytes.error.code, `bytes ${rawValue}`).toBe('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE');
      }
    }
  });

  it('verifyProtocolEnvelopeAsync rejects unsigned top-level own __proto__ (string and bytes)', async () => {
    const signed = signProtocolEnvelope(baseDraft(), SECRET_KEY);
    expect(signed.ok).toBe(true);
    if (!signed.ok) throw new Error('expected signed envelope');
    const wire = JSON.stringify(signed.value);
    expect((await verifyProtocolEnvelopeAsync(wire)).ok).toBe(true);

    const enc = new TextEncoder();
    for (const rawValue of PROTO_VALUES) {
      const tampered = appendTopLevelProto(wire, rawValue);
      const resStr = await verifyProtocolEnvelopeAsync(tampered);
      expect(resStr.ok, `string ${rawValue}`).toBe(false);
      if (!resStr.ok) {
        expect(resStr.error.code, `string ${rawValue}`).toBe('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE');
      }
      const resBytes = await verifyProtocolEnvelopeAsync(enc.encode(tampered));
      expect(resBytes.ok, `bytes ${rawValue}`).toBe(false);
      if (!resBytes.ok) {
        expect(resBytes.error.code, `bytes ${rawValue}`).toBe('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE');
      }
    }
  });

  it('parseStrict rejects top-level own __proto__ after ext checks and before version checks', () => {
    const signed = signProtocolEnvelope(baseDraft(), SECRET_KEY);
    if (!signed.ok) throw new Error('expected signed envelope');
    const wire = JSON.stringify(signed.value);
    const res = parseStrict(appendTopLevelProto(wire, '"x"'));
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE');
      expect(res.error.params['reason']).toBe('reserved_member');
    }

    const badExt = JSON.stringify({ ...signed.value, ext: 'not-an-object' });
    const extRes = verifyProtocolEnvelope(appendTopLevelProto(badExt, '1'));
    expect(extRes.ok).toBe(false);
    if (!extRes.ok) expect(extRes.error.code).toBe('VALIDATION_FAILED');

    const badVersion = JSON.stringify({ ...signed.value, v: 2 });
    const verRes = verifyProtocolEnvelope(appendTopLevelProto(badVersion, '1'));
    expect(verRes.ok).toBe(false);
    if (!verRes.ok) expect(verRes.error.code).toBe('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE');
  });

  it('cidOf rejects top-level own __proto__ created via JSON.parse or defineProperty', () => {
    const d = baseDraft();
    const parsed = JSON.parse(appendTopLevelProto(JSON.stringify(d), '"x"')) as Record<string, unknown>;
    expect(Object.hasOwn(parsed, '__proto__')).toBe(true);
    const parsedRes = cidOf(parsed);
    expect(parsedRes.ok).toBe(false);
    if (!parsedRes.ok) expect(parsedRes.error.code).toBe('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE');

    const defined = Object.defineProperty({ ...d }, '__proto__', {
      value: 1,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    const definedRes = cidOf(defined);
    expect(definedRes.ok).toBe(false);
    if (!definedRes.ok) expect(definedRes.error.code).toBe('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE');
  });

  it('signProtocolEnvelope rejects top-level own __proto__ on draft', () => {
    const d = JSON.parse(appendTopLevelProto(JSON.stringify(baseDraft()), '1')) as ProtocolEnvelopeDraft;
    expect(Object.hasOwn(d, '__proto__')).toBe(true);
    const res = signProtocolEnvelope(d, SECRET_KEY);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe('FEDERATION_ENVELOPE_NOT_CANONICALIZABLE');
  });

  it('nested own __proto__ inside payload remains valid JCS data', () => {
    const payload = JSON.parse('{"__proto__":{"safe":true},"x":1}') as Record<string, unknown>;
    const signed = signProtocolEnvelope({ ...baseDraft(), payload }, SECRET_KEY);
    expect(signed.ok).toBe(true);
    if (!signed.ok) throw new Error('expected signed envelope');
    const verified = verifyProtocolEnvelope(JSON.stringify(signed.value));
    expect(verified.ok).toBe(true);
    const parsed = parseStrict(JSON.stringify(signed.value));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      const p = parsed.value['payload'] as Record<string, unknown>;
      expect(Object.hasOwn(p, '__proto__')).toBe(true);
    }
  });

  it('legacy verifyEnvelope rejects top-level own __proto__ for every value shape', async () => {
    const signer = {
      principal: AUTHOR,
      sign: async (bytes: Uint8Array) => (await import('@classrup/security')).ed25519Sign(bytes, SECRET_KEY),
      lock() {},
    };
    const signed = await signEnvelope(signer, {
      type: 'classrup.test.proto/v1',
      createdAt: '2026-12-16T12:00:00.000Z',
      seq: 1,
      prev: null,
      payload: { note: 'synthetic' },
    });
    const wire = JSON.stringify(signed);
    for (const rawValue of PROTO_VALUES) {
      const obj = JSON.parse(appendTopLevelProto(wire, rawValue)) as Record<string, unknown>;
      await expect(verifyEnvelope(obj, { now: NOW }), rawValue).rejects.toThrow('Invalid envelope fields');
    }
  });
});
