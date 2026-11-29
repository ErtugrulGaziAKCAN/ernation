#!/bin/sh
# Release step 3: publish v<version> on GitHub Releases with exactly the three assets
# found in <dir> (the Mac zip, the Windows installer and the Windows zip), targeting
# this commit, with the desktop/ commits since the previous tag as notes. Refuses an
# existing release or tag; never deletes or overwrites one.
#
# Usage: sh desktop/scripts/release-publish.sh <x.y.z> <dir>
set -eu
usage() { echo "Kullanım: sh desktop/scripts/release-publish.sh <x.y.z> <dir>" >&2; exit 2; }
. "$(dirname "$0")/release-common.sh"
[ "$#" -eq 2 ] || usage
VERSION="$1"
check_version "$VERSION"
DIR="$(cd "$2" && pwd)"
cd "$ROOT"
TAG="v$VERSION"
MAC="$DIR/$(asset_mac "$VERSION")"
EXE="$DIR/$(asset_exe "$VERSION")"
ZIP="$DIR/$(asset_zip "$VERSION")"
for f in "$MAC" "$EXE" "$ZIP"; do
  [ -f "$f" ] || { echo "Beklenen dosya yok: $f" >&2; exit 1; }
done

git fetch -q --tags origin 2>/dev/null || true
if gh release view "$TAG" --repo "$REPO" >/dev/null 2>&1 || git rev-parse -q --verify "refs/tags/$TAG" >/dev/null; then
  echo "Sürüm $TAG zaten yayınlanmış ya da etiketi var." >&2
  exit 1
fi
COMMIT="$(git rev-parse HEAD)"
PREV="$(git describe --tags --abbrev=0 --match 'v*' 2>/dev/null || true)"
NOTES="$(mktemp)"
trap 'rm -f "$NOTES"' EXIT
{
  echo "## Değişiklikler"
  if [ -n "$PREV" ]; then
    git log --oneline --no-merges "$PREV..$COMMIT" -- desktop/
  else
    git log --oneline --no-merges "$COMMIT" -- desktop/
  fi
} > "$NOTES"

gh release create "$TAG" --repo "$REPO" --target "$COMMIT" \
  --title "ErNation $VERSION" \
  --notes-file "$NOTES" \
  "$MAC" "$EXE" "$ZIP"

echo "Yayınlandı: https://github.com/$REPO/releases/tag/$TAG"
