//! The in-process adapter: answers adapter-protocol requests with the Rust SDK crates.
//!
//! This is the *reference implementation of the adapter protocol*: it speaks exactly the JSON
//! shapes of `protocol/conformance/ADAPTER-PROTOCOL.md`, so the suite runners cannot tell it from
//! a child process. Each operation is a thin translation of JSON to the crates' public API and
//! back; no protocol logic lives here.

mod chain;
mod codec;
mod constants;
mod crypto;
mod envelope;
mod matching;
mod request;

use crate::protocol::{
    Adapter, Answer, CallError, Profile, Request, ADAPTER_PROTOCOL_VERSION, ERR_BAD_REQUEST,
    ERR_UNSUPPORTED,
};
use crate::util::hex_decode;
use serde_json::{json, Map, Value};

/// `Number.MAX_SAFE_INTEGER`, the largest integer a JavaScript number holds exactly.
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// The integer a JSON number token denotes the way JavaScript reads it. JavaScript has one number type,
/// so `0.0`, `-0.0`, `1e0` and `1999913600000.0` are the integers `0`, `0`, `1` and `1999913600000`;
/// `serde_json` keeps such tokens as `f64`, so besides `as_i64` an integral `f64` of magnitude at most
/// `2^53 - 1` is accepted. Fractional, larger and non-number values are `None`.
pub(crate) fn json_i64(v: &Value) -> Option<i64> {
    let Value::Number(n) = v else {
        return None;
    };
    if let Some(i) = n.as_i64() {
        return Some(i);
    }
    let f = n.as_f64()?;
    (f.fract() == 0.0 && f.abs() <= MAX_SAFE_INTEGER).then_some(f as i64)
}

/// [`json_i64`] restricted to non-negative values.
pub(crate) fn json_u64(v: &Value) -> Option<u64> {
    let Value::Number(n) = v else {
        return None;
    };
    if let Some(u) = n.as_u64() {
        return Some(u);
    }
    u64::try_from(json_i64(v)?).ok()
}

/// A malformed request (missing or mistyped member).
pub(crate) struct Bad(pub(crate) String);

pub(crate) type R<T> = Result<T, Bad>;

pub(crate) fn bad<T>(msg: impl Into<String>) -> R<T> {
    Err(Bad(msg.into()))
}

/// Typed access to the members of a request `input`.
#[derive(Clone, Copy)]
pub(crate) struct In<'a>(pub(crate) &'a Value);

impl<'a> In<'a> {
    pub(crate) fn val(&self, k: &str) -> R<&'a Value> {
        match self.0.get(k) {
            Some(v) => Ok(v),
            None => bad(format!("missing input member `{k}`")),
        }
    }

    pub(crate) fn str(&self, k: &str) -> R<&'a str> {
        match self.val(k)?.as_str() {
            Some(s) => Ok(s),
            None => bad(format!("input member `{k}` is not a string")),
        }
    }

    /// Absent or `null` is `None`; a string is `Some`; anything else is malformed.
    pub(crate) fn opt_str(&self, k: &str) -> R<Option<&'a str>> {
        match self.0.get(k) {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(s)) => Ok(Some(s.as_str())),
            Some(_) => bad(format!("input member `{k}` is not a string")),
        }
    }

    pub(crate) fn i64(&self, k: &str) -> R<i64> {
        match json_i64(self.val(k)?) {
            Some(n) => Ok(n),
            None => bad(format!("input member `{k}` is not an integer")),
        }
    }

    pub(crate) fn u64(&self, k: &str) -> R<u64> {
        match json_u64(self.val(k)?) {
            Some(n) => Ok(n),
            None => bad(format!("input member `{k}` is not an unsigned integer")),
        }
    }

    pub(crate) fn bool_or(&self, k: &str, default: bool) -> R<bool> {
        match self.0.get(k) {
            None | Some(Value::Null) => Ok(default),
            Some(Value::Bool(b)) => Ok(*b),
            Some(_) => bad(format!("input member `{k}` is not a boolean")),
        }
    }

    pub(crate) fn arr(&self, k: &str) -> R<&'a Vec<Value>> {
        match self.val(k)?.as_array() {
            Some(a) => Ok(a),
            None => bad(format!("input member `{k}` is not an array")),
        }
    }

    pub(crate) fn obj(&self, k: &str) -> R<&'a Map<String, Value>> {
        match self.val(k)?.as_object() {
            Some(o) => Ok(o),
            None => bad(format!("input member `{k}` is not an object")),
        }
    }

    pub(crate) fn hex(&self, k: &str) -> R<Vec<u8>> {
        match hex_decode(self.str(k)?) {
            Some(b) => Ok(b),
            None => bad(format!("input member `{k}` is not hex")),
        }
    }
}

