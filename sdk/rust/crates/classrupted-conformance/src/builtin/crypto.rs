//! `ed25519.*` and `did.*` operations.

use super::{bad, ok, In, R};
use crate::protocol::Answer;
use crate::util::hex_encode;
use classrupted_crypto::ed25519;
use classrupted_crypto::{
    did_from_public_key, public_key_from_did, public_key_from_did_strict, CryptoError, PublicKey,
    SecretSeed,
};
use serde_json::{json, Map};

fn crypto_err(e: CryptoError) -> Answer {
    let mut extra = Map::new();
    if let CryptoError::VerificationFailed(why) = e {
        extra.insert("reason".into(), json!(why.as_str()));
    }
    Answer::err_with(e.error_code().as_str(), extra)
}

fn seed(i: In<'_>) -> R<SecretSeed> {
    match SecretSeed::from_slice(&i.hex("seed_hex")?) {
        Ok(s) => Ok(s),
        Err(_) => bad("`seed_hex` is not 32 bytes"),
    }
}

pub(super) fn verify_strict(i: In<'_>) -> R<Answer> {
    let (pk, msg, sig) = (i.hex("pk_hex")?, i.hex("msg_hex")?, i.hex("sig_hex")?);
    Ok(match ed25519::verify_strict(&sig, &msg, &pk) {
        Ok(()) => Answer::ok(json!({})),
        Err(e) => crypto_err(e),
    })
}

pub(super) fn public_key(i: In<'_>) -> R<Answer> {
    let pk = ed25519::public_key_from_seed(&seed(i)?);
    ok(json!({ "pk_hex": hex_encode(pk.as_bytes()) }))
}

pub(super) fn sign(i: In<'_>) -> R<Answer> {
    let s = seed(i)?;
    let sig = ed25519::sign(&s, &i.hex("msg_hex")?);
    ok(json!({ "sig_hex": hex_encode(sig.as_bytes()) }))
}

pub(super) fn did_encode(i: In<'_>) -> R<Answer> {
    Ok(match PublicKey::from_slice(&i.hex("pk_hex")?) {
        Ok(pk) => Answer::ok(json!({ "did": did_from_public_key(&pk) })),
        Err(e) => crypto_err(e),
    })
}

pub(super) fn did_decode(i: In<'_>) -> R<Answer> {
    Ok(match public_key_from_did(i.str("did")?) {
        Ok(pk) => Answer::ok(json!({ "pk_hex": hex_encode(pk.as_bytes()) })),
        Err(e) => crypto_err(e),
    })
}

pub(super) fn did_decode_strict(i: In<'_>) -> R<Answer> {
    Ok(match public_key_from_did_strict(i.str("did")?) {
        Ok(pk) => Answer::ok(json!({ "pk_hex": hex_encode(pk.as_bytes()) })),
        Err(e) => crypto_err(e),
    })
}
