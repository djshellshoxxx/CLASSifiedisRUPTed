//! Request verification, steps RS01..RS12 of CR-PROTO-0008 (CRP-SIG-060..062).

use super::header::{parse_signature_input, parse_signature_value};
use super::{
    build_signature_base, verify_content_digest, KeyKind, KeyResolver, NonceStore, Request,
    RequestError, RequestProfile, RequestReason, NONCE_TTL_SEC, RELAY_REQUEST_TAG,
    REQUEST_WINDOW_SEC,
};
use alloc::string::String;
use classrupted_crypto::Verifier;

/// Options for [`verify_request`].
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
#[non_exhaustive]
pub struct VerifyRequestOptions {
    /// Required profile. `None` accepts either: the request's `tag` then decides which key kinds
    /// may sign it (a device key must send the tag; the tag is refused for any other key).
    pub profile: Option<RequestProfile>,
}

impl VerifyRequestOptions {
    /// No required profile.
    pub fn new() -> Self {
        Self::default()
    }

    /// Requires a profile.
    #[must_use]
    pub const fn profile(mut self, profile: RequestProfile) -> Self {
        self.profile = Some(profile);
        self
    }
}

/// A verified request: who signed it. Says nothing about authorization.
#[derive(Clone, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub struct VerifiedRequest {
    /// The `keyid` that signed.
    pub keyid: String,
    /// The role of the resolved key.
    pub kind: KeyKind,
    /// The `tag` parameter, if the request carried one.
    pub tag: Option<String>,
}

/// Verifies the RFC 9421 signature of `req` and records its nonce, failing closed.
///
/// Order (each failure ends the call): the three headers exist (a header that is absent, empty or
/// ambiguous counts as absent); `Signature-Input` parses and covers `@method`, `@target-uri` and
/// `content-digest`; `Signature` parses for the same label; profile/tag/`expires` rules; the
/// `created` window (`|now - created| <= 300 s`); `expires` bounds and expiry; the body matches
/// `Content-Digest`; the key resolves and its kind fits the profile and tag; the signature base
/// rebuilds; strict Ed25519 verifies; **only then** `nonces.check_and_insert` (so forged requests
/// cannot burn nonces). A replayed nonce is [`RequestReason::Replay`]; a failing nonce store is
/// `DEPENDENCY_UNAVAILABLE` and the request is not accepted.
///
/// `now_ms` is the injected clock. `verifier` must perform strict Ed25519
/// (`classrupted_crypto::ed25519::Ed25519Verifier`).
pub fn verify_request<V, R, N>(
    req: &Request<'_>,
    resolver: &R,
    nonces: &mut N,
    now_ms: i64,
    options: &VerifyRequestOptions,
    verifier: &V,
) -> Result<VerifiedRequest, RequestError>
where
    V: Verifier + ?Sized,
    R: KeyResolver + ?Sized,
    N: NonceStore + ?Sized,
{
    let invalid = RequestError::invalid;
    let header = |name: &str| req.header(name).filter(|v| !v.is_empty());

    let (Some(input_header), Some(sig_header), Some(digest_header)) = (
        header("Signature-Input"),
        header("Signature"),
        header("Content-Digest"),
    ) else {
        return Err(invalid(None));
    };
    let input = parse_signature_input(input_header).ok_or(invalid(None))?;
    for required in ["@method", "@target-uri", "content-digest"] {
        if !input.covered.iter().any(|c| c == required) {
            return Err(invalid(None));
        }
    }
    let signature = parse_signature_value(sig_header, &input.label).ok_or(invalid(None))?;

    let tag = input.tag.as_deref();
    match options.profile {
        Some(RequestProfile::Device) => {
            if tag != Some(RELAY_REQUEST_TAG) || input.expires.is_none() {
                return Err(invalid(None));
            }
        }
        Some(RequestProfile::Relay) => {
            if tag.is_some() {
                return Err(invalid(None));
            }
        }
        None => {
            if tag.is_some_and(|t| t != RELAY_REQUEST_TAG) {
                return Err(invalid(None));
            }
            if tag == Some(RELAY_REQUEST_TAG) && input.expires.is_none() {
                return Err(invalid(Some(RequestReason::MissingExpires)));
            }
        }
    }

    // Created and expires windows, in exact integer arithmetic.
    let now = i128::from(now_ms);
    let created = i128::from(input.created);
    let created_ms = created * 1000;
    if (now - created_ms).abs() > i128::from(REQUEST_WINDOW_SEC) * 1000 {
        return Err(RequestError::stale(RequestReason::CreatedWindow));
    }
    if let Some(expires) = input.expires {
        let expires = i128::from(expires);
        if expires <= created || expires > created + i128::from(REQUEST_WINDOW_SEC) {
            return Err(invalid(Some(RequestReason::ExpiresBound)));
        }
        if now > expires * 1000 {
            return Err(RequestError::stale(RequestReason::Expired));
        }
    }

    if !verify_content_digest(digest_header, req.body) {
        return Err(invalid(Some(RequestReason::ContentDigest)));
    }

    let resolved = match resolver.resolve(&input.keyid) {
        Ok(Some(key)) => key,
        Ok(None) => return Err(invalid(Some(RequestReason::UnknownKey))),
        Err(_) => return Err(invalid(Some(RequestReason::KeyResolution))),
    };
    let profile_mismatch = match options.profile {
        Some(RequestProfile::Device) => resolved.kind != KeyKind::Device,
        Some(RequestProfile::Relay) => resolved.kind != KeyKind::PeerRelay,
        None => false,
    };
    if profile_mismatch {
        return Err(invalid(Some(RequestReason::ProfileKeyMismatch)));
    }
    if tag == Some(RELAY_REQUEST_TAG) && resolved.kind != KeyKind::Device {
        return Err(invalid(Some(RequestReason::TagKeyMismatch)));
    }
    if resolved.kind == KeyKind::Device {
        if tag != Some(RELAY_REQUEST_TAG) {
            return Err(invalid(Some(RequestReason::MissingDeviceTag)));
        }
        if input.expires.is_none() {
            return Err(invalid(Some(RequestReason::MissingExpires)));
        }
    }

    let base = build_signature_base(req, &input.covered, &input.params_tail)?;
    verifier
        .verify(&resolved.public_key, base.as_bytes(), &signature)
        .map_err(|_| invalid(Some(RequestReason::BadSignature)))?;

    // Record the nonce only after the signature verified.
    let expires_at =
        i64::try_from(created_ms + i128::from(NONCE_TTL_SEC) * 1000).map_err(|_| invalid(None))?;
    match nonces.check_and_insert(&input.keyid, &input.nonce, now_ms, expires_at) {
        Ok(true) => Ok(VerifiedRequest {
            keyid: input.keyid,
            kind: resolved.kind,
            tag: input.tag,
        }),
        Ok(false) => Err(RequestError::replayed()),
        Err(_) => Err(RequestError::dependency_unavailable()),
    }
}
