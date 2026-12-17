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

/// A set of parsers addressed by id. Implemented by [`Empty`] and [`Cons`]; build one with
/// [`registry`] and [`Registry::with`].
pub trait Registry {
    /// Whether a parser with this id is registered.
    fn contains(&self, parser_id: &str) -> bool;

    /// Calls `visit` for every parser, in registration order.
    fn for_each(&self, visit: &mut dyn FnMut(ParserInfo<'_>));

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

/// Starts a registry: `registry().with(a).with(b)`.
pub const fn registry() -> Empty {
    Empty
}

impl Registry for Empty {
    fn contains(&self, _parser_id: &str) -> bool {
        false
    }

    fn for_each(&self, _visit: &mut dyn FnMut(ParserInfo<'_>)) {}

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

    fn for_each(&self, visit: &mut dyn FnMut(ParserInfo<'_>)) {
        self.rest.for_each(visit);
        visit(ParserInfo {
            id: self.last.id(),
            version: self.last.version(),
            capabilities: self.last.capabilities(),
        });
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
        if self.rest.contains(parser_id) {
            self.rest.parse(parser_id, request, limits, clock, digest)
        } else if self.last.id() == parser_id {
            run_checked(&self.last, Some(parser_id), request, limits, clock, digest)
        } else {
            Err(ParseError::UnknownParser)
        }
    }
}
