"""Harbor installed-agent adapter for agent-afk.

Usage:
    PYTHONPATH=. harbor run -a bench.harbor.afk_agent:AfkAgent \
        -d terminal-bench --n-tasks 1 \
        --model anthropic/claude-haiku-4-5 \
        --ae ANTHROPIC_API_KEY=$ANTHROPIC_API_KEY \
        -o bench/harbor/jobs

Kwargs (via --agent-kwarg / -ak):
    variant full|minimal (default: full); max_turns int (default: 100);
    effort low|medium|high|xhigh|max; max_budget_usd e.g. "5.00";
    afk_version npm pin e.g. "5.278.2" (default: latest);
    context_window int override e.g. 128000 (requires agent-afk >= 5.284.0);
    bind_all_slots true|false (default: false; needs context_window): bind every
        model slot to the model under test so subagents stay on it;
    max_output_tokens int per-reply output cap (needs context_window).

Stream-json done event (cost/token accounting):
    { "type": "done", "metadata": { "totalCostUsd": float|null,
      "usage": { "input_tokens": int, "output_tokens": int,
                 "cache_read_input_tokens": int,
                 "cache_creation_input_tokens": int } } }
    src/agent/types/message-types.ts + src/cli/commands/chat.ts:674-681.

Minimal arm (variant=minimal):
  AFK_FRAMEWORK_PROMPT_FILE → empty file: loadSystemPrompt()
  (src/cli/system-prompt.ts:32-46) returns ""; resolveBaseSystemPrompt()
  (src/cli/system-prompt.ts:~149) sees hasFw=false → overlay-only (or none).
  AFK_MAX_NESTING_DEPTH=0: resolveMaxNestingDepth() (src/agent/tools/nesting.ts:46)
  returns 0 → agent/skill/compose dispatch tools disabled.
  Result: "no framework prompt, no delegation tools; builtin tools and any cwd
  AFK.md overlay remain." Task dirs are benchmark-controlled and typically have
  no afk.config.json, so overlays are usually absent too.

Container safety vars (all verified in src/config/env.ts or env.paths.ts):
  --permission-mode bypassPermissions → bypass container permission prompts
    (src/cli/commands/shared-command-options.ts)
  AFK_HOME → entire state tier in trial dir (src/config/env.paths.ts:28)
  NO_UPDATE_NOTIFIER=1 → disable update notifier (src/config/env.ts:1619)
  AFK_DISABLE_SPINE_UPDATE=1 → disable SessionEnd LLM hook (src/config/env.ts:181)
  AFK_FRAMEWORK_PROMPT_FILE (minimal) → src/config/env.whatif.ts:78
  AFK_MAX_NESTING_DEPTH (minimal) → src/config/env.ts:264
  Telegram vars suppressed → prevent push noise from leaked host tokens
"""

from __future__ import annotations

import json
import re
import shlex
from pathlib import Path
from typing import Any, Literal, override

from harbor.agents.capabilities import AgentCapabilities
from harbor.agents.installed.base import (
    BaseInstalledAgent,
    NonZeroAgentExitCodeError,
    with_prompt_template,
)
from harbor.agents.installed.node_install import nvm_node_install_snippet
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext

from bench.harbor.afk_config import (
    build_config_write_command,
    validate_bind_all_slots,
    validate_max_output_tokens,
    validate_context_window,
)
from bench.harbor.exit_reason import plain_lines

# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------

_DEFAULT_MAX_TURNS = 100
_LOGS_DIR_ENV = "AFK_HOME"  # witness trace + session events land here
_EMPTY_PROMPT_PATH = "/tmp/afk-empty-framework-prompt.txt"

# Env vars suppressed inside the container to avoid leaking host tokens:
#   TELEGRAM_BOT_TOKEN / AFK_TELEGRAM_*  → no telegram push from bench trials
#   HOME set by the container runtime;   AFK_HOME overridden to logs dir below
#   NODE_ENV not overridden — defaults to "production" which is fine
_SUPPRESSED_ENV: tuple[str, ...] = (
    "TELEGRAM_BOT_TOKEN",
    "AFK_TELEGRAM_BOT_TOKEN",
    "AFK_TELEGRAM_ALLOWED_CHAT_IDS",
    "AFK_TELEGRAM_PRIMARY_CHAT_ID",
    "AFK_TELEGRAM_NOTIFY_MODE",
)


