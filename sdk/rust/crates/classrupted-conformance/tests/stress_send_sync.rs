//! Static thread-safety contract: every public data type of the SDK is `Send + Sync` (so it can sit
//! in an `Arc` or cross a thread boundary), and the injected-capability types a caller moves into
//! worker threads are `Send`. A type that stops being `Send`/`Sync` breaks this file at compile
//! time, not at a customer's thread pool.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

fn send_sync<T: Send + Sync>() {}
fn send<T: Send>() {}

#[test]
fn types_and_codec_values_are_send_and_sync() {
    use classrupted_codec::{BomPolicy, CanonOptions, CodecError, Object, ParseOptions, Value};
    use classrupted_types::{ErrorCode, FieldErrorCode, Limits, UnknownErrorCode};
    send_sync::<ErrorCode>();
    send_sync::<FieldErrorCode>();
    send_sync::<UnknownErrorCode>();
    send_sync::<Limits>();
    send_sync::<Value>();
    send_sync::<Object>();
    send_sync::<CodecError>();
    send_sync::<ParseOptions>();
    send_sync::<CanonOptions>();
    send_sync::<BomPolicy>();
}

#[test]
fn crypto_types_are_send_and_sync() {
    use classrupted_crypto::ed25519::{Ed25519Signer, Ed25519Verifier};
    use classrupted_crypto::{
        CryptoError, PublicKey, SecretSeed, Sha256Hasher, Signature, VerifyFailure,
    };
    send_sync::<PublicKey>();
    send_sync::<SecretSeed>();
    send_sync::<Signature>();
    send_sync::<CryptoError>();
    send_sync::<VerifyFailure>();
    send_sync::<Sha256Hasher>();
    send_sync::<Ed25519Signer>();
    send_sync::<Ed25519Verifier>();
}

#[test]
fn envelope_and_request_types_are_send_and_sync() {
    use classrupted_core::request::{
        KeyKind, RequestError, RequestOutcome, RequestProfile, RequestReason, ResolvedKey,
        SignRequestOptions, SignedRequestHeaders, VerifiedRequest, VerifyRequestOptions,
    };
    use classrupted_core::{
        CreatedAtCheck, CreatedAtStatus, Envelope, EnvelopeDraft, EnvelopeError, FieldIssue,
        NotChecked, PayloadPresence, Profile, Reason, SignOptions, VerifiedEnvelope, VerifyOptions,
        VerifyStep,
    };
    send_sync::<Envelope>();
    send_sync::<EnvelopeDraft>();
    send_sync::<EnvelopeError>();
    send_sync::<FieldIssue>();
    send_sync::<Reason>();
    send_sync::<VerifyStep>();
    send_sync::<VerifiedEnvelope>();
    send_sync::<VerifyOptions>();
    send_sync::<SignOptions>();
    send_sync::<Profile>();
    send_sync::<CreatedAtCheck>();
    send_sync::<CreatedAtStatus>();
    send_sync::<NotChecked>();
    send_sync::<PayloadPresence>();
    send_sync::<KeyKind>();
    send_sync::<ResolvedKey>();
    send_sync::<RequestError>();
    send_sync::<RequestOutcome>();
    send_sync::<RequestProfile>();
    send_sync::<RequestReason>();
    send_sync::<SignRequestOptions>();
    send_sync::<SignedRequestHeaders>();
    send_sync::<VerifiedRequest>();
    send_sync::<VerifyRequestOptions>();
    // a borrowed request is shareable between threads while its buffers live
    send_sync::<classrupted_core::request::Request<'static>>();
}

#[test]
fn matching_types_are_send_and_sync() {
    use classrupted_matching::cycle::{
        CycleScore, CycleSuggestion, FixedClock, MatchEdge, MatchError, MatchLimits, MatchOptions,
        MatchResult, MatchStats, Truncation,
    };
    use classrupted_matching::local::{LocalMatchError, LocalMatchSuggestion, UnicodeNfc};
    send_sync::<MatchEdge>();
    send_sync::<MatchError>();
    send_sync::<MatchLimits>();
    send_sync::<MatchOptions<'static>>();
    send_sync::<MatchResult>();
    send_sync::<MatchStats>();
    send_sync::<CycleSuggestion>();
    send_sync::<CycleScore>();
    send_sync::<Truncation>();
    send_sync::<FixedClock>();
    send_sync::<LocalMatchError>();
    send_sync::<LocalMatchSuggestion>();
    send_sync::<UnicodeNfc>();
}

#[test]
fn parser_api_types_are_send_and_sync() {
    use classrupted_parser_api::{
        Capabilities, ParseError, ParseLimits, ParseOutcome, ParseRequest, Provenance,
        StoppedClock, SyntheticParser, UntrustedDocument,
    };
    send_sync::<ParseError>();
    send_sync::<ParseLimits>();
    send_sync::<ParseOutcome>();
    send_sync::<ParseRequest<'static>>();
    send_sync::<Provenance>();
    send_sync::<UntrustedDocument>();
    send_sync::<Capabilities>();
    send_sync::<SyntheticParser>();
    send_sync::<StoppedClock>();
}

#[test]
fn conformance_types_are_thread_safe() {
    use classrupted_conformance::{
        Answer, BuiltinAdapter, CallError, Manifest, ProcessAdapter, Profile, Report, Request,
        RunSummary, VectorError, VectorStore,
    };
    send_sync::<Report>();
    send_sync::<RunSummary>();
    send_sync::<Manifest>();
    send_sync::<VectorStore>();
    send_sync::<VectorError>();
    send_sync::<Request>();
    send_sync::<Answer>();
    send_sync::<CallError>();
    send_sync::<Profile>();
    send_sync::<BuiltinAdapter>();
    // a process adapter owns one child and its channels: movable to a worker thread, not shared
    send::<ProcessAdapter>();
}
