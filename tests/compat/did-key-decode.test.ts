// did:key decoder conformance + differential tests (DIV-06, IR-010, T-08 in docs/protocol).
// Authoritative decoder: security publicKeyFromDid (wrapped by federation didKeyDecode and the port). Schema-only check that is
// STILL format-only: governance didKeySchema (prefix + length 10..128). comms consent signerDid is no longer schema-only: since
// T-08 (comms) it is prefix + max 128 + "publicKeyFromDid accepts it", so it can never accept what the decoder rejects.
// Pins CURRENT behaviour; a row goes red when one side moves, and the decoder-hardening rows are driven by named constants (see
// below) so the flip is one edit. Evidence only; synthetic data.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ed25519DidFromKeyBytes } from '../../packages/protocol-port/src/oracles/did-key.ts';
import { didKeySchema } from '../../packages/governance/src/policy/jurisdictions/model.ts';
import { payloadSchema } from '../../packages/comms/src/negotiation/consent/statement.ts';
import {
  didFromPublicKey,
  ed25519GetPublicKey,
  ed25519VerifyStrict,
  ed25519VerifyStrictAsync,
  publicKeyFromDid,
} from '../../packages/security/src/index.ts';
import { didKeyDecode, didKeyEncode } from '../../packages/federation/src/index.ts';
import { bytesToHex, describeThrown, fuzz, hexToBytes, loadFixture, port } from './support/protocol-impls.ts';
import {
  FIELD_P,
  decodePoint,
  encodePoint,
  forgeForSmallOrderKey,
  leBytes,
  mulBase,
  rawCofactorlessVerify,
  signWithIdentityR,
  smallOrderOf,
} from './support/ed25519-forgery.ts';

// ---------------------------------------------------------------------------------------------------------------------------
// FLIP POINTS. Wave W1 hardens security publicKeyFromDid (IR-010 (a): reject the 8 small-order keys). When it lands this file goes
// red on exactly the rows below; flip the constant, update docs/protocol/TEMP_ADAPTERS.md T-08 / matrix DIV-06 and IR-010 status.
// Today the decoder ACCEPTS these keys and the strict verifier is the only guard.
const SMALL_ORDER_DID_REJECTED_BY_DECODER = false; // flip to true when IR-010 (a) lands
const NON_CANONICAL_POINT_DID_REJECTED_BY_DECODER = false; // flip to true when IR-010 (b) lands (non-canonical point encodings)
// ---------------------------------------------------------------------------------------------------------------------------

const rfc8032 = loadFixture<{ smallOrderPublicKeys: string[] }>('rfc8032.json');
const secretKey = Uint8Array.from({ length: 32 }, (_, i) => i);
const validKey = ed25519GetPublicKey(secretKey);
const validDid = didFromPublicKey(validKey);
const BODY = validDid.slice('did:key:z'.length); // 47 base58 chars

const govAccepts = (did: string): boolean => didKeySchema.safeParse(did).success;
const commsAccepts = (did: string): boolean => payloadSchema.shape.signerDid.safeParse(did).success;
function decoderOutcome(did: string): string {
  try {
    return `ok:${bytesToHex(publicKeyFromDid(did))}`;
  } catch (e) {
    return `throw:${describeThrown(e)}`;
  }
}
async function portOutcome(did: string): Promise<string> {
  const r = await port.didKeyDecode(did);
  return r.ok ? `ok:${bytesToHex(r.value)}` : `reject:${r.error.code}`;
}

const UNSUPPORTED = 'throw:Error:Unsupported DID';
const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
/** did:key:z + base58btc(bytes), for multicodec payloads other than the Ed25519 one didFromPublicKey writes. */
function didKeyFromMulticodecBytes(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let text = '';
  while (n > 0n) {
    text = BASE58_ALPHABET.charAt(Number(n % 58n)) + text;
    n /= 58n;
  }
  return `did:key:z${text}`;
}
// x25519-pub is multicodec 0xec (varint 0xec 0x01): the SAME 32 key bytes under the key-agreement codec, 34 bytes in total.
const x25519Did = didKeyFromMulticodecBytes(Uint8Array.from([0xec, 0x01, ...validKey]));

