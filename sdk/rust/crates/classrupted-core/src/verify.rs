//! Envelope verification: the VS01..VS12 pipeline of CR-PROTO-0003 CRP-ENV-040.

use crate::envelope::{
    canon_options, check_limits, cid_text, signing_bytes_of_object, unsigned_bytes, Envelope,
};
use crate::error::{EnvelopeError, Reason, VerifyStep};
use crate::ext::validate_ext;
use crate::policy::{CreatedAtCheck, Profile, VerifyOptions};
use alloc::string::String;
use classrupted_codec::{base64url, canonicalize, Object, Value};
use classrupted_crypto::{PublicKey, Signature, Verifier};
use classrupted_types::limits::{CID_LEN, CID_PREFIX, ED25519_SIGNATURE_LEN};
use classrupted_types::{ErrorCode, PROTOCOL_VERSION};

/// Whether the verified envelope carried a `payload` member.
///
/// TS verifies an envelope without `payload` (KD-06: its signer refuses to produce one, its
/// verifier does not require one). The signature layer reports the fact instead of failing; the
/// record layer decides whether a missing payload is acceptable for the `type`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub enum PayloadPresence {
    /// A `payload` member is present (a JSON `null` payload counts as present).
    Present,
    /// No `payload` member.
    Absent,
}

/// What a successful verification does **not** establish (CRP-ENV-043). A valid signature says
/// nothing about any of these; never present a [`VerifiedEnvelope`] as "authorized".
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub enum NotChecked {
    /// Position in the author's `seq`/`prev` chain, forks, gaps (CRP-ENV-070).
    ChainPosition,
    /// Duplicate suppression by `cid` and replay protection (CRP-ENV-071, CRP-ENV-078).
    Dedup,
    /// Whether `ext.signerKey` is authorized to sign for `author` (CRP-ENV-074, CRP-ENV-015).
    Delegation,
    /// Whether the signing key is revoked or expired (CRP-ENV-075).
    Revocation,
}

/// The list every [`VerifiedEnvelope`] reports via [`VerifiedEnvelope::not_checked`].
pub const NOT_CHECKED: &[NotChecked] = &[
    NotChecked::ChainPosition,
    NotChecked::Dedup,
    NotChecked::Delegation,
    NotChecked::Revocation,
];

/// Result of measuring `createdAt` against the injected clock (never an error).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub enum CreatedAtStatus {
    /// The clock was not consulted ([`CreatedAtCheck::Off`]).
    NotChecked,
    /// `|createdAt - now|` is within the configured skew.
    WithinSkew,
    /// Outside the configured skew; `delta_ms = createdAt - now` (positive: in the future).
    Skewed {
        /// `createdAt - now` in milliseconds.
        delta_ms: i64,
    },
}

/// A successfully verified envelope: `{cid, author, signerKey}` of CRP-ENV-015 plus explicit
/// not-checked reporting (CRP-ENV-043).
#[derive(Clone, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub struct VerifiedEnvelope {
    /// The verified content id (`sha256-...`).
    pub cid: String,
    /// `author`, as written.
    pub author: String,
    /// The `did:key` of the key whose signature verified: `ext.signerKey`, else `author`.
    pub signer_key: String,
    /// Whether the envelope had a `payload` member.
    pub payload: PayloadPresence,
    /// `createdAt` as milliseconds since the Unix epoch, as parsed under the active profile.
    pub created_at_ms: i64,
    /// Clock distance of `createdAt`, per [`VerifyOptions::created_at_check`].
    pub created_at: CreatedAtStatus,
}

impl VerifiedEnvelope {
    /// What this result does not establish; always [`NOT_CHECKED`].
    pub const fn not_checked(&self) -> &'static [NotChecked] {
        NOT_CHECKED
    }
}

/// Verifies a serialized envelope end to end (VS01..VS12), failing closed with the code of the
/// first failing step.
///
/// `verifier` performs strict Ed25519 (`classrupted_crypto::ed25519::Ed25519Verifier` with the
/// `ed25519` feature of `classrupted-crypto`); any error it returns is `FED_SIGNATURE_INVALID`.
///
/// ```
/// use classrupted_core::{verify_envelope_bytes, VerifyOptions};
/// use classrupted_crypto::ed25519::Ed25519Verifier;
///
/// // Not an envelope: fails at VS01 with the protocol code, never panics.
/// let err = verify_envelope_bytes(b"{", &VerifyOptions::new(0), &Ed25519Verifier).unwrap_err();
/// assert_eq!(err.code().as_str(), "FEDERATION_ENVELOPE_NOT_CANONICALIZABLE");
/// ```
pub fn verify_envelope_bytes<V: Verifier + ?Sized>(
    bytes: &[u8],
    options: &VerifyOptions,
    verifier: &V,
) -> Result<VerifiedEnvelope, EnvelopeError> {
    let envelope = Envelope::parse_bytes(bytes, options)?;
    verify_from_vs04(envelope.as_object(), options, verifier)
}

