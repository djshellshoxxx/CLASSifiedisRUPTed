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

export {
  E2EE_ALGORITHM,
  E2EE_KEY_BYTES,
  E2EE_NONCE_BYTES,
  E2EE_SEAL_DOMAIN,
  E2EE_TAG_BYTES,
  E2EE_WRAP_DOMAIN,
  SEALED_BUCKET_BYTES,
  aeadDecrypt,
  aeadEncrypt,
  agreeX25519,
  agreementPrivateKeyOf,
  agreementPublicKeyOf,
  e2eeErrors,
  generateE2eeKey,
  padToBucket,
  sealForDevices,
  unpadFromBucket,
  unsealForDevice,
  unwrapKeyForDevice,
  wrapKeyForDevice,
  type SealedRecipientTarget,
  type WrappedKeyMaterial,
} from './e2ee.ts';

