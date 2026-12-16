// did:key decoder conformance + differential tests (DIV-06, IR-010, T-08 in docs/protocol).
// Authoritative decoder: security publicKeyFromDid (wrapped by federation didKeyDecode and the port). Schema-only checks:
// governance didKeySchema (prefix + length 10..128) and comms consent `did` (prefix + max 128). Pins CURRENT behaviour; a row goes
// red when one side moves, and the decoder-hardening rows are driven by named constants (see below) so the flip is one edit.
// Evidence only; synthetic data.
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
interface Row {
  readonly name: string;
  readonly did: string;
  readonly decoder: string; // exact security outcome
  readonly gov: boolean;
  readonly comms: boolean;
}
const PORT_REJECT = 'reject:PORT_DID_UNSUPPORTED';
const ROWS: readonly Row[] = [
  { name: 'valid Ed25519 did:key', did: validDid, decoder: `ok:${bytesToHex(validKey)}`, gov: true, comms: true },
  { name: 'prefix only "did:key:"', did: 'did:key:', decoder: UNSUPPORTED, gov: false, comms: true },
  { name: 'prefix + z only', did: 'did:key:z', decoder: UNSUPPORTED, gov: false, comms: true },
  { name: 'upper-case method prefix', did: `DID:KEY:${validDid.slice(8)}`, decoder: UNSUPPORTED, gov: false, comms: false },
  { name: 'URL fragment appended', did: `${validDid}#${validDid.slice(8)}`, decoder: UNSUPPORTED, gov: true, comms: true },
  { name: 'trailing space', did: `${validDid} `, decoder: UNSUPPORTED, gov: true, comms: true },
  { name: 'trailing newline', did: `${validDid}\n`, decoder: UNSUPPORTED, gov: true, comms: true },
  { name: 'leading space', did: ` ${validDid}`, decoder: UNSUPPORTED, gov: false, comms: false },
  { name: 'other multicodec (secp256k1 did:key)', did: 'did:key:zQ3shokFTS3brHcDQrn82RUDfCZESWL1ZdCEJwekUDPQiYBme', decoder: 'throw:Error:Unsupported DID codec', gov: true, comms: true },
  { name: 'short garbage body', did: 'did:key:zabc', decoder: UNSUPPORTED, gov: true, comms: true },
  { name: '10 junk characters', did: `did:key:${'x'.repeat(10)}`, decoder: UNSUPPORTED, gov: true, comms: true },
  { name: '120 characters of punctuation', did: `did:key:${'!'.repeat(120)}`, decoder: UNSUPPORTED, gov: true, comms: true },
  { name: 'non-base58 characters 0 O I l in an otherwise valid length', did: `did:key:z${'0OIl'.repeat(11)}abc`, decoder: UNSUPPORTED, gov: true, comms: true },
  { name: 'other method did:web', did: 'did:web:example.com', decoder: UNSUPPORTED, gov: false, comms: false },
  { name: 'longer than 128 characters', did: `${validDid}${'z'.repeat(100)}`, decoder: UNSUPPORTED, gov: false, comms: false },
  { name: 'NON-CANONICAL base58: leading 1 padding to the 48-char maximum (decodes to the same key)', did: `did:key:z1${BODY}`, decoder: 'throw:Error:Noncanonical DID', gov: true, comms: true },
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

  it('DIV-06-did-key-decode divergence index: DIDs the decoder rejects but a schema accepts (governance / comms are format-only)', () => {
    const rejectedButGov = ROWS.filter((r) => !r.decoder.startsWith('ok') && r.gov).map((r) => r.name);
    const rejectedButComms = ROWS.filter((r) => !r.decoder.startsWith('ok') && r.comms).map((r) => r.name);
    expect(rejectedButGov).toEqual([
      'URL fragment appended',
      'trailing space',
      'trailing newline',
      'other multicodec (secp256k1 did:key)',
      'short garbage body',
      '10 junk characters',
      '120 characters of punctuation',
      'non-base58 characters 0 O I l in an otherwise valid length',
      'NON-CANONICAL base58: leading 1 padding to the 48-char maximum (decodes to the same key)',
    ]);
    expect(rejectedButComms).toEqual(['prefix only "did:key:"', 'prefix + z only', ...rejectedButGov]);
    // Never the other way round: a DID the decoder accepts is accepted by both schemas.
    for (const r of ROWS.filter((x) => x.decoder.startsWith('ok'))) {
      expect(r.gov && r.comms, r.name).toBe(true);
    }
  });

  it('DIV-06-did-key-decode schema rules are exactly prefix + code point length: governance 10..128, comms <= 128 (property over arbitrary strings)', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.string({ maxLength: 140 }).map((s) => `did:key:${s}`),
          fc.string({ maxLength: 20 }),
          fc.string({ unit: 'binary', maxLength: 10 }).map((s) => `did:key:${s}`),
        ),
        (s) => {
          const prefixed = s.startsWith('did:key:');
          const codePoints = [...s].length; // zod 4 string min/max count code points, not UTF-16 units
          expect(govAccepts(s)).toBe(prefixed && codePoints >= 10 && codePoints <= 128);
          expect(commsAccepts(s)).toBe(prefixed && codePoints <= 128);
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

  it('DIV-06-did-key-decode publicKeyFromDid returns a fresh buffer each call (the internal cache cannot be poisoned by mutating a result)', () => {
    const a = publicKeyFromDid(validDid);
    a.fill(0xff);
    const b = publicKeyFromDid(validDid);
    expect(bytesToHex(b)).toBe(bytesToHex(validKey));
    expect(a).not.toBe(b);
    a.buffer; // keep reference alive for the linter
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
  // Non-canonical encodings of the identity point: y = 1 with the x sign bit set, and y = p + 1 (an alias of y = 1).
  const NON_CANONICAL = [
    { name: 'identity with the x sign bit set (y=1, x=0, bit set)', key: Uint8Array.from({ length: 32 }, (_, i) => (i === 0 ? 1 : i === 31 ? 0x80 : 0)) },
    { name: 'y = p + 1 (alias of the identity point)', key: Uint8Array.from([0xee, ...new Array<number>(30).fill(0xff), 0x7f]) },
  ];

  it('DIV-06-did-key-decode fixture sanity: rfc8032.json lists 8 small-order keys, the first is the identity point', () => {
    expect(rfc8032.smallOrderPublicKeys).toHaveLength(8);
    expect(identityKeyHex).toBe(`01${'00'.repeat(31)}`);
    expect(new Set(rfc8032.smallOrderPublicKeys).size).toBe(8);
  });

  it(`DIV-06-did-key-decode IR-010(a) small-order did:key: decoder ${SMALL_ORDER_DID_REJECTED_BY_DECODER ? 'REJECTS' : 'ACCEPTS'} all 8 (flip SMALL_ORDER_DID_REJECTED_BY_DECODER when W1 lands); port agrees; schemas accept regardless`, async () => {
    for (const { hex, did } of smallOrderDids) {
      const got = decoderOutcome(did);
      const viaPort = await portOutcome(did);
      if (SMALL_ORDER_DID_REJECTED_BY_DECODER) {
        expect(got.startsWith('throw:'), `decoder rejects ${hex}`).toBe(true);
        expect(viaPort, `port rejects ${hex}`).toBe(PORT_REJECT);
      } else {
        expect(got, `decoder accepts ${hex}`).toBe(`ok:${hex}`);
        expect(viaPort, `port accepts ${hex}`).toBe(`ok:${hex}`);
      }
      expect(govAccepts(did), `governance schema accepts ${hex}`).toBe(true);
      expect(commsAccepts(did), `comms schema accepts ${hex}`).toBe(true);
    }
  });

  it(`DIV-06-did-key-decode IR-010(b) non-canonical point encodings: decoder ${NON_CANONICAL_POINT_DID_REJECTED_BY_DECODER ? 'REJECTS' : 'ACCEPTS'} them (flip NON_CANONICAL_POINT_DID_REJECTED_BY_DECODER when W1 covers them)`, async () => {
    for (const { name, key } of NON_CANONICAL) {
      const did = didFromPublicKey(key);
      const got = decoderOutcome(did);
      if (NON_CANONICAL_POINT_DID_REJECTED_BY_DECODER) expect(got.startsWith('throw:'), name).toBe(true);
      else expect(got, name).toBe(`ok:${bytesToHex(key)}`);
      expect((await portOutcome(did)) === PORT_REJECT, name).toBe(NON_CANONICAL_POINT_DID_REJECTED_BY_DECODER);
    }
  });

  it('DIV-06-did-key-decode whatever the decoder decides, the strict verifier rejects the identity-key universal forgery for all 8 small-order keys and both non-canonical identity encodings (sync and async)', async () => {
    const message = new TextEncoder().encode('forged message');
    const identitySig = Uint8Array.from({ length: 64 }, (_, i) => (i === 0 ? 1 : 0)); // R = identity, S = 0
    const keys = [...rfc8032.smallOrderPublicKeys.map(hexToBytes), ...NON_CANONICAL.map((n) => n.key)];
    for (const key of keys) {
      expect(ed25519VerifyStrict(identitySig, message, key), bytesToHex(key)).toBe(false);
      expect(await ed25519VerifyStrictAsync(identitySig, message, key), bytesToHex(key)).toBe(false);
    }
  });
});
