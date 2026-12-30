//! `classrupted-audit` — offline verifier for hash-chained audit logs, signed checkpoints and
//! portable evidence files. `no_std` + `alloc`, no network, no clock, no global state.
//!
//! Implements `docs/protocol/AUDIT_EVIDENCE.md`. Two inputs decide the result: the evidence, which
//! is trusted for nothing, and a [`TrustPolicy`], which is the verifier's own statement of the
//! keys it pins and the checkpoints it obtained earlier through another channel.
//!
//! * [`verify_evidence`] — one evidence file in memory; [`EvidenceVerifier`] — the same in chunks.
//! * [`verify_legacy`] — a bare list of entries, with or without checkpoints.
//! * [`Report`] — the verdict; [`Report::to_canonical_json`] gives the same bytes for the same
//!   input on every platform and in the TypeScript implementation.
//! * [`inspect`] — what a file claims, **without verifying it**; [`hash_entry`] — one entry hash.
//!
//! What a result is worth is in [`Assurance`]. In short: hashes and links that agree prove nothing
//! about who wrote them, a pinned key proves the holder of that key signed them, and only a
//! checkpoint you kept yourself reveals that the holder of the key rewrote history.
//!
//! No panic, no unbounded recursion, and no record content in any error or report.
//!
//! ```
//! use classrupted_audit::{verify_evidence, TrustPolicy, Verdict};
//!
//! let report = verify_evidence(b"not evidence\n", &TrustPolicy::empty());
//! assert_eq!(report.verdict, Verdict::Failed);
//! ```
#![no_std]
#![forbid(unsafe_code)]
extern crate alloc;

mod chain;
mod checkpoint;
mod code;
mod container;
mod entry;
mod fields;
mod inspect;
mod legacy;
mod manifest;
mod policy;
mod report;
mod signature;
mod time;
mod verifier;

pub use checkpoint::Checkpoint;
pub use code::{Assurance, EvidenceFormat, FailureCode, Limitation, Verdict};
pub use container::EvidenceLimits;
pub use entry::{hash_entry, EntryError, EntryHash};
pub use inspect::{inspect, inspect_with_limits, Inspection};
pub use legacy::{verify_legacy, LegacyInputError, LegacyInputErrorKind};
pub use policy::{CheckpointSigner, PolicyError, TrustPolicy};
pub use report::{Counts, Failure, Report, SeqRange};
pub use verifier::{verify_evidence, verify_evidence_with_limits, EvidenceVerifier};

/// `schema` of an evidence manifest.
pub const EVIDENCE_SCHEMA: &str = "classrup.security.audit_evidence/v1";
/// `schema` of a checkpoint statement.
pub const CHECKPOINT_SCHEMA: &str = "classrup.security.audit_anchor/v1";
/// `schema` of a trust policy.
pub const TRUST_SCHEMA: &str = "classrup.security.audit_trust/v1";
/// `schema` of a report.
pub const REPORT_SCHEMA: &str = "classrup.security.audit_report/v1";

/// Compiles and runs the example in the README.
#[cfg(doctest)]
#[doc = include_str!("../README.md")]
struct Readme;