interface Row {
  readonly name: string;
  readonly did: string;
  readonly decoder: string; // exact security outcome
  readonly gov: boolean; // governance didKeySchema: prefix + length 10..128 only
  readonly comms: boolean; // comms consent signerDid: prefix + max 128 + decoder-gated (T-08 comms)
}
const PORT_REJECT = 'reject:PORT_DID_UNSUPPORTED';
const ROWS: readonly Row[] = [
  { name: 'valid Ed25519 did:key', did: validDid, decoder: `ok:${bytesToHex(validKey)}`, gov: true, comms: true },
  { name: 'prefix only "did:key:"', did: 'did:key:', decoder: UNSUPPORTED, gov: false, comms: false },
  { name: 'prefix + z only', did: 'did:key:z', decoder: UNSUPPORTED, gov: false, comms: false },
  { name: 'upper-case method prefix', did: `DID:KEY:${validDid.slice(8)}`, decoder: UNSUPPORTED, gov: false, comms: false },
  { name: 'URL fragment appended', did: `${validDid}#${validDid.slice(8)}`, decoder: UNSUPPORTED, gov: true, comms: false },
  { name: 'trailing space', did: `${validDid} `, decoder: UNSUPPORTED, gov: true, comms: false },
  { name: 'trailing newline', did: `${validDid}\n`, decoder: UNSUPPORTED, gov: true, comms: false },
  { name: 'leading space', did: ` ${validDid}`, decoder: UNSUPPORTED, gov: false, comms: false },
  { name: 'other multicodec (secp256k1 did:key)', did: 'did:key:zQ3shokFTS3brHcDQrn82RUDfCZESWL1ZdCEJwekUDPQiYBme', decoder: 'throw:Error:Unsupported DID codec', gov: true, comms: false },
  { name: 'other multicodec (x25519-pub 0xec 0x01, 34 bytes: the key-agreement twin of the valid key)', did: x25519Did, decoder: 'throw:Error:Unsupported DID codec', gov: true, comms: false },
  { name: 'short garbage body', did: 'did:key:zabc', decoder: UNSUPPORTED, gov: true, comms: false },
  { name: '10 junk characters', did: `did:key:${'x'.repeat(10)}`, decoder: UNSUPPORTED, gov: true, comms: false },
  { name: '120 characters of punctuation', did: `did:key:${'!'.repeat(120)}`, decoder: UNSUPPORTED, gov: true, comms: false },
  { name: 'non-base58 characters 0 O I l in an otherwise valid length', did: `did:key:z${'0OIl'.repeat(11)}abc`, decoder: UNSUPPORTED, gov: true, comms: false },
  { name: 'other method did:web', did: 'did:web:example.com', decoder: UNSUPPORTED, gov: false, comms: false },
  { name: 'longer than 128 characters', did: `${validDid}${'z'.repeat(100)}`, decoder: UNSUPPORTED, gov: false, comms: false },
  { name: 'NON-CANONICAL base58: leading 1 padding to the 48-char maximum (decodes to the same key)', did: `did:key:z1${BODY}`, decoder: 'throw:Error:Noncanonical DID', gov: true, comms: false },
  { name: 'schema-valid DID with one flipped body character (a different valid key, round-trips)', did: `${validDid.slice(0, -1)}${validDid.endsWith('1') ? '2' : '1'}`, decoder: 'ok', gov: true, comms: true },
];

