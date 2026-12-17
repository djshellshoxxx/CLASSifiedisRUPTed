// Corpus shapes consumed by runConformance/diffPorts. Loaded by the CALLER (this package has no fs access:
// ADR-0016 isomorphic core). Mirrors tests/fixtures/federation/{rfc8785,rfc8032,envelope-golden}.json.
import type { SignedEnvelope } from './port.ts';

export interface Rfc8785Vector {
  readonly name: string;
  readonly inputJson: string;
  readonly expectedCanonical: string;
  readonly expectedHex?: string;
}

export interface Rfc8785NumberSample {
  readonly ieee754Hex: string;
  readonly expected: string;
}

export interface Rfc8032Vector {
  readonly name: string;
  readonly secretKey: string;
  readonly publicKey: string;
  readonly messageHex: string;
  readonly signature: string;
}

export interface GoldenKey {
  readonly seedHex: string;
  readonly publicKeyBase64url: string;
  readonly did: string;
}

export interface ConformanceCorpus {
  readonly rfc8785: { readonly vectors: readonly Rfc8785Vector[]; readonly numberSamples: readonly Rfc8785NumberSample[] };
  readonly rfc8032: {
    readonly vectors: readonly Rfc8032Vector[];
    /**
     * REQUIRED. The 8 canonical small-order Ed25519 public-key encodings (64 lowercase hex chars each). runConformance
     * fails `corpus/shape` unless this is exactly the pinned set (SMALL_ORDER_KEYS_HEX), so a corpus that drops the list
     * can never turn the forged-signature vectors into a silent skip.
     */
    readonly smallOrderPublicKeys: readonly string[];
  };
  readonly envelopeGolden: {
    readonly keys: { readonly root: GoldenKey; readonly device: GoldenKey; readonly relay: GoldenKey };
    readonly federationEnvelopes: {
      readonly rootSigned: SignedEnvelope;
      readonly deviceSigned: SignedEnvelope;
      readonly relaySigned: SignedEnvelope;
    };
  };
}
