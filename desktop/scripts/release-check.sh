#!/bin/sh
# Release step 1: the version to publish, after the guards. Prints `version=<x.y.z>`
# (GitHub Actions output format), or nothing in CI when a newer push will publish instead.
# Fails when desktop/ has uncommitted changes, this commit is not origin/main's tip
# (outside CI) or the release/tag already exists. Never deletes or overwrites anything.
#
# Usage: sh desktop/scripts/release-check.sh
set -eu
usage() { echo "Kullanım: sh desktop/scripts/release-check.sh" >&2; exit 2; }
. "$(dirname "$0")/release-common.sh"
[ "$#" -eq 0 ] || usage
cd "$ROOT"

git fetch -q --tags origin 2>/dev/null || true
VERSION="$(node "$DESKTOP/scripts/next-version.mjs")"
TAG="v$VERSION"

if [ -n "$(git status --porcelain -- desktop)" ]; then
  echo "desktop/ içinde commit edilmemiş değişiklik var. Önce commit et ve push'la." >&2
  exit 1
fi
git fetch -q origin main
if [ "$(git rev-parse HEAD)" != "$(git rev-parse origin/main)" ]; then
  if [ -n "${CI:-}" ]; then echo "Daha yeni bir push var; o yayınlayacak." >&2; exit 0; fi
  echo "Bu commit origin/main'in ucu değil. Önce push'la." >&2
  exit 1
fi
if gh release view "$TAG" --repo "$REPO" >/dev/null 2>&1 || git rev-parse -q --verify "refs/tags/$TAG" >/dev/null; then
  echo "Sürüm $TAG zaten yayınlanmış ya da etiketi var." >&2
  exit 1
fi
echo "version=$VERSION"
