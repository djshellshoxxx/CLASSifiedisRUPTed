//! The envelope model: a JSON object with the CR-PROTO-0003 members, parsed strictly, with the
//! content id and signed bytes derived from it.

use crate::error::{EnvelopeError, Reason, VerifyStep};
use crate::ext::validate_ext;
use crate::policy::VerifyOptions;
use alloc::string::String;
use alloc::vec::Vec;
use classrupted_codec::{
    base64url, canonicalize, canonicalize_bytes, parse_strict, parse_strict_bytes, CanonOptions,
    CodecError, Object, ParseOptions, Value,
};
use classrupted_crypto::sha256;
use classrupted_types::limits::CID_PREFIX;
use classrupted_types::{ErrorCode, Limits};

/// A signed protocol envelope (CR-PROTO-0003): the JSON object
/// `{v, type, author, createdAt, seq, prev, payload, ext?, cid, sig, ...unknown members}`.
///
/// `Envelope` is a thin typed view over a [`classrupted_codec::Object`]; it keeps unknown
/// top-level members (they are part of the content id and of the signature, CRP-ENV-010).
/// Constructing one performs **no** validation: use [`Envelope::parse_bytes`] /
/// [`Envelope::parse_text`] for untrusted input and [`crate::verify_envelope`] to establish a
/// signature.
#[derive(Clone, Debug, PartialEq)]
pub struct Envelope {
    obj: Object,
}

impl Envelope {
    /// Wraps an object without validating it.
    pub const fn from_object(obj: Object) -> Self {
        Self { obj }
    }

    /// The underlying object.
    pub const fn as_object(&self) -> &Object {
        &self.obj
    }

    /// Unwraps into the underlying object.
    pub fn into_object(self) -> Object {
        self.obj
    }

    /// A top-level member by name.
    pub fn get(&self, name: &str) -> Option<&Value> {
        self.obj.get(name)
    }

    /// `type`, if present and a string.
    pub fn envelope_type(&self) -> Option<&str> {
        self.get("type").and_then(Value::as_str)
    }

    /// `author` (a `did:key`), if present and a string.
    pub fn author(&self) -> Option<&str> {
        self.get("author").and_then(Value::as_str)
    }

    /// `createdAt`, if present and a string.
    pub fn created_at(&self) -> Option<&str> {
        self.get("createdAt").and_then(Value::as_str)
    }

    /// `cid`, if present and a string.
    pub fn cid(&self) -> Option<&str> {
        self.get("cid").and_then(Value::as_str)
    }

    /// `sig`, if present and a string.
    pub fn sig(&self) -> Option<&str> {
        self.get("sig").and_then(Value::as_str)
    }

    /// `payload`, if present (a JSON `null` payload is present).
    pub fn payload(&self) -> Option<&Value> {
        self.get("payload")
    }

    /// `ext`, if present and an object.
    pub fn ext(&self) -> Option<&Object> {
        self.get("ext").and_then(Value::as_object)
    }

    /// Strictly parses an envelope from bytes and validates `ext` (pipeline steps VS01-VS03).
    ///
    /// VS01: raw size, UTF-8, strict JSON (no duplicate keys, depth, canonical size); a leading
    /// byte-order mark is stripped under [`crate::Profile::Compat`] and rejected under
    /// [`crate::Profile::Portable`]. VS02: the top-level value is an object. VS03: `ext` is valid.
    ///
    /// The raw limit (`Limits::max_raw_bytes`) is measured in **bytes** (a BOM counts) and checked
    /// first, before the input is decoded or scanned (CRP-SER-003): an oversize input is
    /// `raw_too_large` even if it is also not UTF-8.
    pub fn parse_bytes(bytes: &[u8], options: &VerifyOptions) -> Result<Self, EnvelopeError> {
        let value = parse_strict_bytes(bytes, &parse_options(options))
            .map_err(|e| EnvelopeError::from_codec(e, VerifyStep::Vs01))?;
        Self::from_parsed(value, options)
    }

    /// Like [`Envelope::parse_bytes`] for text that is already valid UTF-8. A U+FEFF at the start
    /// of `text` is not a byte-order mark here; it is an unexpected token under both profiles.
    /// The raw limit counts UTF-16 code units here (the TypeScript string semantics, KD-04), so
    /// text with many multi-byte characters can pass this entry point and fail
    /// [`Envelope::parse_bytes`] on the same data.
    pub fn parse_text(text: &str, options: &VerifyOptions) -> Result<Self, EnvelopeError> {
        let value = parse_strict(text, &parse_options(options))
            .map_err(|e| EnvelopeError::from_codec(e, VerifyStep::Vs01))?;
        Self::from_parsed(value, options)
    }

    fn from_parsed(value: Value, options: &VerifyOptions) -> Result<Self, EnvelopeError> {
        let Value::Object(obj) = value else {
            return Err(EnvelopeError::at(
                ErrorCode::FederationEnvelopeNotCanonicalizable,
                VerifyStep::Vs02,
            )
            .with_reason(Reason::NotAnObject));
        };
        validate_ext(obj.get("ext"), &options.understood_ext, &options.limits)
            .map_err(|e| e.in_step(VerifyStep::Vs03))?;
        Ok(Self { obj })
    }

