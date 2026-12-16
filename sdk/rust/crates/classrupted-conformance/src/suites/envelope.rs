//! Suites `created-at-differential`, `envelope-golden`, `envelope-differential`,
//! `envelope-sign-differential` and `envelope-reasons` (classes CC-3 and CC-4).

use super::{a, error_fields, is_error, result_of, s, same_str, Context, Runner, Verdict};
use crate::protocol::{Answer, Profile};
use crate::util::{hex_encode, without_member};
use classrupted_crypto::sha256;
use serde_json::{json, Map, Value};

/// The injected clock of every envelope vector: `2026-11-04T10:00:00.000Z`.
const GOLDEN_NOW_MS: i64 = 1_793_786_400_000;
const GOLDEN_CLOCK: &str = "2026-11-04T10:00:00.000Z";

// ---- createdAt ---------------------------------------------------------------------------------

/// `federation/created-at-differential.json`. `compat` and `portable` are the vectors' models of
/// the two grammars (CRP-ENV-005); `v8_finite` is what the TypeScript oracle said. Where the
/// oracle accepts a legacy form the compat model rejects (`v8_finite && !compat`), the oracle's
/// verdict is a documented alternative (KD-07) unless annotations are strict.
pub(super) fn created_at(ctx: &Context, r: &mut Runner<'_>) -> Result<(), String> {
    let doc = ctx.load("federation/created-at-differential.json")?;
    let portable = r.profile() == Some(Profile::Portable);
    for c in a(&doc, "cases") {
        let model = |k: &str| c.get(k).and_then(Value::as_bool).unwrap_or(false);
        let want = if portable {
            model("portable")
        } else {
            model("compat")
        };
        let alt = (!portable && model("v8_finite") != model("compat")).then(|| model("v8_finite"));
        let strict = r.strict();
        r.case(
            s(c, "id"),
            "created_at.parse",
            json!({ "value": s(c, "created_at") }),
            move |ans| match result_of(ans) {
                Err(m) => Verdict::Fail(m),
                Ok(x) => match x.get("valid").and_then(Value::as_bool) {
                    Some(got) if got == want => Verdict::Pass,
                    Some(got) if !strict && Some(got) == alt => Verdict::Annotated,
                    got => Verdict::Fail(format!("`valid`: expected {want}, got {got:?}")),
                },
            },
        );
        if r.aborted() {
            break;
        }
    }
    Ok(())
}

// ---- verify ------------------------------------------------------------------------------------

/// `true` if `ans` is exactly the verdict `want` (a vector `expect`/`portable`/`rust` object).
fn verdict_matches(ans: &Answer, want: &Value) -> Result<(), String> {
    if want.get("ok").and_then(Value::as_bool) == Some(true) {
        let x = result_of(ans)?;
        for k in ["cid", "author", "signer_key"] {
            same_str(x, k, s(want, k))?;
        }
        return Ok(());
    }
    is_error(ans, Some(s(want, "error_code")))?;
    let want_fields: Vec<(String, String)> = a(want, "fields")
        .iter()
        .map(|f| (s(f, "path").to_owned(), s(f, "code").to_owned()))
        .collect();
    let got = error_fields(ans);
    if got == want_fields {
        Ok(())
    } else {
        Err(format!("fields: expected {want_fields:?}, got {got:?}"))
    }
}

/// Verdict for a case carrying a documented annotation: the documented verdict passes as an
/// annotation; in lenient mode so does the TypeScript verdict. Anything else fails.
fn either(
    ans: &Answer,
    ts: &Value,
    documented: &Value,
    strict: bool,
    check: fn(&Answer, &Value) -> Result<(), String>,
) -> Verdict {
    let doc = match check(ans, documented) {
        Ok(()) => return Verdict::Annotated,
        Err(why) => why,
    };
    if strict {
        return Verdict::Fail(format!("documented verdict not met: {doc}"));
    }
    match check(ans, ts) {
        Ok(()) => Verdict::Annotated,
        Err(why) => Verdict::Fail(format!(
            "matches neither the documented verdict ({doc}) nor the TypeScript verdict ({why})"
        )),
    }
}

