#!/bin/bash
# Contract: launcher for Agent AFK.app — opens the afk REPL in the user's
# preferred terminal emulator. .app bundles inherit a minimal PATH, so we
# probe common install locations for the afk binary.

set -euo pipefail

resolve_afk() {
  # 1. Try the user's login shell environment
  local found
  found=$(bash -lc 'command -v afk 2>/dev/null' 2>/dev/null) || true
  if [ -n "$found" ] && [ -x "$found" ]; then
    echo "$found"; return 0
  fi

  # 2. Probe common install locations
  local candidate
  for candidate in \
    /opt/homebrew/bin/afk \
    /usr/local/bin/afk \
    "$HOME/.local/bin/afk" \
    "$HOME/.npm-global/bin/afk" \
    "$HOME/.volta/bin/afk" \
    "$HOME/.nvm/current/bin/afk" \
    "$HOME/.fnm/current/bin/afk"; do
    if [ -x "$candidate" ]; then
      echo "$candidate"; return 0
    fi
  done

  return 1
}

AFK_BIN=$(resolve_afk) || {
  osascript -e '
    display dialog "afk not found.\n\nInstall with:\n  npm install -g agent-afk" ¬
      buttons {"OK"} default button "OK" ¬
      with title "Agent AFK" with icon stop'
  exit 1
}

# Detect the user's preferred terminal emulator (check running apps first,
# then fall back to what's installed). Preference order mirrors popularity
# among macOS power users; Terminal.app is the universal fallback.
detect_terminal() {
  # If launched from inside a terminal already, prefer that one
  if [ -n "${TERM_PROGRAM:-}" ]; then
    case "$TERM_PROGRAM" in
      iTerm.app)   echo "iterm";   return ;;
      WarpTerminal) echo "warp";   return ;;
      Apple_Terminal) echo "terminal"; return ;;
    esac
  fi

  # Check what's installed
  if [ -d "/Applications/iTerm.app" ]; then echo "iterm"; return; fi
  if [ -d "/Applications/Warp.app" ]; then echo "warp"; return; fi
  if [ -d "/Applications/Ghostty.app" ]; then echo "ghostty"; return; fi
  if [ -d "/Applications/kitty.app" ]; then echo "kitty"; return; fi
  if [ -d "/Applications/Alacritty.app" ]; then echo "alacritty"; return; fi

  echo "terminal"
}

TERM_APP=$(detect_terminal)

# History: Finding #1 (HIGH security) — AFK_BIN was interpolated bare inside
# osascript heredocs ("${AFK_BIN}"), allowing a path containing double-quotes
# or backslashes to break out of the AppleScript string and execute arbitrary
# AppleScript. All osascript invocations now pass AFK_BIN as a positional argv
# argument via `osascript - "$AFK_BIN" <<'DELIM'` (single-quoted delimiter
# suppresses shell expansion) so the path never enters AppleScript source.

case "$TERM_APP" in
  iterm)
    osascript - "$AFK_BIN" <<'APPLESCRIPT'
on run argv
  set afkPath to item 1 of argv
  tell application "iTerm"
    activate
    create window with default profile command afkPath
  end tell
end run
APPLESCRIPT
    ;;
  warp)
    # History: Finding #2 (HIGH security) — the original used keystroke injection
    # via System Events to type the command into Warp, which is a race condition
    # (delay-dependent, can misfire if the user types) and an escalation vector.
    # Warp supports `warp-cli` or simply opening with a command argument.
    # Fall back to opening Warp and letting the user type the command, with a
    # notification of what to run.
    open -a Warp
    osascript - "$AFK_BIN" <<'APPLESCRIPT'
on run argv
  set afkPath to item 1 of argv
  display notification "Run: " & afkPath with title "Agent AFK" subtitle "Warp opened"
end run
APPLESCRIPT
    ;;
  ghostty)
    # History: Finding #6 (MEDIUM api-compat) — Ghostty does not support -e via
    # `open -a`. Use its CLI if available, fall back to open without -e.
    if command -v ghostty &>/dev/null; then
      ghostty -e "$AFK_BIN" &
    else
      open -a Ghostty
      osascript - "$AFK_BIN" <<'APPLESCRIPT'
on run argv
  set afkPath to item 1 of argv
  display notification "Run: " & afkPath with title "Agent AFK" subtitle "Ghostty opened"
end run
APPLESCRIPT
    fi
    ;;
  kitty)
    # kitty supports positional command arguments via open -a
    open -a kitty --args "$AFK_BIN"
    ;;
  alacritty)
    open -a Alacritty --args -e "$AFK_BIN"
    ;;
  *)
    # Terminal.app — pass AFK_BIN as an argv argument to the osascript
    # runner so it is never interpolated into AppleScript source.
    osascript - "$AFK_BIN" <<'APPLESCRIPT'
on run argv
  set afkPath to item 1 of argv
  tell application "Terminal"
    activate
    do script afkPath
  end tell
end run
APPLESCRIPT
    ;;
esac
