//! Audit entries (section 2) and the records of an evidence file.

use crate::fields::{self, Hash, ShapeError};
use crate::signature::canonical;
use alloc::string::String;
use classrupted_codec::{parse_strict_bytes, CodecError, Object, ParseOptions, Value};
use classrupted_crypto::sha256;
use core::fmt;

/// The members the entry hash covers, apart from the constant `v`.
const HASHED: [&str; 15] = [
    "actorKey",
    "capability",
    "coalescedCount",
    "errorCode",
    "id",
    "idempotencyKeyHash",
    "occurredAt",
    "outcome",
    "prevHash",
    "reason",
    "recordedAt",
    "resourceId",
    "resourceType",
    "seq",
    "tenantId",
];
const REQUIRED_TEXT: [&str; 4] = ["id", "occurredAt", "recordedAt", "capability"];
const OPTIONAL_TEXT: [&str; 6] = [
    "resourceType",
    "resourceId",
    "errorCode",
    "reason",
    "tenantId",
    "idempotencyKeyHash",
];
/// `AUDIT_OUTCOMES` in `packages/security/src/authz/authorization/types.ts`.
const OUTCOMES: [&str; 3] = ["allow", "deny", "error"];

/// What verification needs from a record. The content is hashed when the line is read and dropped.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Record {
    pub(crate) seq: u64,
    pub(crate) prev: Hash,
    pub(crate) hash: Hash,
    pub(crate) content: Content,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Content {
    /// The content is present; `matches` says whether it has the stated hash.
    Disclosed { matches: bool },
    /// Only `seq` and the two hashes are present.
    Redacted,
}

impl Record {
    pub(crate) fn is_disclosed(&self) -> bool {
        matches!(self.content, Content::Disclosed { .. })
    }

    pub(crate) fn from_entry(entry: &Object) -> Result<Self, ShapeError> {
        let (seq, prev, stated) = check_entry(entry)?;
        let matches = computed_hash(entry).is_ok_and(|computed| computed == stated);
        Ok(Self {
            seq,
            prev,
            hash: stated,
            content: Content::Disclosed { matches },
        })
    }

    pub(crate) fn from_redacted(entry: &Object) -> Result<Self, ShapeError> {
        fields::only(entry, &["seq", "prevHash", "entryHash"])?;
        Ok(Self {
            seq: fields::integer(entry, "seq", 1)?,
            prev: fields::hash(entry, "prevHash")?,
            hash: fields::hash(entry, "entryHash")?,
            content: Content::Redacted,
        })
    }
}

/// Checks the shape of an entry and returns its `seq`, `prevHash` and stated `entryHash`.
fn check_entry(entry: &Object) -> Result<(u64, Hash, Hash), ShapeError> {
    if !entry
        .keys()
        .all(|k| k == "entryHash" || HASHED.contains(&k))
    {
        return Err(ShapeError);
    }
    for key in REQUIRED_TEXT {
        if fields::text(entry, key)?.is_empty() {
            return Err(ShapeError);
        }
    }
    for key in OPTIONAL_TEXT {
        fields::optional(entry, key, fields::text)?;
    }
    if !OUTCOMES.contains(&fields::text(entry, "outcome")?) {
        return Err(ShapeError);
    }
    fields::hash(entry, "actorKey")?; // same form as a hash: 64 lower-case hex digits
    fields::integer(entry, "coalescedCount", 1)?;
    Ok((
        fields::integer(entry, "seq", 1)?,
        fields::hash(entry, "prevHash")?,
        fields::hash(entry, "entryHash")?,
    ))
}

fn computed_hash(entry: &Object) -> Result<Hash, CodecError> {
    let mut members = Object::new();
    for key in HASHED {
        let value = entry.get(key).cloned().unwrap_or(Value::Null);
        members.insert(String::from(key), value);
    }
    members.insert(String::from("v"), fields::number(1));
    let bytes = canonical(&Value::Object(members))?;
    Ok(Hash::new(sha256(bytes.as_bytes())))
}

/// The recomputed hash of one audit entry. See [`hash_entry`].
#[derive(Clone, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub struct EntryHash {
    /// `seq` of the entry.
    pub seq: u64,
    /// The hash of the content, 64 lower-case hex digits.
    pub computed: String,
    /// The `entryHash` the entry states.
    pub stated: String,
}

impl EntryHash {
    /// `true` if the content has the stated hash. That alone says nothing about who wrote it.
    pub fn matches(&self) -> bool {
        self.computed == self.stated
    }
}

/// Why [`hash_entry`] could not hash its input. Never carries content of the entry.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub enum EntryError {
    /// Not strict JSON.
    Json(CodecError),
    /// Not an audit entry: a member is missing, unknown, mistyped or out of range.
    Shape,
}

impl fmt::Display for EntryError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            EntryError::Json(e) => write!(f, "not strict JSON ({e})"),
            EntryError::Shape => f.write_str("not an audit entry"),
        }
    }
}

impl core::error::Error for EntryError {}

/// Recomputes the hash of one audit entry given as a JSON object.
///
/// # Errors
///
/// [`EntryError`] if `json` is not strict JSON or not an entry of section 2.
pub fn hash_entry(json: &[u8]) -> Result<EntryHash, EntryError> {
    let value = parse_strict_bytes(json, &ParseOptions::default()).map_err(EntryError::Json)?;
    let entry = value.as_object().ok_or(EntryError::Shape)?;
    let (seq, _, stated) = check_entry(entry).map_err(|ShapeError| EntryError::Shape)?;
    let computed = computed_hash(entry).map_err(EntryError::Json)?;
    Ok(EntryHash {
        seq,
        computed: computed.to_hex(),
        stated: stated.to_hex(),
    })
}
