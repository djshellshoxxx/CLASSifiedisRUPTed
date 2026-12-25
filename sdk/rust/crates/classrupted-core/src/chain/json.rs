//! The JSON boundary of the chain rules, with the member names of the TypeScript reference. The
//! WASM binding and the conformance runner share it, so both speak the shapes of the
//! `chain-order` vectors.
//!
//! Inputs are bounded: at most [`MAX_JSON_ROWS`] rows per list.

use super::{
    check_record_time, decide, drain, expired, supersedes, tombstone_effect, verify_chain,
    BufferedEntry, ChainError, ChainHead, ChainKey, ChainLink, ChainView, ContinuityStub,
    DecideContext, Decision, ExpiredOptions, ForkNotice, OpenForks, PendingTombstones, Receiver,
    RecordVersion, TombstoneEffect, TombstoneStatement,
};
use crate::created_at::format_instant;
use alloc::string::{String, ToString};
use alloc::vec::Vec;
use classrupted_codec::{Object, Value};

/// Largest list accepted (twice the tenant buffer cap).
pub const MAX_JSON_ROWS: usize = 10_000;

type R<T> = Result<T, ChainError>;

fn bad(path: &'static str) -> ChainError {
    ChainError::invalid(path, "invalid")
}

/// A member that is present and not `null`.
fn member<'a>(v: &'a Value, name: &str) -> Option<&'a Value> {
    v.as_object()?.get(name).filter(|m| !m.is_null())
}

fn text(v: &Value, name: &'static str) -> R<String> {
    member(v, name)
        .and_then(Value::as_str)
        .map(ToString::to_string)
        .ok_or_else(|| bad(name))
}

fn text_or_empty(v: &Value, name: &str) -> String {
    member(v, name)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string()
}

fn opt_text(v: &Value, name: &'static str) -> R<Option<String>> {
    match member(v, name) {
        None => Ok(None),
        Some(m) => m
            .as_str()
            .map(|s| Some(s.to_string()))
            .ok_or_else(|| bad(name)),
    }
}

fn opt_int(v: &Value, name: &'static str) -> R<Option<i64>> {
    match member(v, name) {
        None => Ok(None),
        Some(m) => m.as_integer().map(Some).ok_or_else(|| bad(name)),
    }
}

fn int(v: &Value, name: &'static str) -> R<i64> {
    opt_int(v, name)?.ok_or_else(|| bad(name))
}

fn opt_uint(v: &Value, name: &'static str) -> R<Option<u64>> {
    opt_int(v, name)?
        .map(|n| u64::try_from(n).map_err(|_| bad(name)))
        .transpose()
}

fn uint(v: &Value, name: &'static str) -> R<u64> {
    opt_uint(v, name)?.ok_or_else(|| bad(name))
}

fn flag(v: &Value, name: &'static str) -> R<bool> {
    match member(v, name) {
        None => Ok(false),
        Some(m) => m.as_bool().ok_or_else(|| bad(name)),
    }
}

/// An optional list of at most `max` items; absent is empty.
fn list<'a>(v: &'a Value, name: &'static str, max: usize) -> R<&'a [Value]> {
    match member(v, name) {
        None => Ok(&[]),
        Some(m) => m
            .as_array()
            .filter(|a| a.len() <= max)
            .ok_or_else(|| bad(name)),
    }
}

fn texts(v: &Value, name: &'static str) -> R<Vec<String>> {
    list(v, name, MAX_JSON_ROWS * 10)?
        .iter()
        .map(|s| s.as_str().map(ToString::to_string).ok_or_else(|| bad(name)))
        .collect()
}

fn link(v: &Value) -> R<ChainLink> {
    let key = ChainKey {
        author: text_or_empty(v, "author"),
        signer_key: text_or_empty(v, "signerKey"),
        stream: text_or_empty(v, "stream"),
    };
    ChainLink::assume_verified(
        text_or_empty(v, "cid"),
        key,
        member(v, "seq")
            .and_then(Value::as_integer)
            .and_then(|n| u64::try_from(n).ok())
            .unwrap_or(0),
        opt_text(v, "prev")?,
    )
}

fn entry(v: &Value) -> R<BufferedEntry> {
    Ok(BufferedEntry {
        id: text(v, "id")?,
        link: link(v)?,
        source: text(v, "source")?,
        is_fresh_author: flag(v, "isFreshAuthor")?,
        received_at_ms: int(v, "receivedAtMs")?,
        buffered_until_ms: int(v, "bufferedUntilMs")?,
        held_on_fork: flag(v, "heldOnFork")?,
    })
}

fn entries(v: &Value) -> R<Vec<BufferedEntry>> {
    list(v, "bufferedEntries", MAX_JSON_ROWS)?
        .iter()
        .map(entry)
        .collect()
}

