//! Signed relay-to-relay inbox batches (`POST /fed/v1/inbox`, CTR-FED-001 FED-5 and FED-10).
//!
//! The body is the canonical JSON of `{"batchId": .., "envelopes": [..]}` and the request is
//! signed with the relay profile (CRP-SIG-051) using `nonce = batchId`.

use super::{
    sign_request, utf16_len, Request, RequestError, RequestProfile, SignRequestOptions,
    SignedRequestHeaders,
};
use crate::envelope::Envelope;
use crate::error::EnvelopeError;
use crate::policy::VerifyOptions;
use alloc::string::String;
use alloc::vec::Vec;
use classrupted_codec::{canonicalize, CanonOptions, Value};
use classrupted_crypto::Signer;
use classrupted_types::{ErrorCode, Limits};
use core::fmt;

/// Largest number of envelopes in one inbox batch.
pub const MAX_RELAY_BATCH_ENVELOPES: usize = 100;
/// Largest `batchId`, in UTF-16 code units (the receiver's `string.length`).
pub const MAX_RELAY_BATCH_ID_UNITS: usize = 128;

/// The unsigned content of one inbox batch.
#[derive(Clone, Copy, Debug)]
#[non_exhaustive]
pub struct RelayBatch<'a> {
    /// The receiving relay's canonical inbox URI, exactly as it is configured there.
    pub target_uri: &'a str,
    /// Batch id; also the request nonce, so it must be fresh for every new batch.
    pub batch_id: &'a str,
    /// Wire JSON text of each signed envelope, in delivery order.
    pub envelopes: &'a [&'a str],
    /// Optional `expires`, as seconds after `created` (`1..=300`).
    pub expires_in_sec: Option<u64>,
}

impl<'a> RelayBatch<'a> {
    /// A batch without `expires`.
    pub const fn new(target_uri: &'a str, batch_id: &'a str, envelopes: &'a [&'a str]) -> Self {
        Self {
            target_uri,
            batch_id,
            envelopes,
            expires_in_sec: None,
        }
    }

    /// Sets the signature lifetime in seconds.
    #[must_use]
    pub const fn expires_in_sec(mut self, seconds: u64) -> Self {
        self.expires_in_sec = Some(seconds);
        self
    }
}

/// A ready-to-send `POST`: put `headers` and `body` on the request unchanged.
#[derive(Clone, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub struct SignedRelayBatch {
    /// Canonical JSON body (UTF-8).
    pub body: String,
    /// `Signature-Input`, `Signature` and `Content-Digest`.
    pub headers: SignedRequestHeaders,
}

/// Why a batch could not be built.
#[derive(Clone, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub enum RelayBatchError {
    /// `batchId` is empty or longer than [`MAX_RELAY_BATCH_ID_UNITS`].
    InvalidBatchId,
    /// No envelopes.
    Empty,
    /// More than [`MAX_RELAY_BATCH_ENVELOPES`] envelopes.
    TooMany,
    /// One item is not an envelope object within the protocol limits (signatures are not
    /// checked here; the receiving inbox verifies them).
    Envelope {
        /// Position in the batch.
        index: usize,
        /// The parser's verdict.
        error: EnvelopeError,
    },
    /// The request could not be signed (see [`sign_request`]).
    Signing(RequestError),
}

impl RelayBatchError {
    /// The stable protocol error code.
    pub fn code(&self) -> ErrorCode {
        match self {
            Self::InvalidBatchId | Self::Empty | Self::TooMany => ErrorCode::ValidationFailed,
            Self::Envelope { error, .. } => error.code(),
            Self::Signing(e) => e.code(),
        }
    }

    /// A stable slug, where the failure has one.
    pub fn reason(&self) -> Option<&'static str> {
        match self {
            Self::InvalidBatchId => Some("invalid_batch_id"),
            Self::Empty => Some("empty_batch"),
            Self::TooMany => Some("batch_too_large"),
            Self::Envelope { error, .. } => error.reason().map(|r| r.as_str()),
            Self::Signing(e) => e.reason().map(|r| r.as_str()),
        }
    }
}

impl fmt::Display for RelayBatchError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Envelope { index, error } => write!(f, "envelope {index}: {error}"),
            Self::Signing(e) => fmt::Display::fmt(e, f),
            _ => {
                f.write_str(self.code().as_str())?;
                if let Some(r) = self.reason() {
                    write!(f, " ({r})")?;
                }
                Ok(())
            }
        }
    }
}

impl core::error::Error for RelayBatchError {}

/// Builds the canonical body of `batch` and signs it with the relay profile.
///
/// `keyid` is the name under which the receiving relay has pinned `signer`'s public key; `now_ms`
/// is the injected clock. The key stays with `signer`: nothing is stored.
///
/// ```
/// use classrupted_core::request::{sign_relay_batch, RelayBatch};
/// use classrupted_crypto::ed25519::Ed25519Signer;
/// use classrupted_crypto::SecretSeed;
///
/// let signer = Ed25519Signer::from_seed(&SecretSeed::from_bytes([9; 32]));
/// let envelopes = [r#"{"v":1}"#];
/// let batch = RelayBatch::new("https://relay.example/fed/v1/inbox", "batch-1", &envelopes);
/// let signed = sign_relay_batch(&batch, &signer, "relay:a#k1", 1_793_786_400_000).unwrap();
/// assert_eq!(signed.body, r#"{"batchId":"batch-1","envelopes":[{"v":1}]}"#);
/// ```
pub fn sign_relay_batch<S: Signer + ?Sized>(
    batch: &RelayBatch<'_>,
    signer: &S,
    keyid: &str,
    now_ms: i64,
) -> Result<SignedRelayBatch, RelayBatchError> {
    if batch.batch_id.is_empty() || utf16_len(batch.batch_id) > MAX_RELAY_BATCH_ID_UNITS {
        return Err(RelayBatchError::InvalidBatchId);
    }
    if batch.envelopes.is_empty() {
        return Err(RelayBatchError::Empty);
    }
    if batch.envelopes.len() > MAX_RELAY_BATCH_ENVELOPES {
        return Err(RelayBatchError::TooMany);
    }

    let parse = VerifyOptions::new(0);
    let mut items: Vec<String> = Vec::with_capacity(batch.envelopes.len());
    for (index, text) in batch.envelopes.iter().enumerate() {
        let item = Envelope::parse_text(text, &parse)
            .and_then(|e| e.to_canonical_json(&Limits::PROTOCOL_DEFAULT))
            .map_err(|error| RelayBatchError::Envelope { index, error })?;
        items.push(item);
    }

    // Member order "batchId" < "envelopes": the whole text is its own canonical form.
    let id = canonicalize(
        &Value::String(String::from(batch.batch_id)),
        &CanonOptions::default(),
    )
    .map_err(|_| RelayBatchError::InvalidBatchId)?;
    let mut body = String::from("{\"batchId\":");
    body.push_str(&id);
    body.push_str(",\"envelopes\":[");
    body.push_str(&items.join(","));
    body.push_str("]}");

    let mut options = SignRequestOptions::new().profile(RequestProfile::Relay);
    if let Some(seconds) = batch.expires_in_sec {
        options = options.expires_in_sec(seconds);
    }
    let headers = sign_request(
        &Request::new("POST", batch.target_uri).body(body.as_bytes()),
        signer,
        keyid,
        batch.batch_id,
        now_ms,
        &options,
    )
    .map_err(RelayBatchError::Signing)?;
    Ok(SignedRelayBatch { body, headers })
}
