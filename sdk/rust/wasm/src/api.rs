//! Pure Rust implementation of the portable WASM binding surface.
//!
//! Zero `unsafe` code, zero panics, zero throws: every function catches all protocol and input
//! errors and returns a JSON-encoded `Result` envelope:
//! * `{"ok":true,"value":...}`
//! * `{"ok":false,"error":{"code":"...","reason":...,"message":"..."}}`

use classrupted_sdk::chain::{self, json as chain_json, ChainError};
use classrupted_sdk::codec::{
    base64url, canonicalize, parse_strict, parse_strict_bytes, BomPolicy, CanonOptions, CodecError,
    ParseOptions, Value,
};
use classrupted_sdk::crypto::ed25519::{self, Ed25519Signer, Ed25519Verifier};
use classrupted_sdk::crypto::{
    did_from_public_key, public_key_from_did, public_key_from_did_strict,
    sha256_base64url as sdk_sha256_base64url, CryptoError, PublicKey, SecretSeed, Sha256Hasher,
};
use classrupted_sdk::envelope::request::{
    self, KeyKind, KeyResolver, NonceStore, NonceStoreError, RelayBatch, RelayBatchError, Request,
    RequestError, RequestProfile, ResolveError, ResolvedKey, SignRequestOptions,
    VerifyRequestOptions,
};
use classrupted_sdk::envelope::{
    cid_of, sign_envelope as sdk_sign_envelope, verify_envelope as sdk_verify_envelope,
    CreatedAtCheck, CreatedAtStatus, Envelope, EnvelopeDraft, EnvelopeError, NotChecked,
    PayloadPresence, Profile, SignOptions, VerifiedEnvelope, VerifyOptions,
};
use classrupted_sdk::matching::cycle::{
    canonical_ring as sdk_canonical_ring, cycle_key as sdk_cycle_key,
    discover_cycles as sdk_discover_cycles, MatchEdge, MatchError, MatchLimits, MatchOptions,
    MatchResult, MonotonicClock,
};
use classrupted_sdk::matching::local::{
    match_local_candidates_value, LocalMatchError, UnicodeNfc, UNICODE_VERSION,
};
use classrupted_sdk::matching::ranking::wire as ranking_wire;
use classrupted_sdk::matching::ranking::{FairnessError, RankingError};
use classrupted_sdk::types::{ErrorCode, Limits};
use classrupted_sdk::PROTOCOL_VERSION;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

const SERIALIZE_FALLBACK: &str = r#"{"ok":false,"error":{"code":"INTERNAL","reason":"serialize_failed","message":"failed to encode response"}}"#;
const CODEC_REJECTED: &str = "CODEC_REJECTED";

#[derive(Serialize)]
struct OkEnvelope<T: Serialize> {
    ok: bool,
    value: T,
}

#[derive(Serialize)]
struct FieldIssueJson<'a> {
    path: &'a str,
    code: &'a str,
}

#[derive(Serialize)]
struct ErrBody<'a> {
    code: &'a str,
    reason: Option<&'a str>,
    message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    step: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    outcome: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    fields: Option<Vec<FieldIssueJson<'a>>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cap: Option<usize>,
}

#[derive(Serialize)]
struct ErrEnvelope<'a> {
    ok: bool,
    error: ErrBody<'a>,
}

fn to_json_safe<T: Serialize>(v: &T) -> String {
    serde_json::to_string(v).unwrap_or_else(|_| String::from(SERIALIZE_FALLBACK))
}

fn ok_json<T: Serialize>(value: T) -> String {
    to_json_safe(&OkEnvelope { ok: true, value })
}

fn err_simple(code: &str, reason: Option<&str>, message: impl Into<String>) -> String {
    to_json_safe(&ErrEnvelope {
        ok: false,
        error: ErrBody {
            code,
            reason,
            message: message.into(),
            step: None,
            outcome: None,
            fields: None,
            cap: None,
        },
    })
}

fn err_invalid_input(reason: &str, message: &str) -> String {
    err_simple(ErrorCode::ValidationFailed.as_str(), Some(reason), message)
}

fn err_codec(e: CodecError) -> String {
    err_simple(CODEC_REJECTED, Some(e.as_str()), e.to_string())
}

fn err_crypto(e: CryptoError) -> String {
    err_simple(e.error_code().as_str(), Some(e.as_str()), e.to_string())
}

fn err_envelope(e: &EnvelopeError) -> String {
    let fields: Vec<FieldIssueJson<'_>> = e
        .fields()
        .iter()
        .map(|f| FieldIssueJson {
            path: f.path,
            code: f.code.as_str(),
        })
        .collect();
    to_json_safe(&ErrEnvelope {
        ok: false,
        error: ErrBody {
            code: e.code().as_str(),
            reason: e.reason().map(|r| r.as_str()),
            message: e.to_string(),
            step: e.step().map(|s| s.as_str()),
            outcome: None,
            fields: (!fields.is_empty()).then_some(fields),
            cap: None,
        },
    })
}

fn err_request(e: &RequestError) -> String {
    to_json_safe(&ErrEnvelope {
        ok: false,
        error: ErrBody {
            code: e.code().as_str(),
            reason: e.reason().map(|r| r.as_str()),
            message: e.to_string(),
            step: None,
            outcome: Some(e.outcome().as_str()),
            fields: None,
            cap: None,
        },
    })
}

fn err_match(e: MatchError) -> String {
    err_simple(e.code(), e.ts_message(), e.to_string())
}

fn err_local_match(e: LocalMatchError) -> String {
    err_simple(e.code(), None, e.to_string())
}

fn err_ranking(e: RankingError) -> String {
    err_simple(e.code(), None, e.to_string())
}

fn err_fairness(e: FairnessError) -> String {
    err_simple(e.code(), None, e.to_string())
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len().saturating_mul(2));
    for &b in bytes {
        let hi = usize::from(b >> 4);
        let lo = usize::from(b & 0x0f);
        if let Some(&c) = HEX.get(hi) {
            out.push(char::from(c));
        }
        if let Some(&c) = HEX.get(lo) {
            out.push(char::from(c));
        }
    }
    out
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn hex_decode_opt(hex: &str) -> Option<Vec<u8>> {
    if (hex.len() & 1) != 0 {
        return None;
    }
    let mut out = Vec::with_capacity(hex.len() / 2);
    let mut it = hex.as_bytes().iter().copied();
    while let (Some(hi), Some(lo)) = (it.next(), it.next()) {
        out.push((hex_nibble(hi)? << 4) | hex_nibble(lo)?);
    }
    Some(out)
}

fn parse_optional_json<T: for<'de> Deserialize<'de> + Default>(raw: &str) -> Result<T, String> {
    if raw.trim().is_empty() {
        return Ok(T::default());
    }
    serde_json::from_str(raw)
        .map_err(|_| err_invalid_input("invalid_options_json", "invalid options JSON"))
}

fn parse_profile(profile: Option<&str>) -> Result<Profile, String> {
    match profile {
        None | Some("portable") => Ok(Profile::Portable),
        Some("compat") => Ok(Profile::Compat),
        Some(_) => Err(err_invalid_input(
            "invalid_profile",
            "profile must be \"portable\" or \"compat\"",
        )),
    }
}

