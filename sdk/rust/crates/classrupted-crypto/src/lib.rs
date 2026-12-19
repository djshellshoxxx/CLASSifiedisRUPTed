//! `classrupted-crypto` — traits, SHA-256, `did:key` and strict Ed25519 over audited libraries.
//! `no_std` + `alloc`; **no OS randomness, no clock, no global state**: randomness enters only
//! through the [`Rng`] trait supplied by the caller.
//!
//! * [`Hasher`], [`Verifier`], [`Signer`], [`Rng`] — the injection points.
//! * [`sha256`], [`sha256_base64url`], [`Sha256Hasher`] — SHA-256 (`sha2`).
//! * [`did_from_public_key`], [`public_key_from_did`] — Ed25519 `did:key` (multicodec `0xed01`,
//!   base58btc), strict and canonical-only like `primitives.ts` L72-109.
//! * [`ed25519`] (feature `ed25519`) — **strict** verification equivalent to the canonical TS
//!   verifier (`primitives.ts` L484-607), deterministic RFC 8032 signing from a seed, and a
//!   zeroize-on-drop [`SecretSeed`]. `ed25519-dalek`'s `verify_strict` is *necessary but not
//!   sufficient* here; see [`ed25519::verify_strict`] and `docs/SECURITY.md`.
//!
//! All failures are values ([`CryptoError`]); verification fails closed and never panics.
#![no_std]
#![forbid(unsafe_code)]
extern crate alloc;

mod base58;
mod did_key;
#[cfg(feature = "ed25519")]
pub mod ed25519;
mod error;
mod keys;
mod sha256;
mod traits;

#[cfg(feature = "ed25519")]
pub use did_key::public_key_from_did_strict;
pub use did_key::{did_from_public_key, public_key_from_did};
pub use error::{CryptoError, VerifyFailure};
pub use keys::{PublicKey, SecretSeed, Signature};
pub use sha256::{sha256, sha256_base64url, Sha256Hasher};
pub use traits::{Hasher, Rng, Signer, Verifier};
