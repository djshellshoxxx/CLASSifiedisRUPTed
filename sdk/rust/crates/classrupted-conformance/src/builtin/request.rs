//! `request.*` operations (RFC 9421 request signatures, CR-PROTO-0008).

use super::{bad, json_u64, ok, In, R};
use crate::protocol::Answer;
use classrupted_core::request::{
    build_signature_base, compute_content_digest, sign_request, verify_content_digest,
    verify_request, KeyKind, KeyResolver, NonceStore, NonceStoreError, Request, RequestError,
    RequestProfile, ResolveError, ResolvedKey, SignRequestOptions, VerifyRequestOptions,
};
use classrupted_crypto::ed25519::{Ed25519Signer, Ed25519Verifier};
use classrupted_crypto::{PublicKey, SecretSeed};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, BTreeSet};

const SIGNATURE_INVALID: &str = "FEDERATION_REQUEST_SIGNATURE_INVALID";

fn request_err(e: &RequestError) -> Answer {
    let mut extra = Map::new();
    if let Some(r) = e.reason() {
        extra.insert("reason".into(), json!(r.as_str()));
    }
    extra.insert("outcome".into(), json!(e.outcome().as_str()));
    Answer::err_with(e.code().as_str(), extra)
}

/// An owned HTTP request as the protocol carries it.
struct Owned {
    method: String,
    target_uri: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl Owned {
    fn parse(v: &Value) -> R<Self> {
        let i = In(v);
        let mut headers = Vec::new();
        for pair in i.arr("headers")? {
            match (
                pair.get(0).and_then(Value::as_str),
                pair.get(1).and_then(Value::as_str),
            ) {
                (Some(n), Some(val)) => headers.push((n.to_owned(), val.to_owned())),
                _ => return bad("a header is not a [name, value] pair of strings"),
            }
        }
        let body = if v.get("body_hex").is_some() {
            i.hex("body_hex")?
        } else {
            Vec::new()
        };
        Ok(Self {
            method: i.str("method")?.to_owned(),
            target_uri: i.str("target_uri")?.to_owned(),
            headers,
            body,
        })
    }

    fn with<T>(&self, f: impl FnOnce(&Request<'_>) -> T) -> T {
        let refs: Vec<(&str, &str)> = self
            .headers
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_str()))
            .collect();
        f(&Request::new(&self.method, &self.target_uri)
            .headers(&refs)
            .body(&self.body))
    }
}

pub(super) fn content_digest(i: In<'_>) -> R<Answer> {
    ok(json!({ "header": compute_content_digest(&i.hex("body_hex")?) }))
}

pub(super) fn verify_digest(i: In<'_>) -> R<Answer> {
    ok(json!({ "valid": verify_content_digest(i.str("header")?, &i.hex("body_hex")?) }))
}

pub(super) fn signature_base(i: In<'_>) -> R<Answer> {
    let req = Owned::parse(i.0)?;
    let covered: Vec<&str> = i
        .arr("covered")?
        .iter()
        .map(Value::as_str)
        .collect::<Option<_>>()
        .map_or_else(|| bad("`covered` has a non-string member"), Ok)?;
    let tail = i.str("params_tail")?;
    Ok(
        match req.with(|r| build_signature_base(r, &covered, tail)) {
            Ok(base) => Answer::ok(json!({ "base": base })),
            Err(e) => request_err(&e),
        },
    )
}

fn profile_of(s: &str) -> R<RequestProfile> {
    match s {
        "device" => Ok(RequestProfile::Device),
        "relay" => Ok(RequestProfile::Relay),
        other => bad(format!("unknown request profile `{other}`")),
    }
}

pub(super) fn sign(i: In<'_>) -> R<Answer> {
    let seed = match SecretSeed::from_slice(&i.hex("seed_hex")?) {
        Ok(s) => s,
        Err(_) => return bad("`seed_hex` is not 32 bytes"),
    };
    let signer = Ed25519Signer::from_seed(&seed);
    let req = Owned::parse(i.val("request")?)?;
    let mut opts = SignRequestOptions::new();
    let mut representable = true;
    let o = In(i.val("options")?);
    if let Some(p) = o.opt_str("profile")? {
        opts = opts.profile(profile_of(p)?);
    }
    match o.0.get("expires_in_sec") {
        None => {}
        Some(v) => match json_u64(v) {
            Some(n) => opts = opts.expires_in_sec(n),
            // Negative, fractional or non-numeric lifetimes are not signable (`300.0` is 300).
            None => representable = false,
        },
    }
    // A fractional clock reading is floored; a missing one (JSON null) is not signable.
    let now_ms = match i.val("now_ms")? {
        Value::Number(n) => n.as_i64().or_else(|| n.as_f64().map(|f| f.floor() as i64)),
        _ => None,
    };
    let Some(now_ms) = now_ms.filter(|_| representable) else {
        return Ok(Answer::err(SIGNATURE_INVALID));
    };
    let keyid = i.str("keyid")?;
    let nonce = i.str("nonce")?;
    Ok(
        match req.with(|r| sign_request(r, &signer, keyid, nonce, now_ms, &opts)) {
            Ok(h) => Answer::ok(json!({
                "signature_input": h.signature_input,
                "signature": h.signature,
                "content_digest": h.content_digest,
            })),
            Err(e) => request_err(&e),
        },
    )
}

