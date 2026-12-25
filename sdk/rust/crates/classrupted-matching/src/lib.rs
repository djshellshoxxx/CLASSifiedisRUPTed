//! `classrupted-matching` — portable, deterministic matching.
//!
//! * [`cycle`] — bounded discovery of barter cycles (Mutiny), a port of
//!   `packages/mutiny/src/cycle_matching/index.ts`.
//! * [`local`] — the BlindMatch local candidate matcher, a port of
//!   `packages/blindmatch/src/local_matching/matcher/index.ts`.
//!
//! Both are pure functions: no clock (it is injected), no randomness, no I/O, no global state, no
//! `std`. See `README.md` for rules, bounds and preserved quirks.
#![no_std]
#![forbid(unsafe_code)]
extern crate alloc;
#[cfg(feature = "std")]
extern crate std;

pub mod cycle;
pub mod local;
pub mod ranking;
