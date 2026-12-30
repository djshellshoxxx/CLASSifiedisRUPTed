//! Suites `rfc8032`, `ed25519-strict`, `did-key` (conformance class CC-2).

use super::{a, is_error, result_of, s, same_str, Context, Runner, Verdict};
use crate::util::hex_encode;
use serde_json::{json, Value};

/// The only code a rejected signature may carry (CRP-SIG-003).
const SIGNATURE_INVALID: &str = "FED_SIGNATURE_INVALID";
/// The only code a rejected `did:key` may carry (CRP-DID-*).
const DID_UNSUPPORTED: &str = "FEDERATION_DID_UNSUPPORTED";

fn expect_valid(ans: &crate::protocol::Answer) -> Verdict {
    Verdict::of(result_of(ans).map(|_| ()))
}

fn expect_invalid(ans: &crate::protocol::Answer) -> Verdict {
    Verdict::of(is_error(ans, Some(SIGNATURE_INVALID)))
}

/// `federation/rfc8032.json`: known answers (public key, deterministic signature, strict verify),
/// the malleable twin of each signature and the eight small-order public keys.
pub(super) fn rfc8032(ctx: &Context, r: &mut Runner<'_>) -> Result<(), String> {
    let doc = ctx.load("federation/rfc8032.json")?;
    for v in a(&doc, "vectors") {
        let name = s(v, "name");
        let (seed, pk, msg, sig) = (
            s(v, "secretKey"),
            s(v, "publicKey"),
            s(v, "messageHex"),
            s(v, "signature"),
        );
        r.case(
            &format!("{name} public key"),
            "ed25519.public_key",
            json!({ "seed_hex": seed }),
            |ans| Verdict::of(result_of(ans).and_then(|x| same_str(x, "pk_hex", pk))),
        );
        r.case(
            &format!("{name} sign"),
            "ed25519.sign",
            json!({ "seed_hex": seed, "msg_hex": msg }),
            |ans| Verdict::of(result_of(ans).and_then(|x| same_str(x, "sig_hex", sig))),
        );
        r.case(
            &format!("{name} verify"),
            "ed25519.verify_strict",
            json!({ "pk_hex": pk, "msg_hex": msg, "sig_hex": sig }),
            expect_valid,
        );
    }
    for (i, v) in a(&doc, "malleableVectors").iter().enumerate() {
        r.case(
            &format!("malleable[{i}] {}", s(v, "name")),
            "ed25519.verify_strict",
            json!({ "pk_hex": s(v, "publicKey"), "msg_hex": s(v, "messageHex"), "sig_hex": s(v, "signature") }),
            expect_invalid,
        );
    }
    // (R = identity, S = 0) verifies under lax rules for the identity key; strict rejects all eight.
    let mut sig = vec![0_u8; 64];
    if let Some(first) = sig.first_mut() {
        *first = 1;
    }
    for (i, pk) in a(&doc, "smallOrderPublicKeys").iter().enumerate() {
        r.case(
            &format!("small-order-key[{i}]"),
            "ed25519.verify_strict",
            json!({ "pk_hex": pk, "msg_hex": hex_encode(b"msg"), "sig_hex": hex_encode(&sig) }),
            expect_invalid,
        );
    }
    Ok(())
}

/// `crypto/ed25519-strict.json`: the adversarial corpus; `accept` verifies, `reject` fails with
/// `FED_SIGNATURE_INVALID`. The failure `reason` is a diagnostic and is not compared.
pub(super) fn ed25519_strict(ctx: &Context, r: &mut Runner<'_>) -> Result<(), String> {
    let doc = ctx.load("crypto/ed25519-strict.json")?;
    for c in a(&doc, "cases") {
        let accept = s(c, "expect") == "accept";
        r.case(
            s(c, "id"),
            "ed25519.verify_strict",
            json!({ "pk_hex": s(c, "pk_hex"), "msg_hex": s(c, "msg_hex"), "sig_hex": s(c, "sig_hex") }),
            move |ans| if accept { expect_valid(ans) } else { expect_invalid(ans) },
        );
        if r.aborted() {
            break;
        }
    }
    Ok(())
}

/// `crypto/did-key.json`: encode, wrong-length keys and the decode corpus.
pub(super) fn did_key(ctx: &Context, r: &mut Runner<'_>) -> Result<(), String> {
    let doc = ctx.load("crypto/did-key.json")?;
    for (i, c) in a(&doc, "encode").iter().enumerate() {
        let want = s(c, "did");
        r.case(
            &format!("encode[{i}]"),
            "did.encode",
            json!({ "pk_hex": s(c, "pk_hex") }),
            |ans| Verdict::of(result_of(ans).and_then(|x| same_str(x, "did", want))),
        );
    }
    for (i, c) in a(&doc, "encode_wrong_length").iter().enumerate() {
        let len = c.get("len").and_then(Value::as_u64).unwrap_or(0);
        let zeros = hex_encode(&vec![0_u8; usize::try_from(len).unwrap_or(0)]);
        r.case(
            &format!("encode_wrong_length[{i}] len={len}"),
            "did.encode",
            json!({ "pk_hex": zeros }),
            |ans| Verdict::of(is_error(ans, None)),
        );
    }
    for (i, c) in a(&doc, "decode").iter().enumerate() {
        let accept = s(c, "expect") == "accept";
        let want = s(c, "pk_hex");
        r.case(
            &format!("decode[{i}] {}", s(c, "covers")),
            "did.decode",
            json!({ "did": s(c, "did") }),
            move |ans| {
                if accept {
                    Verdict::of(result_of(ans).and_then(|x| same_str(x, "pk_hex", want)))
                } else {
                    Verdict::of(is_error(ans, Some(DID_UNSUPPORTED)))
                }
            },
        );
        if r.aborted() {
            break;
        }
    }
    Ok(())
}

/// `crypto/did-key-strict.json`: legacy (`did.decode`) and strict (`did.decode_strict`) decode
/// across small-order, non-canonical, off-curve, non-torsion-free, and valid prime-order keys.
pub(super) fn did_key_strict(ctx: &Context, r: &mut Runner<'_>) -> Result<(), String> {
    let doc = ctx.load("crypto/did-key-strict.json")?;
    for c in a(&doc, "cases") {
        let id = s(c, "id");
        let did = s(c, "did");
        let want = s(c, "pk_hex");
        let accept_legacy = s(c, "expect_legacy") == "accept";
        r.case(
            &format!("{id} legacy"),
            "did.decode",
            json!({ "did": did }),
            move |ans| {
                if accept_legacy {
                    Verdict::of(result_of(ans).and_then(|x| same_str(x, "pk_hex", want)))
                } else {
                    Verdict::of(is_error(ans, Some(DID_UNSUPPORTED)))
                }
            },
        );
        let accept_strict = s(c, "expect_strict") == "accept";
        let want_err = match s(c, "strict_error_code") {
            "" => DID_UNSUPPORTED,
            code => code,
        };
        r.case(
            &format!("{id} strict"),
            "did.decode_strict",
            json!({ "did": did }),
            move |ans| {
                if accept_strict {
                    Verdict::of(result_of(ans).and_then(|x| same_str(x, "pk_hex", want)))
                } else {
                    Verdict::of(is_error(ans, Some(want_err)))
                }
            },
        );
        if r.aborted() {
            break;
        }
    }
    Ok(())
}
