# GitHub Pages development demo

Demo entry: <https://djshellshoxxx.github.io/CLASSifiedisRUPTed/>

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

Use Node >=22.18.0 and the pinned pnpm 10.28.0. From the repository root:

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm run setup --non-interactive
corepack pnpm run build:pages
corepack pnpm run preview:pages
```

Open `http://127.0.0.1:4187/CLASSifiedisRUPTed/`. This preview serves the actual
project subpath, including the app at `/CLASSifiedisRUPTed/app/`, so missing
relative assets cannot hide behind a root-only preview. The preview is a local
development server, not a production hosting service.

`build:pages` first runs the normal app build. The packager then creates
`dist-pages/` using explicit public asset lists:

| Source | Published location |
| --- | --- |
| `apps/demo/index.html`, `styles.css`, `icon.svg` | Demo root |
| The seven expected `dist/` app assets | `app/` |
| An empty generated `.nojekyll` | Demo root |

The packager does not recursively copy build inputs. Configurations, source
maps, backups, vaults and unexpected files are excluded. Allowlisted symlinks and
missing files fail packaging. A failed packaging attempt preserves the previous
complete output. Do not add private material to either source directory.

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
node --test tests/tooling/pages-demo.test.mjs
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

`.github/workflows/pages-demo.yml` verifies pull requests and main. Only a
successful main run may upload and deploy the public Pages artifact. Deployment
also waits for successful **Alpha verification** and **CLI setup** runs on the
exact current main commit. Both push and manually dispatched main verification
runs qualify; pull-request results and other commits do not. A failed check,
moved main, unavailable API, or 35-minute wait timeout blocks deployment.

For the initial setup, select **Settings → Pages → Build and deployment →
Source: GitHub Actions** in this repository. The workflow does not attempt to
enable Pages using an administrative token. Its publication permissions
(`pages: write`, `id-token: write`) are limited to the main-only deploy job.
Ordinary PR jobs have `contents: read` only. No custom deployment secret is
required.

After checks pass and the workflow is merged, the main push deploys the demo.
Confirm the deployment job's URL and inspect the live landing page and app.
Repository settings, a built artifact, or a queued workflow alone are not proof
of a live deployment. If manually publishing a documentation-only main commit,
run Alpha verification and CLI setup for that commit first, then run Pages demo.

To update the demo, use the normal reviewed pull-request process. To roll back,
revert the relevant source change through the same checks and publish the new
verified main commit. Do not overwrite the Pages artifact with unqualified
branch output.
