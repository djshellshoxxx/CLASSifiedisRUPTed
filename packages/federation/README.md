# Signed alpha statement primitive

`signEnvelope` and `verifyEnvelope` implement root-key Ed25519 signatures with
W3C did:key public-key binding, strict JSON/JCS input validation and bounded
canonicalization. CID is `sha256-` plus lowercase hex SHA-256 of the canonical
envelope excluding `cid` and `sig`; the signature covers canonical envelope
including CID but excluding `sig`. Input is detached before asynchronous crypto;
verified output is recursively frozen.

The verifier checks exact envelope fields, supported v1 type syntax, canonical
DID/base64url/timestamp representations, sequence/previous-CID syntax, content
hash, signature and optional author/type/freshness constraints. Future timestamps
beyond five minutes are rejected. JSON limits: 1 MiB, depth 32, 50,000 nodes.

A valid signature is **not** domain authority or replay admission. Every receiver
must validate its exact payload schema, author role, owner/subject binding,
expiry, revision, previous commitment and conflicting evidence before mutation.
This primitive does not implement delegated devices, key revocation, transport,
global author-stream gap buffering or tombstone retention. The current alpha
listing exchange uses per-subject publication chains; full CTR-FED-001 FED-3
per-author sequencing remains incomplete. Unknown semantic extension fields
cannot grant privileges.

## Protocol & HTTP Signatures (F11.S01.M03)

`parseStrict`, `cidOf`, `signProtocolEnvelope`, `verifyProtocolEnvelope`,
`signRequest`, `verifyRequest`, `didKeyEncode`, and `didKeyDecode` implement
CTR-FED-001 protocol envelopes (`v: 1`, `sha256-` base64url CID, canonical RFC 8785
JCS, strict RFC 8032 Ed25519 with small-order rejection, `ext.crit` critical
extension checking, 262,144-byte / depth-32 limits, 4,096-byte `ext` limit) and
RFC 9421 / RFC 9530 HTTP message signatures with `NonceStore` replay protection.

**Privacy & `did:key` pseudonymity:** `did:key` values are pseudonymous
identifiers, not anonymous identifiers; a `did:key` links all records signed by
or attributed to that key.

