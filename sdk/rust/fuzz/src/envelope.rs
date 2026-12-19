//! Target `envelope_verify`: the VS01..VS12 pipeline in both profiles.

use crate::reader::Reader;
use crate::stubs::{public_key, signer, AcceptAll, AUTHOR_SEED, DEVICE_SEED};
use classrupted_codec::{
    base64url, canonicalize, parse_strict, parse_strict_bytes, BomPolicy, CanonOptions,
    ParseOptions, Value,
};
use classrupted_core::created_at::format_instant;
use classrupted_core::{
    cid_of, sign_envelope, verify_envelope, verify_envelope_bytes, verify_envelope_text, Envelope,
    EnvelopeDraft, EnvelopeError, Profile, SignOptions, VerifiedEnvelope, VerifyOptions,
};
use classrupted_crypto::ed25519::Ed25519Verifier;
use classrupted_crypto::{did_from_public_key, sha256, Verifier};
use classrupted_types::Limits;

const CLOCK: i64 = 1_793_786_400_000; // 2026-11-04T10:00:00Z, the golden vector clock

type Outcome = Result<VerifiedEnvelope, EnvelopeError>;

fn opts(profile: Profile, now: i64, understood: &[String]) -> VerifyOptions {
    VerifyOptions::new(now)
        .profile(profile)
        .understood_ext(understood.iter().cloned())
}

/// The part of a verification result that must not depend on the injected clock.
/// `(cid, author, signer key, payload present, createdAt ms)` or `(error code, step)`.
type Core = Result<(String, String, String, bool, i64), (String, Option<String>)>;

fn core_of(o: &Outcome) -> Core {
    match o {
        Ok(v) => Ok((
            v.cid.clone(),
            v.author.clone(),
            v.signer_key.clone(),
            matches!(v.payload, classrupted_core::PayloadPresence::Present),
            v.created_at_ms,
        )),
        Err(e) => Err((
            e.code().as_str().to_owned(),
            e.step().map(|s| s.to_string()),
        )),
    }
}

/// `envelope_verify`.
///
/// Input: `[mode][clock_offset][...]`, `mode % 3`:
/// * 0 raw: the rest is fed as envelope bytes;
/// * 1 fixup: the rest is parsed as JSON, `sig` is made well-formed and `cid` is recomputed, so the
///   fuzzer reaches VS11/VS12 (run with `AcceptAll` plus the real verifier);
/// * 2 sign: fields come from the input, the envelope is signed with a public test seed and must
///   verify; single-byte corruptions must not.
///
/// Invariants (each over both profiles): never panics; the result does not depend on the injected
/// clock (CRP-ENV-005); `Portable` accept => `Compat` accept with identical `cid`/`author`/
/// `signer_key`/`createdAt` (documented KDs excepted: none known for acceptance); accept =>
/// the canonical re-serialization verifies identically and is itself canonical-stable; text, bytes
/// and typed entry points agree; sign Ok => verify Ok in both profiles; no accepted single-byte
/// mutation changes the envelope's meaning.
pub fn envelope_verify(data: &[u8]) {
    let mut r = Reader::new(data);
    let mode = r.u8() % 3;
    let now = CLOCK + (i64::from(r.u8()) - 128) * 3_600_000;
    match mode {
        0 => {
            let bytes = r.rest();
            check_pipeline(bytes, now, &[]);
        }
        1 => {
            let bytes = r.rest();
            if let Some(fixed) = fixup(bytes) {
                check_pipeline(&fixed, now, &[]);
            }
        }
        _ => sign_mode(&mut r, now),
    }
}

fn run_all(
    bytes: &[u8],
    profile: Profile,
    now: i64,
    understood: &[String],
    v: &dyn Verifier,
) -> Outcome {
    verify_envelope_bytes(bytes, &opts(profile, now, understood), v)
}

