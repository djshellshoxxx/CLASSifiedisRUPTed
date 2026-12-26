//! Suites `ts-constants` (class CC-3) and `ts-constants-request` (class CC-5): protocol limits,
//! string constants and error-catalogue entries, read from one vector file and split by the rules
//! that cite them (CRP-VER-001: CC-3 is the envelope rules, CC-5 the request-signature rules).

use super::{result_of, Context, Runner, Verdict};
use serde_json::{json, Value};

/// Catalogue groups of the oracle file that are wire protocol (the `platform` group is
/// kernel-internal and deliberately not exposed).
const WIRE_GROUPS: [&str; 3] = ["common", "federation_signature", "security_signature"];

/// Constants `ts-constants` (CC-3) checks: the envelope limits (CRP-LIM-001..008) and the security
/// envelope's payload bound and format string.
const ENVELOPE_LIMITS: [&str; 5] = [
    "MAX_PROTOCOL_ENVELOPE_BYTES",
    "MAX_PROTOCOL_ENVELOPE_DEPTH",
    "MAX_EXT_BYTES",
    "MAX_CRIT_ITEMS",
    "MAX_PAYLOAD_BYTES",
];
const ENVELOPE_STRINGS: [&str; 1] = ["ENVELOPE_FORMAT"];

/// Constants `ts-constants-request` (CC-5) checks: the request-signature window, nonce retention and
/// relay tag (CRP-SIG-064), and the catalogue entry of the one code only request signatures raise.
const REQUEST_LIMITS: [&str; 2] = ["REQUEST_WINDOW_SEC", "NONCE_TTL_SEC"];
const REQUEST_STRINGS: [&str; 1] = ["RELAY_REQUEST_TAG"];
const REQUEST_CODES: [&str; 1] = ["FEDERATION_REQUEST_SIGNATURE_INVALID"];

/// Checks the members of `section` named in `mine` against the vector. A vector member that is in
/// neither `mine` nor `theirs` (the other suite's list) is an error: the split must not silently
/// stop checking a constant that a regenerated vector file adds.
fn check_members(
    got: &Value,
    want: &Value,
    section: &str,
    mine: &[&str],
    theirs: &[&str],
) -> Result<(), String> {
    let Some(want) = want.as_object() else {
        return Err(format!("vector section `{section}` is not an object"));
    };
    if let Some(k) = want
        .keys()
        .find(|k| !mine.contains(&k.as_str()) && !theirs.contains(&k.as_str()))
    {
        return Err(format!(
            "vector member {section}.{k} is assigned to no constants suite"
        ));
    }
    let got = got.get(section).and_then(Value::as_object);
    for k in mine {
        let Some(w) = want.get(*k) else {
            return Err(format!("vector section `{section}` has no member `{k}`"));
        };
        let g = got.and_then(|m| m.get(*k));
        if g != Some(w) {
            return Err(format!("{section}.{k}: expected {w}, got {g:?}"));
        }
    }
    Ok(())
}

/// One constants run: the members of `mine` (the other suite's are `theirs`) and the catalogue
/// entries `wanted` selects.
fn run_constants(
    ctx: &Context,
    r: &mut Runner<'_>,
    (limits_mine, limits_theirs): (&[&str], &[&str]),
    (strings_mine, strings_theirs): (&[&str], &[&str]),
    wanted: impl Fn(&str) -> bool,
) -> Result<(), String> {
    let doc = ctx.load("crypto/ts-constants.json")?;
    let limits = doc.get("limits").cloned().unwrap_or(Value::Null);
    let strings = doc.get("strings").cloned().unwrap_or(Value::Null);
    r.case("constants", "constants.get", json!({}), |ans| {
        Verdict::of(result_of(ans).and_then(|x| {
            check_members(x, &limits, "limits", limits_mine, limits_theirs)?;
            check_members(x, &strings, "strings", strings_mine, strings_theirs)
        }))
    });
    for group in WIRE_GROUPS {
        let Some(entries) = doc
            .get("errors")
            .and_then(|e| e.get(group))
            .and_then(Value::as_object)
        else {
            return Err(format!("vector file has no errors.{group}"));
        };
        for (code, e) in entries.iter().filter(|(code, _)| wanted(code)) {
            let (status, retryable) = (e.get("status").cloned(), e.get("retryable").cloned());
            r.case(
                &format!("{group}.{code}"),
                "errors.describe",
                json!({ "code": code }),
                |ans| {
                    Verdict::of(result_of(ans).and_then(|x| {
                        if x.get("status") == status.as_ref()
                            && x.get("retryable") == retryable.as_ref()
                        {
                            Ok(())
                        } else {
                            Err(format!(
                                "expected status/retryable {status:?}/{retryable:?}, got {}/{}",
                                x.get("status").map_or("-".into(), ToString::to_string),
                                x.get("retryable").map_or("-".into(), ToString::to_string)
                            ))
                        }
                    }))
                },
            );
        }
    }
    Ok(())
}

/// `ts-constants` (CC-3): envelope constants and every catalogue entry except the request one.
pub(super) fn ts_constants(ctx: &Context, r: &mut Runner<'_>) -> Result<(), String> {
    run_constants(
        ctx,
        r,
        (&ENVELOPE_LIMITS, &REQUEST_LIMITS),
        (&ENVELOPE_STRINGS, &REQUEST_STRINGS),
        |code| !REQUEST_CODES.contains(&code),
    )
}

/// `ts-constants-request` (CC-5): request-signature constants and the request catalogue entry.
pub(super) fn ts_constants_request(ctx: &Context, r: &mut Runner<'_>) -> Result<(), String> {
    run_constants(
        ctx,
        r,
        (&REQUEST_LIMITS, &ENVELOPE_LIMITS),
        (&REQUEST_STRINGS, &ENVELOPE_STRINGS),
        |code| REQUEST_CODES.contains(&code),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_split_never_drops_a_constant_silently() {
        let got = json!({"limits": {"A": 1, "NEW": 2}});
        let want = json!({"A": 1, "NEW": 2});
        // a vector member that neither suite owns is an error, not an unchecked constant
        assert!(check_members(&got, &want, "limits", &["A"], &[]).is_err());
        // owned by the other suite: not this suite's business
        assert!(check_members(&got, &want, "limits", &["A"], &["NEW"]).is_ok());
        // listed for this suite but absent from the vector
        assert!(check_members(&got, &json!({"A": 1}), "limits", &["A", "B"], &[]).is_err());
        // value mismatch and a missing answer member are failures
        assert!(check_members(
            &json!({"limits": {"A": 2}}),
            &json!({"A": 1}),
            "limits",
            &["A"],
            &[]
        )
        .is_err());
        assert!(check_members(&json!({}), &json!({"A": 1}), "limits", &["A"], &[]).is_err());
    }

    #[test]
    fn the_two_suites_own_disjoint_constants() {
        for k in ENVELOPE_LIMITS {
            assert!(!REQUEST_LIMITS.contains(&k), "{k}");
        }
        for k in ENVELOPE_STRINGS {
            assert!(!REQUEST_STRINGS.contains(&k), "{k}");
        }
    }
}