class AfkBudgetCapError(NonZeroAgentExitCodeError):
    """afk exited because --max-budget-usd was reached (agent behaviour, not
    infra).  nightly_report.build_record keeps valid_for_comparison=True.
    Raised by AfkAgent._classify_exec_error from a stream-json error event
    (name=BudgetExceededError, src/utils/errors.ts, afk >= 7.9.0) or the
    plain-text classifier line (src/cli/errors/classifier.ts:120).
    """


# src/cli/errors/classifier.ts:120 (non-stream-json / older afk paths).
_BUDGET_CAP_PLAIN_RE = re.compile(r"Session stopped: cost ceiling reached", re.IGNORECASE)


def _iter_ndjson_lines(output: str):
    """Yield (stripped_line, parsed_or_None) for each NDJSON line in output.

    Splits strictly on "\\n" (not str.splitlines) to avoid treating U+2028,
    U+2029, U+0085, and other Unicode line-terminators as record separators.
    Those characters are legal unescaped inside a JSON string; JavaScript's
    JSON.stringify leaves them raw, so splitting on them would corrupt the
    record and produce fragments that bypass the JSON-object guard.

    For lines starting with '{', attempts json.loads and yields the parsed
    dict (or None on failure).  RecursionError is caught alongside ValueError/
    TypeError because json.loads raises it on pathologically deep nesting
    (e.g. 100 000 nested objects); such a line is treated as unparseable.
    """
    for raw in output.split("\n"):
        s = raw.strip()
        if not s:
            continue
        if s.startswith("{"):
            try:
                yield s, json.loads(s)
            except (ValueError, TypeError, RecursionError):
                # RecursionError: deeply nested JSON exceeds Python's call
                # stack limit inside json.loads; treat as an unparseable line.
                yield s, None
        else:
            yield s, None


def _has_budget_error_event(output: str) -> bool:
    """True when output contains a stream-json error event with error.name ==
    'BudgetExceededError'.  Parses NDJSON structurally so model prose inside
    chunk events (which is JSON-string-escaped) is never matched (base.py:887)."""
    for _s, ev in _iter_ndjson_lines(output):
        if not isinstance(ev, dict):
            continue
        err = ev.get("error")
        if ev.get("type") == "error" and isinstance(err, dict) and err.get("name") == "BudgetExceededError":
            return True
    return False


def _plain_budget_cap_in_output(output: str) -> bool:
    """True when a plain line in output matches _BUDGET_CAP_PLAIN_RE.

    "Plain" is exit_reason.plain_lines, the rule the report side also uses: a
    line that starts with '{' or contains a double quote may be (part of) a
    stream-json event holding model prose, whole or truncated, so it is never
    matched.  The legacy classifier line ("afk: error: Session stopped: cost
    ceiling reached ($X of $Y limit).", src/cli/errors/classifier.ts) has neither.
    """
    return any(_BUDGET_CAP_PLAIN_RE.search(line) for line in plain_lines(output))


