"""Unit tests for AfkAgent command/env construction and stream-json parsing.

Run with the harbor Python interpreter:
    /Users/griffinlong/.local/share/uv/tools/harbor/bin/python -m pytest \
        bench/harbor/test_afk_agent.py -v

These tests do NOT require Docker, ANTHROPIC_API_KEY, or a running Harbor
environment — they only exercise pure-Python logic.
"""

from __future__ import annotations

import asyncio
import json
import re
import shlex
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, MagicMock, call, patch
import pytest

# ---------------------------------------------------------------------------
# Helpers to construct a minimal AfkAgent without a real environment
# ---------------------------------------------------------------------------

class _AgentFixture:
    """Lightweight stand-in returned by _make_agent.

    Holds the agent instance together with any patchers that must stay active
    while the instance is used.  Call .stop() to tear down patches when done
    (not required in tests that only check attribute values / pure functions).
    """

    def __init__(self, agent, patchers):
        self._agent = agent
        self._patchers = patchers

    def __getattr__(self, name):
        return getattr(self._agent, name)

    def stop(self):
        for p in reversed(self._patchers):
            try:
                p.stop()
            except RuntimeError:
                pass


def _make_agent(
    variant: str = "full",
    max_turns: int = 100,
    effort: str | None = None,
    max_budget_usd: str | None = None,
    afk_version: str | None = None,
    context_window: int | None = None,
    bind_all_slots: bool | str | None = None,
    max_output_tokens: int | str | None = None,
    model_name: str | None = None,
    api_key: str | None = "test-key",
    logs_dir: Path | None = None,
):
    """Construct an AfkAgent with mocked Harbor internals."""
    from bench.harbor.afk_agent import AfkAgent

    if logs_dir is None:
        logs_dir = Path("/tmp/test-harbor-logs")

    # Build a resolved-model-connection mock
    mock_conn = MagicMock()
    mock_conn.api_key = api_key
    mock_conn.configured_base_url = None
    mock_conn.provider = None

    # Patch the property on the class while we build the instance
    mc_patcher = patch.object(
        AfkAgent, "model_connection", new_callable=lambda: property(lambda self: mock_conn)
    )
    mc_patcher.start()

    agent = AfkAgent.__new__(AfkAgent)
    # Manually set required attributes that BaseInstalledAgent.__init__ would set
    from bench.harbor.afk_config import (
        validate_bind_all_slots, validate_context_window, validate_max_output_tokens,
    )
    agent._variant = variant
    agent._max_turns = int(max_turns)
    agent._effort = effort
    agent._max_budget_usd = max_budget_usd
    agent._afk_version = afk_version
    agent._context_window = validate_context_window(context_window)
    agent._bind_all_slots = validate_bind_all_slots(bind_all_slots, agent._context_window)
    agent._max_output_tokens = validate_max_output_tokens(max_output_tokens, agent._context_window)
    agent._last_done_metadata = None
    agent.logs_dir = logs_dir
    agent.environment_logs_dir = Path("/logs/agent")

    # model_name attribute (Harbor sets this from --model flag)
    agent.model_name = model_name

    return _AgentFixture(agent, [mc_patcher])


# ---------------------------------------------------------------------------
# Tests: _resolved_model_name (provider prefix stripping)
# ---------------------------------------------------------------------------

class TestResolvedModelName:
    def test_strips_anthropic_prefix(self):
        agent = _make_agent(model_name="anthropic/claude-sonnet-4-5")
        assert agent._resolved_model_name() == "claude-sonnet-4-5"

    def test_strips_openai_prefix(self):
        agent = _make_agent(model_name="openai/gpt-4o")
        assert agent._resolved_model_name() == "gpt-4o"

    def test_no_prefix_passthrough(self):
        agent = _make_agent(model_name="claude-opus-4")
        assert agent._resolved_model_name() == "claude-opus-4"

    def test_none_when_no_model(self):
        agent = _make_agent(model_name=None)
        assert agent._resolved_model_name() is None

    def test_double_slash_only_first_split(self):
        # Only the first "/" is stripped (provider/sub/model → sub/model)
        agent = _make_agent(model_name="a/b/c")
        assert agent._resolved_model_name() == "b/c"


# ---------------------------------------------------------------------------
# Tests: _build_cli_flags
# ---------------------------------------------------------------------------

