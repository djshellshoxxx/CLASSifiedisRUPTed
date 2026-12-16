// base64url strictness conformance + differential tests (DIV-08, T-07 in docs/protocol/TEMP_ADAPTERS.md).
// kernel packages/kernel/src/storage/base64url.ts (atob, no round-trip check) vs security decodeBase64url (round-trip check, maxBytes)
// vs the protocol-port verify path (sig field). Pins CURRENT behaviour; a row goes red when someone fixes one side.
// Evidence only; synthetic data.
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { base64urlToBytes, bytesToBase64url, decodeText, encodeText } from '../../packages/kernel/src/storage/base64url.ts';
import { decodeBase64url, didFromPublicKey, ed25519GetPublicKey, ed25519Sign, encodeBase64url } from '../../packages/security/src/index.ts';
import { parseStrict, signEnvelope, verifyEnvelope, verifyProtocolEnvelope } from '../../packages/federation/src/index.ts';
import { unwrap } from '../../packages/kernel/src/index.ts';
import { B64URL_ALPHABET, bytesToHex, describeThrown, fuzz, port } from './support/protocol-impls.ts';

const hex = (b: Uint8Array | undefined): string => (b === undefined ? 'undefined' : bytesToHex(b));
// The raw atob failure is a DOMException whose MESSAGE is engine wording ("The string to be decoded is not correctly encoded." on
// V8/Node). Only its class and `name` are pinned: the outcome string below is `DOMException:InvalidCharacterError`, so a change of class
// (e.g. a plain Error carrying the old text) or of name still turns a row red, while a reworded engine message does not.
function describeOutcome(e: unknown): string {
  return e instanceof DOMException ? `DOMException:${e.name}` : describeThrown(e);
}
function securityDecode(text: string, maxBytes?: number): string {
  try {
    return `bytes:${bytesToHex(maxBytes === undefined ? decodeBase64url(text) : decodeBase64url(text, maxBytes))}`;
  } catch (e) {
    return `throw:${describeOutcome(e)}`;
  }
}
function kernelDecode(text: string): string {
  const bytes = base64urlToBytes(text);
  return bytes === undefined ? 'undefined' : `bytes:${bytesToHex(bytes)}`;
}

interface Row {
  readonly input: string;
  readonly kernel: string;
  readonly security: string;
  readonly note: string;
}
const BAD = 'throw:Error:Invalid base64url';
const DOM = 'throw:DOMException:InvalidCharacterError';
const ROWS: readonly Row[] = [
  { input: '', kernel: 'bytes:', security: 'bytes:', note: 'empty' },
  { input: 'AA', kernel: 'bytes:00', security: 'bytes:00', note: 'canonical 1 byte' },
  { input: 'AAA', kernel: 'bytes:0000', security: 'bytes:0000', note: 'canonical 2 bytes' },
  { input: 'QUJD', kernel: 'bytes:414243', security: 'bytes:414243', note: 'canonical 3 bytes' },
  { input: '_w', kernel: 'bytes:ff', security: 'bytes:ff', note: 'canonical, url alphabet' },
  { input: 'AB', kernel: 'bytes:00', security: BAD, note: 'NON-CANONICAL 1 byte: trailing bits nonzero (AA is canonical)' },
  { input: 'QR', kernel: 'bytes:41', security: BAD, note: 'NON-CANONICAL 1 byte: second alias of 0x41 (QQ is canonical)' },
  { input: '_x', kernel: 'bytes:ff', security: BAD, note: 'NON-CANONICAL 1 byte: alias of 0xff' },
  { input: 'AAB', kernel: 'bytes:0000', security: BAD, note: 'NON-CANONICAL 2 bytes: trailing bits nonzero' },
  { input: '-_', kernel: 'bytes:fb', security: BAD, note: 'NON-CANONICAL: alias of 0xfb' },
  { input: 'A-', kernel: 'bytes:03', security: BAD, note: 'NON-CANONICAL: alias of 0x03' },
  { input: 'A', kernel: 'undefined', security: DOM, note: 'length = 1 mod 4: security leaks a DOMException (not Error)' },
  { input: 'QUJDR', kernel: 'undefined', security: DOM, note: 'length = 1 mod 4 with valid prefix: DOMException' },
  { input: 'QQ==', kernel: 'undefined', security: BAD, note: 'padded: both reject' },
  { input: 'QQ=', kernel: 'undefined', security: BAD, note: 'partial padding: both reject' },
  { input: '+/', kernel: 'undefined', security: BAD, note: 'standard alphabet: both reject' },
  { input: '/w', kernel: 'undefined', security: BAD, note: 'standard alphabet slash: both reject' },
  { input: 'ab c', kernel: 'undefined', security: BAD, note: 'inner space: both reject' },
  { input: 'ab\n', kernel: 'undefined', security: BAD, note: 'trailing newline: both reject (no m flag)' },
  { input: ' QQ', kernel: 'undefined', security: BAD, note: 'leading space: both reject' },
  { input: String.fromCharCode(0xe9), kernel: 'undefined', security: BAD, note: 'non-ASCII: both reject' },
];

