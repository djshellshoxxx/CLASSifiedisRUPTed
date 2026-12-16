//! base64url (unpadded, canonical-only) and padded standard base64, equivalent to
//! `primitives.ts` `encodeBase64url`/`decodeBase64url` (L54-69) and `encodeBase64`/`decodeBase64`
//! (L35-52).
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use classrupted_codec::{base64, base64url, CodecError};

const MAX: usize = 16 * 1024 * 1024;

#[test]
fn rfc4648_vectors_unpadded_url_alphabet() {
    // RFC 4648 section 10, padding stripped
    let v: [(&str, &str); 7] = [
        ("", ""),
        ("f", "Zg"),
        ("fo", "Zm8"),
        ("foo", "Zm9v"),
        ("foob", "Zm9vYg"),
        ("fooba", "Zm9vYmE"),
        ("foobar", "Zm9vYmFy"),
    ];
    for (raw, enc) in v {
        assert_eq!(base64url::encode(raw.as_bytes()), enc);
        assert_eq!(base64url::decode(enc, MAX).unwrap(), raw.as_bytes());
    }
}

#[test]
fn url_alphabet_uses_dash_and_underscore() {
    assert_eq!(base64url::encode(&[0xfb, 0xff]), "-_8");
    assert_eq!(base64url::decode("-_8", MAX).unwrap(), [0xfb, 0xff]);
    assert_eq!(base64::encode(&[0xfb, 0xff]), "+/8=");
}

#[test]
fn rejects_padding() {
    for s in ["Zg==", "Zm8=", "=", "====", "Zg=", "Zm9v="] {
        assert_eq!(
            base64url::decode(s, MAX),
            Err(CodecError::InvalidBase64Alphabet),
            "{s}"
        );
    }
}

#[test]
fn rejects_whitespace_of_every_kind() {
    for s in [
        "Zm9v ",
        " Zm9v",
        "Zm 9v",
        "Zm9v\n",
        "Zm9v\r\n",
        "\tZm9v",
        "Zm9v\u{0b}",
        "Zm9v\u{a0}",
        "Zm9v\u{85}",
    ] {
        assert_eq!(
            base64url::decode(s, MAX),
            Err(CodecError::InvalidBase64Alphabet),
            "{s:?}"
        );
    }
}

#[test]
fn rejects_standard_alphabet() {
    assert_eq!(
        base64url::decode("+/8", MAX),
        Err(CodecError::InvalidBase64Alphabet)
    );
    assert_eq!(
        base64url::decode("Zm+v", MAX),
        Err(CodecError::InvalidBase64Alphabet)
    );
    assert_eq!(
        base64url::decode("Zm/v", MAX),
        Err(CodecError::InvalidBase64Alphabet)
    );
}

#[test]
fn rejects_non_ascii_and_nul() {
    for s in ["\u{e9}", "Zm9\u{ff21}", "Zm9v\0", "Zm\0v", "\u{1f600}"] {
        assert_eq!(
            base64url::decode(s, MAX),
            Err(CodecError::InvalidBase64Alphabet),
            "{s:?}"
        );
    }
}

#[test]
fn rejects_impossible_lengths() {
    for s in ["A", "AAAAA", "Zm9vY"] {
        assert_eq!(
            base64url::decode(s, MAX),
            Err(CodecError::InvalidBase64Length),
            "{s}"
        );
    }
}

#[test]
fn rejects_non_canonical_trailing_bits() {
    // len % 4 == 2: low 4 bits of the last symbol must be zero. "Zg" is canonical, "Zh".."Zv" are not.
    assert!(base64url::decode("Zg", MAX).is_ok());
    for s in ["Zh", "Zi", "Zx", "Z_"] {
        assert_eq!(
            base64url::decode(s, MAX),
            Err(CodecError::NonCanonicalBase64),
            "{s}"
        );
    }
    // len % 4 == 3: low 2 bits of the last symbol must be zero. "Zm8" canonical, "Zm9" not.
    assert!(base64url::decode("Zm8", MAX).is_ok());
    for s in ["Zm9", "Zm-", "Zm_", "Zm7"] {
        assert_eq!(
            base64url::decode(s, MAX),
            Err(CodecError::NonCanonicalBase64),
            "{s}"
        );
    }
}

#[test]
fn empty_string_decodes_to_empty() {
    assert_eq!(base64url::decode("", MAX).unwrap(), Vec::<u8>::new());
    assert_eq!(base64url::encode(&[]), "");
}

#[test]
fn max_bytes_caps_length_before_and_size_after_decoding() {
    // 86 'A' is the canonical encoding of 64 zero bytes
    assert_eq!(
        base64url::decode(&"A".repeat(86), 64).unwrap(),
        vec![0u8; 64]
    );
    let good = base64url::encode(&[7u8; 64]);
    assert_eq!(good.len(), 86);
    assert_eq!(base64url::decode(&good, 64).unwrap(), vec![7u8; 64]);
    assert_eq!(
        base64url::decode(&good, 63),
        Err(CodecError::Base64TooLarge)
    );
    // pre-allocation length cap = ceil(maxBytes*4/3) = 86 for 64
    assert_eq!(
        base64url::decode(&"A".repeat(87), 64),
        Err(CodecError::Base64TooLarge)
    );
    assert_eq!(base64url::decode("AA", 0), Err(CodecError::Base64TooLarge));
    assert_eq!(base64url::decode("", 0).unwrap(), Vec::<u8>::new());
}

#[test]
fn huge_cap_does_not_overflow() {
    assert!(base64url::decode("Zm9v", usize::MAX).is_ok());
    assert!(base64::decode("Zm9v", usize::MAX).is_ok());
}

#[test]
fn encode_decode_roundtrip_all_small_lengths() {
    for n in 0..=300usize {
        let bytes: Vec<u8> = (0..n)
            .map(|i| (i.wrapping_mul(131) ^ (i >> 2)) as u8)
            .collect();
        let e = base64url::encode(&bytes);
        assert_eq!(e.len(), base64url::encoded_len(n));
        assert_eq!(base64url::decode(&e, MAX).unwrap(), bytes, "n={n}");
        let s = base64::encode(&bytes);
        assert_eq!(base64::decode(&s, MAX).unwrap(), bytes, "std n={n}");
    }
}

// ---- padded standard base64 (RFC 9421 Signature / Content-Digest only) ---------------------

#[test]
fn std_base64_rfc4648_vectors() {
    let v: [(&str, &str); 7] = [
        ("", ""),
        ("f", "Zg=="),
        ("fo", "Zm8="),
        ("foo", "Zm9v"),
        ("foob", "Zm9vYg=="),
        ("fooba", "Zm9vYmE="),
        ("foobar", "Zm9vYmFy"),
    ];
    for (raw, enc) in v {
        assert_eq!(base64::encode(raw.as_bytes()), enc);
        assert_eq!(base64::decode(enc, MAX).unwrap(), raw.as_bytes());
    }
}

#[test]
fn std_base64_rejects_non_canonical_forms() {
    for s in [
        "Zg", "Zm8", "Zg=", "Zg===", "=", "====", "Z===", "Zg=A", "Zh==", "Zm9=", "Zm9v ",
        "Zm9v\n", "-_8=", "Zg==Zg==",
    ] {
        assert!(base64::decode(s, MAX).is_err(), "{s:?}");
    }
    // The SHA-256 of the empty body, exactly as used in Content-Digest
    let d = base64::decode("47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=", MAX).unwrap();
    assert_eq!(d.len(), 32);
}
