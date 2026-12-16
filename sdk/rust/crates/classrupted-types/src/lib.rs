//! `classrupted-types` — protocol constants, numeric limits, the error-code catalog and version
//! types. Zero dependencies, `no_std`, no allocation.
//!
//! Every value in this crate is derived from the canonical TypeScript implementation (see the
//! `file:line` citations on each item) and is checked against it by `tests/ts_oracle.rs`, which
//! reads `protocol/test-vectors/crypto/ts-constants.json` (generated from the TS sources by
//! `protocol/test-vectors/crypto/gen/gen-ts-constants.mjs`).
//!
//! Limits are *protocol defaults*: library entry points take them as explicit parameters
//! ([`Limits`]) so callers (and tests) can tighten them.
#![no_std]
#![forbid(unsafe_code)]

mod error;
pub mod limits;
mod version;

pub use error::{ErrorCode, FieldErrorCode, UnknownErrorCode};
pub use limits::Limits;
pub use version::PROTOCOL_VERSION;
