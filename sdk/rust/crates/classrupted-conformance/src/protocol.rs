//! The adapter protocol: JSON requests and answers between the runner and an implementation.
//!
//! Normative description: `protocol/conformance/ADAPTER-PROTOCOL.md`. This module is its
//! machine form: [`Request`], [`Answer`], the reserved `ADAPTER_*` error codes and the
//! [`Adapter`] trait both the in-process SDK adapter and the child-process adapter implement.

use serde_json::{json, Map, Value};
use std::fmt;

/// Version of the adapter protocol spoken by this crate.
pub const ADAPTER_PROTOCOL_VERSION: u64 = 1;

/// The adapter does not implement the operation: the case is *skipped*, not failed.
pub const ERR_UNSUPPORTED: &str = "ADAPTER_UNSUPPORTED";
/// The request was malformed (missing or mistyped input member): the case fails.
pub const ERR_BAD_REQUEST: &str = "ADAPTER_BAD_REQUEST";
/// The adapter crashed or hit a bug while handling the case: the case fails.
pub const ERR_INTERNAL: &str = "ADAPTER_INTERNAL";
/// Prefix reserved for adapter-level (non-protocol) errors.
pub const ERR_PREFIX: &str = "ADAPTER_";

/// Behavioural profile of a suite (CR-PROTO-0003 CRP-PRF-001..003: `compat` follows the TypeScript reference,
/// `portable` is the spec-strict reading).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Profile {
    /// TypeScript-compatible behaviour.
    Compat,
    /// Spec-strict behaviour (CRP-ENV-005, CRP-ENV-006, CRP-SER-002).
    Portable,
}

impl Profile {
    /// Both profiles, in report order.
    pub const ALL: [Profile; 2] = [Profile::Compat, Profile::Portable];

    /// Wire name.
    pub const fn as_str(self) -> &'static str {
        match self {
            Profile::Compat => "compat",
            Profile::Portable => "portable",
        }
    }

    /// Parses a wire name (exact, lower case).
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "compat" => Some(Profile::Compat),
            "portable" => Some(Profile::Portable),
            _ => None,
        }
    }
}

impl fmt::Display for Profile {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// One request line.
#[derive(Clone, Debug, PartialEq)]
pub struct Request {
    /// Correlation id, unique within a run; echoed by the adapter.
    pub id: u64,
    /// Suite the case belongs to (informational: adapters dispatch on [`Request::op`]).
    pub suite: String,
    /// Operation name, e.g. `envelope.verify`.
    pub op: String,
    /// Profile the operation must follow, where the operation depends on one.
    pub profile: Option<Profile>,
    /// Operation input (always a JSON object).
    pub input: Value,
}

impl Request {
    /// The JSON object written on one line.
    pub fn to_json(&self) -> Value {
        let mut m = Map::new();
        m.insert("id".into(), json!(self.id));
        m.insert("suite".into(), json!(self.suite));
        m.insert("op".into(), json!(self.op));
        if let Some(p) = self.profile {
            m.insert("profile".into(), json!(p.as_str()));
        }
        m.insert("input".into(), self.input.clone());
        Value::Object(m)
    }

    /// Parses a request line (used by the in-process adapter tests and by adapters written in Rust).
    pub fn from_json(v: &Value) -> Result<Self, String> {
        let o = v.as_object().ok_or("request is not an object")?;
        let id = o
            .get("id")
            .and_then(Value::as_u64)
            .ok_or("request.id is not an unsigned integer")?;
        let suite = o
            .get("suite")
            .and_then(Value::as_str)
            .ok_or("request.suite is not a string")?
            .to_owned();
        let op = o
            .get("op")
            .and_then(Value::as_str)
            .ok_or("request.op is not a string")?
            .to_owned();
        let profile = match o.get("profile") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) => Some(Profile::parse(s).ok_or("request.profile is unknown")?),
            Some(_) => return Err("request.profile is not a string".into()),
        };
        let input = o.get("input").cloned().unwrap_or_else(|| json!({}));
        if !input.is_object() {
            return Err("request.input is not an object".into());
        }
        Ok(Self {
            id,
            suite,
            op,
            profile,
            input,
        })
    }
}

/// What an adapter answered to one request.
#[derive(Clone, Debug, PartialEq)]
pub enum Answer {
    /// `{"ok": true, "result": ...}`: the operation succeeded.
    Ok(Value),
    /// `{"ok": false, "error": {"code": ...}}`: the operation returned an error (a protocol-level
    /// verdict such as a rejected signature, or an `ADAPTER_*` failure).
    Err(Value),
}

impl Answer {
    /// A success carrying `result`.
    pub fn ok(result: Value) -> Self {
        Answer::Ok(result)
    }

    /// An error with only a `code`.
    pub fn err(code: &str) -> Self {
        Answer::Err(json!({ "code": code }))
    }

    /// An error with a `code` and extra members (`reason`, `fields`, `message`).
    pub fn err_with(code: &str, extra: Map<String, Value>) -> Self {
        let mut m = Map::new();
        m.insert("code".into(), json!(code));
        m.extend(extra);
        Answer::Err(Value::Object(m))
    }

