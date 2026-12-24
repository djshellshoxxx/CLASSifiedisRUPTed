# Engineering tools

Which command answers which question. All run from the repository root with Node >= 22.18.

## Repository, branches and ownership

| Question | Command |
|---|---|
| What does each remote branch add to `main`, and which are already contained in it? | `node tools/inventory/branches.mjs` |
| Which branches are stacked on others, and in what order can they be taken? | same; "contained in" notes and list order |
| Which independent branches touch the same files? | same; `--paths sdk/rust/,packages/security/` narrows it |
| Does my change stay inside my area? | `node tools/inventory/ownership.mjs check --owner <area> [--base origin/main]` |
| Who owns this path? | `node tools/inventory/ownership.mjs who <path>` |
| Is the ownership map consistent (overlaps, dead globs)? | `node tools/inventory/ownership.mjs validate` |
| Which of these commits were already done elsewhere? | `node tools/inventory/commit-provenance.mjs <from>..<to>` |

All three take `--json` and `--root <dir>`, only read the repository, and exit 0 (clean), 1 (findings or incomplete
analysis) or 2 (usage or git error). Fetch first: they see only the refs already in the clone. In a shallow clone
`branches.mjs` and `commit-provenance.mjs` warn and exit 1, because history beyond the cut is invisible
(`git fetch --unshallow` fixes it).

### Ownership rules

[OWNERSHIP.json](OWNERSHIP.json) lists areas with path globs, a status (`active`, `frozen`, `external`) and a contact role.

- Globs are literal paths, `*` and `?` within one segment, and a trailing `/**` for a whole tree.
- `{"glob": "...", "pending": true}` marks a path that is being created; `validate` notes it instead of failing.
- `check` compares the working tree (untracked files included) with the merge base, and reads the map from the merge
  base when it has one, so a change cannot widen its own area.
- A path outside the area, unowned, or claimed by two areas fails. Any change checked against a `frozen` area fails.
  `external` only says the owner is outside this effort.

### Provenance limits

`git patch-id --stable` ignores whitespace and line numbers, and merge commits are not compared. A hit is a lead to
read, not proof that two commits are identical; a squashed or reworked copy is not found.

## Specifications, requirements and status

| Question | Command |
|---|---|
| Are the module specs valid? Render them | `corepack pnpm spec:check`, `corepack pnpm spec:render` |
| Which requirements have a mapped test that passed? | `corepack pnpm trace [--results vitest.json] [--strict]` |
| How far is each module implemented? | `corepack pnpm run status [--results vitest.json] [--write]` |

## Interfaces, contracts and compliance

| Question | Command |
|---|---|
| Do all protocol structural gates pass? | `corepack pnpm contracts:check` |
| What does the compliance matrix say? | `corepack pnpm contracts:report` (matrix: `tools/contracts/matrix.mjs`) |
| Is a protocol primitive implemented twice? | `node tools/contracts/dup-protocol.mjs` |
| Do apps import packages only through public entry points? | `node tools/contracts/app-boundary.mjs` |
| Does the protocol-port barrel reach test-only code? | `node tools/contracts/port-barrel.mjs` |
| Are file citations in protocol and compliance docs still true? | `node tools/contracts/doc-citations.mjs` |
| Did a ratchet baseline grow? | `node tools/contracts/baseline-prune.mjs --baseline-base=<ref>` |
| Are shared test vectors pinned and used? | `node tools/contracts/vectors.mjs` |
| Is the protocol IP and dependency boundary intact? | `node protocol/tools/check-ip-boundary.mjs` |

## Dependencies, CI, secrets and local setup

| Question | Command |
|---|---|
| Do packages import only lower layers? | `corepack pnpm deps:check` |
| Is the generated feature registry current? | `corepack pnpm registry:check` |
| Which CI matrices does this change need? | `git diff --name-only <base> HEAD \| node tools/ci/plan.mjs pull_request` |
| Is there a secret in the tree, the diff or history? | `corepack pnpm run secrets:scan -- --all` (`--diff`, `--staged`, `--history`) |
| Can this machine build the project? | `corepack pnpm doctor`, `corepack pnpm run setup` |
| Do the tooling tests pass? | `corepack pnpm run test:tooling` |

Past branch consolidation decisions are recorded in [BRANCH_CONSOLIDATION.md](BRANCH_CONSOLIDATION.md).
