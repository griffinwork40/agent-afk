#!/bin/sh
# Agent AFK installer for macOS and Linux.
#
#   curl -fsSL https://agentafk.com/install.sh | bash
#   curl -fsSL https://agentafk.com/install.sh | bash -s -- --version 7.16.0
#   curl -fsSL https://agentafk.com/install.sh | bash -s -- --uninstall
#
# Contract: needs only a POSIX shell, tar, a SHA-256 tool, and curl or wget.
# No sudo, Homebrew, Node.js, npm, or git. It writes to three places:
#   ~/.local/share/agent-afk   private Node.js, the agent-afk npm package, launcher
#   ~/.local/bin/afk           symlink to that launcher
#   your shell startup file    one PATH line, only if ~/.local/bin is not on PATH
# An existing Node.js is never touched. Saved data in ~/.afk is never touched.
#
# The layout is also known to src/utils/standalone-install.ts; change both.
set -eu

# Tried in order. Node 26 builds for Linux link libatomic.so.1, which stock
# Debian, Ubuntu and Fedora images lack; Node 24 does not need it.
NODE_MAJORS="26 24"
NODE_DIST="https://nodejs.org/dist"
PATH_MARK="# added by the Agent AFK installer"

say() { printf '%s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

usage() {
  say "Usage: install.sh [--version <x.y.z>] [--no-modify-path] [--uninstall]"
}

download() { # url, output file
  if have curl; then
    curl --proto '=https' --tlsv1.2 -fsSL --retry 3 --connect-timeout 20 -o "$2" "$1"
  else
    wget -q -O "$2" "$1"
  fi
}

sha256_of() {
  if have sha256sum; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d ' ' -f 1
}

# True when ~/.local/bin/afk is absent or is the symlink this script made.
launcher_slot_is_ours() {
  [ -L "$BIN_LINK" ] && [ "$(readlink "$BIN_LINK")" = "$LAUNCHER" ] && return 0
  [ ! -e "$BIN_LINK" ] && [ ! -L "$BIN_LINK" ]
}

detect_platform() {
  case "$(uname -s)" in
    Darwin) OS=darwin ;;
    Linux) OS=linux ;;
    *) die "this installer supports macOS and Linux. On Windows, see https://docs.agentafk.com/installation" ;;
  esac
  case "$(uname -m)" in
    arm64 | aarch64) ARCH=arm64 ;;
    x86_64 | amd64) ARCH=x64 ;;
    *) die "unsupported CPU: $(uname -m). Install Node.js yourself, then run: npm install -g agent-afk" ;;
  esac
  # A shell running under Rosetta reports x86_64 on Apple silicon.
  if [ "$OS" = darwin ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || true)" = 1 ]; then
    ARCH=arm64
  fi
  if [ "$OS" = linux ]; then
    for musl in /lib/ld-musl-*; do
      [ -e "$musl" ] || continue
      die "Alpine and other musl systems have no official Node.js build. Install Node.js and npm with your package manager, then run: npm install -g agent-afk"
    done
  fi
}

