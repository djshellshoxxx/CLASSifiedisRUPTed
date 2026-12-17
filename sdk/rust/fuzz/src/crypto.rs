//! Targets `did_key` and `ed25519_verify`.

use crate::reader::Reader;
use classrupted_crypto::ed25519::{
    public_key_from_seed, sign, verify_strict, Ed25519Signer, Ed25519Verifier,
};
use classrupted_crypto::{
    did_from_public_key, public_key_from_did, PublicKey, SecretSeed, Signature, Signer, Verifier,
};

/// `did_key`: `public_key_from_did(s) == Ok(pk)` implies `did_from_public_key(pk) == s` (a key has
/// exactly one DID text); every 32-byte key encodes to a `did:key:z6Mk...` that decodes back to it.
/// Never panics on any text.
pub fn did_key(data: &[u8]) {
    for s in [
        core::str::from_utf8(data).map(str::to_owned).ok(),
        Some(String::from_utf8_lossy(data).into_owned()),
    ]
    .into_iter()
    .flatten()
    {
        if let Ok(pk) = public_key_from_did(&s) {
            assert_eq!(
                did_from_public_key(&pk),
                s,
                "accepted a non-canonical did:key"
            );
            assert!(s.starts_with("did:key:z6Mk"));
        }
    }
    if let Some(head) = data.get(..32) {
        let pk = PublicKey::from_slice(head).expect("32 bytes");
        let did = did_from_public_key(&pk);
        assert!(did.starts_with("did:key:z6Mk"), "unexpected prefix {did}");
        assert!(
            (55..=57).contains(&did.len()),
            "unexpected length {}",
            did.len()
        );
        assert_eq!(public_key_from_did(&did), Ok(pk), "did:key round-trip");
    }
}

/// `ed25519_verify`.
///
/// Input: `[mode][...]`. Even mode: `pk[32] sig[64] msg...`; odd mode: `len-prefixed pk`, `len-prefixed
/// sig`, `msg...` (arbitrary lengths). Invariants: never panics; deterministic; accepted =>
/// lengths 32/64, `sig[63] <= 0x10`, the typed `Verifier` agrees, and the signature does not verify
/// for a different message, with a flipped `R`, or with a flipped `S` (no malleability). A seed taken
/// from the input always signs a message that verifies (sign/verify agreement).
pub fn ed25519_verify(data: &[u8]) {
    let mut r = Reader::new(data);
    let mode = r.u8();
    let seed_bytes: [u8; 32] = r.array();
    if mode & 1 == 0 {
        let pk: [u8; 32] = r.array();
        let sig: [u8; 64] = r.array();
        let msg = r.rest();
        check_verify(&sig, msg, &pk);
        roundtrip(seed_bytes, msg);
    } else {
        let pk = r.bytes();
        let sig = r.bytes();
        let msg = r.rest();
        check_verify(sig, msg, pk);
        roundtrip(seed_bytes, msg);
    }
}

/// Ed25519 group order L (little-endian), used to verify S+L malleability is rejected.
const L_LE: [u8; 32] = [
    0xed, 0xd3, 0xf5, 0x5c, 0x1a, 0x63, 0x12, 0x58, 0xd6, 0x9c, 0xf7, 0xa2, 0xde, 0xf9, 0xde, 0x14,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10,
];

/// Returns `R || (S + L)` for a 64-byte signature when `S + L < 2^256` (always true for reduced S < L).
fn malleate_add_l(sig: &[u8]) -> Option<[u8; 64]> {
    if sig.len() != 64 {
        return None;
    }
    let mut out = [0_u8; 64];
    out.copy_from_slice(sig);
    let mut carry = 0_u16;
    for i in 0..32 {
        let sum = u16::from(out[32 + i]) + u16::from(L_LE[i]) + carry;
        out[32 + i] = (sum & 0xff) as u8;
        carry = sum >> 8;
    }
    (carry == 0).then_some(out)
}

fn check_verify(sig: &[u8], msg: &[u8], pk: &[u8]) {
    let first = verify_strict(sig, msg, pk);
    assert_eq!(
        first,
        verify_strict(sig, msg, pk),
        "verification is not deterministic"
    );
    if first.is_err() {
        return;
    }
    assert_eq!(sig.len(), 64);
    assert_eq!(pk.len(), 32);
    assert!(sig[63] <= 0x10, "accepted S with high bits set");
    let typed_pk = PublicKey::from_slice(pk).expect("32 bytes");
    let typed_sig = Signature::from_slice(sig).expect("64 bytes");
    assert_eq!(Ed25519Verifier.verify(&typed_pk, msg, &typed_sig), Ok(()));
    let mut other = msg.to_vec();
    other.push(0);
    assert!(
        verify_strict(sig, &other, pk).is_err(),
        "signature verifies for a different message"
    );
    if let Some(malleated) = malleate_add_l(sig) {
        assert!(
            verify_strict(&malleated, msg, pk).is_err(),
            "malleable: S + L signature still verifies"
        );
    }
    for idx in [0_usize, 31, 32, 63] {
        let mut mutated = sig.to_vec();
        mutated[idx] ^= 1;
        assert!(
            verify_strict(&mutated, msg, pk).is_err(),
            "malleable: flipped signature byte {idx} still verifies"
        );
    }
}

fn roundtrip(seed_bytes: [u8; 32], msg: &[u8]) {
    let seed = SecretSeed::from_bytes(seed_bytes);
    let pk = public_key_from_seed(&seed);
    let signature = sign(&seed, msg);
    assert_eq!(
        verify_strict(signature.as_bytes(), msg, pk.as_bytes()),
        Ok(()),
        "own signature does not verify"
    );
    let malleated = malleate_add_l(signature.as_bytes()).expect("S < L => S + L < 2^256");
    assert!(
        verify_strict(&malleated, msg, pk.as_bytes()).is_err(),
        "malleable: S + L of own signature verified"
    );
    let signer = Ed25519Signer::from_seed(&seed);
    assert_eq!(signer.public_key(), pk);
    assert_eq!(
        signer.sign(msg),
        Ok(signature),
        "signing is not deterministic"
    );
}
