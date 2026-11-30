#!/bin/sh
# Builds the ErNation desktop app for macOS and Windows and publishes a GitHub release,
# on this Mac: the same three steps the "Release ErNation desktop" workflow runs as
# separate jobs (release-check.sh, release-build.sh mac|win, release-publish.sh).
#
# Normal path: push under desktop/ to main; the workflow publishes and every installed
# app finds the new version on its own.
# Manual path (CI down): sh desktop/scripts/release.sh
# Preview: sh desktop/scripts/release.sh --dry-run   (prints the version and asset names; builds nothing)
#
# The version is desktop/scripts/next-version.mjs: package.json's version when its tag is
# free and no higher tag exists, otherwise the highest tag with patch + 1. It never
# deletes or overwrites a release or a tag.
set -eu
usage() { echo "Kullanım: sh desktop/scripts/release.sh [--dry-run]" >&2; exit 2; }
. "$(dirname "$0")/release-common.sh"
SCRIPTS="$DESKTOP/scripts"
DRY=""
case "$#:${1:-}" in
  0:) ;;
  1:--dry-run) DRY=1 ;;
  *) usage ;;
esac

if [ -n "$DRY" ]; then
  cd "$ROOT"
  git fetch -q --tags origin 2>/dev/null || true
  VERSION="$(node "$SCRIPTS/next-version.mjs")"
  echo "$VERSION"
  asset_mac "$VERSION"
  asset_exe "$VERSION"
  asset_zip "$VERSION"
  exit 0
fi

OUT="$(sh "$SCRIPTS/release-check.sh")"
VERSION="${OUT#version=}"
[ -n "$OUT" ] && [ "$VERSION" != "$OUT" ] || { echo "Yayınlanacak sürüm yok." >&2; exit 1; }
sh "$SCRIPTS/release-build.sh" mac "$VERSION"
sh "$SCRIPTS/release-build.sh" win "$VERSION"
sh "$SCRIPTS/release-publish.sh" "$VERSION" "$DESKTOP/dist"
