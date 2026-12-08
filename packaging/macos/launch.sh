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

case "$TERM_APP" in
  iterm)
    osascript <<EOF
tell application "iTerm"
  activate
  set newWindow to (create window with default profile command "${AFK_BIN}")
end tell
EOF
    ;;
  warp)
    osascript <<EOF
tell application "Warp"
  activate
end tell
delay 0.5
tell application "System Events"
  tell process "Warp"
    keystroke "t" using command down
    delay 0.3
    keystroke "${AFK_BIN}"
    key code 36
  end tell
end tell
EOF
    ;;
  ghostty)
    open -a Ghostty --args -e "${AFK_BIN}"
    ;;
  kitty)
    open -a kitty --args -e "${AFK_BIN}"
    ;;
  alacritty)
    open -a Alacritty --args -e "${AFK_BIN}"
    ;;
  *)
    osascript <<EOF
tell application "Terminal"
  activate
  do script "${AFK_BIN}"
end tell
EOF
    ;;
esac
