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
    "$HOME/.volta/bin/afk"; do
    if [ -x "$candidate" ]; then
      echo "$candidate"; return 0
    fi
  done

  # nvm: active version lives under versions/node/<version>/bin/
  # fnm: active version lives under node-versions/<version>/installation/bin/

  # nvm glob probe
  for candidate in "$HOME"/.nvm/versions/node/*/bin/afk; do
    if [ -x "$candidate" ]; then echo "$candidate"; return 0; fi
  done
  # fnm glob probe
  for candidate in "${FNM_DIR:-$HOME/.local/share/fnm}"/node-versions/*/installation/bin/afk \
                   "$HOME/Library/Application Support/fnm"/node-versions/*/installation/bin/afk; do
    if [ -x "$candidate" ]; then echo "$candidate"; return 0; fi
  done

  return 1
}

AFK_BIN=$(resolve_afk) || {
  osascript -e '
    display dialog "afk not found.\n\nInstall with:\n  curl -fsSL https://agentafk.com/install.sh | bash" ¬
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

# History: Finding #1 (HIGH security) — `local` keyword was used bare inside
# a `case` branch (not a function), which is a bashism that fails on strict
# POSIX shells. Warp logic extracted into a helper function.
launch_warp() {
  local afk_bin="$1"
  # Warp deep-link URI passes the command directly; falls back to open -a Warp if encoding fails
  local encoded_cmd
  encoded_cmd=$(python3 -c "import urllib.parse,sys; print(urllib.parse.quote(sys.argv[1]))" "$afk_bin" 2>/dev/null) || encoded_cmd=""
  if [ -n "$encoded_cmd" ]; then
    open "warp://action/new_tab?command=${encoded_cmd}"
  else
    # URI encoding failed (no python3 or scheme changed). Open Warp and
    # type the command via System Events keystrokes so the REPL always starts.
    open -a Warp
    sleep 1
    osascript - "$afk_bin" <<'APPLESCRIPT'
on run argv
  set afkPath to item 1 of argv
  tell application "System Events"
    tell process "Warp"
      keystroke afkPath
      key code 36
    end tell
  end tell
end run
APPLESCRIPT
  fi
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
    -- iTerm2 ≥3.3 supports `create window with default profile command`.
    -- Older versions raise AppleScript error -1708; fall back to `do script`
    -- which opens a tab in the current/new window instead.
    try
      create window with default profile command afkPath
    on error
      tell current window
        create tab with default profile
        tell current session of current tab
          write text afkPath
        end tell
      end tell
    end try
  end tell
end run
APPLESCRIPT
    ;;
  warp)
    # History: Finding #2 (HIGH correctness) — Warp branch unconditionally
    # fell through to an osascript notification even on deep-link success.
    # Notification now displays only when the deep-link URI is unavailable.
    launch_warp "$AFK_BIN"
    ;;
  ghostty)
    # History: Finding #6 (MEDIUM api-compat) — Ghostty does not support -e via
    # `open -a`. Use its CLI if available, fall back to open without -e.
    if command -v ghostty &>/dev/null; then
      ghostty -e "$AFK_BIN" &
    else
      # Ghostty does not accept a command via 'open -a'; user must run afk manually
      open -a Ghostty
      osascript - "$AFK_BIN" <<'APPLESCRIPT'
on run argv
  set afkPath to item 1 of argv
  display notification "Run: " & afkPath with title "Agent AFK" subtitle "Type in new window:"
end run
APPLESCRIPT
    fi
    ;;
  kitty)
    # History: kitty ignores --args in .app bundle mode; -e is the
    # correct flag for running a command in a new kitty instance.
    open -a kitty -n --args -e "$AFK_BIN"
    ;;
  alacritty)
    # Alacritty removed -e in v0.13.0; --command is the stable flag
    open -a Alacritty --args --command "$AFK_BIN"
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
