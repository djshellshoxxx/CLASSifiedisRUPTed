//! Suite `chain-order` (CRP-ENV-070/071; advisory while the rules are Spec-only).

use super::{Context, Runner, Verdict};
use crate::protocol::Answer;
use serde_json::{json, Value};

/// Expands the compact `view.fill` rows of a vector into `view.bufferedEntries`, the way the
/// generator does.
fn expand_fill(view: &mut serde_json::Map<String, Value>) {
    let Some(Value::Array(fill)) = view.remove("fill") else {
        return;
    };
    let rows = view
        .entry("bufferedEntries")
        .or_insert_with(|| Value::Array(Vec::new()));
    let Value::Array(rows) = rows else { return };
    for f in &fill {
        let text = |k: &str| f.get(k).and_then(Value::as_str).unwrap_or("");
        let int = |k: &str| f.get(k).and_then(Value::as_i64).unwrap_or(0);
        let prefix = text("prefix");
        for i in 0..int("count") {
            let received = int("receivedAtMs") + i;
            rows.push(json!({
                "id": format!("{prefix}-{i}"),
                "cid": format!("sha256-{prefix}-{i}"),
                "author": text("author"),
                "signerKey": text("author"),
                "stream": "fill",
                "seq": 2 + i,
                "prev": format!("sha256-{prefix}-p{i}"),
                "source": text("source"),
                "isFreshAuthor": f.get("isFreshAuthor").and_then(Value::as_bool) == Some(true),
                "receivedAtMs": received,
                "bufferedUntilMs": received + 86_400_000,
            }));
        }
    }
}

/// `true` if `answer` is the recorded verdict `want` (a result, or `{error}`).
fn matches(answer: &Answer, want: &Value) -> bool {
    match want.get("error") {
        Some(error) => answer.error() == Some(error),
        None => answer.result() == Some(want),
    }
}

pub(super) fn chain_order(ctx: &Context, r: &mut Runner<'_>) -> Result<(), String> {
    let doc = ctx.load("federation/chain-order.json")?;
    let cases = doc
        .get("cases")
        .and_then(Value::as_array)
        .ok_or("chain-order.json has no cases")?;
    for c in cases {
        let id = c.get("id").and_then(Value::as_str).unwrap_or("?");
        let op = c.get("op").and_then(Value::as_str).unwrap_or("?");
        let mut input = c.get("input").cloned().unwrap_or(Value::Null);
        if let (Some(envelope), Some(members)) = (c.get("envelope"), input.as_object_mut()) {
            members.insert("envelope".into(), Value::String(envelope.to_string()));
        }
        if let Some(view) = input.get_mut("view").and_then(Value::as_object_mut) {
            expand_fill(view);
        }
        let expect = c.get("expect").cloned().unwrap_or(Value::Null);
        let rust = c.get("rust").cloned();
        let strict = r.strict();
        r.case(id, &format!("chain.{op}"), input, |a| {
            let got = || format!("{a:?}");
            match &rust {
                Some(rust) if matches(a, rust) => Verdict::Annotated,
                Some(rust) if strict => Verdict::Fail(format!("want {rust}, got {}", got())),
                _ if matches(a, &expect) => Verdict::Pass,
                _ => Verdict::Fail(format!("want {expect}, got {}", got())),
            }
        });
    }
    Ok(())
}