describe('DIV-06-did-key-decode named rows: security publicKeyFromDid vs port vs governance didKeySchema vs comms consent did', () => {
  for (const r of ROWS) {
    it(`DIV-06-did-key-decode ${r.name}`, async () => {
      const got = decoderOutcome(r.did);
      if (r.decoder === 'ok') expect(got.startsWith('ok:')).toBe(true);
      else expect(got).toBe(r.decoder);
      expect(govAccepts(r.did), 'governance didKeySchema').toBe(r.gov);
      expect(commsAccepts(r.did), 'comms consent did').toBe(r.comms);
      const viaPort = await portOutcome(r.did);
      expect(viaPort === PORT_REJECT ? 'reject' : 'ok', 'port agrees with the decoder').toBe(got.startsWith('ok:') ? 'ok' : 'reject');
      if (got.startsWith('ok:')) expect(viaPort).toBe(got);
    });
  }

  // Recomputed from LIVE outcomes (decoder, both schemas run on every row right now), not from the table cells: a silent fix on any
  // side changes these name lists even if nobody touches ROWS. The per-row tests above separately pin every cell.
  const live = ROWS.map((r) => ({ name: r.name, decoderAccepts: decoderOutcome(r.did).startsWith('ok:'), gov: govAccepts(r.did), comms: commsAccepts(r.did) }));

  it('DIV-06-did-key-decode divergence index (live): DIDs the decoder rejects but governance accepts (governance is format-only); comms is decoder-gated so it accepts none of them (T-08 comms)', () => {
    const rejectedButGov = live.filter((r) => !r.decoderAccepts && r.gov).map((r) => r.name);
    const rejectedButComms = live.filter((r) => !r.decoderAccepts && r.comms).map((r) => r.name);
    expect(rejectedButGov).toEqual([
      'URL fragment appended',
      'trailing space',
      'trailing newline',
      'other multicodec (secp256k1 did:key)',
      'other multicodec (x25519-pub 0xec 0x01, 34 bytes: the key-agreement twin of the valid key)',
      'short garbage body',
      '10 junk characters',
      '120 characters of punctuation',
      'non-base58 characters 0 O I l in an otherwise valid length',
      'NON-CANONICAL base58: leading 1 padding to the 48-char maximum (decodes to the same key)',
    ]);
    expect(rejectedButComms).toEqual([]);
    // Never the other way round: a DID the decoder accepts is accepted by both schemas.
    for (const r of live.filter((x) => x.decoderAccepts)) {
      expect(r.gov && r.comms, r.name).toBe(true);
    }
  });

  it('DIV-06-did-key-decode schema rules: governance is exactly prefix + code point length 10..128; comms is exactly prefix + <= 128 + accepted by publicKeyFromDid (property over arbitrary strings and near-valid DIDs)', () => {
    const decodes = (s: string): boolean => decoderOutcome(s).startsWith('ok:');
    fc.assert(
      fc.property(
        fc.oneof(
          fc.string({ maxLength: 140 }).map((s) => `did:key:${s}`),
          fc.string({ maxLength: 20 }),
          fc.string({ unit: 'binary', maxLength: 10 }).map((s) => `did:key:${s}`),
          // Near-valid DIDs so the accept path of both schemas is exercised, not just the rejects.
          fc.constantFrom(validDid, `${validDid}x`, `${validDid}#k`, `did:key:z1${BODY}`, `${validDid}${'z'.repeat(100)}`, x25519Did),
        ),
        (s) => {
          const prefixed = s.startsWith('did:key:');
          const codePoints = [...s].length; // zod 4 string min/max count code points, not UTF-16 units
          expect(govAccepts(s)).toBe(prefixed && codePoints >= 10 && codePoints <= 128);
          expect(commsAccepts(s)).toBe(prefixed && codePoints <= 128 && decodes(s));
        },
      ),
      fuzz(200),
    );
  });
});

