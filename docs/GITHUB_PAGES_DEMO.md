# GitHub Pages development demo

Demo entry: <https://djshellshoxxx.github.io/CLASSifiedisRUPTed/>

To look at the demo, open the link above; nothing needs installing. The rest of this guide is for people who build, preview or publish it themselves.

The landing page introduces the implemented development alpha and links to the
real app at `app/`. It includes a short walkthrough with fictional data. Its
illustrative listing is an example; visitors start with their own empty vault.
This deployment is an evaluation demo, not production release qualification.

The landing page uses the app's Circuit Drift Labs palette and official inline
mark, with a direct hub link that remains visible on narrow screens. The mark,
styles and system fonts need no external asset requests.

## What visitors can try

Create a new demonstration vault with a passphrase of at least 12 characters,
save and edit a fictional listing, download its signed public file, and lock
and reopen the vault. The current app also exposes peer-file import/search,
local barter coordination, listing history/archive recovery, coarse-area
preferences, the local inbox, and encrypted backup. Their existing alpha limits
remain in the [user guide](wiki/User-Guide.md).

Use a separate demo vault and fictional data. Vault records persist in this
browser; clearing its site data can remove them. Publication downloads a file
for explicit sharing and does not create a public online marketplace entry.
The demo does not provide account recovery, payment settlement, configured
relays, automatic delivery or a completed production privacy guarantee.

BlindMatch remains gated off. This deployment neither changes its activation
flag nor incorporates unfinished pull requests. GitHub project-site paths share
the owner's origin; the app subdirectory scopes the service worker, but is not
a separate browser-origin security boundary.

## Build and preview

You need Git, Node >=22.18.0 and the pinned pnpm 10.28.0; the [CLI setup guide](CLI_SETUP.md) shows how to install them. From the repository root:

```sh
corepack pnpm install --frozen-lockfile    # install the exact packages the project pins
corepack pnpm run setup --non-interactive  # save local settings (safe to repeat)
corepack pnpm run build:pages              # build the app and the demo landing page into dist-pages/
corepack pnpm run preview:pages            # serve it on this computer until you press Ctrl+C
```

Open `http://127.0.0.1:4187/CLASSifiedisRUPTed/` (the preview prints this address). If the preview reports that the port is already in use, stop the other program, or choose another port before starting it: `CLASSRUP_PAGES_PREVIEW_PORT=4188 corepack pnpm run preview:pages` in a macOS or Linux shell, or `$env:CLASSRUP_PAGES_PREVIEW_PORT = '4188'` first in PowerShell. If `build:pages` or `preview:pages` runs before the packages are installed, it prints `Packages are not installed` and the install command to run; a preview with no build yet says to run `corepack pnpm run build:pages`; a taken port is reported with the command above. `corepack pnpm run doctor` re-checks your setup. This preview serves the actual
project subpath, including the app at `/CLASSifiedisRUPTed/app/`, so missing
relative assets cannot hide behind a root-only preview. The preview is a local
development server, not a production hosting service. The preview test harness
sets `CLASSRUP_PAGES_PREVIEW_PORT=0` for an OS-assigned loopback port and reads
the actual URL from startup output, so multiple isolated verification runs do
not compete for port 4187. The ordinary preview and browser configuration keep
the default port 4187.

`build:pages` first runs the normal app build. The packager then creates
`dist-pages/` using explicit public asset lists:

| Source | Published location |
| --- | --- |
| `apps/demo/index.html`, `styles.css`, `icon.svg` | Demo root |
| The seven expected `dist/` app assets | `app/` |
| An empty generated `.nojekyll` | Demo root |

The packager does not recursively copy build inputs. Configurations, source
maps, backups, vaults and unexpected files are excluded. Allowlisted symlinks and
missing files fail packaging. A failed replacement normally restores the previous
complete output at `dist-pages/`. If both installation and restoration fail, the
packager reports both errors and the exact retained artifact directory under
`.classrup/pages-previous-*`. Stop other packaging/preview processes, resolve the
filesystem error, and inspect the retained artifact. If `dist-pages/` is absent,
rename the indicated complete directory back to `dist-pages/` within the same
checkout. If it already exists, preserve both directories and reconcile them
before replacing anything. If staging cleanup also fails, the error includes that
failure without hiding the recovery location. A later successful build does not
authorize deletion of the retained recovery copy. Packaging takes an exclusive
filesystem lock at `.classrup/pages-package.lock` within each checkout. A second
packager fails with `PAGES_PACKAGE_BUSY` rather than modifying the output or
its recovery directory. This does not serialize separate app builds that write
`dist/`, or preview readers. If a process was terminated abruptly, stop and
verify all packaging/build/preview processes have exited, inspect `dist-pages/`
and any `pages-previous-*` directories, and recover the complete artifact as
above before removing the empty lock directory. Never remove an active lock or
recursively delete its contents. No automatic stale-lock takeover occurs. Do not
add private material to either source directory.

