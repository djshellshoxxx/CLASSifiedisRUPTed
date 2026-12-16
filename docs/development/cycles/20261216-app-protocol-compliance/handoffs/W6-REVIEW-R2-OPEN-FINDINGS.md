# W6 CLI and message UX: review round 2, findings

Reviewed commit `59b4273` (branch `worktree-agent-a342b3cfd899dabcd`, base `7e55f55`); **integrated into PR #209** (merge of the branch, plus one lead fix commit). No P0/P1. The two new regressions the review found (W6r2-B1 / W6r2-SEC-1: `os.homedir()` throwing turned every CLI failure into a raw stack trace; W6r2-B2: a home folder of `/` rewrote unrelated text such as `http://`) are **FIXED on this branch** with two regression tests written first (`tests/cli/ux-output.test.mjs`, red then green; `homeFolder()` helper and a root-folder guard in `redact` in `tools/cli/classrup.mjs`). The fix itself has not had a separate independent review. Everything else below is **still open** (pin gaps, doc overclaims, one pre-existing listing-output escape gap SEC-3); no third fix round was run (workers wound down at the owner's instruction, relayed). Verified on the merged stack: typecheck, spec, deps, registry, contracts 7/7, test:cli 91/91, tooling 358/358, 25 vitest files / 688 tests green.

Source: independent three-lens review (behavior, protocol/security, test-quality) with an adversarial verifier per lens.
Severity: P0 exploitable/data loss/forgery, P1 correctness/security bug, P2 gap/regression risk, P3 nit.
Verdict is the verifier's: `confirmed` = reproduced by the verifier, `unverifiable` = verifier could not decide.

Counts (non-refuted): P2/confirmed x8, P3/confirmed x18, P3/unverifiable x1

## Author claims not confirmed

- [unverified] (behavior) 10. Mutation checks: 7 killed, 1 survivor fixed, 1 real bug fixed (MODULE_NOT_FOUND) — I did not re-run the mutations. I confirmed the code fixes exist (SYSTEM_GUIDANCE maps both ERR_MODULE_NOT_FOUND and MODULE_NOT_FOUND). Reading the tests shows gaps that mutations would not catch: the gen-registry entry-only branch (B6), the os.homedir() failure (B1) and home='/' (B2).
- [unverified] (protocol-security) 4. Path regex uses [\\/] (Windows-safe tests) — ux.test.mjs uses `[\\/]` in its Path: assertions, but the new ux-output.test.mjs debug test builds `${root}/.classrup/x` and pins a '/'-separated redaction; a path.sep='\\' simulation on Linux gives './.classrup/x', so that regex would fail on Windows (W6r2-SEC-4). Not run on real Windows.
- [unverified] (protocol-security) 10. Mutation checks: 7 killed, 1 survivor fixed, another mutant exposed a real bug — Author's mutants not re-run. My own mutants: leaking argv/env/user-agent into the debug line survived all 33 UX tests (W6r2-SEC-2); adding a stack field was killed only incidentally via path leakage; mutating dev's probe host is covered by the second port test by design.

## Open findings

### E-1 — P2 (confirmed, test-quality)

