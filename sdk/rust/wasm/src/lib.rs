//! `classrupted-wasm` — portable WebAssembly (`wasm-bindgen`) binding crate for
//! `classrupted-sdk`.
//!
//! # Boundary contract (IR-007 & `docs/protocol/SDK_INTEGRATION.md`)
//!
//! * **Zero exported struct handles:** no JS classes requiring manual `.free()`. Only plain JSON
//!   strings, primitive numbers, and `Uint8Array` slices cross the WASM boundary.
//! * **Zero throws or panics for protocol failures:** every exported function returns a JSON
//!   envelope `{"ok":true,"value":...}` or
//!   `{"ok":false,"error":{"code":"...","reason":...,"message":"..."}}`.
//! * **Pure Rust core:** all logic lives in [`api`] (annotated `#[forbid(unsafe_code)]`) and is
//!   tested natively via `cargo test`; this root module only exposes thin `#[wasm_bindgen]`
//!   delegation wrappers.

use wasm_bindgen::prelude::wasm_bindgen;

/// Pure Rust implementations of every exported boundary function (no `unsafe`, natively testable).
#[forbid(unsafe_code)]
pub mod api;

/// Returns SDK metadata (`protocolVersion`, `sdkVersion`, `implementation`, `features`).
#[wasm_bindgen]
pub fn sdk_info() -> String {
    api::sdk_info()
}

/// Strictly parses UTF-8 JSON and returns its RFC 8785 canonical JSON form.
#[wasm_bindgen]
pub fn canonicalize_json(raw_utf8: &[u8]) -> String {
    api::canonicalize_json(raw_utf8)
}

/// Strictly parses UTF-8 JSON with configurable options and returns its canonical JSON form.
#[wasm_bindgen]
pub fn parse_strict_json(raw_utf8: &[u8], options_json: &str) -> String {
    api::parse_strict_json(raw_utf8, options_json)
}

/// Computes `base64url(SHA-256(bytes))` without padding.
#[wasm_bindgen]
pub fn sha256_base64url(bytes: &[u8]) -> String {
    api::sha256_base64url(bytes)
}

/// Encodes bytes as unpadded canonical base64url.
#[wasm_bindgen]
pub fn base64url_encode(bytes: &[u8]) -> String {
    api::base64url_encode(bytes)
}

/// Decodes unpadded canonical base64url within `max_bytes`.
#[wasm_bindgen]
pub fn base64url_decode(text: &str, max_bytes: u32) -> String {
    api::base64url_decode(text, max_bytes)
}

/// Encodes a 32-byte Ed25519 public key into a `did:key:z...` string.
#[wasm_bindgen]
pub fn did_key_encode(public_key: &[u8]) -> String {
    api::did_key_encode(public_key)
}

/// Decodes a canonical Ed25519 `did:key:z...` string into its 32-byte public key.
#[wasm_bindgen]
pub fn did_key_decode(did: &str) -> String {
    api::did_key_decode(did)
}

/// Strictly decodes an Ed25519 `did:key:z...` string, rejecting non-canonical, off-curve,
/// small-order, and non-torsion-free public keys (N1 / IR-010).
#[wasm_bindgen]
pub fn did_key_decode_strict(did: &str) -> String {
    api::did_key_decode_strict(did)
}

/// Derives the Ed25519 public key and `did:key` from a 32-byte seed.
#[wasm_bindgen]
pub fn ed25519_public_key(seed: &[u8]) -> String {
    api::ed25519_public_key(seed)
}

/// Signs `message` deterministically with an Ed25519 32-byte seed (RFC 8032).
#[wasm_bindgen]
pub fn ed25519_sign(seed: &[u8], message: &[u8]) -> String {
    api::ed25519_sign(seed, message)
}

/// Performs strict Ed25519 verification (rejects small-order/non-torsion-free keys and malleable S).
#[wasm_bindgen]
pub fn ed25519_verify_strict(public_key: &[u8], message: &[u8], signature: &[u8]) -> String {
    api::ed25519_verify_strict(public_key, message, signature)
}

/// Computes the canonical content id (`sha256-...`) of an envelope JSON object.
#[wasm_bindgen]
pub fn cid_of_envelope(envelope_json: &str) -> String {
    api::cid_of_envelope(envelope_json)
}

/// Builds and signs a protocol envelope from a JSON draft, 32-byte seed, and options JSON.
#[wasm_bindgen]
pub fn sign_envelope(draft_json: &str, seed: &[u8], options_json: &str) -> String {
    api::sign_envelope(draft_json, seed, options_json)
}

/// Verifies a serialized protocol envelope from raw bytes (VS01..VS12).
#[wasm_bindgen]
pub fn verify_envelope_bytes(raw_bytes: &[u8], options_json: &str) -> String {
    api::verify_envelope_bytes(raw_bytes, options_json)
}

