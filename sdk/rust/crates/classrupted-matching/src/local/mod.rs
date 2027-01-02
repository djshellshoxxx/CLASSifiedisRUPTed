//! The BlindMatch **local** matcher — a port of
//! `packages/blindmatch/src/local_matching/matcher/index.ts` (`matchLocalCandidates`).
//!
//! It is a pure boolean AND of hard filters over at most 128 already-verified public listings,
//! followed by a sort by Unicode code point. There is **no scoring, ranking, ML or tolerance
//! filtering** here, in the TypeScript code, or (as implemented behaviour) anywhere else; the
//! BlindMatch specification's scoring, bilateral eligibility and confidential-computation modes are
//! future prose and are *not implemented* (see the crate README).
//!
//! Inputs are untrusted JSON-model values ([`classrupted_codec::Value`]) read from storage, validated
//! strictly like the zod schemas of the reference; signature verification is the caller's job.

mod error;
mod matcher;
pub mod prepared;
mod schema;
mod text;
mod time;
mod unicode_tables;

pub use error::LocalMatchError;
pub use matcher::{
    match_local_candidates, match_local_candidates_value, Cancellation, LocalMatchSuggestion,
    NeverCancelled,
};
pub use prepared::{
    match_local_candidates_with_expiry, match_local_candidates_with_expiry_value,
    LocalMatchSuggestionWithExpiry, PreparedCandidates,
};
pub use schema::{
    Condition, Criteria, Kind, LocalMatchOptions, PriceFilter, MAX_BLOCKED_OWNERS,
    MAX_LOCAL_MATCH_CANDIDATES, MAX_NOW_MS, MAX_QUERY_UNITS,
};
pub(crate) use text::lowercase;
pub use text::TextNormalizer;
#[cfg(feature = "nfc")]
pub use text::UnicodeNfc;
pub use unicode_tables::UNICODE_VERSION;