fn head(v: &Value) -> R<Option<ChainHead>> {
    member(v, "head")
        .map(|h| {
            Ok(ChainHead {
                seq: uint(h, "seq")?,
                cid: text(h, "cid")?,
            })
        })
        .transpose()
}

fn view(v: &Value) -> R<ChainView> {
    let neighbours = list(v, "neighbours", MAX_JSON_ROWS)?
        .iter()
        .map(|n| {
            let stub = ContinuityStub {
                cid: text(n, "cid")?,
                seq: uint(n, "seq")?,
                prev: opt_text(n, "prev")?,
            };
            Ok((stub.seq, stub))
        })
        .collect::<R<_>>()?;
    let open_forks = member(v, "openForks")
        .map(|f| {
            f.as_object().ok_or_else(|| bad("openForks"))?;
            Ok::<_, ChainError>(OpenForks {
                cids: texts(f, "cids")?,
                conflict_seqs: list(f, "conflictSeqs", MAX_JSON_ROWS)?
                    .iter()
                    .map(|s| {
                        s.as_integer()
                            .and_then(|n| u64::try_from(n).ok())
                            .ok_or_else(|| bad("conflictSeqs"))
                    })
                    .collect::<R<_>>()?,
            })
        })
        .transpose()?;
    Ok(ChainView {
        head: head(v)?,
        known_cids: texts(v, "knownCids")?.into_iter().collect(),
        neighbours,
        open_forks,
        author_anchored_at_ms: opt_int(v, "authorAnchoredAtMs")?,
        author_accepted_count: opt_uint(v, "authorAcceptedCount")?.unwrap_or(0),
        buffered: entries(v)?,
    })
}

fn obj(members: Vec<(&str, Value)>) -> Value {
    let mut o = Object::new();
    for (k, v) in members {
        o.insert(k.to_string(), v);
    }
    Value::Object(o)
}

fn s(v: &str) -> Value {
    Value::String(v.to_string())
}

fn opt_s(v: Option<&str>) -> Value {
    v.map_or(Value::Null, s)
}

// Every number emitted is a seq, a count or a millisecond instant: exact in binary64.
fn n(v: u64) -> Value {
    Value::Number(v as f64)
}

fn ms(v: i64) -> Value {
    Value::Number(v as f64)
}

fn range(r: &(u64, u64)) -> Value {
    Value::Array(alloc::vec![n(r.0), n(r.1)])
}

fn ranges(r: &[(u64, u64)]) -> Value {
    Value::Array(r.iter().map(range).collect())
}

fn ids(rows: &[&BufferedEntry]) -> Value {
    Value::Array(rows.iter().map(|e| s(&e.id)).collect())
}

fn head_value(seq: u64, cid: &str) -> Value {
    obj(alloc::vec![("seq", n(seq)), ("cid", s(cid))])
}

/// `seq` names the conflicting position `seq_name`, the offending cid `cid_name`.
fn fork_members(
    f: &ForkNotice,
    seq_name: &'static str,
    cid_name: &'static str,
) -> Vec<(&'static str, Value)> {
    let mut m = alloc::vec![
        ("reason", s(f.reason.as_str())),
        (seq_name, n(f.seq)),
        (cid_name, s(&f.cid)),
    ];
    if let Some(existing) = &f.existing_cid {
        m.push(("existingCid", s(existing)));
    }
    if let Some(p) = &f.prev_mismatch {
        m.push(("expectedPrev", opt_s(p.expected.as_deref())));
        m.push(("actualPrev", opt_s(p.actual.as_deref())));
    }
    m
}

fn forks(list: &[ForkNotice]) -> Value {
    Value::Array(
        list.iter()
            .map(|f| obj(fork_members(f, "seq", "cid")))
            .collect(),
    )
}

/// The reference's decision object.
pub fn decision_value(decision: &Decision) -> Value {
    let kind = ("kind", s(decision.kind()));
    let members = match decision {
        Decision::Duplicate { cid } => alloc::vec![kind, ("cid", s(cid))],
        Decision::HeldOnFork { cid, prev, seq } => alloc::vec![
            kind,
            ("cid", s(cid)),
            ("prev", opt_s(prev.as_deref())),
            ("seq", n(*seq)),
        ],
        Decision::Fork(f) => {
            let mut m = fork_members(f, "conflictSeq", "incomingCid");
            m.push(kind);
            m
        }
        Decision::Anchor { cid, seq } | Decision::Next { cid, seq } => alloc::vec![
            kind,
            ("cid", s(cid)),
            ("seq", n(*seq)),
            ("head", head_value(*seq, cid)),
        ],
        Decision::Backfill {
            cid,
            seq,
            prev,
            neighbours_checked,
        } => alloc::vec![
            kind,
            ("cid", s(cid)),
            ("seq", n(*seq)),
            ("prev", opt_s(prev.as_deref())),
            (
                "neighboursChecked",
                Value::Array(neighbours_checked.iter().map(|x| n(*x)).collect()),
            ),
        ],
        Decision::Reanchor { cid, seq, missing } => alloc::vec![
            kind,
            ("reason", s("FEDERATION_GAP_TOO_LARGE")),
            ("cid", s(cid)),
            ("seq", n(*seq)),
            ("missing", range(missing)),
        ],
        Decision::Buffer {
            cid,
            seq,
            missing,
            buffered_until_ms,
            evict_ids,
        } => alloc::vec![
            kind,
            ("cid", s(cid)),
            ("seq", n(*seq)),
            ("missing", range(missing)),
            (
                "until",
                opt_s(format_instant(*buffered_until_ms).as_deref())
            ),
            ("bufferedUntilMs", ms(*buffered_until_ms)),
            (
                "evictIds",
                Value::Array(evict_ids.iter().map(|i| s(i)).collect()),
            ),
        ],
    };
    obj(members)
}

