# Agent AFK — macOS App Wrapper

This directory contains the scripts and assets needed to build and run
`Agent AFK.app` — a native macOS `.app` bundle that launches the `afk`
REPL in your preferred terminal emulator.

## Building

```bash
# From the repo root:
bash packaging/macos/build-app.sh          # build only
bash packaging/macos/build-app.sh --zip    # build + zip for distribution
```

Output lands in `packaging/macos/build/`.

## Installing

```bash
cp -r "packaging/macos/build/Agent AFK.app" /Applications/
```

Or drag `Agent AFK.app` from Finder into your Applications folder.

## Gatekeeper bypass

Release `.dmg` and `.zip` files are built on a macOS runner
(`.github/workflows/macos-app.yml`) and are **ad-hoc signed only**: no
Developer ID, no notarization. macOS Gatekeeper blocks them on first launch
with:

> "Agent AFK.app" can't be opened because Apple cannot check it for
> malicious software.

### Option A — Open Anyway (one-time)

1. Double-click `Agent AFK.app` and dismiss the warning.
2. Open **System Settings → Privacy & Security**, scroll down, and click
   **Open Anyway** next to the "Agent AFK" message.
3. Confirm in the dialog that appears.

On macOS 14 and earlier, right-click (or Control-click) the app and choose
**Open** instead. macOS remembers the override; later launches work normally.

### Option B — Remove the quarantine attribute

```bash
xattr -dr com.apple.quarantine "/Applications/Agent AFK.app"
```

Run this once after copying the app to `/Applications/`. No dialog
appears on subsequent launches.

### Why ad-hoc signing is not enough for downloads

Locally-built bundles (`build-app.sh` on macOS) receive an ad-hoc
signature (`codesign --sign -`) which satisfies Gatekeeper for bundles
you built yourself. Downloaded archives carry a `com.apple.quarantine`
extended attribute that Gatekeeper enforces more strictly — an ad-hoc
signature does **not** satisfy it. Full bypass requires either the
right-click method above or `xattr -dr`.

Distribution-grade signing (Apple Developer ID + notarization) is not
yet implemented. Track progress in the issue tracker.
