//! RFC 9421 HTTP message signatures for federation requests (CR-PROTO-0008), with the RFC 9530
//! `Content-Digest` of the body.
//!
//! * [`sign_request`] produces the three headers (`Signature-Input`, `Signature`,
//!   `Content-Digest`) with an injected [`classrupted_crypto::Signer`], nonce and clock.
//! * [`verify_request`] checks them (steps RS01..RS12) against an injected [`KeyResolver`] and
//!   [`NonceStore`]; there is no global state and no clock read.
//! * [`sign_relay_batch`] builds and signs a relay-to-relay inbox batch.
//! * [`build_signature_base`], [`compute_content_digest`], [`verify_content_digest`] are the
//!   building blocks, exposed for conformance tests.
//!
//! Every failure is [`ErrorCode::FederationRequestSignatureInvalid`] with a [`RequestReason`]
//! slug and a [`RequestOutcome`] label, except an unavailable nonce store, which is
//! [`ErrorCode::DependencyUnavailable`] (fail closed; the request is *not* accepted).
//!
//! # URI handling (KD-14)
//!
//! The TypeScript implementation resolves derived components with the WHATWG `URL` parser. This
//! crate implements a conservative subset: only `http`/`https` URIs that are already in WHATWG
//! normal form (lower-case scheme and host, ASCII hosts, no user-info, no default port, a path
//! starting with `/`, no dot segments, no characters the URL parser would percent-encode, no
//! fragment). Any other target URI is rejected, which fails closed; it is never *interpreted*
//! differently. Clients should send the normalized form (what every HTTP client puts on the
//! wire).
//!
//! # Case folding of header names and methods
//!
//! Header names (lookup, and the "covered component names are lower case" rule) and the `@method`
//! value are folded with `str::to_lowercase` / `str::to_uppercase`, the full Unicode mapping, as the
//! canonical implementation does with `toLowerCase` / `toUpperCase`. Characters that fold into ASCII
//! (U+212A KELVIN SIGN to `k`; `ß`, `ſ`, `ı` and the `ﬁ`-type ligatures to upper-case ASCII) fold the
//! same in every Unicode version. For other non-ASCII characters the result follows the Unicode
//! tables of the toolchain's `std`: 56 code points (U+A7CE..U+A7D5, U+16EA0..U+16ED3) are mapped by
//! rustc 1.97 and Node 22 (Unicode 17) but not by rustc 1.88 (Unicode 16), so a request that covers
//! a header or a method containing one of them is judged differently by verifiers built with
//! different toolchains (fail closed: a different signature base, never a forgery). Valid HTTP never
//! carries them (field names and methods are ASCII `token`s, RFC 9110); a host whose HTTP stack does
//! not enforce that SHOULD reject a non-ASCII method or header name before it calls this module.
//! The `Content-Digest` algorithm name is matched ASCII case-insensitively, which is equivalent.
//!
//! # Example
//!
//! ```
//! use classrupted_core::request::{
//!     sign_request, verify_request, KeyKind, KeyResolver, NonceStore, NonceStoreError, Request,
//!     ResolveError, ResolvedKey, SignRequestOptions, VerifyRequestOptions,
//! };
//! use classrupted_crypto::ed25519::{Ed25519Signer, Ed25519Verifier};
//! use classrupted_crypto::{SecretSeed, Signer};
//!
//! struct OneKey(ResolvedKey);
//! impl KeyResolver for OneKey {
//!     fn resolve(&self, _keyid: &str) -> Result<Option<ResolvedKey>, ResolveError> {
//!         Ok(Some(self.0.clone()))
//!     }
//! }
//! #[derive(Default)]
//! struct Seen(Vec<(String, String)>);
//! impl NonceStore for Seen {
//!     fn check_and_insert(
//!         &mut self, keyid: &str, nonce: &str, _now_ms: i64, _expires_at_ms: i64,
//!     ) -> Result<bool, NonceStoreError> {
//!         let k = (keyid.to_owned(), nonce.to_owned());
//!         if self.0.contains(&k) { return Ok(false); }
//!         self.0.push(k);
//!         Ok(true)
//!     }
//! }
//!
//! let signer = Ed25519Signer::from_seed(&SecretSeed::from_bytes([9; 32]));
//! let now_ms = 1_793_786_400_000;
//! let req = Request::new("POST", "https://relay.example/fed/v1/inbox").body(b"{}");
//! let signed = sign_request(&req, &signer, "key-1", "nonce-1", now_ms, &SignRequestOptions::new())
//!     .unwrap();
//!
//! let headers = [
//!     ("Signature-Input", signed.signature_input.as_str()),
//!     ("Signature", signed.signature.as_str()),
//!     ("Content-Digest", signed.content_digest.as_str()),
//! ];
//! let received = req.headers(&headers);
//! let resolver = OneKey(ResolvedKey::new(signer.public_key(), KeyKind::Device));
//! let mut nonces = Seen::default();
//! let opts = VerifyRequestOptions::new();
//! let ok = verify_request(&received, &resolver, &mut nonces, now_ms, &opts, &Ed25519Verifier)
//!     .unwrap();
//! assert_eq!(ok.keyid, "key-1");
//! // The same request again is a replay.
//! let again = verify_request(&received, &resolver, &mut nonces, now_ms, &opts, &Ed25519Verifier);
//! assert_eq!(again.unwrap_err().reason().unwrap().as_str(), "replay");
//! ```

