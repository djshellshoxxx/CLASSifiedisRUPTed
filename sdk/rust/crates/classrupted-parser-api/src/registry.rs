//! A static-dispatch parser registry: a type-level list, no `dyn`, no allocation, no dynamic
//! loading (CRP-IP-012). The host builds it at compile time from the parsers it chose to link.

use crate::error::ParseError;
use crate::limits::{ParseClock, ParseLimits};
use crate::parser::{run_checked, Capabilities, ParseOutcome, ParseRequest, Parser};
use classrupted_types::limits::SHA256_LEN;

/// What a registry reports about one parser.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub struct ParserInfo<'a> {
    /// The parser's id.
    pub id: &'a str,
    /// The parser's version.
    pub version: &'a str,
    /// The parser's capabilities.
    pub capabilities: Capabilities,
}

/// A set of parsers addressed by id. Implemented by [`Empty`], [`Cons`] and [`StaticRegistry`];
/// build a static-dispatch chain with [`registry`] and [`Registry::with`], or wrap a slice of
/// `&dyn Parser` with [`StaticRegistry::new`].
pub trait Registry {
    /// Whether a parser with this id is registered.
    fn contains(&self, parser_id: &str) -> bool;

    /// Returns metadata for the first registered parser matching `parser_id`.
    fn get(&self, parser_id: &str) -> Option<ParserInfo<'_>>;

    /// Number of registered parsers.
    fn len(&self) -> usize {
        let mut count = 0_usize;
        self.for_each(&mut |_| count = count.saturating_add(1));
        count
    }

    /// Returns `true` when no parsers are registered.
    fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Returns metadata for the first registered parser accepting `media_type` by normalized
    /// essence (case-insensitive, `;params` stripped).
    fn find_by_media_type(&self, media_type: &str) -> Option<ParserInfo<'_>>;

    /// Calls `visit` for every parser, in registration order.
    fn for_each(&self, visit: &mut dyn FnMut(ParserInfo<'_>));

    /// Single-pass lookup and execution helper: returns `None` if no parser matched `parser_id`
    /// during dispatch, or `Some(result)` from executing the first matching parser.
    ///
    /// Reading each non-matching parser's `id()` at most once avoids O(N²) re-scans and ensures a
    /// non-tail stateful parser that mutates its `id()` after matching yields
    /// [`ParseError::InvalidParserIdentity`] instead of falling through to
    /// [`ParseError::UnknownParser`].
    fn find_and_run<D>(
        &self,
        parser_id: &str,
        request: &ParseRequest<'_>,
        limits: &ParseLimits,
        clock: &mut dyn ParseClock,
        digest: &D,
    ) -> Option<Result<ParseOutcome, ParseError>>
    where
        D: Fn(&[u8]) -> [u8; SHA256_LEN],
    {
        if self.contains(parser_id) {
            Some(self.parse(parser_id, request, limits, clock, digest))
        } else {
            None
        }
    }

    /// Runs the parser named `parser_id` through [`run_parser`](crate::run_parser). The id the parser
    /// reports while it is executed must equal `parser_id`, so the provenance names the parser that
    /// was asked for (a parser whose `id()` changes between calls is rejected).
    ///
    /// # Errors
    /// [`ParseError::UnknownParser`] if no parser has that id; [`ParseError::InvalidParserIdentity`] if
    /// the parser's id differs when read for execution; otherwise whatever
    /// [`run_parser`](crate::run_parser) returns.
    fn parse<D>(
        &self,
        parser_id: &str,
        request: &ParseRequest<'_>,
        limits: &ParseLimits,
        clock: &mut dyn ParseClock,
        digest: &D,
    ) -> Result<ParseOutcome, ParseError>
    where
        D: Fn(&[u8]) -> [u8; SHA256_LEN];

    /// Adds `parser`. Ids should be unique: when two parsers share an id the **first registered**
    /// one is used and the later one is unreachable.
    #[must_use]
    fn with<P: Parser>(self, parser: P) -> Cons<Self, P>
    where
        Self: Sized,
    {
        Cons {
            rest: self,
            last: parser,
        }
    }
}

/// The empty registry.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Empty;

/// A registry of `rest` followed by `last`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Cons<R, P> {
    rest: R,
    last: P,
}

/// A slice-backed registry over `&'a [&'a dyn Parser]` with zero dynamic loading (CRP-IP-012).
#[derive(Clone, Copy, Default)]
pub struct StaticRegistry<'a> {
    parsers: &'a [&'a dyn Parser],
}

impl<'a> StaticRegistry<'a> {
    /// Creates a registry over a statically composed slice of parser references.
    pub const fn new(parsers: &'a [&'a dyn Parser]) -> Self {
        Self { parsers }
    }

    /// Returns the underlying parser slice.
    pub const fn as_slice(&self) -> &'a [&'a dyn Parser] {
        self.parsers
    }
}

impl core::fmt::Debug for StaticRegistry<'_> {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.debug_struct("StaticRegistry")
            .field("len", &self.parsers.len())
            .finish()
    }
}

/// Starts a registry: `registry().with(a).with(b)`.
pub const fn registry() -> Empty {
    Empty
}

impl Registry for Empty {
    fn contains(&self, _parser_id: &str) -> bool {
        false
    }