/// The raw input of a verify case: `bytes_hex`, or the text (`envelope_json`, or the expansion
/// of run-length `envelope_parts`).
fn verify_input(c: &Value) -> Value {
    let mut m = Map::new();
    if let Some(h) = c.get("bytes_hex") {
        m.insert("bytes_hex".into(), h.clone());
    } else if let Some(t) = c.get("envelope_json") {
        m.insert("envelope_json".into(), t.clone());
    } else {
        let mut text = String::new();
        for p in a(c, "envelope_parts") {
            if let Some(t) = p.get("text").and_then(Value::as_str) {
                text.push_str(t);
            } else {
                let unit = s(p, "repeat");
                let times = p.get("times").and_then(Value::as_u64).unwrap_or(0);
                for _ in 0..times {
                    text.push_str(unit);
                }
            }
        }
        m.insert("envelope_json".into(), json!(text));
    }
    m.insert(
        "now".into(),
        c.get("now").cloned().unwrap_or(json!(GOLDEN_NOW_MS)),
    );
    let ext = c
        .get("options")
        .and_then(|o| o.get("understood_ext"))
        .cloned();
    m.insert("understood_ext".into(), ext.unwrap_or_else(|| json!([])));
    Value::Object(m)
}

/// `federation/envelope-differential.json`: every case under `compat` (`expect`) or `portable`
/// (`portable` where present, else `expect`), plus the `non_reproducible` annotations.
pub(super) fn differential(ctx: &Context, r: &mut Runner<'_>) -> Result<(), String> {
    let doc = ctx.load("federation/envelope-differential.json")?;
    let portable = r.profile() == Some(Profile::Portable);
    for c in a(&doc, "cases") {
        let want = if portable {
            c.get("portable").unwrap_or_else(|| &c["expect"])
        } else {
            &c["expect"]
        };
        r.case(s(c, "id"), "envelope.verify", verify_input(c), |ans| {
            Verdict::of(verdict_matches(ans, want))
        });
        if r.aborted() {
            return Ok(());
        }
    }
    // Cases the reference cannot reproduce: the documented verdict (`rust`) is required in strict
    // mode, either it or the TypeScript verdict (`expect`) otherwise. Same in both profiles.
    for c in a(&doc, "non_reproducible") {
        let strict = r.strict();
        r.case(
            &format!("non_reproducible/{}", s(c, "id")),
            "envelope.verify",
            verify_input(c),
            |ans| either(ans, &c["expect"], &c["rust"], strict, verdict_matches),
        );
    }
    Ok(())
}

// ---- reason slugs ------------------------------------------------------------------------------

/// Reasons where the vectors carry the specification's slug but the reference codec reports a
/// coarser one. `(case id, spec slug, slug the reference reports)`. Duplicated from
/// `classrupted-core/tests/differential.rs`; an implementation that reports the spec slug passes
/// this suite in lenient mode and fails it in strict mode (the entry is then stale).
const KNOWN_REASON_GAPS: &[(&str, &str, &str)] = &[
    ("payload-number-dot5", "number_grammar", "unexpected_token"),
    ("payload-number-nan", "number_grammar", "unexpected_token"),
    (
        "bytes-bom-before-invalid",
        "unexpected_eof",
        "unexpected_token",
    ),
];

