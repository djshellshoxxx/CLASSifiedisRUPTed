//! The in-process adapter: answers adapter-protocol requests with the Rust SDK crates.
//!
//! This is the *reference implementation of the adapter protocol*: it speaks exactly the JSON
//! shapes of `protocol/conformance/ADAPTER-PROTOCOL.md`, so the suite runners cannot tell it from
//! a child process. Each operation is a thin translation of JSON to the crates' public API and
//! back; no protocol logic lives here.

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
        match self.val(k)?.as_i64() {
            Some(n) => Ok(n),
            None => bad(format!("input member `{k}` is not an integer")),
        }
    }

    pub(crate) fn u64(&self, k: &str) -> R<u64> {
        match self.val(k)?.as_u64() {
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
}
