//! A deterministic synthetic parser for tests and examples (CRP-IP-002, CRP-IP-008).
//!
//! It parses nothing real: it counts bytes and lines. It exists so that every test, example and
//! conformance vector can exercise the contract without any proprietary or format-specific code.

use crate::error::ParseError;
use crate::limits::ParseContext;
use crate::parser::{Capabilities, ParseRequest, Parser, UntrustedDocument};
use alloc::format;
use alloc::string::String;

/// The synthetic media type.
pub const SYNTHETIC_MEDIA_TYPE: &str = "application/x-classrupted-synthetic";

/// Counts the bytes and lines of its input and reports them as `{"bytes":N,"lines":L}`.
///
/// * empty input, or input starting with `!` (a stand-in for "malformed"), is [`ParseError::InvalidInput`];
/// * any configuration bytes are [`ParseError::InvalidConfig`];
/// * one step is charged per input byte (so the step budget can be exercised);
/// * [`SyntheticParser::with_padding`] adds a `"pad"` member of that many bytes to the output (so the
///   output limit can be exercised).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct SyntheticParser {
    padding: usize,
}

impl SyntheticParser {
    /// A synthetic parser without padding.
    pub const fn new() -> Self {
        Self { padding: 0 }
    }

    /// A synthetic parser whose output carries `padding` extra bytes.
    #[must_use]
    pub const fn with_padding(padding: usize) -> Self {
        Self { padding }
    }
}

impl Parser for SyntheticParser {
    fn id(&self) -> &str {
        "synthetic"
    }

    fn version(&self) -> &str {
        "1.0.0"
    }

    fn capabilities(&self) -> Capabilities {
        Capabilities {
            media_types: &[SYNTHETIC_MEDIA_TYPE],
            max_input_bytes: None,
        }
    }

    fn parse(
        &self,
        request: &ParseRequest<'_>,
        ctx: &mut ParseContext<'_>,
    ) -> Result<UntrustedDocument, ParseError> {
        if !request.config.is_empty() {
            return Err(ParseError::InvalidConfig);
        }
        ctx.charge(u64::try_from(request.bytes.len()).unwrap_or(u64::MAX))?;
        ctx.check_depth(1)?;
        ctx.check_nodes(if self.padding > 0 { 4 } else { 3 })?;
        if request.bytes.first().is_none_or(|&b| b == b'!') {
            return Err(ParseError::InvalidInput);
        }
        let newlines = request.bytes.iter().filter(|&&b| b == b'\n').count();
        let unterminated = usize::from(request.bytes.last() != Some(&b'\n'));
        let lines = newlines.saturating_add(unterminated);
        let mut json = format!("{{\"bytes\":{},\"lines\":{}", request.bytes.len(), lines);
        if self.padding > 0 {
            json.push_str(",\"pad\":\"");
            json.extend(core::iter::repeat_n('x', self.padding));
            json.push('"');
        }
        json.push('}');
        Ok(UntrustedDocument::new(
            String::from("synthetic/v1"),
            json.into_bytes(),
        ))
    }
}
