#!/bin/bash
# The gitleaks rules' own test (SEC0.brain-gitleaks, SEC-8; ported from the app repo's S2 self-test).
# CI's secrets job runs it before scanning a PR.
#
# Fills the fixtures in scripts/gitleaks-fixtures/ with FAKE keys, made here at run time so no file in the
# repo ever holds a string the rules match, then checks with the repo's .gitleaks.toml that each added rule
# catches its key:
#   - openai-project-key in a .env file and a TypeScript constant,
#   - anthropic-key and elevenlabs-key in a TypeScript constant,
#   - openai-legacy-key in a JSON file,
#   - anthropic-key and openai-project-key still caught when the key contains -test_ / -fake- (anchored allowlist),
# and that a .env with placeholders only is clean. Exit 0 when all hold.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONFIG="$ROOT/.gitleaks.toml"
FIX="$ROOT/scripts/gitleaks-fixtures"
command -v gitleaks >/dev/null || { echo "gitleaks-selftest: gitleaks is not installed"; exit 1; }
[ -f "$CONFIG" ] || { echo "gitleaks-selftest: no $CONFIG"; exit 1; }

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
# Not keys: fixed made-up bodies after each prefix, split so this file never matches a rule itself.
FAKE_PROJ="sk-""proj-""S2selftestNotARealKey0123456789abcdefXYZ"
FAKE_ANT="sk-""ant-""S2selftestNotARealKey0123456789abcdefXYZ"
FAKE_ELEVEN="sk""_""0123456789abcdef0123456789abcdef"
FAKE_LEGACY="sk""-""S2selftestNotARealKey0123456789abcdefXYZ"
# Real-shaped but made-up keys that contain -test_ / -fake- (the placeholder allowlist must not hide them).
FAKE_ANT_TEST="sk-""ant-""S2selftestNotARealKey-test_0123456789abcdefXYZ"
FAKE_PROJ_FAKE="sk-""proj-""S2selftestNotARealKey-fake-0123456789abcdefXYZ"

fill() { sed -e "s|@FAKE_KEY@|$FAKE_PROJ|" -e "s|@FAKE_ANT@|$FAKE_ANT|" -e "s|@FAKE_ELEVEN@|$FAKE_ELEVEN|" -e "s|@FAKE_LEGACY@|$FAKE_LEGACY|" -e "s|@FAKE_ANT_TEST@|$FAKE_ANT_TEST|" -e "s|@FAKE_PROJ_FAKE@|$FAKE_PROJ_FAKE|" "$1" > "$2"; }
mkdir -p "$WORK/leaky" "$WORK/clean"
fill "$FIX/env.in" "$WORK/leaky/local.env"
fill "$FIX/keys.ts.in" "$WORK/leaky/keys.ts"
fill "$FIX/legacy.json.in" "$WORK/leaky/legacy.json"
fill "$FIX/spoof.ts.in" "$WORK/leaky/spoof.ts"
cp "$FIX/clean.env.in" "$WORK/clean/example.env"

fail=0
set +e
gitleaks dir --no-banner --redact --config "$CONFIG" --report-format json --report-path "$WORK/leaky.json" "$WORK/leaky" >/dev/null 2>&1
leaky_rc=$?
gitleaks dir --no-banner --redact --config "$CONFIG" --report-format json --report-path "$WORK/clean.json" "$WORK/clean" >/dev/null 2>&1
clean_rc=$?
set -e

[ "$leaky_rc" = 1 ] || { echo "✗ gitleaks exited $leaky_rc on the leaky fixtures (want 1: leaks found)"; fail=1; }
# Each added rule, and the file it must catch. python3 reads the report (one finding per rule and file).
while read -r rule file; do
  if python3 -c 'import json,sys; r=json.load(open(sys.argv[1])); sys.exit(0 if any(f["RuleID"]==sys.argv[2] and f["File"].endswith("/leaky/"+sys.argv[3]) for f in r) else 1)' "$WORK/leaky.json" "$rule" "$file"; then
    echo "✓ $rule catches the fake key in $file"
  else
    echo "✗ $rule missed the fake key in $file"; fail=1
  fi
done <<'RULES'
openai-project-key local.env
openai-project-key keys.ts
anthropic-key keys.ts
elevenlabs-key keys.ts
openai-legacy-key legacy.json
anthropic-key spoof.ts
openai-project-key spoof.ts
RULES
if [ "$clean_rc" = 0 ]; then echo "✓ a .env with placeholders only is clean"; else echo "✗ the clean .env was flagged (exit $clean_rc)"; fail=1; fi
exit $fail
