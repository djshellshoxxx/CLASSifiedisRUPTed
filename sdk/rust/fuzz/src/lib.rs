//! Fuzz invariants for the ClassRupted Rust SDK.
//!
//! One public function per fuzz target (`fuzz_targets/<name>.rs` is a three-line shim around it) so the
//! same code runs under libFuzzer (nightly, `cargo +nightly fuzz run <name>`) and under plain
//! `cargo test --no-default-features` (corpus and regression replay, `tests/replay.rs`). A violated
//! invariant is an `assert!`/`panic!`, which libFuzzer reports as a crash.
//!
//! This crate is not shipped and is not a member of the `sdk/rust` workspace; the workspace lints
//! (no `unwrap`, no indexing) deliberately do not apply: a failing assertion is the point.
#![forbid(unsafe_code)]

mod codec;
mod crypto;
mod envelope;
mod matching;
mod parser;
mod reader;
mod request;
mod stubs;

pub use codec::{base64url_roundtrip, codec_parse};
pub use crypto::{did_key, ed25519_verify};
pub use envelope::envelope_verify;
pub use matching::{cycle_discover, local_match};
pub use parser::parser_registry;
pub use reader::Reader;
pub use request::request_verify;

/// A target: its name and invariant function.
pub type Target = (&'static str, fn(&[u8]));

/// Every target by name, for replay.
pub const TARGETS: &[Target] = &[
    ("codec_parse", codec_parse),
    ("base64url_roundtrip", base64url_roundtrip),
    ("did_key", did_key),
    ("ed25519_verify", ed25519_verify),
    ("envelope_verify", envelope_verify),
    ("request_verify", request_verify),
    ("cycle_discover", cycle_discover),
    ("local_match", local_match),
    ("parser_registry", parser_registry),
];
