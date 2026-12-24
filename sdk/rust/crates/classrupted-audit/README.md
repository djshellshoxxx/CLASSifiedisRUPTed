# classrupted-audit

Offline verifier for hash-chained audit logs, their signed checkpoints and portable evidence files. `no_std` + `alloc`, no network, no clock, no global state. Implements [`docs/protocol/AUDIT_EVIDENCE.md`](../../../../docs/protocol/AUDIT_EVIDENCE.md); that document is normative, this one is a guide. The command-line tool is `classrupted-verify`.

Status: `0.x`, provisional. Not published.

```rust
use classrupted_audit::{verify_evidence, PolicyError, TrustPolicy, Verdict};

fn accept(evidence: &[u8]) -> Result<bool, PolicyError> {
    let policy = TrustPolicy::parse(br#"{
        "schema": "classrup.security.audit_trust/v1",
        "checkpointSigners": [{"did": "did:key:z6Mkon3Necd6NkkyfoGoHxid2znGc59LU3K7mubaRcFbLfLX"}],
        "exporters": [],
        "heldCheckpoints": []
    }"#)?;
    let report = verify_evidence(evidence, &policy);
    match report.verdict {
        Verdict::Verified => println!("{} {:?}", report.assurance, report.limitations),
        Verdict::ConsistentOnly => println!("nothing you pinned vouches for all records"),
        Verdict::Failed => println!("{:?}", report.failure),
    }
    Ok(report.verdict == Verdict::Verified)
}

assert_eq!(accept(b"not evidence"), Ok(false));
```

| Entry point | Use |
|---|---|
| `verify_evidence` | An evidence file in memory |
| `EvidenceVerifier` | The same file in chunks, refused at the first bad line |
| `verify_legacy` | A bare list of entries, with or without checkpoints |
| `TrustPolicy` | Pinned keys and held checkpoints |
| `Report::to_canonical_json` | The report as RFC 8785 JSON: equal input gives equal bytes |
| `inspect` | What a file claims. Verifies nothing |
| `hash_entry` | The hash of one entry |

Examples, both from the point of view of a project unrelated to ClassRupted: `examples/pin_key_and_verify.rs`, `examples/hold_checkpoint.rs`.

## Trust assumptions

The evidence file is trusted for nothing. The policy is trusted completely: whoever can change it decides the verdict. Get the keys and the held checkpoints through a channel the author of the evidence does not control.

`Verdict::Verified` is the only success, and it is worth what `Report::assurance` says:

| Assurance | You may conclude | You may not conclude |
|---|---|---|
| `self_consistent` | The hashes and links agree | Who wrote the file. Anyone can produce this |
| `signed_checkpoints` | A key you pinned signed for the records | That history was not rewritten: the holder of the key can rewrite all of it and sign again |
| `externally_anchored` | The records linked to the held checkpoint at `externally_anchored_through` were not rewritten since you obtained it | Anything about records after it |

No result shows that a recorded event happened, or that every event was recorded.

## Limits

* **Read `limitations`.** They are part of the result. `verified` with `redaction_breaks_checkpoint_binding` means that some records rest on the word of the exporter alone, also when the assurance is `externally_anchored`.
* **Times are claims.** `publishedAt` is written by the signer. Someone who stole a retired key can date a checkpoint to when it was active. Mark a compromised key `revoked`: then only checkpoints you already held count.
* **A rollback may show only as a limitation.** The length of the source log (`chainHeadSeq`) comes from the manifest. In an unsigned file, or one whose exporter you did not pin, anyone can overstate it, and a held checkpoint past the end of the file is then `held_checkpoint_out_of_range` instead of `rollback_detected`. Pin the exporter, and treat that limitation as a question to ask.
* **A missing signature is not a failure.** Pinning an exporter does not require one: whoever holds the file can take the signature off, cut the records after the last checkpoint and restate the length of the log, and the verdict stays the same. Refuse `manifest_unsigned` yourself if you expect signed files.
* **Memory.** All entry points need the whole input in memory (the body digest covers an evidence file), plus about 80 bytes per record. The entries and checkpoints of a bare log are parsed one by one; a single one may have up to 16 MiB of text, which can take about 40 times as much memory while it is parsed. Bound the size of untrusted input before handing it over; the format allows 2 000 000 lines of 65 536 bytes.
* **Time.** Linear in the size of the input, with one signature check per checkpoint and per held checkpoint.
* **Errors and reports hold no record content.** They do hold public keys, `seq` numbers, counts and one entry hash.

## Checks

Hashing, canonical JSON, `did:key` and strict Ed25519 come from `classrupted-codec` and `classrupted-crypto`; this crate adds no cryptography. Reports are compared byte for byte with the TypeScript implementation through `tests/vectors/audit-evidence-v1.json`; the test fails if the file is missing.

The `std` feature (default) changes nothing and is kept for API stability.
