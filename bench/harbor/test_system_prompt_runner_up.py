"""Prompt-eval fixtures for the runner-up / alternative-clause rule.

Verifies that system-prompt.md's decision-commitment section:
  1. Requires the agent to name the runner-up when multiple viable fixes exist.
  2. Permits omitting the alternative clause when only one viable fix exists.
  3. Keeps the runner-up clause and the menu prohibition non-conflicting.

These are static text-extraction tests — no live model calls, no Docker.
Run with:
    python -m pytest bench/harbor/test_system_prompt_runner_up.py -v
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

REPO_ROOT = Path(__file__).parents[2]


@pytest.fixture(scope="session")
def commitment_section() -> str:
    """Extract the '## Decision commitment' section from system-prompt.md.

    Reads the file inside the fixture so that a missing system-prompt.md
    raises a named FAILED test rather than a collection-time FileNotFoundError
    that bypasses this guard entirely.

    Fails with a clear pytest message instead of a bare module-level assert,
    so a renamed heading produces a named FAILED test rather than a collection
    ERROR.
    """
    prompt_path = REPO_ROOT / "system-prompt.md"
    if not prompt_path.exists():
        pytest.fail(
            f"system-prompt.md not found at {prompt_path}; "
            "ensure you are running from a valid checkout."
        )
    system_prompt = prompt_path.read_text()
    match = re.search(
        r"## Decision commitment\s+([\s\S]+?)(?=\n## |\Z)",
        system_prompt,
    )
    if not match:
        pytest.fail(
            "Could not locate '## Decision commitment' section in system-prompt.md"
        )
    return match.group(1)


def _bullet_containing(section: str, pattern: str) -> str | None:
    """Return the first bullet line in *section* that matches *pattern*."""
    for line in section.splitlines():
        if re.search(pattern, line):
            return line
    return None


# ---------------------------------------------------------------------------
# Finding 2 — alternative-clause format: multi-fix case
# ---------------------------------------------------------------------------

class TestRunnerUpClauseMultipleFixes:
    """When multiple viable fixes exist the agent must name the runner-up."""

    def test_runner_up_bullet_exists(self, commitment_section: str):
        """The bullet that governs the runner-up clause is present."""
        bullet = _bullet_containing(commitment_section, r"runner-up|alternative.*beat|strongest alternative")
        assert bullet is not None, (
            "No bullet found in '## Decision commitment' that mentions naming the "
            "runner-up / strongest alternative."
        )

    def test_multiple_fixes_triggers_alternative_clause(self, commitment_section: str):
        """The bullet must condition the alternative clause on multiple viable fixes."""
        bullet = _bullet_containing(commitment_section, r"runner-up|alternative.*beat|strongest alternative")
        assert bullet is not None, (
            "No bullet found in '## Decision commitment' that mentions naming the "
            "runner-up / strongest alternative."
        )
        # Must contain some conditional language scoping it to multiple-fix situations
        assert re.search(
            r"multiple viable|when multiple|if multiple|multiple.*fix",
            bullet,
            re.IGNORECASE,
        ), (
            "Runner-up bullet must be conditional on multiple viable fixes existing; "
            f"got: {bullet!r}"
        )


# ---------------------------------------------------------------------------
# Finding 2 — alternative-clause format: single-fix escape
# ---------------------------------------------------------------------------

class TestRunnerUpClauseSingleFix:
    """When only one viable fix exists the alternative clause must be omittable."""

    def test_single_fix_escape_present(self, commitment_section: str):
        """The bullet must explicitly permit omitting the clause for a single fix."""
        bullet = _bullet_containing(commitment_section, r"runner-up|alternative.*beat|strongest alternative")
        assert bullet is not None, (
            "No bullet found in '## Decision commitment' that mentions naming the "
            "runner-up / strongest alternative."
        )
        assert re.search(
            r"only one viable|omit.*alternative|if only one|single.*viable",
            bullet,
            re.IGNORECASE,
        ), (
            "Runner-up bullet must include an escape for the single-viable-fix case; "
            f"got: {bullet!r}"
        )


# ---------------------------------------------------------------------------
# Finding 3 — menu prohibition vs runner-up clause: non-conflicting
# ---------------------------------------------------------------------------

class TestMenuProhibitionVsRunnerUp:
    """The menu prohibition (line ~143) and the runner-up clause must coexist
    without logical contradiction.  A clarifying note distinguishing them is
    required."""

    def test_menu_prohibition_bullet_exists(self, commitment_section: str):
        bullet = _bullet_containing(commitment_section, r"menu of fixes|present a menu")
        assert bullet is not None, (
            "Could not find the menu-prohibition bullet in '## Decision commitment'."
        )

    def test_runner_up_bullet_distinct_from_menu(self, commitment_section: str):
        """The runner-up bullet must include language that distinguishes it from
        presenting a menu (the accountability / post-commit framing)."""
        bullet = _bullet_containing(commitment_section, r"runner-up|alternative.*beat|strongest alternative")
        assert bullet is not None, (
            "No bullet found in '## Decision commitment' that mentions naming the "
            "runner-up / strongest alternative."
        )
        assert re.search(
            r"not a menu|distinct from.*menu|accountability|after committing",
            bullet,
            re.IGNORECASE,
        ), (
            "Runner-up bullet should clarify it is not a menu (post-commit accountability); "
            f"got: {bullet!r}"
        )

    def test_menu_prohibition_does_not_mention_runner_up(self, commitment_section: str):
        """The menu-prohibition bullet itself should NOT be modified to absorb the
        runner-up logic — the two bullets must remain separate."""
        menu_bullet = _bullet_containing(commitment_section, r"menu of fixes|present a menu")
        assert menu_bullet is not None, (
            "Could not find the menu-prohibition bullet in '## Decision commitment'."
        )
        # The menu bullet should not contain runner-up language (they're separate)
        assert not re.search(
            r"runner-up|strongest alternative",
            menu_bullet,
            re.IGNORECASE,
        ), (
            "Menu-prohibition bullet should stay focused on menus, not absorb "
            f"runner-up language; got: {menu_bullet!r}"
        )
