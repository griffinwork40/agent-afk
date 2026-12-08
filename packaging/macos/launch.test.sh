#!/bin/bash
# Tests for packaging/macos/launch.sh and build-app.sh
# Run with: bash packaging/macos/launch.test.sh
# These tests use only bash builtins and do not require bats/shunit2.

set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PASS=0
FAIL=0

assert_eq() {
  local desc="$1" expected="$2" actual="$3"
  if [ "$expected" = "$actual" ]; then
    echo "  PASS: $desc"
    PASS=$((PASS + 1))
  else
    echo "  FAIL: $desc"
    echo "    expected: $expected"
    echo "    actual:   $actual"
    FAIL=$((FAIL + 1))
  fi
}

assert_exit() {
  local desc="$1" expected_code="$2"
  shift 2
  set +e
  "$@" >/dev/null 2>&1
  local actual_code=$?
  set -e
  assert_eq "$desc" "$expected_code" "$actual_code"
}

echo "=== build-app.sh argument parsing ==="

assert_exit "unknown flag exits 1" 1 bash "$SCRIPT_DIR/build-app.sh" --bogus
assert_exit "--out with no value exits 1" 1 bash "$SCRIPT_DIR/build-app.sh" --out

echo ""
echo "=== syntax check ==="
assert_exit "build-app.sh syntax" 0 bash -n "$SCRIPT_DIR/build-app.sh"
assert_exit "launch.sh syntax" 0 bash -n "$SCRIPT_DIR/launch.sh"

echo ""
echo "=== detect_terminal: TERM_PROGRAM hints ==="
# Extract detect_terminal function in isolation (no top-level side effects)
_detect_terminal_src=$(sed -n '/^detect_terminal()/,/^}/p' "$SCRIPT_DIR/launch.sh")

result=$(TERM_PROGRAM=iTerm.app bash -c "
  ${_detect_terminal_src}
  detect_terminal
" 2>/dev/null) || true
assert_eq "TERM_PROGRAM=iTerm.app → iterm" "iterm" "$result"

result=$(TERM_PROGRAM=WarpTerminal bash -c "
  ${_detect_terminal_src}
  detect_terminal
" 2>/dev/null) || true
assert_eq "TERM_PROGRAM=WarpTerminal → warp" "warp" "$result"

result=$(bash -c "
  ${_detect_terminal_src}
  detect_terminal
" 2>/dev/null) || true
# Without TERM_PROGRAM and no /Applications/*.app present in test env, falls back to 'terminal'
# Accept any non-empty string (the function always returns something)
if [ -n "$result" ]; then
  echo "  PASS: detect_terminal returns non-empty without TERM_PROGRAM"
  PASS=$((PASS + 1))
else
  echo "  FAIL: detect_terminal returned empty string"
  FAIL=$((FAIL + 1))
fi

echo ""
echo "=== Results ==="
echo "  Passed: $PASS"
echo "  Failed: $FAIL"
[ "$FAIL" -eq 0 ]
