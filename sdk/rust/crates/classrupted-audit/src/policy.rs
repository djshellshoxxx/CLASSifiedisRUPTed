//! The trust policy (section 5): the only input that is trusted.

use crate::checkpoint::Checkpoint;
use crate::fields::{self, ShapeError};
use crate::time::Instant;
use crate::TRUST_SCHEMA;
use alloc::string::String;
use alloc::vec::Vec;
use classrupted_codec::{parse_strict_bytes, CodecError, Object, ParseOptions, Value};
use core::fmt;

/// One pinned checkpoint key and the period it was in use.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CheckpointSigner {
    did: String,
    pub(crate) active_from: Option<Instant>,
    pub(crate) retired_at: Option<Instant>,
    pub(crate) revoked: bool,
}

impl CheckpointSigner {
    /// The pinned `did:key`.
    pub fn did(&self) -> &str {
        &self.did
    }

    fn read(value: &Value) -> Result<Self, ShapeError> {
        let object = value.as_object().ok_or(ShapeError)?;
        fields::only(object, &["did", "activeFrom", "retiredAt", "revoked"])?;
        let time = |o: &Object, k: &str| Instant::parse(fields::text(o, k)?).ok_or(ShapeError);
        let revoked = match object.get("revoked") {
            None => false,
            Some(Value::Bool(true)) => true,
            Some(_) => return Err(ShapeError),
        };
        Ok(Self {
            did: String::from(fields::did(object, "did")?),
            active_from: fields::optional(object, "activeFrom", time)?,
            retired_at: fields::optional(object, "retiredAt", time)?,
            revoked,
        })
    }
}

/// What the verifier's operator trusts: pinned keys and checkpoints obtained earlier.
///
/// The default, [`TrustPolicy::empty`], trusts nothing and can never yield
/// [`crate::Verdict::Verified`].
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TrustPolicy {
    signers: Vec<CheckpointSigner>,
    exporters: Vec<String>,
    held: Vec<Checkpoint>,
}

/// Why a trust policy was refused (`policy_invalid`). A usage error, never a verdict.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub enum PolicyError {
    /// Not strict JSON.
    Json(CodecError),
    /// Not an object with exactly the four members of the format, or another `schema`.
    Format,
    /// An entry of `checkpointSigners` is malformed.
    CheckpointSigners,
    /// The same key is listed twice in `checkpointSigners`, which must be a history.
    RepeatedCheckpointSigner,
    /// An entry of `exporters` is not an Ed25519 `did:key`.
    Exporters,
    /// A held checkpoint is not a checkpoint statement.
    HeldCheckpoints,
}

impl PolicyError {
    /// The code of every policy error.
    pub const CODE: &'static str = "policy_invalid";
}

impl fmt::Display for PolicyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let reason = match self {
            PolicyError::Json(e) => return write!(f, "{}: not strict JSON ({e})", Self::CODE),
            PolicyError::Format => "not a trust policy",
            PolicyError::CheckpointSigners => "malformed checkpointSigners",
            PolicyError::RepeatedCheckpointSigner => "repeated did in checkpointSigners",
            PolicyError::Exporters => "malformed exporters",
            PolicyError::HeldCheckpoints => "malformed held checkpoint",
        };
        write!(f, "{}: {reason}", Self::CODE)
    }
}

impl core::error::Error for PolicyError {}

impl TrustPolicy {
    /// A policy that pins no key and holds no checkpoint.
    pub fn empty() -> Self {
        Self::default()
    }

    /// Reads a `classrup.security.audit_trust/v1` document.
    ///
    /// # Errors
    ///
    /// [`PolicyError`] if `json` is not exactly such a document. An unknown member is an error: it
    /// may be a restriction this version would silently ignore.
    pub fn parse(json: &[u8]) -> Result<Self, PolicyError> {
        let value =
            parse_strict_bytes(json, &ParseOptions::default()).map_err(PolicyError::Json)?;
        let object = value.as_object().ok_or(PolicyError::Format)?;
        let list = |key: &str| {
            object
                .get(key)
                .and_then(Value::as_array)
                .ok_or(PolicyError::Format)
        };
        fields::only(
            object,
            &[
                "schema",
                "checkpointSigners",
                "exporters",
                "heldCheckpoints",
            ],
        )
        .and_then(|()| fields::literal(object, "schema", TRUST_SCHEMA))
        .map_err(|ShapeError| PolicyError::Format)?;

        let mut policy = Self::empty();
        for signer in list("checkpointSigners")? {
            let signer = CheckpointSigner::read(signer)
                .map_err(|ShapeError| PolicyError::CheckpointSigners)?;
            if policy.signer_position(&signer.did).is_some() {
                return Err(PolicyError::RepeatedCheckpointSigner);
            }
            policy.signers.push(signer);
        }
        for exporter in list("exporters")? {
            let did = fields::did_text(exporter).map_err(|ShapeError| PolicyError::Exporters)?;
            policy.exporters.push(String::from(did));
        }
        policy.held = held_checkpoints(list("heldCheckpoints")?)?;
        Ok(policy)
    }

    /// Adds checkpoints the verifier kept: one statement, or an array of them, as JSON.
    ///
    /// Obtain them through a channel the author of the evidence does not control. Their
    /// signatures are checked during verification.
    ///
    /// # Errors
    ///
    /// [`PolicyError`] if `json` is neither; the policy is then unchanged.
    pub fn hold_checkpoints(&mut self, json: &[u8]) -> Result<(), PolicyError> {
        let value =
            parse_strict_bytes(json, &ParseOptions::default()).map_err(PolicyError::Json)?;
        let added = match &value {
            Value::Array(statements) => held_checkpoints(statements)?,
            statement => held_checkpoints(core::slice::from_ref(statement))?,
        };
        self.held.extend(added);
        Ok(())
    }

    /// The pinned checkpoint keys, oldest first.
    pub fn checkpoint_signers(&self) -> &[CheckpointSigner] {
        &self.signers
    }

    /// The pinned exporter keys.
    pub fn exporters(&self) -> &[String] {
        &self.exporters
    }

    /// The checkpoints obtained earlier.
    pub fn held_checkpoints(&self) -> &[Checkpoint] {
        &self.held
    }

    pub(crate) fn signer_position(&self, did: &str) -> Option<usize> {
        self.signers.iter().position(|s| s.did == did)
    }

    pub(crate) fn pins_exporter(&self, did: &str) -> bool {
        self.exporters.iter().any(|e| e == did)
    }
}

fn held_checkpoints(statements: &[Value]) -> Result<Vec<Checkpoint>, PolicyError> {
    statements
        .iter()
        .map(|s| Checkpoint::from_statement(s).map_err(|ShapeError| PolicyError::HeldCheckpoints))
        .collect()
}
