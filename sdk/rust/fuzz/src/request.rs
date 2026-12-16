//! Target `request_verify`: RFC 9421 request signatures with an in-memory nonce store.

use crate::reader::Reader;
use crate::stubs::{public_key, signer, AcceptAll, MemNonces, DEVICE_SEED, RELAY_SEED};
use classrupted_core::request::{
    sign_request, verify_request, KeyKind, Request, RequestProfile, RequestReason, ResolveError,
    ResolvedKey, SignRequestOptions, VerifyRequestOptions,
};
use classrupted_crypto::ed25519::Ed25519Verifier;
use classrupted_crypto::{did_from_public_key, Verifier};
use classrupted_types::ErrorCode;

const BASE_NOW: i64 = 1_793_786_400_000;
const URI: &str = "https://relay.example/fed/v1/inbox";

/// Seeds of the golden vectors (`rfc9421.json`, `envelope-golden.json`): bytes `16*k + i`.
fn golden_seed(k: u8) -> [u8; 32] {
    core::array::from_fn(|i| 16 * k + u8::try_from(i).unwrap_or(0))
}

fn resolve(keyid: &str) -> Result<Option<ResolvedKey>, ResolveError> {
    Ok(match keyid {
        "k-dev" => Some(ResolvedKey::new(public_key(DEVICE_SEED), KeyKind::Device)),
        "k-relay" => Some(ResolvedKey::new(public_key(RELAY_SEED), KeyKind::PeerRelay)),
        "k-err" => return Err(ResolveError),
        k => {
            // golden root, device and relay keys by their did:key
            let kinds = [KeyKind::Device, KeyKind::Device, KeyKind::PeerRelay];
            (0..3_u8)
                .find(|n| did_from_public_key(&public_key(golden_seed(*n))) == k)
                .map(|n| ResolvedKey::new(public_key(golden_seed(n)), kinds[usize::from(n)]))
        }
    })
}

