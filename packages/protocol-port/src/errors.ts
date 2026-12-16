// Port error codes (CTR-ERR-001 ERR-1: stable forever, UPPER_SNAKE, domain prefix) + legacy mapping table.
// Port codes are the ONLY codes app code may branch on. Legacy FED_*/FEDERATION_*/SECURITY_* codes stay
// behind the adapter (kept as `PortError.cause` for debugging only).

export const PORT_ERROR_CODES = [
  'PORT_SIGNATURE_INVALID', // sig malformed (not unpadded b64url of 64 bytes) OR Ed25519 strict verify failed
  'PORT_NOT_CANONICAL', // WIRE input (verify) is not strictly parseable JSON: syntax, duplicate keys, invalid UTF-8, lone surrogate, non-finite number
  'PORT_CANONICALIZATION_FAILED', // an in-memory VALUE is outside the JSON domain JCS accepts (undefined, NaN, Date, cycle, accessor, class instance, symbol key...)
  'PORT_ENVELOPE_INVALID', // envelope STRUCTURE: missing/ill-typed/out-of-range member, unknown or reserved (own __proto__) member, input is not an envelope object
  'PORT_LIMIT_EXCEEDED', // size (262144 B signed envelope) or nesting depth (32) limit
  'PORT_CID_MISMATCH', // claimed cid malformed or != sha256-b64url(JCS(envelope minus sig,cid))
  'PORT_UNSUPPORTED_VERSION', // envelope v != 1
  'PORT_DID_UNSUPPORTED', // did:key not canonical Ed25519 (multicodec 0xed01, 32-byte key)
  'PORT_EXT_REJECTED', // WIRE-side ext violation found while verifying: ext not an object, > 4096 B, bad/unknown ext.crit
  'PORT_INVALID_INPUT', // CALLER bug only: mistyped argument (incl. a whole argument of the wrong type), bad key length, ext rule violated in a DRAFT being signed
  'PORT_INTERNAL', // adapter defect, thrown exception, unmapped legacy code, tampered crypto hook. Never a protocol verdict.
] as const;

export type PortErrorCode = (typeof PORT_ERROR_CODES)[number];

/**
 * What each code MEANS, in one place (README "Error codes" mirrors it; errors.test.ts pins that every code has a row and
 * that no two codes share a meaning). The four canonicalization-family codes answer four DIFFERENT questions about the
 * input, so an app (or an SDK mapping) never has to guess which one it got:
 *   NOT_CANONICAL            "this wire text is not strict JSON"            (verify input, hostile or corrupted bytes)
 *   CANONICALIZATION_FAILED  "this value cannot be written as canonical JSON" (canonicalize / cidOf / sign values)
 *   ENVELOPE_INVALID         "this is not a well-formed envelope"           (structure: members, types, ranges)
 *   LIMIT_EXCEEDED           "this is too big or too deep"                  (262144 B, depth 32)
 */
export const PORT_ERROR_MEANING: Readonly<Record<PortErrorCode, string>> = Object.freeze({
  PORT_SIGNATURE_INVALID: 'The signature is malformed (not unpadded base64url of 64 bytes) or Ed25519 strict verification failed.',
  PORT_NOT_CANONICAL: 'Wire text or bytes passed to verifyEnvelope are not strict JSON: syntax error, duplicate key, invalid UTF-8, lone surrogate, non-finite number.',
  PORT_CANONICALIZATION_FAILED: 'An in-memory value is outside the JSON domain RFC 8785 JCS accepts: undefined, NaN, Date, cycle, accessor, class instance, symbol key.',
  PORT_ENVELOPE_INVALID: 'The input is JSON but not a well-formed envelope: missing or ill-typed member, out-of-range seq, unknown or reserved top-level member, not an object.',
  PORT_LIMIT_EXCEEDED: 'The signed envelope exceeds 262144 bytes (signature overhead included) or nesting exceeds depth 32.',
  PORT_CID_MISMATCH: 'The claimed cid is malformed or differs from sha256-base64url(JCS(envelope minus sig and cid)).',
  PORT_UNSUPPORTED_VERSION: 'The envelope version v is not 1.',
  PORT_DID_UNSUPPORTED: 'A did:key is not a canonical Ed25519 did:key (multicodec 0xed01, 32-byte key, exact syntax).',
  PORT_EXT_REJECTED: 'A wire-side ext rule is violated: not an object, over 4096 bytes, bad, duplicate, missing or not understood ext.crit.',
  PORT_INVALID_INPUT: 'Caller bug: a mistyped argument (including a whole argument of the wrong type), a bad key length, or an ext rule violated in a draft being signed.',
  PORT_INTERNAL: 'Adapter defect, thrown exception, unmapped legacy code, failed crypto self-check or tampered crypto hook. Never a protocol verdict.',
});

