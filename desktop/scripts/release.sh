#!/bin/sh
# Builds the ErNation desktop app for macOS and Windows and publishes a GitHub release.
#
# Normal path: push under desktop/ to main. The "Release ErNation desktop" workflow runs
# this script and every installed app finds the new version on its own.
# Manual path (CI down): sh desktop/scripts/release.sh
# Preview: sh desktop/scripts/release.sh --dry-run   (prints the version and asset names; builds nothing)
#
# The version is desktop/scripts/next-version.mjs: package.json's version when its tag is
# free and no higher tag exists, otherwise the highest tag with patch + 1. It never
# deletes or overwrites a release or a tag.
set -eu
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DESKTOP="$ROOT/desktop"
cd "$ROOT"

REPO="ErtugrulGaziAKCAN/ernation"
DRY=""
[ "${1:-}" = "--dry-run" ] && DRY=1

git fetch -q --tags origin 2>/dev/null || true
VERSION="$(node "$DESKTOP/scripts/next-version.mjs")"
TAG="v$VERSION"
MAC="ErNation-$VERSION-mac-universal.zip"
EXE="ErNation-$VERSION-win-x64.exe"
ZIP="ErNation-$VERSION-win-x64.zip"

if [ -n "$DRY" ]; then
  echo "$VERSION"
  echo "$MAC"
  echo "$EXE"
  echo "$ZIP"
  exit 0
fi

if [ -n "$(git status --porcelain -- desktop)" ]; then
  echo "desktop/ içinde commit edilmemiş değişiklik var. Önce commit et ve push'la." >&2
  exit 1
fi
git fetch -q origin main
if [ "$(git rev-parse HEAD)" != "$(git rev-parse origin/main)" ]; then
  if [ -n "${CI:-}" ]; then echo "Daha yeni bir push var; o yayınlayacak."; exit 0; fi
  echo "Bu commit origin/main'in ucu değil. Önce push'la." >&2
  exit 1
fi
COMMIT="$(git rev-parse HEAD)"
if gh release view "$TAG" --repo "$REPO" >/dev/null 2>&1; then
  echo "Sürüm $TAG zaten yayınlanmış." >&2
  exit 1
fi
PREV="$(git describe --tags --abbrev=0 --match 'v*' 2>/dev/null || true)"

# npm ci sometimes skips the Electron download (postinstall); electron-builder needs the binary.
if [ ! -d "$DESKTOP/node_modules/electron/dist" ]; then
  node "$DESKTOP/node_modules/electron/install.js"
fi

rm -rf "$DESKTOP/dist"
META="--config.extraMetadata.version=$VERSION"
export CSC_IDENTITY_AUTO_DISCOVERY=false
(cd "$DESKTOP" && npx electron-builder --mac zip --universal --publish never $META)
(cd "$DESKTOP" && npx electron-builder --win nsis zip --x64 --publish never $META)

for f in "$MAC" "$EXE" "$ZIP"; do
  [ -f "$DESKTOP/dist/$f" ] || { echo "Beklenen dosya yok: desktop/dist/$f" >&2; exit 1; }
done

{
  echo "## Değişiklikler"
  if [ -n "$PREV" ]; then
    git log --oneline --no-merges "$PREV..$COMMIT" -- desktop/
  else
    git log --oneline --no-merges "$COMMIT" -- desktop/
  fi
} > "$DESKTOP/dist/RELEASE_NOTES.md"

gh release create "$TAG" --repo "$REPO" --target "$COMMIT" \
  --title "ErNation $VERSION" \
  --notes-file "$DESKTOP/dist/RELEASE_NOTES.md" \
  "$DESKTOP/dist/$MAC" \
  "$DESKTOP/dist/$EXE" \
  "$DESKTOP/dist/$ZIP"

echo "Yayınlandı: https://github.com/$REPO/releases/tag/$TAG"
