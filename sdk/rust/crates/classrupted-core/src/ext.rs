//! `ext` validation (CR-PROTO-0003 section 6, CRP-ENV-030..036; pipeline step VS03).

use crate::error::EnvelopeError;
use alloc::string::String;
use alloc::vec::Vec;
use classrupted_codec::{canonicalize_bytes, CanonOptions, CodecError, Value};
use classrupted_types::{ErrorCode, FieldErrorCode, Limits};

fn invalid(path: &'static str, code: FieldErrorCode) -> EnvelopeError {
    EnvelopeError::new(ErrorCode::ValidationFailed, None).with_field(path, code)
}

/// The failure of an `ext` that cannot be canonicalized (here: nested beyond any depth limit),
/// exactly as [`validate_ext`] reports it. Lets a caller refuse a hostile `ext` before cloning it.
pub(crate) fn ext_not_canonicalizable() -> EnvelopeError {
    invalid("ext", FieldErrorCode::NotCanonicalizable)
}

/// Validates the `ext` member of an envelope (`None` = absent, which is valid).
///
/// Checks, in order, each failing with `VALIDATION_FAILED` and one `fields` entry:
/// `ext` is an object (`INVALID_TYPE`); `JCS(ext)` is producible within `limits.max_depth`
/// (`NOT_CANONICALIZABLE`) and at most `limits.max_ext_bytes` (`MAX_BYTES_EXCEEDED`); if `crit` is
/// present it is an array of 1..=`limits.max_crit_items` elements (`INVALID_CRIT_ARRAY`); then for
/// each element in order: a non-empty string not seen before (`INVALID_CRIT_MEMBER`), naming a
/// member of `ext` (`MISSING_CRIT_TARGET`), that the caller understands
/// (`UNKNOWN_CRITICAL_EXT`).
pub(crate) fn validate_ext(
    ext: Option<&Value>,
    understood: &[String],
    limits: &Limits,
) -> Result<(), EnvelopeError> {
    let Some(ext) = ext else {
        return Ok(());
    };
    let Value::Object(members) = ext else {
        return Err(invalid("ext", FieldErrorCode::InvalidType));
    };
    let options = CanonOptions {
        max_bytes: Some(limits.max_ext_bytes.max(1)),
        max_depth: limits.max_depth,
        reject_floats: false,
    };
    let bytes = canonicalize_bytes(ext, &options).map_err(|err| match err {
        CodecError::CanonicalTooLarge => invalid("ext", FieldErrorCode::MaxBytesExceeded),
        _ => invalid("ext", FieldErrorCode::NotCanonicalizable),
    })?;
    if bytes.len() > limits.max_ext_bytes {
        return Err(invalid("ext", FieldErrorCode::MaxBytesExceeded));
    }
    let Some(crit) = members.get("crit") else {
        return Ok(());
    };
    let items = match crit {
        Value::Array(items) if (1..=limits.max_crit_items).contains(&items.len()) => items,
        _ => return Err(invalid("ext.crit", FieldErrorCode::InvalidCritArray)),
    };
    let mut seen: Vec<&str> = Vec::new();
    for item in items {
        let name = match item {
            Value::String(s) if !s.is_empty() && !seen.contains(&s.as_str()) => s.as_str(),
            _ => return Err(invalid("ext.crit", FieldErrorCode::InvalidCritMember)),
        };
        seen.push(name);
        if !members.contains_key(name) {
            return Err(invalid("ext.crit", FieldErrorCode::MissingCritTarget));
        }
        if !understood.iter().any(|u| u == name) {
            return Err(invalid("ext.crit", FieldErrorCode::UnknownCriticalExt));
        }
    }
    Ok(())
}
