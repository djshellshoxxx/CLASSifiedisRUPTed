//! # classrupted-core
//!
//! The signed protocol envelope of ClassRupted (CR-PROTO-0003) and request signatures
//! (CR-PROTO-0008): build, sign, content id, verify, with explicit limits and one
//! [`classrupted_types::ErrorCode`] per failure.
//!
//! * [`Envelope`] -- the typed envelope; [`Envelope::parse_bytes`] is the strict parser
//!   (pipeline steps VS01-VS03).
//! * [`cid_of`], [`signing_bytes`] -- the content id and the exact signed bytes.
//! * [`sign_envelope`] -- signing with an injected [`classrupted_crypto::Signer`]; deterministic,
//!   no clock, no randomness.
//! * [`verify_envelope_bytes`] / [`verify_envelope_text`] / [`verify_envelope`] -- the full
//!   VS01..VS12 pipeline, fail closed, first failing step wins.
//! * [`Profile`] -- the policy switch: `Compat` (default, byte-for-byte what the canonical
//!   TypeScript verifier accepts, including a leading UTF-8 BOM) or `Portable` (spec-strict).
//!   **New integrators SHOULD choose `Portable`**; `Compat` exists for parity with the legacy
//!   TypeScript application.
//! * [`chain`] -- chain, dedup and record rules (CRP-ENV-070..073): pure decisions with
//!   injected time.
//! * [`request`] -- RFC 9421 request signatures with an injected nonce store and key resolver.
//!
//! The crate is `no_std` + `alloc`, contains no `unsafe`, reads no clock and no entropy: time and
//! randomness are parameters.
//!
//! ## Example
//!
//! ```
//! use classrupted_core::{verify_envelope_bytes, VerifyOptions};
//! use classrupted_crypto::ed25519::Ed25519Verifier;
//!
//! let opts = VerifyOptions::new(1_793_786_400_000);
//! // Anything that is not a valid signed envelope is an error, never a panic.
//! assert!(verify_envelope_bytes(b"[]", &opts, &Ed25519Verifier).is_err());
//! ```
#![no_std]
#![forbid(unsafe_code)]

extern crate alloc;
#[cfg(feature = "std")]
extern crate std;

pub mod chain;
pub mod created_at;
mod envelope;
mod error;
mod ext;
mod policy;
pub mod request;
mod sign;
mod verify;

pub use envelope::{cid_of, signing_bytes, Envelope};
pub use error::{EnvelopeError, FieldIssue, Reason, VerifyStep};
pub use policy::{CreatedAtCheck, Profile, SignOptions, VerifyOptions, MAX_SAFE_INTEGER};
pub use sign::{sign_envelope, EnvelopeDraft};
pub use verify::{
    verify_envelope, verify_envelope_bytes, verify_envelope_text, CreatedAtStatus, NotChecked,
    PayloadPresence, VerifiedEnvelope, NOT_CHECKED,
};
