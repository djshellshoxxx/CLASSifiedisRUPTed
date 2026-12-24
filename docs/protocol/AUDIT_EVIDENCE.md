# Audit checkpoints, portable evidence and offline verification

Status: implemented as `0.x` provisional interfaces. Implements PS-126 (F16.S01.M01) requirements for audit anchors,
purge boundaries, export with anchors, and import as a separate verified segment. "Checkpoint" and "audit anchor"
(`classrup.security.audit_anchor/v1`) are the same object.

Two independent implementations must agree byte for byte on the report:

| Implementation | Location |
|---|---|
| TypeScript (producer and verifier) | `packages/security/src/authz/authorization/evidence*.ts` |
| Rust library (verifier, `no_std` + `alloc`) | `sdk/rust/crates/classrupted-audit` |
| Rust CLI | `sdk/rust/crates/classrupted-verify` (binary `cr-verify`) |

Shared vectors: `sdk/rust/crates/classrupted-audit/tests/vectors/audit-evidence-v1.json`.

## 1. Trust model

| Party | Trusted for | Not trusted for |
|---|---|---|
| Checkpoint signer (relay key) | Stating what the log contained when it signed | Not rewriting history before anyone else held a checkpoint |
| Exporter | Which records it left out, if the verifier pinned its key | Content of records it left out |
| Verifier operator | The trust policy: pinned keys and held checkpoints | |
| Evidence file | Nothing | Everything |

What each assurance level means:

| `assurance` | Meaning |
|---|---|
| `none` | Verification failed. Nothing may be relied on. |
| `self_consistent` | Hashes and links agree. **Anyone who can write the file can produce this.** |
| `signed_checkpoints` | A pinned key signed checkpoints covering the records. **An operator holding that key can still rewrite the whole history and sign it again.** |
| `externally_anchored` | The history also matches a checkpoint the verifier obtained earlier and kept. Rewriting records up to `externallyAnchoredThrough` is detected. |

A locally stored hash chain, signed or not, is never protection against an operator who can rewrite all of it.

## 2. Audit entry (unchanged v1)

`entryHash` is lower-case hex SHA-256 over the RFC 8785 JCS bytes of exactly these members, absent optional members
written as `null`, plus `"v": 1`: `actorKey, capability, coalescedCount, errorCode, id, idempotencyKeyHash, occurredAt,
outcome, prevHash, reason, recordedAt, resourceId, resourceType, seq, tenantId, v`.
The first entry (`seq` 1) has `prevHash` = 64 zeros. `seq` rises by exactly 1.

Required members: `id, seq, occurredAt, recordedAt, actorKey, capability, outcome, coalescedCount, prevHash, entryHash`.
Optional: `resourceType, resourceId, errorCode, reason, tenantId, idempotencyKeyHash`. Types: `seq` and `coalescedCount`
integers 1..2^53-1; `actorKey`, `prevHash`, `entryHash` match `^[0-9a-f]{64}$`; `outcome` is a value of `AUDIT_OUTCOMES`
(`packages/security/src/authz/authorization/types.ts`); `id, occurredAt, recordedAt, capability` are non-empty strings;
the optional members are strings. An unknown member is an error: the hash does not cover it, so it is unauthenticated.

## 3. Checkpoint statement `classrup.security.audit_anchor/v1`

`{ schema, id, seqFrom, seqTo, rootHash, prevAnchorHash?, purgeBoundary?, publishedAt, signerDid, signature }`

- `rootHash` = `entryHash` of entry `seqTo`. `prevAnchorHash` = `rootHash` of the previous checkpoint; absent if and only if `seqFrom` is 1.
- `purgeBoundary` (additive, optional): `{ seq, entryHash }` of the highest entry removed by retention before this checkpoint was signed. `seq < seqFrom` or inside the covered range; always `< seqTo`.
- `signature` = unpadded base64url Ed25519 over the JCS bytes of every other present member. A statement without `purgeBoundary` has the same signed bytes as before this field existed.
- String bounds: `id` 8..128, `publishedAt` 20..40, `signerDid` an Ed25519 `did:key`, `signature` 32..256 UTF-16 units. Integers 1..2^53-1. Unknown members are an error.

The approved module spec describes the checkpoint as a CTR-FED-001 envelope; the code signs the statement directly.
That difference belongs to OD-02 / OD-12 and is not decided here.

### Checkpoint list rules (in this order, first failure wins)

Checkpoints are processed in the order given (evidence) or by `seqTo` (stored chain). For each one:

1. `seqFrom > seqTo` → `invalid_anchor_range`.
2. First: `seqFrom` 1 with `prevAnchorHash`, or `seqFrom` > 1 without → `anchor_chain_mismatch`; `seqFrom` greater than the first record's `seq` → `anchor_prefix_missing`.
3. Later: same `seqTo` as the previous → `anchor_duplicate`; `seqFrom` ≠ previous `seqTo` + 1 → `anchor_sequence_gap`; `prevAnchorHash` ≠ previous `rootHash` → `anchor_chain_mismatch`.
4. Signer (section 5), then signature → `anchor_signature_invalid`.
5. `seqTo` above the last record's `seq` → `tail_truncated_before_anchor`. `seqTo` inside the record range, or exactly one below it (compare with the first record's `prevHash`): root differs → `anchor_root_mismatch`. Lower: no root comparison.
6. `purgeBoundary` present: `seq` ≥ `seqTo` → `purge_boundary_invalid`; if the record at `purgeBoundary.seq`, or the first record's `prevHash` when it is one below the range, is available and differs → `purge_boundary_invalid`.

