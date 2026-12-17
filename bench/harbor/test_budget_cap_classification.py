"""Tests for AfkAgent budget-cap classification via Harbor's real path.

Exercises AfkAgent._classify_exec_error (the same method Harbor calls on a
failed command) and _has_budget_error_event directly.  No Docker, no API key,
no running Harbor environment required.

The five cases requested in the follow-up review:
  (i)   Real budget error event alone -> AfkBudgetCapError
  (ii)  Chunk event whose content mentions BudgetExceededError / Budget ceiling
        reached, non-zero exit, no error event -> NOT AfkBudgetCapError
  (iii) Budget error event followed by a later rate-limit retry line
        -> AfkBudgetCapError (structural check wins regardless of position)
  (iv)  Rate-limit line only -> not AfkBudgetCapError
  (v)   Legacy plain-text classifier wording -> AfkBudgetCapError
"""
from __future__ import annotations

import json
import logging
from unittest.mock import MagicMock

import pytest

from bench.harbor.afk_agent import AfkAgent, AfkBudgetCapError
from harbor.agents.installed.base import ApiRateLimitError, NonZeroAgentExitCodeError


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _make_result(stdout: str, return_code: int = 1) -> MagicMock:
    r = MagicMock()
    r.stdout = stdout
    r.stderr = ""
    r.return_code = return_code
    return r


def _agent() -> AfkAgent:
    """Minimal AfkAgent instance with just enough state for _classify_exec_error."""
    from unittest.mock import patch
    from pathlib import Path

    mock_conn = MagicMock()
    mock_conn.api_key = "test-key"
    mock_conn.configured_base_url = None
    mock_conn.provider = None

    with patch.object(
        AfkAgent, "model_connection",
        new_callable=lambda: property(lambda self: mock_conn),
    ):
        agent = AfkAgent.__new__(AfkAgent)

    from bench.harbor.afk_config import validate_context_window
    agent._variant = "full"
    agent._max_turns = 100
    agent._effort = None
    agent._max_budget_usd = None
    agent._afk_version = None
    agent._context_window = None
    agent._last_done_metadata = None
    agent.logs_dir = Path("/tmp/test-budget-cap-logs")
    agent.environment_logs_dir = Path("/logs/agent")
    agent.model_name = None
    agent.options = None
    agent.logger = logging.getLogger("test.afk_agent")
    # Wire compiled patterns from the base class (AfkAgent has no ERROR_PATTERNS
    # override now; compiled patterns come from BaseInstalledAgent.ERROR_PATTERNS).
    import re
    from harbor.agents.installed.base import BaseInstalledAgent
    agent._compiled_error_patterns = [
        (re.compile(p.pattern, re.IGNORECASE), p.exception)
        for p in BaseInstalledAgent.ERROR_PATTERNS
    ]
    return agent


_BUDGET_EVENT = json.dumps({
    "type": "error",
    "error": {
        "name": "BudgetExceededError",
        "message": "Budget ceiling reached: $3.0891 cumulative >= $3.0000 limit",
    },
})

_CHUNK_WITH_BUDGET_TEXT = json.dumps({
    "type": "chunk",
    "chunk": {
        "type": "content",
        "content": (
            "I cannot continue because BudgetExceededError was raised "
            "and Budget ceiling reached the configured limit."
        ),
    },
})

_RATE_LIMIT_LINE = "Rate limit reached. Retrying in 2s..."

_LEGACY_PLAIN = (
    "Session stopped: cost ceiling reached ($3.1416 of $5.0000 limit)."
)


# ---------------------------------------------------------------------------
# Case (i): real budget error event alone -> AfkBudgetCapError
# ---------------------------------------------------------------------------

class TestCaseI:
    def test_budget_error_event_alone(self):
        agent = _agent()
        result = _make_result(_BUDGET_EVENT)
        exc = agent._classify_exec_error("afk chat ...", result)
        assert isinstance(exc, AfkBudgetCapError), (
            f"Expected AfkBudgetCapError, got {type(exc).__name__}"
        )


# ---------------------------------------------------------------------------
# Case (ii): chunk event mentioning budget text, no error event -> NOT budget
# ---------------------------------------------------------------------------

