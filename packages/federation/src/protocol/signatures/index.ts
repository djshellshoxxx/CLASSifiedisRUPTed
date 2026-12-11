// F11.S01.M03 Envelope & HTTP Signatures (PS-085) public module surface.
import {
  createRelaySigningServiceWithRequestSigner,
  type RelaySigningServiceConfig,
} from './envelope.ts';
import { signRequest } from './http-sig.ts';

export {
  canonicalizeBytes,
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
} from '@classrup/security';

export {
  MAX_CRIT_ITEMS,
  MAX_EXT_BYTES,
  MAX_PROTOCOL_ENVELOPE_BYTES,
  MAX_PROTOCOL_ENVELOPE_DEPTH,
  canonicalize,
  cidOf,
  didKeyDecode,
  didKeyEncode,
  federationCryptoOps,
  federationSignatureErrors,
  parseStrict,
  signProtocolEnvelope,
  verifyProtocolEnvelope,
  verifyProtocolEnvelopeAsync,
  type FederationSignatureErrorCode,
  type ParseStrictOptions,
  type ProtocolEnvelope,
  type ProtocolEnvelopeDraft,
  type ProtocolEnvelopeExt,
  type ProtocolVerifyObservability,
  type RelaySigningDiagnostics,
  type RelaySigningServiceConfig,
  type SignableHttpRequestInput,
  type StrictParsedEnvelope,
  type VerifiedProtocolEnvelope,
  type VerifyProtocolEnvelopeOptions,
} from './envelope.ts';

export {
  NONCE_TTL_SEC,
  RELAY_REQUEST_TAG,
  REQUEST_WINDOW_SEC,
  buildRfc9421SignatureBase,
  computeContentDigest,
  createInMemoryNonceStore,
  signRequest,
  verifyContentDigest,
  verifyRequest,
  type InMemoryNonceStoreOptions,
  type NonceStore,
  type RequestKeyResolver,
  type RequestProfile,
  type ResolvedRequestKey,
  type SignRequestOptions,
  type SignedHttpRequestHeaders,
  type VerifiableHttpRequest,
  type VerifiedHttpRequest,
  type VerifyRequestOptions,
} from './http-sig.ts';

export function createRelaySigningService(config: RelaySigningServiceConfig) {
  return createRelaySigningServiceWithRequestSigner(config, signRequest);
}