# Download, verify and unpack the newest Node of one major into $TMP/node.
# Returns 1 if that build cannot run on this machine; dies on a bad download.
fetch_node() {
  base="$NODE_DIST/latest-v$1.x"
  download "$base/SHASUMS256.txt" "$TMP/sums" || die "could not reach nodejs.org"
  line=$(grep -E "^[0-9a-f]{64}  node-v$1\.[0-9]+\.[0-9]+-$OS-$ARCH\.tar\.gz\$" "$TMP/sums") || return 1
  want=${line%% *}
  archive=${line##* }
  NODE_VERSION=${archive#node-}
  NODE_VERSION=${NODE_VERSION%%-*}

  if [ -x "$NODE_DIR/bin/node" ] && [ "$("$NODE_DIR/bin/node" --version 2>/dev/null || true)" = "$NODE_VERSION" ]; then
    NODE_IS_CURRENT=1
    return 0
  fi

  say "Downloading a private copy of Node.js $NODE_VERSION..."
  download "$base/$archive" "$TMP/$archive" || die "could not download $archive"
  got=$(sha256_of "$TMP/$archive")
  [ "$got" = "$want" ] || die "checksum mismatch for $archive (expected $want, got $got)"
  rm -rf "$TMP/node"
  mkdir "$TMP/node"
  tar -xzf "$TMP/$archive" -C "$TMP/node" --strip-components=1 || die "could not unpack $archive"
  rm -f "$TMP/$archive"
  "$TMP/node/bin/node" --version >/dev/null 2>"$TMP/node-error" || return 1
}

select_node() {
  for major in $NODE_MAJORS; do
    # Note: `set -e` is off inside fetch_node here, so it checks each step.
    if fetch_node "$major"; then return 0; fi
    say "Node.js $major does not run on this system; trying an older release."
  done
  if [ -s "$TMP/node-error" ]; then cat "$TMP/node-error" >&2; fi
  die "no supported Node.js build runs on this system"
}

# Runs on every exit. Until COMMITTED=1, puts the previous Node and afk back.
cleanup() {
  status=$?
  trap - EXIT INT TERM HUP
  if [ "$COMMITTED" = 0 ] && [ "$SWAPPED" = 1 ]; then
    rm -rf "$NODE_DIR"
    if [ -d "$TMP/node.previous" ]; then
      mv "$TMP/node.previous" "$NODE_DIR"
      warn "install failed; the previous version was restored"
    fi
  fi
  rm -rf "$TMP"
  exit "$status"
}

write_launcher() {
  mkdir -p "$ROOT/bin" "$BIN_DIR"
  # The private Node goes last on PATH: afk's own tools can find node and npx,
  # but any Node.js the user installed still wins.
  cat >"$LAUNCHER.tmp" <<LAUNCHER_EOF
#!/bin/sh
root='$ROOT_QUOTED'
PATH="\${PATH:-/usr/bin:/bin}:\$root/node/bin"
export PATH
exec "\$root/node/bin/node" "\$root/node/lib/node_modules/agent-afk/dist/cli.mjs" "\$@"
LAUNCHER_EOF
  chmod 755 "$LAUNCHER.tmp"
  mv -f "$LAUNCHER.tmp" "$LAUNCHER"
}

install_package() {
  say "Installing agent-afk ($VERSION). This also downloads a browser for web tools and can take a few minutes..."
  # Invariant: npm runs against the final directory, never a staging one.
  # agent-afk's postinstall can rewrite the macOS service definition using the
  # path it runs from. --prefix overrides a custom prefix in ~/.npmrc.
  # stdin is closed because under `curl | bash` it is this script.
  PATH="$NODE_DIR/bin:$PATH" "$NODE_DIR/bin/node" \
    "$NODE_DIR/lib/node_modules/npm/bin/npm-cli.js" install -g \
    --prefix "$NODE_DIR" --allow-scripts=agent-afk,better-sqlite3 \
    --no-audit --no-fund --no-update-notifier --loglevel=error \
    "agent-afk@$VERSION" </dev/null || die "npm could not install agent-afk@$VERSION"
}

startup_file() {
  case "${SHELL:-}" in
    */zsh) say "${ZDOTDIR:-$HOME}/.zshrc" ;;
    */fish) say "${XDG_CONFIG_HOME:-$HOME/.config}/fish/conf.d/agent-afk.fish" ;;
    */bash)
      if [ "$OS" = linux ]; then say "$HOME/.bashrc"; return; fi
      # macOS terminals open login shells, which read only the first of these.
      for rc in "$HOME/.bash_profile" "$HOME/.bash_login" "$HOME/.profile"; do
        if [ -f "$rc" ]; then say "$rc"; return; fi
      done
      say "$HOME/.bash_profile"
      ;;
    *) say "$HOME/.profile" ;;
  esac
}

ensure_path() {
  case ":$PATH:" in *":$BIN_DIR:"*) return 0 ;; esac
  # Single quotes are deliberate: the startup file expands $HOME, not us.
  # shellcheck disable=SC2016
  case "${SHELL:-}" in
    */fish) line='fish_add_path "$HOME/.local/bin"' ;;
    *) line='export PATH="$HOME/.local/bin:$PATH"' ;;
  esac
  NEEDS_NEW_SHELL=1
  rc=$(startup_file)
  if [ "$MODIFY_PATH" = 0 ]; then
    say "Add this line to your shell startup file: $line"
    return 0
  fi
  if [ -f "$rc" ] && grep -qF "$PATH_MARK" "$rc"; then return 0; fi
  if mkdir -p "$(dirname "$rc")" && printf '\n%s\n%s\n' "$PATH_MARK" "$line" >>"$rc"; then
    say "Added ~/.local/bin to your PATH in $rc"
  else
    warn "could not update $rc. Add this line yourself: $line"
  fi
}