export type LegacyFamily = 'federation-protocol' | 'security-envelope' | 'kernel-common';

export interface LegacyCodeMapping {
  readonly legacy: string;
  /** DEFAULT port code for this legacy code (what mapLegacyCode returns). */
  readonly port: PortErrorCode;
  readonly family: LegacyFamily;
  readonly note: string;
  /**
   * Only for a legacy code that is OVERLOADED upstream: the other port codes the adapter may report instead of `port`
   * after it classified the failure from context (which surface, what the input looked like). Empty/absent = the legacy
   * code always means `port`.
   */
  readonly refinedTo?: readonly PortErrorCode[];
}

const TWO_CODES = 'two codes for one failure';

/**
 * Explicit mapping table. Every code of federationSignatureErrors and securitySignatureErrors MUST have a row
 * (errors.test.ts drift guard). Unknown legacy codes fail closed to PORT_INTERNAL (see mapLegacyCode).
 */
export const LEGACY_CODE_MAP: readonly LegacyCodeMapping[] = Object.freeze([
  { legacy: 'FED_SIGNATURE_INVALID', port: 'PORT_SIGNATURE_INVALID', family: 'federation-protocol', note: `CTR-FED-001 FED-2 code. Also used for malformed sig (63/65 bytes, padded b64) and bad signing-key length: ${TWO_CODES}; port collapses them.` },
  { legacy: 'FEDERATION_REQUEST_SIGNATURE_INVALID', port: 'PORT_SIGNATURE_INVALID', family: 'federation-protocol', note: 'RFC 9421 HTTP request signature failure (http-sig.ts). Not emitted by the envelope port today; mapped so a future request-signing port method reuses the code.' },
  { legacy: 'FEDERATION_CID_MISMATCH', port: 'PORT_CID_MISMATCH', family: 'federation-protocol', note: 'Also raised for a malformed claimed cid (regex fail), not only a recompute mismatch.' },
  {
    legacy: 'FEDERATION_ENVELOPE_NOT_CANONICALIZABLE',
    port: 'PORT_ENVELOPE_INVALID',
    family: 'federation-protocol',
    note: 'Overloaded upstream: bad JSON, duplicate keys, size/depth limits, lone surrogate, non-JSON values and missing/ill-typed envelope fields all use it. The default is the structure verdict; the adapter refines it from context (wire parse failure -> PORT_NOT_CANONICAL, non-JSON value -> PORT_CANONICALIZATION_FAILED, size/depth -> PORT_LIMIT_EXCEEDED) and never reports the legacy overload as one code.',
    refinedTo: ['PORT_NOT_CANONICAL', 'PORT_CANONICALIZATION_FAILED', 'PORT_LIMIT_EXCEEDED'],
  },
  { legacy: 'FEDERATION_DID_UNSUPPORTED', port: 'PORT_DID_UNSUPPORTED', family: 'federation-protocol', note: 'author or ext.signerKey not canonical Ed25519 did:key; also didKeyEncode of a non-32-byte key.' },
  { legacy: 'UNSUPPORTED_SCHEMA_VERSION', port: 'PORT_UNSUPPORTED_VERSION', family: 'kernel-common', note: 'CTR-ERR-001 common code; envelope v != 1. Checked before cid/signature (order pinned by port contract).' },
  { legacy: 'VALIDATION_FAILED', port: 'PORT_EXT_REJECTED', family: 'kernel-common', note: 'CTR-ERR-001 common code; the protocol envelope module emits it ONLY for ext rules (INVALID_TYPE, NOT_CANONICALIZABLE, MAX_BYTES_EXCEEDED, crit violations). Wire-side verdict on verify; the adapter reports the same violation as PORT_INVALID_INPUT on sign (the caller built that ext). Field codes survive in PortError.cause.' },
  { legacy: 'SECURITY_SIGNATURE_INVALID', port: 'PORT_SIGNATURE_INVALID', family: 'security-envelope', note: `${TWO_CODES}: same Ed25519 failure as FED_SIGNATURE_INVALID, different namespace (security envelope format). Port does not wrap that format.` },
  { legacy: 'SECURITY_PAYLOAD_HASH_MISMATCH', port: 'PORT_CID_MISMATCH', family: 'security-envelope', note: `${TWO_CODES}: security envelope payloadHash vs federation cid.` },
  { legacy: 'SECURITY_PAYLOAD_NOT_CANONICAL', port: 'PORT_CANONICALIZATION_FAILED', family: 'security-envelope', note: 'The security-envelope payload cannot be canonicalized: the value-domain failure, not a structure verdict. Port does not wrap that format.' },
  { legacy: 'SECURITY_CONTEXT_MISMATCH', port: 'PORT_INTERNAL', family: 'security-envelope', note: 'Trust/policy verdict of the security-envelope format; out of port scope. Surfaces as PORT_INTERNAL so it cannot be read as a protocol verdict.' },
  { legacy: 'SECURITY_SIGNER_UNKNOWN', port: 'PORT_INTERNAL', family: 'security-envelope', note: 'Key-resolution verdict; out of port scope (apps resolve keys themselves).' },
  { legacy: 'SECURITY_BINDING_MISMATCH', port: 'PORT_INTERNAL', family: 'security-envelope', note: 'Key/author binding verdict of the security-envelope format; out of port scope.' },
  { legacy: 'SECURITY_KEY_REVOKED', port: 'PORT_INTERNAL', family: 'security-envelope', note: 'Key-status verdict; out of port scope.' },
]);