mod base;
mod batch;
mod digest;
mod header;
mod sign;
mod uri;
mod verify;

pub use base::build_signature_base;
pub use batch::{
    sign_relay_batch, RelayBatch, RelayBatchError, SignedRelayBatch, MAX_RELAY_BATCH_ENVELOPES,
    MAX_RELAY_BATCH_ID_UNITS,
};
pub use digest::{compute_content_digest, verify_content_digest};
pub use sign::{generate_nonce, sign_request, SignRequestOptions, SignedRequestHeaders};
pub use verify::{verify_request, VerifiedRequest, VerifyRequestOptions};

use classrupted_crypto::PublicKey;
use classrupted_types::ErrorCode;
use core::fmt;

pub use classrupted_types::limits::{
    MAX_SIGNATURE_HEADER_BYTES, MAX_SIGNATURE_INPUT_HEADER_BYTES, NONCE_TTL_SEC, RELAY_REQUEST_TAG,
    REQUEST_WINDOW_SEC,
};

/// A received (or to-be-signed) HTTP request, as far as the signature covers it.
///
/// Header names are matched case-insensitively. A name that appears more than once (in any
/// spelling) is treated as absent, so an ambiguous request cannot be made to verify.
#[derive(Clone, Copy, Debug)]
#[non_exhaustive]
pub struct Request<'a> {
    /// HTTP method, as received (the signature base upper-cases it).
    pub method: &'a str,
    /// The absolute request target URI, exactly as signed (see the module docs on URI handling).
    ///
    /// # Security: do not rebuild this from the request
    ///
    /// `@target-uri` is what binds a signature to *this* verifier (CRP-SIG-043): a request signed
    /// for relay A must not verify at relay B. That binding only holds if the verifier passes
    /// **its own canonical destination URI**, fixed by its configuration (for example
    /// `https://relay-b.example/fed/v1/inbox`). Never assemble it from what the request says about
    /// itself: the `Host` header, `X-Forwarded-Host`/`Forwarded`, an absolute-form request line or
    /// the scheme a reverse proxy reports are all chosen by the sender. A verifier that builds the
    /// URI from the `Host` header verifies a request signed for any other relay as long as the
    /// attacker sets `Host` to the signed value, which makes the cross-relay replay protection
    /// void. When signing, `target_uri` is the destination the *sender* is about to contact.
    pub target_uri: &'a str,
    /// Header `(name, value)` pairs.
    pub headers: &'a [(&'a str, &'a str)],
    /// The request body (empty if none).
    pub body: &'a [u8],
}

impl<'a> Request<'a> {
    /// A request with no headers and an empty body.
    pub const fn new(method: &'a str, target_uri: &'a str) -> Self {
        Self {
            method,
            target_uri,
            headers: &[],
            body: &[],
        }
    }

    /// Sets the headers.
    #[must_use]
    pub const fn headers(mut self, headers: &'a [(&'a str, &'a str)]) -> Self {
        self.headers = headers;
        self
    }

    /// Sets the body.
    #[must_use]
    pub const fn body(mut self, body: &'a [u8]) -> Self {
        self.body = body;
        self
    }

    /// The value of header `name` (case-insensitive), or `None` if absent or ambiguous.
    pub fn header(&self, name: &str) -> Option<&'a str> {
        let name_ascii = name.is_ascii();
        let target_non_ascii = (!name_ascii).then(|| name.to_lowercase());
        let mut found: Option<&'a str> = None;
        for (k, v) in self.headers {
            let matches = if name_ascii && k.is_ascii() {
                k.eq_ignore_ascii_case(name)
            } else if let Some(ref target) = target_non_ascii {
                k.to_lowercase() == *target
            } else {
                k.to_lowercase() == name.to_lowercase()
            };
            if matches {
                if found.is_some() {
                    return None;
                }
                found = Some(v);
            }
        }
        found
    }
}

