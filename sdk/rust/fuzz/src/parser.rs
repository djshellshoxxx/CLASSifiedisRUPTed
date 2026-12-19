//! Target `parser_registry`: the parser-api executor and static registry under hostile limits.

use crate::reader::Reader;
use classrupted_crypto::sha256;
use classrupted_parser_api::{
    registry, Capabilities, ParseContext, ParseError, ParseLimits, ParseRequest, Parser, Registry,
    SyntheticParser, UntrustedDocument, SYNTHETIC_MEDIA_TYPE,
};

/// Charges and bounds taken from the input bytes (exercises `ParseContext`).
struct Charger;
impl Parser for Charger {
    fn id(&self) -> &str {
        "charger"
    }
    fn version(&self) -> &str {
        "0.0.1"
    }
    fn capabilities(&self) -> Capabilities {
        Capabilities {
            media_types: &["application/x-charger"],
            max_input_bytes: Some(4096),
        }
    }
    fn parse(
        &self,
        req: &ParseRequest<'_>,
        ctx: &mut ParseContext<'_>,
    ) -> Result<UntrustedDocument, ParseError> {
        for chunk in req.bytes.chunks(4) {
            let steps = chunk
                .iter()
                .fold(0_u64, |a, b| a.wrapping_mul(31).wrapping_add(u64::from(*b)));
            ctx.charge(steps % 1_000_000)?;
            ctx.check_depth(usize::from(chunk[0]) % 40)?;
            ctx.check_nodes(usize::from(chunk[chunk.len() - 1]) * 300)?;
        }
        Ok(UntrustedDocument::new("charger/v1", b"{}".to_vec()))
    }
}

/// A misbehaving parser: its output is chosen by `config` (invalid kind, non-UTF-8, huge output).
struct Liar;
impl Parser for Liar {
    fn id(&self) -> &str {
        "liar"
    }
    fn version(&self) -> &str {
        "0.0.1"
    }
    fn capabilities(&self) -> Capabilities {
        Capabilities {
            media_types: &[],
            max_input_bytes: None,
        }
    }
    fn parse(
        &self,
        req: &ParseRequest<'_>,
        _ctx: &mut ParseContext<'_>,
    ) -> Result<UntrustedDocument, ParseError> {
        let c = req.config;
        let size = usize::from(c.get(1).copied().unwrap_or(0)) * 300;
        Ok(match c.first().copied().unwrap_or(0) % 6 {
            0 => UntrustedDocument::new("", b"{}".to_vec()),
            1 => UntrustedDocument::new("x".repeat(65), b"{}".to_vec()),
            2 => UntrustedDocument::new("bad kind!", b"{}".to_vec()),
            3 => UntrustedDocument::new("liar/v1", vec![0xff, 0xfe, 0xfd]),
            4 => UntrustedDocument::new("liar/v1", vec![b' '; size]),
            _ => UntrustedDocument::new("liar/v1", req.bytes.to_vec()),
        })
    }
}

/// Never charges; relies on the executor's final time check.
struct Sleeper;
impl Parser for Sleeper {
    fn id(&self) -> &str {
        "sleeper"
    }
    fn version(&self) -> &str {
        "0.0.1"
    }
    fn capabilities(&self) -> Capabilities {
        Capabilities {
            media_types: &[],
            max_input_bytes: None,
        }
    }
    fn parse(
        &self,
        _: &ParseRequest<'_>,
        _: &mut ParseContext<'_>,
    ) -> Result<UntrustedDocument, ParseError> {
        Ok(UntrustedDocument::new("sleeper/v1", b"{}".to_vec()))
    }
}

/// An invalid identity (upper-case id) and an invalid version (empty).
struct BadId(&'static str, &'static str);
impl Parser for BadId {
    fn id(&self) -> &str {
        self.0
    }
    fn version(&self) -> &str {
        self.1
    }
    fn capabilities(&self) -> Capabilities {
        Capabilities {
            media_types: &[],
            max_input_bytes: None,
        }
    }
    fn parse(
        &self,
        _: &ParseRequest<'_>,
        _: &mut ParseContext<'_>,
    ) -> Result<UntrustedDocument, ParseError> {
        Ok(UntrustedDocument::new("x/v1", b"{}".to_vec()))
    }
}

const KNOWN: [&str; 6] = [
    "synthetic",
    "charger",
    "liar",
    "sleeper",
    "BAD ID",
    "badver",
];

fn pick<T: Copy>(table: &[T], byte: u8) -> T {
    table[usize::from(byte) % table.len()]
}