    /// `true` for [`Answer::Ok`].
    pub fn is_ok(&self) -> bool {
        matches!(self, Answer::Ok(_))
    }

    /// The result object of a success.
    pub fn result(&self) -> Option<&Value> {
        match self {
            Answer::Ok(v) => Some(v),
            Answer::Err(_) => None,
        }
    }

    /// The error object of a failure.
    pub fn error(&self) -> Option<&Value> {
        match self {
            Answer::Ok(_) => None,
            Answer::Err(v) => Some(v),
        }
    }

    /// The error `code`, if this is an error.
    pub fn code(&self) -> Option<&str> {
        self.error()
            .and_then(|e| e.get("code"))
            .and_then(Value::as_str)
    }

    /// `Some(code)` if this is an adapter-level failure (`ADAPTER_*`) rather than a verdict.
    pub fn adapter_failure(&self) -> Option<&str> {
        self.code().filter(|c| c.starts_with(ERR_PREFIX))
    }

    /// The response line for request `id`.
    pub fn to_response_json(&self, id: u64) -> Value {
        match self {
            Answer::Ok(r) => json!({ "id": id, "ok": true, "result": r }),
            Answer::Err(e) => json!({ "id": id, "ok": false, "error": e }),
        }
    }

    /// Validates and decodes a response line for request `id`.
    pub fn from_response_json(v: &Value, id: u64) -> Result<Self, String> {
        let o = v.as_object().ok_or("response is not a JSON object")?;
        match o.get("id").and_then(Value::as_u64) {
            Some(got) if got == id => {}
            Some(got) => return Err(format!("response id {got} does not match request id {id}")),
            None => return Err("response.id missing or not an unsigned integer".into()),
        }
        match o.get("ok").and_then(Value::as_bool) {
            Some(true) => {
                let r = o.get("result").ok_or("ok response without `result`")?;
                if !r.is_object() {
                    return Err("`result` is not an object".into());
                }
                Ok(Answer::Ok(r.clone()))
            }
            Some(false) => {
                let e = o.get("error").ok_or("error response without `error`")?;
                if e.get("code").and_then(Value::as_str).is_none() {
                    return Err("`error.code` missing or not a string".into());
                }
                Ok(Answer::Err(e.clone()))
            }
            None => Err("response.ok missing or not a boolean".into()),
        }
    }
}

/// Why a request produced no [`Answer`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CallError {
    /// The adapter process could not be started.
    Spawn(String),
    /// No complete response line within the per-case timeout (the process was killed).
    Timeout,
    /// The adapter closed its output or exited.
    Closed(String),
    /// A line was not a valid response (bad JSON, wrong id, wrong shape, line too long).
    BadResponse(String),
    /// Writing the request failed.
    Io(String),
}

impl fmt::Display for CallError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            CallError::Spawn(m) => write!(f, "cannot start adapter: {m}"),
            CallError::Timeout => f.write_str("timeout (adapter killed)"),
            CallError::Closed(m) => write!(f, "adapter closed: {m}"),
            CallError::BadResponse(m) => write!(f, "bad response: {m}"),
            CallError::Io(m) => write!(f, "i/o error: {m}"),
        }
    }
}

impl std::error::Error for CallError {}

/// Something that answers adapter-protocol requests: the in-process SDK or a child process.
pub trait Adapter {
    /// Sends `request` and waits for its answer.
    fn call(&mut self, request: &Request) -> Result<Answer, CallError>;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn response_roundtrip_and_validation() {
        let a = Answer::ok(json!({"x": 1}));
        let line = a.to_response_json(7);
        assert_eq!(Answer::from_response_json(&line, 7), Ok(a));
        let e = Answer::err("FED_SIGNATURE_INVALID");
        assert_eq!(
            Answer::from_response_json(&e.to_response_json(3), 3),
            Ok(e.clone())
        );
        assert_eq!(e.code(), Some("FED_SIGNATURE_INVALID"));
        assert_eq!(e.adapter_failure(), None);
        assert_eq!(
            Answer::err(ERR_UNSUPPORTED).adapter_failure(),
            Some(ERR_UNSUPPORTED)
        );
        assert!(Answer::from_response_json(&line, 8).is_err());
        assert!(Answer::from_response_json(&json!([]), 1).is_err());
        assert!(Answer::from_response_json(&json!({"id":1,"ok":true}), 1).is_err());
        assert!(Answer::from_response_json(&json!({"id":1,"ok":true,"result":3}), 1).is_err());
        assert!(Answer::from_response_json(&json!({"id":1,"ok":false,"error":{}}), 1).is_err());
        assert!(Answer::from_response_json(&json!({"id":1,"ok":"yes"}), 1).is_err());
    }

    #[test]
    fn request_roundtrip() {
        let r = Request {
            id: 5,
            suite: "s".into(),
            op: "o".into(),
            profile: Some(Profile::Portable),
            input: json!({"a": 1}),
        };
        assert_eq!(Request::from_json(&r.to_json()), Ok(r));
        assert!(
            Request::from_json(&json!({"id": 1, "suite": "s", "op": "o", "input": 3})).is_err()
        );
        assert!(
            Request::from_json(&json!({"id": 1, "suite": "s", "op": "o", "profile": "x"})).is_err()
        );
    }
}