class AfkAgent(BaseInstalledAgent):
    """Harbor installed agent for agent-afk (afk CLI).

    Runs `afk chat --format stream-json` inside the trial container.
    Supports three ablation arms:
      full    – full framework prompt + all tools enabled
      minimal – empty framework prompt + AFK_MAX_NESTING_DEPTH=0
                (no framework scaffolding, no subagent dispatch tools;
                 builtin tools and any cwd AFK.md overlay remain)
      god     – full framework prompt + all tools enabled, instruction
                prefixed with `/god --yes ` to route through the skill
                pipeline meta-orchestrator (measures skill effectiveness)
    """

    capabilities = AgentCapabilities(atif=False)

    @override
    def _classify_exec_error(
        self, command: str, result: Any
    ) -> NonZeroAgentExitCodeError:
        """Structural budget-cap check before base-class regex scan (base.py:875).
        Wins regardless of output position; falls through for all other exits.

        Two conditions trigger AfkBudgetCapError:
          (a) a stream-json error event with error.name == 'BudgetExceededError'
              (structural check via _has_budget_error_event, unaffected by JSON
              escaping inside chunk content)
          (b) a plain line (exit_reason.plain_lines) matching _BUDGET_CAP_PLAIN_RE,
              the classifier phrase from older afk versions.  Lines that start
              with '{' or contain a double quote are never matched, so model
              prose inside a whole or truncated {"type":"chunk",...} event
              cannot trigger a false positive.
        """
        output = f"{result.stdout or ''}\n{result.stderr or ''}"
        if _has_budget_error_event(output) or _plain_budget_cap_in_output(output):
            detail = (f"Command failed (exit {result.return_code}): {self._redact_command(command)}\n"
                      f"stdout: {self._truncate_output(result.stdout)}\nstderr: {self._truncate_output(result.stderr)}")
            return AfkBudgetCapError(detail)
        return super()._classify_exec_error(command, result)

    @staticmethod
    @override
    def name() -> str:
        return "afk"

    def __init__(
        self,
        logs_dir: Path,
        variant: Literal["full", "minimal", "god"] = "full",
        max_turns: int = _DEFAULT_MAX_TURNS,
        effort: str | None = None,
        max_budget_usd: str | None = None,
        afk_version: str | None = None,
        afk_package: str | None = None,
        context_window: int | None = None,
        bind_all_slots: bool = False,
        max_output_tokens: int | None = None,
        **kwargs: Any,
    ) -> None:
        self._variant = variant
        self._max_turns = int(max_turns)
        self._effort = effort
        self._max_budget_usd = max_budget_usd
        self._afk_version = afk_version  # None → latest
        self._afk_package = Path(afk_package).resolve() if afk_package else None
        if self._afk_package and afk_version:
            raise ValueError("afk_package and afk_version are mutually exclusive")
        self._context_window = validate_context_window(context_window)
        self._bind_all_slots = validate_bind_all_slots(bind_all_slots, self._context_window)
        self._max_output_tokens = validate_max_output_tokens(max_output_tokens, self._context_window)
        # Accumulated from stream-json for populate_context_post_run
        self._last_done_metadata: dict[str, Any] | None = None
        super().__init__(logs_dir, **kwargs)

    @override
    def get_version_command(self) -> str | None:
        return (
            'export NVM_DIR="$HOME/.nvm" && '
            '. "$NVM_DIR/nvm.sh" 2>/dev/null || true && '
            "afk --version"
        )

    @override
    def parse_version(self, stdout: str) -> str:
        # afk --version emits e.g. "5.278.2" or a semver line
        return stdout.strip().split("\n")[0].strip()

    # ------------------------------------------------------------------
    # Install
    # ------------------------------------------------------------------

    @override
    async def install(self, environment: BaseEnvironment) -> None:
        """Install Node via nvm (glibc only) then npm install -g agent-afk."""
        await self.ensure_system_dependencies(
            environment,
            ("curl", "bash", "git", "ca_certificates"),
        )

        pkg = f"agent-afk@{self._afk_version}" if self._afk_version else "agent-afk"
        if self._afk_package:
            # Setup has its own Harbor timer; upload/install is not agent execution.
            await environment.upload_file(self._afk_package, "/tmp/afk-under-test.tgz")
            pkg = "/tmp/afk-under-test.tgz"

        await self.exec_as_agent(
            environment,
            command=(
                "set -euo pipefail; "
                + nvm_node_install_snippet()
                + f" && npm install -g {shlex.quote(pkg)}"
                + " && afk --version"
            ),
        )

        # For minimal arm: create the empty prompt file once at install time
        # so it is stable across multiple run() calls.
        if self._variant == "minimal":
            await self.exec_as_agent(
                environment,
                command=f"touch {shlex.quote(_EMPTY_PROMPT_PATH)}",
            )

        # For god arm: provision a stub skill registration so /god is recognised
        # as a valid slash command.  Without this, the "/god --yes <instruction>"
        # prefix is forwarded verbatim to the model, corrupting benchmark data.
        # NOTE: this stub enables command routing only; full skill behaviour
        # requires the complete SKILL.md body (context: load).  Bundle the god
        # skill in the npm package for meaningful evaluation results.
        if self._variant == "god":
            skills_dir = self.environment_logs_dir.as_posix()
            await self.exec_as_agent(
                environment,
                command=(
                    f"mkdir -p {shlex.quote(skills_dir + '/skills/god')} && "
                    f"printf '%s\\n' "
                    f"'---' "
                    f"'name: god' "
                    f"'description: Meta-orchestrator (CI stub — bundle full skill for real eval)' "
                    f"'context: load' "
                    f"'---' "
                    f"'# god' "
                    f"'' "
                    f"'CI stub. The complete god skill must be bundled in the npm package.' "
                    f"> {shlex.quote(skills_dir + '/skills/god/SKILL.md')}"
                ),
            )

    # ------------------------------------------------------------------
    # Run
    # ------------------------------------------------------------------

    @override
    @with_prompt_template
    async def run(
        self,
        instruction: str,
        environment: BaseEnvironment,
        context: AgentContext,
    ) -> None:
        env = self._build_env(environment)
        log_path = (self.environment_logs_dir / "afk-stream.txt").as_posix()

        cli_flags = self._build_cli_flags()

        # When context_window is set, write $AFK_HOME/config/afk.config.json
        # before running afk.  This injects a "local" slot binding carrying the
        # contextWindow for the resolved model id.  contextWindowOverrideFor()
        # (src/agent/session/model-slots.ts:499) scans all slot bindings and
        # returns the override when binding.id === concreteId — the provider is
        # not part of the match — so contextLimitFor() honours it.
        # Search order: cwd/afk.config.json > $AFK_HOME/config/afk.config.json
        # (src/cli/config/json-tier-paths.ts).  Task dirs are benchmark-
        # controlled, so cwd typically has no afk.config.json, giving the user-
        # tier file full effect.
        if self._context_window is not None:
            config_cmd = build_config_write_command(
                afk_home=self.environment_logs_dir.as_posix(),
                model_id=self._resolved_model_name() or "",
                context_window=self._context_window,
                bind_all_slots=self._bind_all_slots,
                max_output_tokens=self._max_output_tokens,
            )
            await self.exec_as_agent(environment, command=config_cmd)

        # Instruction is passed via an env var then piped to stdin, matching
        # ClaudeCode's pattern to avoid shell-injection on special chars.
        # For the god arm, prefix the instruction so afk routes through /god.
        if self._variant == "god":
            instruction = f"/god --yes {instruction}"
        instruction_var = "HARBOR_AFK_INSTRUCTION"
        run_env = {**env, instruction_var: instruction}

        await self.exec_as_agent(
            environment,
            command=(
                'set -o pipefail; export NVM_DIR="$HOME/.nvm"; '
                '. "$NVM_DIR/nvm.sh" 2>/dev/null || true; '
                f'printf "%s" "${instruction_var}" | '
                f"afk chat --format stream-json {cli_flags}"
                f" 2>&1 | tee {log_path}"
            ),
            env=run_env,
        )

        # Parse the tee'd log for usage/cost
        self._last_done_metadata = self._parse_done_metadata(log_path, environment)

    # ------------------------------------------------------------------
    # Post-run context population
    # ------------------------------------------------------------------

    @override
    def populate_context_post_run(self, context: AgentContext) -> None:
        meta = self._last_done_metadata
        if meta is None:
            # Best-effort: try reading the stream log from the host-side logs dir
            stream_path = self.logs_dir / "afk-stream.txt"
            try:
                content = stream_path.read_text(encoding="utf-8", errors="replace")
                meta = _extract_done_metadata_from_text(content)
            except OSError:
                import warnings
                warnings.warn(
                    f"afk_agent: host-side stream log not found at {stream_path}; "
                    "cost/token metadata will be unavailable for this trial.",
                    RuntimeWarning,
                    stacklevel=2,
                )

        if meta is None:
            # No usage data available — left unset per spec
            return

        cost = meta.get("totalCostUsd")
        if isinstance(cost, (int, float)):
            context.cost_usd = float(cost)

        usage = meta.get("usage") or {}
        input_tokens = usage.get("input_tokens", 0) or 0
        output_tokens = usage.get("output_tokens", 0) or 0
        cache_read = usage.get("cache_read_input_tokens", 0) or 0
        cache_creation = usage.get("cache_creation_input_tokens", 0) or 0

        context.n_input_tokens = int(input_tokens + cache_creation)
        context.n_output_tokens = int(output_tokens)
        context.n_cache_tokens = int(cache_read)

    # ------------------------------------------------------------------
    # Helpers
    # ------------------------------------------------------------------

    def _build_env(self, environment: BaseEnvironment) -> dict[str, str]:
        """Construct the env dict for the afk chat run."""
        env: dict[str, str] = {}

        # Forward the API key from model_connection (same pattern as ClaudeCode)
        access = self.model_connection
        if access.api_key:
            env["ANTHROPIC_API_KEY"] = access.api_key
        if access.configured_base_url:
            env["ANTHROPIC_BASE_URL"] = access.configured_base_url

        # Wire logs dir as AFK_HOME so witness trace lands with the trial artifacts
        # (src/config/env.paths.ts:28)
        env[_LOGS_DIR_ENV] = self.environment_logs_dir.as_posix()

        # Disable update-available notifier (src/config/env.ts:1619 NO_UPDATE_NOTIFIER)
        env["NO_UPDATE_NOTIFIER"] = "1"

        # Disable the SessionEnd SPINE.md LLM hook — no git diff in containers
        # (src/config/env.ts:181 AFK_DISABLE_SPINE_UPDATE)
        env["AFK_DISABLE_SPINE_UPDATE"] = "1"

        # Suppress Telegram tokens that don't belong in headless bench runs
        for key in _SUPPRESSED_ENV:
            env[key] = ""

        # Minimal arm ablation knobs (verified in src/config/env.whatif.ts:78
        # and src/config/env.ts:264 respectively).
        # God arm uses the same env as full (nesting enabled, full framework).
        if self._variant == "minimal":
            env["AFK_FRAMEWORK_PROMPT_FILE"] = _EMPTY_PROMPT_PATH
            env["AFK_MAX_NESTING_DEPTH"] = "0"

        return env

    def _build_cli_flags(self) -> str:
        """Build the afk chat CLI flags string."""
        parts: list[str] = [
            f"--max-turns {self._max_turns}",
            # Bypass the permission gate — no grant manager in a container
            # (src/cli/commands/shared-command-options.ts)
            "--permission-mode bypassPermissions",
        ]

        # Strip provider prefix from model name (anthropic/claude-... → claude-...)
        resolved_model = self._resolved_model_name()
        if resolved_model:
            parts.append(f"--model {shlex.quote(resolved_model)}")

        if self._effort:
            parts.append(f"--effort {shlex.quote(self._effort)}")

        if self._max_budget_usd:
            parts.append(f"--max-budget-usd {shlex.quote(self._max_budget_usd)}")

        return " ".join(parts)

    def _resolved_model_name(self) -> str | None:
        """Strip provider prefix from Harbor model name (mirrors ClaudeCode)."""
        if not self.model_name:
            return None
        # Harbor passes "anthropic/claude-sonnet-4-5" — afk expects "claude-sonnet-4-5"
        if "/" in self.model_name:
            return self.model_name.split("/", 1)[-1]
        return self.model_name

    def _parse_done_metadata(
        self,
        log_path: str,
        environment: BaseEnvironment,
    ) -> dict[str, Any] | None:
        """Try to read the tee'd stream log from the container and extract done metadata.

        Returns None if the file is missing or the done event is absent/malformed.
        Relies on environment.exec (synchronous read) being available post-run.
        """
        # We cannot easily read back a remote file without an async call;
        # populate_context_post_run (sync) will read the host-side copy instead.
        return None


def _extract_done_metadata_from_text(content: str) -> dict[str, Any] | None:
    """Parse NDJSON stream log and return the `metadata` dict from the first
    `done` event.  Returns None if not found.

    Event structure (src/agent/types/session-types.ts, OutputEvent union):
      { "type": "done", "metadata": { "totalCostUsd": float|null,
          "usage": { "input_tokens": int, "output_tokens": int,
                     "cache_read_input_tokens": int,
                     "cache_creation_input_tokens": int } } }
    """
    for line in content.splitlines():
        line = line.strip()
        if not line or not line.startswith("{"):
            continue
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue
        if event.get("type") == "done":
            meta = event.get("metadata")
            if isinstance(meta, dict):
                return meta
    return None
