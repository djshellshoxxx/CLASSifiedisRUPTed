// Isomorphic encoding, RFC 8785 JCS, strict JSON, strict Ed25519, and did:key primitives.
export {
  ED25519_ORDER,
  canonicalizeBytes,
  containsFloat,
  cryptoPrimitives,
  decodeBase64,
  decodeBase64url,
  didFromPublicKey,
  ed25519GetPublicKey,
  ed25519Sign,
  ed25519VerifyStrict,
  ed25519VerifyStrictAsync,
  encodeBase64,
  encodeBase64url,
  jcs,
  parseStrictJson,
  publicKeyFromDid,
  sha256,
  sha256Base64url,
  type CanonicalizeOptions,
  type StrictJsonOptions,
} from './primitives.ts';

export interface StatementSigner {
  readonly principal: string;
  sign(bytes: Uint8Array): Promise<Uint8Array>;
  lock(): void;
}
