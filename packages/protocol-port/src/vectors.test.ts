// Self-checks of the vector corpus itself: a forged-signature vector that is NOT a valid forgery under the textbook
// (non-strict) equation proves nothing, so each one is validated here against independent oracles and the strict
// verifier, not just run through the port.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeBase64url, ed25519VerifyStrict, publicKeyFromDid } from '@classrup/security';
import { describe, expect, it } from 'vitest';
import { bytesToHex, hexToBytes } from './bytes.ts';
import { UNPINNED_LEGACY_BEHAVIOURS, createLegacyTsPort, type ConformanceCorpus } from './index.ts';
import { ed25519DidFromKeyBytes } from './oracles/did-key.ts';
import {
  IDENTITY_POINT_ENCODING,
  SMALL_ORDER_POINT_ORDER,
  identityForgeryHolds,
  identityRZeroSSignatureText,
} from './oracles/ed25519.ts';
import { engineEd25519Verify } from './oracles/engine-verify.ts';
import { ALPHA_PINNED_FORGERIES, NON_CANONICAL_IDENTITY_KEYS, PINNED_MIXED_ORDER_WIRES, SMALL_ORDER_KEYS_HEX } from './vectors-forgery.ts';
import { buildSignVectors, buildVerifyVectors } from './vectors.ts';

const FIXTURES = join(import.meta.dirname, '..', '..', '..', 'tests', 'fixtures', 'federation');
const readJson = (name: string): unknown => JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), 'utf8'));
const corpus = (): ConformanceCorpus =>
  ({ rfc8785: readJson('rfc8785'), rfc8032: readJson('rfc8032'), envelopeGolden: readJson('envelope-golden') }) as ConformanceCorpus;
const legacy = createLegacyTsPort();

interface WireEnvelope extends Record<string, unknown> {
  author: string;
  cid: string;
  sig: string;
}

async function messageOf(env: WireEnvelope): Promise<Uint8Array> {
  const { sig: _sig, ...rest } = env;
  const m = await legacy.canonicalize(rest);
  if (!m.ok) throw new Error(`canonicalize failed: ${m.error.code}`);
  return m.value;
}

describe('the canonical small-order key list', () => {
  it('equals the list in the committed corpus, tests/fixtures/federation/rfc8032.json (8 distinct keys)', () => {
    expect([...SMALL_ORDER_KEYS_HEX].sort()).toEqual([...corpus().rfc8032.smallOrderPublicKeys].sort());
    expect(new Set(SMALL_ORDER_KEYS_HEX).size).toBe(8);
    expect(Object.keys(SMALL_ORDER_POINT_ORDER).sort()).toEqual([...SMALL_ORDER_KEYS_HEX].sort());
  });

  it('each key is small-order: the strict verifier rejects the forgery although the textbook equation holds for it', async () => {
    const vectors = buildVerifyVectors(corpus(), legacy).filter((v) => v.name.startsWith('tamper/small-order-key/'));
    expect(vectors).toHaveLength(10);
    const seen = new Set<string>();
    for (const v of vectors) {
      const env = JSON.parse(String(await v.wire())) as WireEnvelope;
      const key = publicKeyFromDid(env.author);
      const keyHex = bytesToHex(key);
      seen.add(keyHex);
      const sig = decodeBase64url(env.sig, 64);
      expect(bytesToHex(sig.subarray(0, 32)), v.name).toBe(bytesToHex(IDENTITY_POINT_ENCODING)); // R = identity
      expect(bytesToHex(sig.subarray(32)), v.name).toBe('00'.repeat(32)); // S = 0
      const cid = await legacy.cidOf(env);
      expect(cid.ok && cid.value, `${v.name} cid`).toBe(env.cid);
      const msg = await messageOf(env);
      const order = SMALL_ORDER_POINT_ORDER[keyHex] ?? 1; // non-canonical identity encodings have order 1
      expect(await identityForgeryHolds(order, key, msg), `${v.name}: textbook equation must hold (a non-strict verifier accepts)`).toBe(true);
      expect(ed25519VerifyStrict(sig, msg, key), `${v.name}: strict verifier must reject`).toBe(false);
      expect(await engineEd25519Verify(sig, msg, key), `${v.name}: engine (non-strict) accepts`).toBe(true);
    }
    expect([...seen].sort()).toEqual([...SMALL_ORDER_KEYS_HEX, ...NON_CANONICAL_IDENTITY_KEYS.map((k) => k.hex)].sort());
  });
});