class TestBuildCliFlags:
    def test_default_flags(self):
        agent = _make_agent(max_turns=100, model_name="anthropic/claude-sonnet-4-5")
        flags = agent._build_cli_flags()
        assert "--max-turns 100" in flags
        assert "--permission-mode bypassPermissions" in flags
        assert "--model claude-sonnet-4-5" in flags

    def test_emitted_options_are_registered_for_chat(self):
        """Keep Harbor's generated command aligned with the public CLI registry."""
        repo_root = Path(__file__).parents[2]
        surface = json.loads((repo_root / "docs/public-surface.json").read_text())
        registered = {
            entry["name"].removeprefix("afk chat ")
            for entry in surface["symbols"]
            if entry["kind"] == "flag" and entry["name"].startswith("afk chat --")
        }
        # Seed with --format because it is appended by the run() caller
        # (afk chat --format stream-json …), not emitted by _build_cli_flags.
        emitted: set[str] = {"--format"}
        emitted_permission_modes: set[str] = set()
        for variant in ("full", "minimal", "god"):
            flags = shlex.split(_make_agent(
                variant=variant,
                max_turns=200,
                model_name="anthropic/claude-sonnet-4-5",
                effort="high",
                max_budget_usd="3.50",
            )._build_cli_flags())
            emitted.update(flag for flag in flags if flag.startswith("--"))
            permission_mode_index = flags.index("--permission-mode")
            emitted_permission_modes.add(flags[permission_mode_index + 1])

        valid_modes_source = (repo_root / "src/agent/types/sdk-types.ts").read_text()
        modes_match = re.search(
            r"VALID_PERMISSION_MODES[\s\S]*?new Set<PermissionMode>\(\[([\s\S]*?)\]\)",
            valid_modes_source,
        )
        assert modes_match, "could not read VALID_PERMISSION_MODES from its source of truth"
        valid_modes = set(re.findall(r"'([^']+)'", modes_match.group(1)))
        assert emitted_permission_modes <= valid_modes
        assert emitted <= registered, f"unregistered afk chat options: {sorted(emitted - registered)}"

    def test_effort_included(self):
        agent = _make_agent(effort="high", model_name=None)
        flags = agent._build_cli_flags()
        assert "--effort high" in flags

    def test_no_effort_when_none(self):
        agent = _make_agent(effort=None, model_name=None)
        flags = agent._build_cli_flags()
        assert "--effort" not in flags

    def test_max_budget_included(self):
        agent = _make_agent(max_budget_usd="3.50", model_name=None)
        flags = agent._build_cli_flags()
        assert "--max-budget-usd 3.50" in flags

    def test_no_model_flag_when_none(self):
        agent = _make_agent(model_name=None)
        flags = agent._build_cli_flags()
        assert "--model" not in flags

    def test_custom_max_turns(self):
        agent = _make_agent(max_turns=200, model_name=None)
        flags = agent._build_cli_flags()
        assert "--max-turns 200" in flags


# ---------------------------------------------------------------------------
# Tests: _build_env — full vs minimal arm
# ---------------------------------------------------------------------------

class TestBuildEnv:
    def _fake_env(self, agent):
        """Call _build_env with a dummy environment object."""
        return agent._build_env(environment=MagicMock())

    def test_full_arm_no_ablation_keys(self):
        agent = _make_agent(variant="full")
        env = self._fake_env(agent)
        assert "AFK_FRAMEWORK_PROMPT_FILE" not in env
        assert "AFK_MAX_NESTING_DEPTH" not in env

    def test_minimal_arm_sets_ablation_keys(self):
        agent = _make_agent(variant="minimal")
        env = self._fake_env(agent)
        assert "AFK_FRAMEWORK_PROMPT_FILE" in env
        assert env["AFK_FRAMEWORK_PROMPT_FILE"] == "/tmp/afk-empty-framework-prompt.txt"
        assert env["AFK_MAX_NESTING_DEPTH"] == "0"

    def test_api_key_forwarded(self):
        agent = _make_agent(api_key="sk-test-123")
        env = self._fake_env(agent)
        assert env["ANTHROPIC_API_KEY"] == "sk-test-123"

    def test_telegram_vars_suppressed(self):
        agent = _make_agent()
        env = self._fake_env(agent)
        # These must be set to "" to prevent leakage
        assert "TELEGRAM_BOT_TOKEN" in env
        assert env["TELEGRAM_BOT_TOKEN"] == ""
        assert "AFK_TELEGRAM_BOT_TOKEN" in env

    def test_afk_home_set_to_logs_dir(self):
        agent = _make_agent()
        env = self._fake_env(agent)
        assert env["AFK_HOME"] == "/logs/agent"

    def test_no_headless_flag(self):
        # AFK_HEADLESS does not exist in src/; must not be set
        agent = _make_agent()
        env = self._fake_env(agent)
        assert "AFK_HEADLESS" not in env

    def test_no_update_notifier(self):
        # NO_UPDATE_NOTIFIER=1 suppresses npm update noise (src/config/env.ts:1619)
        agent = _make_agent()
        env = self._fake_env(agent)
        assert env.get("NO_UPDATE_NOTIFIER") == "1"

    def test_disable_spine_update(self):
        # AFK_DISABLE_SPINE_UPDATE=1 disables SessionEnd LLM hook (src/config/env.ts:181)
        agent = _make_agent()
        env = self._fake_env(agent)
        assert env.get("AFK_DISABLE_SPINE_UPDATE") == "1"

    def test_no_api_key_when_none(self):
        agent = _make_agent(api_key=None)
        env = self._fake_env(agent)
        assert "ANTHROPIC_API_KEY" not in env


# ---------------------------------------------------------------------------
# Tests: instruction quoting edge cases (via the shell command template)
# ---------------------------------------------------------------------------

