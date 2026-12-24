//! RFC 9530 `Content-Digest` (CRP-SIG-040..042).

use super::trim_js;
use alloc::string::String;
use classrupted_codec::base64;
use classrupted_crypto::sha256;
use subtle::ConstantTimeEq;

/// Defensive ceiling on a `Content-Digest` header value in bytes (AUD-04).
/// Real RFC 9530 `Content-Digest` headers carrying a SHA-256 digest (and even dozens of alternate
/// algorithms) are well under 1 KiB; refusing > 16 KiB prevents CPU/DoS splitting of hostile
/// headers.
const MAX_CONTENT_DIGEST_HEADER_BYTES: usize = 16 * 1024;

/// `sha-256=:<base64(SHA-256(body))>:` with standard padded base64.
///
/// ```
/// use classrupted_core::request::compute_content_digest;
/// assert_eq!(
///     compute_content_digest(b""),
///     "sha-256=:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=:"
/// );
/// ```
pub fn compute_content_digest(body: &[u8]) -> String {
    let mut out = String::from("sha-256=:");
    out.push_str(&base64::encode(&sha256(body)));
    out.push(':');
    out
}

/// Checks a `Content-Digest` header value against `body`.
///
/// The header is split on `,`; each member is `name=value` with the name trimmed and compared
/// case-insensitively; exactly one `sha-256` member must exist, written `:<base64>:` and decoding
/// to 32 bytes equal to the body's SHA-256. Other algorithms are tolerated but must be
/// well-formed `name=value` members. Everything else is `false`.
///
/// ```
/// use classrupted_core::request::verify_content_digest;
/// let h = "sha-256=:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=:";
/// assert!(verify_content_digest(h, b""));
/// assert!(!verify_content_digest(h, b"x"));
/// ```
pub fn verify_content_digest(header: &str, body: &[u8]) -> bool {
    if header.len() > MAX_CONTENT_DIGEST_HEADER_BYTES {
        return false;
    }
    let expected = sha256(body);
    let mut matched: Option<alloc::vec::Vec<u8>> = None;
    for part in trim_js(header).split(',') {
        let Some(eq) = part.find('=') else {
            return false;
        };
        if eq == 0 {
            return false;
        }
        // JS: `.trim().toLowerCase() === "sha-256"`. ASCII case folding gives the same verdict for
        // every string: the Unicode lower-casing of any non-ASCII character contains a character
        // outside `sha-256` (checked over all scalar values by a test, U+212A KELVIN SIGN folds to
        // `k` only), so a non-ASCII name never matches under either fold. It also keeps this check
        // independent of the Unicode tables of the toolchain.
        let alg = trim_js(part.get(..eq).unwrap_or_default());
        let raw = trim_js(part.get(eq + 1..).unwrap_or_default());
        if alg.eq_ignore_ascii_case("sha-256") {
            if matched.is_some() {
                return false;
            }
            if raw.len() < 3 || !raw.starts_with(':') || !raw.ends_with(':') {
                return false;
            }
            let inner = raw.get(1..raw.len() - 1).unwrap_or_default();
            match base64::decode(inner, 32) {
                Ok(bytes) => matched = Some(bytes),
                Err(_) => return false,
            }
        }
    }
    let Some(got) = matched else {
        return false;
    };
    if got.len() != 32 {
        return false;
    }
    bool::from(got.as_slice().ct_eq(&expected))
}