class TestCaseII:
    def test_chunk_with_budget_prose_not_classified_as_budget_cap(self):
        """Model prose inside a chunk event must never trigger AfkBudgetCapError.

        Harbor's _classify_exec_error (base.py:875) scans raw stdout+stderr with
        regex.  The old ERROR_PATTERNS approach matched 'BudgetExceededError'
        anywhere in the output, so a chunk whose content mentioned the error name
        would be misclassified.  The override uses structural JSON parsing and
        checks only lines where event.type == 'error'.
        """
        agent = _agent()
        result = _make_result(_CHUNK_WITH_BUDGET_TEXT)
        exc = agent._classify_exec_error("afk chat ...", result)
        assert not isinstance(exc, AfkBudgetCapError), (
            f"Chunk content must not trigger AfkBudgetCapError, got {type(exc).__name__}"
        )


# ---------------------------------------------------------------------------
# Case (iii): budget error event then later rate-limit line -> AfkBudgetCapError
# ---------------------------------------------------------------------------

class TestCaseIII:
    def test_budget_event_wins_over_later_rate_limit(self):
        """Structural check fires before base-class regex scan.

        Harbor's base _classify_exec_error picks the furthest-ending match
        (base.py:901), so a rate-limit line appearing after the budget event
        in the output would be chosen by the base matcher.  The override checks
        for the budget event first and returns before the base scan runs.
        """
        stdout = _BUDGET_EVENT + "\n" + _RATE_LIMIT_LINE
        agent = _agent()
        result = _make_result(stdout)
        exc = agent._classify_exec_error("afk chat ...", result)
        assert isinstance(exc, AfkBudgetCapError), (
            f"Budget event must win over later rate-limit line, got {type(exc).__name__}"
        )


# ---------------------------------------------------------------------------
# Case (iv): rate-limit line only -> ApiRateLimitError, not budget
# ---------------------------------------------------------------------------

class TestCaseIV:
    def test_rate_limit_only(self):
        agent = _agent()
        result = _make_result(_RATE_LIMIT_LINE)
        exc = agent._classify_exec_error("afk chat ...", result)
        assert isinstance(exc, ApiRateLimitError), (
            f"Expected ApiRateLimitError, got {type(exc).__name__}"
        )
        assert not isinstance(exc, AfkBudgetCapError)


# ---------------------------------------------------------------------------
# Case (v): legacy plain-text classifier line -> AfkBudgetCapError
# ---------------------------------------------------------------------------

class TestCaseV:
    def test_legacy_plain_text(self):
        """src/cli/errors/classifier.ts:120 phrase triggers AfkBudgetCapError
        even when no stream-json error event is present (older afk versions or
        non-stream-json paths).
        """
        agent = _agent()
        result = _make_result(_LEGACY_PLAIN)
        exc = agent._classify_exec_error("afk chat ...", result)
        assert isinstance(exc, AfkBudgetCapError), (
            f"Legacy plain-text must trigger AfkBudgetCapError, got {type(exc).__name__}"
        )


# ---------------------------------------------------------------------------
# Case (vi): chunk containing _LEGACY_PLAIN + rate-limit line -> NOT budget
# ---------------------------------------------------------------------------

_CHUNK_WITH_LEGACY_PLAIN = json.dumps({
    "type": "chunk",
    "chunk": {
        "type": "content",
        "content": _LEGACY_PLAIN,
    },
})