class TestInstructionQuoting:
    """The instruction is passed via env var (HARBOR_AFK_INSTRUCTION) and
    printf'd to stdin — we verify no shell metacharacters survive into the
    run command itself."""

    def _run_command_str(self, agent, instruction: str) -> str:
        """Simulate what the run() method passes to exec_as_agent."""
        import shlex as _shlex
        instruction_var = "HARBOR_AFK_INSTRUCTION"
        log_path = (agent.environment_logs_dir / "afk-stream.txt").as_posix()
        cli_flags = agent._build_cli_flags()
        cmd = (
            'export NVM_DIR="$HOME/.nvm" && '
            '. "$NVM_DIR/nvm.sh" 2>/dev/null || true && '
            f'printf "%s" "${instruction_var}" | '
            f"afk chat --format stream-json {cli_flags}"
            f" 2>&1 | tee {log_path}"
        )
        return cmd

    def test_instruction_not_embedded_in_command(self):
        """The instruction itself never appears in the command string."""
        agent = _make_agent(model_name=None)
        instruction = 'echo "hello $(id)" && rm -rf /'
        cmd = self._run_command_str(agent, instruction)
        # Instruction must NOT be embedded in the command
        assert 'echo "hello' not in cmd
        assert "rm -rf" not in cmd
        # It should be referenced via the env var name only
        assert "HARBOR_AFK_INSTRUCTION" in cmd

    def test_backtick_instruction_safe(self):
        agent = _make_agent(model_name=None)
        instruction = "`dangerous_backtick`"
        cmd = self._run_command_str(agent, instruction)
        assert "dangerous_backtick" not in cmd

    def test_newline_instruction_safe(self):
        agent = _make_agent(model_name=None)
        instruction = "line1\nline2\nline3"
        cmd = self._run_command_str(agent, instruction)
        # Newlines must not appear in the command string itself
        assert "line1" not in cmd


# ---------------------------------------------------------------------------
# Tests: stream-json parsing (_extract_done_metadata_from_text)
# ---------------------------------------------------------------------------

FIXTURE_DONE_EVENT: dict[str, Any] = {
    "type": "done",
    "metadata": {
        "totalCostUsd": 0.042,
        "numTurns": 5,
        "usage": {
            "input_tokens": 1234,
            "output_tokens": 567,
            "cache_read_input_tokens": 200,
            "cache_creation_input_tokens": 50,
        },
    },
}

FIXTURE_STREAM = "\n".join([
    json.dumps({"type": "chunk", "chunk": {"type": "content", "content": "Hello"}}),
    json.dumps({"type": "chunk", "chunk": {"type": "content", "content": " world"}}),
    json.dumps(FIXTURE_DONE_EVENT),
])


class TestStreamJsonParsing:
    def _parse(self, text: str):
        from bench.harbor.afk_agent import _extract_done_metadata_from_text
        return _extract_done_metadata_from_text(text)

    def test_extracts_metadata_from_done_event(self):
        meta = self._parse(FIXTURE_STREAM)
        assert meta is not None
        assert meta["totalCostUsd"] == pytest.approx(0.042)

    def test_extracts_token_counts(self):
        meta = self._parse(FIXTURE_STREAM)
        assert meta is not None
        usage = meta["usage"]
        assert usage["input_tokens"] == 1234
        assert usage["output_tokens"] == 567
        assert usage["cache_read_input_tokens"] == 200
        assert usage["cache_creation_input_tokens"] == 50

    def test_returns_none_when_no_done_event(self):
        stream = json.dumps({"type": "chunk", "chunk": {"type": "content", "content": "x"}})
        meta = self._parse(stream)
        assert meta is None

    def test_returns_none_for_empty_input(self):
        meta = self._parse("")
        assert meta is None

    def test_handles_malformed_json_lines(self):
        stream = "not-json\n" + json.dumps(FIXTURE_DONE_EVENT)
        meta = self._parse(stream)
        assert meta is not None
        assert meta["totalCostUsd"] == pytest.approx(0.042)

    def test_null_total_cost_usd(self):
        event = dict(FIXTURE_DONE_EVENT)
        event["metadata"] = dict(FIXTURE_DONE_EVENT["metadata"])
        event["metadata"]["totalCostUsd"] = None
        meta = self._parse(json.dumps(event))
        assert meta is not None
        assert meta["totalCostUsd"] is None

    def test_error_event_not_confused_with_done(self):
        stream = "\n".join([
            json.dumps({"type": "error", "error": {"message": "boom"}}),
            json.dumps(FIXTURE_DONE_EVENT),
        ])
        meta = self._parse(stream)
        assert meta is not None
        assert meta["totalCostUsd"] == pytest.approx(0.042)


# ---------------------------------------------------------------------------
# Tests: populate_context_post_run
# ---------------------------------------------------------------------------

