//! Checkpoint statements (section 3).

use crate::fields::{self, Hash, ShapeError};
use crate::signature;
use crate::time::Instant;
use crate::CHECKPOINT_SCHEMA;
use alloc::string::String;
use classrupted_codec::{Object, Value};

/// A checkpoint statement of valid shape. Having one says nothing about its signature.
///
/// Holds every member of the statement and unknown members are refused, so two values are equal
/// exactly if their canonical JSON is.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Checkpoint {
    id: String,
    pub(crate) seq_from: u64,
    pub(crate) seq_to: u64,
    pub(crate) root: Hash,
    pub(crate) prev_root: Option<Hash>,
    pub(crate) purge: Option<PurgeBoundary>,
    published_at: String,
    signer: String,
    signature: String,
}

/// The highest entry removed by retention before the checkpoint was signed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct PurgeBoundary {
    pub(crate) seq: u64,
    pub(crate) hash: Hash,
}

impl Checkpoint {
    /// Reads a signed statement.
    pub(crate) fn from_statement(value: &Value) -> Result<Self, ShapeError> {
        let object = value.as_object().ok_or(ShapeError)?;
        fields::literal(object, "schema", CHECKPOINT_SCHEMA)?;
        if object.contains_key("statementId") {
            return Err(ShapeError);
        }
        Self::read(object, "id")
    }

    /// Reads a statement, or the record a producer stores for it: no `schema`, the statement's
    /// `id` in `statementId`, and a storage `id` that means nothing here.
    pub(crate) fn from_statement_or_stored(value: &Value) -> Result<Self, ShapeError> {
        let object = value.as_object().ok_or(ShapeError)?;
        if object.contains_key("statementId") && !object.contains_key("schema") {
            fields::optional(object, "id", fields::text)?;
            Self::read(object, "statementId")
        } else {
            Self::from_statement(value)
        }
    }

    fn read(object: &Object, id_key: &str) -> Result<Self, ShapeError> {
        fields::only(
            object,
            &[
                "schema",
                "id",
                "statementId",
                "seqFrom",
                "seqTo",
                "rootHash",
                "prevAnchorHash",
                "purgeBoundary",
                "publishedAt",
                "signerDid",
                "signature",
            ],
        )?;
        Ok(Self {
            id: String::from(fields::bounded(object, id_key, 8, 128)?),
            seq_from: fields::integer(object, "seqFrom", 1)?,
            seq_to: fields::integer(object, "seqTo", 1)?,
            root: fields::hash(object, "rootHash")?,
            prev_root: fields::optional(object, "prevAnchorHash", fields::hash)?,
            purge: fields::optional(object, "purgeBoundary", PurgeBoundary::read)?,
            published_at: String::from(fields::bounded(object, "publishedAt", 20, 40)?),
            signer: String::from(fields::did(object, "signerDid")?),
            signature: String::from(fields::bounded(object, "signature", 32, 256)?),
        })
    }

    /// The signed members: everything except `signature`, absent members left out.
    fn statement(&self) -> Object {
        let mut out = fields::object([
            ("schema", fields::string(CHECKPOINT_SCHEMA)),
            ("id", fields::string(&self.id)),
            ("seqFrom", fields::number(self.seq_from)),
            ("seqTo", fields::number(self.seq_to)),
            ("rootHash", Value::String(self.root.to_hex())),
            ("publishedAt", fields::string(&self.published_at)),
            ("signerDid", fields::string(&self.signer)),
        ]);
        if let Some(prev) = self.prev_root {
            out.insert(String::from("prevAnchorHash"), Value::String(prev.to_hex()));
        }
        if let Some(purge) = self.purge {
            let boundary = fields::object([
                ("seq", fields::number(purge.seq)),
                ("entryHash", Value::String(purge.hash.to_hex())),
            ]);
            out.insert(String::from("purgeBoundary"), Value::Object(boundary));
        }
        out
    }

    pub(crate) fn signature_is_valid(&self) -> bool {
        let statement = Value::Object(self.statement());
        signature::is_valid(&self.signer, &statement, &self.signature)
    }

    pub(crate) fn published(&self) -> Option<Instant> {
        Instant::parse(&self.published_at)
    }

    /// First `seq` the checkpoint covers.
    pub fn seq_from(&self) -> u64 {
        self.seq_from
    }

    /// Last `seq` the checkpoint covers; its hash is [`Checkpoint::root_hash`].
    pub fn seq_to(&self) -> u64 {
        self.seq_to
    }

    /// `entryHash` of the record at [`Checkpoint::seq_to`], 64 lower-case hex digits.
    pub fn root_hash(&self) -> String {
        self.root.to_hex()
    }

    /// The `did:key` the statement names as its signer.
    pub fn signer_did(&self) -> &str {
        &self.signer
    }
}

impl PurgeBoundary {
    fn read(object: &Object, key: &str) -> Result<Self, ShapeError> {
        let boundary = object
            .get(key)
            .and_then(Value::as_object)
            .ok_or(ShapeError)?;
        fields::only(boundary, &["seq", "entryHash"])?;
        Ok(Self {
            seq: fields::integer(boundary, "seq", 1)?,
            hash: fields::hash(boundary, "entryHash")?,
        })
    }
}
