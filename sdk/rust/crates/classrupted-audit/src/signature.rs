//! Ed25519 over the canonical JSON of a statement, by a `did:key`.

use alloc::string::String;
use classrupted_codec::{canonicalize, CanonOptions, Object, Value};
use classrupted_crypto::ed25519::verify_strict;
use classrupted_crypto::{public_key_from_did, Signature};

/// `true` only if `signature` (unpadded base64url) is a strict Ed25519 signature of the canonical
/// form of `statement` by `did`. Every other outcome, malformed input included, is `false`.
pub(crate) fn is_valid(did: &str, statement: &Value, signature: &str) -> bool {
    let (Ok(key), Ok(signature), Ok(message)) = (
        public_key_from_did(did),
        Signature::from_base64url(signature),
        canonical(statement),
    ) else {
        return false;
    };
    verify_strict(signature.as_bytes(), message.as_bytes(), key.as_bytes()).is_ok()
}

pub(crate) fn canonical(value: &Value) -> Result<String, classrupted_codec::CodecError> {
    canonicalize(value, &CanonOptions::default())
}

/// `object` without its `signature` member.
pub(crate) fn unsigned(object: &Object) -> Value {
    let mut statement = object.clone();
    statement.remove("signature");
    Value::Object(statement)
}
