# ClassRupted SDK

A Rust protocol SDK (`crates/`) and its JavaScript package (`wasm/`, package `classrupted-wasm`).
The package is not published: install it from this repository.

## Quickstart: send a signed batch to a relay

You need Node 22.18 or newer, Rust with the `wasm32-unknown-unknown` target, `openssl`, and
`wasm-bindgen-cli` at the version pinned in [`wasm/Cargo.toml`](wasm/Cargo.toml).

Build the package, run a local relay, then send a batch from a separate app folder (run from the repository root):

```bash
clear
corepack pnpm install
node sdk/rust/wasm/js/build.mjs

REPO="$PWD"
APP="$(mktemp -d)" && cd "$APP"
npm init -y >/dev/null
npm install "$REPO/sdk/rust/wasm/js"
cp "$REPO/sdk/rust/wasm/examples/relay-quickstart.mjs" .

export QUICKSTART_RELAY_SEED="$(openssl rand -hex 32)"
export RELAY_SECRET_AUDIT_PEPPER="$(openssl rand -hex 32)"
node relay-quickstart.mjs config > relay.json
node "$REPO/apps/relay/src/main.ts" relay.json &
RELAY_PID=$!
sleep 2
node relay-quickstart.mjs send
kill "$RELAY_PID"
cd "$REPO"
```

`send` prints a result like this, then sends the same batch once more:

Output of a successful send:

```text
{
  "ok": true,
  "value": {
    "batchId": "batch-...",
    "relayId": "dev.example",
    "replayed": false,
    "results": [{ "index": 0, "cid": "sha256-...", "status": "accepted" }]
  },
  "attempts": 1
}
sent again: ok=true replayed=true
```

The code is in [`wasm/examples/relay-quickstart.mjs`](wasm/examples/relay-quickstart.mjs). Port 8787 is the
default; set `RELAY_PORT` to change it.

## Who can send to a relay

`POST /fed/v1/inbox` is a relay-to-relay route. The relay accepts a batch only when it is signed by a peer
key listed in its config, so the signing key belongs on a server you run, not inside an app that users
install. The relay sends no CORS headers, so a web page on another origin cannot post to it. There is no
per-user submit route yet. See [`apps/relay/README.md`](../../apps/relay/README.md).

## Using the package

Build and send:

```js
import { loadNodeWasm } from 'classrupted-wasm';
import { sendRelayBatch } from 'classrupted-wasm/relay';

const sdk = await loadNodeWasm();
const built = sdk.buildRelayBatch(
  { targetUri, keyid, batchId, nowMs: Date.now(), expiresInSec: 300, envelopes },
  seed,
);
if (!built.ok) throw new Error(built.error.message);
const sent = await sendRelayBatch(targetUri, built.value, { timeoutMs: 10_000 });
```

- `envelopes` is 1 to 100 signed envelopes as JSON text: the `canonical` value of `signEnvelope`.
- `targetUri` is the relay's configured `inboxUri`, exactly. Behind a proxy you may post to another address.
- `batchId` is also the request nonce. Use a new one for every new batch.
- In a browser build, import `classrupted-wasm/web` and pass it to `createClassRuptedWasm` (see
  [`wasm/README.md`](wasm/README.md)).

### Reading the result

`sendRelayBatch` does not throw. Options and types are in [`wasm/js/relay.d.mts`](wasm/js/relay.d.mts).

- `ok: true`: `value.results` has one entry per envelope. `ok` means the relay processed the batch, not that
  it accepted everything, so check each `status`: `accepted`, `buffered`, `duplicate`, `advisory_recorded`,
  `quarantined` or `rejected` (with `code`). An entry with `retryable: true` was not settled: send the same
  batch again.
- `ok: false`: nothing was confirmed. `error.kind` is `problem` (the relay said why, in `code` and
  `problem`), `network`, `timeout`, `aborted`, `unexpected_response` or `invalid_argument`.
  `error.retryAfterMs` is set when the relay asked you to wait.

`error.resend` says what to do next:

| `resend` | Meaning |
|---|---|
| `same_batch` | Send the same batch id and envelopes. After 5 minutes, build it again so the signature is fresh. |
| `new_batch` | Put the same envelopes under a new batch id. The relay deduplicates envelopes, so nothing is applied twice. |
| `never` | Fix the input or the relay config first. |

The client repeats `same_batch` failures by itself, up to `maxAttempts` (default 3) and only for waits up to
`maxRetryDelayMs` (default 30 s). A quota refusal asks for a longer wait and is returned to you.

Public listing times such as `publishedAt` and `expiresAt` must be on the hour, or the relay rejects the
envelope with `FEDERATION_PAYLOAD_INVALID`.

## Rust

Test the core and facade crates:

```bash
clear
cd sdk/rust
cargo test -p classrupted-core -p classrupted-sdk
```

More: [architecture](docs/ARCHITECTURE.md), [compatibility](docs/COMPATIBILITY.md),
[changelog](CHANGELOG.md).
