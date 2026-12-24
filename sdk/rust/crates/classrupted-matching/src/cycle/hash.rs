//! Canonical hashing of rings and of the whole input.
//!
//! `digest(s) = base64url_nopad(SHA-256(UTF-8(s)))` (43 characters; `index.ts` L78-81). The text hashed
//! is the kernel's `canonicalJson` (`packages/kernel/src/hash/canonical.ts`): keys sorted by UTF-16
//! code units, no whitespace, `JSON.stringify` string escaping. Over this crate's value domain (strings
//! and safe integers) it coincides with RFC 8785, so [`classrupted_codec::canonicalize`] produces it.

use super::edge::MatchEdge;
use super::error::MatchError;
use super::limits::ResolvedOptions;
use alloc::string::String;
use alloc::vec::Vec;
use classrupted_codec::base64url;
use classrupted_crypto::Hasher;

#[inline]
fn hex_lower(nibble: u8) -> u8 {
    if nibble < 10 {
        b'0' + nibble
    } else {
        b'a' + (nibble - 10)
    }
}

/// Writes `s` escaped identically to RFC 8785 / ES6 `JSON.stringify` (`classrupted_codec::canonical`).
///
/// Copies unescaped runs directly as UTF-8 bytes; escapes only `\"`, `\\`, `\b`, `\f`, `\n`, `\r`,
/// `\t`, and remaining bytes `< 0x20` as `\u00xx`.
pub(crate) fn write_json_str(buf: &mut Vec<u8>, s: &str) {
    let bytes = s.as_bytes();
    buf.reserve(bytes.len().saturating_add(2));
    buf.push(b'"');
    let mut start = 0usize;
    for (i, &b) in bytes.iter().enumerate() {
        let esc: &[u8] = match b {
            b'"' => br#"\""#,
            b'\\' => br"\\",
            0x08 => br"\b",
            0x0C => br"\f",
            b'\n' => br"\n",
            b'\r' => br"\r",
            b'\t' => br"\t",
            0x00..=0x1F => {
                if let Some(chunk) = bytes.get(start..i) {
                    buf.extend_from_slice(chunk);
                }
                buf.extend_from_slice(&[
                    b'\\',
                    b'u',
                    b'0',
                    b'0',
                    hex_lower(b >> 4),
                    hex_lower(b & 0x0F),
                ]);
                start = i + 1;
                continue;
            }
            _ => continue,
        };
        if let Some(chunk) = bytes.get(start..i) {
            buf.extend_from_slice(chunk);
        }
        buf.extend_from_slice(esc);
        start = i + 1;
    }
    if let Some(tail) = bytes.get(start..) {
        buf.extend_from_slice(tail);
    }
    buf.push(b'"');
}

/// Writes a safe integer `n` in plain base-10 decimal digits (matching RFC 8785 for `|n| <= 2^53-1`).
pub(crate) fn write_i64(buf: &mut Vec<u8>, n: i64) {
    if n < 0 {
        buf.push(b'-');
    }
    let mut v = n.unsigned_abs();
    let mut tmp = [0u8; 20];
    let mut pos = tmp.len();
    if v == 0 {
        buf.push(b'0');
        return;
    }
    while v > 0 {
        pos -= 1;
        if let Some(slot) = tmp.get_mut(pos) {
            *slot = b'0' + (v % 10) as u8;
        }
        v /= 10;
    }
    if let Some(digits) = tmp.get(pos..) {
        buf.extend_from_slice(digits);
    }
}

