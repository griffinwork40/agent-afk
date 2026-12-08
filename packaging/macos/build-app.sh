#!/bin/bash
# Contract: build Agent AFK.app from the repo's existing brand assets.
# Requires: rsvg-convert (librsvg). On macOS uses iconutil; on Linux uses
# png2icns (icnsutils). Pass --zip to produce a .zip alongside the .app.
#
# Usage: ./packaging/macos/build-app.sh [--zip] [--out DIR]
# Produces: Agent AFK.app in the output directory (default: packaging/macos/build/).

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT_DIR="$REPO_ROOT/packaging/macos"
ZIP=false
OUT_DIR=""

for arg in "$@"; do
  case "$arg" in
    --zip) ZIP=true ;;
    *)     OUT_DIR="$arg" ;;
  esac
done
OUT_DIR="${OUT_DIR:-$SCRIPT_DIR/build}"

# ── preflight ────────────────────────────────────────────────────────
if ! command -v rsvg-convert &>/dev/null; then
  echo "error: rsvg-convert not found" >&2
  if [ "$(uname)" = "Darwin" ]; then
    echo "  install with: brew install librsvg" >&2
  else
    echo "  install with: apt-get install librsvg2-bin" >&2
  fi
  exit 1
fi

# icns tool: iconutil on macOS, png2icns on Linux
if command -v iconutil &>/dev/null; then
  ICNS_TOOL="iconutil"
elif command -v png2icns &>/dev/null; then
  ICNS_TOOL="png2icns"
else
  echo "error: neither iconutil (macOS) nor png2icns (icnsutils) found" >&2
  exit 1
fi

SVG="$REPO_ROOT/website/public/favicon.svg"
if [ ! -f "$SVG" ]; then
  echo "error: favicon.svg not found at $SVG" >&2
  exit 1
fi

# ── render icon ──────────────────────────────────────────────────────
TMPDIR_ROOT=$(mktemp -d)
ICONSET_DIR="$TMPDIR_ROOT/AppIcon.iconset"
mkdir -p "$ICONSET_DIR"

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

echo "Creating .icns via $ICNS_TOOL..."
ICNS_PATH="$TMPDIR_ROOT/AppIcon.icns"
if [ "$ICNS_TOOL" = "iconutil" ]; then
  iconutil -c icns "$ICONSET_DIR" -o "$ICNS_PATH"
else
  # png2icns accepts individual PNGs (subset of sizes it supports)
  png2icns "$ICNS_PATH" \
    "$ICONSET_DIR/icon_16x16.png" \
    "$ICONSET_DIR/icon_32x32.png" \
    "$ICONSET_DIR/icon_128x128.png" \
    "$ICONSET_DIR/icon_256x256.png" \
    "$ICONSET_DIR/icon_512x512.png"
fi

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
rm -rf "$TMPDIR_ROOT"

echo ""
echo "✓ Built: $APP_DIR"

if [ "$ZIP" = true ]; then
  ZIP_PATH="$OUT_DIR/Agent-AFK.app.zip"
  (cd "$OUT_DIR" && zip -qr "Agent-AFK.app.zip" "Agent AFK.app")
  echo "✓ Zipped: $ZIP_PATH"
fi

echo ""
echo "To install:"
echo "  cp -r \"$APP_DIR\" /Applications/"
echo ""
echo "Or drag it to your Applications folder in Finder."