fn check_pipeline(bytes: &[u8], now: i64, understood: &[String]) {
    for verifier in [&AcceptAll as &dyn Verifier, &Ed25519Verifier] {
        let compat = run_all(bytes, Profile::Compat, now, understood, verifier);
        let portable = run_all(bytes, Profile::Portable, now, understood, verifier);

        // Clock independence: a far-away clock changes nothing but the createdAt report.
        for (profile, base) in [(Profile::Compat, &compat), (Profile::Portable, &portable)] {
            let shifted = run_all(
                bytes,
                profile,
                now.saturating_add(10_i64.pow(12)),
                understood,
                verifier,
            );
            assert_eq!(
                core_of(&shifted),
                core_of(base),
                "result depends on the clock ({profile:?})"
            );
        }

        if let Ok(p) = &portable {
            let c = compat.as_ref().unwrap_or_else(|e| {
                panic!("portable accepts but compat rejects ({e}); cid {}", p.cid)
            });
            assert_eq!(
                (&p.cid, &p.author, &p.signer_key, p.created_at_ms),
                (&c.cid, &c.author, &c.signer_key, c.created_at_ms),
                "profiles disagree on an envelope both accept"
            );
        }

        for (profile, outcome) in [(Profile::Compat, &compat), (Profile::Portable, &portable)] {
            check_entry_points(bytes, profile, now, understood, verifier, outcome);
            if let Ok(v) = outcome {
                check_canonical_stable(bytes, profile, now, understood, verifier, v);
            }
        }
    }
}

fn check_entry_points(
    bytes: &[u8],
    profile: Profile,
    now: i64,
    understood: &[String],
    verifier: &dyn Verifier,
    outcome: &Outcome,
) {
    let o = opts(profile, now, understood);
    if let Ok(text) = core::str::from_utf8(bytes) {
        if !bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
            let t = verify_envelope_text(text, &o, verifier);
            assert_eq!(
                core_of(&t),
                core_of(outcome),
                "text and bytes entry points disagree"
            );
        }
    }
    match Envelope::parse_bytes(bytes, &o) {
        Ok(env) => {
            let typed = verify_envelope(&env, &o, verifier);
            assert_eq!(
                core_of(&typed),
                core_of(outcome),
                "typed and bytes entry points disagree"
            );
        }
        Err(e) => {
            let got = outcome
                .as_ref()
                .expect_err("parse failed but verify accepted");
            assert_eq!(
                (e.code(), e.step()),
                (got.code(), got.step()),
                "parse/verify error mismatch"
            );
        }
    }
}

fn check_canonical_stable(
    bytes: &[u8],
    profile: Profile,
    now: i64,
    understood: &[String],
    verifier: &dyn Verifier,
    verified: &VerifiedEnvelope,
) {
    let o = opts(profile, now, understood);
    let env = Envelope::parse_bytes(bytes, &o).expect("accepted bytes parse");
    let canon = env
        .to_canonical_json(&o.limits)
        .expect("accepted envelope canonicalizes");
    let again = verify_envelope_bytes(canon.as_bytes(), &o, verifier)
        .unwrap_or_else(|e| panic!("canonical re-serialization rejected: {e}"));
    assert_eq!(
        core_of(&Ok(again)),
        core_of(&Ok(verified.clone())),
        "re-serialization changed the result"
    );
    let env2 = Envelope::parse_bytes(canon.as_bytes(), &o).expect("canonical text parses");
    assert_eq!(
        env2.to_canonical_json(&o.limits).expect("canonical"),
        canon,
        "canonical form is not stable"
    );
    assert_eq!(
        cid_of(&env2, &o.limits).expect("cid"),
        verified.cid,
        "cid differs after canonicalization"
    );
}

/// Makes `sig` a well-formed 64-byte base64url string and recomputes `cid`.
fn fixup(bytes: &[u8]) -> Option<Vec<u8>> {
    let po = ParseOptions {
        bom: BomPolicy::Strip,
        ..ParseOptions::from_limits(&Limits::PROTOCOL_DEFAULT)
    };
    let Value::Object(mut obj) = parse_strict_bytes(bytes, &po).ok()? else {
        return None;
    };
    let sig_ok = matches!(obj.get("sig"), Some(Value::String(s)) if base64url::decode(s, 64).is_ok_and(|b| b.len() == 64));
    if !sig_ok {
        let mut sig = sha256(bytes).to_vec();
        sig.extend_from_slice(&sha256(&sig));
        obj.insert("sig".into(), Value::String(base64url::encode(&sig)));
    }
    obj.remove("cid");
    let env = Envelope::from_object(obj.clone());
    let cid = cid_of(&env, &Limits::PROTOCOL_DEFAULT).ok()?;
    obj.insert("cid".into(), Value::String(cid));
    let canon = canonicalize(&Value::Object(obj), &CanonOptions::default()).ok()?;
    Some(canon.into_bytes())
}

