// Adversarial / fuzz property tests (seed 20261216) over the protocol primitives: strict JSON parse, base64url decode, did:key decode,
// Ed25519 verify, envelope verify (legacy, protocol, port) and security verify.
// CHARACTERIZATION, non-normative: this file pins what the code does TODAY under hostile input. It is NOT a statement of the target
// contract. CTR-ERR-001 ERR-3 / IR-007 want protocol failures returned as Result values and throws kept for programmer errors; the
// legacy envelope path (T-02), the security primitives and the strict JSON parser still THROW plain Errors with free-text messages,
// so the closed-set allowlists below bless throwing as a snapshot of reality, not as the end state. When IR-004 / IR-007 land the
// allowlisted throws are meant to be replaced by coded-value assertions. What IS asserted, for every path:
//   1. hostile input never produces an uncontrolled failure: only the closed set of known rejections (plain Error with a known message,
//      or a coded value on the port/protocol path), never RangeError, TypeError, non-Error throws, PORT_INTERNAL;
//   2. hostile input is never accepted: whatever is accepted must be exactly what an honest parser would accept.
// Tests that exercise a path which already returns plain booleans / coded values (Ed25519 verify, protocol, port, security verify)
// cite CTR-FED-001:FED-2; tests whose allowlist blesses throws cite T-02 / T-12 / DIV-xx instead and say so in the title.
// A closed-set allowlist going stale is a deliberate failure: it forces the owner to look at the new message.
// Evidence only; synthetic data; no network, no clock (fixed `now`).
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { PORT_ERROR_CODES } from '../../packages/protocol-port/src/index.ts';
import { unwrap } from '../../packages/kernel/src/index.ts';
import {
  decodeBase64url,
  didFromPublicKey,
  ed25519GetPublicKey,
  ed25519Sign,
  ed25519VerifyStrict,
  ed25519VerifyStrictAsync,
  encodeBase64url,
  jcs,
  parseStrictJson,
  publicKeyFromDid,
  sha256Base64url,
  sign as securitySign,
  verify as securityVerify,
  type KeyHandle,
  type KeyStatusInput,
  type StatementSigner,
} from '../../packages/security/src/index.ts';
import { base64urlToBytes, bytesToBase64url } from '../../packages/kernel/src/storage/base64url.ts';
import {
  parseStrict,
  signEnvelope,
  signProtocolEnvelope,
  verifyEnvelope,
  verifyProtocolEnvelope,
} from '../../packages/federation/src/index.ts';
import { B64URL_ALPHABET, LONE_HIGH, bytesToHex, describeThrown, fuzz, nestArrays, port } from './support/protocol-impls.ts';

const NOW_ISO = '2026-11-09T12:00:00.000Z';
const NOW = Date.parse(NOW_ISO);
const secretKey = Uint8Array.from({ length: 32 }, (_, i) => (i * 7 + 3) & 0xff);
const publicKey = ed25519GetPublicKey(secretKey);
const did = didFromPublicKey(publicKey);
const signer: StatementSigner = { principal: did, sign: async (b) => ed25519Sign(b, secretKey), lock() {} };

// ---------------------------------------------------------------------------------------------------------------------------
// 1. Strict JSON parse
// ---------------------------------------------------------------------------------------------------------------------------
const STRICT_PARSE_MESSAGES = new RegExp(
  `^(?:${[
    'Incomplete unicode escape',
    'Invalid unicode escape',
    'Expected string',
    'Unescaped control character in string',
    'Unterminated escape',
    'Lone high surrogate',
    'Invalid low surrogate',
    'Lone low surrogate',
    'Invalid string escape',
    'Unterminated string',
    'Leading zero in number',
    'Invalid number',
    'Invalid fraction',
    'Invalid exponent',
    'Non-finite number',
    'Unexpected end of JSON',
    'JSON depth exceeded',
    'Duplicate JSON key: [\\s\\S]*',
    'Expected colon',
    'Unterminated object',
    'Expected comma or closing brace',
    'Unterminated array',
    'Expected comma or closing bracket',
    'Unexpected JSON token',
    'Trailing characters after JSON value',
  ].join('|')})$`,
);
// Rejections of text that JSON.parse ACCEPTS: the documented strictness classes (T-12, security parseStrictJson doc comment).
const STRICTER_THAN_JSON_PARSE = /^(?:Duplicate JSON key: [\s\S]*|Lone high surrogate|Invalid low surrogate|Lone low surrogate|JSON depth exceeded|Non-finite number)$/;

function strictParse(text: string): { ok: true; value: unknown } | { ok: false; error: unknown } {
  try {
    return { ok: true, value: parseStrictJson(text) };
  } catch (error) {
    return { ok: false, error };
  }
}
function jsonParse(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}
const isPlainError = (e: unknown): e is Error => e instanceof Error && Object.getPrototypeOf(e) === Error.prototype;