struct TableResolver {
    keys: BTreeMap<String, ResolvedKey>,
    throws: BTreeSet<String>,
}

impl KeyResolver for TableResolver {
    fn resolve(&self, keyid: &str) -> Result<Option<ResolvedKey>, ResolveError> {
        if self.throws.contains(keyid) {
            return Err(ResolveError);
        }
        Ok(self.keys.get(keyid).cloned())
    }
}

/// Replay memory with the semantics of the canonical in-memory store: an unexpired entry is a
/// replay, an expired one is replaced.
#[derive(Default)]
struct MemNonceStore {
    entries: BTreeMap<(String, String), i64>,
}

impl NonceStore for MemNonceStore {
    fn check_and_insert(
        &mut self,
        keyid: &str,
        nonce: &str,
        now_ms: i64,
        expires_at_ms: i64,
    ) -> Result<bool, NonceStoreError> {
        let k = (keyid.to_owned(), nonce.to_owned());
        if self.entries.get(&k).is_some_and(|exp| *exp > now_ms) {
            return Ok(false);
        }
        self.entries.insert(k, expires_at_ms);
        Ok(true)
    }
}

fn resolver_of(i: In<'_>) -> R<TableResolver> {
    let mut keys = BTreeMap::new();
    for (keyid, k) in i.obj("keys")? {
        let k = In(k);
        let kind = match k.str("kind")? {
            "device" => KeyKind::Device,
            "peer_relay" => KeyKind::PeerRelay,
            other => return bad(format!("unknown key kind `{other}`")),
        };
        // A key that is not 32 bytes is unusable: the resolver answers "unknown key".
        if let Ok(pk) = PublicKey::from_slice(&k.hex("public_key_hex")?) {
            keys.insert(keyid.clone(), ResolvedKey::new(pk, kind));
        }
    }
    let throws = i
        .arr("resolver_throws")?
        .iter()
        .map(|v| v.as_str().map(str::to_owned))
        .collect::<Option<BTreeSet<_>>>()
        .map_or_else(|| bad("`resolver_throws` has a non-string member"), Ok)?;
    Ok(TableResolver { keys, throws })
}

pub(super) fn verify_sequence(i: In<'_>) -> R<Answer> {
    let resolver = resolver_of(i)?;
    let mut store = MemNonceStore::default();
    for p in i.arr("preload_nonces")? {
        let p = In(p);
        store.entries.insert(
            (p.str("keyid")?.to_owned(), p.str("nonce")?.to_owned()),
            p.i64("expires_at_ms")?,
        );
    }
    let mut opts = VerifyRequestOptions::new();
    if let Some(p) = i.opt_str("request_profile")? {
        opts = opts.profile(profile_of(p)?);
    }
    let mut out = Vec::new();
    for step in i.arr("steps")? {
        let s = In(step);
        let req = Owned::parse(s.val("request")?)?;
        let now_ms = s.i64("now_ms")?;
        let r =
            req.with(|r| verify_request(r, &resolver, &mut store, now_ms, &opts, &Ed25519Verifier));
        out.push(match r {
            Ok(v) => {
                let mut m = Map::new();
                m.insert("ok".into(), json!(true));
                m.insert("keyid".into(), json!(v.keyid));
                m.insert("kind".into(), json!(v.kind.as_str()));
                if let Some(t) = &v.tag {
                    m.insert("tag".into(), json!(t));
                }
                Value::Object(m)
            }
            Err(e) => {
                let mut m = Map::new();
                m.insert("ok".into(), json!(false));
                m.insert("code".into(), json!(e.code().as_str()));
                m.insert("outcome".into(), json!(e.outcome().as_str()));
                if let Some(r) = e.reason() {
                    m.insert("reason".into(), json!(r.as_str()));
                }
                Value::Object(m)
            }
        });
    }
    ok(json!({ "steps": out }))
}