describe('alpha-envelope pinned forgery shapes (copied from packages/federation/src/envelope.test.ts)', () => {
  it('the copied constants are internally consistent', () => {
    expect(ALPHA_PINNED_FORGERIES.sigIdentityRZeroS).toBe(identityRZeroSSignatureText());
    const [identity, signBit, yPlusOne] = ALPHA_PINNED_FORGERIES.universal;
    expect(identity?.did).toBe(ed25519DidFromKeyBytes(hexToBytes(SMALL_ORDER_KEYS_HEX.find((k) => k.startsWith('0100')) ?? '')));
    expect(signBit?.did).toBe(ed25519DidFromKeyBytes(hexToBytes(NON_CANONICAL_IDENTITY_KEYS[0]?.hex ?? '')));
    expect(yPlusOne?.did).toBe(ed25519DidFromKeyBytes(hexToBytes(NON_CANONICAL_IDENTITY_KEYS[1]?.hex ?? '')));
  });

  it('the three message-independent shapes ride as tamper/small-order-key vectors; the two message-bound shapes as negative controls', () => {
    const names = buildVerifyVectors(corpus(), legacy).map((v) => v.name);
    expect(names).toContain('tamper/alpha-bound-control/mixed-order-key');
    expect(names).toContain('tamper/alpha-bound-control/small-order-r-prime-key');
    expect(ALPHA_PINNED_FORGERIES.messageBound).toHaveLength(2);
  });
});

describe('own-key forgery with a small-order R and the pinned mixed-order wires', () => {
  it('own-key: R is the identity encoding, strict rejects, the textbook equation holds (engine accepts)', async () => {
    const v = buildVerifyVectors(corpus(), legacy).find((x) => x.name === 'tamper/small-order-r/own-key-identity-r');
    expect(v).toBeDefined();
    const env = JSON.parse(String(await v?.wire())) as WireEnvelope;
    const key = publicKeyFromDid(env.author);
    const sig = decodeBase64url(env.sig, 64);
    const msg = await messageOf(env);
    expect(bytesToHex(sig.subarray(0, 32))).toBe(bytesToHex(IDENTITY_POINT_ENCODING));
    expect(bytesToHex(sig.subarray(32))).not.toBe('00'.repeat(32));
    expect(ed25519VerifyStrict(sig, msg, key)).toBe(false);
    expect(await engineEd25519Verify(sig, msg, key)).toBe(true);
    expect(bytesToHex(key)).toBe(bytesToHex(decodeBase64url(corpus().envelopeGolden.keys.root.publicKeyBase64url, 32))); // honest prime-order key
  });

  it('pinned wires: well-formed (cid recomputes), strict rejects; key-forgery is engine-valid, R-forgery is cofactored-only', async () => {
    for (const [name, wire] of Object.entries(PINNED_MIXED_ORDER_WIRES)) {
      const env = JSON.parse(wire) as WireEnvelope;
      const cid = await legacy.cidOf(env);
      expect(cid.ok && cid.value, `${name} cid`).toBe(env.cid);
      const key = publicKeyFromDid(env.author);
      const sig = decodeBase64url(env.sig, 64);
      const msg = await messageOf(env);
      expect(ed25519VerifyStrict(sig, msg, key), `${name} strict`).toBe(false);
      const engine = await engineEd25519Verify(sig, msg, key);
      // Generated offline (see provenance in vectors-forgery.ts): A = P + T8 satisfies the cofactorless equation; R = rB + T8 only the cofactored one.
      expect(engine, `${name} engine`).toBe(name === 'key');
      const verdict = await legacy.verifyEnvelope(wire);
      expect(verdict.ok === false && verdict.error.code, name).toBe('PORT_SIGNATURE_INVALID');
    }
  });
});

describe('unpinned legacy laxness stays unpinned', () => {
  it('no sign vector and no verify wire uses an UNPINNED_LEGACY_BEHAVIOURS value (a vector would silently pin it)', async () => {
    const wires: Record<string, unknown>[] = await Promise.all(
      buildVerifyVectors(corpus(), legacy).map(async (v) => {
        try {
          return JSON.parse(String(await v.wire())) as Record<string, unknown>;
        } catch {
          return {}; // deliberately malformed wire (truncated, bytes...): carries no field
        }
      }),
    );
    const drafts: Record<string, unknown>[] = buildSignVectors(corpus()).map((v) => {
      try {
        return v.draft() as unknown as Record<string, unknown>;
      } catch {
        return {};
      }
    });
    for (const u of UNPINNED_LEGACY_BEHAVIOURS) {
      const hits = [...wires, ...drafts].filter((e) => e !== null && typeof e === 'object' && !Array.isArray(e) && Object.is(e[u.field], u.value));
      expect(hits.length, u.id).toBe(0);
    }
  });
});