// ------------------------------------------------------------------------------------------------
// SDK metadata
// ------------------------------------------------------------------------------------------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SdkInfoValue<'a> {
    protocol_version: u64,
    sdk_version: &'a str,
    implementation: &'a str,
    features: &'a [&'a str],
    unicode_version: String,
}

/// Returns SDK metadata (`protocolVersion`, `sdkVersion`, `implementation`, `features`).
pub fn sdk_info() -> String {
    const FEATURES: &[&str] = &["ed25519", "matching", "parser-api", "nfc"];
    let (maj, min, patch) = UNICODE_VERSION;
    ok_json(SdkInfoValue {
        protocol_version: PROTOCOL_VERSION,
        sdk_version: env!("CARGO_PKG_VERSION"),
        implementation: "classrupted-rust-wasm",
        features: FEATURES,
        unicode_version: format!("{maj}.{min}.{patch}"),
    })
}

// ------------------------------------------------------------------------------------------------
// Codec: RFC 8785 JCS, strict JSON parse, base64url
// ------------------------------------------------------------------------------------------------

#[derive(Serialize)]
struct CanonicalJsonValue {
    canonical: String,
}

/// Strictly parses UTF-8 JSON and returns its RFC 8785 canonical JSON form.
pub fn canonicalize_json(raw_utf8: &[u8]) -> String {
    let value = match parse_strict_bytes(raw_utf8, &ParseOptions::default()) {
        Ok(v) => v,
        Err(e) => return err_codec(e),
    };
    match canonicalize(&value, &CanonOptions::default()) {
        Ok(canonical) => ok_json(CanonicalJsonValue { canonical }),
        Err(e) => err_codec(e),
    }
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ParseJsonOptions {
    max_bytes: Option<usize>,
    max_depth: Option<usize>,
    max_raw_bytes: Option<usize>,
    reject_floats: Option<bool>,
    bom: Option<String>,
}

/// Strictly parses UTF-8 JSON with configurable options and returns its canonical JSON form.
pub fn parse_strict_json(raw_utf8: &[u8], options_json: &str) -> String {
    let parsed: ParseJsonOptions = match parse_optional_json(options_json) {
        Ok(o) => o,
        Err(e) => return e,
    };
    let mut opts = ParseOptions::default();
    if let Some(v) = parsed.max_bytes {
        opts.max_bytes = Some(v);
    }
    if let Some(v) = parsed.max_depth {
        opts.max_depth = v;
    }
    if let Some(v) = parsed.max_raw_bytes {
        opts.max_raw_bytes = Some(v);
    }
    if let Some(v) = parsed.reject_floats {
        opts.reject_floats = v;
    }
    match parsed.bom.as_deref() {
        None | Some("reject") => opts.bom = BomPolicy::Reject,
        Some("strip") => opts.bom = BomPolicy::Strip,
        Some(_) => {
            return err_invalid_input("invalid_bom_policy", "bom must be \"reject\" or \"strip\"");
        }
    }

    let value = match parse_strict_bytes(raw_utf8, &opts) {
        Ok(v) => v,
        Err(e) => return err_codec(e),
    };
    let canon_opts = CanonOptions {
        max_bytes: opts.max_bytes,
        max_depth: opts.max_depth,
        reject_floats: opts.reject_floats,
    };
    match canonicalize(&value, &canon_opts) {
        Ok(canonical) => ok_json(CanonicalJsonValue { canonical }),
        Err(e) => err_codec(e),
    }
}

/// Computes `base64url(SHA-256(bytes))` without padding.
pub fn sha256_base64url(bytes: &[u8]) -> String {
    ok_json(sdk_sha256_base64url(bytes))
}

/// Encodes bytes as unpadded canonical base64url.
pub fn base64url_encode(bytes: &[u8]) -> String {
    ok_json(base64url::encode(bytes))
}

#[derive(Serialize)]
struct DecodedBytesValue {
    bytes: Vec<u8>,
    length: usize,
    hex: String,
}

/// Decodes unpadded canonical base64url within `max_bytes`.
pub fn base64url_decode(text: &str, max_bytes: u32) -> String {
    match base64url::decode(text, max_bytes as usize) {
        Ok(bytes) => {
            let length = bytes.len();
            let hex = hex_encode(&bytes);
            ok_json(DecodedBytesValue { bytes, length, hex })
        }
        Err(e) => err_codec(e),
    }
}

// ------------------------------------------------------------------------------------------------
// Crypto: did:key & strict Ed25519
// ------------------------------------------------------------------------------------------------

#[derive(Serialize)]
struct DidValue {
    did: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PublicKeyValue {
    public_key: Vec<u8>,
    public_key_hex: String,
    public_key_base64url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    did: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SignatureValue {
    signature: Vec<u8>,
    signature_hex: String,
    signature_base64url: String,
}

#[derive(Serialize)]
struct ValidValue {
    valid: bool,
}

/// Encodes a 32-byte Ed25519 public key into a `did:key:z...` string.
pub fn did_key_encode(public_key: &[u8]) -> String {
    match PublicKey::from_slice(public_key) {
        Ok(pk) => ok_json(DidValue {
            did: did_from_public_key(&pk),
        }),
        Err(e) => err_crypto(e),
    }
}

/// Decodes a canonical Ed25519 `did:key:z...` string into its 32-byte public key.
pub fn did_key_decode(did: &str) -> String {
    match public_key_from_did(did) {
        Ok(pk) => {
            let bytes = pk.as_bytes();
            ok_json(PublicKeyValue {
                public_key: bytes.to_vec(),
                public_key_hex: hex_encode(bytes),
                public_key_base64url: base64url::encode(bytes),
                did: None,
            })
        }
        Err(e) => err_crypto(e),
    }
}

/// Strictly decodes an Ed25519 `did:key:z...` string, rejecting non-canonical, off-curve,
/// small-order, and non-torsion-free public keys (N1 / IR-010).
pub fn did_key_decode_strict(did: &str) -> String {
    match public_key_from_did_strict(did) {
        Ok(pk) => {
            let bytes = pk.as_bytes();
            ok_json(PublicKeyValue {
                public_key: bytes.to_vec(),
                public_key_hex: hex_encode(bytes),
                public_key_base64url: base64url::encode(bytes),
                did: None,
            })
        }
        Err(e) => err_crypto(e),
    }
}

/// Derives the Ed25519 public key and `did:key` from a 32-byte seed.
pub fn ed25519_public_key(seed: &[u8]) -> String {
    let secret = match SecretSeed::from_slice(seed) {
        Ok(s) => s,
        Err(e) => return err_crypto(e),
    };
    let pk = ed25519::public_key_from_seed(&secret);
    let bytes = pk.as_bytes();
    ok_json(PublicKeyValue {
        public_key: bytes.to_vec(),
        public_key_hex: hex_encode(bytes),
        public_key_base64url: base64url::encode(bytes),
        did: Some(did_from_public_key(&pk)),
    })
}

/// Signs `message` deterministically with an Ed25519 32-byte seed (RFC 8032).
pub fn ed25519_sign(seed: &[u8], message: &[u8]) -> String {
    let secret = match SecretSeed::from_slice(seed) {
        Ok(s) => s,
        Err(e) => return err_crypto(e),
    };
    let sig = ed25519::sign(&secret, message);
    let bytes = sig.as_bytes();
    ok_json(SignatureValue {
        signature: bytes.to_vec(),
        signature_hex: hex_encode(bytes),
        signature_base64url: base64url::encode(bytes),
    })
}

/// Performs strict Ed25519 verification (rejects small-order/non-torsion-free keys and malleable S).
pub fn ed25519_verify_strict(public_key: &[u8], message: &[u8], signature: &[u8]) -> String {
    match ed25519::verify_strict(signature, message, public_key) {
        Ok(()) => ok_json(ValidValue { valid: true }),
        Err(e) => err_crypto(e),
    }
}

// ------------------------------------------------------------------------------------------------
// Envelopes: CID, sign, verify bytes/text
// ------------------------------------------------------------------------------------------------

#[derive(Serialize)]
struct CidValue {
    cid: String,
}

/// Computes the canonical content id (`sha256-...`) of an envelope JSON object.
pub fn cid_of_envelope(envelope_json: &str) -> String {
    let limits = Limits::PROTOCOL_DEFAULT;
    let parsed = match parse_strict(envelope_json, &ParseOptions::from_limits(&limits)) {
        Ok(v) => v,
        Err(e) => return err_codec(e),
    };
    let Value::Object(obj) = parsed else {
        return err_simple(
            ErrorCode::FederationEnvelopeNotCanonicalizable.as_str(),
            Some("not_an_object"),
            "envelope JSON must be an object",
        );
    };
    match cid_of(&Envelope::from_object(obj), &limits) {
        Ok(cid) => ok_json(CidValue { cid }),
        Err(e) => err_envelope(&e),
    }
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct SignEnvelopeOptionsJson {
    profile: Option<String>,
    signer_key: Option<String>,
    #[serde(default)]
    strict_did_keys: bool,
}

#[derive(Serialize)]
struct SignedEnvelopeValue {
    canonical: String,
    cid: String,
    sig: String,
}

fn exact_u64(v: &Value) -> Option<u64> {
    let n = v.as_f64()?;
    if !n.is_finite() || n < 0.0 || n.fract() != 0.0 || n >= 18_446_744_073_709_551_616.0 {
        return None;
    }
    Some(n as u64)
}

/// Builds and signs a protocol envelope from a JSON draft, 32-byte seed, and options JSON.
pub fn sign_envelope(draft_json: &str, seed: &[u8], options_json: &str) -> String {
    let opts_in: SignEnvelopeOptionsJson = match parse_optional_json(options_json) {
        Ok(o) => o,
        Err(e) => return e,
    };
    let profile = match parse_profile(opts_in.profile.as_deref()) {
        Ok(p) => p,
        Err(e) => return e,
    };
    let secret = match SecretSeed::from_slice(seed) {
        Ok(s) => s,
        Err(e) => return err_crypto(e),
    };
    let signer = Ed25519Signer::from_seed(&secret);
    let limits = Limits::PROTOCOL_DEFAULT;

    let parsed = match parse_strict(draft_json, &ParseOptions::from_limits(&limits)) {
        Ok(v) => v,
        Err(e) => return err_codec(e),
    };
    let Value::Object(obj) = parsed else {
        return err_invalid_input("invalid_draft", "envelope draft must be a JSON object");
    };
    const ALLOWED_DRAFT_KEYS: &[&str] = &[
        "type",
        "author",
        "createdAt",
        "seq",
        "prev",
        "payload",
        "ext",
    ];
    if !obj.keys().all(|k| ALLOWED_DRAFT_KEYS.contains(&k)) {
        return err_invalid_input("unknown_draft_field", "envelope draft has an unknown field");
    }

    let Some(kind) = obj.get("type").and_then(Value::as_str) else {
        return err_invalid_input("missing_type", "draft.type must be a string");
    };
    let Some(author) = obj.get("author").and_then(Value::as_str) else {
        return err_invalid_input("missing_author", "draft.author must be a string");
    };
    let Some(created_at) = obj.get("createdAt").and_then(Value::as_str) else {
        return err_invalid_input("missing_created_at", "draft.createdAt must be a string");
    };
    let Some(seq) = obj.get("seq").and_then(exact_u64) else {
        return err_invalid_input("invalid_seq", "draft.seq must be a non-negative integer");
    };
    let Some(payload) = obj.get("payload").cloned() else {
        return err_invalid_input("missing_payload", "draft.payload is required");
    };

    let mut draft = EnvelopeDraft::new(kind, author, created_at, seq, payload);
    if let Some(prev_val) = obj.get("prev") {
        match prev_val {
            Value::Null => {}
            Value::String(s) => draft = draft.prev(s.clone()),
            _ => return err_invalid_input("invalid_prev", "draft.prev must be a string or null"),
        }
    }
    if let Some(ext_val) = obj.get("ext") {
        match ext_val {
            Value::Object(ext_obj) => draft = draft.ext(ext_obj.clone()),
            _ => return err_invalid_input("invalid_ext", "draft.ext must be an object"),
        }
    }

    let sign_opts = SignOptions::new()
        .profile(profile)
        .strict_did_keys(opts_in.strict_did_keys);
    let env = match sdk_sign_envelope(&draft, &signer, opts_in.signer_key.as_deref(), &sign_opts) {
        Ok(e) => e,
        Err(e) => return err_envelope(&e),
    };
    let canonical = match env.to_canonical_json(&sign_opts.limits) {
        Ok(c) => c,
        Err(e) => return err_envelope(&e),
    };
    let cid = env.cid().map(String::from).unwrap_or_default();
    let sig = env.sig().map(String::from).unwrap_or_default();
    ok_json(SignedEnvelopeValue {
        canonical,
        cid,
        sig,
    })
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct VerifyEnvelopeOptionsJson {
    #[serde(default)]
    now_ms: i64,
    profile: Option<String>,
    #[serde(default)]
    understood_ext: Vec<String>,
    max_skew_ms: Option<u64>,
    #[serde(default)]
    strict_did_keys: bool,
    #[serde(default)]
    reject_reserved_proto: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct VerifiedEnvelopeValue {
    cid: String,
    author: String,
    signer_key: String,
    payload: &'static str,
    created_at_ms: i64,
    created_at_status: &'static str,
    skew_delta_ms: Option<i64>,
    not_checked: Vec<&'static str>,
    canonical: String,
}

struct ParsedVerifyOptions {
    opts: VerifyOptions,
    reject_reserved_proto: bool,
}

fn build_verify_options(options_json: &str) -> Result<ParsedVerifyOptions, String> {
    let opts_in: VerifyEnvelopeOptionsJson = parse_optional_json(options_json)?;
    let profile = parse_profile(opts_in.profile.as_deref())?;
    let mut opts = VerifyOptions::new(opts_in.now_ms)
        .profile(profile)
        .understood_ext(opts_in.understood_ext)
        .strict_did_keys(opts_in.strict_did_keys);
    if let Some(max_skew_ms) = opts_in.max_skew_ms {
        opts = opts.created_at_check(CreatedAtCheck::ReportSkew { max_skew_ms });
    }
    Ok(ParsedVerifyOptions {
        opts,
        reject_reserved_proto: opts_in.reject_reserved_proto,
    })
}

fn verified_to_json(v: VerifiedEnvelope, canonical: String) -> String {
    let payload = match v.payload {
        PayloadPresence::Present => "present",
        PayloadPresence::Absent => "absent",
        _ => "unknown",
    };
    let (created_at_status, skew_delta_ms) = match v.created_at {
        CreatedAtStatus::NotChecked => ("not_checked", None),
        CreatedAtStatus::WithinSkew => ("within_skew", None),
        CreatedAtStatus::Skewed { delta_ms } => ("skewed", Some(delta_ms)),
        _ => ("unknown", None),
    };
    let not_checked = v
        .not_checked()
        .iter()
        .map(|nc| match nc {
            NotChecked::ChainPosition => "chain_position",
            NotChecked::Dedup => "dedup",
            NotChecked::Delegation => "delegation",
            NotChecked::Revocation => "revocation",
            _ => "other",
        })
        .collect();
    ok_json(VerifiedEnvelopeValue {
        cid: v.cid,
        author: v.author,
        signer_key: v.signer_key,
        payload,
        created_at_ms: v.created_at_ms,
        created_at_status,
        skew_delta_ms,
        not_checked,
        canonical,
    })
}

fn err_reserved_proto() -> String {
    to_json_safe(&ErrEnvelope {
        ok: false,
        error: ErrBody {
            code: ErrorCode::FederationEnvelopeNotCanonicalizable.as_str(),
            reason: Some("reserved_member"),
            message: String::from(
                "FEDERATION_ENVELOPE_NOT_CANONICALIZABLE at vs03_reserved_member (reserved_member) [__proto__]",
            ),
            step: Some("vs03_reserved_member"),
            outcome: None,
            fields: None,
            cap: None,
        },
    })
}

fn verify_parsed_envelope(env: &Envelope, parsed: &ParsedVerifyOptions) -> String {
    if parsed.reject_reserved_proto && env.as_object().contains_key("__proto__") {
        return err_reserved_proto();
    }
    let verified = match sdk_verify_envelope(env, &parsed.opts, &Ed25519Verifier) {
        Ok(v) => v,
        Err(e) => return err_envelope(&e),
    };
    let canonical = match env.to_canonical_json(&parsed.opts.limits) {
        Ok(c) => c,
        Err(e) => return err_envelope(&e),
    };
    verified_to_json(verified, canonical)
}

/// Verifies a serialized protocol envelope from raw bytes (VS01..VS12).
pub fn verify_envelope_bytes(raw_bytes: &[u8], options_json: &str) -> String {
    let parsed = match build_verify_options(options_json) {
        Ok(o) => o,
        Err(e) => return e,
    };
    let env = match Envelope::parse_bytes(raw_bytes, &parsed.opts) {
        Ok(e) => e,
        Err(e) => return err_envelope(&e),
    };
    verify_parsed_envelope(&env, &parsed)
}

/// Verifies a serialized protocol envelope from UTF-8 text (VS01..VS12).
pub fn verify_envelope_text(raw_text: &str, options_json: &str) -> String {
    let parsed = match build_verify_options(options_json) {
        Ok(o) => o,
        Err(e) => return e,
    };
    let env = match Envelope::parse_text(raw_text, &parsed.opts) {
        Ok(e) => e,
        Err(e) => return err_envelope(&e),
    };
    verify_parsed_envelope(&env, &parsed)
}

// ------------------------------------------------------------------------------------------------
// RFC 9421 / RFC 9530 HTTP Request Signatures & Content-Digest
// ------------------------------------------------------------------------------------------------

#[derive(Serialize)]
struct ContentDigestValue {
    header: String,
}

/// Computes the RFC 9530 `Content-Digest` (`sha-256=:...:`) header for `body`.
pub fn compute_content_digest(body: &[u8]) -> String {
    ok_json(ContentDigestValue {
        header: request::compute_content_digest(body),
    })
}

/// Verifies an RFC 9530 `Content-Digest` header against `body`.
pub fn verify_content_digest(header: &str, body: &[u8]) -> String {
    ok_json(ValidValue {
        valid: request::verify_content_digest(header, body),
    })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct SignRequestInputJson {
    method: String,
    target_uri: String,
    #[serde(default)]
    headers: Vec<(String, String)>,
    body: Option<Vec<u8>>,
    body_utf8: Option<String>,
    body_base64url: Option<String>,
    keyid: String,
    nonce: String,
    now_ms: i64,
    profile: Option<String>,
    expires_in_sec: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SignedRequestValue {
    signature_input: String,
    signature: String,
    content_digest: String,
}

/// Signs an HTTP request according to RFC 9421 (CR-PROTO-0008).
pub fn sign_request(input_json: &str, seed: &[u8]) -> String {
    let secret = match SecretSeed::from_slice(seed) {
        Ok(s) => s,
        Err(e) => return err_crypto(e),
    };
    let signer = Ed25519Signer::from_seed(&secret);
    let input: SignRequestInputJson = match serde_json::from_str(input_json) {
        Ok(i) => i,
        Err(_) => return err_invalid_input("invalid_request_input", "invalid sign_request JSON"),
    };

    let body_sources = usize::from(input.body.is_some())
        + usize::from(input.body_utf8.is_some())
        + usize::from(input.body_base64url.is_some());
    if body_sources > 1 {
        return err_invalid_input(
            "ambiguous_body",
            "provide at most one of body, bodyUtf8, or bodyBase64url",
        );
    }
    let body_bytes: Vec<u8> = if let Some(b) = input.body {
        b
    } else if let Some(s) = input.body_utf8 {
        s.into_bytes()
    } else if let Some(b64) = input.body_base64url {
        match base64url::decode(&b64, Limits::PROTOCOL_DEFAULT.max_raw_bytes) {
            Ok(b) => b,
            Err(e) => return err_codec(e),
        }
    } else {
        Vec::new()
    };

    let mut opts = SignRequestOptions::new();
    match input.profile.as_deref() {
        None | Some("device") => opts = opts.profile(RequestProfile::Device),
        Some("relay") => opts = opts.profile(RequestProfile::Relay),
        Some(_) => {
            return err_invalid_input(
                "invalid_request_profile",
                "profile must be \"device\" or \"relay\"",
            );
        }
    }
    if let Some(sec) = input.expires_in_sec {
        opts = opts.expires_in_sec(sec);
    }

    let header_refs: Vec<(&str, &str)> = input
        .headers
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    let req = Request::new(&input.method, &input.target_uri)
        .headers(&header_refs)
        .body(&body_bytes);

    match request::sign_request(
        &req,
        &signer,
        &input.keyid,
        &input.nonce,
        input.now_ms,
        &opts,
    ) {
        Ok(h) => ok_json(SignedRequestValue {
            signature_input: h.signature_input,
            signature: h.signature,
            content_digest: h.content_digest,
        }),
        Err(e) => err_request(&e),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RelayBatchInputJson {
    target_uri: String,
    keyid: String,
    batch_id: String,
    now_ms: i64,
    expires_in_sec: Option<u64>,
    envelopes: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SignedRelayBatchValue {
    body: String,
    signature_input: String,
    signature: String,
    content_digest: String,
}

/// Builds and signs a relay inbox batch (`{targetUri, keyid, batchId, nowMs, expiresInSec?,
/// envelopes: [wire JSON text]}`) with the relay profile and `nonce = batchId`.
pub fn build_relay_batch(input_json: &str, seed: &[u8]) -> String {
    let secret = match SecretSeed::from_slice(seed) {
        Ok(s) => s,
        Err(e) => return err_crypto(e),
    };
    let signer = Ed25519Signer::from_seed(&secret);
    let input: RelayBatchInputJson = match serde_json::from_str(input_json) {
        Ok(i) => i,
        Err(_) => {
            return err_invalid_input("invalid_batch_input", "invalid build_relay_batch JSON")
        }
    };
    let envelopes: Vec<&str> = input.envelopes.iter().map(String::as_str).collect();
    let mut batch = RelayBatch::new(&input.target_uri, &input.batch_id, &envelopes);
    if let Some(sec) = input.expires_in_sec {
        batch = batch.expires_in_sec(sec);
    }
    match request::sign_relay_batch(&batch, &signer, &input.keyid, input.now_ms) {
        Ok(signed) => ok_json(SignedRelayBatchValue {
            body: signed.body,
            signature_input: signed.headers.signature_input,
            signature: signed.headers.signature,
            content_digest: signed.headers.content_digest,
        }),
        Err(RelayBatchError::Envelope { error, .. }) => err_envelope(&error),
        Err(RelayBatchError::Signing(e)) => err_request(&e),
        Err(e) => err_simple(e.code().as_str(), e.reason(), e.to_string()),
    }
}

// ------------------------------------------------------------------------------------------------
// Matching: Cycle discovery (CR-PROTO-0004) & Local matcher (CR-PROTO-0005)
// ------------------------------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct EdgeInputJson {
    giver_id: String,
    receiver_id: String,
    inventory_item_id: String,
    listing_cid: String,
    want_cid: String,
    receiver_offering_listing_cid: Option<String>,
    value_minor: String,
    currency: String,
    distance_bucket: i64,
    want_created_at: i64,
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct CycleOptionsInputJson {
    local_principal: Option<String>,
    lmax: Option<i64>,
    expansion_budget: Option<i64>,
    time_budget_ms: Option<i64>,
    max_suggestions: Option<i64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ClockInputJson {
    kind: String,
    #[serde(default)]
    step: f64,
    #[serde(default)]
    values: Vec<f64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct DiscoverCyclesInputJson {
    now: i64,
    edges: Vec<EdgeInputJson>,
    #[serde(default)]
    options: CycleOptionsInputJson,
    clock: Option<ClockInputJson>,
}

struct ScriptClock {
    kind: String,
    step: f64,
    values: Vec<f64>,
    calls: usize,
}

impl ScriptClock {
    fn from_opt(input: Option<ClockInputJson>) -> Result<Self, String> {
        let Some(c) = input else {
            return Ok(Self {
                kind: String::from("zero"),
                step: 0.0,
                values: Vec::new(),
                calls: 0,
            });
        };
        if !matches!(
            c.kind.as_str(),
            "zero" | "tick" | "list" | "nan" | "infinity"
        ) {
            return Err(err_invalid_input(
                "invalid_clock_kind",
                "clock.kind must be zero, tick, list, nan, or infinity",
            ));
        }
        if c.kind == "list" && c.values.is_empty() {
            return Err(err_invalid_input(
                "empty_clock_list",
                "clock.values must be non-empty when kind is \"list\"",
            ));
        }
        Ok(Self {
            kind: c.kind,
            step: c.step,
            values: c.values,
            calls: 0,
        })
    }
}

impl MonotonicClock for ScriptClock {
    fn now_ms(&mut self) -> f64 {
        let i = self.calls;
        self.calls = self.calls.saturating_add(1);
        match self.kind.as_str() {
            "tick" => self.step * (i as f64),
            "list" => self
                .values
                .get(i)
                .or_else(|| self.values.last())
                .copied()
                .unwrap_or(0.0),
            "nan" => f64::NAN,
            "infinity" => f64::INFINITY,
            _ => 0.0,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct EdgeOutputJson<'a> {
    giver_id: &'a str,
    receiver_id: &'a str,
    inventory_item_id: &'a str,
    listing_cid: &'a str,
    want_cid: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    receiver_offering_listing_cid: Option<&'a str>,
    value_minor: &'a str,
    currency: &'a str,
    distance_bucket: i64,
    want_created_at: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ScoreOutputJson {
    participants: u32,
    imbalance_permille: u32,
    max_distance_bucket: u32,
    oldest_want_age_days: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CycleSuggestionOutputJson<'a> {
    cycle_key: &'a str,
    legs: Vec<EdgeOutputJson<'a>>,
    score: ScoreOutputJson,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MatchStatsOutputJson {
    nodes: u32,
    edges: u32,
    expansions: u32,
    duration_ms: serde_json::Value,
    cycles_found: u32,
    truncated: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MatchResultOutputJson<'a> {
    suggestions: Vec<CycleSuggestionOutputJson<'a>>,
    input_hash: &'a str,
    stats: MatchStatsOutputJson,
}

fn match_result_to_json(r: &MatchResult) -> String {
    let suggestions = r
        .suggestions
        .iter()
        .map(|s| CycleSuggestionOutputJson {
            cycle_key: &s.cycle_key,
            legs: s
                .legs
                .iter()
                .map(|e| EdgeOutputJson {
                    giver_id: &e.giver_id,
                    receiver_id: &e.receiver_id,
                    inventory_item_id: &e.inventory_item_id,
                    listing_cid: &e.listing_cid,
                    want_cid: &e.want_cid,
                    receiver_offering_listing_cid: e.receiver_offering_listing_cid.as_deref(),
                    value_minor: &e.value_minor,
                    currency: &e.currency,
                    distance_bucket: e.distance_bucket,
                    want_created_at: e.want_created_at,
                })
                .collect(),
            score: ScoreOutputJson {
                participants: s.score.participants,
                imbalance_permille: s.score.imbalance_permille,
                max_distance_bucket: s.score.max_distance_bucket,
                oldest_want_age_days: s.score.oldest_want_age_days,
            },
        })
        .collect();
    let duration_ms = if r.stats.duration_ms.is_finite()
        && r.stats.duration_ms.fract() == 0.0
        && (-9_007_199_254_740_991.0..=9_007_199_254_740_991.0).contains(&r.stats.duration_ms)
    {
        serde_json::json!(r.stats.duration_ms as i64)
    } else if r.stats.duration_ms.is_finite() {
        serde_json::json!(r.stats.duration_ms)
    } else {
        serde_json::Value::Null
    };
    ok_json(MatchResultOutputJson {
        suggestions,
        input_hash: &r.input_hash,
        stats: MatchStatsOutputJson {
            nodes: r.stats.nodes,
            edges: r.stats.edges,
            expansions: r.stats.expansions,
            duration_ms,
            cycles_found: r.stats.cycles_found,
            truncated: r.stats.truncated.as_str(),
        },
    })
}

/// Runs bounded elementary cycle discovery (CR-PROTO-0004).
pub fn discover_cycles(input_json: &str) -> String {
    let input: DiscoverCyclesInputJson = match serde_json::from_str(input_json) {
        Ok(i) => i,
        Err(_) => return err_invalid_input("invalid_cycles_input", "invalid discover_cycles JSON"),
    };
    let mut clock = match ScriptClock::from_opt(input.clock) {
        Ok(c) => c,
        Err(e) => return e,
    };
    let edges: Vec<MatchEdge> = input
        .edges
        .into_iter()
        .map(|e| MatchEdge {
            giver_id: e.giver_id,
            receiver_id: e.receiver_id,
            inventory_item_id: e.inventory_item_id,
            listing_cid: e.listing_cid,
            want_cid: e.want_cid,
            receiver_offering_listing_cid: e.receiver_offering_listing_cid,
            value_minor: e.value_minor,
            currency: e.currency,
            distance_bucket: e.distance_bucket,
            want_created_at: e.want_created_at,
        })
        .collect();
    let options = MatchOptions {
        now: input.now,
        local_principal: input.options.local_principal.as_deref(),
        lmax: input.options.lmax,
        expansion_budget: input.options.expansion_budget,
        time_budget_ms: input.options.time_budget_ms,
        max_suggestions: input.options.max_suggestions,
    };
    match sdk_discover_cycles(&edges, &options, &MatchLimits::PROTOCOL_DEFAULT, &mut clock) {
        Ok(res) => match_result_to_json(&res),
        Err(e) => err_match(e),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LocalMatchSuggestionJson {
    owner_id: String,
    listing_id: String,
    revision: u64,
    cid: String,
}

/// Runs BlindMatch local candidate filtering (CR-PROTO-0005).
pub fn match_local_candidates(input_json: &str) -> String {
    let parsed = match parse_strict(input_json, &ParseOptions::default()) {
        Ok(v) => v,
        Err(e) => return err_codec(e),
    };
    let Value::Object(obj) = parsed else {
        return err_invalid_input(
            "invalid_local_match_input",
            "match_local_candidates input must be a JSON object",
        );
    };
    const ALLOWED_KEYS: &[&str] = &["criteria", "candidates", "options", "cancelled"];
    if !obj.keys().all(|k| ALLOWED_KEYS.contains(&k)) {
        return err_invalid_input(
            "unknown_local_match_field",
            "match_local_candidates input has an unknown field",
        );
    }
    let Some(criteria) = obj.get("criteria") else {
        return err_invalid_input("missing_criteria", "criteria is required");
    };
    let Some(candidates) = obj.get("candidates") else {
        return err_invalid_input("missing_candidates", "candidates is required");
    };
    let Some(options) = obj.get("options") else {
        return err_invalid_input("missing_options", "options is required");
    };
    let cancelled = match obj.get("cancelled") {
        None => false,
        Some(v) => match v.as_bool() {
            Some(b) => b,
            None => return err_invalid_input("invalid_cancelled", "cancelled must be a boolean"),
        },
    };

    match match_local_candidates_value(criteria, candidates, options, &cancelled, &UnicodeNfc) {
        Ok(suggestions) => {
            let items: Vec<LocalMatchSuggestionJson> = suggestions
                .into_iter()
                .map(|s| LocalMatchSuggestionJson {
                    owner_id: s.owner_id,
                    listing_id: s.listing_id,
                    revision: s.revision,
                    cid: s.cid,
                })
                .collect();
            ok_json(items)
        }
        Err(e) => err_local_match(e),
    }
}

// ------------------------------------------------------------------------------------------------
// Chain, dedup and record rules (CR-PROTO-0003 CRP-ENV-070..073)
// ------------------------------------------------------------------------------------------------

fn err_chain(e: &ChainError) -> String {
    let (reason, cap, fields) = match e {
        ChainError::Envelope(inner) => return err_envelope(inner),
        ChainError::Invalid(issues) => (
            None,
            None,
            Some(
                issues
                    .iter()
                    .map(|f| FieldIssueJson {
                        path: f.path,
                        code: f.code,
                    })
                    .collect(),
            ),
        ),
        ChainError::BufferFull { reason, cap } => (Some(reason.as_str()), Some(*cap), None),
        _ => (None, None, None),
    };
    to_json_safe(&ErrEnvelope {
        ok: false,
        error: ErrBody {
            code: e.code(),
            reason,
            message: e.to_string(),
            step: None,
            outcome: None,
            fields,
            cap,
        },
    })
}

fn chain_result(result: Result<Value, ChainError>) -> String {
    match result {
        Ok(v) => match canonicalize(&v, &CanonOptions::default()) {
            Ok(value) => format!(r#"{{"ok":true,"value":{value}}}"#),
            Err(e) => err_codec(e),
        },
        Err(e) => err_chain(&e),
    }
}

fn chain_call(input_json: &str, f: fn(&Value) -> Result<Value, ChainError>) -> String {
    match parse_strict(input_json, &ParseOptions::default()) {
        Ok(input) => chain_result(f(&input)),
        Err(e) => err_codec(e),
    }
}

/// Verifies `envelope_text` (VS01..VS12) and places it in its chain (`{view, source, nowMs}`).
pub fn chain_decide(envelope_text: &str, input_json: &str, options_json: &str) -> String {
    let parsed = match build_verify_options(options_json) {
        Ok(o) => o,
        Err(e) => return e,
    };
    let input = match parse_strict(input_json, &ParseOptions::default()) {
        Ok(v) => v,
        Err(e) => return err_codec(e),
    };
    let env = match Envelope::parse_text(envelope_text, &parsed.opts) {
        Ok(e) => e,
        Err(e) => return err_envelope(&e),
    };
    if parsed.reject_reserved_proto && env.as_object().contains_key("__proto__") {
        return err_reserved_proto();
    }
    chain_result(
        chain::verify_chain_envelope(&env, &parsed.opts, &Ed25519Verifier)
            .and_then(|(link, _)| chain_json::decide_value(&link, &input)),
    )
}

/// Releases the buffered rows of one chain that follow its head (`{head, bufferedEntries}`).
pub fn chain_drain(input_json: &str) -> String {
    chain_call(input_json, chain_json::drain_value)
}

/// Releases buffered rows whose window passed, with `chainGap`.
pub fn chain_expired(input_json: &str) -> String {
    chain_call(input_json, chain_json::expired_value)
}

/// Audits the stored envelopes of one chain (`{links}`).
pub fn chain_verify(input_json: &str) -> String {
    chain_call(input_json, chain_json::verify_chain_value)
}

/// Effect of a verified tombstone or relay removal.
pub fn tombstone_effect(input_json: &str) -> String {
    chain_call(input_json, chain_json::tombstone_value)
}

/// Checks `createdAt` against the clock and the type's `maxAge`.
pub fn check_record_time(input_json: &str) -> String {
    chain_call(input_json, chain_json::record_time_value)
}

/// Whether one version of a record supersedes another.
pub fn record_supersedes(input_json: &str) -> String {
    chain_call(input_json, chain_json::supersedes_value)
}

// ------------------------------------------------------------------------------------------------
// RFC 9421 Signature Base & Stateless Request Verification (CR-PROTO-0008 / CC-5)
// ------------------------------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct BuildSignatureBaseInputJson {
    method: String,
    target_uri: String,
    #[serde(default)]
    headers: Vec<(String, String)>,
    covered: Vec<String>,
    params_tail: String,
}

#[derive(Serialize)]
struct SignatureBaseValue {
    base: String,
}

/// Builds the RFC 9421 signature base string for a request (CR-PROTO-0008).
pub fn build_signature_base(input_json: &str) -> String {
    let input: BuildSignatureBaseInputJson = match serde_json::from_str(input_json) {
        Ok(i) => i,
        Err(_) => {
            return err_invalid_input(
                "invalid_signature_base_input",
                "invalid build_signature_base JSON",
            );
        }
    };
    let header_refs: Vec<(&str, &str)> = input
        .headers
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    let covered_refs: Vec<&str> = input.covered.iter().map(String::as_str).collect();
    let req = Request::new(&input.method, &input.target_uri).headers(&header_refs);
    match request::build_signature_base(&req, &covered_refs, &input.params_tail) {
        Ok(base) => ok_json(SignatureBaseValue { base }),
        Err(e) => err_request(&e),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct KeyEntryInputJson {
    public_key_hex: String,
    kind: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct SeenNonceInputJson {
    keyid: String,
    nonce: String,
    expires_at_ms: i64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct VerifyRequestInputJson {
    method: String,
    target_uri: String,
    #[serde(default)]
    headers: Vec<(String, String)>,
    body: Option<Vec<u8>>,
    body_utf8: Option<String>,
    body_base64url: Option<String>,
    now_ms: i64,
    profile: Option<String>,
    #[serde(default)]
    keys: BTreeMap<String, KeyEntryInputJson>,
    #[serde(default)]
    resolver_throws: Vec<String>,
    #[serde(default)]
    seen_nonces: Vec<SeenNonceInputJson>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct VerifiedRequestValue {
    keyid: String,
    kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    tag: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    nonce: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    expires_at_ms: Option<i64>,
}

struct TableKeyResolver {
    keys: BTreeMap<String, ResolvedKey>,
    throws: BTreeSet<String>,
}

impl KeyResolver for TableKeyResolver {
    fn resolve(&self, keyid: &str) -> Result<Option<ResolvedKey>, ResolveError> {
        if self.throws.contains(keyid) {
            return Err(ResolveError);
        }
        Ok(self.keys.get(keyid).cloned())
    }
}

struct RecordingNonceStore {
    entries: BTreeMap<(String, String), i64>,
    recorded: Option<(String, i64)>,
}

impl NonceStore for RecordingNonceStore {
    fn check_and_insert(
        &mut self,
        keyid: &str,
        nonce: &str,
        now_ms: i64,
        expires_at_ms: i64,
    ) -> Result<bool, NonceStoreError> {
        let key = (String::from(keyid), String::from(nonce));
        if self.entries.get(&key).is_some_and(|exp| *exp > now_ms) {
            return Ok(false);
        }
        self.entries.insert(key, expires_at_ms);
        self.recorded = Some((String::from(nonce), expires_at_ms));
        Ok(true)
    }
}

/// Verifies an RFC 9421 signed HTTP request statelessly over caller-supplied keys and seen nonces.
pub fn verify_request(input_json: &str) -> String {
    let input: VerifyRequestInputJson = match serde_json::from_str(input_json) {
        Ok(i) => i,
        Err(_) => {
            return err_invalid_input(
                "invalid_verify_request_input",
                "invalid verify_request JSON",
            );
        }
    };

    let body_sources = usize::from(input.body.is_some())
        + usize::from(input.body_utf8.is_some())
        + usize::from(input.body_base64url.is_some());
    if body_sources > 1 {
        return err_invalid_input(
            "ambiguous_body",
            "provide at most one of body, bodyUtf8, or bodyBase64url",
        );
    }
    let body_bytes: Vec<u8> = if let Some(b) = input.body {
        b
    } else if let Some(s) = input.body_utf8 {
        s.into_bytes()
    } else if let Some(b64) = input.body_base64url {
        match base64url::decode(&b64, Limits::PROTOCOL_DEFAULT.max_raw_bytes) {
            Ok(b) => b,
            Err(e) => return err_codec(e),
        }
    } else {
        Vec::new()
    };

    let mut opts = VerifyRequestOptions::new();
    match input.profile.as_deref() {
        None => {}
        Some("device") => opts = opts.profile(RequestProfile::Device),
        Some("relay") => opts = opts.profile(RequestProfile::Relay),
        Some(_) => {
            return err_invalid_input(
                "invalid_request_profile",
                "profile must be \"device\" or \"relay\"",
            );
        }
    }

    let mut keys = BTreeMap::new();
    for (keyid, entry) in input.keys {
        let kind = match entry.kind.as_str() {
            "device" => KeyKind::Device,
            "peer_relay" => KeyKind::PeerRelay,
            _ => {
                return err_invalid_input(
                    "invalid_key_kind",
                    "key kind must be \"device\" or \"peer_relay\"",
                );
            }
        };
        let Some(raw_pk) = hex_decode_opt(&entry.public_key_hex) else {
            return err_invalid_input("invalid_public_key_hex", "publicKeyHex must be valid hex");
        };
        if let Ok(pk) = PublicKey::from_slice(&raw_pk) {
            keys.insert(keyid, ResolvedKey::new(pk, kind));
        }
    }
    let throws: BTreeSet<String> = input.resolver_throws.into_iter().collect();
    let resolver = TableKeyResolver { keys, throws };

    let mut entries = BTreeMap::new();
    for seen in input.seen_nonces {
        entries.insert((seen.keyid, seen.nonce), seen.expires_at_ms);
    }
    let mut store = RecordingNonceStore {
        entries,
        recorded: None,
    };

    let header_refs: Vec<(&str, &str)> = input
        .headers
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    let req = Request::new(&input.method, &input.target_uri)
        .headers(&header_refs)
        .body(&body_bytes);

    match request::verify_request(
        &req,
        &resolver,
        &mut store,
        input.now_ms,
        &opts,
        &Ed25519Verifier,
    ) {
        Ok(v) => {
            let (nonce, expires_at_ms) = match store.recorded {
                Some((n, exp)) => (Some(n), Some(exp)),
                None => (None, None),
            };
            ok_json(VerifiedRequestValue {
                keyid: v.keyid,
                kind: v.kind.as_str(),
                tag: v.tag,
                nonce,
                expires_at_ms,
            })
        }
        Err(e) => err_request(&e),
    }
}

// ------------------------------------------------------------------------------------------------
// Cycle helpers (CR-PROTO-0004 / CC-6a) & Relevance/Fairness Ranking
// ------------------------------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct CycleLegsInputJson {
    legs: Vec<EdgeInputJson>,
}

#[derive(Serialize)]
struct CanonicalRingValue<'a> {
    ring: Vec<EdgeOutputJson<'a>>,
}

#[derive(Serialize)]
struct CycleKeyValue {
    key: String,
}

fn to_match_edges(edges: Vec<EdgeInputJson>) -> Vec<MatchEdge> {
    edges
        .into_iter()
        .map(|e| MatchEdge {
            giver_id: e.giver_id,
            receiver_id: e.receiver_id,
            inventory_item_id: e.inventory_item_id,
            listing_cid: e.listing_cid,
            want_cid: e.want_cid,
            receiver_offering_listing_cid: e.receiver_offering_listing_cid,
            value_minor: e.value_minor,
            currency: e.currency,
            distance_bucket: e.distance_bucket,
            want_created_at: e.want_created_at,
        })
        .collect()
}

/// Rotates an elementary barter cycle to its canonical ring order (CR-PROTO-0004).
pub fn canonical_ring(input_json: &str) -> String {
    let input: CycleLegsInputJson = match serde_json::from_str(input_json) {
        Ok(i) => i,
        Err(_) => return err_invalid_input("invalid_legs_input", "invalid canonical_ring JSON"),
    };
    let legs = to_match_edges(input.legs);
    match sdk_canonical_ring(&legs, &MatchLimits::PROTOCOL_DEFAULT) {
        Ok(ring) => {
            let out: Vec<EdgeOutputJson<'_>> = ring
                .iter()
                .map(|e| EdgeOutputJson {
                    giver_id: &e.giver_id,
                    receiver_id: &e.receiver_id,
                    inventory_item_id: &e.inventory_item_id,
                    listing_cid: &e.listing_cid,
                    want_cid: &e.want_cid,
                    receiver_offering_listing_cid: e.receiver_offering_listing_cid.as_deref(),
                    value_minor: &e.value_minor,
                    currency: &e.currency,
                    distance_bucket: e.distance_bucket,
                    want_created_at: e.want_created_at,
                })
                .collect();
            ok_json(CanonicalRingValue { ring: out })
        }
        Err(e) => err_match(e),
    }
}

/// Computes the deterministic SHA-256 base64url cycle key for an elementary ring (CR-PROTO-0004).
pub fn cycle_key(input_json: &str) -> String {
    let input: CycleLegsInputJson = match serde_json::from_str(input_json) {
        Ok(i) => i,
        Err(_) => return err_invalid_input("invalid_legs_input", "invalid cycle_key JSON"),
    };
    let legs = to_match_edges(input.legs);
    match sdk_cycle_key(&legs, &MatchLimits::PROTOCOL_DEFAULT, &Sha256Hasher) {
        Ok(key) => ok_json(CycleKeyValue { key }),
        Err(e) => err_match(e),
    }
}

fn value_ok_json(v: &Value) -> String {
    match canonicalize(v, &CanonOptions::default()) {
        Ok(value) => format!(r#"{{"ok":true,"value":{value}}}"#),
        Err(e) => err_codec(e),
    }
}

/// Scores and sorts relevance candidates (`{candidates, config?, context}`).
pub fn rank_relevance(input_json: &str) -> String {
    let parsed = match parse_strict(input_json, &ParseOptions::default()) {
        Ok(v) => v,
        Err(e) => return err_codec(e),
    };
    let Value::Object(obj) = parsed else {
        return err_invalid_input(
            "invalid_rank_relevance_input",
            "rank_relevance input must be a JSON object",
        );
    };
    const ALLOWED_KEYS: &[&str] = &["candidates", "config", "context"];
    if !obj.keys().all(|k| ALLOWED_KEYS.contains(&k)) {
        return err_invalid_input(
            "unknown_rank_relevance_field",
            "rank_relevance input has an unknown field",
        );
    }
    let Some(candidates) = obj.get("candidates") else {
        return err_invalid_input("missing_candidates", "candidates is required");
    };
    let Some(context) = obj.get("context") else {
        return err_invalid_input("missing_context", "context is required");
    };
    let config = match obj.get("config") {
        None | Some(Value::Null) => None,
        Some(v) => Some(v),
    };
    match ranking_wire::rank_candidates_value(candidates, config, context) {
        Ok(v) => value_ok_json(&v),
        Err(e) => err_ranking(e),
    }
}

fn run_fairness_rerank(
    input_json: &str,
    label: &str,
    f: fn(&Value, &Value, &Value) -> Result<Value, FairnessError>,
) -> String {
    let parsed = match parse_strict(input_json, &ParseOptions::default()) {
        Ok(v) => v,
        Err(e) => return err_codec(e),
    };
    let Value::Object(obj) = parsed else {
        return err_invalid_input("invalid_fairness_input", label);
    };
    const ALLOWED_KEYS: &[&str] = &["candidates", "pageParams", "options"];
    if !obj.keys().all(|k| ALLOWED_KEYS.contains(&k)) {
        return err_invalid_input("unknown_fairness_field", label);
    }
    let Some(candidates) = obj.get("candidates") else {
        return err_invalid_input("missing_candidates", "candidates is required");
    };
    let Some(page_params) = obj.get("pageParams") else {
        return err_invalid_input("missing_page_params", "pageParams is required");
    };
    let Some(options) = obj.get("options") else {
        return err_invalid_input("missing_options", "options is required");
    };
    match f(candidates, page_params, options) {
        Ok(v) => value_ok_json(&v),
        Err(e) => err_fairness(e),
    }
}

/// Applies fairness reranking to sorted candidates (`{candidates, pageParams, options}`).
pub fn rerank_fairness(input_json: &str) -> String {
    run_fairness_rerank(
        input_json,
        "rerank_fairness input must be {candidates, pageParams, options}",
        ranking_wire::rerank_value,
    )
}

/// Applies windowed fairness reranking across pages (`{candidates, pageParams, options}`).
pub fn rerank_fairness_windowed(input_json: &str) -> String {
    run_fairness_rerank(
        input_json,
        "rerank_fairness_windowed input must be {candidates, pageParams, options}",
        ranking_wire::rerank_windowed_value,
    )
}

/// Audits a reranked page against fairness invariants (`{items, options?}`).
pub fn audit_fairness_page(input_json: &str) -> String {
    let parsed = match parse_strict(input_json, &ParseOptions::default()) {
        Ok(v) => v,
        Err(e) => return err_codec(e),
    };
    let Value::Object(obj) = parsed else {
        return err_invalid_input(
            "invalid_audit_page_input",
            "audit_fairness_page input must be a JSON object",
        );
    };
    const ALLOWED_KEYS: &[&str] = &["items", "options"];
    if !obj.keys().all(|k| ALLOWED_KEYS.contains(&k)) {
        return err_invalid_input(
            "unknown_audit_page_field",
            "audit_fairness_page input has an unknown field",
        );
    }
    let Some(items) = obj.get("items") else {
        return err_invalid_input("missing_items", "items is required");
    };
    let options = match obj.get("options") {
        None | Some(Value::Null) => None,
        Some(v) => Some(v),
    };
    match ranking_wire::audit_page_value(items, options) {
        Ok(v) => value_ok_json(&v),
        Err(e) => err_fairness(e),
    }
}
