//! Standalone example: signing and verifying a generic supply-chain shipment receipt.
//!
//! Demonstrates consuming `classrupted-sdk` from an application completely unrelated to
//! ClassRupted: Ed25519 `did:key` identity, `Profile::Portable`, strict curve-point DID
//! validation (`strict_did_keys`), RFC 8785 canonical serialization, clock-skew reporting, and
//! fail-closed tamper detection.
//!
//! Run with:
//! `cargo run -p classrupted-sdk --example generic_signed_document --all-features`
#![allow(clippy::print_stdout)]

use classrupted_sdk::codec::{Object, Value};
use classrupted_sdk::crypto::ed25519::{Ed25519Signer, Ed25519Verifier};
use classrupted_sdk::crypto::{
    did_from_public_key, public_key_from_did_strict, sha256_base64url, CryptoError, PublicKey, Rng,
    SecretSeed, Signer,
};
use classrupted_sdk::envelope::created_at::format_instant;
use classrupted_sdk::envelope::{
    sign_envelope, verify_envelope_bytes, CreatedAtCheck, CreatedAtStatus, EnvelopeDraft, Profile,
    SignOptions, VerifyOptions, VerifyStep,
};
use classrupted_sdk::types::{ErrorCode, Limits};
use std::error::Error;

/// Deterministic demo RNG.
///
/// SECURITY: NEVER use a deterministic RNG in production! Always inject your platform CSPRNG
/// (e.g. OS randomness or an HSM) into `SecretSeed::generate`.
struct DemoRng(u64);

impl Rng for DemoRng {
    fn fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), CryptoError> {
        for byte in dest {
            // SplitMix64-like deterministic step for reproducible example output only.
            self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
            let mut z = self.0;
            z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
            z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
            *byte = (z ^ (z >> 31)) as u8;
        }
        Ok(())
    }
}

fn build_receipt_payload() -> Value {
    let manifest_digest = sha256_base64url(b"lot=LOT-2026-091;sku=SENSOR-V4;units=250");
    let mut receipt = Object::new();
    receipt.insert("lotId".into(), Value::String("LOT-2026-091".into()));
    receipt.insert("sku".into(), Value::String("SENSOR-V4".into()));
    receipt.insert("facility".into(), Value::String("plant-montreal-02".into()));
    receipt.insert("units".into(), Value::Number(250.0));
    receipt.insert(
        "manifestSha256".into(),
        Value::String(format!("sha256-{manifest_digest}")),
    );
    Value::Object(receipt)
}

fn run() -> Result<(), Box<dyn Error>> {
    // 1. Provision an issuer Ed25519 key through the injected Rng trait.
    let mut rng = DemoRng(0x51a7_2026);
    let seed = SecretSeed::generate(&mut rng)?;
    let signer = Ed25519Signer::from_seed(&seed);
    let issuer_did = did_from_public_key(&signer.public_key());

    // Confirm the DID passes strict curve-point validation (prime-order, canonical, torsion-free).
    let decoded_pk = public_key_from_did_strict(&issuer_did)?;
    if decoded_pk != signer.public_key() {
        return Err("strict DID decode did not roundtrip issuer key".into());
    }

    // 2. Build and sign a supply-chain receipt using Profile::Portable + strict_did_keys.
    let issued_at_ms: i64 = 1_797_490_800_000; // 2026-12-17T07:00:00.000Z
    let created_at =
        format_instant(issued_at_ms).ok_or("timestamp out of RFC 3339 millisecond range")?;
    let draft = EnvelopeDraft::new(
        "acme.supplychain.receipt/v1",
        issuer_did.clone(),
        created_at,
        1,
        build_receipt_payload(),
    );
    let sign_opts = SignOptions::new()
        .profile(Profile::Portable)
        .strict_did_keys(true);
    let envelope = sign_envelope(&draft, &signer, None, &sign_opts)?;
    let wire_json = envelope.to_canonical_json(&Limits::PROTOCOL_DEFAULT)?;

    println!("Signed receipt:");
    println!("  issuer : {issuer_did}");
    println!("  cid    : {}", envelope.cid().unwrap_or("<none>"));
    println!("  bytes  : {} bytes (RFC 8785 JCS)", wire_json.len());

    // 3. Verify the wire bytes on a receiver 45 seconds later.
    let received_at_ms = issued_at_ms + 45_000;
    let verify_opts = VerifyOptions::new(received_at_ms)
        .profile(Profile::Portable)
        .strict_did_keys(true)
        .created_at_check(CreatedAtCheck::ReportSkew {
            max_skew_ms: 300_000,
        });
    let verified = verify_envelope_bytes(wire_json.as_bytes(), &verify_opts, &Ed25519Verifier)?;
    if verified.author != issuer_did || verified.created_at != CreatedAtStatus::WithinSkew {
        return Err("unexpected verification result".into());
    }
    println!(
        "Verified ok! (Application-level obligations not checked by signature layer: {:?})",
        verified.not_checked()
    );

    // 4. Tamper detection: modifying any payload field fails closed with FEDERATION_CID_MISMATCH.
    let tampered_payload = wire_json.replacen("\"units\":250", "\"units\":251", 1);
    let err =
        match verify_envelope_bytes(tampered_payload.as_bytes(), &verify_opts, &Ed25519Verifier) {
            Ok(_) => return Err("tampered receipt unexpectedly verified".into()),
            Err(e) => e,
        };
    if err.code() != ErrorCode::FederationCidMismatch || err.step() != Some(VerifyStep::Vs10) {
        return Err(format!("unexpected tamper error: {err}").into());
    }
    println!("Tampered payload rejected as expected: {err}");

    // 5. Strict DID validation rejects small-order author keys early at VS06.
    let small_order_did = did_from_public_key(&PublicKey::from_bytes([0u8; 32]));
    let bad_author_wire = wire_json.replacen(&issuer_did, &small_order_did, 1);
    let err_did =
        match verify_envelope_bytes(bad_author_wire.as_bytes(), &verify_opts, &Ed25519Verifier) {
            Ok(_) => return Err("small-order author DID unexpectedly verified".into()),
            Err(e) => e,
        };
    if err_did.code() != ErrorCode::FederationDidUnsupported
        || err_did.step() != Some(VerifyStep::Vs06)
    {
        return Err(format!("unexpected small-order error: {err_did}").into());
    }
    println!("Small-order author DID rejected early at VS06: {err_did}");

    Ok(())
}

fn main() -> Result<(), Box<dyn Error>> {
    run()
}

#[cfg(test)]
mod tests {
    #[test]
    fn generic_signed_document_example_runs() {
        assert!(super::run().is_ok());
    }
}