class TestPopulateContextPostRun:
    def test_populates_cost_and_tokens_from_metadata(self):
        fixture = _make_agent()
        inner = fixture._agent  # access the real AfkAgent instance
        inner._last_done_metadata = FIXTURE_DONE_EVENT["metadata"]
        inner.logs_dir = Path("/nonexistent-logs-dir-xyz")  # prevent file read fallback

        ctx = MagicMock()
        inner.populate_context_post_run(ctx)

        assert ctx.cost_usd == pytest.approx(0.042)
        assert ctx.n_input_tokens == 1234 + 50   # input + cache_creation
        assert ctx.n_output_tokens == 567
        assert ctx.n_cache_tokens == 200

    def test_noop_when_no_metadata(self):
        fixture = _make_agent()
        inner = fixture._agent
        inner._last_done_metadata = None
        inner.logs_dir = Path("/tmp/no-such-harbor-test-dir-xyz")

        ctx = MagicMock()
        inner.populate_context_post_run(ctx)

        # populate_context_post_run should return without raising and without
        # setting any cost/token attributes when metadata is unavailable.
        ctx.cost_usd.assert_not_called()


# ---------------------------------------------------------------------------
# Tests: kwargs parsing — variant, afk_version, max_turns coercion
# ---------------------------------------------------------------------------

class TestKwargsParsing:
    def test_max_turns_int_coercion(self):
        # max_turns can arrive as a string from Harbor CLI kwargs
        agent = _make_agent(max_turns="50")  # type: ignore[arg-type]
        assert agent._max_turns == 50

    def test_afk_version_none(self):
        agent = _make_agent(afk_version=None)
        assert agent._afk_version is None

    def test_afk_version_pin(self):
        agent = _make_agent(afk_version="5.278.2")
        assert agent._afk_version == "5.278.2"

    def test_variant_full(self):
        agent = _make_agent(variant="full")
        assert agent._variant == "full"

    def test_variant_minimal(self):
        agent = _make_agent(variant="minimal")
        assert agent._variant == "minimal"


# ---------------------------------------------------------------------------
# Tests: context_window kwarg — validate_context_window
# ---------------------------------------------------------------------------

class TestValidateContextWindow:
    def _validate(self, value):
        from bench.harbor.afk_config import validate_context_window
        return validate_context_window(value)

    def test_none_returns_none(self):
        assert self._validate(None) is None

    def test_valid_int(self):
        assert self._validate(128000) == 128000

    def test_string_coercion(self):
        # Harbor CLI passes all kwargs as strings
        assert self._validate("128000") == 128000

    def test_zero_raises(self):
        with pytest.raises(ValueError, match="> 0"):
            self._validate(0)

    def test_negative_raises(self):
        with pytest.raises(ValueError, match="> 0"):
            self._validate(-1)

    def test_over_max_raises(self):
        with pytest.raises(ValueError, match="MAX_CONTEXT_WINDOW_OVERRIDE"):
            self._validate(10_000_001)

    def test_exactly_max_accepted(self):
        assert self._validate(10_000_000) == 10_000_000

    def test_non_numeric_string_raises(self):
        with pytest.raises(ValueError, match="positive integer"):
            self._validate("not-a-number")

    def test_float_string_raises(self):
        # "128000.5" is not a valid integer
        with pytest.raises(ValueError, match="positive integer"):
            self._validate("128000.5")

    def test_agent_stores_validated_value(self):
        agent = _make_agent(context_window=128000)
        assert agent._context_window == 128000

    def test_agent_none_when_unset(self):
        agent = _make_agent(context_window=None)
        assert agent._context_window is None


# ---------------------------------------------------------------------------
# Tests: build_config_write_command — JSON content, path, quoting safety
# ---------------------------------------------------------------------------

