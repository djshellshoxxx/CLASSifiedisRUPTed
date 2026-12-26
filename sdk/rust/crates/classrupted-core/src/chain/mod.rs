//! Chain and replication rules of CR-PROTO-0003 CRP-ENV-070..073 (CTR-FED-001 FED-3, FED-8,
//! FED-9; module spec `11_Federation` mod_dedup).
//!
//! Everything here is a pure decision over state the caller owns. Time is a parameter, nothing is
//! stored, and no function reads a `payload`.
//!
//! * [`decide`] places one verified envelope: duplicate, held on fork, fork, anchor, next,
//!   backfill, reanchor or buffer, in that precedence.
//! * [`drain`], [`expired`] and [`verify_chain`] order, release (with `chainGap`) and audit
//!   buffered or stored envelopes of chains.
//! * [`tombstone_effect`], [`check_record_time`] and [`supersedes`] are the record rules of
//!   CRP-ENV-072 and CRP-ENV-073.
//! * [`json`] is the JSON boundary shared by the WASM binding and the conformance runner.
//!
//! A chain is `(author, signerKey, ext.stream)`. `signerKey` is the `did:key` that verified the
//! signature (`ext.signerKey`, else `author`; CRP-ENV-014). Chains detect equivocation and order
//! delivery; they never gate acceptance.
//!
//! None of this establishes that `signerKey` may sign for `author` (CRP-ENV-074, OD-03).

mod decide;
pub mod json;
mod order;
mod record;

pub use decide::{
    decide, evict, BufferedEntry, ChainHead, ChainView, ContinuityStub, DecideContext, Decision,
    ForkNotice, ForkReason, OpenForks, PrevMismatch,
};
pub use order::{
    continuity_stub, drain, expired, missing_ranges, verify_chain, ChainFetch, ChainReport,
    DrainResult, ExpiredOptions, ExpiredResult, MonotonicClock, Segment,
};
pub use record::{
    check_record_time, pending_tombstone_admissible, stub_retention_until_ms, supersedes,
    tombstone_effect, PendingTombstones, Receiver, RecordTimeError, RecordVersion, TombstoneEffect,
    TombstoneError, TombstoneStatement, MAX_FUTURE_SKEW_MS, MAX_PENDING_TOMBSTONES_PER_ISSUER,
    MAX_PENDING_TOMBSTONES_PER_TENANT, MIN_STUB_RETENTION_MS, RELAY_REMOVAL_TYPE, TOMBSTONE_TYPE,
};

use crate::envelope::Envelope;
use crate::error::EnvelopeError;
use crate::policy::VerifyOptions;
use crate::verify::{verify_envelope, VerifiedEnvelope};
use alloc::format;
use alloc::string::{String, ToString};
use alloc::vec::Vec;
use classrupted_codec::Value;
use classrupted_crypto::Verifier;
use core::fmt;

/// Longest time an envelope waits for a missing predecessor before release with `chainGap`.
pub const GAP_BUFFER_WINDOW_MS: i64 = 86_400_000;
/// Largest number of missing `seq` values ahead of the head that is still buffered.
pub const MAX_GAP_AHEAD: u64 = 100;
/// Buffered envelopes per author with history.
pub const MAX_BUFFERED_PER_HISTORY_AUTHOR: usize = 50;
/// Buffered envelopes per freshly anchored author.
pub const MAX_BUFFERED_PER_FRESH_AUTHOR: usize = 5;
/// An author anchored for less than this may still count as fresh.
pub const FRESH_AUTHOR_AGE_MS: i64 = 86_400_000;
/// An author with at least this many accepted envelopes is not fresh.
pub const FRESH_AUTHOR_MIN_ACCEPTED: u64 = 10;
/// Buffered envelopes per source (peer relay, device key or mailbox).
pub const MAX_BUFFERED_PER_SOURCE: usize = 500;
/// Buffered envelopes per tenant or vault.
pub const MAX_BUFFERED_PER_TENANT: usize = 5_000;
/// Buffered envelopes of freshly anchored authors per tenant.
pub const MAX_FRESH_SHARE_PER_TENANT: usize = 1_000;
/// Largest `seq` a chain tracks (2^53 - 1).
pub const MAX_CHAIN_SEQ: u64 = 9_007_199_254_740_991;

/// The identity of one chain.
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct ChainKey {
    /// `author` principal.
    pub author: String,
    /// The `did:key` that signed (`ext.signerKey`, else `author`).
    pub signer_key: String,
    /// `ext.stream`.
    pub stream: String,
}

impl ChainKey {
    /// `author|signerKey|stream`, the key of per-chain maps.
    pub fn joined(&self) -> String {
        format!("{}|{}|{}", self.author, self.signer_key, self.stream)
    }
}

/// One invalid member of a chain input.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ChainFieldIssue {
    /// Member path.
    pub path: &'static str,
    /// Stable issue code.
    pub code: &'static str,
}

/// Which buffer cap refused an envelope.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub enum BufferFullReason {
    /// Per author.
    AuthorCap,
    /// Per source.
    SourceCap,
    /// Per tenant.
    TenantCap,
    /// The tenant share of freshly anchored authors.
    FreshShareCap,
}