    fn get(&self, _parser_id: &str) -> Option<ParserInfo<'_>> {
        None
    }

    fn len(&self) -> usize {
        0
    }

    fn find_by_media_type(&self, _media_type: &str) -> Option<ParserInfo<'_>> {
        None
    }

    fn for_each(&self, _visit: &mut dyn FnMut(ParserInfo<'_>)) {}

    fn find_and_run<D>(
        &self,
        _parser_id: &str,
        _request: &ParseRequest<'_>,
        _limits: &ParseLimits,
        _clock: &mut dyn ParseClock,
        _digest: &D,
    ) -> Option<Result<ParseOutcome, ParseError>>
    where
        D: Fn(&[u8]) -> [u8; SHA256_LEN],
    {
        None
    }

    fn parse<D>(
        &self,
        _parser_id: &str,
        _request: &ParseRequest<'_>,
        _limits: &ParseLimits,
        _clock: &mut dyn ParseClock,
        _digest: &D,
    ) -> Result<ParseOutcome, ParseError>
    where
        D: Fn(&[u8]) -> [u8; SHA256_LEN],
    {
        Err(ParseError::UnknownParser)
    }
}

impl<R: Registry, P: Parser> Registry for Cons<R, P> {
    fn contains(&self, parser_id: &str) -> bool {
        self.rest.contains(parser_id) || self.last.id() == parser_id
    }

    fn get(&self, parser_id: &str) -> Option<ParserInfo<'_>> {
        if let Some(info) = self.rest.get(parser_id) {
            return Some(info);
        }
        let id = self.last.id();
        if id == parser_id {
            Some(ParserInfo {
                id,
                version: self.last.version(),
                capabilities: self.last.capabilities(),
            })
        } else {
            None
        }
    }

    fn len(&self) -> usize {
        self.rest.len().saturating_add(1)
    }

    fn find_by_media_type(&self, media_type: &str) -> Option<ParserInfo<'_>> {
        if let Some(info) = self.rest.find_by_media_type(media_type) {
            return Some(info);
        }
        let capabilities = self.last.capabilities();
        if capabilities.accepts_media_type(media_type) {
            Some(ParserInfo {
                id: self.last.id(),
                version: self.last.version(),
                capabilities,
            })
        } else {
            None
        }
    }

    fn for_each(&self, visit: &mut dyn FnMut(ParserInfo<'_>)) {
        self.rest.for_each(visit);
        visit(ParserInfo {
            id: self.last.id(),
            version: self.last.version(),
            capabilities: self.last.capabilities(),
        });
    }

    fn find_and_run<D>(
        &self,
        parser_id: &str,
        request: &ParseRequest<'_>,
        limits: &ParseLimits,
        clock: &mut dyn ParseClock,
        digest: &D,
    ) -> Option<Result<ParseOutcome, ParseError>>
    where
        D: Fn(&[u8]) -> [u8; SHA256_LEN],
    {
        if let Some(result) = self
            .rest
            .find_and_run(parser_id, request, limits, clock, digest)
        {
            return Some(result);
        }
        if self.last.id() == parser_id {
            Some(run_checked(
                &self.last,
                Some(parser_id),
                request,
                limits,
                clock,
                digest,
            ))
        } else {
            None
        }
    }

    fn parse<D>(
        &self,
        parser_id: &str,
        request: &ParseRequest<'_>,
        limits: &ParseLimits,
        clock: &mut dyn ParseClock,
        digest: &D,
    ) -> Result<ParseOutcome, ParseError>
    where
        D: Fn(&[u8]) -> [u8; SHA256_LEN],
    {
        self.find_and_run(parser_id, request, limits, clock, digest)
            .unwrap_or(Err(ParseError::UnknownParser))
    }
}

impl Registry for StaticRegistry<'_> {
    fn contains(&self, parser_id: &str) -> bool {
        self.parsers.iter().any(|p| p.id() == parser_id)
    }

    fn get(&self, parser_id: &str) -> Option<ParserInfo<'_>> {
        for &parser in self.parsers {
            let id = parser.id();
            if id == parser_id {
                return Some(ParserInfo {
                    id,
                    version: parser.version(),
                    capabilities: parser.capabilities(),
                });
            }
        }
        None
    }

    fn len(&self) -> usize {
        self.parsers.len()
    }

    fn find_by_media_type(&self, media_type: &str) -> Option<ParserInfo<'_>> {
        for &parser in self.parsers {
            let capabilities = parser.capabilities();
            if capabilities.accepts_media_type(media_type) {
                return Some(ParserInfo {
                    id: parser.id(),
                    version: parser.version(),
                    capabilities,
                });
            }
        }
        None
    }

    fn for_each(&self, visit: &mut dyn FnMut(ParserInfo<'_>)) {
        for &parser in self.parsers {
            visit(ParserInfo {
                id: parser.id(),
                version: parser.version(),
                capabilities: parser.capabilities(),
            });
        }
    }

    fn find_and_run<D>(
        &self,
        parser_id: &str,
        request: &ParseRequest<'_>,
        limits: &ParseLimits,
        clock: &mut dyn ParseClock,
        digest: &D,
    ) -> Option<Result<ParseOutcome, ParseError>>
    where
        D: Fn(&[u8]) -> [u8; SHA256_LEN],
    {
        for &parser in self.parsers {
            if parser.id() == parser_id {
                return Some(run_checked(
                    parser,
                    Some(parser_id),
                    request,
                    limits,
                    clock,
                    digest,
                ));
            }
        }
        None
    }

    fn parse<D>(
        &self,
        parser_id: &str,
        request: &ParseRequest<'_>,
        limits: &ParseLimits,
        clock: &mut dyn ParseClock,
        digest: &D,
    ) -> Result<ParseOutcome, ParseError>
    where
        D: Fn(&[u8]) -> [u8; SHA256_LEN],
    {
        self.find_and_run(parser_id, request, limits, clock, digest)
            .unwrap_or(Err(ParseError::UnknownParser))
    }
}