fn json_or(bytes: &[u8], fallback: Value) -> Value {
    std::str::from_utf8(bytes)
        .ok()
        .and_then(|s| parse_strict(s, &ParseOptions::default()).ok())
        .unwrap_or(fallback)
}

fn sign_mode(r: &mut Reader<'_>, now: i64) {
    let flags = r.u8();
    let seq = if flags & 1 == 0 {
        u64::from(r.u8()) + 1
    } else {
        r.i64().unsigned_abs() % (1 << 53)
    };
    let kind = {
        let t = r.text();
        if t.is_empty() {
            "fuzz/v1".to_owned()
        } else {
            t
        }
    };
    let ms = r.i64().rem_euclid(4_102_444_800_000);
    let created_at = if flags & 8 == 0 {
        format_instant(ms).unwrap_or_else(|| "2026-11-04T10:00:00.000Z".to_owned())
    } else {
        r.text()
    };
    let prev = (flags & 2 != 0).then(|| r.text());
    let ext = match json_or(r.bytes(), Value::Null) {
        Value::Object(o) => Some(o),
        _ => None,
    };
    let mutate_at = usize::from(r.u16());
    let mutate_xor = r.u8() | 1;
    let payload = json_or(r.rest(), Value::Null);

    let author_signer = signer(AUTHOR_SEED);
    let author = did_from_public_key(&public_key(AUTHOR_SEED));
    let device_did = did_from_public_key(&public_key(DEVICE_SEED));
    let mut draft = EnvelopeDraft::new(kind, author, created_at, seq, payload);
    draft.prev = prev;
    draft.ext = ext;
    let device = signer(DEVICE_SEED);
    let (the_signer, signer_key) = if flags & 4 == 0 {
        (&author_signer, None)
    } else {
        (&device, Some(device_did.as_str()))
    };
    let Ok(env) = sign_envelope(
        &draft,
        the_signer,
        signer_key,
        &SignOptions::new().profile(Profile::Portable),
    ) else {
        return;
    };
    let understood: Vec<String> = env
        .ext()
        .and_then(|e| e.get("crit"))
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();
    let limits = Limits::PROTOCOL_DEFAULT;
    let canon = env
        .to_canonical_json(&limits)
        .expect("signed envelope canonicalizes");

    for profile in [Profile::Portable, Profile::Compat] {
        let o = opts(profile, now, &understood);
        let v = verify_envelope(&env, &o, &Ed25519Verifier)
            .unwrap_or_else(|e| panic!("sign Ok but verify_envelope fails ({profile:?}): {e}"));
        let vb = verify_envelope_bytes(canon.as_bytes(), &o, &Ed25519Verifier)
            .unwrap_or_else(|e| panic!("sign Ok but verify bytes fails ({profile:?}): {e}"));
        assert_eq!(core_of(&Ok(v.clone())), core_of(&Ok(vb)));
        assert_eq!(v.cid, cid_of(&env, &limits).expect("cid"));
    }
    check_pipeline(canon.as_bytes(), now, &understood);

    // No forgery by a single-byte corruption: either rejected, or it parses to the same envelope.
    let idx = mutate_at % canon.len().max(1);
    let xor = mutate_xor;
    let mut mutated = canon.clone().into_bytes();
    mutated[idx] ^= xor;
    let o = opts(Profile::Compat, now, &understood);
    if verify_envelope_bytes(&mutated, &o, &Ed25519Verifier).is_ok() {
        let original = Envelope::parse_bytes(canon.as_bytes(), &o).expect("original parses");
        let changed = Envelope::parse_bytes(&mutated, &o).expect("accepted bytes parse");
        assert_eq!(
            changed.to_canonical_json(&limits).expect("canon"),
            original.to_canonical_json(&limits).expect("canon"),
            "forgery: byte {idx} ^ {xor:#x} changed the envelope but it still verifies"
        );
    }
}