    /// The canonical (RFC 8785) JSON text of the whole envelope, within `limits`.
    ///
    /// This is the form to put on the wire: member order and whitespace are fixed, so equal
    /// envelopes serialize to equal bytes.
    ///
    /// An envelope assembled by hand is not bounded by the parser: its nesting is checked
    /// (iteratively, before anything is cloned) and anything deeper than the codec's hard bound
    /// fails with `FEDERATION_ENVELOPE_NOT_CANONICALIZABLE` / `depth_exceeded` like parsed input.
    /// Invalid `limits` (`max_depth` outside `1..=256`, `max_envelope_bytes` of 0) are reported
    /// first, as `INTERNAL`, whatever the nesting (CRP-SER-017 (1)).
    pub fn to_canonical_json(&self, limits: &Limits) -> Result<String, EnvelopeError> {
        check_limits(limits, VerifyStep::Vs01)?;
        self.obj
            .check_nesting()
            .map_err(|e| EnvelopeError::from_codec(e, VerifyStep::Vs01))?;
        canonicalize(&Value::Object(self.obj.clone()), &canon_options(limits))
            .map_err(|e| EnvelopeError::from_codec(e, VerifyStep::Vs01))
    }
}

fn parse_options(options: &VerifyOptions) -> ParseOptions {
    let mut p = ParseOptions::from_limits(&options.limits);
    p.bom = options.profile.bom_policy();
    p
}

pub(crate) fn canon_options(limits: &Limits) -> CanonOptions {
    CanonOptions {
        max_bytes: Some(limits.max_envelope_bytes),
        max_depth: limits.max_depth,
        reject_floats: false,
    }
}

/// Invalid options first (CRP-SER-017 (1)), for the entry points that take a caller-built value.
///
/// The nesting guard ([`classrupted_codec::Value::check_nesting`]) must not mask a `Limits` the
/// codec refuses (`max_depth` of 0 or above `ABSOLUTE_MAX_DEPTH`, `max_envelope_bytes` of 0):
/// that is an `INTERNAL` programming error, whatever the value looks like. The check is the
/// codec's own option validation, run on a constant: `O(1)`, no recursion, no clone of the value.
pub(crate) fn check_limits(limits: &Limits, step: VerifyStep) -> Result<(), EnvelopeError> {
    match canonicalize(&Value::Null, &canon_options(limits)) {
        Ok(_) => Ok(()),
        // The probe emits 4 bytes (`null`); a valid `max_envelope_bytes` of 1..=3 refuses that at
        // the emit stage, after the options were accepted. Only the options are being checked here.
        Err(CodecError::CanonicalTooLarge) => Ok(()),
        Err(e) => Err(EnvelopeError::from_codec(e, step)),
    }
}

/// `obj` without the named members, as a `Value`.
fn without(obj: &Object, excluded: &[&str]) -> Value {
    let members: Vec<(String, Value)> = obj
        .iter()
        .filter(|(k, _)| !excluded.contains(&k.as_str()))
        .cloned()
        .collect();
    Value::Object(Object::from_members(members).unwrap_or_default())
}

/// `JCS(E without cid and sig)`, bounded by `limits`.
///
/// `obj` may be caller-built (`cid_of`): its nesting is bounded iteratively *before* `without`
/// clones it, so a hostile depth cannot overflow the stack.
pub(crate) fn unsigned_bytes(obj: &Object, limits: &Limits) -> Result<Vec<u8>, EnvelopeError> {
    check_limits(limits, VerifyStep::Vs10)?;
    obj.check_nesting()
        .map_err(|e| EnvelopeError::from_codec(e, VerifyStep::Vs10))?;
    canonicalize_bytes(&without(obj, &["cid", "sig"]), &canon_options(limits))
        .map_err(|e| EnvelopeError::from_codec(e, VerifyStep::Vs10))
}

/// `"sha256-" || base64url(SHA-256(unsigned_bytes))`.
pub(crate) fn cid_text(unsigned: &[u8]) -> String {
    let mut out = String::from(CID_PREFIX);
    out.push_str(&base64url::encode(&sha256(unsigned)));
    out
}

pub(crate) fn cid_of_object(obj: &Object, limits: &Limits) -> Result<String, EnvelopeError> {
    unsigned_bytes(obj, limits).map(|b| cid_text(&b))
}

/// `JCS(E without sig)`, bounded by `limits`: the bytes that are signed (CRP-ENV-012).
pub(crate) fn signing_bytes_of_object(
    obj: &Object,
    limits: &Limits,
) -> Result<Vec<u8>, EnvelopeError> {
    check_limits(limits, VerifyStep::Vs11)?;
    obj.check_nesting()
        .map_err(|e| EnvelopeError::from_codec(e, VerifyStep::Vs11))?;
    canonicalize_bytes(&without(obj, &["sig"]), &canon_options(limits))
        .map_err(|e| EnvelopeError::from_codec(e, VerifyStep::Vs11))
}

/// The content id of an envelope: `"sha256-" || base64url(SHA-256(JCS(U)))` where `U` is the
/// envelope without `cid` and `sig` (CRP-ENV-011).
///
/// Fails with `FEDERATION_ENVELOPE_NOT_CANONICALIZABLE` if `JCS(U)` exceeds
/// `limits.max_envelope_bytes` or `limits.max_depth`, or contains a non-finite number.
///
/// ```
/// use classrupted_codec::{Object, Value};
/// use classrupted_core::{cid_of, Envelope};
/// use classrupted_types::Limits;
///
/// let mut o = Object::new();
/// o.insert("v".into(), Value::Number(1.0));
/// let cid = cid_of(&Envelope::from_object(o), &Limits::PROTOCOL_DEFAULT).unwrap();
/// assert!(cid.starts_with("sha256-") && cid.len() == 50);
/// ```
pub fn cid_of(envelope: &Envelope, limits: &Limits) -> Result<String, EnvelopeError> {
    cid_of_object(envelope.as_object(), limits)
}

/// The signed bytes `M = JCS(E without sig)` (the `cid` member is included, CRP-ENV-012),
/// bounded by `limits`.
pub fn signing_bytes(envelope: &Envelope, limits: &Limits) -> Result<Vec<u8>, EnvelopeError> {
    signing_bytes_of_object(envelope.as_object(), limits)
}