## 4. Evidence container `classrup.security.audit_evidence/v1`

UTF-8 JSON Lines. Every line, the last included, ends with one LF. No CR, no blank line, no byte-order mark.
Strict JSON (duplicate members rejected). At most 65 536 bytes per line without the LF, at most 2 000 000 lines.

Line 1 is the manifest; then all `checkpoint` lines; then all record lines (`entry` or `redacted`) by rising `seq`.

```
{"kind":"manifest", "schema":"classrup.security.audit_evidence/v1", "evidenceId":…, "createdAt":…, "source":"relay"|"vault",
 "authorizationRef":…, "seqFrom":…, "seqTo":…, "chainHeadSeq":…, "headHash":…, "entryCount":…, "redactedCount":…,
 "checkpointCount":…, "bodyDigest":"sha256-<base64url>", "exporterDid":…, "signature":…}
{"kind":"checkpoint","statement":{…section 3…}}
{"kind":"entry","entry":{…section 2…}}
{"kind":"redacted","entry":{"seq":…,"prevHash":…,"entryHash":…}}
```

- `entryCount` counts disclosed records, `redactedCount` redacted ones. `headHash` is the `entryHash` of record `seqTo`. `chainHeadSeq` ≥ `seqTo` is the last `seq` of the source log at export time.
- `bodyDigest` is SHA-256 over all bytes after the first LF.
- `authorizationRef` (1..128) is an opaque reference to the decision that allowed the export; `evidenceId` 8..128; `createdAt` 20..40.
- `exporterDid` and `signature` are both present or both absent. The signature is Ed25519 over the JCS bytes of the manifest without `signature` (`kind` included).
- At least one record is required.

### Redaction and its limit

A redacted record shows only `seq`, `prevHash` and `entryHash`. Its hash cannot be recomputed, so the link *through* it is
not proven: whoever made the file could have invented everything before it. Records before a redaction are therefore bound to
a checkpoint only if a checkpoint ends between them and the redaction. Otherwise only the exporter's signature vouches for them.

Binding is computed from the last record to the first. `linked` starts false.

- If a checkpoint with this `seqTo` passed section 3, `linked` = true.
- If `linked`, the record is *bound by checkpoint*.
- After the record: `linked` stays true only if the record is disclosed (`entry`).

Records above the last checkpoint's `seqTo` are *residual*. Remaining records are *bound by exporter only* if the manifest is
signed by a pinned exporter, else *unbound*. A redacted record can itself be bound: its `entryHash` is then authentic, its content stays unknown.

A redacted record hides its content but not its existence, position or hash. Entry hashes cover a random `id`, so guessing content from a hash needs the `id` as well.

## 5. Trust policy `classrup.security.audit_trust/v1`

```
{"schema":"classrup.security.audit_trust/v1",
 "checkpointSigners":[{"did":…,"activeFrom"?:…,"retiredAt"?:…,"revoked"?:true}],
 "exporters":[did…], "heldCheckpoints":[statement…]}
```

All three lists are required and may be empty. `checkpointSigners` is the pinned key history, oldest first, no repeated `did`.
Times use `YYYY-MM-DDTHH:MM:SS[.mmm]Z` with real calendar values (no leap second). Unknown members are an error (`policy_invalid`, a usage error, not a verdict).

For each checkpoint, when `checkpointSigners` is not empty:

1. Signer not listed → `anchor_signer_untrusted`.
2. `revoked` and no byte-identical (JCS) statement in `heldCheckpoints` → `anchor_signer_revoked`.
3. If the signer has `activeFrom` or `retiredAt`, or has a different position than the previous checkpoint's signer: `publishedAt` must parse, else `anchor_time_invalid`.
4. `publishedAt` < `activeFrom` → `anchor_signer_not_active`. `publishedAt` > `retiredAt` + 7 days → `anchor_signer_retired`.
5. Signer older in the list than the previous checkpoint's signer while `publishedAt` < previous `publishedAt` → `anchor_signer_regressed`.

When it is empty, signatures are still checked and the report carries `checkpoint_signer_unpinned`.

Key rotation is judged only against this pinned history. Verifying `classrup.platform.relay_rotation/v1` statements needs
their signed byte layout, which is an open owner decision (OD-12).

`heldCheckpoints` are checkpoints obtained earlier through another channel. For each, in order:

1. Signature invalid, or (`checkpointSigners` not empty) signer not listed → `held_checkpoint_invalid`.
2. `seqTo` > `chainHeadSeq` → `rollback_detected`.
3. `seqTo` in the record range, or one below it: root differs → `history_rewritten`; else it is a match.
4. Otherwise not comparable → limitation `held_checkpoint_out_of_range`.

