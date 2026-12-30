//! `classrupted-sdk`: the semver-stable entry point to the portable ClassRupted protocol
//! implementation.
//!
//! The facade only re-exports; all logic lives in the focused crates:
//!
//! | Module | Crate | What |
//! |---|---|---|
//! | [`types`] | `classrupted-types` | protocol limits, [`ErrorCode`](types::ErrorCode) catalog, version |
//! | [`codec`] | `classrupted-codec` | strict JSON parse, RFC 8785 canonical JSON, base64url |
//! | [`crypto`] | `classrupted-crypto` | `Hasher`/`Verifier`/`Signer`/`Rng` traits, SHA-256, `did:key`, strict Ed25519 |
//! | [`envelope`] | `classrupted-core` | signed protocol envelope: build, sign, verify (VS01..VS12), RFC 9421 request signatures |
//! | [`chain`] | `classrupted-core` | chain placement, dedup, gap buffer, tombstone and record-time rules |
//! | [`matching`] | `classrupted-matching` (feature `matching`) | bounded cycle discovery (`cycle`, incl. `prepared`, `weighted`, `wire`), local filter matcher (`local`, incl. `prepared`), relevance/fairness ranking (`ranking`, incl. `relevance`, `fairness`, `wire`) |
//! | [`parser_api`] | `classrupted-parser-api` (feature `parser-api`) | parser/ingest trait contracts (`MemoryBudget`, `ParserStageAdapter`, pipelines) and CRP-IP-004 `validated_parse` strict validation & pipeline helpers (`ValidationOptions`, `validate_pipeline_outcome`, `run_and_validate_pipeline_strict`, `provenance_ext_object`) |
//!
//! # Design contract
//!
//! * No global state, clock, RNG, storage or transport: callers inject them through traits.
//! * `no_std` + `alloc`; `std` only forwards feature flags. No `unsafe` anywhere in the SDK.
//! * Every untrusted-input entry point returns a typed error carrying a stable
//!   [`ErrorCode`](types::ErrorCode); none panics.
//! * Behaviour follows the normative specifications `protocol/specifications/CR-PROTO-*`; where the
//!   TypeScript app differs the spec records a numbered known divergence and the SDK offers a
//!   [`Profile`](envelope::Profile) (`Compat` reproduces the TypeScript verdicts, `Portable` is
//!   the spec-strict reading).
//!
//! # Example: sign and verify an envelope
//!
//! ```
//! # #[cfg(feature = "ed25519")] {
//! use classrupted_sdk::codec::Value;
//! use classrupted_sdk::crypto::ed25519::{Ed25519Signer, Ed25519Verifier};
//! use classrupted_sdk::crypto::{did_from_public_key, SecretSeed, Signer};
//! use classrupted_sdk::envelope::{sign_envelope, verify_envelope, EnvelopeDraft, SignOptions, VerifyOptions};
//!
//! // Demo seed only. Real keys come from your key store; never hard-code them.
//! let signer = Ed25519Signer::from_seed(&SecretSeed::from_bytes([7; 32]));
//! let author = did_from_public_key(&signer.public_key());
//! let draft = EnvelopeDraft::new("example/v1", author.clone(), "2026-11-04T10:00:00.000Z", 1, Value::Null);
//! let env = sign_envelope(&draft, &signer, None, &SignOptions::new())?;
//! let verified = verify_envelope(&env, &VerifyOptions::new(0), &Ed25519Verifier)?;
//! assert_eq!(verified.author, author);
//! # }
//! # Ok::<(), classrupted_sdk::envelope::EnvelopeError>(())
//! ```
//!
//! # Features
//!
//! `std` (default), `ed25519` (default), `matching` (default), `parser-api` (default), `nfc`.
//! See `sdk/rust/docs/COMPATIBILITY.md` for the platform and feature matrix.
#![no_std]
#![forbid(unsafe_code)]

#[cfg(feature = "parser-api")]
extern crate alloc;

#[cfg(feature = "parser-api")]
mod validated_parse;

/// Protocol limits, the stable error-code catalog and the protocol version.
pub mod types {
    pub use classrupted_types::*;
}

/// Strict JSON parsing, RFC 8785 canonical JSON and canonical-only base64url.
pub mod codec {
    pub use classrupted_codec::*;
}

/// Crypto traits and primitives (SHA-256, `did:key`, strict Ed25519 behind feature `ed25519`).
pub mod crypto {
    pub use classrupted_crypto::*;
}

/// Signed protocol envelope and RFC 9421 request signatures (crate `classrupted-core`).
pub mod envelope {
    pub use classrupted_core::*;
}

/// Chain, dedup and record rules (CR-PROTO-0003 CRP-ENV-070..073): pure decisions over
/// caller-owned state with injected time.
pub mod chain {
    pub use classrupted_core::chain::*;
}

/// Bounded cycle discovery (`prepared`, `weighted`, `wire`), local filter matcher (`prepared`),
/// and relevance/fairness ranking (`relevance`, `fairness`, `wire`).
#[cfg(feature = "matching")]
pub mod matching {
    pub use classrupted_matching::*;
}

/// Parser/ingest trait contracts and the CRP-IP-004 host-side strict validation & pipeline bridge.
/// No parsing algorithms are provided.
#[cfg(feature = "parser-api")]
pub mod parser_api {
    pub use crate::validated_parse::{
        run_and_validate_parser, run_and_validate_pipeline_strict, run_and_validate_pipeline_with,
        run_and_validate_registry_with, validate_parse_outcome, validate_parse_outcome_with,
        validate_pipeline_outcome, ParseValidationError, SchemaCheck, ValidatedDocument,
        ValidationOptions,
    };
    pub use classrupted_parser_api::*;
}

/// The protocol version this SDK implements.
pub use classrupted_types::PROTOCOL_VERSION;
