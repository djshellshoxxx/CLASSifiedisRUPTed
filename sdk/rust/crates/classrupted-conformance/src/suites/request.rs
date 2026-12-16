//! Suites `rfc9421` (golden fixtures) and `rfc9421-differential` (class CC-5).

use super::{a, is_error, result_of, s, same_bool, same_str, Context, Runner, Verdict};
use crate::protocol::Answer;
use crate::util::hex_encode;
use classrupted_codec::{base64, base64url};
use serde_json::{json, Map, Value};

const SIGNATURE_INVALID: &str = "FEDERATION_REQUEST_SIGNATURE_INVALID";
const DEVICE_TAG: &str = "classrup/relay-request/v1";

/// Headers the way the TypeScript oracle received them: a record, where a repeated *identical*
/// spelling overwrites the earlier value (in place) and spellings that differ only in case stay
/// separate. The result is the ordered `[name, value]` list the adapter protocol carries.
fn headers_of(pairs: &Value) -> Value {
    let mut out: Vec<(String, String)> = Vec::new();
    for p in pairs.as_array().map_or(&[][..], Vec::as_slice) {
        let (k, v) = (
            p.get(0).and_then(Value::as_str).unwrap_or(""),
            p.get(1).and_then(Value::as_str).unwrap_or(""),
        );
        match out.iter_mut().find(|(hk, _)| hk == k) {
            Some(slot) => slot.1 = v.to_owned(),
            None => out.push((k.to_owned(), v.to_owned())),
        }
    }
    Value::Array(out.into_iter().map(|(k, v)| json!([k, v])).collect())
}

/// `body` (UTF-8 text) or `body_hex` of a vector request, as `body_hex`.
fn body_hex(c: &Value) -> String {
    match (
        c.get("body_hex").and_then(Value::as_str),
        c.get("body").and_then(Value::as_str),
    ) {
        (Some(h), _) => h.to_owned(),
        (None, Some(b)) => hex_encode(b.as_bytes()),
        (None, None) => String::new(),
    }
}

fn request_of(c: &Value) -> Value {
    json!({
        "method": s(c, "method"),
        "target_uri": s(c, "target_uri"),
        "headers": headers_of(c.get("headers").unwrap_or(&Value::Null)),
        "body_hex": body_hex(c),
    })
}

fn is_failclosed(c: &Value) -> bool {
    c.get("uri_failclosed").and_then(Value::as_bool) == Some(true)
}

/// The verdict of an implementation that refuses a target URI outside the supported subset
/// (KD-14) at the signature-base step: only outcomes that come after the base change.
fn failclosed(expect: &Value) -> Value {
    let reason = expect.get("reason").and_then(Value::as_str);
    let after_base = expect.get("ok").and_then(Value::as_bool) == Some(true)
        || matches!(reason, Some("bad_signature" | "replay"));
    if after_base {
        json!({"ok": false, "outcome": "invalid"})
    } else {
        expect.clone()
    }
}

/// Error from a refusing sign/base operation: the right code and no reason.
fn refused(ans: &Answer) -> Result<(), String> {
    is_error(ans, Some(SIGNATURE_INVALID))?;
    match ans
        .error()
        .and_then(|e| e.get("reason"))
        .filter(|r| !r.is_null())
    {
        None => Ok(()),
        Some(r) => Err(format!(
            "unexpected reason {r} (signing and base errors carry none)"
        )),
    }
}

/// One verify step: compares an adapter step result with a vector `expect`.
fn check_step(got: &Value, want: &Value) -> Result<(), String> {
    let want_ok = want.get("ok").and_then(Value::as_bool) == Some(true);
    match got.get("ok").and_then(Value::as_bool) {
        Some(true) => {
            if !want_ok {
                return Err(format!("accepted, expected failure {want}"));
            }
            same_str(got, "keyid", s(want, "keyid"))?;
            same_str(got, "kind", s(want, "kind"))?;
            let (g, w) = (
                got.get("tag").and_then(Value::as_str),
                want.get("tag").and_then(Value::as_str),
            );
            if g == w {
                Ok(())
            } else {
                Err(format!("tag: expected {w:?}, got {g:?}"))
            }
        }
        Some(false) => {
            if want_ok {
                return Err(format!("rejected ({got}), expected success {want}"));
            }
            let (g, w) = (
                got.get("reason").and_then(Value::as_str),
                want.get("reason").and_then(Value::as_str),
            );
            if g != w {
                return Err(format!("reason: expected {w:?}, got {g:?}"));
            }
            same_str(got, "outcome", s(want, "outcome"))?;
            same_str(got, "code", SIGNATURE_INVALID)
        }
        None => Err(format!("step result has no boolean `ok`: {got}")),
    }
}

