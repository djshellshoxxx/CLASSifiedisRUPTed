// Isomorphic encoding, RFC 8785 JCS, strict JSON, strict Ed25519, did:key binding, and domain-separated envelopes.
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

export {
  ENVELOPE_FORMAT,
  INVENTORY_BY_CONTEXT,
  MAX_PAYLOAD_BYTES,
  SIGNATURE_HONESTY_NOTES,
  findPrefixConflicts,
  inventory,
  payloadHashOf,
  securitySignatureErrors,
  sign,
  verify,
  type FreshnessClass,
  type InventoryEntry,
  type InventoryEntryKind,
  type KeyHandle,
  type KeyRole,
  type KeyStatusInput,
  type KeyStatusSource,
  type KeyStatusValue,
  type PrefixConflict,
  type SecurityEnvelope,
  type SecurityEnvelopeHeader,
  type SecuritySignatureErrorCode,
  type SignOptions,
  type VerifyExpectations,
  type VerifyFlag,
  type VerifyObservability,
  type VerifyOptions,
  type VerifyResult,
} from './signatures/index.ts';

export interface StatementSigner {
  readonly principal: string;
  sign(bytes: Uint8Array): Promise<Uint8Array>;
  lock(): void;
}
