//! A minimal producer for the examples: a door-access log of an office that has nothing to do
//! with ClassRupted. The verifier needs none of this.
//!
//! SECURITY: the keys are fixed bytes so that the output is reproducible. A real producer draws
//! its seed from a cryptographically secure random source and keeps it secret.
#![allow(dead_code, unreachable_pub)] // each example uses a part of it

use classrupted_audit::hash_entry;
use classrupted_codec::{base64url, canonicalize, parse_strict, CanonOptions, ParseOptions};
use classrupted_crypto::ed25519::{public_key_from_seed, sign};
use classrupted_crypto::{did_from_public_key, sha256, SecretSeed};
use serde_json::{json, Value};
use std::error::Error;

pub type Result<T> = std::result::Result<T, Box<dyn Error>>;

/// A key and its public name.
pub struct Key {
    seed: SecretSeed,
    pub did: String,
}

impl Key {
    pub fn demo(byte: u8) -> Self {
        let seed = SecretSeed::from_bytes([byte; 32]);
        let did = did_from_public_key(&public_key_from_seed(&seed));
        Self { seed, did }
    }

    /// Sets `signature` to the signature of everything else.
    fn sign(&self, statement: &mut Value) -> Result<()> {
        let signature = sign(&self.seed, canonical(statement)?.as_bytes());
        statement
            .as_object_mut()
            .ok_or("not an object")?
            .insert("signature".into(), json!(signature.to_base64url()));
        Ok(())
    }
}

fn canonical(value: &Value) -> Result<String> {
    let parsed = parse_strict(&value.to_string(), &ParseOptions::default())?;
    Ok(canonicalize(&parsed, &CanonOptions::default())?)
}

/// One entry per door, linked by hash.
pub fn door_log(doors: &[&str]) -> Result<Vec<Value>> {
    let mut log = Vec::new();
    let mut previous = "0".repeat(64);
    for (seq, door) in (1u64..).zip(doors) {
        let entry = |entry_hash: &str| {
            json!({
            "id": format!("door-event-{seq}"),
            "seq": seq,
            "occurredAt": "2026-03-01T08:00:00.000Z",
            "recordedAt": "2026-03-01T08:00:01.000Z",
            "actorKey": "0f".repeat(32),
            "capability": "door.open",
            "resourceType": "door",
            "resourceId": door,
            "outcome": "allow",
            "coalescedCount": 1,
            "prevHash": previous,
            "entryHash": entry_hash,
            })
        };
        // The hash does not cover `entryHash`, so any value will do to compute it.
        let hash = hash_entry(entry(&previous).to_string().as_bytes())?.computed;
        log.push(entry(&hash));
        previous = hash;
    }
    Ok(log)
}

/// A signed checkpoint over the whole log so far.
pub fn checkpoint(log: &[Value], key: &Key) -> Result<Value> {
    let last = log.last().ok_or("empty log")?;
    let mut statement = json!({
        "schema": "classrup.security.audit_anchor/v1",
        "id": format!("door-checkpoint-{}", last["seq"]),
        "seqFrom": 1,
        "seqTo": last["seq"],
        "rootHash": last["entryHash"],
        "publishedAt": "2026-03-01T18:00:00.000Z",
        "signerDid": key.did,
    });
    key.sign(&mut statement)?;
    Ok(statement)
}

/// An evidence file with the whole log and one checkpoint.
pub fn evidence(log: &[Value], checkpoint: &Value, exporter: &Key) -> Result<Vec<u8>> {
    let last = log.last().ok_or("empty log")?;
    let mut body = canonical(&json!({"kind": "checkpoint", "statement": checkpoint}))? + "\n";
    for entry in log {
        body += &canonical(&json!({"kind": "entry", "entry": entry}))?;
        body += "\n";
    }
    let mut manifest = json!({
        "kind": "manifest",
        "schema": "classrup.security.audit_evidence/v1",
        "evidenceId": "door-export-0001",
        "createdAt": "2026-03-02T09:00:00.000Z",
        "source": "vault",
        "authorizationRef": "facility-request-17",
        "seqFrom": 1,
        "seqTo": last["seq"],
        "chainHeadSeq": last["seq"],
        "headHash": last["entryHash"],
        "entryCount": log.len(),
        "redactedCount": 0,
        "checkpointCount": 1,
        "bodyDigest": format!("sha256-{}", base64url::encode(&sha256(body.as_bytes()))),
        "exporterDid": exporter.did,
    });
    exporter.sign(&mut manifest)?;
    Ok((canonical(&manifest)? + "\n" + &body).into_bytes())
}