/// Verifies a serialized protocol envelope from UTF-8 text (VS01..VS12).
#[wasm_bindgen]
pub fn verify_envelope_text(raw_text: &str, options_json: &str) -> String {
    api::verify_envelope_text(raw_text, options_json)
}

/// Computes the RFC 9530 `Content-Digest` (`sha-256=:...:`) header for `body`.
#[wasm_bindgen]
pub fn compute_content_digest(body: &[u8]) -> String {
    api::compute_content_digest(body)
}

/// Verifies an RFC 9530 `Content-Digest` header against `body`.
#[wasm_bindgen]
pub fn verify_content_digest(header: &str, body: &[u8]) -> String {
    api::verify_content_digest(header, body)
}

/// Signs an HTTP request according to RFC 9421 (CR-PROTO-0008).
#[wasm_bindgen]
pub fn sign_request(input_json: &str, seed: &[u8]) -> String {
    api::sign_request(input_json, seed)
}

/// Builds and signs a relay inbox batch (relay profile, `nonce = batchId`).
#[wasm_bindgen]
pub fn build_relay_batch(input_json: &str, seed: &[u8]) -> String {
    api::build_relay_batch(input_json, seed)
}

/// Runs bounded elementary cycle discovery (CR-PROTO-0004).
#[wasm_bindgen]
pub fn discover_cycles(input_json: &str) -> String {
    api::discover_cycles(input_json)
}

/// Runs BlindMatch local candidate filtering (CR-PROTO-0005).
#[wasm_bindgen]
pub fn match_local_candidates(input_json: &str) -> String {
    api::match_local_candidates(input_json)
}

/// Verifies an envelope and places it in its chain (CR-PROTO-0003 CRP-ENV-070/071).
#[wasm_bindgen]
pub fn chain_decide(envelope_text: &str, input_json: &str, options_json: &str) -> String {
    api::chain_decide(envelope_text, input_json, options_json)
}

/// Releases the buffered rows of one chain that follow its head.
#[wasm_bindgen]
pub fn chain_drain(input_json: &str) -> String {
    api::chain_drain(input_json)
}

/// Releases buffered rows whose 24 h window passed, with `chainGap`.
#[wasm_bindgen]
pub fn chain_expired(input_json: &str) -> String {
    api::chain_expired(input_json)
}

/// Audits the stored envelopes of one chain: segments, gaps and forks.
#[wasm_bindgen]
pub fn chain_verify(input_json: &str) -> String {
    api::chain_verify(input_json)
}

/// Effect of a verified tombstone or relay removal (CRP-ENV-072).
#[wasm_bindgen]
pub fn tombstone_effect(input_json: &str) -> String {
    api::tombstone_effect(input_json)
}

/// Checks `createdAt` against the clock and the type's `maxAge` (CRP-ENV-073).
#[wasm_bindgen]
pub fn check_record_time(input_json: &str) -> String {
    api::check_record_time(input_json)
}

/// Whether one version of a record supersedes another (CRP-ENV-073).
#[wasm_bindgen]
pub fn record_supersedes(input_json: &str) -> String {
    api::record_supersedes(input_json)
}

/// Builds the RFC 9421 signature base string for an HTTP request (CR-PROTO-0008).
#[wasm_bindgen]
pub fn build_signature_base(input_json: &str) -> String {
    api::build_signature_base(input_json)
}

/// Verifies an RFC 9421 signed HTTP request statelessly over caller-supplied keys and seen nonces.
#[wasm_bindgen]
pub fn verify_request(input_json: &str) -> String {
    api::verify_request(input_json)
}

/// Rotates an elementary barter cycle to its canonical ring order (CR-PROTO-0004).
#[wasm_bindgen]
pub fn canonical_ring(input_json: &str) -> String {
    api::canonical_ring(input_json)
}

/// Computes the deterministic SHA-256 base64url cycle key for an elementary ring (CR-PROTO-0004).
#[wasm_bindgen]
pub fn cycle_key(input_json: &str) -> String {
    api::cycle_key(input_json)
}

/// Scores and sorts relevance candidates (discovery relevance ranking).
#[wasm_bindgen]
pub fn rank_relevance(input_json: &str) -> String {
    api::rank_relevance(input_json)
}

/// Applies fairness reranking to sorted candidates (discovery fairness ranking).
#[wasm_bindgen]
pub fn rerank_fairness(input_json: &str) -> String {
    api::rerank_fairness(input_json)
}

/// Applies windowed fairness reranking across pages.
#[wasm_bindgen]
pub fn rerank_fairness_windowed(input_json: &str) -> String {
    api::rerank_fairness_windowed(input_json)
}

/// Audits a reranked page against fairness invariants.
#[wasm_bindgen]
pub fn audit_fairness_page(input_json: &str) -> String {
    api::audit_fairness_page(input_json)
}