describe('DIV-06-did-key-decode round trip and aliasing', () => {
  it('DIV-06-did-key-decode property: encode/decode round trips for any 32-byte key; security, federation, port and the independent oracle encode identically; every ed25519 did starts z6Mk', async () => {
    await fc.assert(
      fc.asyncProperty(fc.uint8Array({ minLength: 32, maxLength: 32 }), async (key) => {
        const did = didFromPublicKey(key);
        expect(did).toBe(ed25519DidFromKeyBytes(key));
        expect(did).toMatch(/^did:key:z6Mk[1-9A-HJ-NP-Za-km-z]{43,44}$/);
        expect(bytesToHex(publicKeyFromDid(did))).toBe(bytesToHex(key));
        const federation = didKeyEncode(key);
        expect(federation.ok && federation.value).toBe(did);
        const decoded = didKeyDecode(did);
        expect(decoded.ok && bytesToHex(decoded.value)).toBe(bytesToHex(key));
        const viaPort = await port.didKeyEncode(key);
        expect(viaPort.ok && viaPort.value).toBe(did);
        const back = await port.didKeyDecode(did);
        expect(back.ok && bytesToHex(back.value)).toBe(bytesToHex(key));
      }),
      fuzz(300),
    );
  });

  it('DIV-06-did-key-decode publicKeyFromDid returns a fresh buffer each call, on the cache HIT path too (the internal cache cannot be poisoned by mutating a result)', () => {
    // A key no other test in this suite uses (the fuzz run draws seeded random keys; the named rows use secretKey 0..31), so the first
    // two calls below are a guaranteed miss then a guaranteed hit: the second result is what a poisoned cache would hand back.
    const key = ed25519GetPublicKey(new Uint8Array(32).fill(0xa5));
    const did = didFromPublicKey(key);
    const first = publicKeyFromDid(did); // miss: fills the cache
    const second = publicKeyFromDid(did); // hit: served from the cache
    expect(bytesToHex(first)).toBe(bytesToHex(key));
    expect(bytesToHex(second)).toBe(bytesToHex(key));
    expect(second).not.toBe(first);
    expect(second.buffer).not.toBe(first.buffer);
    second.fill(0xff); // poison the hit result
    first.fill(0x00); // and the miss result
    const third = publicKeyFromDid(did); // hit again
    expect(bytesToHex(third)).toBe(bytesToHex(key));
    expect(third).not.toBe(second);
    expect(third.buffer).not.toBe(second.buffer);
  });

  it('DIV-06-did-key-decode didFromPublicKey rejects non-32-byte and non-bytes input (throws), port.didKeyEncode returns PORT_INVALID_INPUT or PORT_DID_UNSUPPORTED as a value', async () => {
    for (const bad of [new Uint8Array(31), new Uint8Array(33), new Uint8Array(0)]) {
      expect(() => didFromPublicKey(bad)).toThrow('Ed25519 public key must have 32 bytes');
      const r = await port.didKeyEncode(bad);
      expect(r.ok).toBe(false);
    }
    expect(() => didFromPublicKey('abc' as unknown as Uint8Array)).toThrow();
    const r = await port.didKeyEncode('abc' as unknown as Uint8Array);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('PORT_INVALID_INPUT');
  });
});

