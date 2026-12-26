//! Envelope signing (CR-PROTO-0003 section 5, CRP-ENV-020..024).

use crate::envelope::{canon_options, check_limits, cid_of_object, Envelope};
use crate::error::{EnvelopeError, VerifyStep};
use crate::ext::{ext_not_canonicalizable, validate_ext};
use crate::policy::{Profile, SignOptions, MAX_SAFE_INTEGER};
use alloc::string::String;
use alloc::vec;
use alloc::vec::Vec;
use classrupted_codec::{base64url, canonicalize_bytes, Object, Value};
use classrupted_crypto::Signer;
use classrupted_types::limits::SIGNATURE_MEMBER_JSON_BYTES;
use classrupted_types::ErrorCode;

/// The content of an envelope before it is signed. `v` is implicitly 1; `cid` and `sig` are
/// computed by [`sign_envelope`].
#[derive(Clone, Debug, PartialEq)]
#[non_exhaustive]
pub struct EnvelopeDraft {
    /// The `type` member (non-empty).
    pub kind: String,
    /// The `author`: an Ed25519 `did:key`.
    pub author: String,
    /// The `createdAt` text. Stamp it from an injected clock with
    /// [`crate::created_at::format_instant`].
    pub created_at: String,
    /// The `seq` member, `1..=2^53-1`. (TS also accepts larger integer-valued doubles; a `u64`
    /// cannot carry those exactly, so the producer bound is the portable one in both profiles.)
    pub seq: u64,
    /// The `prev` member: `None` is JSON `null`.
    pub prev: Option<String>,
    /// The `payload` member (a JSON `null` payload is allowed).
    pub payload: Value,
    /// The `ext` object, if any.
    pub ext: Option<Object>,
}

impl EnvelopeDraft {
    /// A draft with `prev = null` and no `ext`.
    pub fn new(
        kind: impl Into<String>,
        author: impl Into<String>,
        created_at: impl Into<String>,
        seq: u64,
        payload: Value,
    ) -> Self {
        Self {
            kind: kind.into(),
            author: author.into(),
            created_at: created_at.into(),
            seq,
            prev: None,
            payload,
            ext: None,
        }
    }

    /// Sets `prev` (the cid of the previous envelope of the chain).
    #[must_use]
    pub fn prev(mut self, prev: impl Into<String>) -> Self {
        self.prev = Some(prev.into());
        self
    }

    /// Sets the `ext` object.
    #[must_use]
    pub fn ext(mut self, ext: Object) -> Self {
        self.ext = Some(ext);
        self
    }
}

fn not_canonicalizable(detail: &'static str) -> EnvelopeError {
    EnvelopeError::new(ErrorCode::FederationEnvelopeNotCanonicalizable, None).with_detail(detail)
}

fn did_unsupported() -> EnvelopeError {
    EnvelopeError::new(ErrorCode::FederationDidUnsupported, None)
}

fn signature_invalid(detail: &'static str) -> EnvelopeError {
    EnvelopeError::new(ErrorCode::FedSignatureInvalid, None).with_detail(detail)
}