// ---- golden ------------------------------------------------------------------------------------

/// `federation/rfc9421.json`: RFC 9421 appendix B.2.6 (signature base, key, deterministic
/// signature), RFC 9530 digests and the ClassRupted device request (sign, then verify).
pub(super) fn golden(ctx: &Context, r: &mut Runner<'_>) -> Result<(), String> {
    let g = ctx.load("federation/rfc9421.json")?;
    let keys = ctx.load("federation/envelope-golden.json")?;

    // RFC 9421 Appendix B.2.6
    let b = g.get("appendixB26").ok_or("no appendixB26")?;
    let headers: Vec<Value> = b
        .get("headers")
        .and_then(Value::as_object)
        .map(|o| o.iter().map(|(k, v)| json!([k, v])).collect())
        .unwrap_or_default();
    let input = s(b, "signatureInput");
    let tail = input.split_once('=').map_or("", |(_, t)| t);
    let covered: Vec<&str> = a(b, "coveredComponents")
        .iter()
        .filter_map(Value::as_str)
        .collect();
    let base = s(b, "signatureBase");
    r.case(
        "appendixB26 signature base",
        "request.signature_base",
        json!({
            "method": s(b, "method"), "target_uri": s(b, "targetUri"), "headers": headers,
            "covered": covered, "params_tail": tail,
        }),
        |ans| Verdict::of(result_of(ans).and_then(|x| same_str(x, "base", base))),
    );
    let seed = base64url::decode(s(b, "secretKeyBase64url"), 32)
        .map_err(|e| format!("secret key: {e:?}"))?;
    let pk = base64url::decode(s(b, "publicKeyBase64url"), 32)
        .map_err(|e| format!("public key: {e:?}"))?;
    let sig_text = s(b, "signature");
    let sig_b64 = sig_text
        .split_once(":")
        .and_then(|(_, rest)| rest.strip_suffix(':'))
        .ok_or("malformed appendixB26 signature")?;
    let sig = base64::decode(sig_b64, 64).map_err(|e| format!("signature: {e:?}"))?;
    let (seed_hex, pk_hex, sig_hex) = (hex_encode(&seed), hex_encode(&pk), hex_encode(&sig));
    let msg_hex = hex_encode(base.as_bytes());
    r.case(
        "appendixB26 public key",
        "ed25519.public_key",
        json!({ "seed_hex": seed_hex }),
        |ans| Verdict::of(result_of(ans).and_then(|x| same_str(x, "pk_hex", &pk_hex))),
    );
    r.case(
        "appendixB26 signature is reproduced",
        "ed25519.sign",
        json!({ "seed_hex": seed_hex, "msg_hex": msg_hex }),
        |ans| Verdict::of(result_of(ans).and_then(|x| same_str(x, "sig_hex", &sig_hex))),
    );
    r.case(
        "appendixB26 signature verifies (strict)",
        "ed25519.verify_strict",
        json!({ "pk_hex": pk_hex, "msg_hex": msg_hex, "sig_hex": sig_hex }),
        |ans| Verdict::of(result_of(ans).map(|_| ())),
    );

    // RFC 9530 digests
    let d = g
        .get("rfc9530ContentDigest")
        .ok_or("no rfc9530ContentDigest")?;
    for (name, body, want) in [
        ("empty", String::new(), s(d, "emptyBodyDigest")),
        (
            "sample json",
            hex_encode(s(d, "sampleJsonBody").as_bytes()),
            s(d, "sampleJsonDigest"),
        ),
    ] {
        r.case(
            &format!("rfc9530 digest {name}"),
            "request.content_digest",
            json!({ "body_hex": body }),
            |ans| Verdict::of(result_of(ans).and_then(|x| same_str(x, "header", want))),
        );
    }

    // ClassRupted device request: sign (deterministic), then verify what was signed.
    let c = g
        .get("classrupDeviceRequest")
        .ok_or("no classrupDeviceRequest")?;
    let device_pk = keys
        .get("keys")
        .and_then(Value::as_object)
        .and_then(|m| m.values().find(|k| s(k, "seedHex") == s(c, "seedHex")))
        .map(|k| s(k, "publicKeyBase64url"))
        .ok_or("no golden key for the device-request seed")?;
    let device_pk_hex = hex_encode(
        &base64url::decode(device_pk, 32).map_err(|e| format!("device public key: {e:?}"))?,
    );
    let body_hex = hex_encode(s(c, "body").as_bytes());
    let request = json!({
        "method": s(c, "method"), "target_uri": s(c, "targetUri"), "headers": [], "body_hex": body_hex,
    });
    let (si, sg, cd) = (
        s(c, "signatureInput"),
        s(c, "signature"),
        s(c, "contentDigest"),
    );
    let now_ms = c.get("nowMs").cloned().unwrap_or(Value::Null);
    r.case(
        "device request sign",
        "request.sign",
        json!({
            "seed_hex": s(c, "seedHex"), "keyid": s(c, "keyid"), "nonce": s(c, "nonce"),
            "now_ms": now_ms, "request": request, "options": {},
        }),
        |ans| {
            Verdict::of(result_of(ans).and_then(|x| {
                same_str(x, "signature_input", si)?;
                same_str(x, "signature", sg)?;
                same_str(x, "content_digest", cd)
            }))
        },
    );
    let mut signed = request.clone();
    if let Some(m) = signed.as_object_mut() {
        m.insert(
            "headers".into(),
            json!([
                ["signature-input", si],
                ["SIGNATURE", sg],
                ["Content-Digest", cd]
            ]),
        );
    }
    let keyid = s(c, "keyid");
    r.case(
        "device request verify",
        "request.verify_sequence",
        json!({
            "keys": { keyid: { "public_key_hex": device_pk_hex, "kind": "device" } },
            "resolver_throws": [], "preload_nonces": [], "request_profile": "device",
            "steps": [{ "request": signed, "now_ms": now_ms }],
        }),
        |ans| {
            Verdict::of(result_of(ans).and_then(|x| {
                let step = a(x, "steps").first().ok_or("no step result")?;
                check_step(
                    step,
                    &json!({"ok": true, "keyid": keyid, "kind": "device", "tag": DEVICE_TAG}),
                )
            }))
        },
    );
    Ok(())
}

