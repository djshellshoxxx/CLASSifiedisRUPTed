//! Typed errors of the cycle engine.
//!
//! The TypeScript engine reports every failure as a native `TypeError` / `RangeError` whose
//! *message string* is the only contract (`packages/mutiny/src/cycle_matching/index.ts`; its tests
//! assert on message substrings). This crate keeps those messages verbatim ([`MatchError::ts_message`],
//! [`MatchError::ts_kind`]) so the differential vectors can compare them, and adds a stable
//! upper-snake-case [`MatchError::code`] for programmatic use. [`MatchError::Internal`] is the one error
//! the reference has no counterpart for: its TypeScript kind and message are `None`, exactly as
//! `protocol/schemas/error-codes.json` records (`tsKind: null`, `tsMessage: null`).
//!
//! Only `MUTINY_GRAPH_TOO_LARGE` exists as a literal in the TypeScript source (`index.ts` L109, L113).
//! The other codes are **assigned by this crate** (`MUTINY_` + the message in upper snake case) and
//! are proposals until they are entered in `protocol/schemas/error-codes.json` (see OD-14).

use classrupted_types::ErrorCode;
use core::fmt;

/// JavaScript error class of the TypeScript engine's equivalent failure.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub enum TsErrorKind {
    /// `TypeError` — invalid argument or malformed data.
    TypeError,
    /// `RangeError` — a size bound was exceeded.
    RangeError,
}

impl TsErrorKind {
    /// The JavaScript constructor name (`"TypeError"` / `"RangeError"`).
    pub const fn as_str(self) -> &'static str {
        match self {
            TsErrorKind::TypeError => "TypeError",
            TsErrorKind::RangeError => "RangeError",
        }
    }
}