/// Builds and signs an envelope (CRP-ENV-021): build the unsigned body `U`, compute the cid,
/// form `E` with `cid`, serialize `M = JCS(E)`, sign `M`, add `sig`.
///
/// `signer_key` is the `did:key` of a *device* key that signs on behalf of `draft.author`; it is
/// merged into `ext.signerKey` (overwriting any value the draft carries), exactly like the TS
/// producer. With `None`, an `ext.signerKey` already in the draft is validated and kept.
///
/// Signing is deterministic (RFC 8032): the same draft and key yield the same bytes, and the
/// function needs no randomness and no clock.
///
/// Failures (CRP-ENV-020, in this order): `type` empty, `createdAt` invalid under the profile,
/// `seq` outside `1..=2^53-1` -> `FEDERATION_ENVELOPE_NOT_CANONICALIZABLE`; `author` or
/// `signer_key` not an Ed25519 `did:key` -> `FEDERATION_DID_UNSUPPORTED`; invalid `ext` ->
/// `VALIDATION_FAILED`; `len(M) + 95 > 262144` -> `FEDERATION_ENVELOPE_NOT_CANONICALIZABLE`; the
/// signer failing -> `FED_SIGNATURE_INVALID`. Under [`Profile::Portable`] the signer's public key
/// must also equal the key the envelope names (`ext.signerKey`, else `author`; CRP-ENV-024,
/// KD-10), otherwise `FED_SIGNATURE_INVALID`: the envelope would not verify.
///
/// ```
/// use classrupted_codec::Value;
/// use classrupted_core::{sign_envelope, verify_envelope, EnvelopeDraft, SignOptions, VerifyOptions};
/// use classrupted_crypto::ed25519::{Ed25519Signer, Ed25519Verifier};
/// use classrupted_crypto::{did_from_public_key, SecretSeed, Signer};
///
/// let signer = Ed25519Signer::from_seed(&SecretSeed::from_bytes([7; 32]));
/// let author = did_from_public_key(&signer.public_key());
/// let draft = EnvelopeDraft::new("example/v1", author.clone(), "2026-11-04T10:00:00.000Z", 1, Value::Null);
/// let env = sign_envelope(&draft, &signer, None, &SignOptions::new()).unwrap();
/// let ok = verify_envelope(&env, &VerifyOptions::new(0), &Ed25519Verifier).unwrap();
/// assert_eq!(ok.author, author);
/// assert_eq!(ok.signer_key, author);
/// ```
pub fn sign_envelope<S: Signer + ?Sized>(
    draft: &EnvelopeDraft,
    signer: &S,
    signer_key: Option<&str>,
    options: &SignOptions,
) -> Result<Envelope, EnvelopeError> {
    if draft.kind.is_empty() {
        return Err(not_canonicalizable("type"));
    }
    if options
        .profile
        .parse_created_at(&draft.created_at)
        .is_none()
    {
        return Err(not_canonicalizable("createdAt"));
    }
    if draft.seq < 1 || (draft.seq as f64) > MAX_SAFE_INTEGER {
        return Err(not_canonicalizable("seq"));
    }
    let author_key = options
        .decode_did(&draft.author)
        .map_err(|_| did_unsupported())?;

    // ext, with the signerKey merged in. `draft.ext` is caller-built, so its nesting is bounded
    // (iteratively) before it is cloned; the failure is reported where validation would report
    // it, i.e. after the `did:key` checks below, so the documented failure order does not change.
    let ext_unbounded = draft
        .ext
        .as_ref()
        .is_some_and(|e| e.check_nesting().is_err());
    let mut verify_key = author_key;
    if let Some(did) = signer_key {
        verify_key = options.decode_did(did).map_err(|_| did_unsupported())?;
    } else if let Some(existing) = draft.ext.as_ref().and_then(|e| e.get("signerKey")) {
        match existing {
            Value::String(did) => {
                verify_key = options.decode_did(did).map_err(|_| did_unsupported())?;
            }
            _ => return Err(did_unsupported()),
        }
    }
    if ext_unbounded {
        return Err(ext_not_canonicalizable());
    }
    let mut ext = draft.ext.clone();
    if let Some(did) = signer_key {
        ext.get_or_insert_with(Object::new)
            .insert(String::from("signerKey"), Value::String(String::from(did)));
    }
    let crit_understood: Vec<String> = ext
        .as_ref()
        .and_then(|e| e.get("crit"))
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();
    if let Some(e) = &ext {
        validate_ext(
            Some(&Value::Object(e.clone())),
            &crit_understood,
            &options.limits,
        )?;
    }

    if options.profile == Profile::Portable && signer.public_key() != verify_key {
        return Err(signature_invalid("signer_key_mismatch"));
    }

    // `draft.payload` is caller-built: bound its nesting before it is cloned into the body. The
    // error is the one the cid computation below reports for an over-deep body, so invalid
    // options come first here too (CRP-SER-017 (1)).
    check_limits(&options.limits, VerifyStep::Vs10).map_err(EnvelopeError::detached)?;
    draft
        .payload
        .check_nesting()
        .map_err(|e| EnvelopeError::from_codec(e, VerifyStep::Vs10).detached())?;

    // U -> cid -> E -> M.
    let mut members: Vec<(String, Value)> = vec![
        (String::from("v"), Value::Number(1.0)),
        (String::from("type"), Value::String(draft.kind.clone())),
        (String::from("author"), Value::String(draft.author.clone())),
        (
            String::from("createdAt"),
            Value::String(draft.created_at.clone()),
        ),
        (String::from("seq"), Value::Number(draft.seq as f64)),
        (
            String::from("prev"),
            draft.prev.clone().map_or(Value::Null, Value::String),
        ),
        (String::from("payload"), draft.payload.clone()),
    ];
    if let Some(e) = ext {
        members.push((String::from("ext"), Value::Object(e)));
    }
    let mut body = Object::from_members(members).map_err(|_| not_canonicalizable("members"))?;
    let cid = cid_of_object(&body, &options.limits).map_err(EnvelopeError::detached)?;
    body.insert(String::from("cid"), Value::String(cid));
    let message = canonicalize_bytes(
        &Value::Object(body.clone()),
        &canon_options(&options.limits),
    )
    .map_err(|e| EnvelopeError::from_codec(e, VerifyStep::Vs11).detached())?;
    if message.len() + SIGNATURE_MEMBER_JSON_BYTES > options.limits.max_envelope_bytes {
        return Err(not_canonicalizable("size"));
    }
    let signature = signer
        .sign(&message)
        .map_err(|_| signature_invalid("signer_failed"))?;
    body.insert(
        String::from("sig"),
        Value::String(base64url::encode(signature.as_bytes())),
    );
    Ok(Envelope::from_object(body))
}