/// Which signing profile a request claims or a verifier requires (CRP-SIG-050..052).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Default)]
#[non_exhaustive]
pub enum RequestProfile {
    /// Device requests: carry `expires` and `tag="classrup/relay-request/v1"`; the key must be a
    /// device key. This is the signing default.
    #[default]
    Device,
    /// Relay-to-relay requests: no `tag`; `expires` only if requested; the key must be a peer
    /// relay key.
    Relay,
}

/// What a [`KeyResolver`] knows about a key id.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub enum KeyKind {
    /// A device key.
    Device,
    /// A key of a peer relay.
    PeerRelay,
}

impl KeyKind {
    /// `"device"` or `"peer_relay"`, as in the canonical implementation.
    pub const fn as_str(self) -> &'static str {
        match self {
            KeyKind::Device => "device",
            KeyKind::PeerRelay => "peer_relay",
        }
    }
}

/// A resolved verification key.
#[derive(Clone, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub struct ResolvedKey {
    /// The Ed25519 public key.
    pub public_key: PublicKey,
    /// Which role the key has.
    pub kind: KeyKind,
}

impl ResolvedKey {
    /// A resolved key.
    pub const fn new(public_key: PublicKey, kind: KeyKind) -> Self {
        Self { public_key, kind }
    }
}

/// The key lookup failed (storage error, timeout). Distinct from "no such key" (`Ok(None)`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ResolveError;

impl fmt::Display for ResolveError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("key resolution failed")
    }
}

impl core::error::Error for ResolveError {}

/// Maps a `keyid` to a verification key. Injected by the caller; the library holds no key store.
pub trait KeyResolver {
    /// `Ok(Some(key))` if known, `Ok(None)` if unknown, `Err` if the lookup itself failed.
    fn resolve(&self, keyid: &str) -> Result<Option<ResolvedKey>, ResolveError>;
}

impl<F> KeyResolver for F
where
    F: Fn(&str) -> Result<Option<ResolvedKey>, ResolveError>,
{
    fn resolve(&self, keyid: &str) -> Result<Option<ResolvedKey>, ResolveError> {
        self(keyid)
    }
}

/// The nonce store is unavailable. The request is rejected (fail closed) with
/// [`ErrorCode::DependencyUnavailable`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct NonceStoreError;

impl fmt::Display for NonceStoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("nonce store unavailable")
    }
}

impl core::error::Error for NonceStoreError {}

/// Replay memory for `(keyid, nonce)` pairs (CRP-SIG-061, CRP-SIG-062). Injected by the caller;
/// the library keeps no global state.
///
/// Contract (the semantics of the canonical in-memory store): if an unexpired entry for
/// `(keyid, nonce)` exists, return `Ok(false)` and change nothing; otherwise record the pair
/// until `expires_at_ms` and return `Ok(true)`. An entry whose expiry is `<= now_ms` is expired
/// and may be replaced. The check and the insert MUST be one atomic step.
///
/// # Keying the store
///
/// Key on the **pair**, as a tuple or with an unambiguous encoding (a length prefix on each part,
/// or two columns of a composite primary key). Do not concatenate the two strings with or without
/// a separator: `keyid` and `nonce` are attacker-chosen text that this library only requires to
/// be non-empty and within the header size; control characters, `:`, `|` and every other
/// separator character can occur in either, so `("a", "b:c")` and `("a:b", "c")` would collide
/// under `format!("{keyid}:{nonce}")`. A collision lets one signer's nonce suppress another
/// signer's request (a denial of service), or lets a replay through if the encoding is lossy in
/// the other direction. Bound the store's size and fail closed (return `Ok(false)` or `Err`) when
/// it is full (CRP-SIG-062).
pub trait NonceStore {
    /// Atomic check-and-insert. `expires_at_ms` is `created * 1000 + 600_000`.
    fn check_and_insert(
        &mut self,
        keyid: &str,
        nonce: &str,
        now_ms: i64,
        expires_at_ms: i64,
    ) -> Result<bool, NonceStoreError>;
}

/// Outcome label of a failed verification (the `outcome` metric label of the canonical
/// implementation).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub enum RequestOutcome {
    /// Rejected as malformed, mis-profiled, unknown key or bad signature.
    Invalid,
    /// Outside the 300 s created window or past `expires`.
    Stale,
    /// `(keyid, nonce)` seen before.
    Replayed,
}

