# Relay server

Runs the federation relay inbox (`POST /fed/v1/inbox`, CTR-FED-001 FED-5 and FED-10) on SQLite.
No build step: Node 22.18 or newer runs the TypeScript directly. `node:sqlite` needs no flag (Node 22
prints an `ExperimentalWarning`).

## Run

Install, create a config and start:

```sh
corepack pnpm install
cp apps/relay/config.example.json relay.json   # replace every placeholder
export RELAY_SECRET_AUDIT_PEPPER_FILE=/path/to/audit_pepper   # owner-readable file, at least 32 random bytes
node apps/relay/src/main.ts relay.json         # or CLASSRUP_RELAY_CONFIG=relay.json
```

Test: `corepack pnpm exec vitest run apps/relay --maxWorkers=1`

## Deployment

The process speaks plain HTTP on `127.0.0.1:8787`. Put a reverse proxy that terminates TLS in front of it
and forward `/fed/v1/inbox` (and `/healthz` to your monitor only). The proxy must pass the `Signature`,
`Signature-Input` and `Content-Digest` headers and the body unchanged. Rate-limit unauthenticated clients
at the proxy, and allow request bodies up to `maxBodyBytes`.

## Configuration

Unknown keys are rejected. The file holds public keys only, no secrets.

The one secret is the audit log pepper, read from the environment as `RELAY_SECRET_AUDIT_PEPPER` or
`RELAY_SECRET_AUDIT_PEPPER_FILE` (set only one). The relay and the `suspend` action refuse to run without it.

| Key | Meaning |
|---|---|
| `inboxUri` | Public URL peers sign, ending in `/fed/v1/inbox`. https, or http on loopback. |
| `tenantScope` | This relay's tenant id. |
| `databasePath` | SQLite file; relative paths are resolved against the config file's folder. |
| `listen.host`, `listen.port` | Default `127.0.0.1`, `8787`. |
| `peers[]` | Allowlist: `keyId`, `relayId`, `requestPublicKey` and `statementKeys` (Ed25519 did:key), `quota`. |
| `blocklist` | `relayIds`, `dids`, `cids`. |
| `federationOff` | `true` refuses every peer batch. |
| `maintenanceIntervalSeconds` | Default 60. |
| `maxBodyBytes`, `maxConcurrentBatches` | Body limit and parallel uploads (default 8). |
| `recordRetentionDays` | Optional, off by default: record content is removed this long after receipt (CTR-PRV-001 PRV-6). |

Changes take effect on restart. `SIGINT` or `SIGTERM` finishes in-flight requests and closes the database.

## Operator actions

```sh
node apps/relay/src/main.ts relay.json suspend <did>      # also records a moderation signal
node apps/relay/src/main.ts relay.json unsuspend <did>
node apps/relay/src/main.ts relay.json role <did> <member|moderator|operator|admin>
```

They write to the relay database, may run beside a live relay and apply to the next request. A suspended
member's statements are refused with `FORBIDDEN` / `reason: "suspended"`, except tombstones and key
revocations (CTR-CAP-001 CAP-5). Statements waiting in the gap buffer are checked again when they would be
released; those of a suspended author or a revoked key are dropped.

A listing that does not declare `federationOptIn: true` is refused with `FEDERATION_NOT_OPTED_IN`, and a location
cell finer than L2 with `reason: "location_finer_than_l2"` (CTR-FED-001 FED-1).

## Key revocation

An accepted `classrup.security.keyrevocation/v1` or `classrup.platform.relay_key_revocation/v1` refuses later
statements of that owner signed with that key. A principal revokes only its own keys, a peer relay only its
pinned keys; a peer that revoked its request key no longer authenticates. Statements already accepted stay.

## HTTP

- `200` `{ batchId, relayId, replayed, results[] }`, one result per envelope.
- Request-level failures are `application/problem+json`; nothing was ingested.
- `GET /healthz`: `{"status":"ok"}`, `degraded` after a failed maintenance pass or an overdue deletion,
  `503` when the database cannot be read.

## Maintenance

Runs at start and on the timer: releases expired gaps, finishes pending deletions, prunes tombstones,
quarantine rows, batch results and nonces, removes content past `recordRetentionDays`, truncates the SQLite WAL
so purged content does not stay in it, delivers pending moderation events, drops events past the kernel's
retention, runs the daily signal retention sweep (CTR-PRV-001 PRV-8) and, hourly, removes notification channel
identifiers whose consent ended (PRV-10).

The maintenance and suspension commands are checked against the capability registry at startup and each decision
is written to the audit log in the relay database (CTR-CAP-001 CAP-1, CAP-7). Audit anchors are unsigned: the
relay has no signing key yet. `role` and `unsuspend` write the database directly and are not audited.

## Not implemented yet

- **Backups (CTR-IOX-001 IOX-3).** Nothing is backed up. The policy core is
  `@classrup/platform/backups`; it still needs runtime adapters: online snapshot, WAL archiving,
  encryption with an operator-supplied key, a backup catalog, retention deletion and the restore drill.
  Until then, do not copy the database file of a running relay; use SQLite's own backup tooling and
  encrypt the result.
- **Gap fetch (CTR-FED-001 FED-3).** Missing predecessors are counted in the maintenance log but not requested.
  The specs name one catch-up pull from the relays in the author's portable document (`GET /fed/v1/outbox`,
  cursor based) but define no request encoding or signing for it, and no relay serves it yet.
- **Outbound federation and read APIs.** The relay only receives.
- **Delegated device keys** and roles that need authority or curator lists are quarantined.
- **Other signal sources.** Only suspension records a signal; no other signal source runs on the relay.
