# Independent review: PRs #180 and #181

Date: 2026-12-01. Reviewer: independent worker `/root/review_pwa`.

## Decision and exact source

**No blocking findings. Approve the reviewed source for ordinary gated integration.**
This is independent source review with focused executed tests, not a submitted
GitHub review or a substitute for qualification of the eventual integrated source.

| Source | Exact identity |
| --- | --- |
| Base main | `61d2625b6b4f1766aab19b2c33ea4dca69f05a44` |
| PR #180: keyboard focus | `39013879edbc411a54a4e7eb40384674352ecb66` |
| PR #181: notification reset | `eade1906b9e3b84c13ecd5a5249623cd4ba8178c` |
| Combined #180 + #181 tree | `adb460632faaac30a7f98eec0d826fa461dffcf2` |

The combined tree was produced in an isolated detached worktree by merging the
two original heads without committing. It changes five files relative to the
base, with 125 additions and 3 deletions. The reviewer did not change product
source, either original branch, or any remote state.

## Code, functional and defensive review

### Keyboard focus

The access and workspace headings gain `tabindex="-1"`: programmatic focus is
possible without adding sequential Tab stops. `connect()` focuses the workspace
heading after exposing the section. `lockSession()` focuses the access heading
after clearing private views and before awaiting storage shutdown. The heading
remains available while the existing action wrapper disables buttons. Failed
unlock preserves the existing focused error alert. Manual, idle, hidden-tab and
storage-invalidation locks share this session lock path.

### Confirmed preference reset

The reset control is a non-submit button. Dismissing confirmation returns before
scheduling a command. Acceptance invokes the existing
`notify.preference.reset` command with `{ confirm: true }`, matching the current
F13.S02.M04 V03 requirement. The existing domain handler restores the versioned
matrix. Refresh updates both the visible checkbox and `cycleRevision`, so a
subsequent ordinary save uses the current record revision.

The security checkbox remains checked and disabled. The local composition
registers preference set/reset/read and local inbox handlers, but not external
consent, relay mirror or external delivery commands. Restored backups exclude
external consent and destination records. Resetting stored push/email preference
flags therefore does not activate external delivery in this composition.

### Combined session lifecycle

Reset uses the existing `run()` helper, which checks view activity before queueing
and again when execution begins. The PWA supplies the session-bound action
wrapper, session-checked command/query functions and a session-specific message
callback. `runForSession` checks exact session identity after domain work and
after post-commit notification delivery. Destroy invalidates refresh generations
and clears the notification DOM. These guards cover queued reset after lock and
obsolete results/status updates. Already committed old-session work is not
represented as rolled back.

No BlindMatch gate, production activation, consent or delivery policy changes
are introduced. PR #176's separately owned proposed v2 preferences contract is
not implemented or qualified by these v1 local changes.

## Executed local verification

Runtime: Node 24.22.3; repository-pinned pnpm 10.28.0.

| Check | Observed result |
| --- | --- |
| Frozen dependency installation | Passed |
| Full workspace TypeScript check | Passed |
| Noninteractive setup | Passed |
| Production build, including strict generated-registry check | Passed |
| Focused notification/session/action/delivery/recovery suite | **55/55 tests passed across 8 files** |
| Staged and unstaged diff checks | Passed |

Focused command:

```sh
corepack pnpm exec vitest run \
  packages/notify \
  tests/integration/action-queue.test.ts \
  tests/integration/vault-session.test.ts \
  tests/integration/notification-delivery.test.ts \
  tests/integration/notification-lifecycle.test.ts \
  tests/integration/production-notification-recovery.test.ts \
  --maxWorkers=2
```

These tests ran against the exact combined tree above. No full domain-suite or
physical-device result is asserted by this independent review.

## Native browser attempt and hosted evidence boundary

The three focused product-browser cases were selected on isolated local port
4183: notification preferences/reset/persistence, keyboard create/manual
lock/failed unlock/reopen, and idle-lock focus. **All three failed before any
application assertion** because `/usr/bin/chromium` targets the absent executable
`/usr/lib/chromium/chromium` and exits 127. The local run is a failed browser
launch, not three product defects and not a browser pass. The parent separately
reported that pinned Playwright browser downloads returned HTTP 403. No retries,
browser gates, timeouts or product assertions were weakened.

Local evidence locations at review time:

- Worktree: `/workspace/scratch/c78d6e90d6f4/review-pwa`.
- Isolated configuration: `.classrup/review-playwright.config.ts`.
- Browser failure log: `.classrup/review-browser.log`.
- Browser failure output: `.classrup/review-browser-results/`.

The coordination audit identified successful source-specific hosted workflows
for the original PR heads:

| PR | Alpha | CLI |
| --- | --- | --- |
| #180 | [46414773582](https://github.com/djshellshoxxx/CLASSifiedisRUPTed/actions/runs/46414773582) | [46414773584](https://github.com/djshellshoxxx/CLASSifiedisRUPTed/actions/runs/46414773584) |
| #181 | [46415242042](https://github.com/djshellshoxxx/CLASSifiedisRUPTed/actions/runs/46415242042) | [46415242005](https://github.com/djshellshoxxx/CLASSifiedisRUPTed/actions/runs/46415242005) |

Those hosted results belong to their original tested sources. This worker did
not execute those jobs or independently re-download their checkout logs. The
coordinator must retain their exact-source qualification separately and qualify
the eventual combined/integrated tree through the applicable gates. Local
launch failures must not be relabeled as hosted passes.

Manual screen-reader speech, physical-device focus behavior and accessibility
conformance were not assessed. No server remained running after the attempt.
