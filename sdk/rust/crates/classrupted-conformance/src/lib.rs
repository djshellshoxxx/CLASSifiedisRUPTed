//! `classrupted-conformance`: runs the ClassRupted protocol vectors against **any** implementation.
//!
//! The vectors under `protocol/test-vectors/` are implementation-independent; this crate is one
//! way to apply them:
//!
//! * [`manifest`]: the vector manifest and a loader that SHA-256-verifies every vector file;
//! * [`protocol`]: the JSON-Lines adapter protocol (`protocol/conformance/ADAPTER-PROTOCOL.md`);
//! * [`suites`]: one runner per vector suite, comparing adapter answers with vector expectations;
//! * [`builtin`]: an adapter backed by the Rust SDK crates (in-process);
//! * [`process`]: an adapter that spawns an external implementation (Python, Go, JS, C, ...);
//! * [`report`]: per-suite results (`total/passed/failed/skipped`) and the pass/fail rule.
//!
//! The `cr-conformance` binary wires them together:
//!
//! ```text
//! cr-conformance run --builtin
//! cr-conformance run --adapter -- python3 my_adapter.py
//! ```
//!
//! The crate also hosts the stress, concurrency and resource tests (`tests/stress_*.rs`). It is
//! never a dependency of the other crates.
#![forbid(unsafe_code)]

pub mod builtin;
pub mod manifest;
pub mod process;
pub mod protocol;
pub mod report;
pub mod suites;
pub mod util;

pub use builtin::BuiltinAdapter;
pub use manifest::{locate_vectors, Manifest, VectorError, VectorStore};
pub use process::ProcessAdapter;
pub use protocol::{Adapter, Answer, CallError, Profile, Request};
pub use report::{Report, RunSummary};
pub use suites::{run, Context, RunError, Selection, SUITES};
