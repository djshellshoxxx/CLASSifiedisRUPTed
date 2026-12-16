//! Numeric limits and fixed lengths of the protocol, with their source in the canonical
//! TypeScript implementation. Paths are relative to the application repository root.
//!
//! All sizes are in bytes unless the name says otherwise; depths count container nesting
//! (the outermost array/object is depth 1, scalars do not count).

/// Maximum size of a canonical (JCS) envelope, including the `,"sig":"…"` member.
/// `packages/federation/src/protocol/signatures/envelope.ts` L28.
pub const MAX_PROTOCOL_ENVELOPE_BYTES: usize = 262_144;

/// Maximum container nesting depth of an envelope. `envelope.ts` L29.
pub const MAX_PROTOCOL_ENVELOPE_DEPTH: usize = 32;

/// Maximum canonical size of the `ext` member. `envelope.ts` L30.
pub const MAX_EXT_BYTES: usize = 4096;

/// Maximum number of entries in `ext.crit`. `envelope.ts` L31.
pub const MAX_CRIT_ITEMS: usize = 16;

/// Maximum size of *raw* (not yet canonicalized) envelope input: 4 × [`MAX_PROTOCOL_ENVELOPE_BYTES`].
/// `envelope.ts` L215 (byte input) and L232 (`maxRawBytes`).
pub const MAX_PROTOCOL_ENVELOPE_RAW_BYTES: usize = MAX_PROTOCOL_ENVELOPE_BYTES * 4;

/// Size of the JSON member `,"sig":"<86 base64url chars>"` appended after signing.
/// `envelope.ts` L368-369 (`signBytes.length + 95 > MAX_PROTOCOL_ENVELOPE_BYTES`).
pub const SIGNATURE_MEMBER_JSON_BYTES: usize = 95;

/// Default maximum container nesting for strict JSON parsing / canonicalization.
/// `packages/security/src/cryptography/primitives.ts` L10 (`DEFAULT_MAX_DEPTH`).
pub const DEFAULT_MAX_JSON_DEPTH: usize = 32;

/// Default raw-input cap of the strict JSON parser when no `maxBytes` is given (16 MiB).
/// `primitives.ts` L235. Measured in UTF-16 code units in TS, see `classrupted-codec`.
pub const DEFAULT_MAX_RAW_JSON_BYTES: usize = 16 * 1024 * 1024;

/// Default decoded-size cap for base64url / base64 decoding (16 MiB). `primitives.ts` L9.
pub const MAX_SECRET_BYTES: usize = 16 * 1024 * 1024;

/// Ed25519 public key length.
pub const ED25519_PUBLIC_KEY_LEN: usize = 32;
/// Ed25519 seed (private key) length.
pub const ED25519_SEED_LEN: usize = 32;
/// Ed25519 signature length (`R || S`).
pub const ED25519_SIGNATURE_LEN: usize = 64;
/// Length of an unpadded base64url Ed25519 signature (`ceil(64 * 4 / 3)`).
pub const ED25519_SIGNATURE_B64URL_LEN: usize = 86;

/// SHA-256 digest length.
pub const SHA256_LEN: usize = 32;
/// Length of an unpadded base64url SHA-256 digest.
pub const SHA256_B64URL_LEN: usize = 43;

/// Prefix of a content identifier: `sha256-<43 base64url chars>`. `envelope.ts` L35 (`CID_RE`).
pub const CID_PREFIX: &str = "sha256-";
/// Total length of a content identifier.
pub const CID_LEN: usize = 7 + SHA256_B64URL_LEN;

/// Prefix of an Ed25519 `did:key` identifier (multibase `z` = base58btc). `primitives.ts` L81.
pub const DID_KEY_PREFIX: &str = "did:key:z";
/// Unsigned-varint multicodec prefix for an Ed25519 public key (`0xed 0x01`). `primitives.ts` L75.
pub const ED25519_MULTICODEC_PREFIX: [u8; 2] = [0xed, 0x01];
/// Minimum length of the base58btc part of an Ed25519 `did:key`. `primitives.ts` L88 (`{46,48}`).
pub const DID_KEY_BASE58_MIN_LEN: usize = 46;
/// Maximum length of the base58btc part of an Ed25519 `did:key`. `primitives.ts` L88.
pub const DID_KEY_BASE58_MAX_LEN: usize = 48;

/// Tolerated clock distance for RFC 9421 request signatures. `http-sig.ts` L8.
pub const REQUEST_WINDOW_SEC: u64 = 300;
/// Replay-nonce retention for RFC 9421 request signatures. `http-sig.ts` L9.
pub const NONCE_TTL_SEC: u64 = 600;
/// Covered-component tag of relay requests. `http-sig.ts` L7.
pub const RELAY_REQUEST_TAG: &str = "classrup/relay-request/v1";
/// Maximum `Signature-Input` header length. `http-sig.ts` L303.
pub const MAX_SIGNATURE_INPUT_HEADER_BYTES: usize = 4096;
/// Maximum `Signature` header length. `http-sig.ts` L398.
pub const MAX_SIGNATURE_HEADER_BYTES: usize = 1024;

/// `format` string of the security envelope. `packages/security/src/cryptography/signatures/envelope.ts` L26.
pub const SECURITY_ENVELOPE_FORMAT: &str = "classrup.security.envelope/v1";
/// Maximum security-envelope payload. security `envelope.ts` L27.
pub const SECURITY_MAX_PAYLOAD_BYTES: usize = 65_536;
/// Maximum security-envelope wire size: payload + 16 KiB header allowance. security `envelope.ts` L564.
pub const SECURITY_MAX_WIRE_BYTES: usize = SECURITY_MAX_PAYLOAD_BYTES + 16_384;

/// The limits an envelope reader/writer enforces, as explicit parameters with protocol defaults.
///
/// Library functions that enforce limits take a `Limits` (or the relevant fields) rather than
/// reading the constants, so that every limit is injectable and testable.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Limits {
    /// Maximum canonical envelope size ([`MAX_PROTOCOL_ENVELOPE_BYTES`]).
    pub max_envelope_bytes: usize,
    /// Maximum raw input size before canonicalization ([`MAX_PROTOCOL_ENVELOPE_RAW_BYTES`]).
    pub max_raw_bytes: usize,
    /// Maximum container nesting ([`MAX_PROTOCOL_ENVELOPE_DEPTH`]).
    pub max_depth: usize,
    /// Maximum canonical `ext` size ([`MAX_EXT_BYTES`]).
    pub max_ext_bytes: usize,
    /// Maximum `ext.crit` entries ([`MAX_CRIT_ITEMS`]).
    pub max_crit_items: usize,
}

impl Limits {
    /// The protocol defaults.
    pub const PROTOCOL_DEFAULT: Limits = Limits {
        max_envelope_bytes: MAX_PROTOCOL_ENVELOPE_BYTES,
        max_raw_bytes: MAX_PROTOCOL_ENVELOPE_RAW_BYTES,
        max_depth: MAX_PROTOCOL_ENVELOPE_DEPTH,
        max_ext_bytes: MAX_EXT_BYTES,
        max_crit_items: MAX_CRIT_ITEMS,
    };
}

impl Default for Limits {
    fn default() -> Self {
        Self::PROTOCOL_DEFAULT
    }
}
