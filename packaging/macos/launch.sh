#!/bin/bash
# Contract: launcher for Agent AFK.app — opens the afk REPL in Terminal.app.
# .app bundles inherit a minimal PATH, so we probe common install locations.

set -euo pipefail

resolve_afk() {
  # 1. Try the user's login shell environment
  local shell_rc=""
  case "${SHELL:-/bin/zsh}" in
    */zsh)  shell_rc="$HOME/.zshrc" ;;
    */bash) shell_rc="$HOME/.bashrc" ;;
  esac
  if [ -n "$shell_rc" ] && [ -f "$shell_rc" ]; then
    # Source in a subshell to avoid side-effects
    local found
    found=$(bash -lc 'command -v afk 2>/dev/null' 2>/dev/null) || true
    if [ -n "$found" ] && [ -x "$found" ]; then
      echo "$found"; return 0
    fi
  fi

  # 2. Probe common locations
  local candidate
  for candidate in \
    /usr/local/bin/afk \
    /opt/homebrew/bin/afk \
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

# Open a new Terminal.app window running the REPL
osascript <<EOF
tell application "Terminal"
  activate
  do script "${AFK_BIN}"
end tell
EOF