/// Like [`verify_envelope_bytes`] for text that is already valid UTF-8.
pub fn verify_envelope_text<V: Verifier + ?Sized>(
    text: &str,
    options: &VerifyOptions,
    verifier: &V,
) -> Result<VerifiedEnvelope, EnvelopeError> {
    let envelope = Envelope::parse_text(text, options)?;
    verify_from_vs04(envelope.as_object(), options, verifier)
}

/// Verifies an envelope that is already a value. There is no trusted "already parsed" marker:
/// the VS01 limits (depth, canonical size, finite numbers) and the VS03 `ext` rules are applied
/// again before VS04..VS12, so a hand-built object cannot skip them.
pub fn verify_envelope<V: Verifier + ?Sized>(
    envelope: &Envelope,
    options: &VerifyOptions,
    verifier: &V,
) -> Result<VerifiedEnvelope, EnvelopeError> {
    let obj = envelope.as_object();
    // Invalid options first (CRP-SER-017 (1)), then: a caller-built object has no parser bound, so
    // refuse hostile nesting before it is cloned.
    check_limits(&options.limits, VerifyStep::Vs01)?;
    obj.check_nesting()
        .map_err(|e| EnvelopeError::from_codec(e, VerifyStep::Vs01))?;
    canonicalize(&Value::Object(obj.clone()), &canon_options(&options.limits))
        .map_err(|e| EnvelopeError::from_codec(e, VerifyStep::Vs01))?;
    validate_ext(obj.get("ext"), &options.understood_ext, &options.limits)
        .map_err(|e| e.in_step(VerifyStep::Vs03))?;
    verify_from_vs04(obj, options, verifier)
}

fn not_canonicalizable(step: VerifyStep, detail: &'static str) -> EnvelopeError {
    EnvelopeError::at(ErrorCode::FederationEnvelopeNotCanonicalizable, step).with_detail(detail)
}

/// JS `Number.isInteger` for a finite or non-finite double.
fn is_integer(n: f64) -> bool {
    if !n.is_finite() {
        return false;
    }
    if n.abs() >= 4_503_599_627_370_496.0 {
        return true;
    }
    (n as i64) as f64 == n
}

/// VS05: `type`, `author`, `createdAt`, `seq`, `prev`. Returns `createdAt` as epoch milliseconds.
fn check_shape(obj: &Object, profile: Profile) -> Result<i64, EnvelopeError> {
    const VS05: VerifyStep = VerifyStep::Vs05;
    match obj.get("type") {
        Some(Value::String(s)) if !s.is_empty() => {}
        _ => return Err(not_canonicalizable(VS05, "type")),
    }
    if !matches!(obj.get("author"), Some(Value::String(_))) {
        return Err(not_canonicalizable(VS05, "author"));
    }
    let created_at_ms = match obj.get("createdAt") {
        Some(Value::String(s)) => profile.parse_created_at(s),
        _ => None,
    }
    .ok_or_else(|| not_canonicalizable(VS05, "createdAt"))?;
    match obj.get("seq") {
        Some(Value::Number(n))
            if is_integer(*n) && *n >= 1.0 && profile.max_seq().is_none_or(|max| *n <= max) => {}
        _ => return Err(not_canonicalizable(VS05, "seq")),
    }
    if !matches!(obj.get("prev"), Some(Value::Null | Value::String(_))) {
        return Err(not_canonicalizable(VS05, "prev"));
    }
    Ok(created_at_ms)
}

fn did_unsupported(step: VerifyStep) -> EnvelopeError {
    EnvelopeError::at(ErrorCode::FederationDidUnsupported, step)
}

