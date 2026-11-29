# Shared by the release scripts (sourced, not run): paths, the repository and the
# three asset names of a version. POSIX sh; CI runs it on macOS, Windows (Git Bash) and Linux.
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DESKTOP="$ROOT/desktop"
REPO="ErtugrulGaziAKCAN/ernation"

# A plain x.y.z version, or a usage error.
check_version() {
  printf '%s\n' "$1" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || { echo "Geçersiz sürüm: '$1' (x.y.z bekleniyor)." >&2; usage; }
}

asset_mac() { echo "ErNation-$1-mac-universal.zip"; }
asset_exe() { echo "ErNation-$1-win-x64.exe"; }
asset_zip() { echo "ErNation-$1-win-x64.zip"; }
