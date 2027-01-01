#!/bin/sh
# End-to-end test for scripts/install.sh. Uses the real nodejs.org and npm
# registry, and a throwaway HOME, so it needs a network but changes nothing.
#
# Usage: sh scripts/install.test.sh [expected Node major]
set -eu

SCRIPT="$(cd "$(dirname "$0")" && pwd)/install.sh"
WANT_MAJOR=${1:-}
OLD_VERSION=7.15.0
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
# A space and a quote: the launcher has to survive both.
HOME="$WORK/it's home"
mkdir "$HOME"
SHELL=/bin/bash
PATH=/usr/bin:/bin:/usr/sbin:/sbin
AFK_BROWSER_AUTO_INSTALL=0
# A custom npm prefix must not send the package somewhere else.
echo "prefix=$WORK/elsewhere" >"$WORK/npm-settings"
NPM_CONFIG_USERCONFIG="$WORK/npm-settings"
export HOME SHELL PATH AFK_BROWSER_AUTO_INSTALL NPM_CONFIG_USERCONFIG
unset XDG_CONFIG_HOME ZDOTDIR AFK_HOME 2>/dev/null || true
ROOT="$HOME/.local/share/agent-afk"
AFK="$HOME/.local/bin/afk"

pass() { printf 'ok: %s\n' "$1"; }
fail() { printf 'FAIL: %s\n' "$1" >&2; exit 1; }
version() { "$AFK" --version 2>/dev/null | head -n 1; }

sed '$d' "$SCRIPT" | sh
[ ! -e "$HOME/.local" ] || fail "a truncated script changed something"
pass "a truncated download does nothing"

mkdir -p "$HOME/.local/bin"
echo mine >"$AFK"
if sh "$SCRIPT" >/dev/null 2>&1; then fail "overwrote a foreign afk"; fi
[ "$(cat "$AFK")" = mine ] || fail "foreign afk was changed"
[ ! -e "$ROOT" ] || fail "refusal left files behind"
rm "$AFK"
pass "refuses to replace an afk it did not install"

sh -s -- --version "$OLD_VERSION" <"$SCRIPT"
[ "$(version)" = "$OLD_VERSION" ] || fail "expected $OLD_VERSION, got $(version)"
[ ! -e "$WORK/elsewhere" ] || fail "npm wrote to the custom prefix"
NODE_VERSION=$("$ROOT/node/bin/node" --version)
case "$NODE_VERSION" in
  "v$WANT_MAJOR"*) ;;
  *) fail "expected Node $WANT_MAJOR, got $NODE_VERSION" ;;
esac
"$ROOT/node/bin/node" -e '
  const D = require(process.argv[1]);
  if (new D(":memory:").prepare("select 1 x").get().x !== 1) process.exit(1);
' "$ROOT/node/lib/node_modules/agent-afk/node_modules/better-sqlite3" || fail "SQLite did not load"
pass "fresh install of $OLD_VERSION on $NODE_VERSION, native modules load"

# A stand-in for an outdated Node forces the swap, then npm fails.
mv "$ROOT/node/bin/node" "$ROOT/node/bin/node.real"
cat >"$ROOT/node/bin/node" <<'NODE_EOF'
#!/bin/sh
[ "$1" = --version ] && { echo v0.0.0; exit; }
exec "$0.real" "$@"
NODE_EOF
chmod +x "$ROOT/node/bin/node"
if sh "$SCRIPT" --version 0.0.0-missing >/dev/null 2>&1; then fail "a missing version reported success"; fi
[ "$("$ROOT/node/bin/node" --version)" = v0.0.0 ] || fail "previous Node was not restored"
[ "$(version)" = "$OLD_VERSION" ] || fail "previous afk was not restored"
pass "a failed upgrade restores the previous install"

sh "$SCRIPT" >/dev/null
[ "$("$ROOT/node/bin/node" --version)" = "$NODE_VERSION" ] || fail "Node was not replaced"
[ "$(version)" != "$OLD_VERSION" ] || fail "rerun did not update afk"
[ "$(cat "$HOME/.bashrc" "$HOME/.bash_profile" 2>/dev/null | grep -c 'local/bin')" = 1 ] || fail "PATH line count is not 1"
for leftover in "$ROOT"/.install.*; do
  [ ! -e "$leftover" ] || fail "left $leftover behind"
done
pass "rerunning updates Node and afk ($(version)) and adds PATH once"

mkdir -p "$HOME/.afk"
echo keep >"$HOME/.afk/keep"
sh "$SCRIPT" --uninstall
if [ -e "$ROOT" ] || [ -L "$AFK" ]; then fail "uninstall left files behind"; fi
[ -f "$HOME/.afk/keep" ] || fail "uninstall removed user data"
pass "uninstall removes the program and keeps ~/.afk"