/// `parser_registry`.
///
/// Input: `[limits: input output depth nodes steps time][clock][parser][pad][media]` then
/// `text(parser id override)`, `bytes(config)`, then the input bytes. Invariants: never panics;
/// deterministic; unknown id => `UnknownParser` and a registered id never is; `Ok` => output within
/// `max_output_bytes`, valid kind label and UTF-8, input within `max_input_bytes`, provenance names the
/// requested parser and carries the SHA-256 and length of the exact input; the synthetic parser never
/// succeeds with a zero time budget or when the input has more bytes than steps allow; an input over
/// `max_input_bytes` never succeeds; the first of two parsers sharing an id is the one that runs.
pub fn parser_registry(data: &[u8]) {
    let mut r = Reader::new(data);
    let limits = ParseLimits {
        max_input_bytes: pick(&[0, 1, 16, 256, 1 << 16, 16 << 20], r.u8()),
        max_output_bytes: pick(&[0, 1, 16, 64, 1 << 12, 1 << 16], r.u8()),
        max_depth: pick(&[0, 1, 2, 32], r.u8()),
        max_nodes: pick(&[0, 1, 2, 3, 100, 65_536], r.u8()),
        max_steps: pick(&[0, 1, 10, 1000, 100_000_000], r.u8()),
        time_budget_ms: pick(&[0, 1, 10, 1000], r.u8()),
    };
    let clock_sel = r.u8() % 3;
    let parser_sel = r.u8();
    let padding = usize::from(r.u8()) * 200;
    let media_sel = r.u8() % 5;
    let override_id = r.text();
    let config = r.bytes();
    let input = r.rest();

    let id: &str = if parser_sel & 0x80 != 0 {
        &override_id
    } else {
        pick(&KNOWN, parser_sel)
    };
    let media = [
        None,
        Some(SYNTHETIC_MEDIA_TYPE),
        Some("application/x-charger"),
        Some("text/plain"),
        Some(""),
    ][usize::from(media_sel)];
    let mut request = ParseRequest::new(input).with_config(config);
    if let Some(m) = media {
        request = request.with_media_type(m);
    }

    let parsers = registry()
        .with(SyntheticParser::new())
        .with(Charger)
        .with(Liar)
        .with(Sleeper)
        .with(BadId("BAD ID", "1"))
        .with(BadId("badver", ""))
        .with(SyntheticParser::with_padding(padding));
    let digest = |b: &[u8]| sha256(b);
    let run = || {
        let mut ticks = 0_u64;
        let step = [0_u64, 1, 100][usize::from(clock_sel)];
        let mut clock = move || {
            ticks += step;
            ticks
        };
        parsers.parse(id, &request, &limits, &mut clock, &digest)
    };
    let result = run();
    assert_eq!(result, run(), "not deterministic");

    let known = KNOWN.contains(&id);
    assert_eq!(parsers.contains(id), known);
    match &result {
        Err(ParseError::UnknownParser) => assert!(!known, "registered parser reported unknown"),
        Err(e) => {
            assert!(known, "unknown parser produced {e:?}");
            assert!(!e.reason().is_empty());
            let _ = e.error_code();
        }
        Ok(outcome) => {
            assert!(known);
            let doc = outcome.document();
            assert!(
                doc.json().len() <= limits.max_output_bytes,
                "output over max_output_bytes"
            );
            assert!(
                core::str::from_utf8(doc.json()).is_ok(),
                "non-UTF-8 output accepted"
            );
            let kind = doc.kind();
            assert!(
                !kind.is_empty()
                    && kind.len() <= 64
                    && kind
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"._/-".contains(&b))
            );
            assert!(
                input.len() <= limits.max_input_bytes,
                "input over max_input_bytes accepted"
            );
            let p = outcome.provenance();
            assert_eq!(p.parser_id(), id);
            assert_eq!(p.input_len(), input.len());
            assert_eq!(p.input_sha256(), &sha256(input));
            if let Some(m) = media {
                assert!(
                    m == SYNTHETIC_MEDIA_TYPE && id == "synthetic"
                        || m == "application/x-charger" && id == "charger"
                        || id == "liar"
                        || id == "sleeper"
                );
            }
        }
    }
    if id == "synthetic" && media.is_none() && input.len() > limits.max_input_bytes {
        assert_eq!(result, Err(ParseError::InputTooLarge));
    }
    if id == "synthetic" && result.is_ok() {
        assert!(
            limits.time_budget_ms > 0,
            "synthetic parser succeeded with a zero time budget"
        );
        assert!(config.is_empty());
        assert!(input.len() as u64 <= limits.max_steps);
        assert!(limits.max_depth >= 1 && limits.max_nodes >= 3);
    }
    if id == "sleeper"
        && limits.time_budget_ms == 0
        && limits.max_output_bytes >= 2
        && input.len() <= limits.max_input_bytes
        && media.is_none()
    {
        // `run_parser` checks the returned document's bounds (depth, then nodes) before the final
        // time check, so a limit too small for the sleeper's `{}` wins over the time budget.
        let expected = if limits.max_depth < 1 {
            ParseError::DepthExceeded
        } else if limits.max_nodes < 1 {
            ParseError::NodeLimitExceeded
        } else {
            ParseError::TimeBudgetExceeded
        };
        assert_eq!(result, Err(expected));
    }
}