const jsonAlphabet = fc.constantFrom(...'{}[]",:0123456789.-+eE \n\t\rtruefalsn\\/ux'.split(''), '\\u00', '\\ud800', '\\udc00', '"a"', '{}', '[]', 'null', '-0', '1e999');
const jsonish = fc.array(jsonAlphabet, { maxLength: 14 }).map((parts) => parts.join(''));
const mutatedValidJson = fc
  .tuple(fc.json({ maxDepth: 3 }), fc.nat(), fc.constantFrom('delete', 'insert', 'replace', 'truncate'), fc.constantFrom(...'{}[]",:0e\\-x \u0000'.split('')))
  .map(([text, at, op, ch]) => {
    const i = text.length === 0 ? 0 : at % text.length;
    if (op === 'delete') return text.slice(0, i) + text.slice(i + 1);
    if (op === 'insert') return text.slice(0, i) + ch + text.slice(i);
    if (op === 'replace') return text.slice(0, i) + ch + text.slice(i + 1);
    return text.slice(0, i);
  });
const rawUnicode = fc.string({ unit: 'binary', maxLength: 6 }).map((s) => `"${s.replace(/["\\\u0000-\u001f]/g, 'a')}"`);
const jsonLeafText = fc.constantFrom('1', '"x"', 'null', 'true', '[]', '{}', '{"k":1}', '-0', '1.5e3');
const keyText = fc.constantFrom('"a"', '"b"', '"__proto__"', '"\\u0061"', '"a\\u0000"', '"\\ud83d\\ude00"', '"\ud83d\ude00"');
/** Objects with repeated or escape-equal member names (strict parser must reject the repeats; JSON.parse keeps the last). */
const dupKeyText = fc
  .array(fc.tuple(keyText, jsonLeafText), { minLength: 1, maxLength: 5 })
  .map((pairs) => `{${pairs.map(([k, v]) => `${k}:${v}`).join(',')}}`);
const depthText = fc.integer({ min: 28, max: 40 }).chain((n) => fc.constantFrom(`${'['.repeat(n)}${']'.repeat(n)}`, `${'{"a":'.repeat(n)}1${'}'.repeat(n)}`, `${'['.repeat(n)}1`));
const numberText = fc.constantFrom('-', '-0', '01', '1.', '1e', '1e+', '.5', '1E5', '0.5e-3', '1e999', '-1e999', '00', '1.5.5', '+1', '0x10', 'NaN', 'Infinity', '-Infinity', '1_0', String.fromCharCode(0x661));
const escapeText = fc.constantFrom('"\\u00zz"', '"\\x"', '"\\ud83d\\ude00"', '"\\ud83d"', '"\\ude00\\ud83d"', '"\\u00"', '"\\"', '"a\nb"', '"\\/"', '"\\u0000"');
const structured = fc.oneof(dupKeyText, depthText, numberText, escapeText);
const loneSurrogateText = fc.constantFrom(`"${LONE_HIGH}"`, `"a${String.fromCharCode(0xdc00)}"`, `{"${LONE_HIGH}":1}`, `["${String.fromCharCode(0xd83d)}x"]`);

