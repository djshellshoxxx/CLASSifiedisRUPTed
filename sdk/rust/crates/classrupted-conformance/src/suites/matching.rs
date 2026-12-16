//! Suites `mutiny-cycle-discovery` (CC-6a) and `blindmatch-local-matcher` (CC-6b).

use super::{a, is_error, result_of, s, Context, Runner, Verdict};
use crate::util::{clip, json_eq, without_member};
use serde_json::{json, Map, Value};
use std::collections::HashSet;

fn int_of(v: &Value, what: &str) -> Result<i64, String> {
    v.as_i64()
        .ok_or_else(|| format!("{what} is not an integer"))
}

/// Substitutes `{g}` and `{r}` in every string member of an edge template.
fn fill(template: &Map<String, Value>, g: &str, r: &str) -> Value {
    Value::Object(
        template
            .iter()
            .map(|(k, v)| {
                let v = match v.as_str() {
                    Some(t) => json!(t.replace("{g}", g).replace("{r}", r)),
                    None => v.clone(),
                };
                (k.clone(), v)
            })
            .collect(),
    )
}

/// Expands the `edges` member of a `discover` case: a literal array, or a generator description
/// `{topology, template, extra?}` (rules: header of `protocol/tools/vectorgen/mutiny/
/// gen-cycle-vectors.mjs`). The adapter protocol only ever carries literal edges.
///
/// Duplicates `classrupted-matching/tests/cycle_vectors.rs::edges_of` (and the Python
/// `vector_harness.expand_edges`) on purpose: the runner must not depend on the SDK under test.
pub(super) fn expand_edges(spec: &Value) -> Result<Vec<Value>, String> {
    if let Some(list) = spec.as_array() {
        return Ok(list.clone());
    }
    let template = spec
        .get("template")
        .and_then(Value::as_object)
        .ok_or("edges: no `template`")?;
    let topo = spec.get("topology").ok_or("edges: no `topology`")?;
    let num = |k: &str| int_of(topo.get(k).unwrap_or(&Value::Null), k);
    let mut out = Vec::new();
    match s(topo, "kind") {
        "disjoint-pairs" => {
            for i in 0..num("count")? {
                out.push(fill(template, &format!("g{i}"), &format!("r{i}")));
            }
        }
        "circulant" => {
            let (nodes, offsets) = (num("nodes")?, num("offsets")?);
            if nodes <= 0 {
                return Err("circulant: nodes must be positive".into());
            }
            for i in 0..nodes {
                for k in 1..=offsets {
                    out.push(fill(
                        template,
                        &format!("c{i:04}"),
                        &format!("c{:04}", (i + k) % nodes),
                    ));
                }
            }
        }
        "lcg" => {
            let mut state = u32::try_from(num("seed")?).map_err(|_| "lcg: seed is not a u32")?;
            let (nodes, want) = (
                num("nodes")?,
                usize::try_from(num("edges")?).map_err(|_| "lcg: edges")?,
            );
            if nodes <= 0 {
                return Err("lcg: nodes must be positive".into());
            }
            let mut random = || {
                state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                f64::from(state) / 4_294_967_296.0
            };
            let mut seen: HashSet<String> = HashSet::new();
            while seen.len() < want {
                let from = (random() * nodes as f64).floor() as i64;
                let to = (random() * nodes as f64).floor() as i64;
                if from == to {
                    continue;
                }
                let (g, r) = (format!("p{from:04}"), format!("p{to:04}"));
                if seen.insert(format!("{g}/{r}")) {
                    out.push(fill(template, &g, &r));
                }
            }
        }
        other => return Err(format!("unknown topology `{other}`")),
    }
    out.extend(a(spec, "extra").iter().cloned());
    Ok(out)
}

/// `stats.durationMs` is the injected-clock difference and MUST NOT be compared (CRP-CYC-031).
fn without_duration(v: &Value) -> Value {
    let mut v = v.clone();
    if let Some(stats) = v.get_mut("stats").and_then(Value::as_object_mut) {
        stats.remove("durationMs");
    }
    v
}