/// `{code, reason?, cap?, fields?}`. Envelope failures report their code and reason only.
pub fn error_value(error: &ChainError) -> Value {
    let mut m = alloc::vec![("code", s(error.code()))];
    match error {
        ChainError::Envelope(e) => {
            if let Some(r) = e.reason() {
                m.push(("reason", s(r.as_str())));
            }
        }
        ChainError::Invalid(fields) => m.push((
            "fields",
            Value::Array(
                fields
                    .iter()
                    .map(|f| obj(alloc::vec![("path", s(f.path)), ("code", s(f.code))]))
                    .collect(),
            ),
        )),
        ChainError::BufferFull { reason, cap } => {
            m.push(("reason", s(reason.as_str())));
            m.push(("cap", n(*cap as u64)));
        }
    }
    obj(m)
}

/// [`decide`] on `{view, source, nowMs}` for a link already verified.
pub fn decide_value(link: &ChainLink, input: &Value) -> R<Value> {
    // A missing or mistyped view must not read as "no head", which would anchor.
    let view = view(
        member(input, "view")
            .filter(|v| v.as_object().is_some())
            .ok_or_else(|| bad("view"))?,
    )?;
    let context = DecideContext {
        source: &text_or_empty(input, "source"),
        now_ms: int(input, "nowMs")?,
    };
    decide(link, &view, &context).map(|d| decision_value(&d))
}

/// [`drain`] on `{head, bufferedEntries}`.
pub fn drain_value(input: &Value) -> R<Value> {
    let rows = entries(input)?;
    let out = drain(&rows, head(input)?.ok_or_else(|| bad("head"))?);
    Ok(obj(alloc::vec![
        ("accepted", ids(&out.accepted)),
        ("skippedDuplicates", ids(&out.skipped_duplicates)),
        ("forks", forks(&out.forks)),
        ("remaining", ids(&out.remaining)),
        ("head", head_value(out.head.seq, &out.head.cid)),
    ]))
}

/// [`expired`] on `{bufferedEntries, nowMs, headSeq?, headSeqByChain?, lastObservedNowMs?,
/// heldOnForkIds?}`.
pub fn expired_value(input: &Value) -> R<Value> {
    let rows = entries(input)?;
    let head_seq_by_chain = match member(input, "headSeqByChain") {
        None => Default::default(),
        Some(m) => m
            .as_object()
            .filter(|o| o.len() <= MAX_JSON_ROWS)
            .ok_or_else(|| bad("headSeqByChain"))?
            .iter()
            .map(|(k, v)| {
                v.as_integer()
                    .and_then(|n| u64::try_from(n).ok())
                    .map(|n| (k.clone(), n))
                    .ok_or_else(|| bad("headSeqByChain"))
            })
            .collect::<R<_>>()?,
    };
    let options = ExpiredOptions {
        head_seq: opt_uint(input, "headSeq")?.unwrap_or(0),
        head_seq_by_chain,
        last_observed_now_ms: opt_int(input, "lastObservedNowMs")?,
        held_on_fork_ids: texts(input, "heldOnForkIds")?.into_iter().collect(),
    };
    let out = expired(&rows, int(input, "nowMs")?, &options);
    Ok(obj(alloc::vec![
        (
            "released",
            Value::Array(
                out.released
                    .iter()
                    .map(|e| obj(alloc::vec![
                        ("id", s(&e.id)),
                        ("chainGap", Value::Bool(true))
                    ]))
                    .collect(),
            ),
        ),
        ("remaining", ids(&out.remaining)),
        ("fetch", ranges(&out.fetch)),
        (
            "fetchByChain",
            Value::Array(
                out.fetch_by_chain
                    .iter()
                    .map(|c| obj(alloc::vec![
                        (
                            "chain",
                            obj(alloc::vec![
                                ("author", s(&c.chain.author)),
                                ("signerKey", s(&c.chain.signer_key)),
                                ("stream", s(&c.chain.stream)),
                            ])
                        ),
                        ("headSeq", n(c.head_seq)),
                        ("missing", ranges(&c.missing)),
                    ]))
                    .collect(),
            ),
        ),
        ("nextObservedNowMs", ms(out.next_observed_now_ms)),
    ]))
}