impl BufferFullReason {
    /// Stable slug.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::AuthorCap => "author_cap",
            Self::SourceCap => "source_cap",
            Self::TenantCap => "tenant_cap",
            Self::FreshShareCap => "fresh_share_cap",
        }
    }
}

/// Why a chain operation refused its input.
#[derive(Clone, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub enum ChainError {
    /// The envelope did not verify.
    Envelope(EnvelopeError),
    /// `VALIDATION_FAILED`: chain metadata or a chain input is out of range.
    Invalid(Vec<ChainFieldIssue>),
    /// `FEDERATION_BUFFER_FULL` (retryable).
    BufferFull {
        /// Which cap.
        reason: BufferFullReason,
        /// The cap's value.
        cap: usize,
    },
}

impl ChainError {
    /// The stable protocol error code.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Envelope(e) => e.code().as_str(),
            Self::Invalid(_) => "VALIDATION_FAILED",
            Self::BufferFull { .. } => "FEDERATION_BUFFER_FULL",
        }
    }

    /// A single invalid member.
    pub(crate) fn invalid(path: &'static str, code: &'static str) -> Self {
        Self::Invalid(alloc::vec![ChainFieldIssue { path, code }])
    }
}

impl fmt::Display for ChainError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Envelope(e) => fmt::Display::fmt(e, f),
            Self::Invalid(fields) => {
                f.write_str(self.code())?;
                for i in fields {
                    write!(f, " [{}: {}]", i.path, i.code)?;
                }
                Ok(())
            }
            Self::BufferFull { reason, cap } => {
                write!(f, "{} ({}, cap {cap})", self.code(), reason.as_str())
            }
        }
    }
}

impl core::error::Error for ChainError {}

impl From<EnvelopeError> for ChainError {
    fn from(e: EnvelopeError) -> Self {
        Self::Envelope(e)
    }
}

/// The chain metadata of one verified envelope: the only input of [`decide`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ChainLink {
    cid: String,
    key: ChainKey,
    seq: u64,
    prev: Option<String>,
}

impl ChainLink {
    /// Builds a link from metadata the caller **already verified** (for example rows read back
    /// from its own store). Untrusted envelopes go through [`verify_chain_envelope`].
    ///
    /// Requires a non-empty `cid`, chain key and `seq` in `1..=2^53-1`, with `prev` absent
    /// exactly when `seq` is 1.
    pub fn assume_verified(
        cid: impl Into<String>,
        key: ChainKey,
        seq: u64,
        prev: Option<String>,
    ) -> Result<Self, ChainError> {
        let cid = cid.into();
        let mut fields = Vec::new();
        let mut require = |ok: bool, path, code| {
            if !ok {
                fields.push(ChainFieldIssue { path, code });
            }
        };
        require(!cid.is_empty(), "cid", "required");
        require(!key.author.is_empty(), "author", "required");
        require(!key.signer_key.is_empty(), "ext.signerKey", "required");
        require(!key.stream.is_empty(), "ext.stream", "required");
        if seq == 0 || seq > MAX_CHAIN_SEQ {
            require(false, "seq", "invalid_seq");
        } else if seq == 1 {
            require(prev.is_none(), "prev", "seq_1_must_have_null_prev");
        } else {
            require(
                prev.as_deref().is_some_and(|p| !p.is_empty()),
                "prev",
                "prev_required_after_seq_1",
            );
        }
        if fields.is_empty() {
            Ok(Self {
                cid,
                key,
                seq,
                prev,
            })
        } else {
            Err(ChainError::Invalid(fields))
        }
    }

    /// The content id.
    pub fn cid(&self) -> &str {
        &self.cid
    }

    /// The chain this envelope belongs to.
    pub fn key(&self) -> &ChainKey {
        &self.key
    }

    /// Position in the chain.
    pub fn seq(&self) -> u64 {
        self.seq
    }

    /// `cid` of the predecessor; `None` at `seq` 1.
    pub fn prev(&self) -> Option<&str> {
        self.prev.as_deref()
    }
}

/// Verifies an envelope (VS01..VS12) and returns its chain link, so that [`decide`] cannot be fed
/// metadata of an envelope that did not verify.
pub fn verify_chain_envelope<V: Verifier + ?Sized>(
    envelope: &Envelope,
    options: &VerifyOptions,
    verifier: &V,
) -> Result<(ChainLink, VerifiedEnvelope), ChainError> {
    let verified = verify_envelope(envelope, options, verifier)?;
    let stream = envelope
        .ext()
        .and_then(|e| e.get("stream"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let seq = match envelope.get("seq") {
        // `verify_envelope` established an integer >= 1; only its magnitude is open here.
        Some(Value::Number(n)) if *n <= MAX_CHAIN_SEQ as f64 => *n as u64,
        _ => 0,
    };
    let prev = envelope
        .get("prev")
        .and_then(Value::as_str)
        .map(ToString::to_string);
    let key = ChainKey {
        author: verified.author.clone(),
        signer_key: verified.signer_key.clone(),
        stream: stream.to_string(),
    };
    let link = ChainLink::assume_verified(verified.cid.clone(), key, seq, prev)?;
    Ok((link, verified))
}