uninstall() {
  if [ ! -d "$ROOT" ]; then
    say "No Agent AFK install found in $ROOT."
    return 0
  fi
  for unit in "$HOME/Library/LaunchAgents/com.afk."*.plist "${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/"*afk*.service; do
    [ -e "$unit" ] || continue
    if grep -qF "$ROOT" "$unit"; then
      die "a background service still uses this install ($unit). Run 'afk service uninstall telegram' and 'afk service uninstall daemon' first."
    fi
  done
  if [ -L "$BIN_LINK" ] && launcher_slot_is_ours; then rm -f "$BIN_LINK"; fi
  rm -rf "$ROOT"
  say "Removed Agent AFK. Your settings and sessions are still in ~/.afk."
}

main() {
  VERSION=latest
  MODIFY_PATH=1
  ACTION=install
  while [ $# -gt 0 ]; do
    case "$1" in
      --version)
        [ $# -ge 2 ] || die "--version needs a value"
        VERSION=$2
        shift
        ;;
      --no-modify-path) MODIFY_PATH=0 ;;
      --uninstall) ACTION=uninstall ;;
      -h | --help) usage; return 0 ;;
      *) usage >&2; die "unknown option: $1" ;;
    esac
    shift
  done
  case "$VERSION" in
    '' | *[!0-9A-Za-z.+-]*) die "invalid version: $VERSION" ;;
  esac

  case "${HOME:-}" in
    /?*) ;;
    *) die "HOME must be set to an absolute path" ;;
  esac
  ROOT="$HOME/.local/share/agent-afk"
  ROOT_QUOTED=$(printf '%s' "$ROOT" | sed "s/'/'\\\\''/g")
  NODE_DIR="$ROOT/node"
  LAUNCHER="$ROOT/bin/afk"
  BIN_DIR="$HOME/.local/bin"
  BIN_LINK="$BIN_DIR/afk"

  if [ "$ACTION" = uninstall ]; then uninstall; return 0; fi

  detect_platform
  have curl || have wget || die "curl or wget is required"
  have tar || die "tar is required"
  have sha256sum || have shasum || die "sha256sum or shasum is required"
  launcher_slot_is_ours || die "$BIN_LINK already exists and was not created by this installer. Remove it first (if it came from npm: npm uninstall -g agent-afk), then run this again."
  other_afk=$(command -v afk 2>/dev/null || true)
  if [ "$other_afk" = "$BIN_LINK" ]; then other_afk=; fi

  # Inside ROOT so that moving Node into place is a rename on one filesystem.
  mkdir -p "$ROOT"
  TMP=$(mktemp -d "$ROOT/.install.XXXXXX")
  SWAPPED=0
  COMMITTED=0
  NODE_IS_CURRENT=0
  NEEDS_NEW_SHELL=0
  trap cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM HUP

  select_node
  if [ "$NODE_IS_CURRENT" = 0 ]; then
    if [ -d "$NODE_DIR" ]; then mv "$NODE_DIR" "$TMP/node.previous"; fi
    SWAPPED=1
    mv "$TMP/node" "$NODE_DIR"
  fi
  write_launcher
  install_package
  installed=$("$LAUNCHER" --version 2>/dev/null | head -n 1) || true
  [ -n "$installed" ] || die "afk was installed but did not start"
  COMMITTED=1
  ln -sf "$LAUNCHER" "$BIN_LINK"

  say ""
  say "Agent AFK $installed is installed."
  ensure_path
  if [ -n "$other_afk" ]; then
    warn "another afk is already installed at $other_afk. To keep only this one, run: npm uninstall -g agent-afk"
  fi
  # On macOS /usr/bin/git exists even without the developer tools and opens a
  # popup when run, so ask xcode-select instead of running git.
  if ! have git || { [ "$OS" = darwin ] && [ "$(command -v git)" = /usr/bin/git ] && ! xcode-select -p >/dev/null 2>&1; }; then
    warn "git was not found. afk works without it, but worktrees and other git features will not."
  fi
  if [ "$NEEDS_NEW_SHELL" = 1 ]; then
    say "Open a new terminal, then run: afk"
  else
    say "To start, run: afk"
  fi
}

# Last line on purpose: a partly downloaded script defines functions and exits.
main "$@"