fn is_cid_shape(s: &str) -> bool {
    s.len() == CID_LEN
        && s.starts_with(CID_PREFIX)
        && s.bytes()
            .skip(CID_PREFIX.len())
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// VS04..VS12 over a validated parse (VS01..VS03 done).
fn verify_from_vs04<V: Verifier + ?Sized>(
    obj: &Object,
    options: &VerifyOptions,
    verifier: &V,
) -> Result<VerifiedEnvelope, EnvelopeError> {
    // VS04: schema version.
    match obj.get("v") {
        None => return Err(not_canonicalizable(VerifyStep::Vs04, "v")),
        Some(Value::Number(n)) if *n == PROTOCOL_VERSION as f64 => {}
        Some(_) => {
            return Err(EnvelopeError::at(
                ErrorCode::UnsupportedSchemaVersion,
                VerifyStep::Vs04,
            ))
        }
    }

    // VS05: member shapes.
    let created_at_ms = check_shape(obj, options.profile)?;

    // VS06: author.
    let author = match obj.get("author") {
        Some(Value::String(s)) => s.as_str(),
        _ => return Err(not_canonicalizable(VerifyStep::Vs05, "author")),
    };
    let author_key = options
        .decode_did(author)
        .map_err(|_| did_unsupported(VerifyStep::Vs06))?;

    // VS07: ext.signerKey.
    let mut signer_key = author;
    let mut verify_key: PublicKey = author_key;
    if let Some(Value::Object(ext)) = obj.get("ext") {
        match ext.get("signerKey") {
            None => {}
            Some(Value::String(did)) => {
                verify_key = options
                    .decode_did(did)
                    .map_err(|_| did_unsupported(VerifyStep::Vs07))?;
                signer_key = did.as_str();
            }
            Some(_) => return Err(did_unsupported(VerifyStep::Vs07)),
        }
    }

    // VS08: signature text.
    let sig = match obj.get("sig") {
        Some(Value::String(s)) => s.as_str(),
        _ => {
            return Err(EnvelopeError::at(
                ErrorCode::FedSignatureInvalid,
                VerifyStep::Vs08,
            ))
        }
    };
    let sig_bytes = base64url::decode(sig, ED25519_SIGNATURE_LEN).map_err(|_| {
        EnvelopeError::at(ErrorCode::FedSignatureInvalid, VerifyStep::Vs08)
            .with_reason(Reason::InvalidBase64url)
    })?;
    let signature = Signature::from_slice(&sig_bytes).map_err(|_| {
        EnvelopeError::at(ErrorCode::FedSignatureInvalid, VerifyStep::Vs08)
            .with_detail("sig_length")
    })?;

    // VS09: claimed cid shape.
    let claimed = match obj.get("cid") {
        Some(Value::String(s)) if is_cid_shape(s) => s.as_str(),
        _ => {
            return Err(EnvelopeError::at(
                ErrorCode::FederationCidMismatch,
                VerifyStep::Vs09,
            ))
        }
    };

    // VS10: recompute the cid.
    let unsigned = unsigned_bytes(obj, &options.limits)?;
    if cid_text(&unsigned) != claimed {
        return Err(EnvelopeError::at(
            ErrorCode::FederationCidMismatch,
            VerifyStep::Vs10,
        ));
    }

    // VS11: the signed bytes.
    let signed = signing_bytes_of_object(obj, &options.limits)?;

    // VS12: strict Ed25519.
    verifier
        .verify(&verify_key, &signed, &signature)
        .map_err(|_| EnvelopeError::at(ErrorCode::FedSignatureInvalid, VerifyStep::Vs12))?;

    let payload = if obj.contains_key("payload") {
        PayloadPresence::Present
    } else {
        PayloadPresence::Absent
    };
    Ok(VerifiedEnvelope {
        cid: String::from(claimed),
        author: String::from(author),
        signer_key: String::from(signer_key),
        payload,
        created_at_ms,
        created_at: created_at_status(options, created_at_ms),
    })
}

fn created_at_status(options: &VerifyOptions, created_at_ms: i64) -> CreatedAtStatus {
    match options.created_at_check {
        CreatedAtCheck::Off => CreatedAtStatus::NotChecked,
        CreatedAtCheck::ReportSkew { max_skew_ms } => {
            let delta_ms = created_at_ms.saturating_sub(options.now_ms);
            if delta_ms.unsigned_abs() <= max_skew_ms {
                CreatedAtStatus::WithinSkew
            } else {
                CreatedAtStatus::Skewed { delta_ms }
            }
        }
    }
}