describe('DIV-08-base64url-strictness: kernel base64urlToBytes vs security decodeBase64url on the same text', () => {
  for (const row of ROWS) {
    it(`DIV-08-base64url-strictness ${JSON.stringify(row.input)}: ${row.note}`, () => {
      expect(kernelDecode(row.input), 'kernel base64urlToBytes').toBe(row.kernel);
      expect(securityDecode(row.input), 'security decodeBase64url').toBe(row.security);
    });
  }

  it('DIV-08-base64url-strictness divergence index (live): inputs where kernel accepts and security rejects with the wrapper error (non-canonical aliases) are exactly the NON-CANONICAL rows', () => {
    // Recomputed by running both decoders on every row input NOW, not filtered from the table cells: a silent fix on either side changes this list.
    const names = ROWS.filter((r) => kernelDecode(r.input).startsWith('bytes:') && securityDecode(r.input) === BAD).map((r) => r.input);
    expect(names).toEqual(['AB', 'QR', '_x', 'AAB', '-_', 'A-']);
    // ...and each of them is a table row that says so by name.
    for (const r of ROWS.filter((x) => names.includes(x.input))) expect(r.note, r.input).toMatch(/^NON-CANONICAL/);
  });

  it('DIV-08-base64url-strictness security maxBytes is enforced, and an over-long text is refused by the length gate before atob ever runs (atob spy); kernel has no bound (unbounded decode of 1 MiB text)', () => {
    expect(securityDecode('AAAA', 2)).toBe(BAD);
    expect(securityDecode('AAAA', 3)).toBe('bytes:000000');
    expect(securityDecode('A'.repeat(1000), 10)).toBe(BAD);
    const long = 'A'.repeat(1024 * 1024);
    expect(base64urlToBytes(long)?.length).toBe(786_432);
    expect(securityDecode(long, 1024)).toBe(BAD);
    // Length gate: more than ceil(maxBytes*4/3) characters is refused without decoding. Observable only through the decoder primitive.
    const spy = vi.spyOn(globalThis, 'atob');
    try {
      expect(securityDecode('A'.repeat(1000), 10)).toBe(BAD);
      expect(securityDecode(long, 1024)).toBe(BAD);
      expect(spy, 'oversized text never reaches atob').not.toHaveBeenCalled();
      expect(securityDecode('AAAA', 3)).toBe('bytes:000000'); // control: an in-bounds text does decode through the spy
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('DIV-08-base64url-strictness kernel decodeText accepts a non-canonical alias of a valid UTF-8 text token that security refuses', () => {
    const canonical = encodeText('a');
    expect(canonical).toBe('YQ');
    expect(decodeText('YQ')).toBe('a');
    expect(decodeText('YR')).toBe('a'); // non-canonical alias, accepted
    expect(securityDecode('YR')).toBe(BAD);
  });
});

describe('DIV-08-base64url-strictness properties (seed 20261216)', () => {
  it('DIV-08-base64url-strictness property: encoders agree and both decoders invert them (canonical text round-trips in kernel and security)', () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 96 }), (bytes) => {
        const text = encodeBase64url(bytes);
        expect(bytesToBase64url(bytes)).toBe(text);
        expect(text).toMatch(/^[A-Za-z0-9_-]*$/);
        expect(hex(base64urlToBytes(text))).toBe(bytesToHex(bytes));
        expect(securityDecode(text)).toBe(`bytes:${bytesToHex(bytes)}`);
        expect(securityDecode(text, bytes.length)).toBe(`bytes:${bytesToHex(bytes)}`);
        if (bytes.length > 0) expect(securityDecode(text, bytes.length - 1)).toBe(BAD);
      }),
      fuzz(400),
    );
  });

  it('DIV-08-base64url-strictness property: setting any unused trailing bit makes a distinct alias; kernel decodes it to the SAME bytes, security rejects it (kernel is non-injective)', () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 1, maxLength: 64 }).filter((b) => b.length % 3 !== 0), fc.integer({ min: 0, max: 3 }), (bytes, bit) => {
        const text = encodeBase64url(bytes);
        const unused = bytes.length % 3 === 1 ? 4 : 2; // 1 byte -> 4 spare bits in the last char, 2 bytes -> 2
        const last = B64URL_ALPHABET.indexOf(text.at(-1) as string);
        const alias = text.slice(0, -1) + (B64URL_ALPHABET[last | (1 << (bit % unused))] as string);
        fc.pre(alias !== text);
        expect(hex(base64urlToBytes(alias))).toBe(bytesToHex(bytes));
        expect(securityDecode(alias)).toBe(BAD);
      }),
      fuzz(300),
    );
  });

  it('DIV-08-base64url-strictness property: any text security accepts, kernel accepts with identical bytes (security is the strict subset); kernel never throws', () => {
    const textArb = fc.oneof(
      fc.string({ unit: fc.constantFrom(...B64URL_ALPHABET.split(''), '=', '+', '/', ' ', '\n'), maxLength: 24 }),
      fc.string({ unit: 'binary', maxLength: 12 }),
    );
    fc.assert(
      fc.property(textArb, (text) => {
        const kernel = kernelDecode(text); // would throw the test if kernel threw
        const security = securityDecode(text);
        if (security.startsWith('bytes:')) expect(kernel).toBe(security);
        else expect(security.startsWith('throw:')).toBe(true);
      }),
      fuzz(500),
    );
  });
});

