//! `Signature-Input` and `Signature` header parsing, mirroring `parseSignatureInput` /
//! `parseSignatureValue` of the canonical implementation (CRP-SIG-043, CRP-SIG-044).

use super::{trim_js, utf16_len, MAX_SIGNATURE_HEADER_BYTES, MAX_SIGNATURE_INPUT_HEADER_BYTES};
use alloc::string::String;
use alloc::vec::Vec;
use classrupted_codec::base64;
use classrupted_crypto::Signature;

/// 2^53 - 1: the canonical implementation reads `created`/`expires` as JS safe integers.
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct SignatureInput {
    pub label: String,
    pub covered: Vec<String>,
    /// Everything after `label=`, verbatim (trimmed): the `@signature-params` value.
    pub params_tail: String,
    pub created: u64,
    pub expires: Option<u64>,
    pub keyid: String,
    pub nonce: String,
    pub tag: Option<String>,
}

fn is_token_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'*' | b'-')
}

fn is_param_name_char(b: u8) -> bool {
    b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'*' | b'-')
}

/// Parses a quoted string starting at `start` (which must be `"`); only `\\` and `\"` escapes.
/// Returns the unescaped value and the index just past the closing quote.
fn parse_quoted(src: &[u8], start: usize) -> Option<(String, usize)> {
    if src.get(start) != Some(&b'"') {
        return None;
    }
    let mut i = start + 1;
    let mut out: Vec<u8> = Vec::new();
    while let Some(&ch) = src.get(i) {
        match ch {
            b'\\' => {
                let esc = *src.get(i + 1)?;
                if esc != b'\\' && esc != b'"' {
                    return None;
                }
                out.push(esc);
                i += 2;
            }
            b'"' => return Some((String::from_utf8(out).ok()?, i + 1)),
            _ => {
                out.push(ch);
                i += 1;
            }
        }
    }
    None
}

pub(crate) fn parse_signature_input(header: &str) -> Option<SignatureInput> {
    let units = utf16_len(header);
    if units == 0 || units > MAX_SIGNATURE_INPUT_HEADER_BYTES {
        return None;
    }
    let trimmed = trim_js(header);
    let eq = trimmed.find('=')?;
    if eq == 0 {
        return None;
    }
    let label = trim_js(trimmed.get(..eq)?);
    if label.is_empty() || !label.bytes().all(is_token_char) {
        return None;
    }
    let tail = trim_js(trimmed.get(eq + 1..)?);
    let t = tail.as_bytes();
    if t.first() != Some(&b'(') {
        return None;
    }

    // The component list is an RFC 9421 section 4.1 / RFC 8941 section 3.1.1 `sf-inner-list`:
    // `"(" *SP [ sf-item *( 1*SP sf-item ) *SP ] ")"`. Any number of spaces may therefore follow
    // `(`, separate two items and precede `)`; the canonical TypeScript parser accepts the same
    // forms. CRP-SIG-046 words this as "single spaces" (what signers emit, CRP-SIG-045); a spec
    // editor relaxes that text to the RFC grammar (decision of the Phase-4 review, finding F4).
    // This is safe: `params_tail` is signed verbatim, so the spacing is covered by the signature.
    // Only SP separates items (a tab, a comma or no separator at all is rejected below).
    // `tests/hardening.rs` pins the accepted and the rejected forms.
    let mut pos = 1;
    let mut covered: Vec<String> = Vec::new();
    while pos < t.len() {
        while t.get(pos) == Some(&b' ') {
            pos += 1;
        }
        if t.get(pos) == Some(&b')') {
            pos += 1;
            break;
        }
        let (value, next) = parse_quoted(t, pos)?;
        if value.is_empty() {
            return None;
        }
        covered.push(value);
        pos = next;
        if t.get(pos) == Some(&b')') {
            pos += 1;
            break;
        }
        if t.get(pos) != Some(&b' ') {
            return None;
        }
    }
    if covered.is_empty() || pos == 0 || t.get(pos - 1) != Some(&b')') {
        return None;
    }

    let mut created: Option<u64> = None;
    let mut expires: Option<u64> = None;
    let mut keyid: Option<String> = None;
    let mut nonce: Option<String> = None;
    let mut alg: Option<String> = None;
    let mut tag: Option<String> = None;
    let mut seen: Vec<&[u8]> = Vec::new();

    while pos < t.len() {
        if t.get(pos) != Some(&b';') {
            return None;
        }
        pos += 1;
        let name_start = pos;
        while pos < t.len() && t.get(pos) != Some(&b'=') && t.get(pos) != Some(&b';') {
            pos += 1;
        }
        let name = t.get(name_start..pos)?;
        if name.is_empty() || !name.iter().all(|b| is_param_name_char(*b)) || seen.contains(&name) {
            return None;
        }
        seen.push(name);
        if t.get(pos) != Some(&b'=') {
            return None;
        }
        pos += 1;

        if t.get(pos) == Some(&b'"') {
            let (value, next) = parse_quoted(t, pos)?;
            pos = next;
            match name {
                b"keyid" => keyid = Some(value),
                b"nonce" => nonce = Some(value),
                b"alg" => alg = Some(value),
                b"tag" => tag = Some(value),
                _ => {}
            }
        } else {
            let num_start = pos;
            while t.get(pos).is_some_and(u8::is_ascii_digit) {
                pos += 1;
            }
            let digits = t.get(num_start..pos)?;
            if digits.is_empty() || (digits.len() > 1 && digits.first() == Some(&b'0')) {
                return None;
            }
            let mut n: u64 = 0;
            for d in digits {
                n = n.checked_mul(10)?.checked_add(u64::from(d - b'0'))?;
            }
            if n > MAX_SAFE_INTEGER {
                return None;
            }
            match name {
                b"created" => created = Some(n),
                b"expires" => expires = Some(n),
                _ => return None,
            }
        }
    }

    let keyid = keyid.filter(|k| !k.is_empty())?;
    let nonce = nonce.filter(|n| !n.is_empty())?;
    if alg.as_deref() != Some("ed25519") {
        return None;
    }
    Some(SignatureInput {
        label: String::from(label),
        covered,
        params_tail: String::from(tail),
        created: created?,
        expires,
        keyid,
        nonce,
        tag,
    })
}

