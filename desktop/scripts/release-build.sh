#!/bin/sh
# Release step 2: build one platform's packages of <version> into desktop/dist.
#   mac: ErNation-<v>-mac-universal.zip (ad-hoc signed: package.json mac.identity "-")
#   win: ErNation-<v>-win-x64.exe and .zip (exe icon and metadata edited, not signed:
#        package.json win.signExecutable false; there is no certificate)
# CI builds mac on macos-latest and win on windows-latest; locally both work on a Mac.
#
# Usage: sh desktop/scripts/release-build.sh <mac|win> <x.y.z>
set -eu
usage() { echo "Kullanım: sh desktop/scripts/release-build.sh <mac|win> <x.y.z>" >&2; exit 2; }
. "$(dirname "$0")/release-common.sh"
[ "$#" -eq 2 ] || usage
PLATFORM="$1"
VERSION="$2"
case "$PLATFORM" in mac | win) ;; *) usage ;; esac
check_version "$VERSION"

# npm ci sometimes skips the Electron download (postinstall); electron-builder needs the binary.
if [ ! -d "$DESKTOP/node_modules/electron/dist" ]; then
  node "$DESKTOP/node_modules/electron/install.js"
fi

META="--config.extraMetadata.version=$VERSION"
cd "$DESKTOP"
if [ "$PLATFORM" = mac ]; then
  rm -rf dist/mac-universal "dist/$(asset_mac "$VERSION")"
  npx electron-builder --mac zip --universal --publish never "$META"
  # Ad-hoc signed: codesign must accept the whole bundle, and the signature must be the
  # ad-hoc one (electron-builder may pick a keychain identity whose name contains "-").
  codesign --verify --deep --strict dist/mac-universal/ErNation.app
  codesign -dv dist/mac-universal/ErNation.app 2>&1 | grep -q '^Signature=adhoc$' || {
    echo "ErNation.app ad-hoc imzalı değil (anahtar zincirinden bir kimlik seçilmiş olabilir)." >&2
    exit 1
  }
  FILES="$(asset_mac "$VERSION")"
else
  rm -rf dist/win-unpacked "dist/$(asset_exe "$VERSION")" "dist/$(asset_zip "$VERSION")"
  npx electron-builder --win nsis zip --x64 --publish never "$META"
  FILES="$(asset_exe "$VERSION") $(asset_zip "$VERSION")"
fi
for f in $FILES; do
  [ -f "dist/$f" ] || { echo "Beklenen dosya yok: desktop/dist/$f" >&2; exit 1; }
  echo "desktop/dist/$f"
done
