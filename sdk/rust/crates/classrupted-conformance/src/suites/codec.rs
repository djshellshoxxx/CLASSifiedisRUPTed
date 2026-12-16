//! Suites `codec-differential` and `rfc8785` (conformance class CC-1).

use super::{a, is_error, result_of, s, same_str, Context, Runner, Verdict};
use crate::protocol::Answer;
use crate::util::hex_encode;
use serde_json::{json, Map, Value};

/// Decode size cap when a vector gives none (`decodeBase64url` default in the TS oracle: 16 MiB).
const DEFAULT_DECODE_MAX_BYTES: u64 = 16 * 1024 * 1024;

fn parse_case(c: &Value) -> (String, Value, bool, String) {
    let id = s(c, "id").to_owned();
    let mut input = Map::new();
    input.insert("input_hex".into(), json!(s(c, "input_hex")));
    if let Some(o) = c.get("options") {
        input.insert("options".into(), o.clone());
    }
    (
        id,
        Value::Object(input),
        s(c, "expect") == "accept",
        s(c, "canonical").to_owned(),
    )
}

fn check_decode(ans: &Answer, accept: bool, want_hex: &str) -> Verdict {
    if accept {
        Verdict::of(result_of(ans).and_then(|x| same_str(x, "bytes_hex", want_hex)))
    } else {
        Verdict::of(is_error(ans, None))
    }
}

/// `crypto/codec-differential.json`: strict JSON (+ canonical form), JCS numbers, base64url and
/// standard base64 encode/decode.
pub(super) fn codec_differential(ctx: &Context, r: &mut Runner<'_>) -> Result<(), String> {
    let doc = ctx.load("crypto/codec-differential.json")?;
    for c in a(&doc, "strict_json") {
        let (id, input, accept, canonical) = parse_case(c);
        r.case(&id, "json.parse_strict", input, move |ans| {
            if accept {
                Verdict::of(result_of(ans).and_then(|x| same_str(x, "canonical", &canonical)))
            } else {
                Verdict::of(is_error(ans, None))
            }
        });
        if r.aborted() {
            return Ok(());
        }
    }
    for (i, c) in a(&doc, "jcs_numbers").iter().enumerate() {
        let want = s(c, "expect");
        r.case(
            &format!("jcs_numbers[{i}] {}", s(c, "bits_hex")),
            "jcs.number",
            json!({ "bits_hex": s(c, "bits_hex") }),
            |ans| Verdict::of(result_of(ans).and_then(|x| same_str(x, "text", want))),
        );
        if r.aborted() {
            return Ok(());
        }
    }
    for (section, enc, dec) in [
        ("base64url", "base64url.encode", "base64url.decode"),
        ("base64_std", "base64.encode", "base64.decode"),
    ] {
        let sec = doc.get(section).cloned().unwrap_or(Value::Null);
        for (i, c) in a(&sec, "encode").iter().enumerate() {
            let want = s(c, "expect");
            r.case(
                &format!("{section}.encode[{i}]"),
                enc,
                json!({ "bytes_hex": s(c, "bytes_hex") }),
                |ans| Verdict::of(result_of(ans).and_then(|x| same_str(x, "text", want))),
            );
        }
        for (i, c) in a(&sec, "decode").iter().enumerate() {
            let max = c
                .get("max_bytes")
                .and_then(Value::as_u64)
                .unwrap_or(DEFAULT_DECODE_MAX_BYTES);
            let accept = s(c, "expect") == "accept";
            let want = s(c, "bytes_hex");
            r.case(
                &format!("{section}.decode[{i}] {}", s(c, "covers")),
                dec,
                json!({ "text": s(c, "input"), "max_bytes": max }),
                move |ans| check_decode(ans, accept, want),
            );
            if r.aborted() {
                return Ok(());
            }
        }
    }
    Ok(())
}

/// `federation/rfc8785.json`: the two structure vectors of RFC 8785 section 3.2 (parse then
/// canonicalize, as text and as UTF-8 hex) and the 24 ES6 number samples.
pub(super) fn rfc8785(ctx: &Context, r: &mut Runner<'_>) -> Result<(), String> {
    let doc = ctx.load("federation/rfc8785.json")?;
    for v in a(&doc, "vectors") {
        let want = s(v, "expectedCanonical");
        let want_hex = v.get("expectedHex").and_then(Value::as_str);
        r.case(
            s(v, "name"),
            "json.parse_strict",
            json!({ "input_hex": hex_encode(s(v, "inputJson").as_bytes()) }),
            |ans| {
                Verdict::of(result_of(ans).and_then(|x| {
                    same_str(x, "canonical", want)?;
                    match want_hex {
                        Some(h) => {
                            let got = hex_encode(s(x, "canonical").as_bytes());
                            if got == h {
                                Ok(())
                            } else {
                                Err(format!("canonical bytes {got}, expected {h}"))
                            }
                        }
                        None => Ok(()),
                    }
                }))
            },
        );
    }
    for (i, v) in a(&doc, "numberSamples").iter().enumerate() {
        let want = s(v, "expected");
        r.case(
            &format!("numberSamples[{i}] {}", s(v, "ieee754Hex")),
            "jcs.number",
            json!({ "bits_hex": s(v, "ieee754Hex") }),
            |ans| Verdict::of(result_of(ans).and_then(|x| same_str(x, "text", want))),
        );
    }
    Ok(())
}
