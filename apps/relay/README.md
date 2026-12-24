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
and forward `/fed/v1/inbox` and `/api/v1/schemas` (and `/healthz`, `/readyz`, `/metrics` to your monitor only). The proxy must pass the `Signature`,
`Signature-Input` and `Content-Digest` headers and the body unchanged. Rate-limit unauthenticated clients
at the proxy, and allow request bodies up to `maxBodyBytes`.

## Configuration

Unknown keys are rejected. The file holds public keys only, no secrets.

Secrets come from the environment (for each name set the value or the `_FILE` form, not both):

- `RELAY_SECRET_AUDIT_PEPPER` / `_FILE`: required. The relay and the `suspend`, `unsuspend`, `role` and `replay`
  actions refuse to run without it.
- `RELAY_SECRET_METRICS_TOKEN` / `_FILE`: optional bearer token for `/metrics`. Without it `/metrics` answers 404.
- `RELAY_BACKUP_KEY_FILE` (exactly 32 random bytes, owner-readable only) or `RELAY_BACKUP_KEY` (64 hex characters):
  required when `backups` is configured. Keep a copy somewhere else: without it no backup can be read.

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
| `backups.directory` | Optional, off by default: where encrypted backups go (CTR-IOX-001 IOX-3). |

Changes take effect on restart. `SIGINT` or `SIGTERM` finishes in-flight requests and closes the database.

## Operator actions

```sh
node apps/relay/src/main.ts relay.json suspend <did>      # also records a moderation signal
node apps/relay/src/main.ts relay.json unsuspend <did>
node apps/relay/src/main.ts relay.json role <did> <member|moderator|operator|admin>
node apps/relay/src/main.ts relay.json replay <consumer> <eventId>   # retry a dead-lettered delivery
node apps/relay/src/main.ts relay.json backup                        # full snapshot now, verified
node apps/relay/src/main.ts relay.json drill [backupId]              # restore drill, run at least quarterly
node apps/relay/src/main.ts relay.json restore <backupId> <newFile>  # never overwrites a file
```

`role` only records the role: no relay operation checks one yet, so it grants nothing. It does not satisfy a role
that a federated statement requires (for example `relay_operator` of a named relay).

They write to the relay database, may run beside a live relay and apply to the next request. A suspended
member's statements are refused with `FORBIDDEN` / `reason: "suspended"`, except tombstones and key
revocations (CTR-CAP-001 CAP-5). Statements waiting in the gap buffer are checked again when they would be
released; those of a suspended author or a revoked key are dropped.

A listing that does not declare `federationOptIn: true` is refused with `FEDERATION_NOT_OPTED_IN`, and a location
cell finer than L2 with `reason: "location_finer_than_l2"` (CTR-FED-001 FED-1).

A tombstone whose target has not arrived is held for 180 days, at most 50 per issuer and 1000 per tenant; one more
is refused with a retryable `RATE_LIMITED` result and not stored (mod_records V17).

## Key revocation

An accepted `classrup.security.keyrevocation/v1` or `classrup.platform.relay_key_revocation/v1` refuses later
statements of that owner signed with that key. A principal revokes only its own keys, a peer relay only its
pinned keys; a peer that revoked its request key no longer authenticates. Statements already accepted stay.

## HTTP

- `200` `{ batchId, relayId, replayed, results[] }`, one result per envelope.
- Request-level failures are `application/problem+json`; nothing was ingested. Its `correlationId` is the one on the
  log lines of that request (CTR-ERR-001 ERR-2).
- `GET /healthz`: `{"status":"ok"}`, `degraded` after a failed maintenance pass, a failed backup step or an overdue
  deletion, `503` when the database cannot be read.
- `GET /readyz`: `200` when a row can be committed, every migration is recorded and the oldest undelivered event is
  younger than 60 s; otherwise `503` with the failing checks.
- `GET /metrics`: Prometheus text, only with `Authorization: Bearer <metrics token>`.
- `GET /api/v1/schemas`: JSON Schema of the named record schemas whose owning package exports a definition
  (CTR-SCH-001 SCH-1). Federated statement types have no such definition yet and are not listed.
- A time that is not on the hour is rejected with `FEDERATION_PAYLOAD_INVALID` / `reason: "time_not_on_hour"`.

## Logs

JSON lines on stdout with `module` and `correlationId`: one id per request, per maintenance pass and, for startup and
shutdown lines, per process. The relay does not rotate or delete them: keep them for the RET-AUDIT period (1 year)
and then delete them, for example with `journald`
(`MaxRetentionSec=1year`) or `logrotate`.

## Backups

With `backups.directory` set, the relay takes an online SQLite snapshot every 6 h, verifies it by restoring it,
and archives the WAL every 5 minutes (or at 64 MiB) before truncating it. Until then purged content can still be
in the WAL. Only one relay process may archive a database. Artifacts are AES-256-GCM encrypted under the operator key; each has
a manifest next to it, which together are the catalog. 8 six-hourly, 30 daily and 12 monthly snapshots are kept,
WAL segments for 7 days. Copy the directory off the host: the relay writes it locally only.

A restore replays the WAL segments after the snapshot and stops at the first gap (for example after a restart).
A snapshot holds the database as it was then, so content deleted or expired later comes back with it: start the
restored relay with the same configuration and re-deliver the peers' tombstones. A plaintext working copy exists
next to the database while a snapshot or a drill runs.


## Maintenance

Runs at start and on the timer: releases expired gaps, finishes pending deletions, prunes tombstones,
quarantine rows, batch results and nonces, removes content past `recordRetentionDays`, truncates the SQLite WAL
so purged content does not stay in it, delivers pending moderation events, drops events past the kernel's
retention, runs the daily signal retention sweep (CTR-PRV-001 PRV-8) and, hourly, removes notification channel
identifiers whose consent ended (PRV-10).

The maintenance and suspension commands are checked against the capability registry at startup and each decision
is written to the audit log in the relay database (CTR-CAP-001 CAP-1, CAP-7). Audit anchors are unsigned: the
relay has no signing key yet. `role`, `unsuspend` and `replay` are audited the same way, before the change is made;
the audit entry names a member only by the log's pseudonym.

## Not implemented yet

- **Backup ledgers (CTR-IOX-001 IOX-3).** No deletion (tombstone) ledger or outbox archive is backed up, so a
  restore does not re-apply later deletions by itself.
- **Gap fetch (CTR-FED-001 FED-3).** Missing predecessors are counted in the maintenance log but not requested.
  The specs name one catch-up pull from the relays in the author's portable document (`GET /fed/v1/outbox`,
  cursor based) but define no request encoding or signing for it, and no relay serves it yet.
- **Outbound federation and read APIs.** The relay only receives.
- **Delegated device keys** and roles that need authority or curator lists are quarantined.
- **Other signal sources.** Only suspension records a signal; no other signal source runs on the relay.