#[derive(Clone)]
struct Req {
    method: String,
    uri: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

fn verify(
    req: &Req,
    now: i64,
    profile: Option<RequestProfile>,
    verifier: &dyn Verifier,
    nonces: &mut MemNonces,
) -> Result<classrupted_core::request::VerifiedRequest, classrupted_core::request::RequestError> {
    let headers: Vec<(&str, &str)> = req
        .headers
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    let request = Request::new(&req.method, &req.uri)
        .headers(&headers)
        .body(&req.body);
    let mut options = VerifyRequestOptions::new();
    if let Some(p) = profile {
        options = options.profile(p);
    }
    verify_request(&request, &resolve, nonces, now, &options, verifier)
}

/// Store invariants: nonces are recorded only after the signature verified ("forged requests cannot
/// burn nonces"), exactly once per accepted request, and a failing store never yields acceptance.
fn check_store(
    result_ok: bool,
    err: Option<(ErrorCode, Option<RequestReason>)>,
    store: &MemNonces,
) {
    match (result_ok, err) {
        (true, _) => assert_eq!(
            store.entries.len(),
            1,
            "accepted request must record exactly one nonce"
        ),
        (false, Some((code, reason))) => {
            if reason != Some(RequestReason::Replay) && code != ErrorCode::DependencyUnavailable {
                assert!(
                    store.entries.is_empty(),
                    "rejected request burned a nonce ({code:?}/{reason:?})"
                );
            }
            if store.fail {
                assert!(store.entries.is_empty());
            }
        }
        (false, None) => {}
    }
}

fn run_checked(
    req: &Req,
    now: i64,
    profile: Option<RequestProfile>,
    verifier: &dyn Verifier,
    fail: bool,
) -> Option<String> {
    let mut store = MemNonces {
        fail,
        ..MemNonces::default()
    };
    let result = verify(req, now, profile, verifier, &mut store);
    match &result {
        Ok(v) => {
            assert!(
                !fail,
                "accepted a request while the nonce store was failing"
            );
            check_store(true, None, &store);
            let again = verify(req, now, profile, verifier, &mut store);
            let e = again.expect_err("replay accepted");
            assert_eq!(
                e.reason(),
                Some(RequestReason::Replay),
                "replay not reported as replay"
            );
            Some(v.keyid.clone())
        }
        Err(e) => {
            check_store(false, Some((e.code(), e.reason())), &store);
            None
        }
    }
}

/// `request_verify`.
///
/// Input `[mode]...`, `mode % 2`:
/// * 0 arbitrary: `[flags][now_off] text(method) text(uri) [n] (text(name) text(value))*n body...`.
///   flags bit0 real verifier (else `AcceptAll`), bits1-2 profile (none/device/relay).
/// * 1 mutated-valid: a request is signed with a public test seed, the unmutated request must verify
///   (sign/verify agreement) and replay must be refused; then up to four byte-level mutations are
///   applied and the result is verified with the real verifier.
///
/// Invariants: never panics; fail-closed nonce store; nonce recorded exactly once on accept and never
/// on a rejection that is not a replay; accept => replay refused; mode 1 accept => the signed
/// components are unchanged (upper-cased method, target URI, body bytes): no forgery.
pub fn request_verify(data: &[u8]) {
    let mut r = Reader::new(data);
    if r.u8() & 1 == 0 {
        arbitrary_mode(&mut r);
    } else {
        mutated_mode(&mut r);
    }
}

fn arbitrary_mode(r: &mut Reader<'_>) {
    let flags = r.u8();
    let now = BASE_NOW + (i64::from(r.u8()) - 128) * 5_000;
    let method = r.text();
    let uri = r.text();
    let n = r.u8() % 8;
    let headers = (0..n).map(|_| (r.text(), r.text())).collect();
    let req = Req {
        method,
        uri,
        headers,
        body: r.rest().to_vec(),
    };
    let profile = match (flags >> 1) & 3 {
        1 => Some(RequestProfile::Device),
        2 => Some(RequestProfile::Relay),
        _ => None,
    };
    let verifier: &dyn Verifier = if flags & 1 == 1 {
        &Ed25519Verifier
    } else {
        &AcceptAll
    };
    run_checked(&req, now, profile, verifier, false);
    run_checked(&req, now, profile, verifier, true);
}

fn mutated_mode(r: &mut Reader<'_>) {
    let relay = r.bool();
    // Capped: `sign_request` does not bound the header it builds, `verify_request` rejects a
    // `Signature-Input` over 4096 units, so an enormous nonce signs but never verifies (a quirk
    // inherited from the TypeScript pair, pinned in tests/replay.rs). Not a no-forgery property.
    let nonce = format!(
        "n{}",
        r.text()
            .chars()
            .filter(char::is_ascii_alphanumeric)
            .take(40)
            .collect::<String>()
    );
    let body = r.bytes().to_vec();
    let (seed, keyid, profile, kind_opts) = if relay {
        (
            RELAY_SEED,
            "k-relay",
            RequestProfile::Relay,
            SignRequestOptions::new().profile(RequestProfile::Relay),
        )
    } else {
        (
            DEVICE_SEED,
            "k-dev",
            RequestProfile::Device,
            SignRequestOptions::new(),
        )
    };
    let original = Req {
        method: "POST".to_owned(),
        uri: URI.to_owned(),
        headers: Vec::new(),
        body,
    };
    let signed = sign_request(
        &Request::new(&original.method, &original.uri).body(&original.body),
        &signer(seed),
        keyid,
        &format!("{nonce}0"),
        BASE_NOW,
        &kind_opts,
    )
    .expect("a well-formed request signs");
    let mut req = original.clone();
    req.headers = vec![
        ("Signature-Input".to_owned(), signed.signature_input),
        ("Signature".to_owned(), signed.signature),
        ("Content-Digest".to_owned(), signed.content_digest),
    ];

    // Sign/verify agreement and replay refusal on the untouched request.
    let who = run_checked(&req, BASE_NOW, Some(profile), &Ed25519Verifier, false);
    assert_eq!(
        who.as_deref(),
        Some(keyid),
        "freshly signed request does not verify"
    );

    let mut now = BASE_NOW;
    for _ in 0..(r.u8() % 5) {
        let which = r.u8();
        let len = req.headers.len().max(1);
        let i = usize::from(r.u8()) % len;
        match r.u8() % 9 {
            0 if !req.headers.is_empty() => {
                req.headers.remove(i);
            }
            1 if !req.headers.is_empty() => req.headers.push(req.headers[i].clone()),
            2 if !req.headers.is_empty() => req.headers[i].1 = r.text(),
            3 if !req.body.is_empty() => {
                let b = usize::from(r.u16()) % req.body.len();
                req.body[b] ^= which | 1;
            }
            4 => req.method = r.text(),
            5 => req.uri = r.text(),
            6 => req.headers.push((r.text(), r.text())),
            7 => now += i64::from(r.u16() % 700) * 1_000 - 100_000,
            8 if !req.headers.is_empty() => req.headers[i].0 = req.headers[i].0.to_uppercase(),
            _ => {}
        }
    }
    let result = {
        let mut store = MemNonces::default();
        verify(&req, now, None, &Ed25519Verifier, &mut store)
    };
    if result.is_ok() {
        assert_eq!(
            req.method.to_uppercase(),
            "POST",
            "accepted with a different method"
        );
        assert_eq!(
            req.uri, original.uri,
            "accepted with a different target URI"
        );
        assert_eq!(req.body, original.body, "accepted with a different body");
    }
    run_checked(&req, now, None, &Ed25519Verifier, false);
    run_checked(&req, now, None, &AcceptAll, true);
}