/// Advisory suite: the *Proposed* CR-PROTO-0002 section 7 diagnostic slugs of rejected envelopes.
pub(super) fn reasons(ctx: &Context, r: &mut Runner<'_>) -> Result<(), String> {
    let doc = ctx.load("federation/envelope-differential.json")?;
    let portable = r.profile() == Some(Profile::Portable);
    for c in a(&doc, "cases") {
        let id = s(c, "id");
        let (expect, want) = if portable {
            (
                c.get("portable").unwrap_or_else(|| &c["expect"]),
                c.get("proposed_reason_portable")
                    .or_else(|| c.get("proposed_reason")),
            )
        } else {
            (&c["expect"], c.get("proposed_reason"))
        };
        let Some(want) = want.and_then(Value::as_str) else {
            continue;
        };
        if expect.get("ok").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        let gap = KNOWN_REASON_GAPS
            .iter()
            .find(|(gid, spec, _)| *gid == id && *spec == want)
            .map(|(_, _, coarse)| *coarse);
        let strict = r.strict();
        r.case(id, "envelope.verify", verify_input(c), move |ans| {
            let got = ans
                .error()
                .and_then(|e| e.get("reason"))
                .and_then(Value::as_str);
            match (got, gap) {
                (Some(g), None) if g == want => Verdict::Pass,
                (Some(g), Some(coarse)) if g == coarse => Verdict::Annotated,
                (Some(g), Some(_)) if g == want && !strict => Verdict::Pass,
                (got, gap) => Verdict::Fail(format!(
                    "reason: expected {want}{}, got {got:?}",
                    gap.map_or(String::new(), |g| format!(" (documented gap: {g})"))
                )),
            }
        });
        if r.aborted() {
            break;
        }
    }
    Ok(())
}

// ---- sign --------------------------------------------------------------------------------------

fn sign_input(c: &Value) -> Value {
    let mut draft = c.get("draft").cloned().unwrap_or(Value::Null);
    if let Some(m) = draft.as_object_mut() {
        if let Some(rep) = m.remove("payload_repeat") {
            let times = rep.get("times").and_then(Value::as_u64).unwrap_or(0);
            let unit = s(&rep, "text");
            let mut text = String::new();
            for _ in 0..times {
                text.push_str(unit);
            }
            m.insert("payload".into(), json!(text));
        }
    }
    let mut m = Map::new();
    m.insert("seed_hex".into(), json!(s(c, "seed_hex")));
    if let Some(k) = c.get("signer_key") {
        m.insert("signer_key".into(), k.clone());
    }
    m.insert("draft".into(), draft);
    Value::Object(m)
}

fn sign_matches(ans: &Answer, want: &Value) -> Result<(), String> {
    if want.get("ok").and_then(Value::as_bool) != Some(true) {
        is_error(ans, Some(s(want, "error_code")))?;
        let want_fields: Vec<(String, String)> = a(want, "fields")
            .iter()
            .map(|f| (s(f, "path").to_owned(), s(f, "code").to_owned()))
            .collect();
        let got = error_fields(ans);
        return if got == want_fields {
            Ok(())
        } else {
            Err(format!("fields: expected {want_fields:?}, got {got:?}"))
        };
    }
    let x = result_of(ans)?;
    if let Some(c) = want.get("canonical").and_then(Value::as_str) {
        same_str(x, "canonical", c)?;
    } else {
        // Large envelopes are recorded by length and digest only.
        let got = s(x, "canonical");
        let digest = hex_encode(&sha256(got.as_bytes()));
        let len = want.get("canonical_len").and_then(Value::as_u64);
        if Some(got.len() as u64) != len || digest != s(want, "canonical_sha256") {
            return Err(format!(
                "large envelope differs: {} bytes sha256 {digest}, expected {len:?} bytes sha256 {}",
                got.len(),
                s(want, "canonical_sha256")
            ));
        }
    }
    same_str(x, "cid", s(want, "cid"))?;
    same_str(x, "sig", s(want, "sig"))
}

/// `federation/envelope-sign-differential.json`: byte-identical signing (compat), the documented
/// diffs (portable) and the `non_reproducible` annotations.
pub(super) fn sign_differential(ctx: &Context, r: &mut Runner<'_>) -> Result<(), String> {
    let doc = ctx.load("federation/envelope-sign-differential.json")?;
    let portable = r.profile() == Some(Profile::Portable);
    for c in a(&doc, "cases") {
        let want = if portable {
            c.get("portable").unwrap_or_else(|| &c["expect"])
        } else {
            &c["expect"]
        };
        r.case(s(c, "id"), "envelope.sign", sign_input(c), |ans| {
            Verdict::of(sign_matches(ans, want))
        });
        if r.aborted() {
            return Ok(());
        }
    }
    for c in a(&doc, "non_reproducible") {
        let strict = r.strict();
        r.case(
            &format!("non_reproducible/{}", s(c, "id")),
            "envelope.sign",
            sign_input(c),
            |ans| either(ans, &c["expect"], &c["rust"], strict, sign_matches),
        );
    }
    Ok(())
}

