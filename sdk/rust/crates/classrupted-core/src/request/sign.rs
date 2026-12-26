//! Request signing (CRP-SIG-045, CRP-SIG-050..052).

use super::{
    build_signature_base, compute_content_digest, Request, RequestError, RequestProfile,
    RELAY_REQUEST_TAG, REQUEST_WINDOW_SEC,
};
use alloc::format;
use alloc::string::String;
use classrupted_codec::base64;
use classrupted_crypto::{CryptoError, Rng, Signer};

/// Options for [`sign_request`].
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
#[non_exhaustive]
pub struct SignRequestOptions {
    /// The signing profile; defaults to [`RequestProfile::Device`].
    pub profile: RequestProfile,
    /// Lifetime in seconds, `1..=300`. The device profile always emits `expires` (default 300);
    /// the relay profile emits it only if this is set.
    pub expires_in_sec: Option<u64>,
}

impl SignRequestOptions {
    /// Device profile, default lifetime.
    pub fn new() -> Self {
        Self::default()
    }

    /// Sets the profile.
    #[must_use]
    pub const fn profile(mut self, profile: RequestProfile) -> Self {
        self.profile = profile;
        self
    }

    /// Sets the lifetime in seconds.
    #[must_use]
    pub const fn expires_in_sec(mut self, seconds: u64) -> Self {
        self.expires_in_sec = Some(seconds);
        self
    }
}

/// The three headers [`sign_request`] produces; put them on the request unchanged.
#[derive(Clone, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub struct SignedRequestHeaders {
    /// `Signature-Input`: `sig1=("@method" "@target-uri" "content-digest");created=...;...`.
    pub signature_input: String,
    /// `Signature`: `sig1=:<base64>:`.
    pub signature: String,
    /// `Content-Digest`: `sha-256=:<base64>:`.
    pub content_digest: String,
}

/// An SFV string body: `None` if it holds a control character, else with `\` and `"` escaped.
fn escape_sfv(s: &str) -> Option<String> {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        let code = u32::from(c);
        if code < 0x20 || code == 0x7f {
            return None;
        }
        if c == '\\' || c == '"' {
            out.push('\\');
        }
        out.push(c);
    }
    Some(out)
}

/// Signs `req` for federation transport: covers `@method`, `@target-uri` and `content-digest`.
///
/// `now_ms` is the injected clock (whole milliseconds since the Unix epoch, not negative);
/// `created = now_ms / 1000` (floor). `nonce` must be unique per signature (generate it from an
/// injected [`classrupted_crypto::Rng`], 16 random bytes base64url-encoded is customary).
/// `keyid` and `nonce` must be non-empty and free of control characters. Any `Content-Digest`
/// header already on `req` is ignored; the digest of `req.body` is computed.
///
/// Failures are all `FEDERATION_REQUEST_SIGNATURE_INVALID` without a reason.
///
/// # The output is not size-checked (parity with the canonical implementation)
///
/// `sign_request` does not bound the length of the `Signature-Input` header it emits, but
/// [`verify_request`](super::verify_request) refuses one longer than
/// [`MAX_SIGNATURE_INPUT_HEADER_BYTES`](super::MAX_SIGNATURE_INPUT_HEADER_BYTES) (4096 UTF-16 code
/// units; CRP-SIG-046). With the device profile the header is 149 characters plus the escaped
/// `keyid` and `nonce`, so a `keyid` and `nonce` of more than 3,947 characters together yield a
/// request that this function signs successfully and that every conforming verifier, including
/// the signer's own, rejects. The canonical TypeScript signer behaves the same way, so this is
/// deliberately not changed here (oracle parity). Keep both short: a `keyid` is a registry name,
/// and [`generate_nonce`] produces 22 characters.
pub fn sign_request<S: Signer + ?Sized>(
    req: &Request<'_>,
    signer: &S,
    keyid: &str,
    nonce: &str,
    now_ms: i64,
    options: &SignRequestOptions,
) -> Result<SignedRequestHeaders, RequestError> {
    let fail = RequestError::invalid(None);
    if keyid.is_empty() || nonce.is_empty() || now_ms < 0 {
        return Err(fail);
    }
    let escaped_keyid = escape_sfv(keyid).ok_or(fail)?;
    let escaped_nonce = escape_sfv(nonce).ok_or(fail)?;

    let created = now_ms / 1000;
    let mut expires_part = String::new();
    if options.profile == RequestProfile::Device || options.expires_in_sec.is_some() {
        let lifetime = options.expires_in_sec.unwrap_or(REQUEST_WINDOW_SEC);
        if lifetime == 0 || lifetime > REQUEST_WINDOW_SEC {
            return Err(fail);
        }
        expires_part = format!(";expires={}", created.saturating_add_unsigned(lifetime));
    }
    let tag_part = if options.profile == RequestProfile::Device {
        format!(";tag=\"{RELAY_REQUEST_TAG}\"")
    } else {
        String::new()
    };
    let content_digest = compute_content_digest(req.body);
    let params_tail = format!(
        "(\"@method\" \"@target-uri\" \"content-digest\");created={created}{expires_part};keyid=\"{escaped_keyid}\";nonce=\"{escaped_nonce}\";alg=\"ed25519\"{tag_part}"
    );

    let digest_headers = [("content-digest", content_digest.as_str())];
    let signable = Request::new(req.method, req.target_uri).headers(&digest_headers);
    let base = build_signature_base(
        &signable,
        &["@method", "@target-uri", "content-digest"],
        &params_tail,
    )?;
    let signature = signer.sign(base.as_bytes()).map_err(|_| fail)?;
    Ok(SignedRequestHeaders {
        signature_input: format!("sig1={params_tail}"),
        signature: format!("sig1=:{}:", base64::encode(signature.as_bytes())),
        content_digest,
    })
}

/// A fresh request nonce: 16 bytes from the injected `rng`, base64url without padding (22
/// characters). The library never reads OS entropy; pass your platform CSPRNG.
///
/// # Security
///
/// A nonce is not a secret: it travels in the clear in `Signature-Input` and is only the replay
/// key `(keyid, nonce)` of CRP-SIG-061, so what matters is that it is unique per signature for a
/// `keyid` (CRP-SIG-073). An all-zero draw is a valid nonce (2^-128 from a real CSPRNG) and is
/// **not** refused here, unlike [`SecretSeed::generate`](classrupted_crypto::SecretSeed::generate),
/// which refuses it because a zero seed is a private key anybody can recompute. A stuck or
/// stubbed generator is not detectable by looking at one draw either way (a constant `0x41` stream
/// passes); its visible symptom here is fail-closed: the second request with the same
/// `(keyid, nonce)` is rejected as a replay (RS12). Pass a CSPRNG and never a fixed buffer.
///
/// ```
/// use classrupted_core::request::generate_nonce;
/// use classrupted_crypto::{CryptoError, Rng};
///
/// struct Counter(u8);
/// impl Rng for Counter {
///     fn fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), CryptoError> {
///         for b in dest { self.0 = self.0.wrapping_add(1); *b = self.0; }
///         Ok(())
///     }
/// }
/// let n = generate_nonce(&mut Counter(0)).unwrap();
/// assert_eq!(n, "AQIDBAUGBwgJCgsMDQ4PEA");
/// ```
pub fn generate_nonce<R: Rng + ?Sized>(rng: &mut R) -> Result<String, CryptoError> {
    let mut bytes = [0_u8; 16];
    rng.fill_bytes(&mut bytes)?;
    Ok(classrupted_codec::base64url::encode(&bytes))
}
