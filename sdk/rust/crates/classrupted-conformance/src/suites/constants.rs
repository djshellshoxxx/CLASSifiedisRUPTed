//! Suite `ts-constants`: protocol limits, string constants and error-catalogue entries.

use super::{result_of, Context, Runner, Verdict};
use serde_json::{json, Value};

/// Catalogue groups of the oracle file that are wire protocol (the `platform` group is
/// kernel-internal and deliberately not exposed).
const WIRE_GROUPS: [&str; 3] = ["common", "federation_signature", "security_signature"];

fn check_members(got: &Value, want: &Value, section: &str) -> Result<(), String> {
    let Some(want) = want.as_object() else {
        return Err(format!("vector section `{section}` is not an object"));
    };
    let got = got.get(section).and_then(Value::as_object);
    for (k, w) in want {
        let g = got.and_then(|m| m.get(k));
        if g != Some(w) {
            return Err(format!("{section}.{k}: expected {w}, got {g:?}"));
        }
    }
    Ok(())
}

pub(super) fn ts_constants(ctx: &Context, r: &mut Runner<'_>) -> Result<(), String> {
    let doc = ctx.load("crypto/ts-constants.json")?;
    let limits = doc.get("limits").cloned().unwrap_or(Value::Null);
    let strings = doc.get("strings").cloned().unwrap_or(Value::Null);
    r.case("constants", "constants.get", json!({}), |ans| {
        Verdict::of(result_of(ans).and_then(|x| {
            check_members(x, &limits, "limits")?;
            check_members(x, &strings, "strings")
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
        for (code, e) in entries {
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
