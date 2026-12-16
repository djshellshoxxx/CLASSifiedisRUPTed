//! `constants.get` and `errors.describe`: the numeric limits, string constants and error
//! catalogue entries an implementation exposes.

use super::{ok, In, R};
use crate::protocol::Answer;
use classrupted_types::limits::{
    MAX_CRIT_ITEMS, MAX_EXT_BYTES, MAX_PROTOCOL_ENVELOPE_BYTES, MAX_PROTOCOL_ENVELOPE_DEPTH,
    NONCE_TTL_SEC, RELAY_REQUEST_TAG, REQUEST_WINDOW_SEC, SECURITY_ENVELOPE_FORMAT,
    SECURITY_MAX_PAYLOAD_BYTES,
};
use classrupted_types::ErrorCode;
use serde_json::json;

/// Code answered for an error code the catalogue does not contain.
const UNKNOWN_ERROR_CODE: &str = "UNKNOWN_ERROR_CODE";

pub(super) fn get() -> R<Answer> {
    ok(json!({
        "limits": {
            "MAX_PROTOCOL_ENVELOPE_BYTES": MAX_PROTOCOL_ENVELOPE_BYTES,
            "MAX_PROTOCOL_ENVELOPE_DEPTH": MAX_PROTOCOL_ENVELOPE_DEPTH,
            "MAX_EXT_BYTES": MAX_EXT_BYTES,
            "MAX_CRIT_ITEMS": MAX_CRIT_ITEMS,
            "REQUEST_WINDOW_SEC": REQUEST_WINDOW_SEC,
            "NONCE_TTL_SEC": NONCE_TTL_SEC,
            "MAX_PAYLOAD_BYTES": SECURITY_MAX_PAYLOAD_BYTES,
        },
        "strings": {
            "RELAY_REQUEST_TAG": RELAY_REQUEST_TAG,
            "ENVELOPE_FORMAT": SECURITY_ENVELOPE_FORMAT,
        },
    }))
}

pub(super) fn describe(i: In<'_>) -> R<Answer> {
    Ok(match i.str("code")?.parse::<ErrorCode>() {
        Ok(c) => Answer::ok(json!({ "status": c.http_status(), "retryable": c.retryable() })),
        Err(_) => Answer::err(UNKNOWN_ERROR_CODE),
    })
}
