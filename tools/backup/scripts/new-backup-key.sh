#!/usr/bin/env bash
set -euo pipefail
# new-backup-key.sh <yedek-deposu> [--staging]
#
# Makes a new backup key (erb_ + base64url of 32 random bytes) and rotates it in two phases (P9-R82), so a
# failure at any step leaves a key that works:
#   1. the Worker gets the new key's SHA-256 as BACKUP_KEY_SHA256_NEXT (it takes either hash meanwhile);
#   2. GitHub gets the key as the Actions secret ERNATION_BACKUP_KEY of <yedek-deposu>;
#   3. the Worker's BACKUP_KEY_SHA256 becomes the new hash and BACKUP_KEY_SHA256_NEXT is deleted.
# With --staging the staging Worker gets the same steps; a staging Worker that does not exist is skipped,
# any other failure to reach it stops the script before anything changes.
# The key lives only in a shell variable: it reaches gh and wrangler on stdin, never on a command line, in
# the environment, in a file or on screen. Running it again makes and rotates a new key.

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
config=(--config worker/wrangler.jsonc)

# Runs a command with `$1` on its stdin; its output is shown only when it fails (it never holds the key).
feed() {
  local input="$1" out
  shift
  if ! out="$(printf '%s' "$input" | "$@" 2>&1)"; then
    printf '%s\n' "$out" >&2
    return 1
  fi
}

# Probe staging first, so a failure to reach it changes nothing.
envs=("")
skipped=0
if [ "$staging" = 1 ]; then
  if probe="$(npx wrangler deployments list "${config[@]}" --env staging </dev/null 2>&1)"; then
    envs+=("staging")
  elif printf '%s' "$probe" | grep -Eqi 'does not exist|code: 10007|not found'; then
    skipped=1
  else
    printf '%s\n' "$probe" >&2
    echo "Hazırlık ortamı yoklanamadı (wrangler girişi ya da ağ?); hiçbir şey değişmedi." >&2
    exit 1
  fi
fi

wrangler_secret() { # <verb> <name> <env> [input]
  local verb="$1" name="$2" env="$3" input="${4:-}"
  local args=(npx wrangler secret "$verb" "$name" "${config[@]}")
  [ -z "$env" ] || args+=(--env "$env")
  feed "$input" "${args[@]}"
}

key="erb_$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n')"
[[ "$key" =~ ^erb_[A-Za-z0-9_-]{43}$ ]] || { echo "Anahtar üretilemedi." >&2; exit 1; }
hash="$(printf '%s' "$key" | openssl dgst -sha256 -r | cut -d' ' -f1)"
[[ "$hash" =~ ^[0-9a-f]{64}$ ]] || { echo "Anahtarın özeti alınamadı." >&2; exit 1; }

# 1. The new hash beside the old one.
for env in "${envs[@]}"; do
  wrangler_secret put BACKUP_KEY_SHA256_NEXT "$env" "$hash" || {
    echo "Worker'a yeni özet eklenemedi; eski anahtar geçerli. Betiği yeniden çalıştırın." >&2
    exit 1
  }
done

# 2. GitHub.
feed "$key" gh secret set ERNATION_BACKUP_KEY --repo "$repo" || {
  echo "GitHub sırrı yazılamadı; Worker eski anahtarı hâlâ kabul ediyor. Betiği yeniden çalıştırın." >&2
  exit 1
}
unset key

# 3. The new hash alone.
for env in "${envs[@]}"; do
  wrangler_secret put BACKUP_KEY_SHA256 "$env" "$hash" && wrangler_secret delete BACKUP_KEY_SHA256_NEXT "$env" "" || {
    echo "GitHub yeni anahtarı aldı ve Worker onu BACKUP_KEY_SHA256_NEXT ile kabul ediyor; eski özet kaldırılamadı. Betiği yeniden çalıştırın." >&2
    exit 1
  }
done

echo "Yedek anahtarı kaydedildi (GitHub + Worker)."
[ "$skipped" = 0 ] || echo "Hazırlık ortamı yok; atlandı."
