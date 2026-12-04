#!/usr/bin/env bash
# Proves that every custom rule in .gitleaks.toml fires on a fake sample and that a clean file stays clean.
# Fake tokens are generated at runtime and never committed. Needs `gitleaks` on PATH.
set -euo pipefail
cd "$(dirname "$0")/.."

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/leaky" "$tmp/clean"

# Random string of N chars from the given character class (default: alphanumeric).
rand() { LC_ALL=C tr -dc "${2:-A-Za-z0-9}" </dev/urandom | head -c "$1"; }

b64u="A-Za-z0-9_-"
{
  echo "ern_$(rand 42 'A-Za-z0-9_')-"            # 43 chars, ends in '-'
  echo "ern_$(rand 42 'A-Za-z0-9-')_"            # 43 chars, ends in '_'
  echo "key=ern_$(rand 43 "$b64u")"              # token at end of file, no newline after
} > "$tmp/leaky/ern.txt"
printf 'x ern_%s' "$(rand 42 'A-Za-z0-9_')-" > "$tmp/leaky/ern-eof.txt"
{
  echo "ERNATION_BACKUP_KEY=erb_$(rand 42 'A-Za-z0-9_')-"   # 43 chars, ends in '-'
  echo "\"erb_$(rand 43 "$b64u")\""                       # quoted
} > "$tmp/leaky/erb.txt"
printf 'x erb_%s' "$(rand 43 "$b64u")" > "$tmp/leaky/erb-eof.txt"
# An age identity (the backup's private key): caught by gitleaks' default age-secret-key rule.
echo "AGE-SECRET-KEY-1$(rand 58 'QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L')" > "$tmp/leaky/age.txt"
echo "NOTION=ntn_$(rand 46)" > "$tmp/leaky/notion-ntn.txt"
echo "NOTION=secret_$(rand 43)" > "$tmp/leaky/notion-secret.txt"
echo "GOOGLE=GOCSPX-$(rand 28 "$b64u")" > "$tmp/leaky/google.txt"
echo "const password = \"$(rand 32)\";" > "$tmp/leaky/generic.txt"
printf 'This file mentions ern_ and erb_ keys, ntn_ and GOCSPX- prefixes but holds no secrets.\n' > "$tmp/clean/readme.txt"

run() { # <source dir> <report>
  gitleaks detect --no-git --no-banner --redact --source "$1" --config .gitleaks.toml \
    --report-format json --report-path "$2" >/dev/null 2>&1 || true
}
run "$tmp/leaky" "$tmp/leaky.json"
run "$tmp/clean" "$tmp/clean.json"

fail=0
check() { # <rule id> <file name> [min findings]
  local got
  got=$(node -e '
    const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")||"[]");
    console.log(r.filter(f=>f.RuleID===process.argv[2]&&f.File.endsWith("/"+process.argv[3])).length)' \
    "$tmp/leaky.json" "$1" "$2")
  if [ "$got" -ge "${3:-1}" ]; then echo "ok   $1 caught in $2 ($got)"; else echo "FAIL $1 not caught in $2 (got $got, need ${3:-1})"; fail=1; fi
}
check ernation-access-token ern.txt 3
check ernation-access-token ern-eof.txt
check ernation-backup-key erb.txt 2
check ernation-backup-key erb-eof.txt
check age-secret-key age.txt
check notion-token notion-ntn.txt
check notion-token notion-secret.txt
check google-oauth-client-secret google.txt
check generic-high-entropy generic.txt

clean=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")||"[]").length)' "$tmp/clean.json")
if [ "$clean" = 0 ]; then echo "ok   clean file produced no findings"; else echo "FAIL clean file produced $clean findings"; fail=1; fi
exit $fail