// ---- differential ------------------------------------------------------------------------------

/// A sign/base case: success is compared member by member, failure by code (no reason).
/// With `uri_failclosed` the verdict of an implementation that refuses the URI is the primary one.
fn check_signed(ans: &Answer, c: &Value, members: &[(&str, &str)], strict: bool) -> Verdict {
    let expect = &c["expect"];
    let expect_ok = expect.get("ok").and_then(Value::as_bool) == Some(true);
    let as_expected = |ans: &Answer| -> Result<(), String> {
        let x = result_of(ans)?;
        for (member, from) in members {
            same_str(x, member, s(expect, from))?;
        }
        Ok(())
    };
    if !expect_ok {
        return Verdict::of(refused(ans));
    }
    if !is_failclosed(c) {
        return Verdict::of(as_expected(ans));
    }
    match (refused(ans), strict) {
        (Ok(()), _) => Verdict::Annotated,
        (Err(why), true) => {
            Verdict::Fail(format!("expected the fail-closed verdict (KD-14): {why}"))
        }
        (Err(why), false) => match as_expected(ans) {
            Ok(()) => Verdict::Annotated,
            Err(_) => Verdict::Fail(format!(
                "neither fail-closed nor the TypeScript result: {why}"
            )),
        },
    }
}

fn verify_case(c: &Value) -> Value {
    let steps: Vec<Value> = a(c, "steps")
        .iter()
        .map(|st| json!({ "request": request_of(&st["request"]), "now_ms": st["now_ms"] }))
        .collect();
    let mut m = Map::new();
    for k in ["keys", "resolver_throws", "preload_nonces"] {
        m.insert(k.into(), c.get(k).cloned().unwrap_or(Value::Null));
    }
    if let Some(p) = c.get("profile").and_then(Value::as_str) {
        m.insert("request_profile".into(), json!(p));
    }
    m.insert("steps".into(), Value::Array(steps));
    Value::Object(m)
}