/// [`verify_chain`] on `{links}`.
pub fn verify_chain_value(input: &Value) -> R<Value> {
    let links = list(input, "links", MAX_JSON_ROWS)?
        .iter()
        .map(link)
        .collect::<R<Vec<_>>>()?;
    let out = verify_chain(&links);
    Ok(obj(alloc::vec![
        (
            "segments",
            Value::Array(
                out.segments
                    .iter()
                    .map(|g| obj(alloc::vec![
                        ("startSeq", n(g.start_seq)),
                        ("endSeq", n(g.end_seq)),
                        ("headCid", s(&g.head_cid)),
                        ("length", n(g.length())),
                    ]))
                    .collect(),
            ),
        ),
        ("gaps", ranges(&out.gaps)),
        ("forks", forks(&out.forks)),
    ]))
}

/// [`tombstone_effect`] on `{type, author, signerKey, signerAuthorized?, signerIsRelay?,
/// targetAuthor?, issuerPending?, tenantPending?, receiver}` of a verified statement; returns
/// `{effect}` or `{error}`. The two counts are required when the tombstone would be held for an
/// unseen target, so that the V17 cap cannot be skipped by leaving them out.
pub fn tombstone_value(input: &Value) -> R<Value> {
    let receiver = match text(input, "receiver")?.as_str() {
        "issuing_relay" => Receiver::IssuingRelay,
        "peer_relay" => Receiver::PeerRelay,
        "vault" => Receiver::Vault,
        _ => return Err(bad("receiver")),
    };
    let (kind, author, signer) = (
        text(input, "type")?,
        text(input, "author")?,
        text(input, "signerKey")?,
    );
    let statement = TombstoneStatement {
        envelope_type: &kind,
        author: &author,
        signer_key: &signer,
        signer_authorized: flag(input, "signerAuthorized")?,
        signer_is_relay: flag(input, "signerIsRelay")?,
    };
    let target = opt_text(input, "targetAuthor")?;
    let run = |pending| tombstone_effect(&statement, target.as_deref(), receiver, pending);
    let mut outcome = run(PendingTombstones::default());
    if outcome == Ok(TombstoneEffect::PendingTarget) {
        let count = |name| uint(input, name).map(|n| usize::try_from(n).unwrap_or(usize::MAX));
        outcome = run(PendingTombstones {
            issuer: count("issuerPending")?,
            tenant: count("tenantPending")?,
        });
    }
    Ok(match outcome {
        Ok(effect) => obj(alloc::vec![("effect", s(effect.as_str()))]),
        Err(e) => obj(alloc::vec![("error", s(e.code()))]),
    })
}

/// [`check_record_time`] on `{createdAtMs, nowMs, maxAgeMs?, ownImport?}`; returns `{valid,
/// reason?}`.
pub fn record_time_value(input: &Value) -> R<Value> {
    let checked = check_record_time(
        int(input, "createdAtMs")?,
        int(input, "nowMs")?,
        opt_uint(input, "maxAgeMs")?,
        flag(input, "ownImport")?,
    );
    Ok(match checked {
        Ok(()) => obj(alloc::vec![("valid", Value::Bool(true))]),
        Err(e) => obj(alloc::vec![
            ("valid", Value::Bool(false)),
            ("reason", s(e.as_str())),
        ]),
    })
}

/// [`supersedes`] on `{newer, older}`, each `{registryVersion?, author, signerKey, stream,
/// seq}`; returns `{supersedes}`.
pub fn supersedes_value(input: &Value) -> R<Value> {
    let side = |name: &'static str| -> R<(Option<u64>, ChainKey, u64)> {
        let v = member(input, name).ok_or_else(|| bad(name))?;
        let key = ChainKey {
            author: text(v, "author")?,
            signer_key: text(v, "signerKey")?,
            stream: text(v, "stream")?,
        };
        Ok((opt_uint(v, "registryVersion")?, key, uint(v, "seq")?))
    };
    let (newer, older) = (side("newer")?, side("older")?);
    let result = supersedes(
        &RecordVersion {
            registry_version: newer.0,
            chain: &newer.1,
            seq: newer.2,
        },
        &RecordVersion {
            registry_version: older.0,
            chain: &older.1,
            seq: older.2,
        },
    );
    Ok(obj(alloc::vec![("supersedes", Value::Bool(result))]))
}
