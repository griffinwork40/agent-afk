#!/bin/bash
# Contract: build Agent AFK.app from the repo's existing brand assets.
# Requires: rsvg-convert (librsvg), iconutil (ships with Xcode CLT), sips.
# Usage: ./packaging/macos/build-app.sh [--out DIR]
#
# Produces: Agent AFK.app in the output directory (default: packaging/macos/build/).

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT_DIR="$REPO_ROOT/packaging/macos"
OUT_DIR="${1:-$SCRIPT_DIR/build}"

# ── preflight ────────────────────────────────────────────────────────
for cmd in rsvg-convert iconutil sips; do
  if ! command -v "$cmd" &>/dev/null; then
    echo "error: $cmd not found" >&2
    if [ "$cmd" = "rsvg-convert" ]; then
      echo "  install with: brew install librsvg" >&2
    fi
    exit 1
  fi
done

SVG="$REPO_ROOT/website/public/favicon.svg"
if [ ! -f "$SVG" ]; then
  echo "error: favicon.svg not found at $SVG" >&2
  exit 1
fi

# ── render icon ──────────────────────────────────────────────────────
ICONSET_DIR=$(mktemp -d)/AppIcon.iconset
mkdir -p "$ICONSET_DIR"

# macOS iconset requires these exact filenames and pixel sizes
echo "Rendering icon sizes from favicon.svg..."
for entry in \
  "icon_16x16.png:16" \
  "icon_16x16@2x.png:32" \
  "icon_32x32.png:32" \
  "icon_32x32@2x.png:64" \
  "icon_128x128.png:128" \
  "icon_128x128@2x.png:256" \
  "icon_256x256.png:256" \
  "icon_256x256@2x.png:512" \
  "icon_512x512.png:512" \
  "icon_512x512@2x.png:1024"; do
  name="${entry%%:*}"
  size="${entry##*:}"
  rsvg-convert -w "$size" -h "$size" "$SVG" -o "$ICONSET_DIR/$name"
done

echo "Creating .icns..."
ICNS_PATH="$ICONSET_DIR/../AppIcon.icns"
iconutil -c icns "$ICONSET_DIR" -o "$ICNS_PATH"

# ── assemble .app ────────────────────────────────────────────────────
APP_DIR="$OUT_DIR/Agent AFK.app"
rm -rf "$APP_DIR"
mkdir -p "$APP_DIR/Contents/MacOS"
mkdir -p "$APP_DIR/Contents/Resources"

cp "$SCRIPT_DIR/Info.plist"  "$APP_DIR/Contents/Info.plist"
cp "$SCRIPT_DIR/launch.sh"   "$APP_DIR/Contents/MacOS/launch"
chmod +x                     "$APP_DIR/Contents/MacOS/launch"
cp "$ICNS_PATH"              "$APP_DIR/Contents/Resources/AppIcon.icns"

# Cleanup temp
rm -rf "$(dirname "$ICONSET_DIR")"

echo ""
echo "✓ Built: $APP_DIR"
echo ""
echo "To install:"
echo "  cp -r \"$APP_DIR\" /Applications/"
echo ""
echo "Or drag it to your Applications folder in Finder."