- Where: `packages/platform/scripts/gen-registry.mjs:26`
- Finding: Guard exit code is unpinned. Mutating process.exit(1) to process.exit(0) leaves every test green.
- Evidence: Scratch copy of 59b4273 (node_modules kept). Mutant Y4 (process.exit(1)->0) in gen-registry.mjs: ux-output.test.mjs 8/8 still pass, tests/tooling/feature-registry.test.mjs unchanged vs baseline (1 pre-existing git-only fail #13). package.json: build = 'gen-registry --check --strict && classrup build', so a later nonzero status masks the guard. Direct run in no-packages dir: real = guided line + exit 1; mutant = same line + exit 0. No test runs registry:check directly.
- Suggested fix: Add a test that spawns `node packages/platform/scripts/gen-registry.mjs --check --strict` in the no-packages checkout. Assert status 1, stdout empty and stderr exactly 'ClassRup: Packages are not installed. Run: corepack pnpm install --frozen-lockfile\n'.

### E-2 — P2 (confirmed, test-quality)

- Where: `tests/cli/ux-output.test.mjs:94`
- Finding: doctor's port check (checkPort) is untested. Deleting it leaves the full test:cli suite green, and doctor would still print 'port N is free'.
- Evidence: Mutant D1 (line 313 'await checkPort(config);' removed): node --test tests/cli/*.test.mjs = 89/89 pass. grep doctor in tests/.github: only tests/cli/ux*.test.mjs and cli-setup.yml (runs doctor, no port-held case). Failure table has 6 cases, none for port. doctor success text is static 'port N is free'.
- Suggested fix: Add a case to the doctor failure table (or a subprocess test) that holds a port with occupied(t), runs setup --port on it, then asserts doctor rejects with /already in use/.

### E-3 — P2 (confirmed, test-quality)

- Where: `tests/cli/ux-output.test.mjs:141`
- Finding: The CLASSRUP_DEBUG output contract is pinned only by negative regexes on root and home. JSON stdout, argv and env leaks and any-value enabling are not pinned.
- Evidence: All survive 89/89: T15 (JSON infra-failure message appends technicalDetails under CLASSRUP_DEBUG=1; probe showed JSON stdout now carries 'Technical details' text vs clean without debug), T10b (argv appended to debug line), T11 (Boolean(process.env.CLASSRUP_DEBUG) in explainError and reportInfrastructureFailure). docs/CLI_SETUP.md:359 does claim 'command-line arguments are never printed' and 'JSON output is unchanged'. Production code itself is fine; gap is coverage.
- Suggested fix: With CLASSRUP_DEBUG=1, assert the JSON stdout equals the exact non-debug JSON string. Pin the whole `Technical details` line for the EEXIST case with a sentinel argument and env value. Add a CLASSRUP_DEBUG=0 case that must print no details.

### W6r2-B1 — P2 (confirmed, behavior)

- Where: `tools/cli/classrup.mjs:393`
- Finding: New fatal-path regression: explainError() default `home = os.homedir()` throws when HOME is unset and the uid has no passwd entry, so every CLI failure turns into a raw unhandled stack trace that includes the checkout path. Baseline 7e55f55 printed a clean one-line message for the same input.
- Evidence: Real repro: `setpriv --reuid=54321 env -i node tools/cli/classrup.mjs bogus` (no HOME, no passwd entry) prints unhandled ERR_SYSTEM_ERROR stack at explainError classrup.mjs:488 (default `home = os.homedir()`), shows full checkout path, exit 1. Same via os.homedir-throws preload. Baseline 7e55f55 with same preload prints clean usage/help message. os.homedir() verified to throw in that env. Also reportInfrastructureFailure line 525 calls os.homedir() unguarded.
- Suggested fix: Wrap os.homedir() in try/catch (fall back to process.env.HOME ?? ''), or compute home lazily and tolerate failure. Add a test that stubs os.homedir to throw.

### W6r2-B2 — P2 (confirmed, behavior)

- Where: `tools/cli/classrup.mjs:393`
- Finding: redact() mangles text when the home folder is '/' (HOME=/ is the Docker/Alpine default for users without a passwd entry): `home + path.sep` becomes '//' (length 2, passes the `prefix.length > 1` guard) and every '//' in a message is replaced by '~/'. The Node-too-old message URL is corrupted. It also replaces a bare-prefix home inside longer names (/home/u inside /home/user2 becomes ~ser2) and root inside siblings.
- Evidence: `HOME=/ npm_config_user_agent=pnpm/10.28.0 node --import oldnode.mjs tools/cli/classrup.mjs setup` prints `Install it from https:~/nodejs.org`; HOME=/root keeps `https://nodejs.org`. Direct explainError(home:'/') gives same corruption. Also home:'/home/u' turns '/home/user2/y' into '~ser2/y'. redact() uses raw split/join, no segment boundary or root guard.
- Suggested fix: Skip home when it is a filesystem root (home.length <= 1 or path.dirname(home) === home). Replace only at path-segment boundaries (the prefix followed by sep, or end of string) rather than raw substrings. Add a test with home '/'.

### W6r2-SEC-1 — P2 (confirmed, protocol-security)

- Where: `tools/cli/classrup.mjs:488`
- Finding: explainError evaluates os.homedir() eagerly; where the home folder cannot be resolved, every failure crashes with a raw stack instead of guidance (regression vs 7e55f55, which printed 'ClassRup: <message>').
- Evidence: Ran as uid 54321, env -i (no HOME), against a copy of 59b4273. `bogus`, `doctor` and `configure --port 4181` each crashed with an uncaught ERR_SYSTEM_ERROR (uv_os_homedir ENOENT). The stack points at classrup.mjs:488 explainError and :611, and shows the checkout path. With HOME=/tmp, `bogus` printed the normal 'Unknown command' guidance. 7e55f55 printed 'ClassRup: <message>' in the same env, so this is a regression. os.homedir() is also called at line 525. --help still works. Reproduces only with no HOME and no passwd entry, which is niche.
- Suggested fix: Resolve home lazily and defensively, e.g. `const safeHome = () => { try { return os.homedir(); } catch { return ''; } }`, and use it for the default in explainError and in reportInfrastructureFailure (redact already ignores prefixes of length <= 1). Add a unit test that stubs os.homedir to throw.

### W6r2-SEC-2 — P2 (confirmed, protocol-security)

- Where: `tests/cli/ux-output.test.mjs:148`
- Finding: The security property of the new CLASSRUP_DEBUG line (no env, argv or stack) is not pinned by any test; a mutant that leaks them passes the whole UX suite.
- Evidence: Added a mutant to technicalDetails that appends argv, npm_config_user_agent and SECRET_TOKEN. Ran `SECRET_TOKEN=hunter2 node --test tests/cli/ux-output.test.mjs tests/cli/ux.test.mjs`: 33/33 pass, and the debug test passes. Its message regex is not anchored at the end and nothing checks for env, argv or stack. A `stack=` mutant fails the test only because stacks contain the checkout path. docs/CLI_SETUP.md:359 makes the no-env/argv claim. Confirmed as a missing pin, not a live leak: the unmutated code does not leak.
- Suggested fix: In the CLASSRUP_DEBUG end-to-end test, spawn with a canary env var, a canary argv value and a hostile npm_config_user_agent, and assert none of them (nor any 'at ' stack frame line) appears in stderr; also assert the Technical details output is a single line.

### W6r2-SEC-3 — P2 (confirmed, protocol-security)

- Where: `tools/cli/listings.mjs:180`
- Finding: PRE-EXISTING, not introduced by W6: human listing/search output escapes ESC, Cf, Zl and Zp but not DEL or C1 controls (U+007F-U+009F), so untrusted signed public text can reach the terminal raw, while docs claim 'Human text escapes terminal controls'. W6 fixed the C1 class only for its own tool text (quote/plainText).
- Evidence: Pre-existing, as the finding says: the W6 diff to listings.mjs only swaps in formatFailure. jsonText escapes only Cf, Zl and Zp, and JSON.stringify leaves U+007F-U+009F raw. I put '\u009b31m...\u0085...\u007f' in the signed fixture description of the existing listings test and ran `listing show`. A probe printed RAWC1=9b,85,7f in human stdout. docs/CLI_SETUP.md:330 says human text escapes terminal controls. The existing test pins only ESC, CR, Cf, Zl and Zp.
- Suggested fix: Reuse the UNSAFE class (`[\u007f-\u009f\p{Cf}\p{Zl}\p{Zp}]`) in listings.mjs jsonText with the same escaping, and extend the listings.test.mjs terminal test to include U+007F, U+0085 and U+009B. Can be a follow-up; not a W6 blocker.

### E-10 — P3 (confirmed, test-quality)

- Where: `tests/cli/ux.test.mjs:1`
- Finding: Minor surviving mutants and environment-conditional assertions.
- Evidence: Mutants all survive 89/89: C4 (astral escape branch), C6b (plainText drops Zl/Zp), C7 (quote 40-char cap removed), O4 (SIGTERM handler removed), O5 (no [] around IPv6 host), O6 (LAN notice for '::' dropped), O8 (TOPICS[topic] ?? HELP), O10 (raw rest[0] echo), T17 (main().catch drops command). By reading: ux-output.test.mjs '::1' half asserts only inside the rejection handler; test 1 uses assert.ifError on spawnSync('corepack'); freePort has a close-then-reuse window.
- Suggested fix: Optional: unit-pin the astral/Zl/Zp escapes, `[::1]` formatting and helpText('constructor'). Make the ::1 assertion unconditional (assert rejects or resolves explicitly). Skip the corepack test when `corepack --version` is unavailable.

### E-4 — P3 (confirmed, test-quality)

- Where: `tools/cli/classrup.mjs:461`
- Finding: CLASSRUP_DEBUG line shortens the checkout file:// URL but not a home-folder file:// URL when the name needs percent-encoding. That shortening is also unpinned.
- Evidence: Probe explainError with home='/home/my user', debug:true: message kept 'file:///home/my%20user/private/x.mjs' unredacted, while root file:// URL was shortened. redact() only builds pathToFileURL for root. Mutant R1 (drop root file:// shortening) survives 89/89.
- Suggested fix: Add pathToFileURL(home + path.sep).href to `places`. Add a debug test on the missing-packages stub checkout (directory name contains spaces) asserting the line has no '%20' or directory.

### E-5 — P3 (confirmed, test-quality)

- Where: `tools/cli/classrup.mjs:335`
- Finding: build()'s wrapper discards the original error, so CLASSRUP_DEBUG=1 adds nothing for the most common first-run failure. The esbuild message text that docs quote is unpinned.
- Evidence: Fresh checkout (script+package.json, setup run, no node_modules): 'CLASSRUP_DEBUG=1 build' prints esbuild-not-installed line then only 'Technical details (CLASSRUP_DEBUG=1): type=Error'. classrup.mjs:335 throws new Error(...) with no cause. Mutant G7 (branch deleted) survives 89/89. docs/CLI_SETUP.md:353 quotes 'The build tool (esbuild) is not installed'; tests only reference esbuild in a doesNotMatch and a generic explainError case.
- Suggested fix: Throw new Error(msg, { cause: error }). Pin the full build message in ux.test.mjs.

### E-6 — P3 (confirmed, test-quality)

- Where: `tools/pages/serve.mjs:53`
- Finding: Several serve.mjs guidance branches have no test.
- Evidence: serve.mjs mutants S3 (other always 4188), S2 (EACCES dropped), S6 (dist-pages-not-normal-folder text replaced), S9 (EACCES treated as no build) each leave pages-preview.test.mjs + pages-preview-guidance.test.mjs + pages-demo.test.mjs at 15/15. Tests only cover ENOENT and EADDRINUSE on an OS-assigned port.
- Suggested fix: Add a symlinked dist-pages case. Add a test that holds 4188 (or run the command by naming CLASSRUP_PAGES_PREVIEW_PORT=4188) to pin the 4189 suggestion. Add a unit test of the message builder for EACCES.

### E-7 — P3 (confirmed, test-quality)

- Where: `tools/cli/classrup.mjs:460`
- Finding: The explainError routing for raw listen errors and the cause kept on port errors are unpinned.
- Evidence: Survive 89/89: P2 (drop EAFNOSUPPORT), P3 (PORT_CODES=['EADDRINUSE']), P5 (drop EACCES+listen), P9 (checkPort drops {cause}), P10 (serve drops {cause}), T1 (type= removed), T2 (errno= removed), T6 (300 cap removed), T4x (cause output removed). Only two listen() sites (lines 284, 403), both wrap errors, so the raw-listen-error branch in explainError is unreachable from the CLI. Real probe 'CLASSRUP_DEBUG=1 doctor' with port held prints cause_code=EADDRINUSE; cause_syscall=listen; cause="listen EADDRINUSE...".
- Suggested fix: Add one debug test on an occupied port asserting cause_code=EADDRINUSE. Either test the explainError port branch with EAFNOSUPPORT/EADDRNOTAVAIL/EACCES+listen or delete it as dead code.

### E-8 — P3 (confirmed, test-quality)

- Where: `packages/platform/scripts/gen-registry.mjs:24`
- Finding: The entry-only condition, the 'Cannot find package' discriminator and the rethrow of other errors are untested.
- Evidence: gen-registry.mjs mutants Y2 (drop isEntry &&), Y3 (drop /Cannot find package/ test), Y6 (rethrow replaced by process.exit(1)): ux-output + ux + feature-registry results identical to baseline (45 pass, 1 pre-existing git-only fail). No test imports the module without packages.
- Suggested fix: Add a no-packages test that imports the module (`node -e "import('./gen-registry.mjs')"`) and asserts it rejects with the original error and does not exit. Add a test where only a local .ts file is missing.

### E-9 — P3 (confirmed, test-quality)

- Where: `docs/CLI_SETUP.md:353`
- Finding: Docs overclaim: preview:pages before install does not print the install guidance.
- Evidence: git archive of 59b4273, no node_modules: 'corepack pnpm run preview:pages' prints 'ClassRup: No Pages build yet. Run: corepack pnpm run build:pages', exit 1. serve.mjs/package.mjs import only node: builtins, so preview:pages can never print 'Packages are not installed'. CLI_SETUP.md:353 says preview:pages 'print the same guidance'; GITHUB_PAGES_DEMO.md:47 says it prints 'Packages are not installed'. Both overclaim.
- Suggested fix: Reword to: preview:pages before a build says to run build:pages, which then says to install.

### W6r2-B3 — P3 (confirmed, behavior)

- Where: `tests/cli/ux-output.test.mjs:148`
- Finding: The CLASSRUP_DEBUG unit test is still Windows-unsafe, although Windows is in the CI matrix for any tools/cli change (tools/ci/plan.mjs OS_SENSITIVE). The message uses `${root}/.classrup/x` with a posix slash, but redact() strips `root + path.sep` (backslash on Windows), so the shortened text is `open './.classrup/x'`. The pinned regex expects `open '.classrup/x'`.
- Evidence: Test builds message with `${root}/.classrup/x` (posix slash). cli-setup.yml runs `node --test tests/cli/*.test.mjs` on windows-latest when tools/cli or tests/cli change (plan.mjs OS_SENSITIVE). Simulated redact() with sep='\\' and Windows root: result `open './.classrup/x' and '~/private/y'`; the pinned regex `open '\.classrup\/x'` returns false. Derived, not run on real Windows, but logic is deterministic.
- Suggested fix: Build the fixture message with path.join(root, '.classrup', 'x') (and a platform-joined home path), or relax the regex to `open '(?:\.[\\/])?\.classrup[\\/]x'`.

### W6r2-B4 — P3 (confirmed, behavior)

- Where: `docs/CLI_SETUP.md:354`
- Finding: Doc overclaims. (1) CLI_SETUP.md:352-354 and GITHUB_PAGES_DEMO.md say `preview:pages` before install prints `Packages are not installed`. It never does: serve.mjs has no package dependencies, and with no build it prints `No Pages build yet`. (2) README.md:35 and the --help footer say CLASSRUP_DEBUG=1 adds the technical cause to any message / any stuck command. It adds nothing for record/listing/search domain failures (FILE_UNREADABLE etc., by design), gen-registry.mjs or tools/pages/serve.mjs.
- Evidence: Scratch worktree w/o node_modules: `pnpm run preview:pages` prints `No Pages build yet. Run: ... build:pages`, never `Packages are not installed` (serve.mjs imports only node built-ins + tools/pages/package.mjs). Docs CLI_SETUP.md:353 and GITHUB_PAGES_DEMO.md:47 claim otherwise. (build:pages does print it via build.) In installed tree `CLASSRUP_DEBUG=1 ... record verify --file /nonexistent.json` prints only FILE_UNREADABLE + Next step, no Technical details; serve.mjs with PORT=abc prints raw stack, no details. README:35 and --help line 65 say 'any message'/'Stuck?' unqualified.
- Suggested fix: Reword: preview:pages says to run build:pages first (which then gives the install guidance); CLASSRUP_DEBUG applies to setup, configure, doctor, dev, build and preview and to the INFRASTRUCTURE_FAILURE of record/listing/search.

### W6r2-B5 — P3 (confirmed, behavior)

- Where: `tools/pages/serve.mjs:12`
- Finding: A malformed CLASSRUP_PAGES_PREVIEW_PORT still prints a raw uncaught stack that includes the absolute checkout path (the class of output this revision removes for other errors). The new test pins it as 'keeps its existing message', so it is a known leftover.
- Evidence: `CLASSRUP_DEBUG=1 CLASSRUP_PAGES_PREVIEW_PORT=abc node tools/pages/serve.mjs` prints `file:///tmp/.../serve.mjs:12 throw new Error(...)` raw stack with absolute checkout path. tests/tooling/pages-preview-guidance.test.mjs:57 pins 'keeps its existing message'. serve.mjs catch: any non-ENOENT error (incl. EACCES) gets 'must be a normal folder... Delete it' advice. Note: port-throw is pre-existing, a leftover, not a regression.
- Suggested fix: Print `ClassRup: ${message}` and set exitCode 1 for the port-validation error. Branch the generic catch on error.code === 'EACCES'.

### W6r2-B6 — P3 (confirmed, behavior)

- Where: `packages/platform/scripts/gen-registry.mjs:23`
- Finding: The entry-only semantics of the new guard are not pinned by any test: nothing asserts that a non-entry import with missing packages still rejects with the original ERR_MODULE_NOT_FOUND and does not call process.exit(1). Dropping `isEntry &&` would pass the whole suite while turning a library import into a process exit.
- Evidence: gen-registry.mjs:23 guard is `isEntry && ERR_MODULE_NOT_FOUND && /Cannot find package/`. Only tests touching it: ux-output.test.mjs:19-25 (entry path via pnpm run build/build:pages) and feature-registry.test.mjs (imports with packages installed). No test imports it non-entry in a package-less tree, so dropping `isEntry &&` would pass the suite. Code-read evidence; mutation not run.
- Suggested fix: Add a test that dynamic-imports the script in a package-less checkout and asserts the original error code rejects and the process is not exited.

### W6r2-B7 — P3 (confirmed, behavior)

- Where: `tools/cli/classrup.mjs:586`
- Finding: Wording regression on LAN hosts: with host 0.0.0.0 or ::, `dev`/`preview` print `ClassRup: http://0.0.0.0:PORT/` and now add `Open this address in your browser.` That address is not a usable browser address on Windows, and is not a secure context for the app's crypto. The following LAN line only says to use HTTPS for other devices. Also, infrastructureHint() blames a non-pnpm package manager first even for record/listing/search, which never call assertPackageManager, masking the real missing-packages cause.
- Evidence: Only the first half holds. Baseline printed the 0.0.0.0 URL plus 'Local development/preview server...'; branch adds unconditional `Open this address in your browser.` (classrup.mjs main(), after URL) even for 0.0.0.0/::, which Windows browsers cannot reach and which is not a secure context; the LAN line only says HTTPS for other devices. Code-read, not run. SECOND HALF IS FALSE: record/listing/search DO call assertPackageManager() inside their try before importing (main(), listing/search and record branches), so a wrong package manager is the real first failure and infrastructureHint blaming it is correct, not masking. Trim that half.
- Suggested fix: For wildcard hosts, print a loopback address to open (http://127.0.0.1:PORT/) or skip the 'Open this address' line. In infrastructureHint, check the missing-package condition before the package-manager condition.

### W6r2-B8 — P3 (confirmed, behavior)

- Where: `README.md:23`
- Finding: The new sentence 'Corepack, which comes with Node, selects the project's pinned pnpm' is only true for Node versions that bundle Corepack. UNVERIFIED (Context7 unavailable): my recollection is that Node 25+ stopped distributing Corepack, and the README now invites any Node >=22.18.0. CI covers only 22.18.0 and 24.x.
- Evidence: README.md:22 (branch) now says 'Corepack, which comes with Node' right after 'Node.js 22.18.0 or newer'; baseline had no such claim. nodejs.org v25.0.0 changelog lists 'build: stop distributing Corepack (#57617)' and 'remove corepack from release tarballs (#59835)'. So claim false for Node 25+. docs/CLI_SETUP.md:5 already qualifies correctly ('Node 22.18.0 distributions include Corepack...'), so README is the inconsistent one. engines is >=22.18.0 (open-ended).
- Suggested fix: Say 'Corepack ships with Node 22 and 24; on newer Node run `npm install -g corepack` first' (after confirming against the Node release notes), or drop the claim.

### W6r2-SEC-4 — P3 (confirmed, protocol-security)

- Where: `tests/cli/ux-output.test.mjs:158`
- Finding: Windows-safe separator fix (first-review P2c) is incomplete: the debug-redaction test builds the message with a literal '/' after the root and pins `'.classrup/x'`, which differs when path.sep is '\\'.
- Evidence: Set path.sep='\\' with a Windows-style root and ran explainError(debug:true) on the message `open '<root>/.classrup/x' ...`. Output was `open './.classrup/x'`, so the test regex for `'.classrup/x'` returns false; the POSIX control case returns true. redact() strips root+sep first, and that does not match root+'/'. tools/ci/plan.mjs lists windows-latest, and cli-setup.yml runs `node --test tests/cli/*.test.mjs` on the OS matrix. Simulated only, not run on real Windows.
- Suggested fix: Build the message with path.join(root, '.classrup', 'x') and expect `.classrup${path.sep}x` (or `[\\/]`), as ux.test.mjs already does for the Path: assertions.

### W6r2-SEC-5 — P3 (confirmed, protocol-security)

- Where: `tools/cli/classrup.mjs:461`
- Finding: CLASSRUP_DEBUG output redacts only the checkout and home folders; absolute paths elsewhere (symlink targets, other drives, WSL /mnt/c/Users/<name>) are printed raw in the message field, while the non-debug path deliberately hides them.
- Evidence: With dist symlinked to a directory outside the checkout, `CLASSRUP_DEBUG=1 classrup.mjs preview` printed message="ENOENT ... access '/tmp/claude-0/s/802794077092/scratchpad/outside-secret-dir/index.html'". Without CLASSRUP_DEBUG the same failure shows guidance only. redact() handles only root and home. docs/CLI_SETUP.md:359 documents only 'checkout and home folders are shortened', so this is by design and low risk. It is a real hardening gap.
- Suggested fix: In redact, also replace any remaining absolute path (POSIX /... or drive-letter) with '<path>' for the debug message and cause fields, keeping root-relative paths.

### W6r2-SEC-6 — P3 (confirmed, protocol-security)

- Where: `docs/CLI_SETUP.md:353`
- Finding: Doc overclaims: preview:pages does not print the install guidance before install; the debug paragraph says arguments are 'never printed'; the record/listing sections still say errors never print native error details although CLASSRUP_DEBUG=1 adds them in human mode.
- Evidence: (1) In an uninstalled `git archive` copy, `node tools/pages/serve.mjs` printed 'No Pages build yet. Run: build:pages', not 'Packages are not installed'. serve.mjs imports only ./package.mjs, which needs no packages. CLI_SETUP.md:353 and GITHUB_PAGES_DEMO.md:47 say preview:pages prints the install guidance, so both are wrong. (3) `CLASSRUP_DEBUG=1 record verify` in an uninstalled checkout printed a Technical details line with message="Cannot find package '@classrup/kernel' imported from ...", while CLI_SETUP.md:180 and :314 say native error details are never printed. (2) is weak: 'arguments never printed' sits in the Technical-details sentence, even though `Unknown command "stup"` does echo the argument elsewhere. Net: doc inaccuracies, confirmed.
- Suggested fix: Drop preview:pages from the 'same guidance' sentences, or say it first tells you to run build:pages. Reword the debug claim to 'environment variables and secrets are never printed', and add 'unless CLASSRUP_DEBUG=1 is set (human mode only)' to the record/listing error paragraphs.

### W6r2-SEC-7 — P3 (confirmed, protocol-security)

- Where: `tools/pages/serve.mjs:12`
- Finding: A malformed CLASSRUP_PAGES_PREVIEW_PORT still produces a raw uncaught stack trace containing the checkout path, the failure class this revision removed for the other preview errors. The new guidance tells users to set this variable, so a typo is plausible.
- Evidence: `CLASSRUP_PAGES_PREVIEW_PORT=abc node tools/pages/serve.mjs` in a copy at /tmp/uninst printed an uncaught stack: 'file:///tmp/uninst/tools/pages/serve.mjs:12 throw new Error(...) ... Node.js v22.23.5', exit 1. The line-12 throw is untouched by the W6 diff, and the test 'a malformed preview port keeps its existing message' pins only a message substring. The other preview errors were converted to clean one-line messages, so this one is inconsistent.
- Suggested fix: console.error('ClassRup: CLASSRUP_PAGES_PREVIEW_PORT must be a whole number from 0 to 65535.') then set process.exitCode = 1 and return, and tighten the test to the exact stderr.

### W6r2-SEC-8 — P3 (unverifiable, protocol-security)

- Where: `packages/platform/scripts/gen-registry.mjs:26`
- Finding: UNVERIFIED: console.error followed immediately by process.exit(1) (also tools/pages/serve.mjs:30) can truncate the guidance if stderr is asynchronous (Windows pipe or TTY). The rest of the CLI deliberately uses process.exitCode.
- Evidence: The Node 22 docs say pipes are synchronous on Windows and asynchronous on POSIX, and TTYs are asynchronous on Windows. So the finding's 'Windows pipe' case is wrong per the docs; only a Windows TTY and a full POSIX pipe could truncate. On Linux a 65-byte message survived console.error plus process.exit(1) five times, even with a reader delayed 0.3s, and under a pty. Other tools here (specgen, deps, trace) use the same pattern. I cannot run a Windows TTY, so I cannot confirm or refute; truncation of one short line looks unlikely in practice.
- Suggested fix: Use `process.exitCode = 1` and skip the rest of the module (top-level `return`-style guard, or a flag that stops main), or write via `process.stderr.write(msg, () => process.exit(1))`.

### W6r2-SEC-9 — P3 (confirmed, protocol-security)

- Where: `apps/pwa/src/location-preferences.ts:97`
- Finding: New message gives only two causes ('declined permission' or 'no position within 10 seconds') but the same 'unavailable' result is also returned when the browser has no geolocation provider or the provider throws.
- Evidence: requestCoarsePosition (location-preferences.ts:8-28) resolves reason 'unavailable' for no provider, a thrown getCurrentPosition and snap failure, as well as denial and the 10s timer. The message at line 97 hints only 'declined permission' or 'no position within 10 seconds', and the test at location-preferences.test.ts:175 pins it. The wording is hedged ('may have'), so this is an incomplete cause list. Nit-level.
- Suggested fix: Add 'or this browser or page cannot provide a position' to the message; update the pin in location-preferences.test.ts:175.