class TestCaseVI:
    def test_chunk_with_legacy_plain_and_rate_limit_not_budget_cap(self):
        """Chunk event whose content contains _LEGACY_PLAIN, followed by a
        rate-limit line, must NOT be classified as AfkBudgetCapError.

        _BUDGET_CAP_PLAIN_RE must only match non-JSON lines; the phrase inside
        a JSON chunk event is model prose and must not trigger the override.
        The expected type matches what the rate-limit-only test (TestCaseIV)
        asserts: ApiRateLimitError.
        """
        stdout = _CHUNK_WITH_LEGACY_PLAIN + "\n" + _RATE_LIMIT_LINE
        agent = _agent()
        result = _make_result(stdout)
        exc = agent._classify_exec_error("afk chat ...", result)
        assert not isinstance(exc, AfkBudgetCapError), (
            f"Chunk quoting legacy plain text must not be AfkBudgetCapError, got {type(exc).__name__}"
        )
        assert isinstance(exc, ApiRateLimitError), (
            f"Expected ApiRateLimitError, got {type(exc).__name__}"
        )

    def test_chunk_with_legacy_plain_alone_not_budget_cap(self):
        """Chunk event whose content contains _LEGACY_PLAIN, with no other
        output, must NOT be classified as AfkBudgetCapError.

        Without a following rate-limit line there is no matching ERROR_PATTERNS
        entry, so the base class falls through to NonZeroAgentExitCodeError
        (or its subclass); the invariant is simply that it is not AfkBudgetCapError.
        """
        agent = _agent()
        result = _make_result(_CHUNK_WITH_LEGACY_PLAIN)
        exc = agent._classify_exec_error("afk chat ...", result)
        assert not isinstance(exc, AfkBudgetCapError), (
            f"Chunk quoting legacy plain text alone must not be AfkBudgetCapError, got {type(exc).__name__}"
        )


# ---------------------------------------------------------------------------
# _has_budget_error_event unit tests
# ---------------------------------------------------------------------------

class TestHasBudgetErrorEvent:
    def _check(self, output: str) -> bool:
        from bench.harbor.afk_agent import _has_budget_error_event
        return _has_budget_error_event(output)

    def test_true_for_real_event(self):
        assert self._check(_BUDGET_EVENT) is True

    def test_false_for_chunk_with_budget_text(self):
        assert self._check(_CHUNK_WITH_BUDGET_TEXT) is False

    def test_false_for_empty(self):
        assert self._check("") is False

    def test_false_for_plain_text(self):
        assert self._check(_LEGACY_PLAIN) is False

    def test_false_for_done_event(self):
        done = json.dumps({
            "type": "done",
            "metadata": {"totalCostUsd": 1.23},
        })
        assert self._check(done) is False

    def test_true_even_with_surrounding_lines(self):
        output = "some plain line\n" + _BUDGET_EVENT + "\nanother line"
        assert self._check(output) is True

    def test_false_for_error_event_different_name(self):
        event = json.dumps({
            "type": "error",
            "error": {"name": "NetworkError", "message": "ECONNREFUSED"},
        })
        assert self._check(event) is False

    def test_false_for_truncated_json(self):
        # A line that starts with { but is not valid JSON (truncated event)
        assert self._check('{"type":"error","error":{"name":"BudgetExceeded') is False


# ---------------------------------------------------------------------------
# Item 1 — U+2028 / U+2029 / U+0085 inside a chunk line must not split the
# record and cause a false AfkBudgetCapError when a rate-limit line follows.
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("sep,name", [
    ("\u2028", "U+2028"),
    ("\u2029", "U+2029"),
    ("\u0085", "U+0085"),
])
class TestUnicodeSeparatorsInChunk:
    def _chunk_line(self, sep: str) -> str:
        """Build a chunk JSON line whose content contains the raw separator
        before _LEGACY_PLAIN — the way JS JSON.stringify emits it."""
        obj = {
            "type": "chunk",
            "chunk": {
                "type": "content",
                "content": f"some preamble{sep}{_LEGACY_PLAIN}",
            },
        }
        line = json.dumps(obj, ensure_ascii=False)
        # Verify the raw character actually survived serialisation.
        assert sep in line, f"ensure_ascii=False must leave {name!r} raw"
        return line

    def test_unicode_sep_chunk_then_rate_limit_is_rate_limit_error(
        self, sep: str, name: str
    ) -> None:
        """Chunk line with raw Unicode line-separator before _LEGACY_PLAIN,
        followed by _RATE_LIMIT_LINE, must classify as ApiRateLimitError —
        not AfkBudgetCapError."""
        stdout = self._chunk_line(sep) + "\n" + _RATE_LIMIT_LINE
        agent = _agent()
        result = _make_result(stdout)
        exc = agent._classify_exec_error("afk chat ...", result)
        assert isinstance(exc, ApiRateLimitError), (
            f"[{name}] Expected ApiRateLimitError, got {type(exc).__name__}"
        )
        assert not isinstance(exc, AfkBudgetCapError), (
            f"[{name}] Must not be AfkBudgetCapError"
        )


