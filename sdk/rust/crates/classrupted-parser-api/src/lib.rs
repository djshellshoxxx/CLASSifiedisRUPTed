//! `classrupted-parser-api` — trait contracts that let a parser plug into the SDK without the SDK
//! knowing, or depending on, any particular parser.
//!
//! # There is no proprietary parser in this repository
//!
//! This crate contains **no parsing algorithm for any real format**: only the [`Parser`] trait,
//! plain-data input and output types ([`ParseRequest`], [`UntrustedDocument`], [`ParseOutcome`]),
//! the closed error enumeration ([`ParseError`]), explicit limits ([`ParseLimits`]), the host-side
//! executor ([`run_parser`]), a static-dispatch [`Registry`] and one deterministic
//! [`SyntheticParser`] that only counts bytes and lines. The repository contains no proprietary
//! parser, no vendored third-party parser and no binary plug-in
//! (`protocol/specifications/IP-BOUNDARY.md` §1, rules CRP-IP-001..012). Whether one will exist,
//! who owns it and under which licence is an owner decision (OD-04, OD-01) that has not been made.
//!
//! # Dependency direction
//!
//! ```text
//!   proprietary / OSS / third-party parser  ──►  classrupted-parser-api  ──►  classrupted-types
//!   classrupted-core, -codec, -crypto, -matching  ──►  classrupted-types       (no edge to this crate)
//!   classrupted-sdk (facade)  ──►  everything above; re-exports this whole crate as
//!                                  `classrupted_sdk::parser_api` (feature `parser-api`, on by default)
//! ```
//!
//! A parser crate depends on this crate; **this crate and the protocol crates never depend on a
//! parser** (CRP-IP-001). A host application links the parsers it chose and hands them to the SDK
//! through the [`Parser`] trait by static composition ([`registry`]) or with its own process
//! boundary; the SDK never loads code dynamically (CRP-IP-012). This crate depends only on
//! `classrupted-types`; in particular it has **no hash implementation**: the host injects SHA-256
//! (`classrupted_crypto::sha256` has the right signature).
//!
//! # Contract summary
//!
//! * **Pure** (CRP-IP-003): the output is a function of `(request bytes, media type, config,
//!   limits)`; no I/O, no wall clock, no randomness. Time only through the injected [`ParseClock`].
//! * **Bounded** (CRP-IP-005): the host passes [`ParseLimits`] (input, output, depth, nodes, steps,
//!   time). The executor enforces input size, output size and the depth and node count of the returned
//!   document itself; steps and time are **cooperative** (a parser charges work with
//!   [`ParseContext::charge`]; a synchronous executor cannot preempt it, see [`run_parser`]).
//! * **Total** (CRP-IP-006): a complete [`UntrustedDocument`] or a [`ParseError`]; never a partial
//!   result; errors carry no input excerpt. Each error maps to the **common** catalogue code through
//!   [`ParseError::error_code`] (`PAYLOAD_TOO_LARGE`, `VALIDATION_FAILED`, `NOT_FOUND`,
//!   `INTERNAL`); there is no parallel code space. The mapping is a proposal for the catalogue owner
//!   (OD-14).
//! * **Untrusted output** (CRP-IP-004): the document is JSON text of a claimed kind. This crate checks
//!   size, label syntax, UTF-8 and (with [`UntrustedDocument::check_json_bounds`], a non-validating
//!   scan) nesting depth and node count. It does **not** validate JSON: the host MUST re-parse the text
//!   with the strict codec (`classrupted_codec::parse_strict_bytes`) and the protocol limits before
//!   using it.
//! * **Provenance**: only [`run_parser`] creates a [`Provenance`] (parser id, parser version, SHA-256
//!   and length of the exact input), from a single read of the parser's id and version, so a parser
//!   cannot forge it (not even a stateful one that answers differently on each call).
//!
//! # Examples
//!
//! Plug-ins live outside the SDK. The examples below differ only in who owns the code; the trait is
//! the same. (`example_digest` stands in for `classrupted_crypto::sha256` so that this crate need
//! not depend on it; it is **not** a hash.)
//!
//! A *proprietary* parser, kept in the owner's private crate. It is shown here as plain code only to
//! prove the contract is implementable; the SDK never names it:
//!
//! ```
//! use classrupted_parser_api::{
//!     registry, Capabilities, ParseContext, ParseError, ParseLimits, ParseRequest, Parser, Registry,
//!     StoppedClock, UntrustedDocument,
//! };
//!
//! /// Lives in `acme-private-parsers`, which depends on `classrupted-parser-api` and nothing else
//! /// of the SDK. The "algorithm" here is a placeholder; a real one would stay private.
//! struct AcmeInvoiceParser;
//!
//! impl Parser for AcmeInvoiceParser {
//!     fn id(&self) -> &str { "acme.invoice" }
//!     fn version(&self) -> &str { "7.2.0" }
//!     fn capabilities(&self) -> Capabilities {
//!         Capabilities { media_types: &["application/x-acme-invoice"], max_input_bytes: Some(1 << 20) }
//!     }
//!     fn parse(&self, request: &ParseRequest<'_>, ctx: &mut ParseContext<'_>) -> Result<UntrustedDocument, ParseError> {
//!         ctx.charge(request.bytes.len() as u64)?;
//!         if request.bytes.is_empty() { return Err(ParseError::InvalidInput); }
//!         Ok(UntrustedDocument::new("acme.invoice/v7", b"{\"total\":\"1200\"}".to_vec()))
//!     }
//! }
//!
//! # fn example_digest(bytes: &[u8]) -> [u8; 32] { let mut d = [0u8; 32]; for (i, b) in bytes.iter().enumerate() { d[i % 32] ^= *b; } d }
//! // The host (not the SDK) composes the registry and runs it.
//! let parsers = registry().with(AcmeInvoiceParser);
//! let request = ParseRequest::new(b"INV-1").with_media_type("application/x-acme-invoice");
//! let outcome = parsers
//!     .parse("acme.invoice", &request, &ParseLimits::PROTOCOL_DEFAULT, &mut StoppedClock, &example_digest)
//!     .unwrap();
//! assert_eq!(outcome.provenance().parser_id(), "acme.invoice");
//! assert_eq!(outcome.provenance().parser_version(), "7.2.0");
//! assert_eq!(outcome.document().kind(), "acme.invoice/v7");
//! ```
//!
//! An *open-source* and a *third-party* parser are registered the same way, next to the synthetic
//! one, and addressed by id. Static dispatch: no `dyn`, no allocation, no loading:
//!
//! ```
//! use classrupted_parser_api::{
//!     registry, Capabilities, ParseContext, ParseError, ParseLimits, ParseRequest, Parser, Registry,
//!     StoppedClock, SyntheticParser, UntrustedDocument, SYNTHETIC_MEDIA_TYPE,
//! };
//!
//! struct OssCsvLike;      // would live in an open-source crate
//! struct VendorPdfLike;   // would live in a vendor's crate
//!
//! impl Parser for OssCsvLike {
//!     fn id(&self) -> &str { "oss.csv-like" }
//!     fn version(&self) -> &str { "0.3.1" }
//!     fn capabilities(&self) -> Capabilities { Capabilities { media_types: &["text/csv"], max_input_bytes: None } }
//!     fn parse(&self, r: &ParseRequest<'_>, ctx: &mut ParseContext<'_>) -> Result<UntrustedDocument, ParseError> {
//!         ctx.charge(r.bytes.len() as u64)?;
//!         Ok(UntrustedDocument::new("oss.csv/v1", b"[]".to_vec()))
//!     }
//! }
//!
//! impl Parser for VendorPdfLike {
//!     fn id(&self) -> &str { "vendor.pdf-like" }
//!     fn version(&self) -> &str { "2026.1" }
//!     fn capabilities(&self) -> Capabilities { Capabilities { media_types: &["application/pdf"], max_input_bytes: None } }
//!     fn parse(&self, _r: &ParseRequest<'_>, _ctx: &mut ParseContext<'_>) -> Result<UntrustedDocument, ParseError> {
//!         Err(ParseError::InvalidInput)
//!     }
//! }
//!
//! # fn example_digest(bytes: &[u8]) -> [u8; 32] { let mut d = [0u8; 32]; for (i, b) in bytes.iter().enumerate() { d[i % 32] ^= *b; } d }
//! let parsers = registry().with(SyntheticParser::new()).with(OssCsvLike).with(VendorPdfLike);
//! let limits = ParseLimits::PROTOCOL_DEFAULT;
//!
//! let mut ids = Vec::new();
//! parsers.for_each(&mut |info| ids.push(info.id.to_string()));
//! assert_eq!(ids, ["synthetic", "oss.csv-like", "vendor.pdf-like"]);
//!
//! let ok = parsers.parse("oss.csv-like", &ParseRequest::new(b"a,b\n"), &limits, &mut StoppedClock, &example_digest);
//! assert!(ok.is_ok());
//!
//! // Failures are typed and map onto the common error catalogue; they never carry input text.
//! let failed = parsers.parse("vendor.pdf-like", &ParseRequest::new(b"%PDF"), &limits, &mut StoppedClock, &example_digest);
//! assert_eq!(failed.unwrap_err().error_code().as_str(), "VALIDATION_FAILED");
//! let missing = parsers.parse("nobody", &ParseRequest::new(b"x"), &limits, &mut StoppedClock, &example_digest);
//! assert_eq!(missing.unwrap_err(), ParseError::UnknownParser);
//!
//! // The executor enforces the host's limits around any parser.
//! let tiny = ParseLimits { max_input_bytes: 2, ..limits };
//! let too_big = parsers.parse(
//!     "synthetic",
//!     &ParseRequest::new(b"abc").with_media_type(SYNTHETIC_MEDIA_TYPE),
//!     &tiny, &mut StoppedClock, &example_digest,
//! );
//! assert_eq!(too_big.unwrap_err(), ParseError::InputTooLarge);
//! ```
//!
//! Hosts that prefer dynamic dispatch may use `&dyn Parser` with [`run_parser`]; the trait is object
//! safe.
#![no_std]
#![forbid(unsafe_code)]
extern crate alloc;
#[cfg(feature = "std")]
extern crate std;