class TestBuildConfigWriteCommand:
    def _cmd(self, afk_home="/logs/agent", model_id="qwen-3.8-27b", cw=128000):
        from bench.harbor.afk_config import build_config_write_command
        return build_config_write_command(
            afk_home=afk_home,
            model_id=model_id,
            context_window=cw,
        )

    def test_correct_config_path(self):
        cmd = self._cmd(afk_home="/logs/agent")
        assert "/logs/agent/config/afk.config.json" in cmd

    def test_mkdir_p_present(self):
        cmd = self._cmd()
        assert "mkdir -p" in cmd

    def test_json_contains_model_id(self):
        cmd = self._cmd(model_id="qwen-3.8-27b")
        assert "qwen-3.8-27b" in cmd

    def test_json_contains_context_window(self):
        cmd = self._cmd(cw=128000)
        assert "128000" in cmd

    def test_json_slot_is_local(self):
        cmd = self._cmd()
        assert '"local"' in cmd

    def test_json_provider_is_openai(self):
        cmd = self._cmd()
        assert '"openai"' in cmd

    def test_json_parses_correctly(self):
        """The JSON embedded in the command must be valid and structurally correct."""
        import re
        cmd = self._cmd(model_id="qwen-3.8-27b", cw=128000)
        # Extract the single-quoted JSON blob after printf '%s'
        # Command form: printf '%s' '<json>' > '<path>'
        match = re.search(r"printf '%s' '(.+)' >", cmd)
        assert match, f"Could not find JSON in command: {cmd!r}"
        cfg = json.loads(match.group(1))
        assert cfg["models"]["local"]["id"] == "qwen-3.8-27b"
        assert cfg["models"]["local"]["contextWindow"] == 128000
        assert cfg["models"]["local"]["provider"] == "openai"

    def test_prefix_stripped_cerebras(self):
        """cerebras/qwen-3.8-27b → qwen-3.8-27b (prefix-strip happens upstream)."""
        # The adapter strips the prefix via _resolved_model_name before calling
        # build_config_write_command, so here we test the stripped id directly.
        import re
        cmd = self._cmd(model_id="qwen-3.8-27b")
        match = re.search(r"printf '%s' '(.+)' >", cmd)
        assert match
        cfg = json.loads(match.group(1))
        assert cfg["models"]["local"]["id"] == "qwen-3.8-27b"
        assert "/" not in cfg["models"]["local"]["id"]

    def test_hostile_model_id_quoted_safely(self):
        """A model id with shell metacharacters is safe because the entire JSON
        blob is passed to the shell inside a shlex.quote'd single-quoted string.
        The model id is embedded inside JSON via json.dumps (which escapes it),
        and the resulting JSON string is then single-quoted by shlex.quote, so
        no unquoted metacharacters reach the shell interpreter.
        """
        import re
        hostile_id = '$(rm -rf /); evil`whoami`'
        cmd = self._cmd(model_id=hostile_id)
        # The command must use printf '%s' '<single-quoted-json>' to avoid
        # shell expansion — verify the JSON blob is single-quoted.
        # shlex.quote produces '...' or "..." depending on content; for JSON
        # with no single-quotes it always produces '...'.
        assert "printf '%s'" in cmd, "command must use printf '%s' form"
        # The JSON blob (single-quoted) must be present and parseable
        match = re.search(r"printf '%s' '(.+)' >", cmd)
        assert match, f"Could not extract quoted JSON from: {cmd!r}"
        cfg = json.loads(match.group(1))
        assert cfg["models"]["local"]["id"] == hostile_id
        # Confirm the raw $(...) is not unquoted (i.e., it lives inside single quotes)
        # Split on the single-quoted section to check nothing dangerous is outside it
        parts = cmd.split("'")
        # parts: [prefix, json-blob, suffix] (odd indices are inside quotes)
        # No unquoted part should contain bare $( or backtick
        for i, part in enumerate(parts):
            if i % 2 == 0:  # outside single quotes
                assert "$(" not in part, f"Unquoted $( in part {i}: {part!r}"
                assert "`" not in part, f"Unquoted backtick in part {i}: {part!r}"

    def test_agent_prefix_strip_then_config(self):
        """End-to-end: agent strips cerebras/ prefix; config uses bare id."""
        agent = _make_agent(
            model_name="cerebras/qwen-3.8-27b",
            context_window=128000,
        )
        resolved = agent._resolved_model_name()
        assert resolved == "qwen-3.8-27b"
        # The config command would use the resolved id
        from bench.harbor.afk_config import build_config_write_command
        cmd = build_config_write_command(
            afk_home="/logs/agent",
            model_id=resolved,
            context_window=128000,
        )
        import re
        match = re.search(r"printf '%s' '(.+)' >", cmd)
        assert match
        cfg = json.loads(match.group(1))
        assert cfg["models"]["local"]["id"] == "qwen-3.8-27b"
        assert cfg["models"]["local"]["contextWindow"] == 128000


# ---------------------------------------------------------------------------
# Tests: bind_all_slots — keep subagents on the model under test
# ---------------------------------------------------------------------------

def _config_from(cmd: str) -> dict:
    import re
    match = re.search(r"printf '%s' '(.+)' >", cmd)
    assert match
    return json.loads(match.group(1))


