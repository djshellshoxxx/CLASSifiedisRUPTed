//! `envelope.*` and `created_at.parse` operations.

use super::{bad, core_profile, ok, In, R};
use crate::protocol::{Answer, Profile};
use classrupted_codec::{parse_strict, ParseOptions, Value as CValue};
use classrupted_core::{
    created_at, sign_envelope, verify_envelope_bytes, verify_envelope_text, EnvelopeDraft,
    EnvelopeError, SignOptions, VerifyOptions,
};
use classrupted_crypto::ed25519::{Ed25519Signer, Ed25519Verifier};
use classrupted_crypto::SecretSeed;
use classrupted_types::Limits;
use serde_json::{json, Map, Value};

fn envelope_err(e: &EnvelopeError) -> Answer {
    let mut extra = Map::new();
    let fields: Vec<Value> = e
        .fields()
        .iter()
        .map(|f| json!({ "path": f.path, "code": f.code.as_str() }))
        .collect();
    extra.insert("fields".into(), Value::Array(fields));
    if let Some(r) = e.reason() {
        extra.insert("reason".into(), json!(r.as_str()));
    }
    Answer::err_with(e.code().as_str(), extra)
}

pub(super) fn verify(i: In<'_>, profile: Option<Profile>) -> R<Answer> {
    let understood: Vec<String> = i
        .arr("understood_ext")?
        .iter()
        .map(|v| v.as_str().map(str::to_owned))
        .collect::<Option<_>>()
        .map_or_else(|| bad("`understood_ext` has a non-string member"), Ok)?;
    let opts = VerifyOptions::new(i.i64("now")?)
        .profile(core_profile(profile))
        .understood_ext(understood);
    let result = if i.0.get("bytes_hex").is_some() {
        verify_envelope_bytes(&i.hex("bytes_hex")?, &opts, &Ed25519Verifier)
    } else {
        verify_envelope_text(i.str("envelope_json")?, &opts, &Ed25519Verifier)
    };
    ok_or_err(
        result.map(|v| json!({ "cid": v.cid, "author": v.author, "signer_key": v.signer_key })),
    )
}

fn ok_or_err(r: Result<Value, EnvelopeError>) -> R<Answer> {
    match r {
        Ok(v) => ok(v),
        Err(e) => Ok(envelope_err(&e)),
    }
}

/// JSON to the codec's value model, through the strict parser (exactly what a wire reader sees).
fn to_value(j: &Value) -> Result<CValue, Answer> {
    parse_strict(&j.to_string(), &ParseOptions::default()).map_err(|e| {
        let mut extra = Map::new();
        extra.insert("reason".into(), json!(e.as_str()));
        Answer::err_with(
            classrupted_types::ErrorCode::FederationEnvelopeNotCanonicalizable.as_str(),
            extra,
        )
    })
}

pub(super) fn sign(i: In<'_>, profile: Option<Profile>) -> R<Answer> {
    let seed = match SecretSeed::from_slice(&i.hex("seed_hex")?) {
        Ok(s) => s,
        Err(_) => return bad("`seed_hex` is not 32 bytes"),
    };
    let signer = Ed25519Signer::from_seed(&seed);
    let d = In(i.val("draft")?);
    let payload = match to_value(d.val("payload")?) {
        Ok(v) => v,
        Err(a) => return Ok(a),
    };
    let mut draft = EnvelopeDraft::new(
        d.str("type")?,
        d.str("author")?,
        d.str("createdAt")?,
        d.u64("seq")?,
        payload,
    );
    if let Some(prev) = d.opt_str("prev")? {
        draft = draft.prev(prev);
    }
    if let Some(ext) = d.0.get("ext") {
        match to_value(ext) {
            Ok(CValue::Object(o)) => draft = draft.ext(o),
            Ok(_) => return bad("`draft.ext` is not an object"),
            Err(a) => return Ok(a),
        }
    }
    let options = SignOptions::new().profile(core_profile(profile));
    let signed = sign_envelope(&draft, &signer, i.opt_str("signer_key")?, &options);
    match signed.and_then(|env| {
        env.to_canonical_json(&Limits::PROTOCOL_DEFAULT)
            .map(|canonical| (env, canonical))
    }) {
        Ok((env, canonical)) => ok(json!({
            "canonical": canonical,
            "cid": env.cid(),
            "sig": env.sig(),
        })),
        Err(e) => Ok(envelope_err(&e)),
    }
}

pub(super) fn created_at(i: In<'_>, profile: Option<Profile>) -> R<Answer> {
    let s = i.str("value")?;
    let valid = match profile {
        Some(Profile::Portable) => created_at::parse_portable(s).is_some(),
        _ => created_at::parse_compat(s).is_some(),
    };
    ok(json!({ "valid": valid }))
}