fn check_verify(ans: &Answer, c: &Value, strict: bool) -> Verdict {
    let x = match result_of(ans) {
        Ok(x) => x,
        Err(m) => return Verdict::Fail(m),
    };
    let got = a(x, "steps");
    let want = a(c, "steps");
    if got.len() != want.len() {
        return Verdict::Fail(format!(
            "{} step results for {} steps",
            got.len(),
            want.len()
        ));
    }
    let mut annotated = false;
    for (i, (g, st)) in got.iter().zip(want).enumerate() {
        let expect = &st["expect"];
        let result = if is_failclosed(&st["request"]) {
            match check_step(g, &failclosed(expect)) {
                Ok(()) => {
                    annotated = true;
                    Ok(())
                }
                Err(_) if !strict && check_step(g, expect).is_ok() => {
                    annotated = true;
                    Ok(())
                }
                Err(why) => Err(why),
            }
        } else {
            check_step(g, expect)
        };
        if let Err(why) = result {
            return Verdict::Fail(format!("step {i}: {why}"));
        }
    }
    if annotated {
        Verdict::Annotated
    } else {
        Verdict::Pass
    }
}

/// `federation/rfc9421-differential.json`: digest, signature base, sign and (stateful) verify.
pub(super) fn differential(ctx: &Context, r: &mut Runner<'_>) -> Result<(), String> {
    let doc = ctx.load("federation/rfc9421-differential.json")?;
    for c in a(&doc, "cases") {
        let id = s(c, "id");
        let strict = r.strict();
        match s(c, "kind") {
            "content_digest" => {
                let want = s(c, "expect");
                r.case(
                    id,
                    "request.content_digest",
                    json!({ "body_hex": body_hex(c) }),
                    |ans| Verdict::of(result_of(ans).and_then(|x| same_str(x, "header", want))),
                );
            }
            "verify_digest" => {
                let want = c.get("expect").and_then(Value::as_bool).unwrap_or(false);
                r.case(
                    id,
                    "request.verify_digest",
                    json!({ "header": s(c, "header"), "body_hex": body_hex(c) }),
                    |ans| Verdict::of(result_of(ans).and_then(|x| same_bool(x, "valid", want))),
                );
            }
            "signature_base" => {
                r.case(
                    id,
                    "request.signature_base",
                    json!({
                        "method": s(c, "method"), "target_uri": s(c, "target_uri"),
                        "headers": headers_of(c.get("headers").unwrap_or(&Value::Null)),
                        "covered": c.get("covered").cloned().unwrap_or(Value::Null),
                        "params_tail": s(c, "params_tail"),
                    }),
                    |ans| check_signed(ans, c, &[("base", "base")], strict),
                );
            }
            "sign" => {
                r.case(
                    id,
                    "request.sign",
                    json!({
                        "seed_hex": s(c, "seed_hex"), "keyid": s(c, "keyid"), "nonce": s(c, "nonce"),
                        "now_ms": c.get("now_ms").cloned().unwrap_or(Value::Null),
                        "request": request_of(&c["request"]),
                        "options": c.get("options").cloned().unwrap_or_else(|| json!({})),
                    }),
                    |ans| {
                        check_signed(
                            ans,
                            c,
                            &[
                                ("signature_input", "signature_input"),
                                ("signature", "signature"),
                                ("content_digest", "content_digest"),
                            ],
                            strict,
                        )
                    },
                );
            }
            "verify" => {
                if c.get("type_violation").is_some() {
                    r.excluded("type_violation (input outside the protocol's types)");
                } else {
                    r.case(id, "request.verify_sequence", verify_case(c), |ans| {
                        check_verify(ans, c, strict)
                    });
                }
            }
            other => return Err(format!("unknown rfc9421 case kind `{other}` in {id}")),
        }
        if r.aborted() {
            break;
        }
    }
    Ok(())
}