describe('DIV-12-strict-json-parse fuzz: security parseStrictJson never fails uncontrolled and accepts only what JSON.parse accepts', () => {
  it('DIV-12-strict-json-parse property: every rejection is a plain Error with a known message (never RangeError/TypeError/non-Error)', () => {
    fc.assert(
      fc.property(fc.oneof(jsonish, mutatedValidJson, fc.string({ unit: 'binary', maxLength: 20 }), loneSurrogateText, rawUnicode, structured), (text) => {
        const r = strictParse(text);
        if (!r.ok) {
          expect(isPlainError(r.error), `thrown ${describeThrown(r.error)} for ${JSON.stringify(text)}`).toBe(true);
          expect((r.error as Error).message).toMatch(STRICT_PARSE_MESSAGES);
        }
      }),
      fuzz(2500),
    );
  });

  it('DIV-12-strict-json-parse property: JSON.parse rejects => strict rejects; strict accepts => same value as JSON.parse; strict rejects what JSON.parse accepts only for duplicate key / lone surrogate / depth / non-finite', () => {
    fc.assert(
      fc.property(fc.oneof(jsonish, mutatedValidJson, fc.json({ maxDepth: 4 }), loneSurrogateText, structured), (text) => {
        const strict = strictParse(text);
        const json = jsonParse(text);
        if (!json.ok) {
          expect(strict.ok, `strict accepted text JSON.parse rejects: ${JSON.stringify(text)}`).toBe(false);
        } else if (strict.ok) {
          expect(JSON.stringify(strict.value)).toBe(JSON.stringify(json.value));
        } else {
          expect((strict.error as Error).message, JSON.stringify(text)).toMatch(STRICTER_THAN_JSON_PARSE);
        }
      }),
      fuzz(2500),
    );
  });

  it('DIV-12-strict-json-parse named strictness classes JSON.parse lacks: duplicate keys (also __proto__, nested, escaped-equal), lone surrogates (raw and escaped), 1e999, 33-deep nesting', () => {
    const rejected = (text: string): string => {
      const r = strictParse(text);
      return r.ok ? 'ACCEPTED' : (r.error as Error).message;
    };
    expect(rejected('{"a":1,"a":2}')).toBe('Duplicate JSON key: a');
    expect(rejected('{"a":1,"\\u0061":2}')).toBe('Duplicate JSON key: a');
    expect(rejected('{"__proto__":1,"__proto__":2}')).toBe('Duplicate JSON key: __proto__');
    expect(rejected('{"o":{"k":1,"k":1}}')).toBe('Duplicate JSON key: k');
    expect(rejected('["\\ud800"]')).toBe('Lone high surrogate');
    expect(rejected('["\\udc00"]')).toBe('Lone low surrogate');
    expect(rejected('["\\ud800\\u0041"]')).toBe('Invalid low surrogate');
    expect(rejected(`"${LONE_HIGH}"`)).toBe('Lone high surrogate');
    expect(rejected('1e999')).toBe('Non-finite number');
    expect(rejected('-1e999')).toBe('Non-finite number');
    expect(rejected(`${'['.repeat(33)}${']'.repeat(33)}`)).toBe('JSON depth exceeded');
    // JSON.parse accepts every one of these (that is the divergence).
    for (const t of ['{"a":1,"a":2}', '{"__proto__":1,"__proto__":2}', '1e999']) expect(jsonParse(t).ok, t).toBe(true);
    expect(rejected('["\\ud83d\\ude00"]')).toBe('ACCEPTED'); // a valid escaped pair is fine
    expect(rejected('{"__proto__":1}')).toBe('ACCEPTED'); // own member, no prototype pollution
    expect(Object.getPrototypeOf(parseStrictJson('{"__proto__":{"x":1}}'))).toBe(Object.prototype);
    expect(({} as Record<string, unknown>)['x']).toBeUndefined();
  });

  it('DIV-12-strict-json-parse nesting bound: 32 levels parse, 33 and 200000 levels are exactly Error("JSON depth exceeded") (a plain Error, never a RangeError stack overflow), for arrays AND for objects', () => {
    const shapes = {
      arrays: (levels: number): string => `${'['.repeat(levels)}${']'.repeat(levels)}`,
      objects: (levels: number): string => `${'{"a":'.repeat(levels)}1${'}'.repeat(levels)}`,
    };
    for (const [shape, text] of Object.entries(shapes)) {
      const ok = strictParse(text(32));
      expect(ok.ok, `${shape} 32 levels parse`).toBe(true);
      if (ok.ok) expect(JSON.stringify(ok.value), `${shape} 32 levels: same value as JSON.parse`).toBe(JSON.stringify(JSON.parse(text(32))));
      for (const depth of [33, 200_000]) {
        const r = strictParse(text(depth));
        expect(r.ok, `${shape} ${depth} levels rejected`).toBe(false);
        if (!r.ok) {
          expect(r.error, `${shape} ${depth}`).toBeInstanceOf(Error);
          expect((r.error as Error).message, `${shape} ${depth}`).toBe('JSON depth exceeded');
          expect((r.error as Error).constructor, `${shape} ${depth}: plain Error, not RangeError`).toBe(Error);
        }
      }
    }
  });

  // T-12 / DIV-12 on the RAW-TEXT entry. The legacy envelope path has no text entry: verifyEnvelope(input: unknown) takes whatever the
  // caller's JSON.parse produced, and JSON.parse keeps the LAST of a duplicated member. The protocol/port path parses text strictly.
  // So the same bytes are a verified envelope on one path and a rejection on the other.
  it('DIV-12-strict-json-parse duplicate-key envelope TEXT: the legacy path (JSON.parse then legacy verifyEnvelope) ACCEPTS the last-wins document; the port (strict parse) rejects the same shape with PORT_NOT_CANONICAL (T-12 divergence, pinned as-is)', async () => {
    const legacyDraft = { type: 'classrup.test.fuzz/v1', createdAt: NOW_ISO, seq: 1, prev: null, payload: { n: 1 } };
    const legacy = await signEnvelope(signer, legacyDraft);
    const legacyText = JSON.stringify(legacy);
    const protocolText = goodProtocolText;
    // Each variant puts a decoy FIRST and the honest value LAST, so a last-wins parser sees the honest envelope.
    const variants: { readonly name: string; readonly dup: (text: string) => string }[] = [
      { name: 'top-level member', dup: (t) => t.replace('{', '{"seq":999,') },
      { name: 'top-level member spelled with an escape ("s\\u0065q")', dup: (t) => t.replace('{', '{"s\\u0065q":999,') },
      { name: 'nested payload member', dup: (t) => t.replace('"payload":{', '"payload":{"n":5,') },
    ];
    // Controls: the un-duplicated texts are honest on their own path (so a rejection below is caused by the duplicate, not by the format).
    expect((await verifyEnvelope(JSON.parse(legacyText), { now: NOW })).cid).toBe(legacy.cid);
    expect((await port.verifyEnvelope(protocolText)).ok).toBe(true);
    for (const v of variants) {
      const legacyDup = v.dup(legacyText);
      expect(legacyDup, v.name).not.toBe(legacyText); // the variant really changed the text
      expect(jsonParse(legacyDup).ok, `${v.name}: JSON.parse accepts the legacy text`).toBe(true);
      const accepted = await verifyEnvelope(JSON.parse(legacyDup) as unknown, { now: NOW }).then(
        (e) => e,
        (e: unknown) => e,
      );
      expect(accepted instanceof Error ? describeThrown(accepted) : 'accepted', `legacy path, ${v.name}`).toBe('accepted');
      expect((accepted as { cid: string }).cid, `legacy path, ${v.name}: the last-wins document is the honest one`).toBe(legacy.cid);

      const protocolDup = v.dup(protocolText);
      expect(protocolDup, v.name).not.toBe(protocolText);
      expect(parseStrict(protocolDup).ok, `${v.name}: strict parse rejects the duplicate`).toBe(false);
      const viaPort = await port.verifyEnvelope(protocolDup);
      expect(viaPort.ok, `port, ${v.name}`).toBe(false);
      if (!viaPort.ok) expect(viaPort.error.code, `port, ${v.name}`).toBe('PORT_NOT_CANONICAL');
      // The port rejects the duplicate-key LEGACY text too (cid/format aside, the strict parse fails first): same code.
      const legacyViaPort = await port.verifyEnvelope(legacyDup);
      expect(legacyViaPort.ok, `port on legacy text, ${v.name}`).toBe(false);
      if (!legacyViaPort.ok) expect(legacyViaPort.error.code, `port on legacy text, ${v.name}`).toBe('PORT_NOT_CANONICAL');
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// 2. base64url decode
// ---------------------------------------------------------------------------------------------------------------------------
describe('DIV-08-base64url-strictness fuzz: decoders never crash and never accept garbage', () => {
  const textArb = fc.oneof(
    fc.string({ unit: fc.constantFrom(...B64URL_ALPHABET.split('')), maxLength: 40 }),
    fc.string({ unit: fc.constantFrom(...B64URL_ALPHABET.split(''), '=', '+', '/', ' ', '\n', '\u0000'), maxLength: 20 }),
    fc.string({ unit: 'binary', maxLength: 10 }),
    fc.uint8Array({ maxLength: 24 }).map((b) => String.fromCharCode(...b)),
  );

  it('DIV-08-base64url-strictness property: security decodeBase64url returns bytes iff the text is canonical unpadded base64url; every failure is Error (or the documented DOMException)', () => {
    fc.assert(
      fc.property(textArb, (text) => {
        let decoded: Uint8Array | undefined;
        try {
          decoded = decodeBase64url(text);
        } catch (e) {
          expect(e instanceof Error, describeThrown(e)).toBe(true);
          const msg = (e as Error).message;
          // The wrapper message, or the raw engine DOMException by CLASS and name (its message text is engine wording, not pinned here).
          const rawEngineError = e instanceof DOMException && e.name === 'InvalidCharacterError';
          expect(msg === 'Invalid base64url' || rawEngineError, `${describeThrown(e)} for ${JSON.stringify(text)}`).toBe(true);
          return;
        }
        expect(encodeBase64url(decoded)).toBe(text); // accepted => canonical
        expect(text).toMatch(/^[A-Za-z0-9_-]*$/);
      }),
      fuzz(3000),
    );
  });

  it('DIV-08-base64url-strictness property: kernel base64urlToBytes never throws; its aliases differ from the canonical text only in the LAST character', () => {
    fc.assert(
      fc.property(textArb, (text) => {
        const bytes = base64urlToBytes(text);
        if (bytes === undefined) return;
        const canonical = bytesToBase64url(bytes);
        if (canonical !== text) {
          expect(canonical.length).toBe(text.length);
          expect(canonical.slice(0, -1)).toBe(text.slice(0, -1));
        }
      }),
      fuzz(3000),
    );
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// 3. did:key decode
// ---------------------------------------------------------------------------------------------------------------------------
describe('DIV-06-did-key-decode fuzz: publicKeyFromDid and the port decoder never crash and never accept a non-canonical DID', () => {
  const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  const KNOWN = /^(?:Unsupported DID|Unsupported DID codec|Noncanonical DID)$/;
  // Non-canonical base58: leading '1' digits (each is a leading zero byte) in front of a VALID body decode to the same key bytes, so only the
  // decoder's re-encode check can reject them. Two arms: random valid keys, and the fixed `did` with '1' inserted right after 'z'.
  const leadingOnes = fc.tuple(fc.uint8Array({ minLength: 32, maxLength: 32 }), fc.integer({ min: 1, max: 3 })).map(([key, k]) => `did:key:z${'1'.repeat(k)}${didFromPublicKey(key).slice(9)}`);
  const insertedOnes = fc.integer({ min: 1, max: 3 }).map((k) => `${did.slice(0, 9)}${'1'.repeat(k)}${did.slice(9)}`);
  const didArb = fc.oneof(
    fc.string({ unit: fc.constantFrom(...B58.split('')), minLength: 40, maxLength: 52 }).map((s) => `did:key:z${s}`),
    leadingOnes,
    insertedOnes,
    fc.string({ unit: 'binary', maxLength: 12 }).map((s) => `did:key:z${s}`),
    fc.string({ unit: 'binary', maxLength: 30 }),
    fc.tuple(fc.nat(), fc.constantFrom(...B58.split('')), fc.constantFrom('replace', 'insert', 'delete')).map(([at, ch, op]) => {
      const i = 9 + (at % (did.length - 9));
      return op === 'replace' ? did.slice(0, i) + ch + did.slice(i + 1) : op === 'insert' ? did.slice(0, i) + ch + did.slice(i) : did.slice(0, i) + did.slice(i + 1);
    }),
  );

  it('DIV-06-did-key-decode property: success => 32 bytes whose encoding is exactly the input DID; failure => one of three known messages; port agrees and never yields PORT_INTERNAL', async () => {
    await fc.assert(
      fc.asyncProperty(didArb, async (text) => {
        let key: Uint8Array | undefined;
        try {
          key = publicKeyFromDid(text);
        } catch (e) {
          expect(isPlainError(e), describeThrown(e)).toBe(true);
          expect((e as Error).message).toMatch(KNOWN);
        }
        if (key !== undefined) {
          expect(key).toHaveLength(32);
          expect(didFromPublicKey(key)).toBe(text);
        }
        const viaPort = await port.didKeyDecode(text);
        expect(viaPort.ok, text).toBe(key !== undefined);
        if (viaPort.ok) expect(bytesToHex(viaPort.value)).toBe(bytesToHex(key as Uint8Array));
        else expect(viaPort.error.code).toBe('PORT_DID_UNSUPPORTED');
      }),
      fuzz(1500),
    );
  });

  it('DIV-06-did-key-decode property: leading-1 padding in front of a valid body is never accepted: "Noncanonical DID" while the padded text still fits the 48-char body limit, "Unsupported DID" beyond it; the port rejects both as PORT_DID_UNSUPPORTED', async () => {
    let noncanonical = 0;
    await fc.assert(
      fc.asyncProperty(fc.uint8Array({ minLength: 32, maxLength: 32 }), fc.integer({ min: 1, max: 3 }), async (key, k) => {
        const body = didFromPublicKey(key).slice(9);
        const padded = `did:key:z${'1'.repeat(k)}${body}`;
        const expected = body.length + k <= 48 ? 'Noncanonical DID' : 'Unsupported DID';
        if (expected === 'Noncanonical DID') noncanonical++;
        expect(() => publicKeyFromDid(padded), padded).toThrow(new Error(expected));
        const viaPort = await port.didKeyDecode(padded);
        expect(viaPort.ok, padded).toBe(false);
        if (!viaPort.ok) expect(viaPort.error.code).toBe('PORT_DID_UNSUPPORTED');
      }),
      fuzz(150),
    );
    expect(noncanonical, 'the Noncanonical DID branch was actually exercised').toBeGreaterThan(0);
  });

  it('DIV-06-did-key-decode non-string input to the decoders is a controlled failure: security throws Unsupported DID, port returns PORT_DID_UNSUPPORTED or PORT_INVALID_INPUT', async () => {
    for (const bad of [undefined, null, 5, {}, [], Symbol.iterator, 10n, new Uint8Array(3)]) {
      expect(() => publicKeyFromDid(bad as unknown as string)).toThrow('Unsupported DID');
      const r = await port.didKeyDecode(bad as unknown as string);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(['PORT_DID_UNSUPPORTED', 'PORT_INVALID_INPUT']).toContain(r.error.code);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// 4. Ed25519 verify
// ---------------------------------------------------------------------------------------------------------------------------
describe('CTR-FED-001:FED-2 Ed25519 verify fuzz: strict verify never throws and never accepts random or tampered input (sync == async)', () => {
  const bytes = (min: number, max: number) => fc.uint8Array({ minLength: min, maxLength: max });
  const message = new TextEncoder().encode('fuzz message');
  const goodSig = ed25519Sign(message, secretKey);

  it('CTR-FED-001:FED-2 property: random signature/message/key of random lengths: verify is false (sync and async), no throw', async () => {
    await fc.assert(
      fc.asyncProperty(bytes(0, 80), bytes(0, 48), bytes(0, 40), async (sig, msg, pub) => {
        expect(ed25519VerifyStrict(sig, msg, pub)).toBe(false);
        expect(await ed25519VerifyStrictAsync(sig, msg, pub)).toBe(false);
      }),
      fuzz(500),
    );
  });

  it('CTR-FED-001:FED-2 property: exact-length random inputs (64/any/32) never verify and never throw, including random points that fail decompression', async () => {
    await fc.assert(
      fc.asyncProperty(bytes(64, 64), bytes(0, 40), bytes(32, 32), async (sig, msg, pub) => {
        expect(ed25519VerifyStrict(sig, msg, pub)).toBe(false);
        expect(await ed25519VerifyStrictAsync(sig, msg, pub)).toBe(false);
      }),
      fuzz(500),
    );
  });

  it('CTR-FED-001:FED-2 property: flipping any single bit of signature, message or public key invalidates a good signature (sync and async)', async () => {
    expect(ed25519VerifyStrict(goodSig, message, publicKey)).toBe(true);
    expect(await ed25519VerifyStrictAsync(goodSig, message, publicKey)).toBe(true);
    await fc.assert(
      fc.asyncProperty(fc.constantFrom('sig', 'msg', 'pub'), fc.nat(), async (target, at) => {
        const sig = goodSig.slice();
        const msg = message.slice();
        const pub = publicKey.slice();
        const buf = target === 'sig' ? sig : target === 'msg' ? msg : pub;
        const bit = at % (buf.length * 8);
        buf[bit >> 3] = (buf[bit >> 3] ?? 0) ^ (1 << (bit & 7));
        expect(ed25519VerifyStrict(sig, msg, pub), `${target} bit ${bit}`).toBe(false);
        expect(await ed25519VerifyStrictAsync(sig, msg, pub), `${target} bit ${bit}`).toBe(false);
      }),
      fuzz(400),
    );
  });

  it('CTR-FED-001:FED-2 non-bytes arguments (strings, numbers, null, arrays, ArrayBuffer) are a plain false, never a throw', async () => {
    const garbage: unknown[] = ['sig', 5, null, undefined, [1, 2, 3], {}, new ArrayBuffer(64), 10n];
    for (const g of garbage) {
      expect(ed25519VerifyStrict(g as Uint8Array, message, publicKey)).toBe(false);
      expect(ed25519VerifyStrict(goodSig, g as Uint8Array, publicKey)).toBe(false);
      expect(ed25519VerifyStrict(goodSig, message, g as Uint8Array)).toBe(false);
      expect(await ed25519VerifyStrictAsync(g as Uint8Array, message, publicKey)).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// 5. Envelope verify: protocol path, port, legacy path
// ---------------------------------------------------------------------------------------------------------------------------
const draft = { v: 1, type: 'classrup.test.fuzz/v1', author: did, createdAt: NOW_ISO, seq: 1, prev: null, payload: { n: 1, tags: ['a', 'b'] }, ext: {} };
const goodProtocol = unwrap(signProtocolEnvelope(draft, secretKey));
const goodProtocolText = JSON.stringify(goodProtocol);
const NON_INTERNAL_CODES = PORT_ERROR_CODES.filter((c) => c !== 'PORT_INTERNAL');
const FIELDS = ['v', 'type', 'cid', 'author', 'createdAt', 'seq', 'prev', 'payload', 'ext', 'sig'] as const;
const confusedValue = fc.oneof(
  fc.constant(null),
  fc.boolean(),
  fc.integer(),
  fc.double({ noNaN: true, noDefaultInfinity: true }),
  fc.string({ unit: 'binary', maxLength: 12 }),
  fc.constantFrom('', did, 'sha256-' + 'a'.repeat(43), 'sha256-' + 'a'.repeat(64), 'A'.repeat(86), `${'A'.repeat(85)}`, 'classrup.x.y/v1', '2026-11-09T12:00:00Z', 1e21, -0, 2 ** 53),
  fc.array(fc.integer(), { maxLength: 3 }),
  fc.dictionary(fc.string({ maxLength: 4 }), fc.integer(), { maxKeys: 3 }),
);
const tamperedEnvelopeText = fc.tuple(fc.constantFrom(...FIELDS), confusedValue, fc.constantFrom('replace', 'delete', 'add-unknown')).map(([field, value, op]) => {
  const obj: Record<string, unknown> = { ...goodProtocol };
  if (op === 'replace') obj[field] = value;
  else if (op === 'delete') delete obj[field];
  else obj[`zz${field}`] = value;
  return JSON.stringify(obj);
});
const mutatedWire = fc.tuple(fc.nat(), fc.constantFrom('delete', 'insert', 'replace', 'swap'), fc.constantFrom(...'{}[]",:0aZ\\ '.split(''))).map(([at, op, ch]) => {
  const t = goodProtocolText;
  const i = at % t.length;
  if (op === 'delete') return t.slice(0, i) + t.slice(i + 1);
  if (op === 'insert') return t.slice(0, i) + ch + t.slice(i);
  if (op === 'replace') return t.slice(0, i) + ch + t.slice(i + 1);
  const j = (i + 1 + (at % 7)) % t.length;
  const a = t.split('');
  [a[i], a[j]] = [a[j] as string, a[i] as string];
  return a.join('');
});
const anyWire = fc.oneof(tamperedEnvelopeText, mutatedWire, jsonish, fc.string({ unit: 'binary', maxLength: 40 }), fc.json({ maxDepth: 3 }));

/** If a wire text verifies, the parsed document must be semantically identical to the honest envelope (so the accept is not an accept of garbage). */
function semanticallyOriginal(text: string): boolean {
  try {
    return jcs(JSON.parse(text)) === jcs(goodProtocol);
  } catch {
    return false;
  }
}

describe('CTR-FED-001:FED-2 protocol and port envelope verify fuzz: never throw, never PORT_INTERNAL, never accept anything but the honest envelope', () => {
  it('CTR-FED-001:FED-2 control: the honest envelope verifies on protocol and port paths (so a green fuzz run is not vacuous)', async () => {
    expect(verifyProtocolEnvelope(unwrap(parseStrict(goodProtocolText))).ok).toBe(true);
    const r = await port.verifyEnvelope(goodProtocolText);
    expect(r.ok).toBe(true);
  });

  it('CTR-FED-001:FED-2 property: port.verifyEnvelope on random / mutated / type-confused text: a coded value, never PORT_INTERNAL; ok only for a semantically honest envelope', async () => {
    await fc.assert(
      fc.asyncProperty(anyWire, async (text) => {
        const r = await port.verifyEnvelope(text);
        if (r.ok) {
          expect(semanticallyOriginal(text), `accepted ${text}`).toBe(true);
        } else {
          expect(NON_INTERNAL_CODES, `${r.error.code} for ${text.slice(0, 80)}`).toContain(r.error.code);
        }
      }),
      fuzz(600),
    );
  });

  it('CTR-FED-001:FED-2 property: port.verifyEnvelope on random BYTES (including invalid UTF-8): never PORT_INTERNAL, never ok', async () => {
    await fc.assert(
      fc.asyncProperty(fc.uint8Array({ maxLength: 200 }), async (raw) => {
        const r = await port.verifyEnvelope(raw);
        expect(r.ok).toBe(false);
        if (!r.ok) expect(NON_INTERNAL_CODES).toContain(r.error.code);
      }),
      fuzz(400),
    );
  });

  it('CTR-FED-001:FED-2 property: single-byte mutations of the honest WIRE BYTES are rejected unless they decode to the same document', async () => {
    const bytes = new TextEncoder().encode(goodProtocolText);
    await fc.assert(
      fc.asyncProperty(fc.nat(), fc.integer({ min: 0, max: 255 }), async (at, value) => {
        const copy = bytes.slice();
        copy[at % copy.length] = value;
        const r = await port.verifyEnvelope(copy);
        if (r.ok) {
          expect(jcs(JSON.parse(new TextDecoder().decode(copy))), 'accepted mutated bytes').toBe(jcs(goodProtocol));
        } else {
          expect(NON_INTERNAL_CODES).toContain(r.error.code);
        }
      }),
      fuzz(500),
    );
  });

  it('CTR-FED-001:FED-2 property: protocol verifyProtocolEnvelope on strict-parsed tampered documents returns a coded value or a parse rejection, never throws', () => {
    fc.assert(
      fc.property(tamperedEnvelopeText, (text) => {
        const parsed = parseStrict(text);
        if (!parsed.ok) return;
        const res = verifyProtocolEnvelope(parsed.value);
        if (res.ok) expect(semanticallyOriginal(text)).toBe(true);
        else expect(typeof res.error.code).toBe('string');
      }),
      fuzz(500),
    );
  });
});

const LEGACY_MESSAGES = new RegExp(
  `^(?:${[
    'Invalid envelope fields',
    'Unsupported envelope type/version',
    'Invalid envelope identity',
    'Unsupported DID',
    'Unsupported DID codec',
    'Noncanonical DID',
    'Invalid timestamp',
    'Invalid sequence',
    'Invalid previous CID',
    'Invalid extensions',
    'Invalid signature encoding',
    'Invalid base64url',
    'CID mismatch',
    'Invalid signature',
    'Statement outside validity window',
    'Invalid Unicode',
    'Envelope too large',
    'JSON complexity exceeded',
    'Not a JSON value',
    'Not a JSON object',
    'Cyclic JSON',
    'Sparse or decorated array',
    'Invalid array element',
    'Invalid object property',
  ].join('|')})$`,
);

describe('T-02 legacy envelope verify fuzz (characterization, non-normative: ERR-3 / IR-007 want coded values, the legacy path still THROWS): always rejects hostile input with a known Error message (one documented DOMException leak)', () => {
  it('T-02 characterization (non-normative) property: legacy verifyEnvelope on tampered / confused documents throws an allowlisted Error; the only non-Error-class leak is a DOMException InvalidCharacterError for sig length = 1 mod 4', async () => {
    const legacy = await signEnvelope(signer, { type: 'classrup.test.fuzz/v1', createdAt: NOW_ISO, seq: 1, prev: null, payload: { n: 1 } });
    const confusedArb = fc.tuple(fc.constantFrom(...FIELDS), confusedValue, fc.constantFrom('replace', 'delete', 'add-unknown')).map(([field, value, op]) => {
      const obj: Record<string, unknown> = { ...legacy };
      if (op === 'replace') obj[field] = value;
      else if (op === 'delete') delete obj[field];
      else obj[`zz${field}`] = value;
      return obj;
    });
    // Bias toward a signature that is canonical base64url AND 64 bytes: those reach the actual Ed25519 check, whereas a confused `sig`
    // value is almost always refused by the encoding / length gates before any verification happens.
    const validLengthSigArb = fc.uint8Array({ minLength: 64, maxLength: 64 }).map((raw) => ({ ...legacy, sig: encodeBase64url(raw) }) as Record<string, unknown>);
    const legacyArb = fc.oneof(confusedArb, validLengthSigArb);
    const control = await verifyEnvelope(legacy, { now: NOW });
    expect(control.cid).toBe(legacy.cid);
    await fc.assert(
      fc.asyncProperty(legacyArb, async (candidate) => {
        const outcome = await verifyEnvelope(candidate, { now: NOW }).then(
          () => 'accepted' as const,
          (e: unknown) => e,
        );
        // A replacement that leaves the document unchanged (same value written back) is the only acceptable accept.
        if (outcome === 'accepted') {
          expect(jcs(candidate)).toBe(jcs(legacy));
          return;
        }
        expect(outcome instanceof Error, describeThrown(outcome)).toBe(true);
        const e = outcome as Error;
        // Engine-worded message text is deliberately NOT pinned: the leak is identified by class and name only.
        const documented = e instanceof DOMException && e.name === 'InvalidCharacterError';
        expect(documented || (isPlainError(e) && LEGACY_MESSAGES.test(e.message)), `${describeThrown(e)}`).toBe(true);
      }),
      fuzz(500),
    );
  });

  it('T-02 characterization (non-normative): legacy verifyEnvelope on an honest envelope with exactly ONE flipped signature bit (still canonical base64url, still 64 bytes) throws exactly "Invalid signature"', async () => {
    const legacy = await signEnvelope(signer, { type: 'classrup.test.fuzz/v1', createdAt: NOW_ISO, seq: 1, prev: null, payload: { n: 1 } });
    expect((await verifyEnvelope(legacy, { now: NOW })).cid).toBe(legacy.cid); // control: the unflipped envelope verifies
    const raw = decodeBase64url(legacy.sig, 64);
    expect(raw).toHaveLength(64);
    // One bit per byte (a different bit index each time, covering R, the low bytes of S and the S >= L top byte) = 64 positions.
    for (let byte = 0; byte < 64; byte++) {
      const flipped = raw.slice();
      flipped[byte] = (flipped[byte] ?? 0) ^ (1 << ((byte * 3) % 8));
      const sig = encodeBase64url(flipped);
      expect(sig, `byte ${byte}: still 86 chars of canonical base64url`).toMatch(/^[A-Za-z0-9_-]{86}$/);
      expect(decodeBase64url(sig, 64), `byte ${byte}: still decodes to 64 bytes`).toHaveLength(64);
      await expect(verifyEnvelope({ ...legacy, sig }, { now: NOW }), `byte ${byte}`).rejects.toThrowError(new Error('Invalid signature'));
    }
  });

  it('T-02 characterization (non-normative): legacy verifyEnvelope on non-object input (strings, numbers, null, arrays, cyclic, bigint) always rejects with an Error (throws; ERR-3 wants a value)', async () => {
    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    for (const bad of ['', 'x', 5, null, undefined, [], [1], cyclic, { a: 1n }, nestArrays(40), new Map(), Symbol('x')]) {
      const outcome = await verifyEnvelope(bad, { now: NOW }).then(
        () => 'accepted' as const,
        (e: unknown) => e,
      );
      expect(outcome instanceof Error, `${String(bad)} -> ${describeThrown(outcome)}`).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// 6. security envelope verify
// ---------------------------------------------------------------------------------------------------------------------------
describe('DIV-09-signature-error-codes security verify fuzz: tampered or type-confused envelopes never throw and are never accepted', () => {
  const kid = sha256Base64url(publicKey);
  const handle: KeyHandle = { kid, role: 'device', publicKey, sign: (b) => ed25519Sign(b, secretKey) };
  const status: KeyStatusInput = { status: 'active', keyId: kid, publicKey, freshnessClass: 'fresh', freshnessCheckedAt: NOW_ISO, freshnessIssuedAt: NOW_ISO };
  const consent = {
    subjectType: 'mutiny_cycle',
    subjectRef: '0192f430-0000-7000-8000-000000000001',
    subjectRevision: 4,
    subjectRevisionHash: 'sha256-n4bQgYhMfWWaL-qgxVrQFaO_TxsrC4Is0V1sFbDwCgg',
    statementKey: 'consent.mutiny.cycle.commit.v1',
  };
  const expectations = { expectedContext: 'classrup/consent/v1' };

  it('DIV-09-signature-error-codes property: field replacement / deletion / unknown members on a valid security envelope: accepted === false with a coded reason, no throw', async () => {
    const signed = unwrap(await securitySign('classrup/consent/v1', consent, handle, { inline: true, signedAt: NOW_ISO }));
    expect((await securityVerify(signed, expectations, status, undefined, { now: NOW })).accepted).toBe(true);
    const names = ['v', 'ctx', 'kid', 'alg', 'signedAt', 'payloadHash', 'payload', 'sig'] as const;
    await fc.assert(
      fc.asyncProperty(fc.constantFrom(...names), confusedValue, fc.constantFrom('replace', 'delete', 'add-unknown'), async (field, value, op) => {
        const obj: Record<string, unknown> = { ...signed };
        if (op === 'replace') obj[field] = value;
        else if (op === 'delete') delete obj[field];
        else obj[`zz${field}`] = value;
        const res = await securityVerify(obj, expectations, status, undefined, { now: NOW });
        if (res.accepted) {
          expect(jcs(obj)).toBe(jcs(signed)); // only a no-op rewrite may pass
        } else {
          expect(typeof res.reason).toBe('string');
          expect(res.reason).toMatch(/^[A-Z][A-Z0-9_]+$/);
        }
      }),
      fuzz(400),
    );
  });

  it('DIV-09-signature-error-codes security verify on non-envelope input (null, strings, numbers, arrays, cyclic) returns accepted:false, never throws', async () => {
    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    for (const bad of [null, undefined, '', 'x', 5, [], [1], cyclic, {}, { v: 1 }, 10n, Symbol('x')]) {
      const res = await securityVerify(bad as never, expectations, status, undefined, { now: NOW });
      expect(res.accepted, String(bad)).toBe(false);
    }
  });
});
