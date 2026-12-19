//! SHA-256 (FIPS 180-4 vectors) and the base64url helper used for content identifiers.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use classrupted_crypto::{sha256, sha256_base64url, Hasher, Sha256Hasher};

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

#[test]
fn nist_short_message_vectors() {
    let v: [(&str, &str); 3] = [
        (
            "",
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
        ),
        (
            "abc",
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
        ),
        (
            "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq",
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
        ),
    ];
    for (msg, want) in v {
        assert_eq!(hex(&sha256(msg.as_bytes())), want, "{msg:?}");
    }
}

#[test]
fn one_million_a() {
    let msg = vec![b'a'; 1_000_000];
    assert_eq!(
        hex(&sha256(&msg)),
        "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0"
    );
}

#[test]
fn base64url_helper_matches_typescript() {
    // ts: security.sha256Base64url("abc") => ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0
    assert_eq!(
        sha256_base64url(b"abc"),
        "ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0"
    );
    assert_eq!(
        sha256_base64url(b"abc").len(),
        classrupted_types::limits::SHA256_B64URL_LEN
    );
    // empty-body digest used by RFC 9530 (std base64 form is 47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=)
    assert_eq!(
        sha256_base64url(b""),
        "47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU"
    );
}

#[test]
fn hasher_trait_is_object_safe_and_agrees() {
    let h: &dyn Hasher = &Sha256Hasher;
    assert_eq!(h.sha256(b"abc"), sha256(b"abc"));
    assert_eq!(Sha256Hasher.sha256(b""), sha256(b""));
}