describe('DIV-08-base64url-strictness the signature field: protocol and port treat non-canonical sig text as a signature failure, never a crash', () => {
  const secretKey = Uint8Array.from({ length: 32 }, (_, i) => i);
  const did = didFromPublicKey(ed25519GetPublicKey(secretKey));
  const signer = { principal: did, sign: async (b: Uint8Array) => ed25519Sign(b, secretKey), lock() {} };
  const input = { type: 'classrup.test.divergence/v1', createdAt: '2026-11-09T12:00:00.000Z', seq: 1, prev: null, payload: { n: 1 } };
  const draft = { v: 1, type: input.type, author: did, createdAt: input.createdAt, seq: 1, prev: null, payload: input.payload, ext: {} };
  const aliasOf = (sig: string): string => sig.slice(0, -1) + (B64URL_ALPHABET[B64URL_ALPHABET.indexOf(sig.at(-1) as string) | 1] as string);

  it('DIV-08-base64url-strictness port.verifyEnvelope: non-canonical sig alias, sig of length 85 (= 1 mod 4), and padded sig are all PORT_SIGNATURE_INVALID, never PORT_INTERNAL', async () => {
    const signed = await port.signEnvelope(draft, secretKey);
    expect(signed.ok).toBe(true);
    if (!signed.ok) return;
    const sig = signed.value.sig;
    expect(sig).toHaveLength(86);
    for (const bad of [aliasOf(sig), sig.slice(0, 85), `${sig}==`, `${sig.slice(0, 84)}=`, sig.replace(/.$/, '+')]) {
      const r = await port.verifyEnvelope(JSON.stringify({ ...signed.value, sig: bad }));
      expect(r.ok, bad).toBe(false);
      if (!r.ok) expect(r.error.code, bad).toBe('PORT_SIGNATURE_INVALID');
    }
    expect((await port.verifyEnvelope(JSON.stringify(signed.value))).ok).toBe(true);
  });

  it('DIV-08-base64url-strictness protocol verifyProtocolEnvelope: sig alias and sig of length 85 give FED_SIGNATURE_INVALID (no throw)', async () => {
    const signed = await port.signEnvelope(draft, secretKey);
    if (!signed.ok) throw new Error('sign failed');
    for (const bad of [aliasOf(signed.value.sig), signed.value.sig.slice(0, 85)]) {
      const res = verifyProtocolEnvelope(unwrap(parseStrict(JSON.stringify({ ...signed.value, sig: bad }))));
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.code).toBe('FED_SIGNATURE_INVALID');
    }
  });

  it('DIV-08-base64url-strictness legacy verifyEnvelope: alias sig is rejected with the wrapper message, but sig of length 85 leaks a raw DOMException (NEW divergence)', async () => {
    const legacy = await signEnvelope(signer, input);
    await expect(verifyEnvelope({ ...legacy, sig: aliasOf(legacy.sig) }, { now: Date.parse(input.createdAt) })).rejects.toThrowError(new Error('Invalid base64url'));
    const thrown = await verifyEnvelope({ ...legacy, sig: legacy.sig.slice(0, 85) }, { now: Date.parse(input.createdAt) }).then(
      () => undefined,
      (e: unknown) => e,
    );
    // Class and name only: the message text is the engine's wording.
    expect(thrown).toBeInstanceOf(DOMException);
    expect((thrown as DOMException).name).toBe('InvalidCharacterError');
    expect(describeOutcome(thrown)).toBe(DOM.replace('throw:', ''));
    // A 64-byte decode of a wrong-length (still canonical) sig gets the legacy wrapper message instead.
    await expect(verifyEnvelope({ ...legacy, sig: encodeBase64url(new Uint8Array(63)) }, { now: Date.parse(input.createdAt) })).rejects.toThrowError(new Error('Invalid signature encoding'));
  });
});