impl RequestOutcome {
    /// `"invalid"`, `"stale"` or `"replayed"`.
    pub const fn as_str(self) -> &'static str {
        match self {
            RequestOutcome::Invalid => "invalid",
            RequestOutcome::Stale => "stale",
            RequestOutcome::Replayed => "replayed",
        }
    }
}

macro_rules! request_reasons {
    ($( $(#[$m:meta])* $variant:ident => $s:literal ),+ $(,)?) => {
        /// Diagnostic reason of a request-signature failure (`requestReasons` of
        /// `protocol/schemas/error-codes.json`). Many failures have no reason, exactly as in the
        /// canonical implementation. Never expose a reason to the requester as an oracle.
        #[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
        #[non_exhaustive]
        pub enum RequestReason {
            $( $(#[$m])* $variant, )+
        }

        impl RequestReason {
            /// Every reason.
            pub const ALL: &'static [RequestReason] = &[ $( RequestReason::$variant, )+ ];

            /// The stable slug.
            pub const fn as_str(self) -> &'static str {
                match self { $( RequestReason::$variant => $s, )+ }
            }
        }
    };
}

impl RequestReason {
    /// The outcome label a failure with this reason carries.
    pub const fn outcome(self) -> RequestOutcome {
        match self {
            RequestReason::CreatedWindow | RequestReason::Expired => RequestOutcome::Stale,
            RequestReason::Replay => RequestOutcome::Replayed,
            _ => RequestOutcome::Invalid,
        }
    }
}

request_reasons! {
    /// `tag` present or required without `expires`.
    MissingExpires => "missing_expires",
    /// `|now - created| > 300 s`.
    CreatedWindow => "created_window",
    /// `expires` not in `(created, created + 300]`.
    ExpiresBound => "expires_bound",
    /// `now` is past `expires`.
    Expired => "expired",
    /// `Content-Digest` missing, malformed or different from the body digest.
    ContentDigest => "content_digest",
    /// The key resolver failed.
    KeyResolution => "key_resolution",
    /// The key resolver knows no such key.
    UnknownKey => "unknown_key",
    /// The key's kind is not allowed for the required profile.
    ProfileKeyMismatch => "profile_key_mismatch",
    /// `tag` is not allowed for the resolved key's kind.
    TagKeyMismatch => "tag_key_mismatch",
    /// A device key signed without the required `tag`.
    MissingDeviceTag => "missing_device_tag",
    /// Strict Ed25519 verification of the rebuilt base failed.
    BadSignature => "bad_signature",
    /// `(keyid, nonce)` seen within the nonce memory.
    Replay => "replay",
}

/// A failed request-signature operation.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RequestError {
    code: ErrorCode,
    reason: Option<RequestReason>,
    outcome: RequestOutcome,
}

impl RequestError {
    pub(crate) const fn invalid(reason: Option<RequestReason>) -> Self {
        Self {
            code: ErrorCode::FederationRequestSignatureInvalid,
            reason,
            outcome: RequestOutcome::Invalid,
        }
    }

    pub(crate) const fn stale(reason: RequestReason) -> Self {
        Self {
            code: ErrorCode::FederationRequestSignatureInvalid,
            reason: Some(reason),
            outcome: RequestOutcome::Stale,
        }
    }

    pub(crate) const fn replayed() -> Self {
        Self {
            code: ErrorCode::FederationRequestSignatureInvalid,
            reason: Some(RequestReason::Replay),
            outcome: RequestOutcome::Replayed,
        }
    }

    pub(crate) const fn dependency_unavailable() -> Self {
        Self {
            code: ErrorCode::DependencyUnavailable,
            reason: None,
            outcome: RequestOutcome::Invalid,
        }
    }

    /// The protocol error code.
    pub const fn code(&self) -> ErrorCode {
        self.code
    }

    /// The diagnostic reason, if the failure has one.
    pub const fn reason(&self) -> Option<RequestReason> {
        self.reason
    }

    /// The outcome label.
    pub const fn outcome(&self) -> RequestOutcome {
        self.outcome
    }
}

impl fmt::Display for RequestError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.code.as_str())?;
        if let Some(r) = self.reason {
            write!(f, " ({})", r.as_str())?;
        }
        Ok(())
    }
}

impl core::error::Error for RequestError {}

/// JavaScript `String.prototype.trim` whitespace: the Unicode `White_Space` set minus U+0085, plus
/// U+FEFF. The canonical implementation trims with it, so this crate must too.
pub(crate) fn trim_js(s: &str) -> &str {
    s.trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
}

/// Length in UTF-16 code units (JavaScript `string.length`).
pub(crate) fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}
