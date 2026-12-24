//! The manifest, line 1 of an evidence file (section 4).

use crate::fields::{self, Hash, ShapeError};
use crate::signature;
use crate::EVIDENCE_SCHEMA;
use alloc::string::String;
use classrupted_codec::{Object, Value};
use classrupted_crypto::sha256_base64url;
use classrupted_types::limits::{CID_PREFIX, SHA256_B64URL_LEN};

#[derive(Clone, Debug)]
pub(crate) struct Manifest {
    pub(crate) seq_from: u64,
    pub(crate) seq_to: u64,
    pub(crate) chain_head_seq: u64,
    pub(crate) head_hash: Hash,
    pub(crate) entry_count: u64,
    pub(crate) redacted_count: u64,
    pub(crate) checkpoint_count: u64,
    body_digest: String,
    pub(crate) seal: Option<Seal>,
}

/// The exporter's signature and what it covers.
#[derive(Clone, Debug)]
pub(crate) struct Seal {
    pub(crate) exporter: String,
    signature: String,
    statement: Value,
}

impl Seal {
    pub(crate) fn is_valid(&self) -> bool {
        signature::is_valid(&self.exporter, &self.statement, &self.signature)
    }
}

impl Manifest {
    pub(crate) fn read(object: &Object) -> Result<Self, ShapeError> {
        fields::only(
            object,
            &[
                "kind",
                "schema",
                "evidenceId",
                "createdAt",
                "source",
                "authorizationRef",
                "seqFrom",
                "seqTo",
                "chainHeadSeq",
                "headHash",
                "entryCount",
                "redactedCount",
                "checkpointCount",
                "bodyDigest",
                "exporterDid",
                "signature",
            ],
        )?;
        fields::literal(object, "schema", EVIDENCE_SCHEMA)?;
        fields::bounded(object, "evidenceId", 8, 128)?;
        fields::bounded(object, "createdAt", 20, 40)?;
        fields::bounded(object, "authorizationRef", 1, 128)?;
        if !["relay", "vault"].contains(&fields::text(object, "source")?) {
            return Err(ShapeError);
        }
        let exporter = fields::optional(object, "exporterDid", fields::did)?;
        let signature =
            fields::optional(object, "signature", |o, k| fields::bounded(o, k, 32, 256))?;
        let seal = match (exporter, signature) {
            (Some(exporter), Some(signature)) => Some(Seal {
                exporter: String::from(exporter),
                signature: String::from(signature),
                statement: signature::unsigned(object),
            }),
            (None, None) => None,
            _ => return Err(ShapeError),
        };
        Ok(Self {
            seq_from: fields::integer(object, "seqFrom", 1)?,
            seq_to: fields::integer(object, "seqTo", 1)?,
            chain_head_seq: fields::integer(object, "chainHeadSeq", 1)?,
            head_hash: fields::hash(object, "headHash")?,
            entry_count: fields::integer(object, "entryCount", 0)?,
            redacted_count: fields::integer(object, "redactedCount", 0)?,
            checkpoint_count: fields::integer(object, "checkpointCount", 0)?,
            body_digest: digest(object, "bodyDigest")?,
            seal,
        })
    }

    pub(crate) fn describes(&self, body: &[u8]) -> bool {
        self.body_digest == sha256_base64url(body)
    }
}

/// The base64url part of `sha256-<43 characters>`.
fn digest(object: &Object, key: &str) -> Result<String, ShapeError> {
    let encoded = fields::text(object, key)?
        .strip_prefix(CID_PREFIX)
        .filter(|d| d.len() == SHA256_B64URL_LEN)
        .ok_or(ShapeError)?;
    if encoded
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        Ok(String::from(encoded))
    } else {
        Err(ShapeError)
    }
}
