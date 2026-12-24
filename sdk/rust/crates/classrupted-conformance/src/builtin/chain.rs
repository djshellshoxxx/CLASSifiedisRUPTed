//! `chain.*` operations: the chain rules (CR-PROTO-0003 CRP-ENV-070/071). An envelope given to
//! `chain.decide` is verified under profile `portable` before it is placed.

use super::{bad, In, R};
use crate::protocol::Answer;
use classrupted_codec::{canonicalize, parse_strict, CanonOptions, ParseOptions, Value as Json};
use classrupted_core::chain::{self, json, ChainError};
use classrupted_core::{Envelope, Profile, VerifyOptions};
use classrupted_crypto::ed25519::Ed25519Verifier;
use serde_json::Value;

fn codec_value(v: &Value) -> R<Json> {
    match parse_strict(&v.to_string(), &ParseOptions::default()) {
        Ok(j) => Ok(j),
        Err(e) => bad(format!("input is not strict JSON: {e}")),
    }
}

fn serde_value(v: &Json) -> R<Value> {
    let text = match canonicalize(v, &CanonOptions::default()) {
        Ok(t) => t,
        Err(e) => return bad(format!("result is not canonicalizable: {e}")),
    };
    match serde_json::from_str(&text) {
        Ok(v) => Ok(v),
        Err(e) => bad(format!("result is not JSON: {e}")),
    }
}

fn answer(result: Result<Json, ChainError>) -> R<Answer> {
    match result {
        Ok(v) => Ok(Answer::ok(serde_value(&v)?)),
        Err(e) => {
            let Value::Object(mut extra) = serde_value(&json::error_value(&e))? else {
                return bad("error is not an object");
            };
            extra.remove("code");
            Ok(Answer::err_with(e.code(), extra))
        }
    }
}

fn place(i: In<'_>, input: &Json) -> R<Result<Json, ChainError>> {
    let options = VerifyOptions::new(i.i64("nowMs")?).profile(Profile::Portable);
    let verified = Envelope::parse_text(i.str("envelope")?, &options)
        .map_err(ChainError::from)
        .and_then(|e| chain::verify_chain_envelope(&e, &options, &Ed25519Verifier));
    Ok(verified.and_then(|(link, _)| json::decide_value(&link, input)))
}

pub(super) fn run(op: &str, i: In<'_>) -> R<Answer> {
    let input = codec_value(i.0)?;
    answer(match op {
        "chain.decide" => place(i, &input)?,
        "chain.drain" => json::drain_value(&input),
        "chain.expired" => json::expired_value(&input),
        _ => json::verify_chain_value(&input),
    })
}