The generated app HTML gains a direct-entry demo notice, a return link, a
restrictive CSP meta tag and a no-referrer policy. The source app runtime remains
unchanged. The service-worker build identity is recalculated from the final app
assets, including the notice, while preserving its fixed public-cache allowlist.
The worker and manifest remain scoped to `app/`. A newly deployed worker waits
until older app tabs close before activating, as in the existing app.

GitHub Pages does not inherit the local CLI server's HTTP headers. The meta CSP
covers supported directives; it cannot enforce the HTTP-only `frame-ancestors`
directive. The demonstration does not claim identical hosting isolation or
headers to another deployment.

## Screenshots and documentation

Capture desktop and mobile screenshots of the landing page and real app after building Pages:

```sh
corepack pnpm run build:pages
corepack pnpm run screenshots:pages
```

The PNGs are stored in `docs/assets/` and embedded in the README and wiki source. They show the initial empty-vault state and contain no user data.

The checked-in captures were added in `4e777fae` and predate the current landing
page's CDL palette and inline mark. They are historical screenshots, not visual
acceptance of the later branding changes. The capture script is optional and is
not invoked by the Pages verification workflow. Refresh the images on a host
with the pinned browser installed before using them as current visual evidence.

## Verification and publication

```sh
node --test tests/tooling/pages-demo.test.mjs tests/tooling/pages-publication-policy.test.mjs tests/tooling/pages-main-gate.test.mjs tests/tooling/pages-preview.test.mjs tests/tooling/pages-publication-recovery.test.mjs
corepack pnpm exec playwright install --with-deps chromium
corepack pnpm run test:pages
```

The packaging suite checks private-extra exclusion, unchanged public app assets,
the direct-entry notice and hosting policies, cache invalidation, failed-build
preservation, symlink rejection, and commit-specific deployment gates.

The Pages browser smoke uses the packaged output at the real project prefix in
desktop and mobile Chromium profiles. It creates a real encrypted vault,
saves/edits a fictional listing, verifies the downloaded signature and exact CAD
amount, checks that private notes are absent from the public file, locks and
reopens the persisted vault, and reloads the scoped app offline. It also checks
320-pixel layouts, missing public assets and unexpected external requests. These
checks complement the existing Alpha and CLI workflows; they do not replace
them or establish manual hardware/accessibility acceptance.

`.github/workflows/pages-demo.yml` verifies pull requests and main pushes without
uploading or deploying the public Pages artifact. Publication requires an explicit
manual dispatch on `main` with the full approved commit SHA in `commit_sha`,
matching the workflow checkout. A mismatched SHA or a different branch skips
publication. Deployment also waits for successful **Alpha verification** and **CLI setup** runs on the
exact current main commit. Both push and manually dispatched main verification
runs qualify; pull-request results and other commits do not. A failed check,
moved main, unavailable API, or 35-minute wait timeout blocks deployment.

For the initial setup, select **Settings → Pages → Build and deployment →
Source: GitHub Actions** in this repository. The workflow does not attempt to
enable Pages using an administrative token. Its publication permissions
(`pages: write`, `id-token: write`) are limited to the main-only deploy job.
Ordinary PR jobs have `contents: read` only. No custom deployment secret is
required.

After checks pass and the workflow is merged, main pushes still verify the demo
without publishing it. Obtain separate owner authorization for publication.
From Actions → Pages demo → Run workflow, select `main` and enter the full
approved current main SHA. For a documentation-only main commit, run Alpha
verification and CLI setup for that exact commit first. Confirm the deployment
job actually succeeds, record its URL and inspect the live landing page and app.
A build, verification success, skipped deploy job or queued workflow is not
proof of live publication. Dispatch is restricted by GitHub repository access;
it is not cryptographic proof of owner authorization. Preserve any existing
GitHub Pages environment approval requirements.

To update the demo, use the normal reviewed pull-request process. To roll back,
revert the relevant source change through the same checks and publish the new
verified main commit. Do not overwrite the Pages artifact with unqualified
branch output.