`externallyAnchoredThrough` is the highest matching `seqTo` whose record is not separated from it, that is the highest match itself.

## 6. Verification order

The first failure ends verification. `line` is 1-based and `seq` is given where the table says so.

| Step | Code | Position |
|---|---|---|
| 1 | `evidence_empty` (zero bytes) | none |
| 2, per line in order: framing | `line_framing_invalid` (missing final LF, CR, blank line, BOM), `line_too_long`, `line_limit_exceeded` | line |
| 2, per line: JSON | `line_json_invalid` (also invalid UTF-8) | line |
| 2, per line: version | `evidence_version_unsupported` (line 1 is an object with `kind` `manifest` and a `schema` string other than the v1 value) | line |
| 2, per line: shape | `line_shape_invalid` | line |
| 2, per line: order | `line_order_invalid` (line 1 not a manifest, later manifest, checkpoint after a record) | line |
| 3 | `body_digest_mismatch`, then `manifest_count_mismatch` (three counts, no records, `seqFrom`/`seqTo`/`headHash` against first and last record, `chainHeadSeq` < `seqTo`) | line 1 |
| 4 | `exporter_untrusted` (signed, `exporters` not empty, not listed), `manifest_signature_invalid` | line 1 |
| 5, per record | `sequence_gap` / `duplicate_or_out_of_order_seq`, `prev_hash_mismatch` (first record: only `seq` 1 is checked, against genesis), `entry_hash_mismatch` | seq of the record |
| 6 | section 3 list rules with section 5 signer rules | seq = `seqTo` of the checkpoint |
| 7 | section 5 held checkpoints | seq = `seqTo` of the held checkpoint |

For one line, the checks run in the order framing, JSON, version, shape, order, and all of them finish before the next line starts.
A line whose `kind` is unknown or missing is `line_shape_invalid`. In step 5 the `seq` check runs before the hash checks.

### Bare logs without a container

`entries` (JSON Lines or one JSON array of section 2 objects, as `exportEntries` returned before this format existed) plus an
optional JSON array of checkpoints, each a section 3 statement or a stored record (`statementId` present, `schema` absent,
`id` ignored in favour of `statementId`). Steps 5 to 7 apply, with `chainHeadSeq` = last `seq`. Parse errors are usage errors. `evidenceFormat` is
`legacy_entries` and the report carries `manifest_absent`.

## 7. Report `classrup.security.audit_report/v1`

One JCS object, no time stamp, no host data and no record content, so equal input gives equal bytes.

```
{"schema":"classrup.security.audit_report/v1","evidenceFormat":"audit_evidence/v1"|"legacy_entries",
 "verdict":"verified"|"consistent_only"|"failed","assurance":…,
 "failure":null|{"code":…,"line":int|null,"seq":int|null},
 "range":null|{"seqFrom":…,"seqTo":…},"headHash":null|…,
 "counts":null|{"disclosed":…,"redacted":…,"checkpoints":…,"boundByCheckpoint":…,"boundByExporterOnly":…,"unbound":…,"residual":…},
 "externallyAnchoredThrough":null|int,"checkpointSigners":[did… sorted, unique],"limitations":[code… sorted, unique]}
```

On failure `range`, `headHash`, `counts`, `externallyAnchoredThrough` are null and both lists are empty.

`verified` needs all of: `checkpointSigners` pinned in the policy; at least one checkpoint whose root was compared with a record in range; `unbound` = 0.
Otherwise the verdict is `consistent_only`. Assurance: `consistent_only` → `self_consistent`; `verified` → `externally_anchored` if a held checkpoint
matched a record in range, else `signed_checkpoints`.

| Limitation | When |
|---|---|
| `checkpoint_signer_unpinned` | checkpoints present, policy pins no signer |
| `exporter_unpinned` | manifest signed, policy pins no exporter |
| `held_checkpoint_out_of_range` | see section 5 |
| `history_rewrite_undetectable` | assurance is not `externally_anchored` |
| `manifest_absent` / `manifest_unsigned` | bare log / container without signature |
| `no_checkpoints` | no checkpoint supplied |
| `partial_range` | `chainHeadSeq` > `seqTo` |
| `redacted_content_unverified` | `redacted` > 0 |
| `redaction_breaks_checkpoint_binding` | `boundByExporterOnly` + `unbound` > 0 while a checkpoint is present |
| `residual_window` | `residual` > 0 |
| `starts_after_genesis` | first `seq` > 1 |

If no checkpoint is present every record is residual.

CLI exit codes: 0 `verified`, 1 `failed`, 2 usage or environment error, 3 `consistent_only`.

## 8. Vector file

`{ "format":"classrup.audit_evidence_vectors/v1", "policies":{name: policy}, "cases":[{ "name", "kind":"container"|"legacy", "evidence"?: string, "entries"?: string, "checkpoints"?: string|null, "policy": name, "expect": report }] }`

Every key in the file is synthetic: seeds are 32 equal bytes. A verifier must produce exactly `JCS(expect)`.
