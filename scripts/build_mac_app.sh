#!/usr/bin/env bash
# Build AutoClipper.app and AutoClipper.dmg on a Mac, from the committed files.
#
#   bash scripts/build_mac_app.sh
#
# Needs macOS 14 or newer and Apple's free Command Line Tools (xcode-select --install). Everything
# else is downloaded and checked, into ~/Library/Caches/AutoClipper-build. The result is in dist/.
#
# Works with the bash 3.2 that ships with macOS. The build itself is scripts/package_macos.py.

set -eu

# Keep in step with scripts/package_windows.py and scripts/package_macos.py (a test checks it).
UV_VERSION="0.13.1"
UV_SHA256_ARM64="cfe454573412ff7380d15fc7dae5997ab53ffce72fce0a78e91ddbc84001acd2"
UV_SHA256_X86_64="bb7b805bdcf3d0bc8c74ceb94569e6b3e8aa35bd492acdbb9d46bf46d9d4ff6b"

fail() { printf 'ERROR: %s\n' "$1" >&2; exit 1; }

[ "$(uname -s)" = "Darwin" ] || fail "This builds the Mac app, so it only runs on a Mac."
[ "$(sw_vers -productVersion | cut -d. -f1)" -ge 14 ] || fail "AutoClipper needs macOS 14 or newer."
xcrun --find swiftc >/dev/null 2>&1 ||
    fail "Install Apple's Command Line Tools first: xcode-select --install"

# The Mac's own chip, also from a Terminal that runs in Rosetta.
if [ "$(sysctl -n hw.optional.arm64 2>/dev/null || echo 0)" = "1" ]; then
    TRIPLE="aarch64-apple-darwin"
    UV_SHA256="$UV_SHA256_ARM64"
else
    TRIPLE="x86_64-apple-darwin"
    UV_SHA256="$UV_SHA256_X86_64"
fi

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CACHE="$HOME/Library/Caches/AutoClipper-build"
UV="$CACHE/uv-$UV_VERSION-$TRIPLE/uv"
mkdir -p "$CACHE"

if [ ! -x "$UV" ]; then
    echo "Downloading uv $UV_VERSION..."
    ARCHIVE="$CACHE/uv.tar.gz"
    curl -fL --retry 3 --progress-bar -o "$ARCHIVE" \
        "https://github.com/astral-sh/uv/releases/download/$UV_VERSION/uv-$TRIPLE.tar.gz"
    echo "$UV_SHA256  $ARCHIVE" | shasum -a 256 -c - >/dev/null || fail "The uv download is damaged. Run this again."
    mkdir -p "$CACHE/unpacked"
    tar -xzf "$ARCHIVE" -C "$CACHE/unpacked"
    mkdir -p "$(dirname "$UV")"
    mv "$CACHE/unpacked/uv-$TRIPLE/uv" "$UV"
fi

# The build's own Python and caches: nothing on this Mac is changed or needed.
export UV_CACHE_DIR="$CACHE/uv-cache"
export UV_PYTHON_INSTALL_DIR="$CACHE/python"
export UV_PYTHON_INSTALL_BIN=0
export UV_PYTHON_PREFERENCE=only-managed
export UV_NO_CONFIG=1
export UV_SYSTEM_CERTS=1

cd "$ROOT"
exec "$UV" run --no-project --python 3.12 python scripts/package_macos.py --cache-dir "$CACHE" "$@"