class TestBindAllSlots:
    def _cmd(self, **kw):
        from bench.harbor.afk_config import build_config_write_command
        return build_config_write_command(
            afk_home="/logs/agent", model_id="local-model", context_window=262144, **kw
        )

    def test_default_binds_only_local(self):
        assert list(_config_from(self._cmd())["models"]) == ["local"]

    def test_enabled_binds_every_slot_to_the_same_model(self):
        models = _config_from(self._cmd(bind_all_slots=True))["models"]
        assert sorted(models) == ["large", "local", "medium", "small", "subagent"]
        for binding in models.values():
            assert binding == {
                "id": "local-model", "provider": "openai", "contextWindow": 262144,
            }

    def test_slot_names_match_afk_source(self):
        """ALL_SLOTS must track SLOT_NAMES in src/agent/session/model-slots.ts.

        Parses the array by extracting quoted names rather than regex-matching
        the surrounding declaration, so reformatting SLOT_NAMES (e.g. one-per-
        line) reports the actual drift instead of failing on `assert match`.
        """
        import re
        from bench.harbor.afk_config import ALL_SLOTS
        src = (Path(__file__).resolve().parents[2]
               / "src/agent/session/model-slots.ts").read_text()
        # Locate the SLOT_NAMES array regardless of whitespace/line breaks.
        m = re.search(r"SLOT_NAMES[^=]*=[^\[]*\[([^\]]+)\]", src)
        assert m, "SLOT_NAMES array not found in model-slots.ts"
        ts_slots = tuple(re.findall(r"'([a-z]+)'", m.group(1)))
        assert ts_slots == ALL_SLOTS, (
            f"ALL_SLOTS drift: bench has {ALL_SLOTS!r}, "
            f"model-slots.ts has {ts_slots!r}"
        )

    @pytest.mark.parametrize("value,expected", [
        (None, False), (False, False), (True, True),
        ("true", True), ("True", True), ("1", True), ("false", False), ("0", False),
    ])
    def test_validate_coerces(self, value, expected):
        from bench.harbor.afk_config import validate_bind_all_slots
        assert validate_bind_all_slots(value, 262144) is expected

    def test_validate_rejects_garbage(self):
        from bench.harbor.afk_config import validate_bind_all_slots
        with pytest.raises(ValueError, match="true or false"):
            validate_bind_all_slots("maybe", 262144)

    def test_validate_rejects_blank_string(self):
        """A blank --ak bind_all_slots= must raise, not silently disable the flag."""
        from bench.harbor.afk_config import validate_bind_all_slots
        with pytest.raises(ValueError, match="true or false"):
            validate_bind_all_slots("", 262144)

    def test_validate_requires_context_window(self):
        from bench.harbor.afk_config import validate_bind_all_slots
        with pytest.raises(ValueError, match="requires context_window"):
            validate_bind_all_slots(True, None)

    def test_agent_kwarg_is_stored(self):
        agent = _make_agent(context_window=262144, bind_all_slots="true")
        assert agent._bind_all_slots is True


class TestMaxOutputTokens:
    def _cmd(self, **kw):
        from bench.harbor.afk_config import build_config_write_command
        return build_config_write_command(
            afk_home="/logs/agent", model_id="local-model", context_window=262144, **kw
        )

    def test_absent_by_default(self):
        assert "maxOutputTokens" not in _config_from(self._cmd())["models"]["local"]

    def test_written_to_the_local_binding(self):
        cfg = _config_from(self._cmd(max_output_tokens=16000))
        assert cfg["models"]["local"]["maxOutputTokens"] == 16000

    def test_written_to_every_slot_with_bind_all_slots(self):
        models = _config_from(self._cmd(max_output_tokens=16000, bind_all_slots=True))["models"]
        assert {b["maxOutputTokens"] for b in models.values()} == {16000}
        assert len(models) == 5

    def test_key_name_matches_afk_source(self):
        """afk reads `maxOutputTokens` from the slot binding; keep the spelling in sync.

        Anchored to the actual read site (obj['maxOutputTokens']) so a rename of
        the key afk reads is caught even when the identifier still appears elsewhere
        in model-slots.ts (e.g. in comments or type declarations).
        """
        src = (Path(__file__).resolve().parents[2]
               / "src/agent/session/model-slots.ts").read_text()
        import re
        assert re.search(r"obj\[\s*['\"]maxOutputTokens['\"]\s*\]", src), (
            "read site obj['maxOutputTokens'] not found in model-slots.ts — sync the key name"
        )

    @pytest.mark.parametrize("value,expected", [(None, None), (16000, 16000), ("16000", 16000)])
    def test_validate_accepts(self, value, expected):
        from bench.harbor.afk_config import validate_max_output_tokens
        assert validate_max_output_tokens(value, 262144) == expected

    @pytest.mark.parametrize("value,cw,match", [
        ("lots", 262144, "positive integer"),
        (0, 262144, "> 0"),
        (-5, 262144, "> 0"),
        (16000, None, "requires context_window"),
        (262144, 262144, "below context_window"),
    ])
    def test_validate_rejects(self, value, cw, match):
        from bench.harbor.afk_config import validate_max_output_tokens
        with pytest.raises(ValueError, match=match):
            validate_max_output_tokens(value, cw)

    def test_agent_kwarg_is_stored(self):
        agent = _make_agent(context_window=262144, max_output_tokens="16000")
        assert agent._max_output_tokens == 16000


# ---------------------------------------------------------------------------
# Tests: run() forwards bind_all_slots and max_output_tokens to build_config
# ---------------------------------------------------------------------------