describe('DIV-06-did-key-decode small-order and non-canonical keys (IR-010): decoder policy flips via named constants, verifier is the guard either way', () => {
  const smallOrderDids = rfc8032.smallOrderPublicKeys.map((hex) => ({ hex, did: didFromPublicKey(hexToBytes(hex)) }));
  const identityKeyHex = rfc8032.smallOrderPublicKeys[0];
  /** 32-byte little-endian y with an optional x sign bit (bit 255): the building block for every non-canonical alias below. */
  const leKey = (y: bigint, signBit = false): Uint8Array => {
    const key = leBytes(y, 32);
    if (signBit) key[31] = (key[31] ?? 0) | 0x80;
    return key;
  };
  // Non-canonical encodings of points with y = k for k < 19 (y >= p is accepted by a ZIP-215 decoder as y mod p) and of x = 0 with the
  // sign bit set. `order` is the point's order (1, 2, 4, 8) or undefined for "on the curve but not small order". Each key is
  // checked below with independent arithmetic to decode to that order and to re-encode differently (a genuine alias).
  interface NonCanonicalKey {
    readonly name: string;
    readonly key: Uint8Array;
    readonly order: 1 | 2 | 4 | 8 | undefined;
  }
  const NON_CANONICAL: readonly NonCanonicalKey[] = [
    { name: 'identity with the x sign bit set (y=1, x=0, bit set)', key: Uint8Array.from({ length: 32 }, (_, i) => (i === 0 ? 1 : i === 31 ? 0x80 : 0)), order: 1 },
    { name: 'y = p + 1 (alias of the identity point)', key: Uint8Array.from([0xee, ...new Array<number>(30).fill(0xff), 0x7f]), order: 1 },
    { name: 'y = p + 1 with the x sign bit set (alias of the identity point, x = 0 negative)', key: leKey(FIELD_P + 1n, true), order: 1 },
    { name: 'y = p (alias of y = 0: an order-4 point), sign bit clear', key: leKey(FIELD_P), order: 4 },
    { name: 'y = p with the sign bit set (alias of the other order-4 point)', key: leKey(FIELD_P, true), order: 4 },
    { name: 'order-2 point y = p - 1 with the x sign bit set (x = 0 negative)', key: leKey(FIELD_P - 1n, true), order: 2 },
    { name: 'y = 2^255 - 1 = p + 18 (alias of y = 18: on the curve, NOT small order)', key: leKey(2n ** 255n - 1n), order: undefined },
    { name: 'y = 2^255 - 1 with the sign bit set (all 32 bytes 0xff)', key: leKey(2n ** 255n - 1n, true), order: undefined },
  ];
  const smallOrderKeys = [...rfc8032.smallOrderPublicKeys.map(hexToBytes), ...NON_CANONICAL.filter((n) => n.order !== undefined).map((n) => n.key)];
  const allKeys = [...rfc8032.smallOrderPublicKeys.map(hexToBytes), ...NON_CANONICAL.map((n) => n.key)];

  it('DIV-06-did-key-decode fixture sanity: rfc8032.json lists 8 small-order keys, the first is the identity point', () => {
    expect(rfc8032.smallOrderPublicKeys).toHaveLength(8);
    expect(identityKeyHex).toBe(`01${'00'.repeat(31)}`);
    expect(new Set(rfc8032.smallOrderPublicKeys).size).toBe(8);
  });

  it('DIV-06-did-key-decode fixture sanity (independent arithmetic): the 8 fixture keys have orders 1,2,4,4,8,8,8,8 and are canonical; every NON_CANONICAL key decodes (ZIP-215) to its stated order and re-encodes to DIFFERENT bytes', () => {
    const orders = rfc8032.smallOrderPublicKeys.map((hex) => {
      const point = decodePoint(hexToBytes(hex));
      expect(point, hex).toBeDefined();
      expect(bytesToHex(encodePoint(point!)), `${hex} is canonical`).toBe(hex);
      return smallOrderOf(point!);
    });
    expect([...orders].sort()).toEqual([1, 2, 4, 4, 8, 8, 8, 8]);
    for (const { name, key, order } of NON_CANONICAL) {
      const point = decodePoint(key);
      expect(point, name).toBeDefined();
      expect(smallOrderOf(point!), `${name}: order`).toBe(order);
      expect(bytesToHex(encodePoint(point!)), `${name}: a genuine alias, not the canonical encoding`).not.toBe(bytesToHex(key));
    }
    expect(new Set(NON_CANONICAL.map((n) => bytesToHex(n.key))).size).toBe(NON_CANONICAL.length);
  });

  it(`DIV-06-did-key-decode IR-010(a) small-order did:key: decoder ${SMALL_ORDER_DID_REJECTED_BY_DECODER ? 'REJECTS' : 'ACCEPTS'} all 8 (flip SMALL_ORDER_DID_REJECTED_BY_DECODER when W1 lands); port agrees; schemas follow the decoder (governance format-only: accepts; comms decoder-gated)`, async () => {
    for (const { hex, did } of smallOrderDids) {
      const got = decoderOutcome(did);
      const viaPort = await portOutcome(did);
      if (SMALL_ORDER_DID_REJECTED_BY_DECODER) {
        // Only "rejected at decode" is pinned (an owner decision on the error code is still open): a throw here, any coded rejection on the port.
        expect(got.startsWith('throw:'), `decoder rejects ${hex}`).toBe(true);
        expect(viaPort.startsWith('reject:'), `port rejects ${hex} (coded value)`).toBe(true);
      } else {
        expect(got, `decoder accepts ${hex}`).toBe(`ok:${hex}`);
        expect(viaPort, `port accepts ${hex}`).toBe(`ok:${hex}`);
      }
      expect(govAccepts(did), `governance schema accepts ${hex} (format-only)`).toBe(true);
      expect(commsAccepts(did), `comms schema follows the decoder for ${hex}`).toBe(!SMALL_ORDER_DID_REJECTED_BY_DECODER);
    }
  });

  it(`DIV-06-did-key-decode IR-010(b) non-canonical point encodings (${NON_CANONICAL.length} aliases: identity, order-2, order-4 and mixed-order): decoder ${NON_CANONICAL_POINT_DID_REJECTED_BY_DECODER ? 'REJECTS' : 'ACCEPTS'} them (flip NON_CANONICAL_POINT_DID_REJECTED_BY_DECODER when W1 covers them)`, async () => {
    for (const { name, key } of NON_CANONICAL) {
      const did = didFromPublicKey(key);
      const got = decoderOutcome(did);
      const viaPort = await portOutcome(did);
      if (NON_CANONICAL_POINT_DID_REJECTED_BY_DECODER) {
        // Only "rejected at decode" is pinned (throw / coded rejection); the exact code is an open owner decision.
        expect(got.startsWith('throw:'), name).toBe(true);
        expect(viaPort.startsWith('reject:'), `${name}: port rejects as a coded value`).toBe(true);
      } else {
        expect(got, name).toBe(`ok:${bytesToHex(key)}`);
        expect(viaPort, `${name}: port`).toBe(`ok:${bytesToHex(key)}`);
      }
    }
  });

  it('DIV-06-did-key-decode whatever the decoder decides, the strict verifier rejects the identity-key universal forgery (R = identity, S = 0) for all 8 small-order keys and every non-canonical alias (sync and async)', async () => {
    const message = new TextEncoder().encode('forged message');
    const identitySig = Uint8Array.from({ length: 64 }, (_, i) => (i === 0 ? 1 : 0)); // R = identity, S = 0
    for (const key of allKeys) {
      expect(ed25519VerifyStrict(identitySig, message, key), bytesToHex(key)).toBe(false);
      expect(await ed25519VerifyStrictAsync(identitySig, message, key), bytesToHex(key)).toBe(false);
    }
  });

  // The R = identity row above is rejected by the strict verifier's R (small-order SIGNATURE point) guard, so on its own it says
  // nothing about the guard on the PUBLIC KEY: delete the public-key validation and that row stays green. The forgeries below use an R
  // that is NOT small order, so only the public-key validation can stop them. Control: the independent reference verifier (bare
  // cofactorless RFC 8032 equation, no validation) ACCEPTS every one of them, so a green row means a guard fired.
  it('DIV-06-did-key-decode strict verify rejects forgeries whose R is NOT small order, for every small-order public key and non-canonical alias: R = [s]B, S = s for s = 1 (R = base point), 2, 7 (sync and async)', async () => {
    let forged = 0;
    for (const key of smallOrderKeys) {
      for (const s of [1n, 2n, 7n]) {
        const f = forgeForSmallOrderKey(key, s);
        expect(f, `forgery constructible for ${bytesToHex(key)} s=${s}`).toBeDefined();
        const { signature, message } = f!;
        const rPoint = decodePoint(signature.subarray(0, 32));
        expect(rPoint, 'R decodes').toBeDefined();
        expect(smallOrderOf(rPoint!), 'R is NOT small order: the R guard cannot be what rejects this').toBeUndefined();
        expect(bytesToHex(signature.subarray(0, 32)), 'R = [s]B').toBe(bytesToHex(encodePoint(mulBase(s))));
        expect(rawCofactorlessVerify(signature, message, key), `control: raw equation accepts the forgery for ${bytesToHex(key)} s=${s}`).toBe(true);
        expect(ed25519VerifyStrict(signature, message, key), `sync ${bytesToHex(key)} s=${s}`).toBe(false);
        expect(await ed25519VerifyStrictAsync(signature, message, key), `async ${bytesToHex(key)} s=${s}`).toBe(false);
        forged++;
      }
    }
    expect(forged).toBe(smallOrderKeys.length * 3);
  });

  // The mirror image: an HONEST public key, a small-order R. A forgery needs R + [k]A = [S]B, which for a prime-order A forces R = the
  // identity (any encoding of it); the key owner can then pick S = k*a. The public-key checks all pass here, so only the R guards
  // (small-order R, non-canonical R) can reject it. Control: the raw equation accepts every one of these.
  it('DIV-06-did-key-decode strict verify rejects a small-order R even for an honest public key (R = identity and its non-canonical aliases, S = k*a so the raw equation accepts), sync and async', async () => {
    const seed = Uint8Array.from({ length: 32 }, (_, i) => 0x40 + i);
    const message = new TextEncoder().encode('forged message with small-order R');
    const identityEncodings = [hexToBytes(identityKeyHex!), ...NON_CANONICAL.filter((n) => n.order === 1).map((n) => n.key)];
    for (const rEncoding of identityEncodings) {
      const { signature, publicKey: honestKey } = signWithIdentityR(seed, rEncoding, message);
      expect(bytesToHex(honestKey), 'honest key matches the production derivation').toBe(bytesToHex(ed25519GetPublicKey(seed)));
      expect(smallOrderOf(decodePoint(signature.subarray(0, 32))!), 'R is small order').toBe(1);
      expect(smallOrderOf(decodePoint(honestKey)!), 'A is NOT small order').toBeUndefined();
      expect(rawCofactorlessVerify(signature, message, honestKey), `control: raw equation accepts R=${bytesToHex(rEncoding)}`).toBe(true);
      expect(ed25519VerifyStrict(signature, message, honestKey), `sync R=${bytesToHex(rEncoding)}`).toBe(false);
      expect(await ed25519VerifyStrictAsync(signature, message, honestKey), `async R=${bytesToHex(rEncoding)}`).toBe(false);
    }
  });

  it('DIV-06-did-key-decode the literal universal forgery R = base point, S = 1 works for ANY message against the identity key and both of its non-canonical aliases on the raw equation, and strict verify (sync and async) rejects it for every key', async () => {
    const basePointR = '58' + '66'.repeat(31);
    const signature = Uint8Array.from([...hexToBytes(basePointR), 1, ...new Array<number>(31).fill(0)]);
    const identityLike = [hexToBytes(identityKeyHex!), ...NON_CANONICAL.filter((n) => n.order === 1).map((n) => n.key)];
    expect(identityLike).toHaveLength(4);
    for (const message of ['', 'forged message', 'any other bytes'].map((m) => new TextEncoder().encode(m))) {
      for (const key of identityLike) expect(rawCofactorlessVerify(signature, message, key), `control ${bytesToHex(key)}`).toBe(true);
      for (const key of allKeys) {
        expect(ed25519VerifyStrict(signature, message, key), bytesToHex(key)).toBe(false);
        expect(await ed25519VerifyStrictAsync(signature, message, key), bytesToHex(key)).toBe(false);
      }
    }
  });
});
