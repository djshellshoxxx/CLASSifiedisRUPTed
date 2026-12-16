// Port error codes (CTR-ERR-001 ERR-1: stable forever, UPPER_SNAKE, domain prefix) + legacy mapping table.
// Port codes are the ONLY codes app code may branch on. Legacy FED_*/FEDERATION_*/SECURITY_* codes stay
// behind the adapter (kept as `PortError.cause` for debugging only).

export const PORT_ERROR_CODES = [
  'PORT_SIGNATURE_INVALID', // sig malformed (not unpadded b64url of 64 bytes) OR Ed25519 strict verify failed
  'PORT_NOT_CANONICAL', // input cannot be strict-parsed / JCS-canonicalized, or envelope structure invalid
  'PORT_CID_MISMATCH', // claimed cid malformed or != sha256-b64url(JCS(envelope minus sig,cid))
  'PORT_UNSUPPORTED_VERSION', // envelope v != 1
  'PORT_DID_UNSUPPORTED', // did:key not canonical Ed25519 (multicodec 0xed01, 32-byte key)
  'PORT_EXT_REJECTED', // WIRE-side ext violation found while verifying: ext not an object, > 4096 B, bad/unknown ext.crit
  'PORT_INVALID_INPUT', // CALLER bug only: mistyped arg, bad key length, ext rule violated in a DRAFT being signed
  'PORT_INTERNAL', // adapter defect, thrown exception, unmapped legacy code. Never a protocol verdict.
] as const;

export type PortErrorCode = (typeof PORT_ERROR_CODES)[number];

export type LegacyFamily = 'federation-protocol' | 'security-envelope' | 'kernel-common';

export interface LegacyCodeMapping {
  readonly legacy: string;
  readonly port: PortErrorCode;
  readonly family: LegacyFamily;
  readonly note: string;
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
  { legacy: 'FEDERATION_ENVELOPE_NOT_CANONICALIZABLE', port: 'PORT_NOT_CANONICAL', family: 'federation-protocol', note: 'Overloaded upstream: bad JSON, duplicate keys, size/depth limits, lone surrogate, missing/ill-typed envelope fields all use it. Port keeps the overload (no finer split available).' },
  { legacy: 'FEDERATION_DID_UNSUPPORTED', port: 'PORT_DID_UNSUPPORTED', family: 'federation-protocol', note: 'author or ext.signerKey not canonical Ed25519 did:key; also didKeyEncode of a non-32-byte key.' },
  { legacy: 'UNSUPPORTED_SCHEMA_VERSION', port: 'PORT_UNSUPPORTED_VERSION', family: 'kernel-common', note: 'CTR-ERR-001 common code; envelope v != 1. Checked before cid/signature (order pinned by port contract).' },
  { legacy: 'VALIDATION_FAILED', port: 'PORT_EXT_REJECTED', family: 'kernel-common', note: 'CTR-ERR-001 common code; the protocol envelope module emits it ONLY for ext rules (INVALID_TYPE, NOT_CANONICALIZABLE, MAX_BYTES_EXCEEDED, crit violations). Wire-side verdict on verify; the adapter reports the same violation as PORT_INVALID_INPUT on sign (the caller built that ext). Field codes survive in PortError.cause.' },
  { legacy: 'SECURITY_SIGNATURE_INVALID', port: 'PORT_SIGNATURE_INVALID', family: 'security-envelope', note: `${TWO_CODES}: same Ed25519 failure as FED_SIGNATURE_INVALID, different namespace (security envelope format). Port does not wrap that format.` },
  { legacy: 'SECURITY_PAYLOAD_HASH_MISMATCH', port: 'PORT_CID_MISMATCH', family: 'security-envelope', note: `${TWO_CODES}: security envelope payloadHash vs federation cid.` },
  { legacy: 'SECURITY_PAYLOAD_NOT_CANONICAL', port: 'PORT_NOT_CANONICAL', family: 'security-envelope', note: `${TWO_CODES}: equivalent of FEDERATION_ENVELOPE_NOT_CANONICALIZABLE.` },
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