macro_rules! match_errors {
    ($( $(#[$m:meta])* $variant:ident => ($code:literal, $msg:literal, $kind:ident, $common:ident) ),+ $(,)?) => {
        /// Why [`crate::cycle::discover_cycles`], [`crate::cycle::canonical_ring`] or
        /// [`crate::cycle::cycle_key`] rejected their input. Carries no input excerpt.
        #[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
        #[non_exhaustive]
        pub enum MatchError {
            $( $(#[$m])* $variant, )+
        }

        impl MatchError {
            /// Every variant, in the order the TypeScript engine can raise them.
            pub const ALL: &'static [MatchError] = &[ $( MatchError::$variant, )+ ];

            /// Stable code. `MUTINY_GRAPH_TOO_LARGE` is verbatim from the TypeScript source; the
            /// others are assigned here (see the module documentation).
            pub const fn code(self) -> &'static str {
                match self { $( MatchError::$variant => $code, )+ }
            }

            /// The TypeScript error this failure corresponds to: `(message, class)`. A row with an empty
            /// message has no TypeScript counterpart (`None`).
            const fn ts(self) -> Option<(&'static str, TsErrorKind)> {
                match self {
                    $( MatchError::$variant => {
                        if $msg.is_empty() { None } else { Some(($msg, TsErrorKind::$kind)) }
                    } )+
                }
            }

            /// The exact message of the TypeScript error; `None` for the failures that have no
            /// TypeScript counterpart ([`MatchError::Internal`]).
            pub const fn ts_message(self) -> Option<&'static str> {
                match self.ts() {
                    Some((message, _)) => Some(message),
                    None => None,
                }
            }

            /// The JavaScript error class of the TypeScript error; `None` for the failures that have
            /// no TypeScript counterpart ([`MatchError::Internal`]).
            pub const fn ts_kind(self) -> Option<TsErrorKind> {
                match self.ts() {
                    Some((_, kind)) => Some(kind),
                    None => None,
                }
            }

            /// The closest entry of the common protocol error catalogue.
            pub const fn protocol_error_code(self) -> ErrorCode {
                match self { $( MatchError::$variant => ErrorCode::$common, )+ }
            }
        }
    };
}

match_errors! {
    /// `now` is not a safe integer in `0..=2^53-1`. TS: `integer(now, ..., 'now')`.
    InvalidNow => ("MUTINY_INVALID_NOW", "Invalid now", TypeError, ValidationFailed),
    /// `lmax` is not an integer in `2..=limits.max_lmax`.
    InvalidLmax => ("MUTINY_INVALID_LMAX", "Invalid lmax", TypeError, ValidationFailed),
    /// `expansionBudget` is not an integer in `1..=limits.max_expansion_budget`.
    InvalidExpansionBudget => ("MUTINY_INVALID_EXPANSION_BUDGET", "Invalid expansion budget", TypeError, ValidationFailed),
    /// `timeBudgetMs` is not an integer in `1..=limits.max_time_budget_ms`.
    InvalidTimeBudget => ("MUTINY_INVALID_TIME_BUDGET", "Invalid time budget", TypeError, ValidationFailed),
    /// `maxSuggestions` is not an integer in `1..=limits.max_suggestions`.
    InvalidSuggestionLimit => ("MUTINY_INVALID_SUGGESTION_LIMIT", "Invalid suggestion limit", TypeError, ValidationFailed),
    /// `localPrincipal` is empty or longer than `limits.max_id_units` UTF-16 code units.
    InvalidLocalPrincipal => ("MUTINY_INVALID_LOCAL_PRINCIPAL", "Invalid local principal", TypeError, ValidationFailed),
    /// More than `limits.max_input_edges` edges, or more than `limits.max_nodes` distinct parties.
    GraphTooLarge => ("MUTINY_GRAPH_TOO_LARGE", "MUTINY_GRAPH_TOO_LARGE", RangeError, PayloadTooLarge),
    /// An id is empty / too long, or giver equals receiver.
    InvalidEdgeIdentity => ("MUTINY_INVALID_EDGE_IDENTITY", "Invalid edge identity", TypeError, ValidationFailed),
    /// `valueMinor` is not `^(0|[1-9][0-9]{0,29})$` or `currency` is not `^[A-Z]{3}$`.
    InvalidEdgeMoney => ("MUTINY_INVALID_EDGE_MONEY", "Invalid edge money", TypeError, ValidationFailed),
    /// `distanceBucket` is not an integer in `0..=4`.
    InvalidDistanceBucket => ("MUTINY_INVALID_DISTANCE_BUCKET", "Invalid distance bucket", TypeError, ValidationFailed),
    /// `wantCreatedAt` is not an integer in `0..=now`.
    InvalidWantTimestamp => ("MUTINY_INVALID_WANT_TIMESTAMP", "Invalid want timestamp", TypeError, ValidationFailed),
    /// Two edges share the same ordered `(giverId, receiverId)`.
    DuplicateDirectedEdge => ("MUTINY_DUPLICATE_DIRECTED_EDGE", "Duplicate directed edge", TypeError, ValidationFailed),
    /// The injected clock returned a non-finite value at the start of the search.
    InvalidMonotonicClock => ("MUTINY_INVALID_MONOTONIC_CLOCK", "Invalid monotonic clock", TypeError, PreconditionFailed),
    /// A ring has fewer than 2 or more than `limits.max_lmax` legs.
    InvalidRingLength => ("MUTINY_INVALID_RING_LENGTH", "Invalid ring length", TypeError, ValidationFailed),
    /// A ring is not an elementary directed cycle (receiver != next giver, repeated giver or item).
    InvalidElementaryRing => ("MUTINY_INVALID_ELEMENTARY_RING", "Invalid elementary directed ring", TypeError, ValidationFailed),
    /// A leg's `receiverOfferingListingCid` differs from the next leg's `listingCid`.
    WantOfferMismatch => ("MUTINY_WANT_OFFER_MISMATCH", "Want offer does not match next leg", TypeError, ValidationFailed),
    /// Canonical serialization of validated data failed. Unreachable for validated edges; kept so
    /// the engine never panics. No TypeScript counterpart (the empty message of its row below):
    /// [`MatchError::ts_kind`] and [`MatchError::ts_message`] are `None`.
    Internal => ("MUTINY_INTERNAL", "", TypeError, Internal),
}

impl fmt::Display for MatchError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self.ts_message() {
            Some(message) => write!(f, "{}: {}", self.code(), message),
            None => f.write_str(self.code()),
        }
    }
}

impl core::error::Error for MatchError {}