/// `matching/cycle-discovery.json`.
pub(super) fn cycles(ctx: &Context, r: &mut Runner<'_>) -> Result<(), String> {
    let doc = ctx.load("matching/cycle-discovery.json")?;
    let catalog = ctx.catalog()?;
    for c in a(&doc, "cases") {
        let id = s(c, "id");
        let inp = &c["input"];
        let (op, input, strip) = match s(inp, "op") {
            "discover" => (
                "cycles.discover",
                json!({
                    "now": inp["now"],
                    "edges": expand_edges(&inp["edges"]).map_err(|e| format!("{id}: {e}"))?,
                    "options": inp.get("options").cloned().unwrap_or_else(|| json!({})),
                    "clock": inp["clock"],
                }),
                true,
            ),
            "canonicalRing" => (
                "cycles.canonical_ring",
                json!({ "legs": inp["legs"] }),
                false,
            ),
            "cycleKey" => ("cycles.cycle_key", json!({ "legs": inp["legs"] }), false),
            other => return Err(format!("{id}: unknown cycle op `{other}`")),
        };
        let expect = &c["expect"];
        let want_code = match expect.get("error") {
            Some(e) => Some(
                catalog
                    .code_for(s(e, "type"), s(e, "message"))
                    .ok_or_else(|| {
                        format!(
                            "{id}: the error catalogue has no code for {} {:?}",
                            s(e, "type"),
                            s(e, "message")
                        )
                    })?
                    .to_owned(),
            ),
            None => None,
        };
        r.case(id, op, input, |ans| match &want_code {
            Some(code) => Verdict::of(is_error(ans, Some(code))),
            None => Verdict::of(result_of(ans).and_then(|got| {
                let want = &expect["result"];
                let (g, w) = if strip {
                    (without_duration(got), without_duration(want))
                } else {
                    (got.clone(), want.clone())
                };
                if json_eq(&g, &w) {
                    Ok(())
                } else {
                    Err(format!(
                        "result differs: expected {}, got {}",
                        clip(&w, 300),
                        clip(&g, 300)
                    ))
                }
            })),
        });
        if r.aborted() {
            break;
        }
    }
    Ok(())
}

/// `blindmatch/local-matcher.json`: `{ok:true,value}` or `{ok:false,code}`; `options.signal`
/// `"aborted"` becomes the request's `cancelled` flag.
pub(super) fn local(ctx: &Context, r: &mut Runner<'_>) -> Result<(), String> {
    let doc = ctx.load("blindmatch/local-matcher.json")?;
    for c in a(&doc, "cases") {
        let inp = &c["input"];
        let options = inp.get("options").cloned().unwrap_or(Value::Null);
        let cancelled = options.get("signal").and_then(Value::as_str) == Some("aborted");
        let input = json!({
            "criteria": inp["criteria"],
            "candidates": inp["candidates"],
            "options": without_member(&options, "signal"),
            "cancelled": cancelled,
        });
        let expect = &c["expect"];
        r.case(s(c, "id"), "local.match", input, |ans| {
            if expect.get("ok").and_then(Value::as_bool) == Some(true) {
                Verdict::of(result_of(ans).and_then(|x| {
                    let (got, want) = (x.get("value").unwrap_or(&Value::Null), &expect["value"]);
                    if json_eq(got, want) {
                        Ok(())
                    } else {
                        Err(format!(
                            "value differs: expected {}, got {}",
                            clip(want, 300),
                            clip(got, 300)
                        ))
                    }
                }))
            } else {
                Verdict::of(is_error(ans, Some(s(expect, "code"))))
            }
        });
        if r.aborted() {
            break;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn disjoint_pairs_and_circulant_expand() {
        let tpl = json!({"giverId": "{g}", "receiverId": "{r}", "n": 1});
        let e = expand_edges(
            &json!({"topology": {"kind": "disjoint-pairs", "count": 3}, "template": tpl}),
        )
        .unwrap();
        assert_eq!(e.len(), 3);
        assert_eq!(e[2], json!({"giverId": "g2", "receiverId": "r2", "n": 1}));
        let e = expand_edges(&json!({"topology": {"kind": "circulant", "nodes": 3, "offsets": 2}, "template": tpl, "extra": [{"x": 1}]})).unwrap();
        assert_eq!(e.len(), 7);
        assert_eq!(
            e[0],
            json!({"giverId": "c0000", "receiverId": "c0001", "n": 1})
        );
        assert_eq!(
            e[5],
            json!({"giverId": "c0002", "receiverId": "c0001", "n": 1})
        );
        assert_eq!(e[6], json!({"x": 1}));
    }

    #[test]
    fn lcg_is_deterministic_and_unique() {
        let spec = json!({"topology": {"kind": "lcg", "seed": 42, "nodes": 50, "edges": 100},
                          "template": {"giverId": "{g}", "receiverId": "{r}"}});
        let (x, y) = (expand_edges(&spec).unwrap(), expand_edges(&spec).unwrap());
        assert_eq!(x, y);
        assert_eq!(x.len(), 100);
        let uniq: HashSet<String> = x.iter().map(|e| e.to_string()).collect();
        assert_eq!(uniq.len(), 100);
    }

    #[test]
    fn bad_topologies_are_errors() {
        assert!(expand_edges(&json!({"topology": {"kind": "ring"}, "template": {}})).is_err());
        assert!(expand_edges(
            &json!({"topology": {"kind": "circulant", "nodes": 0, "offsets": 1}, "template": {}})
        )
        .is_err());
        assert!(expand_edges(&json!({"template": {}})).is_err());
    }
}