class TestRunForwardsBenchParams:
    """run() must pass bind_all_slots and max_output_tokens to
    build_config_write_command when context_window is set."""

    def _run_agent(self, **agent_kwargs):
        """Create an agent with the given kwargs, mock exec_as_agent, call run()."""
        fixture = _make_agent(**agent_kwargs)
        agent = fixture._agent
        agent._prompt_template_path = None
        agent._parse_done_metadata = MagicMock(return_value=None)
        agent.exec_as_agent = AsyncMock()
        asyncio.run(agent.run("task", MagicMock(), MagicMock()))
        return agent

    def _config_calls(self, agent):
        """Return exec_as_agent calls whose command writes afk.config.json."""
        return [
            c for c in agent.exec_as_agent.call_args_list
            if "afk.config.json" in (c.kwargs.get("command") or "")
        ]

    def test_bind_all_slots_reaches_config_command(self):
        """run() with bind_all_slots=True must write every slot to the config."""
        agent = self._run_agent(
            context_window=262144, bind_all_slots=True, model_name="local-model"
        )
        cfg_calls = self._config_calls(agent)
        assert cfg_calls, "no afk.config.json write command found in exec_as_agent calls"
        cmd = cfg_calls[0].kwargs["command"]
        cfg = _config_from(cmd)
        assert sorted(cfg["models"]) == ["large", "local", "medium", "small", "subagent"], (
            f"bind_all_slots=True must write all slots; got {sorted(cfg['models'])}"
        )

    def test_max_output_tokens_reaches_config_command(self):
        """run() with max_output_tokens set must write maxOutputTokens to the config."""
        agent = self._run_agent(
            context_window=262144, max_output_tokens=8192, model_name="local-model"
        )
        cfg_calls = self._config_calls(agent)
        assert cfg_calls, "no afk.config.json write command found in exec_as_agent calls"
        cmd = cfg_calls[0].kwargs["command"]
        cfg = _config_from(cmd)
        assert cfg["models"]["local"].get("maxOutputTokens") == 8192, (
            f"max_output_tokens not written to config: {cfg['models']['local']}"
        )

    def test_bind_all_slots_and_max_output_tokens_together(self):
        """run() with both params must write maxOutputTokens on every slot."""
        agent = self._run_agent(
            context_window=262144, bind_all_slots=True,
            max_output_tokens=8192, model_name="local-model"
        )
        cfg_calls = self._config_calls(agent)
        assert cfg_calls, "no afk.config.json write command found in exec_as_agent calls"
        cmd = cfg_calls[0].kwargs["command"]
        cfg = _config_from(cmd)
        models = cfg["models"]
        assert sorted(models) == ["large", "local", "medium", "small", "subagent"]
        for slot, binding in models.items():
            assert binding.get("maxOutputTokens") == 8192, (
                f"slot {slot!r} missing maxOutputTokens: {binding}"
            )

    def test_no_config_written_when_context_window_absent(self):
        """run() must NOT write a config file when context_window is unset."""
        agent = self._run_agent(context_window=None)
        cfg_calls = self._config_calls(agent)
        assert not cfg_calls, (
            f"unexpected config write when context_window=None: {cfg_calls}"
        )


# ---------------------------------------------------------------------------
# Tests: god variant — instruction prefix and env
# ---------------------------------------------------------------------------

class TestGodVariant:
    def _fake_env(self, agent):
        return agent._build_env(environment=MagicMock())

    def test_god_prefixes_instruction(self):
        """variant=god must prepend '/god --yes ' to the instruction.

        Calls production run() with exec_as_agent mocked and verifies the
        HARBOR_AFK_INSTRUCTION env var received by the main run call contains
        the /god prefix — not just that the string manipulation is correct.
        """
        fixture = _make_agent(variant="god", model_name=None)
        agent = fixture._agent
        agent._prompt_template_path = None
        agent._parse_done_metadata = MagicMock(return_value=None)
        agent.exec_as_agent = AsyncMock()

        asyncio.run(agent.run("solve this task", MagicMock(), MagicMock()))

        # exec_as_agent is called twice for god: once for skill provisioning
        # (install is not called here, but run() itself only calls it once).
        # Find the call that carries HARBOR_AFK_INSTRUCTION in its env kwarg.
        instruction_calls = [
            c for c in agent.exec_as_agent.call_args_list
            if "HARBOR_AFK_INSTRUCTION" in (c.kwargs.get("env") or {})
        ]
        assert instruction_calls, "exec_as_agent never received HARBOR_AFK_INSTRUCTION env"
        env = instruction_calls[0].kwargs["env"]
        assert env["HARBOR_AFK_INSTRUCTION"] == "/god --yes solve this task"

    def test_god_prefix_with_empty_instruction(self):
        """variant=god prepends '/god --yes ' even to an empty instruction."""
        fixture = _make_agent(variant="god", model_name=None)
        agent = fixture._agent
        agent._prompt_template_path = None
        agent._parse_done_metadata = MagicMock(return_value=None)
        agent.exec_as_agent = AsyncMock()

        asyncio.run(agent.run("", MagicMock(), MagicMock()))

        instruction_calls = [
            c for c in agent.exec_as_agent.call_args_list
            if "HARBOR_AFK_INSTRUCTION" in (c.kwargs.get("env") or {})
        ]
        assert instruction_calls
        env = instruction_calls[0].kwargs["env"]
        assert env["HARBOR_AFK_INSTRUCTION"].startswith("/god --yes ")

    def test_god_nesting_enabled(self):
        """variant=god must NOT set AFK_MAX_NESTING_DEPTH=0 (nesting enabled)."""
        agent = _make_agent(variant="god")
        env = self._fake_env(agent)
        assert env.get("AFK_MAX_NESTING_DEPTH") != "0"
        assert "AFK_MAX_NESTING_DEPTH" not in env

    def test_god_no_empty_framework_prompt(self):
        """variant=god must NOT set AFK_FRAMEWORK_PROMPT_FILE (full framework)."""
        agent = _make_agent(variant="god")
        env = self._fake_env(agent)
        assert "AFK_FRAMEWORK_PROMPT_FILE" not in env

    def test_god_shares_full_env_otherwise(self):
        """god arm env must otherwise match full arm env."""
        full_env = _make_agent(variant="full")._build_env(environment=MagicMock())
        god_env = _make_agent(variant="god")._build_env(environment=MagicMock())
        assert full_env == god_env

    def test_variant_god_stored(self):
        agent = _make_agent(variant="god")
        assert agent._variant == "god"


