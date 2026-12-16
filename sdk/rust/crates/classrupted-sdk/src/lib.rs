//! `classrupted-sdk` — Facade: re-exports the portable crates behind features. Semver surface for application developers.
//!
//! STUB: owner fills this crate; see `sdk/rust/docs/ARCHITECTURE.md` for the
//! responsibility, dependency policy and public-interface contract.
#![no_std]
#[cfg(feature = "std")]
extern crate std;
extern crate alloc;
