#!/usr/bin/env bash
set -euo pipefail
# new-backup-key.sh <yedek-deposu> [--staging]
#
# Makes a new backup key (erb_ + base64url of 32 random bytes) and stores it where it is used: the key
# itself as the GitHub Actions secret ERNATION_BACKUP_KEY of <yedek-deposu>, and its SHA-256 (hex) as the
# Worker secret BACKUP_KEY_SHA256 (production; with --staging also the staging Worker, skipped when there
# is no staging deployment). The key lives only in a shell variable: it reaches gh and wrangler on stdin,
# never on a command line, in the environment, in a file or on screen. Running it again rotates the key.

usage() {
  echo "Kullanım: tools/backup/scripts/new-backup-key.sh <yedek-deposu> [--staging]" >&2
  exit 2
}

repo="${1:-}"
staging=0
[ -n "$repo" ] || usage
case "$repo" in -*) usage ;; esac
if [ "$#" -ge 2 ]; then
  [ "$2" = "--staging" ] && [ "$#" -eq 2 ] || usage
  staging=1
fi

# wrangler's --config is relative to the repository root.
cd "$(dirname "$0")/../../.."

# Runs a command with `$1` on its stdin; its output is shown only when it fails (it never holds the key).
feed() {
  local input="$1" out
  shift
  if ! out="$(printf '%s' "$input" | "$@" 2>&1)"; then
    printf '%s\n' "$out" >&2
    return 1
  fi
}

key="erb_$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n')"
[[ "$key" =~ ^erb_[A-Za-z0-9_-]{43}$ ]] || { echo "Anahtar üretilemedi." >&2; exit 1; }
hash="$(printf '%s' "$key" | openssl dgst -sha256 -r | cut -d' ' -f1)"
[[ "$hash" =~ ^[0-9a-f]{64}$ ]] || { echo "Anahtarın özeti alınamadı." >&2; exit 1; }

feed "$key" gh secret set ERNATION_BACKUP_KEY --repo "$repo"
unset key
feed "$hash" npx wrangler secret put BACKUP_KEY_SHA256 --config worker/wrangler.jsonc
echo "Yedek anahtarı kaydedildi (GitHub + Worker)."

if [ "$staging" = 1 ]; then
  if npx wrangler deployments list --config worker/wrangler.jsonc --env staging </dev/null >/dev/null 2>&1; then
    feed "$hash" npx wrangler secret put BACKUP_KEY_SHA256 --config worker/wrangler.jsonc --env staging
  else
    echo "Hazırlık ortamı yok; atlandı."
  fi
fi
