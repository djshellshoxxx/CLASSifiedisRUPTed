#!/usr/bin/env bash
# Drift check for the conformance vectors. Exit 0 only if nothing drifted.
#
#   protocol/tools/check-vector-drift.sh            mirrors + manifest (seconds, no dependencies but node)
#   protocol/tools/check-vector-drift.sh --regen    also re-run every generator in check mode (TZ=UTC);
#                                                   needs the TypeScript sources (node >= 22.18 strips types)
#
# 1. The four goldens mirrored from the application must equal tests/fixtures/federation/* byte for byte
#    (override the application fixture directory with CR_APP_FIXTURES).
# 2. node protocol/tools/gen-manifest.mjs --check (hashes, sizes, case counts, spec refs).
# 3. --regen: every generator under protocol/tools/vectorgen/** and protocol/test-vectors/crypto/gen/
#    must reproduce its committed vector file byte for byte.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
vectors="$root/protocol/test-vectors"
fixtures="${CR_APP_FIXTURES:-$root/tests/fixtures/federation}"
regen=0
case "${1:-}" in
  '') ;;
  --regen) regen=1 ;;
  -h | --help)
    sed -n '2,13p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
    exit 0
    ;;
  *)
    echo "usage: check-vector-drift.sh [--regen]" >&2
    exit 2
    ;;
esac

fail=0
ok() { printf 'ok    %s\n' "$1"; }
bad() {
  printf 'DRIFT %s\n' "$1"
  fail=$((fail + 1))
}

# 1. mirrored goldens
for name in envelope-golden rfc8032 rfc8785 rfc9421; do
  mine="$vectors/federation/$name.json"
  theirs="$fixtures/$name.json"
  if [[ ! -f "$theirs" ]]; then
    bad "mirror $name: application fixture $theirs not found"
  elif cmp -s "$mine" "$theirs"; then
    ok "mirror federation/$name.json == tests/fixtures/federation/$name.json"
  else
    bad "mirror federation/$name.json differs from $theirs ($(cmp "$mine" "$theirs" 2>&1 | head -1))"
  fi
done

# 2. manifest
if out="$(node "$root/protocol/tools/gen-manifest.mjs" --check 2>&1)"; then
  ok "$out"
else
  bad "manifest: $(printf '%s' "$out" | tr '\n' ' ')"
fi

# 3. generators
if ((regen)); then
  export TZ=UTC
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  shopt -s nullglob
  for gen in "$root"/protocol/tools/vectorgen/*/gen-*.mjs "$vectors"/crypto/gen/gen-*.mjs; do
    base="$(basename "$gen")"
    rel="${gen#"$root"/}"
    case "$base" in
      # federation generators compare against the file they own
      gen-created-at-differential.mjs | gen-envelope-differential.mjs | gen-envelope-sign-differential.mjs | gen-rfc9421-differential.mjs)
        cmd=(node "$gen" --check) ;;
      gen-local-matcher-vectors.mjs) cmd=(node "$gen" --check "$vectors/blindmatch/local-matcher.json") ;;
      # `source.gitCommit` of unicode-text.json is the last commit that touched the generator
      # ("uncommitted" when the file was produced); the tables are what must not drift.
      gen-unicode-vectors.mjs)
        cmd=(node -e '
          const fs = require("fs");
          const [gen, file] = process.argv.slice(1);
          const out = process.argv[3] + ".gen";
          require("child_process").execFileSync("node", [gen, "--out", out]);
          const norm = (f) => { const d = JSON.parse(fs.readFileSync(f, "utf8")); delete d.source.gitCommit; return JSON.stringify(d); };
          if (norm(out) !== norm(file)) { console.error("tables differ (gitCommit ignored)"); process.exit(1); }
          console.log("identical (source.gitCommit ignored)");
        ' "$gen" "$vectors/blindmatch/unicode-text.json" "$tmp/unicode") ;;
      gen-cycle-vectors.mjs) cmd=(node "$gen" --check "$vectors/matching/cycle-discovery.json") ;;
      # crypto generators only write to stdout: compare with the committed file
      gen-codec-differential.mjs) target=crypto/codec-differential.json ;;
      gen-did-key.mjs) target=crypto/did-key.json ;;
      gen-ed25519-strict.mjs) target=crypto/ed25519-strict.json ;;
      gen-ts-constants.mjs) target=crypto/ts-constants.json ;;
      *)
        bad "$rel: no drift rule for this generator (extend check-vector-drift.sh)"
        continue
        ;;
    esac
    if [[ -n "${target:-}" ]]; then
      if node "$gen" >"$tmp/out.json" 2>"$tmp/err.txt" && cmp -s "$tmp/out.json" "$vectors/$target"; then
        ok "$rel reproduces $target"
      else
        bad "$rel does not reproduce $target ($(head -c 200 "$tmp/err.txt" | tr '\n' ' '))"
      fi
      target=
    else
      if "${cmd[@]}" >"$tmp/out.txt" 2>&1; then
        ok "$rel --check"
      else
        bad "$rel --check: $(head -c 300 "$tmp/out.txt" | tr '\n' ' ')"
      fi
    fi
  done
fi

if ((fail)); then
  printf '%d drift finding(s)\n' "$fail" >&2
  exit 1
fi
echo "no drift"