mod contracts;
mod error;
mod limits;
mod parser;
mod pipeline;
mod registry;
mod synthetic;

pub use contracts::{
    deduplicate_canonical_order, deduplicate_indices, select_top_k, sort_candidates,
    AmbiguityDisposition, AmbiguityPolicy, AttributeValue, ClassificationCandidate,
    DuplicateDetector, DuplicateKey, DuplicateReport, FieldSpan, NormalizedQuantity,
    NormalizedRecordContract, StructuredAttribute, MAX_CONFIDENCE_BPS,
};
pub use error::ParseError;
pub use limits::{
    MemoryBudget, ParseClock, ParseContext, ParseLimits, StoppedClock, DEFAULT_MAX_DEPTH,
    DEFAULT_MAX_INPUT_BYTES, DEFAULT_MAX_MEMORY_BYTES, DEFAULT_MAX_NODES, DEFAULT_MAX_OUTPUT_BYTES,
    DEFAULT_MAX_STAGES, DEFAULT_MAX_STEPS, DEFAULT_TIME_BUDGET_MS,
};
pub use parser::{
    normalize_media_type_essence, run_parser, run_parser_with_memory_budget, Capabilities,
    MediaType, ParseOutcome, ParseRequest, Parser, Provenance, UntrustedDocument,
};
pub use pipeline::{
    run_pipeline, run_pipeline_with_hook, ParseStage, ParserStageAdapter, PipelineLimits,
    PipelineOutcome, StageInput, StageProvenance, StageRole, SyntheticNormalizeStage,
};
pub use registry::{registry, Cons, Empty, ParserInfo, Registry, StaticRegistry};
pub use synthetic::{SyntheticParser, SYNTHETIC_MEDIA_TYPE};