/// `<label>=:<base64>:` carrying exactly 64 bytes.
pub(crate) fn parse_signature_value(header: &str, label: &str) -> Option<Signature> {
    let units = utf16_len(header);
    if units == 0 || units > MAX_SIGNATURE_HEADER_BYTES {
        return None;
    }
    let trimmed = trim_js(header);
    let mut prefix = String::from(label);
    prefix.push_str("=:");
    if !trimmed.starts_with(&prefix) || !trimmed.ends_with(':') {
        return None;
    }
    let inner = trimmed
        .get(prefix.len()..trimmed.len().saturating_sub(1))
        .unwrap_or_default();
    let bytes = base64::decode(inner, 64).ok()?;
    Signature::from_slice(&bytes).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    const GOOD: &str = "sig1=(\"@method\" \"@target-uri\" \"content-digest\");created=1793786400;expires=1793786700;keyid=\"k\";nonce=\"n\";alg=\"ed25519\";tag=\"classrup/relay-request/v1\"";

    #[test]
    fn parses_the_profile_header() {
        let p = parse_signature_input(GOOD).unwrap();
        assert_eq!(p.label, "sig1");
        assert_eq!(p.covered, ["@method", "@target-uri", "content-digest"]);
        assert_eq!((p.created, p.expires), (1_793_786_400, Some(1_793_786_700)));
        assert_eq!((p.keyid.as_str(), p.nonce.as_str()), ("k", "n"));
        assert_eq!(p.tag.as_deref(), Some("classrup/relay-request/v1"));
        assert!(p.params_tail.starts_with("(\"@method\""));
    }

    #[test]
    fn rejects_malformed_headers() {
        for bad in [
            "",
            "sig1",
            "=(\"a\");created=1;keyid=\"k\";nonce=\"n\";alg=\"ed25519\"",
            "sig1=(\"a\");created=01;keyid=\"k\";nonce=\"n\";alg=\"ed25519\"",
            "sig1=(\"a\");created=1;keyid=\"k\";nonce=\"n\";alg=\"rsa\"",
            "sig1=(\"a\");created=1;keyid=\"\";nonce=\"n\";alg=\"ed25519\"",
            "sig1=(\"a\");created=1;created=2;keyid=\"k\";nonce=\"n\";alg=\"ed25519\"",
            "sig1=(\"a\");created=\"1\";keyid=\"k\";nonce=\"n\";alg=\"ed25519\"",
            "sig1=(\"a\");created=9007199254740992;keyid=\"k\";nonce=\"n\";alg=\"ed25519\"",
            "sig1=(\"a\"\"b\");created=1;keyid=\"k\";nonce=\"n\";alg=\"ed25519\"",
            "sig1=(\"a\\x\");created=1;keyid=\"k\";nonce=\"n\";alg=\"ed25519\"",
            "sig1=();created=1;keyid=\"k\";nonce=\"n\";alg=\"ed25519\"",
            "sig1=(\"a\");keyid=7;created=1;nonce=\"n\";alg=\"ed25519\"",
        ] {
            assert!(parse_signature_input(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn signature_value_needs_label_and_64_bytes() {
        let ok = alloc::format!("sig1=:{}:", base64::encode(&[7_u8; 64]));
        assert!(parse_signature_value(&ok, "sig1").is_some());
        assert!(parse_signature_value(&ok, "sig2").is_none());
        let short = alloc::format!("sig1=:{}:", base64::encode(&[7_u8; 63]));
        assert!(parse_signature_value(&short, "sig1").is_none());
        assert!(parse_signature_value("sig1=:", "sig1").is_none());
    }
}
