//! Deterministic builder for synthetic logs, checkpoints and evidence files.
//!
//! Hashes and signatures are assembled here from the member lists of the specification, not with
//! the crate under test, so a wrong member list in the crate shows up as a failure.
//! Every key is synthetic: a seed is 32 equal bytes.
#![allow(
    dead_code,
    unreachable_pub,
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use classrupted_codec::{base64url, canonicalize, parse_strict, CanonOptions, ParseOptions};
use classrupted_crypto::ed25519::{public_key_from_seed, sign};
use classrupted_crypto::{did_from_public_key, sha256, SecretSeed};
use serde_json::{json, Value as J};

/// The signer of checkpoints.
pub const RELAY: u8 = 1;
/// The key the relay rotated to.
pub const RELAY_2: u8 = 2;
/// The signer of evidence manifests.
pub const EXPORTER: u8 = 9;
/// A key nobody pinned.
pub const STRANGER: u8 = 77;

/// Text that must never show up in a report or in CLI output.
pub const SECRET_CONTENT: &str = "record-content-marker";

pub fn did(key: u8) -> String {
    did_from_public_key(&public_key_from_seed(&SecretSeed::from_bytes([key; 32])))
}

pub fn jcs(v: &J) -> String {
    let parsed = parse_strict(&v.to_string(), &ParseOptions::default()).unwrap();
    canonicalize(&parsed, &CanonOptions::default()).unwrap()
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// The signature of `v` without its `signature` member.
pub fn signature(v: &J, key: u8) -> String {
    let mut unsigned = v.clone();
    unsigned.as_object_mut().unwrap().remove("signature");
    sign(
        &SecretSeed::from_bytes([key; 32]),
        jcs(&unsigned).as_bytes(),
    )
    .to_base64url()
}

pub fn entry_hash(entry: &J) -> String {
    let mut o = serde_json::Map::new();
    for k in [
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
    ] {
        o.insert(k.into(), entry.get(k).cloned().unwrap_or(J::Null));
    }
    o.insert("v".into(), json!(1));
    hex(&sha256(jcs(&J::Object(o)).as_bytes()))
}

pub fn rehash(entry: &mut J) {
    entry["entryHash"] = json!(entry_hash(entry));
}

pub fn entry(seq: u64, prev: &str) -> J {
    let mut e = json!({
        "id": format!("entry-{seq}"),
        "seq": seq,
        "occurredAt": "2026-01-01T00:00:00.000Z",
        "recordedAt": "2026-01-01T00:00:01.000Z",
        "actorKey": "ab".repeat(32),
        "capability": "relay.config.write",
        "outcome": "allow",
        "coalescedCount": 1,
        "prevHash": prev,
    });
    if seq.is_multiple_of(2) {
        e["reason"] = json!(SECRET_CONTENT);
    }
    rehash(&mut e);
    e
}

/// A valid log with `seq` 1..=n.
pub fn log(n: u64) -> Vec<J> {
    let mut prev = "0".repeat(64);
    (1..=n)
        .map(|seq| {
            let e = entry(seq, &prev);
            prev = text(&e, "entryHash");
            e
        })
        .collect()
}

pub fn text(v: &J, key: &str) -> String {
    v[key].as_str().unwrap().to_owned()
}

/// The hash of record `seq` in a full log.
pub fn root(log: &[J], seq: u64) -> String {
    text(&log[usize::try_from(seq).unwrap() - 1], "entryHash")
}

/// A signed checkpoint over `from..=to` of a full log.
pub fn checkpoint(log: &[J], from: u64, to: u64, key: u8) -> J {
    let mut c = json!({
        "schema": "classrup.security.audit_anchor/v1",
        "id": format!("checkpoint-{to}"),
        "seqFrom": from,
        "seqTo": to,
        "rootHash": root(log, to),
        "publishedAt": format!("2026-01-{:02}T00:00:00.000Z", to.min(28)),
        "signerDid": did(key),
    });
    if from > 1 {
        c["prevAnchorHash"] = json!(root(log, from - 1));
    }
    resign(&mut c, key);
    c
}

pub fn resign(statement: &mut J, key: u8) {
    statement["signature"] = json!(signature(statement, key));
}

/// Changes a checkpoint and signs it again.
pub fn edited(mut c: J, key: u8, edit: impl FnOnce(&mut J)) -> J {
    edit(&mut c);
    resign(&mut c, key);
    c
}

pub fn entry_line(e: &J) -> J {
    json!({"kind": "entry", "entry": e})
}

pub fn redacted_line(e: &J) -> J {
    json!({"kind": "redacted", "entry": {
        "seq": e["seq"], "prevHash": e["prevHash"], "entryHash": e["entryHash"],
    }})
}

pub fn checkpoint_line(c: &J) -> J {
    json!({"kind": "checkpoint", "statement": c})
}

/// An evidence file whose manifest is kept consistent by [`Evidence::seal`].
#[derive(Clone)]
pub struct Evidence {
    pub manifest: J,
    /// Lines after the manifest.
    pub body: Vec<J>,
    pub exporter: Option<u8>,
}

impl Evidence {
    pub fn new(records: Vec<J>, checkpoints: &[J], exporter: Option<u8>) -> Self {
        let last = records
            .last()
            .map_or(0, |r| r["entry"]["seq"].as_u64().unwrap());
        let mut body: Vec<J> = checkpoints.iter().map(checkpoint_line).collect();
        body.extend(records);
        let mut e = Self {
            manifest: json!({
                "kind": "manifest",
                "schema": "classrup.security.audit_evidence/v1",
                "evidenceId": "evidence-0001",
                "createdAt": "2026-02-01T00:00:00.000Z",
                "source": "relay",
                "authorizationRef": SECRET_CONTENT,
                "chainHeadSeq": last,
            }),
            body,
            exporter,
        };
        e.seal();
        e
    }

    pub fn body_text(&self) -> String {
        self.body.iter().map(|l| jcs(l) + "\n").collect()
    }

    /// Recomputes counts, range, digest and signature, as an attacker without the key could for
    /// an unsigned file.
    pub fn seal(&mut self) {
        let of = |kind: &str| {
            self.body
                .iter()
                .filter(|l| l["kind"] == kind)
                .collect::<Vec<_>>()
        };
        let records: Vec<&J> = self
            .body
            .iter()
            .filter(|l| l["kind"] == "entry" || l["kind"] == "redacted")
            .map(|l| &l["entry"])
            .collect();
        let (entries, redacted, checkpoints) = (
            of("entry").len(),
            of("redacted").len(),
            of("checkpoint").len(),
        );
        if let (Some(first), Some(last)) = (records.first(), records.last()) {
            self.manifest["seqFrom"] = first["seq"].clone();
            self.manifest["seqTo"] = last["seq"].clone();
            self.manifest["headHash"] = last["entryHash"].clone();
        }
        self.manifest["entryCount"] = json!(entries);
        self.manifest["redactedCount"] = json!(redacted);
        self.manifest["checkpointCount"] = json!(checkpoints);
        self.reseal_digest();
    }

    /// Recomputes the digest and the signature only.
    pub fn reseal_digest(&mut self) {
        let digest = sha256(self.body_text().as_bytes());
        self.manifest["bodyDigest"] = json!(format!("sha256-{}", base64url::encode(&digest)));
        self.resign();
    }

    pub fn resign(&mut self) {
        if let Some(key) = self.exporter {
            self.manifest["exporterDid"] = json!(did(key));
            self.manifest["signature"] = json!(signature(&self.manifest, key));
        }
    }

    /// Changes the manifest and signs it again.
    pub fn with_manifest(mut self, edit: impl FnOnce(&mut J)) -> Self {
        edit(&mut self.manifest);
        self.resign();
        self
    }

    pub fn bytes(&self) -> Vec<u8> {
        (jcs(&self.manifest) + "\n" + &self.body_text()).into_bytes()
    }
}

/// The records of a log as disclosed lines.
pub fn disclosed(log: &[J]) -> Vec<J> {
    log.iter().map(entry_line).collect()
}

/// Ten records, checkpoints at 4 and 10, signed by the exporter.
pub fn standard() -> (Vec<J>, Evidence) {
    let log = log(10);
    let cps = [
        checkpoint(&log, 1, 4, RELAY),
        checkpoint(&log, 5, 10, RELAY),
    ];
    let e = Evidence::new(disclosed(&log), &cps, Some(EXPORTER));
    (log, e)
}

pub fn policy(signers: &[J], exporters: &[u8], held: &[J]) -> J {
    json!({
        "schema": "classrup.security.audit_trust/v1",
        "checkpointSigners": signers,
        "exporters": exporters.iter().map(|k| did(*k)).collect::<Vec<_>>(),
        "heldCheckpoints": held,
    })
}

pub fn pinned(key: u8) -> J {
    json!({"did": did(key)})
}