/// Writes one `MatchEdge` in canonical RFC 8785 JCS form using compile-time UTF-16-sorted keys.
///
/// Key order: `currency`, `distanceBucket`, `giverId`, `inventoryItemId`, `listingCid`,
/// `receiverId`, optional `receiverOfferingListingCid`, `valueMinor`, `wantCid`, `wantCreatedAt`.
pub(crate) fn write_edge_jcs(buf: &mut Vec<u8>, e: &MatchEdge) {
    buf.extend_from_slice(br#"{"currency":"#);
    write_json_str(buf, &e.currency);
    buf.extend_from_slice(br#","distanceBucket":"#);
    write_i64(buf, e.distance_bucket);
    buf.extend_from_slice(br#","giverId":"#);
    write_json_str(buf, &e.giver_id);
    buf.extend_from_slice(br#","inventoryItemId":"#);
    write_json_str(buf, &e.inventory_item_id);
    buf.extend_from_slice(br#","listingCid":"#);
    write_json_str(buf, &e.listing_cid);
    buf.extend_from_slice(br#","receiverId":"#);
    write_json_str(buf, &e.receiver_id);
    if let Some(cid) = &e.receiver_offering_listing_cid {
        buf.extend_from_slice(br#","receiverOfferingListingCid":"#);
        write_json_str(buf, cid);
    }
    buf.extend_from_slice(br#","valueMinor":"#);
    write_json_str(buf, &e.value_minor);
    buf.extend_from_slice(br#","wantCid":"#);
    write_json_str(buf, &e.want_cid);
    buf.extend_from_slice(br#","wantCreatedAt":"#);
    write_i64(buf, e.want_created_at);
    buf.push(b'}');
}

/// `digest(canonicalJson(legs))` for an array of edges.
pub(crate) fn ring_digest<'e, H, I>(hasher: &H, legs: I) -> Result<String, MatchError>
where
    H: Hasher + ?Sized,
    I: IntoIterator<Item = &'e MatchEdge>,
{
    let mut buf = Vec::with_capacity(8 * 192);
    buf.push(b'[');
    for (i, leg) in legs.into_iter().enumerate() {
        if i > 0 {
            buf.push(b',');
        }
        write_edge_jcs(&mut buf, leg);
    }
    buf.push(b']');
    Ok(base64url::encode(&hasher.sha256(&buf)))
}

/// `inputHash`: digest of the canonical JSON of the sorted, validated edges and the resolved
/// parameters (`index.ts` L122). Excludes the node list and the clock; includes `now`.
pub(crate) fn input_digest<H: Hasher + ?Sized>(
    hasher: &H,
    sorted_edges: &[&MatchEdge],
    options: &ResolvedOptions<'_>,
) -> Result<String, MatchError> {
    let mut buf = Vec::with_capacity(sorted_edges.len().saturating_mul(184).saturating_add(160));
    buf.extend_from_slice(br#"{"edges":["#);
    for (i, edge) in sorted_edges.iter().enumerate() {
        if i > 0 {
            buf.push(b',');
        }
        write_edge_jcs(&mut buf, edge);
    }
    buf.extend_from_slice(br#"],"expansionBudget":"#);
    write_i64(&mut buf, options.expansion_budget);
    buf.extend_from_slice(br#","lmax":"#);
    write_i64(&mut buf, options.lmax);
    buf.extend_from_slice(br#","localPrincipal":"#);
    match options.local_principal {
        Some(p) => write_json_str(&mut buf, p),
        None => buf.extend_from_slice(b"null"),
    }
    buf.extend_from_slice(br#","maxSuggestions":"#);
    write_i64(&mut buf, options.max_suggestions);
    buf.extend_from_slice(br#","now":"#);
    write_i64(&mut buf, options.now);
    buf.extend_from_slice(br#","timeBudgetMs":"#);
    write_i64(&mut buf, options.time_budget_ms);
    buf.push(b'}');
    Ok(base64url::encode(&hasher.sha256(&buf)))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::{input_digest, write_edge_jcs, write_json_str};
    use crate::cycle::edge::MatchEdge;
    use crate::cycle::limits::{MatchLimits, MatchOptions, ResolvedOptions, MAX_SAFE_INTEGER};
    use alloc::string::String;
    use alloc::vec;
    use alloc::vec::Vec;
    use classrupted_codec::{base64url, canonicalize, CanonOptions, Object, Value};
    use classrupted_crypto::{Hasher, Sha256Hasher};
    use proptest::prelude::*;

    fn ref_edge_value(e: &MatchEdge) -> Value {
        let mut members: Vec<(String, Value)> = Vec::with_capacity(10);
        members.push((String::from("giverId"), Value::String(e.giver_id.clone())));
        members.push((
            String::from("receiverId"),
            Value::String(e.receiver_id.clone()),
        ));
        members.push((
            String::from("inventoryItemId"),
            Value::String(e.inventory_item_id.clone()),
        ));
        members.push((
            String::from("listingCid"),
            Value::String(e.listing_cid.clone()),
        ));
        members.push((String::from("wantCid"), Value::String(e.want_cid.clone())));
        if let Some(cid) = &e.receiver_offering_listing_cid {
            members.push((
                String::from("receiverOfferingListingCid"),
                Value::String(cid.clone()),
            ));
        }
        members.push((
            String::from("valueMinor"),
            Value::String(e.value_minor.clone()),
        ));
        members.push((String::from("currency"), Value::String(e.currency.clone())));
        members.push((
            String::from("distanceBucket"),
            Value::Number(e.distance_bucket as f64),
        ));
        members.push((
            String::from("wantCreatedAt"),
            Value::Number(e.want_created_at as f64),
        ));
        Value::Object(Object::from_members(members).unwrap())
    }

    fn ref_input_digest(sorted_edges: &[&MatchEdge], options: &ResolvedOptions<'_>) -> String {
        let edges = sorted_edges.iter().map(|e| ref_edge_value(e)).collect();
        let members = vec![
            (String::from("edges"), Value::Array(edges)),
            (String::from("now"), Value::Number(options.now as f64)),
            (
                String::from("localPrincipal"),
                options
                    .local_principal
                    .map_or(Value::Null, |p| Value::String(String::from(p))),
            ),
            (String::from("lmax"), Value::Number(options.lmax as f64)),
            (
                String::from("expansionBudget"),
                Value::Number(options.expansion_budget as f64),
            ),
            (
                String::from("timeBudgetMs"),
                Value::Number(options.time_budget_ms as f64),
            ),
            (
                String::from("maxSuggestions"),
                Value::Number(options.max_suggestions as f64),
            ),
        ];
        let canonical = canonicalize(
            &Value::Object(Object::from_members(members).unwrap()),
            &CanonOptions::default(),
        )
        .unwrap();
        base64url::encode(&Sha256Hasher.sha256(canonical.as_bytes()))
    }

    fn tricky_string() -> impl Strategy<Value = String> {
        let ch = prop_oneof![
            Just('\0'),
            Just('\x07'),
            Just('\x08'),
            Just('\t'),
            Just('\n'),
            Just('\x0B'),
            Just('\x0C'),
            Just('\r'),
            Just('\x1F'),
            Just(' '),
            Just('"'),
            Just('\\'),
            Just('/'),
            Just('\x7F'),
            Just('\u{00E9}'),
            Just('\u{2028}'),
            Just('\u{2029}'),
            Just('\u{E000}'),
            Just('\u{10000}'),
            Just('\u{1F600}'),
            any::<char>(),
        ];
        prop_oneof![
            any::<String>(),
            proptest::collection::vec(ch, 0..24).prop_map(|v| v.into_iter().collect()),
        ]
    }

    fn edge_strategy() -> impl Strategy<Value = MatchEdge> {
        (
            tricky_string(),
            tricky_string(),
            tricky_string(),
            tricky_string(),
            tricky_string(),
            proptest::option::of(tricky_string()),
            0_i64..=4,
            0_i64..=MAX_SAFE_INTEGER,
        )
            .prop_map(
                |(giver_id, receiver_id, inventory_item_id, listing_cid, want_cid, offer, d, t)| {
                    MatchEdge {
                        giver_id,
                        receiver_id,
                        inventory_item_id,
                        listing_cid,
                        want_cid,
                        receiver_offering_listing_cid: offer,
                        value_minor: String::from("123456789012345678901234567890"),
                        currency: String::from("USD"),
                        distance_bucket: d,
                        want_created_at: t,
                    }
                },
            )
    }

    proptest! {
        #![proptest_config(ProptestConfig { cases: 256, failure_persistence: None, ..ProptestConfig::default() })]

        #[test]
        fn write_json_str_matches_codec_canonicalize(s in tricky_string()) {
            let mut got = Vec::new();
            write_json_str(&mut got, &s);
            let want = canonicalize(&Value::String(s), &CanonOptions::default()).unwrap();
            prop_assert_eq!(got.as_slice(), want.as_bytes());
        }

        #[test]
        fn write_edge_jcs_matches_codec_canonicalize(e in edge_strategy()) {
            let mut got = Vec::new();
            write_edge_jcs(&mut got, &e);
            let want = canonicalize(&ref_edge_value(&e), &CanonOptions::default()).unwrap();
            prop_assert_eq!(got.as_slice(), want.as_bytes());
        }

        #[test]
        fn input_digest_matches_codec_canonicalize(
            edges in proptest::collection::vec(edge_strategy(), 0..4),
            principal in proptest::option::of(tricky_string()),
            now in 0_i64..=MAX_SAFE_INTEGER,
            lmax in 2_i64..=8,
            expansion_budget in 1_i64..=100_000,
            time_budget_ms in 1_i64..=250,
            max_suggestions in 1_i64..=500,
        ) {
            let refs: Vec<&MatchEdge> = edges.iter().collect();
            let opts = MatchOptions {
                now,
                local_principal: principal.as_deref(),
                lmax: Some(lmax),
                expansion_budget: Some(expansion_budget),
                time_budget_ms: Some(time_budget_ms),
                max_suggestions: Some(max_suggestions),
            };
            // Resolve directly without id-length filtering so arbitrary UTF-8 principals are tested.
            let resolved = ResolvedOptions {
                now: opts.now,
                local_principal: opts.local_principal,
                lmax,
                expansion_budget,
                time_budget_ms,
                max_suggestions,
            };
            let _ = MatchLimits::PROTOCOL_DEFAULT;
            let got = input_digest(&Sha256Hasher, &refs, &resolved).unwrap();
            let want = ref_input_digest(&refs, &resolved);
            prop_assert_eq!(got, want);
        }
    }
}
