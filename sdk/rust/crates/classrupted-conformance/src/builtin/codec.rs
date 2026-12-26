//! `json.*`, `jcs.*` and `base64*` operations.

use super::{bad, json_u64, ok, In, R};
use crate::protocol::Answer;
use crate::util::hex_encode;
use classrupted_codec::{
    base64, base64url, canonicalize, parse_strict as parse_strict_text, parse_strict_bytes,
    CanonOptions, CodecError, ParseOptions, Value as CValue,
};
use serde_json::{json, Map, Value};

/// Code reported for every codec-level rejection (the codec has no wire error code of its own).
pub(crate) const CODEC_REJECTED: &str = "CODEC_REJECTED";

fn codec_err(e: CodecError) -> Answer {
    let mut extra = Map::new();
    extra.insert("reason".into(), json!(e.as_str()));
    Answer::err_with(CODEC_REJECTED, extra)
}

/// A size option or limit. Read like every other integer of the adapter protocol (`1` and `1.0` are
/// the same number, ADAPTER-PROTOCOL.md section 3), so `1000.0` and `1e3` are accepted.
fn usize_of(v: &Value, name: &str) -> R<usize> {
    match json_u64(v).and_then(|n| usize::try_from(n).ok()) {
        Some(n) => Ok(n),
        None => bad(format!("option `{name}` is not a size")),
    }
}

fn parse_options(i: In<'_>) -> R<ParseOptions> {
    let mut o = ParseOptions::default();
    let Some(opts) = i.0.get("options") else {
        return Ok(o);
    };
    let Some(m) = opts.as_object() else {
        return bad("`options` is not an object");
    };
    for (k, v) in m {
        match k.as_str() {
            "maxBytes" => o.max_bytes = Some(usize_of(v, k)?),
            "maxDepth" => o.max_depth = usize_of(v, k)?,
            "maxRawBytes" => o.max_raw_bytes = Some(usize_of(v, k)?),
            "rejectFloats" => match v.as_bool() {
                Some(b) => o.reject_floats = b,
                None => return bad("option `rejectFloats` is not a boolean"),
            },
            other => return bad(format!("unknown parse option `{other}`")),
        }
    }
    Ok(o)
}

pub(super) fn parse_strict(i: In<'_>) -> R<Answer> {
    let input = i.hex("input_hex")?;
    let o = parse_options(i)?;
    // The vectors record the verdict of the TypeScript *string* entry point (`parseStrictJson(text)`),
    // whose raw limit is counted in UTF-16 units; the input is that string as WTF-8. Valid UTF-8 is
    // therefore parsed with the text entry point. WTF-8 that is not UTF-8 (a lone surrogate, which a
    // Rust `&str` cannot hold) goes through the byte entry point, which rejects it as invalid UTF-8
    // exactly like TypeScript rejects the lone surrogate. The byte path's raw limit counts bytes
    // (KD-04, CRP-SER-003) and has its own tests in `classrupted-codec`.
    let parsed = match core::str::from_utf8(&input) {
        Ok(text) => parse_strict_text(text, &o),
        Err(_) => parse_strict_bytes(&input, &o),
    };
    let value = match parsed {
        Ok(v) => v,
        Err(e) => return Ok(codec_err(e)),
    };
    let canon = CanonOptions {
        max_depth: o.max_depth,
        ..CanonOptions::default()
    };
    Ok(match canonicalize(&value, &canon) {
        Ok(s) => Answer::ok(json!({ "canonical": s })),
        Err(e) => codec_err(e),
    })
}

pub(super) fn jcs_number(i: In<'_>) -> R<Answer> {
    let bits = match u64::from_str_radix(i.str("bits_hex")?, 16) {
        Ok(b) => b,
        Err(_) => return bad("`bits_hex` is not a 64-bit hex number"),
    };
    let v = CValue::Number(f64::from_bits(bits));
    Ok(match canonicalize(&v, &CanonOptions::default()) {
        Ok(s) => Answer::ok(json!({ "text": s })),
        Err(e) => codec_err(e),
    })
}

pub(super) fn base64_encode(i: In<'_>, url: bool) -> R<Answer> {
    let bytes = i.hex("bytes_hex")?;
    let text = if url {
        base64url::encode(&bytes)
    } else {
        base64::encode(&bytes)
    };
    ok(json!({ "text": text }))
}

pub(super) fn base64_decode(i: In<'_>, url: bool) -> R<Answer> {
    let text = i.str("text")?;
    let max = usize_of(i.val("max_bytes")?, "max_bytes")?;
    let r = if url {
        base64url::decode(text, max)
    } else {
        base64::decode(text, max)
    };
    Ok(match r {
        Ok(b) => Answer::ok(json!({ "bytes_hex": hex_encode(&b) })),
        Err(e) => codec_err(e),
    })
}