pub(crate) fn core_profile(p: Option<Profile>) -> classrupted_core::Profile {
    match p {
        Some(Profile::Portable) => classrupted_core::Profile::Portable,
        _ => classrupted_core::Profile::Compat,
    }
}

/// An `ok` answer from a JSON literal.
pub(crate) fn ok(v: Value) -> R<Answer> {
    Ok(Answer::ok(v))
}

/// The in-process SDK adapter.
#[derive(Clone, Copy, Debug, Default)]
pub struct BuiltinAdapter;

impl Adapter for BuiltinAdapter {
    fn call(&mut self, request: &Request) -> Result<Answer, CallError> {
        Ok(handle(request))
    }
}

/// Answers one request (never panics; malformed input is `ADAPTER_BAD_REQUEST`).
pub fn handle(r: &Request) -> Answer {
    match dispatch(r) {
        Ok(a) => a,
        Err(Bad(m)) => {
            let mut extra = Map::new();
            extra.insert("message".into(), json!(m));
            Answer::err_with(ERR_BAD_REQUEST, extra)
        }
    }
}

fn dispatch(r: &Request) -> R<Answer> {
    let i = In(&r.input);
    let p = r.profile;
    match r.op.as_str() {
        "meta.hello" => ok(json!({
            "adapter": "classrupted-sdk-rust (builtin)",
            "version": env!("CARGO_PKG_VERSION"),
            "protocol": ADAPTER_PROTOCOL_VERSION,
        })),
        "ed25519.verify_strict" => crypto::verify_strict(i),
        "ed25519.public_key" => crypto::public_key(i),
        "ed25519.sign" => crypto::sign(i),
        "did.encode" => crypto::did_encode(i),
        "did.decode" => crypto::did_decode(i),
        "did.decode_strict" => crypto::did_decode_strict(i),
        "json.parse_strict" => codec::parse_strict(i),
        "jcs.number" => codec::jcs_number(i),
        "base64url.encode" => codec::base64_encode(i, true),
        "base64url.decode" => codec::base64_decode(i, true),
        "base64.encode" => codec::base64_encode(i, false),
        "base64.decode" => codec::base64_decode(i, false),
        "envelope.verify" => envelope::verify(i, p),
        "envelope.sign" => envelope::sign(i, p),
        "created_at.parse" => envelope::created_at(i, p),
        "request.content_digest" => request::content_digest(i),
        "request.verify_digest" => request::verify_digest(i),
        "request.signature_base" => request::signature_base(i),
        "request.sign" => request::sign(i),
        "request.verify_sequence" => request::verify_sequence(i),
        op @ ("chain.decide" | "chain.drain" | "chain.expired" | "chain.verify_chain") => {
            chain::run(op, i)
        }
        "cycles.discover" => matching::discover(i),
        "cycles.canonical_ring" => matching::canonical_ring(i),
        "cycles.cycle_key" => matching::cycle_key(i),
        "local.match" => matching::local_match(i),
        "constants.get" => constants::get(),
        "errors.describe" => constants::describe(i),
        other => {
            let mut extra = Map::new();
            extra.insert("message".into(), json!(format!("unknown op `{other}`")));
            Ok(Answer::err_with(ERR_UNSUPPORTED, extra))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call(op: &str, input: Value) -> Answer {
        handle(&Request {
            id: 1,
            suite: "t".into(),
            op: op.into(),
            profile: None,
            input,
        })
    }

    #[test]
    fn unknown_op_is_unsupported_and_bad_input_is_bad_request() {
        assert_eq!(call("nope", json!({})).code(), Some(ERR_UNSUPPORTED));
        assert_eq!(
            call("ed25519.verify_strict", json!({})).code(),
            Some(ERR_BAD_REQUEST)
        );
        assert_eq!(
            call(
                "ed25519.verify_strict",
                json!({"pk_hex": "zz", "msg_hex": "", "sig_hex": ""})
            )
            .code(),
            Some(ERR_BAD_REQUEST)
        );
    }

    #[test]
    fn hello_names_the_protocol() {
        let a = call("meta.hello", json!({}));
        assert_eq!(a.result().and_then(|r| r.get("protocol")), Some(&json!(1)));
    }

    /// JavaScript has one number type: `0.0`, `1e0` and `1999913600000.0` are integers there, and the
    /// reference harness accepts them wherever it accepts `0`, `1` and `1999913600000`. serde_json keeps
    /// such tokens as `f64`, so the integer accessors must accept an integral binary64 value of at most
    /// `2^53 - 1` in magnitude.
    #[test]
    fn integer_accessors_accept_integer_valued_float_tokens() {
        let parse = |t: &str| serde_json::from_str::<Value>(t).unwrap();
        for (token, want) in [
            ("0", 0_i64),
            ("0.0", 0),
            ("-0.0", 0),
            ("1e0", 1),
            ("1E2", 100),
            ("1999913600000.0", 1_999_913_600_000),
            ("-5.0", -5),
            ("9007199254740991.0", 9_007_199_254_740_991),
            ("-9007199254740991.0", -9_007_199_254_740_991),
            ("12", 12),
        ] {
            let v = parse(&format!("{{\"n\": {token}}}"));
            assert_eq!(In(&v).i64("n").ok(), Some(want), "i64 {token}");
        }
        for (token, want) in [
            ("0", 0_u64),
            ("7.0", 7),
            ("1e3", 1000),
            ("9007199254740991.0", 9_007_199_254_740_991),
        ] {
            let v = parse(&format!("{{\"n\": {token}}}"));
            assert_eq!(In(&v).u64("n").ok(), Some(want), "u64 {token}");
        }
        for token in [
            "1.5",
            "-0.5",
            "1e300",
            "9007199254740992.0",
            "-9007199254740992.0",
            "1e16",
            "\"5\"",
            "null",
            "true",
            "[]",
        ] {
            let v = parse(&format!("{{\"n\": {token}}}"));
            assert!(In(&v).i64("n").is_err(), "i64 must reject {token}");
        }
        for token in ["-1.0", "-1", "2.5", "1e300", "9007199254740992.0"] {
            let v = parse(&format!("{{\"n\": {token}}}"));
            assert!(In(&v).u64("n").is_err(), "u64 must reject {token}");
        }
    }

    /// The spurious `ADAPTER_BAD_REQUEST` of the review: a request that spells its integers as floats
    /// (`now: 1999913600000.0`, `lmax: 5.0`, `distanceBucket: 0.0`) is the same request.
    #[test]
    fn integer_valued_float_tokens_are_not_a_bad_request_in_matching_operations() {
        let edge = |from: &str, to: &str, bucket: &str, created: &str| {
            serde_json::from_str::<Value>(&format!(
                "{{\"giverId\":\"{from}\",\"receiverId\":\"{to}\",\"inventoryItemId\":\"item:{from}\",\"listingCid\":\"listing:{from}\",\"wantCid\":\"want:{to}\",\"valueMinor\":\"100\",\"currency\":\"CAD\",\"distanceBucket\":{bucket},\"wantCreatedAt\":{created}}}"
            ))
            .unwrap()
        };
        let request = |bucket: &str, created: &str, now: &str, lmax: &str| {
            let text = format!(
                "{{\"now\":{now},\"edges\":[{},{}],\"options\":{{\"lmax\":{lmax}}},\"clock\":{{\"kind\":\"zero\"}}}}",
                edge("a", "b", bucket, created),
                edge("b", "a", bucket, created)
            );
            serde_json::from_str::<Value>(&text).unwrap()
        };
        let ints = call(
            "cycles.discover",
            request("0", "1999913600000", "2000000000000", "5"),
        );
        let floats = call(
            "cycles.discover",
            request("0.0", "1999913600000.0", "2000000000000.0", "5.0"),
        );
        assert_eq!(ints.code(), None, "{ints:?}");
        assert_eq!(floats.code(), None, "spurious bad request: {floats:?}");
        let exp = |a: &Answer| {
            a.result().cloned().map(|mut r| {
                if let Some(stats) = r.get_mut("stats").and_then(Value::as_object_mut) {
                    stats.remove("durationMs");
                }
                r
            })
        };
        assert_eq!(exp(&ints), exp(&floats));
        // a genuinely fractional or out-of-range value is still a bad request
        for (bucket, created, now, lmax) in [
            ("0.5", "1999913600000", "2000000000000", "5"),
            ("0", "1999913600000.5", "2000000000000", "5"),
            ("0", "1999913600000", "2000000000000.5", "5"),
            ("0", "1999913600000", "9007199254740992.0", "5"),
            ("0", "1999913600000", "2000000000000", "5.5"),
        ] {
            let a = call("cycles.discover", request(bucket, created, now, lmax));
            assert_eq!(
                a.code(),
                Some(ERR_BAD_REQUEST),
                "{bucket} {created} {now} {lmax}: {a:?}"
            );
        }
        // canonical_ring and cycle_key read the same members
        let legs = format!(
            "{},{}",
            edge("a", "b", "0.0", "1999913600000.0"),
            edge("b", "a", "0.0", "1999913600000.0")
        );
        let ring = serde_json::from_str::<Value>(&format!("{{\"legs\":[{legs}]}}")).unwrap();
        assert_eq!(call("cycles.canonical_ring", ring.clone()).code(), None);
        assert_eq!(call("cycles.cycle_key", ring).code(), None);
    }
    /// R2-match-F2: the codec size/depth options, the base64 `max_bytes` and `request.sign`'s
    /// `expires_in_sec` go through the same integer reader as the matching options, so a float
    /// spelling of an integer (`1000.0`, `1e3`) is the same request (ADAPTER-PROTOCOL.md section 3:
    /// `1` and `1.0` are equal numbers), and a genuinely fractional value is still refused.
    #[test]
    fn integer_valued_float_tokens_are_not_a_bad_request_in_codec_options() {
        let parse = |t: &str| serde_json::from_str::<Value>(t).unwrap();
        // 4 bytes of `[1]` + padding is far under every limit below; `maxDepth` 1 is still enough.
        let strict = |opts: &str| {
            call(
                "json.parse_strict",
                parse(&format!("{{\"input_hex\":\"5b315d\",\"options\":{opts}}}")),
            )
        };
        let want = strict("{\"maxBytes\":1000,\"maxDepth\":2,\"maxRawBytes\":4000}");
        assert_eq!(want.code(), None, "{want:?}");
        assert_eq!(
            want.result().and_then(|r| r.get("canonical")),
            Some(&json!("[1]"))
        );
        for opts in [
            "{\"maxBytes\":1000.0,\"maxDepth\":2.0,\"maxRawBytes\":4000.0}",
            "{\"maxBytes\":1e3,\"maxDepth\":2e0,\"maxRawBytes\":4E3}",
        ] {
            let got = strict(opts);
            assert_eq!(got.code(), None, "spurious bad request for {opts}: {got:?}");
            assert_eq!(got.result(), want.result(), "{opts}");
        }
        // the limit is honoured, not just parsed: a float-spelled `maxDepth` of 1.0 still rejects `[[1]]`
        let deep = call(
            "json.parse_strict",
            parse("{\"input_hex\":\"5b5b315d5d\",\"options\":{\"maxDepth\":1.0}}"),
        );
        assert_eq!(deep.code(), Some(codec::CODEC_REJECTED), "{deep:?}");
        // fractional, negative and out-of-range sizes are still a bad request
        for opts in [
            "{\"maxBytes\":1.5}",
            "{\"maxDepth\":-1.0}",
            "{\"maxRawBytes\":1e300}",
            "{\"maxBytes\":\"10\"}",
        ] {
            assert_eq!(strict(opts).code(), Some(ERR_BAD_REQUEST), "{opts}");
        }

        for op in ["base64url.decode", "base64.decode"] {
            let decode = |max: &str| {
                call(
                    op,
                    parse(&format!("{{\"text\":\"AQID\",\"max_bytes\":{max}}}")),
                )
            };
            let want = decode("3");
            assert_eq!(want.code(), None, "{op}: {want:?}");
            for max in ["3.0", "3e0", "30E-1"] {
                assert_eq!(decode(max).result(), want.result(), "{op} {max}");
            }
            // the limit is honoured: 2.0 is too small for 3 decoded bytes
            assert_eq!(decode("2.0").code(), Some(codec::CODEC_REJECTED), "{op}");
            assert_eq!(decode("2.5").code(), Some(ERR_BAD_REQUEST), "{op}");
        }
    }

    /// R2-match-F2 (second half): `request.sign` with `expires_in_sec` spelled as a float.
    #[test]
    fn integer_valued_float_tokens_are_not_unsignable_in_request_sign() {
        let sign = |expires: &str| {
            let text = format!(
                "{{\"seed_hex\":\"{}\",\"keyid\":\"k\",\"nonce\":\"n\",\"now_ms\":1793786400000,\"request\":{{\"method\":\"POST\",\"target_uri\":\"https://relay.example/fed/v1/inbox\",\"headers\":[],\"body_hex\":\"7b7d\"}},\"options\":{{\"profile\":\"device\",\"expires_in_sec\":{expires}}}}}",
                "07".repeat(32)
            );
            call(
                "request.sign",
                serde_json::from_str::<Value>(&text).unwrap(),
            )
        };
        let want = sign("300");
        assert_eq!(want.code(), None, "{want:?}");
        for expires in ["300.0", "3e2", "3.0E2"] {
            let got = sign(expires);
            assert_eq!(got.code(), None, "unsignable for {expires}: {got:?}");
            assert_eq!(got.result(), want.result(), "{expires}");
        }
        // the lifetime is honoured: 1.0 differs from 300 (the `expires` parameter is covered)
        let one = sign("1.0");
        assert_eq!(one.code(), None, "{one:?}");
        assert_ne!(one.result(), want.result());
        assert_eq!(one.result(), sign("1").result());
        // fractional, negative and non-numeric lifetimes stay unsignable
        for expires in ["1.5", "-1.0", "-1", "\"300\"", "null"] {
            assert_eq!(
                sign(expires).code(),
                Some("FEDERATION_REQUEST_SIGNATURE_INVALID"),
                "{expires}"
            );
        }
    }
}