class TestUnicodeSeparatorInBudgetEvent:
    def test_budget_event_with_raw_u2028_in_message(self) -> None:
        """A real BudgetExceededError event whose message contains a raw
        U+2028 must still classify as AfkBudgetCapError."""
        obj = {
            "type": "error",
            "error": {
                "name": "BudgetExceededError",
                "message": "Budget ceiling\u2028reached: $3.00 >= $3.00 limit",
            },
        }
        line = json.dumps(obj, ensure_ascii=False)
        assert "\u2028" in line
        agent = _agent()
        result = _make_result(line)
        exc = agent._classify_exec_error("afk chat ...", result)
        assert isinstance(exc, AfkBudgetCapError), (
            f"Expected AfkBudgetCapError, got {type(exc).__name__}"
        )


# ---------------------------------------------------------------------------
# Item 2 — deeply nested JSON object must not raise; must classify correctly.
# ---------------------------------------------------------------------------

def _deep_nested_line(depth: int = 100_000) -> str:
    """Build a deeply-nested JSON object line that triggers RecursionError
    inside json.loads."""
    return '{"a":' * depth + "1" + "}" * depth


class TestDeepNestedJson:
    def test_deep_nested_then_rate_limit_is_rate_limit_error(self) -> None:
        """Deeply nested JSON line followed by _RATE_LIMIT_LINE must classify
        as ApiRateLimitError with no exception raised."""
        stdout = _deep_nested_line() + "\n" + _RATE_LIMIT_LINE
        agent = _agent()
        result = _make_result(stdout)
        exc = agent._classify_exec_error("afk chat ...", result)
        assert isinstance(exc, ApiRateLimitError), (
            f"Expected ApiRateLimitError, got {type(exc).__name__}"
        )
        assert not isinstance(exc, AfkBudgetCapError)

    def test_deep_nested_then_budget_event_is_budget_cap_error(self) -> None:
        """Deeply nested JSON line followed by a real BudgetExceededError
        event must classify as AfkBudgetCapError with no exception raised."""
        stdout = _deep_nested_line() + "\n" + _BUDGET_EVENT
        agent = _agent()
        result = _make_result(stdout)
        exc = agent._classify_exec_error("afk chat ...", result)
        assert isinstance(exc, AfkBudgetCapError), (
            f"Expected AfkBudgetCapError, got {type(exc).__name__}"
        )


# ---------------------------------------------------------------------------
# Round 3 — a chunk line Harbor cut mid-event (unparseable, starts with '{')
# must not reach the legacy plain-text regex.
# ---------------------------------------------------------------------------

class TestTruncatedChunkLine:
    def _truncated_chunk(self) -> str:
        line = json.dumps({
            "type": "chunk",
            "chunk": {"type": "content", "content": f"quoting: {_LEGACY_PLAIN} and more"},
        })
        cut = line[: line.index(_LEGACY_PLAIN) + len(_LEGACY_PLAIN)]
        with pytest.raises(ValueError):
            json.loads(cut)
        return cut

    def test_truncated_chunk_then_rate_limit_is_rate_limit_error(self) -> None:
        stdout = self._truncated_chunk() + "\n" + _RATE_LIMIT_LINE
        exc = _agent()._classify_exec_error("afk chat ...", _make_result(stdout))
        assert isinstance(exc, ApiRateLimitError), type(exc).__name__
        assert not isinstance(exc, AfkBudgetCapError)

    def test_legacy_line_still_wins_after_truncated_chunk(self) -> None:
        stdout = self._truncated_chunk() + "\nafk: error: " + _LEGACY_PLAIN
        exc = _agent()._classify_exec_error("afk chat ...", _make_result(stdout))
        assert isinstance(exc, AfkBudgetCapError), type(exc).__name__
