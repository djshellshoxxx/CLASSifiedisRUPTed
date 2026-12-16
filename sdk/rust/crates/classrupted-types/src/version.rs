//! Protocol version constants.

/// Wire value of the envelope member `v` for the only protocol version defined so far.
///
/// Source: `packages/federation/src/protocol/signatures/envelope.ts` L299 (`draft.v !== 1`) and
/// L470 (`envObj['v'] !== 1` → `UNSUPPORTED_SCHEMA_VERSION`).
pub const PROTOCOL_VERSION: u64 = 1;