const BY_LEGACY: ReadonlyMap<string, PortErrorCode> = new Map(LEGACY_CODE_MAP.map((m) => [m.legacy, m.port]));

/** Fail closed: a legacy code with no row is PORT_INTERNAL, never silently a protocol verdict. */
export function mapLegacyCode(legacy: string): PortErrorCode {
  return BY_LEGACY.get(legacy) ?? 'PORT_INTERNAL';
}

export interface CodeDivergence {
  readonly port: PortErrorCode;
  readonly legacy: readonly string[];
  readonly note: string;
}

/**
 * Groups of legacy codes that describe one failure under several names. Not hidden: kept as data so the
 * Rust SDK mapping and the app can see exactly which distinctions the port erases.
 * PORT_INTERNAL is excluded (it groups unrelated out-of-scope codes, not one failure).
 */
export const CODE_DIVERGENCES: readonly CodeDivergence[] = Object.freeze(
  PORT_ERROR_CODES.filter((p) => p !== 'PORT_INTERNAL').flatMap((port) => {
    const rows = LEGACY_CODE_MAP.filter((m) => m.port === port);
    if (rows.length < 2) return [];
    return [
      {
        port,
        legacy: rows.map((r) => r.legacy),
        note: `${TWO_CODES}: ${rows.map((r) => r.legacy).join(' | ')} -> ${port}`,
      },
    ];
  }),
);
