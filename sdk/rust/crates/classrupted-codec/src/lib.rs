//! `classrupted-codec` — strict JSON parsing, RFC 8785 (JCS) canonicalization and canonical
//! base64url. Pure, deterministic, `no_std` + `alloc`, no dependencies beyond
//! `classrupted-types`, and no serde: the library owns its [`Value`] model.
//!
//! The behaviour is *equivalent to the canonical TypeScript implementation*
//! (`packages/security/src/cryptography/primitives.ts`) and is verified against it by
//! `tests/differential.rs` using vectors recorded from that code
//! (`protocol/test-vectors/crypto/codec-differential.json`).
//!
//! * [`parse_strict`] / [`parse_strict_bytes`] — strict RFC 8259 parser: rejects duplicate keys at
//!   any depth, lone surrogates, leading zeros, bad escapes, trailing tokens, non-finite numbers,
//!   excess depth/size; iterative, so adversarial nesting cannot overflow the stack.
//! * [`canonicalize`] — RFC 8785 JCS: members sorted by UTF-16 code units, ECMAScript number
//!   formatting, `JSON.stringify` string escaping.
//! * [`base64url`] / [`base64`] — unpadded canonical base64url, and padded standard base64 (used
//!   only by RFC 9421 `Signature` / `Content-Digest`).
//!
//! Numbers are IEEE-754 doubles, exactly like JavaScript: integers beyond 2^53 lose precision.
//! This is protocol behaviour (the canonical form of such numbers is what gets signed).
#![no_std]
#![forbid(unsafe_code)]
extern crate alloc;

mod b64;
pub mod base64;
pub mod base64url;
mod canonical;
mod error;
mod parse;
mod value;

pub use canonical::{canonicalize, canonicalize_bytes, cmp_utf16, number_to_string, CanonOptions};
pub use error::CodecError;
pub use parse::{parse_strict, parse_strict_bytes, BomPolicy, ParseOptions};
pub use value::{Object, Value};

/// Hard upper bound for `max_depth` options. The TS implementation has no such bound (it is
/// limited only by the JS stack); this crate bounds it so that recursive code paths (parsing,
/// canonical emission, signing, verification) have a known worst-case stack use. Larger values
/// yield [`CodecError::InvalidOption`].
///
/// "Known" means measured, not tiny: at depth 256 those operations need about 64 KiB of stack in
/// a release build and about 512 KiB in a debug build (x86_64), so a thread with a smaller stack
/// must keep `max_depth` lower (the default is 32). The bound does not cover the derived `Drop`,
/// `Clone`, `PartialEq` and `Debug` of a hand-built [`Value`]: only a depth of at most 256 is safe
/// for them on a small stack, and the caller has to enforce that when it builds the value (see
/// the "Nesting of hand-built values" section of [`Value`]).
pub const ABSOLUTE_MAX_DEPTH: usize = 256;