// ---- golden ------------------------------------------------------------------------------------

/// One signed federation envelope of the golden file: its name, the seed of the signing key and
/// the envelope itself.
struct GoldenEnvelope<'a> {
    name: &'static str,
    seed: &'a str,
    env: &'a Value,
}

impl GoldenEnvelope<'_> {
    /// `ext.signerKey` of a device-signed envelope.
    fn signer_key(&self) -> Option<&str> {
        self.env
            .get("ext")
            .and_then(|e| e.get("signerKey"))
            .and_then(Value::as_str)
    }
}

fn golden_envelopes(g: &Value) -> Result<Vec<GoldenEnvelope<'_>>, String> {
    if s(g, "clock") != GOLDEN_CLOCK {
        return Err(format!(
            "golden clock is {:?}, expected {GOLDEN_CLOCK}",
            s(g, "clock")
        ));
    }
    let mut out = Vec::new();
    for (name, who) in [
        ("rootSigned", "root"),
        ("deviceSigned", "device"),
        ("relaySigned", "relay"),
    ] {
        out.push(GoldenEnvelope {
            name,
            env: g
                .get("federationEnvelopes")
                .and_then(|e| e.get(name))
                .ok_or_else(|| format!("golden file has no {name}"))?,
            seed: g
                .get("keys")
                .and_then(|k| k.get(who))
                .and_then(|k| k.get("seedHex"))
                .and_then(Value::as_str)
                .ok_or_else(|| format!("golden file has no key {who}"))?,
        });
    }
    Ok(out)
}

/// `federation/envelope-golden.json`, verifier half (class CC-3): the three signed federation
/// envelopes of the application fixtures verify from the wire.
pub(super) fn golden(ctx: &Context, r: &mut Runner<'_>) -> Result<(), String> {
    let g = ctx.load("federation/envelope-golden.json")?;
    for e in golden_envelopes(&g)? {
        let want = json!({
            "ok": true,
            "cid": s(e.env, "cid"),
            "author": s(e.env, "author"),
            "signer_key": e.signer_key().unwrap_or_else(|| s(e.env, "author")),
        });
        r.case(
            &format!("verify {}", e.name),
            "envelope.verify",
            json!({ "envelope_json": e.env.to_string(), "now": GOLDEN_NOW_MS, "understood_ext": [] }),
            |ans| Verdict::of(verdict_matches(ans, &want)),
        );
    }
    Ok(())
}

/// `federation/envelope-golden.json`, producer half (class CC-4): the same envelopes are
/// reproduced byte for byte by signing (cid and Ed25519 signature are deterministic).
pub(super) fn golden_sign(ctx: &Context, r: &mut Runner<'_>) -> Result<(), String> {
    let g = ctx.load("federation/envelope-golden.json")?;
    for e in golden_envelopes(&g)? {
        // The draft is the envelope without cid/sig; a device key names itself in
        // `ext.signerKey`, which the producer merges, so it is passed separately.
        let mut draft = without_member(&without_member(e.env, "cid"), "sig");
        if let (Some(m), Some(_)) = (draft.as_object_mut(), e.signer_key()) {
            if let Some(ext) = m.get_mut("ext").and_then(Value::as_object_mut) {
                ext.remove("signerKey");
            }
        }
        let mut input = Map::new();
        input.insert("seed_hex".into(), json!(e.seed));
        if let Some(k) = e.signer_key() {
            input.insert("signer_key".into(), json!(k));
        }
        input.insert("draft".into(), draft);
        let (want_cid, want_sig) = (s(e.env, "cid").to_owned(), s(e.env, "sig").to_owned());
        r.case(
            &format!("sign {}", e.name),
            "envelope.sign",
            Value::Object(input),
            |ans| {
                Verdict::of(result_of(ans).and_then(|x| {
                    same_str(x, "cid", &want_cid)?;
                    same_str(x, "sig", &want_sig)
                }))
            },
        );
    }
    Ok(())
}