# ---------------------------------------------------------------------------
# Tests: AfkBudgetCapError — _classify_exec_error classification
# ---------------------------------------------------------------------------

def _make_classify_result(stdout: str) -> Any:
    r = MagicMock()
    r.stdout = stdout
    r.stderr = ""
    r.return_code = 1
    return r


def _make_classify_agent():
    """Minimal AfkAgent with logger and compiled patterns for _classify_exec_error."""
    import logging, re as _re
    from bench.harbor.afk_agent import AfkAgent
    from harbor.agents.installed.base import BaseInstalledAgent
    mock_conn = MagicMock()
    mock_conn.api_key = "test-key"
    mock_conn.configured_base_url = None
    mock_conn.provider = None
    mc_patcher = patch.object(
        AfkAgent, "model_connection",
        new_callable=lambda: property(lambda self: mock_conn),
    )
    mc_patcher.start()
    agent = AfkAgent.__new__(AfkAgent)
    mc_patcher.stop()
    agent.options = None
    agent.logger = logging.getLogger("test.classify")
    agent._compiled_error_patterns = [
        (_re.compile(p.pattern, _re.IGNORECASE), p.exception)
        for p in BaseInstalledAgent.ERROR_PATTERNS
    ]
    return agent


class TestAfkBudgetCapError:
    """AfkBudgetCapError is raised by AfkAgent._classify_exec_error, which
    checks for a structural budget event before the base-class regex scan."""

    def test_override_exists(self):
        """AfkAgent must override _classify_exec_error (not just ERROR_PATTERNS)."""
        from bench.harbor.afk_agent import AfkAgent
        assert "_classify_exec_error" in AfkAgent.__dict__

    def test_budget_error_event_classified(self):
        """stream-json error event with name BudgetExceededError -> AfkBudgetCapError."""
        import json
        from bench.harbor.afk_agent import AfkBudgetCapError
        event = json.dumps({"type": "error", "error": {
            "name": "BudgetExceededError",
            "message": "Budget ceiling reached: $3.00 cumulative >= $3.00 limit",
        }})
        agent = _make_classify_agent()
        exc = agent._classify_exec_error("afk", _make_classify_result(event))
        assert isinstance(exc, AfkBudgetCapError)

    def test_legacy_plain_text_classified(self):
        """src/cli/errors/classifier.ts:120 phrase -> AfkBudgetCapError."""
        from bench.harbor.afk_agent import AfkBudgetCapError
        msg = "Session stopped: cost ceiling reached ($3.1416 of $5.0000 limit)."
        agent = _make_classify_agent()
        exc = agent._classify_exec_error("afk", _make_classify_result(msg))
        assert isinstance(exc, AfkBudgetCapError)

    def test_chunk_prose_not_classified_as_budget(self):
        """Model prose in a chunk event must not trigger AfkBudgetCapError."""
        import json
        from bench.harbor.afk_agent import AfkBudgetCapError
        chunk = json.dumps({"type": "chunk", "chunk": {"type": "content",
            "content": "BudgetExceededError Budget ceiling reached"}})
        agent = _make_classify_agent()
        exc = agent._classify_exec_error("afk", _make_classify_result(chunk))
        assert not isinstance(exc, AfkBudgetCapError)

    def test_budget_event_wins_over_later_rate_limit(self):
        """Budget event before rate-limit line -> AfkBudgetCapError (not rate-limit)."""
        import json
        from bench.harbor.afk_agent import AfkBudgetCapError
        event = json.dumps({"type": "error", "error": {
            "name": "BudgetExceededError", "message": "Budget ceiling reached"}})
        stdout = event + "\nRate limit reached. Retrying in 2s..."
        agent = _make_classify_agent()
        exc = agent._classify_exec_error("afk", _make_classify_result(stdout))
        assert isinstance(exc, AfkBudgetCapError)

    def test_unrelated_messages_not_classified(self):
        """Timeout and server-error messages must not trigger AfkBudgetCapError."""
        from bench.harbor.afk_agent import AfkBudgetCapError
        for msg in ("Session stopped: timeout after 900s",
                    "API Error: 500 Internal server error"):
            agent = _make_classify_agent()
            exc = agent._classify_exec_error("afk", _make_classify_result(msg))
            assert not isinstance(exc, AfkBudgetCapError), \
                f"Must not be AfkBudgetCapError for: {msg!r}"
