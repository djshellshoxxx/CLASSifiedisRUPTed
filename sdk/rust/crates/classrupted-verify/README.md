# classrupted-verify

`cr-verify`: verify audit evidence files and bare audit logs offline. It reads the files named on the command line and nothing else: no network, no environment variables, and it writes no file. The rules are those of `classrupted-audit`, specified in [`docs/protocol/AUDIT_EVIDENCE.md`](../../../../docs/protocol/AUDIT_EVIDENCE.md).

Status: `0.x`, provisional. Not published. Build it from `sdk/rust` with `cargo build --release --locked -p classrupted-verify`.

```text
cr-verify evidence evidence.jsonl --trust trust.json --held checkpoint-from-last-month.json
cr-verify log --entries entries.json --checkpoints checkpoints.json --trust trust.json
cr-verify inspect evidence.jsonl
cr-verify hash-entry entry.json
```

`-` reads standard input (supported for `evidence`, `log --entries`, `inspect`, and `hash-entry`; `-` may be used at most once per invocation). `--json` prints deterministic canonical JSON output across all four commands. `cr-verify --help` lists every option.

| Exit status | Meaning |
|---|---|
| 0 | Verified |
| 1 | Failed |
| 2 | Usage or environment error. There is no result |
| 3 | Consistent only: nothing you pinned vouches for all records |

Scripts must accept 0 only, and only from `evidence` and `log`. `inspect` returns 0 for any file it can read and `hash-entry` returns 0 if an entry has the hash it states; neither verifies who wrote anything.

## Trust policy

```json
{
  "schema": "classrup.security.audit_trust/v1",
  "checkpointSigners": [
    { "did": "did:key:...", "retiredAt": "2026-06-01T00:00:00Z" },
    { "did": "did:key:...", "activeFrom": "2026-06-01T00:00:00Z" }
  ],
  "exporters": ["did:key:..."],
  "heldCheckpoints": []
}
```

List the checkpoint keys oldest first. Without `--trust` nothing is trusted, and the result is never `verified`.

## Trust assumptions and limits

* Whoever can change the policy or the held checkpoints decides the result. Obtain them through a channel the author of the evidence does not control, and protect them.
* A signature shows that the holder of a key signed. It does not show that the holder kept history as it was. Fetch checkpoints regularly, keep them, and pass them with `--held`.
* The output lists what is **not** guaranteed. Read it before relying on `VERIFIED`.
* No result shows that a recorded event happened, or that every event was recorded.
* `evidence` streams input in 64 KiB chunks and fails fast on the first invalid line; valid body bytes are held until body-digest verification. `--max-bytes` caps each input (default 1 GiB) and `--max-lines` caps evidence container lines (default 2,000,000).
* The output holds public keys, `seq` numbers, counts and hashes, never the content of a record. Text that comes from a file name or an input is escaped to printable ASCII.
