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
DMG=false
OUT_DIR=""

# History: Finding #3 (HIGH correctness) — the original `for arg in "$@"` loop
# used a bare `*` catch-all, so `--out /tmp/build` set OUT_DIR to "--out" on
# the first iteration and then overwrote it with "/tmp/build" only by luck of
# ordering. Proper --out parsing requires consuming the next positional.
while [ $# -gt 0 ]; do
  case "$1" in
    --zip)
      ZIP=true
      shift
      ;;
    --dmg)
      DMG=true
      shift
      ;;
    --out)
      if [ $# -lt 2 ]; then
        echo "error: --out requires a directory argument" >&2
        exit 1
      fi
      OUT_DIR="$2"
      shift 2
      ;;
    --out=*)
      OUT_DIR="${1#--out=}"
      shift
      ;;
    *)
      echo "error: unknown argument: $1" >&2
      echo "usage: $0 [--zip] [--dmg] [--out DIR]" >&2
      exit 1
      ;;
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
# History: Finding #5 (MEDIUM security) — mktemp dir was left world-readable.
TMPDIR_ROOT=$(mktemp -d)
chmod 700 "$TMPDIR_ROOT"
ICONSET_DIR="$TMPDIR_ROOT/AppIcon.iconset"
mkdir -p "$ICONSET_DIR"

# Invariant: macOS iconset requires these exact filenames and pixel sizes.
# History: Finding #4 (HIGH correctness) — the original list was missing
# icon_64x64 and icon_64x64@2x entries that some macOS versions expect.
echo "Rendering icon sizes from favicon.svg..."
for entry in \
  "icon_16x16.png:16" \
  "icon_16x16@2x.png:32" \
  "icon_32x32.png:32" \
  "icon_32x32@2x.png:64" \
  "icon_64x64.png:64" \
  "icon_64x64@2x.png:128" \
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
  # Invariant: png2icns maps each PNG to an icns resource type by PIXEL size
  # and exits 1 on a duplicate type. Pass exactly one PNG per size.
  # History: passing @2x slots too (16@2x=32px, 128@2x=256px, 256@2x=512px)
  # collided with the @1x files, failed the v7.7.0 and v7.8.0 publish runs,
  # and skipped their GitHub Releases.
  png2icns "$ICNS_PATH" \
    "$ICONSET_DIR/icon_16x16.png" \
    "$ICONSET_DIR/icon_32x32.png" \
    "$ICONSET_DIR/icon_128x128.png" \
    "$ICONSET_DIR/icon_256x256.png" \
    "$ICONSET_DIR/icon_512x512.png" \
    "$ICONSET_DIR/icon_512x512@2x.png"
fi

# ── assemble .app ────────────────────────────────────────────────────
APP_DIR="$OUT_DIR/Agent AFK.app"
rm -rf "$APP_DIR"
mkdir -p "$APP_DIR/Contents/MacOS"
mkdir -p "$APP_DIR/Contents/Resources"

# History: Finding #3 (HIGH correctness) — CFBundleVersion was hardcoded
# 1.0.0 in Info.plist. Stamp the placeholder with the real version from
# package.json so Finder, mdls and system_profiler report the correct version.
AFK_VERSION=$(node -e "process.stdout.write(require('$REPO_ROOT/package.json').version)")
sed "s/__AFK_VERSION__/$AFK_VERSION/g" "$SCRIPT_DIR/Info.plist" > "$APP_DIR/Contents/Info.plist"
cp "$SCRIPT_DIR/launch.sh"   "$APP_DIR/Contents/MacOS/launch"
chmod +x                     "$APP_DIR/Contents/MacOS/launch"
cp "$ICNS_PATH"              "$APP_DIR/Contents/Resources/AppIcon.icns"

# Cleanup temp
rm -rf "$TMPDIR_ROOT"

echo ""
echo "✓ Built: $APP_DIR"

# ── ad-hoc codesign ─────────────────────────────────────────────────
# Invariant: sign BEFORE zipping/DMG so both archives carry the signed bundle.
# Without a signature, macOS Gatekeeper blocks the .app on first launch.
# Ad-hoc signing (no Apple Developer ID) clears the quarantine gate for
# locally-built bundles. Full notarization requires a paid Developer ID
# certificate and is not yet implemented.
if command -v codesign &>/dev/null; then
  echo "Ad-hoc signing Agent AFK.app..."
  codesign --force --deep --sign - "$APP_DIR"
  echo "✓ Signed (ad-hoc)"
else
  echo "⚠ codesign not found — .app is unsigned; Gatekeeper will block it"
fi
echo ""
echo "Note: This build uses ad-hoc signing. For distribution outside this"
echo "machine, the .app needs a Developer ID signature and notarization."
echo "See: https://support.apple.com/en-us/102445"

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

# ── DMG creation ─────────────────────────────────────────────────────
# Contract: --dmg requires hdiutil (macOS-only). Creates a compressed
# read-only DMG with the .app and an Applications symlink so the user
# can drag-to-install.
if [ "$DMG" = true ]; then
  if ! command -v hdiutil &>/dev/null; then
    echo "error: hdiutil not found (macOS only)" >&2
    exit 1
  fi
  DMG_STAGE=$(mktemp -d)
  chmod 700 "$DMG_STAGE"
  cp -r "$APP_DIR" "$DMG_STAGE/"
  ln -s /Applications "$DMG_STAGE/Applications"
  DMG_PATH="$OUT_DIR/Agent-AFK.dmg"
  hdiutil create \
    -volname "Agent AFK" \
    -srcfolder "$DMG_STAGE" \
    -ov \
    -format UDZO \
    "$DMG_PATH"
  rm -rf "$DMG_STAGE"
  echo "✓ DMG: $DMG_PATH"
fi
