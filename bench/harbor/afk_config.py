"""Helpers for writing afk.config.json into the trial container's AFK_HOME.

Extracted from afk_agent.py to keep that file under 350 code lines.

Public API used by AfkAgent:
    validate_context_window(value) -> int | None
    validate_bind_all_slots(value, context_window) -> bool
    validate_max_output_tokens(value, context_window) -> int | None
    build_config_write_command(afk_home, model_id, context_window, ...) -> str
"""

from __future__ import annotations

import json
import shlex

# Maximum accepted contextWindow override (mirrors MAX_CONTEXT_WINDOW_OVERRIDE
# in src/agent/session/model-slots.ts:477 — values above are rejected at write).
MAX_CONTEXT_WINDOW_OVERRIDE = 10_000_000

# Slot names from src/agent/session/model-slots.ts SLOT_NAMES.
ALL_SLOTS = ("local", "small", "medium", "large", "subagent")


def validate_context_window(value: int | str | None) -> int | None:
    """Validate and coerce the context_window kwarg.

    Returns None when value is None (feature disabled).
    Raises ValueError with a clear message on invalid input.
    """
    if value is None:
        return None
    try:
        n = int(value)
    except (TypeError, ValueError):
        raise ValueError(
            f"context_window must be a positive integer, got {value!r}"
        )
    if n <= 0:
        raise ValueError(
            f"context_window must be > 0, got {n}"
        )
    if n > MAX_CONTEXT_WINDOW_OVERRIDE:
        raise ValueError(
            f"context_window must be ≤ {MAX_CONTEXT_WINDOW_OVERRIDE:,} "
            f"(MAX_CONTEXT_WINDOW_OVERRIDE), got {n}"
        )
    return n


def validate_max_output_tokens(value: int | str | None, context_window: int | None) -> int | None:
    """Validate the max_output_tokens kwarg (per-reply output cap, in tokens).

    Returns None when unset.  Raises ValueError when it is not a positive
    integer, is not below context_window, or is set without context_window
    (the config file is only written when context_window is set).
    """
    if value is None:
        return None
    try:
        n = int(value)
    except (TypeError, ValueError):
        raise ValueError(f"max_output_tokens must be a positive integer, got {value!r}")
    if n <= 0:
        raise ValueError(f"max_output_tokens must be > 0, got {n}")
    if context_window is None:
        raise ValueError("max_output_tokens requires context_window to be set")
    if n >= context_window:
        raise ValueError(
            f"max_output_tokens ({n}) must be below context_window ({context_window})"
        )
    return n


def validate_bind_all_slots(value: bool | str | None, context_window: int | None) -> bool:
    """Coerce the bind_all_slots kwarg (Harbor passes --ak values as strings).

    Raises ValueError on an unrecognised value, or when it is enabled without
    context_window (the config file is only written when context_window is set).
    """
    if value is None or isinstance(value, bool):
        enabled = bool(value)
    else:
        text = str(value).strip().lower()
        if text in ("true", "1", "yes"):
            enabled = True
        elif text in ("false", "0", "no"):
            enabled = False
        elif text == "":
            raise ValueError("bind_all_slots must be true or false, got ''")
        else:
            raise ValueError(f"bind_all_slots must be true or false, got {value!r}")
    if enabled and context_window is None:
        raise ValueError("bind_all_slots requires context_window to be set")
    return enabled


def build_config_write_command(
    afk_home: str,
    model_id: str,
    context_window: int,
    bind_all_slots: bool = False,
    max_output_tokens: int | None = None,
) -> str:
    """Return a POSIX shell command that writes $AFK_HOME/config/afk.config.json.

    The JSON is built via json.dumps (injection-safe) and passed to the shell
    via shlex.quote so no shell metacharacters in model_id can escape.

    Slot choice: "local" is used because:
      - Its default id is '' (unconfigured), so setting it does not shadow any
        existing cloud-model routing when afk is invoked with a raw model id.
      - contextWindowOverrideFor() matches binding.id === concreteId regardless
        of slot, so any slot works; "local" matches the source-comment example
        at src/agent/model-limits.ts:~246.
      - provider is included so loadConfig routing works with
        AFK_PROVIDER=openai-compatible.

    bind_all_slots=True writes the same binding to every slot in ALL_SLOTS.

    max_output_tokens adds `maxOutputTokens` to each binding
    (maxOutputTokensOverrideFor, src/agent/session/model-slots.ts).  Without
    it afk asks an unknown model for up to 64,000 output tokens per reply.
    maxOutputTokensOverrideFor() matches binding.id === concreteId (same
    id-match rule as contextWindowOverrideFor), so it honours the override
    regardless of which slot the binding lives on.
    """
    binding = {
        "id": model_id,
        "provider": "openai",
        "contextWindow": context_window,
    }
    if max_output_tokens is not None:
        binding["maxOutputTokens"] = max_output_tokens
    # bind_all_slots: also point small/medium/large and the `subagent` routing
    # slot at the same model, so a child dispatched by tier name (or by default)
    # stays on the model under test instead of resolving to a Claude id the
    # trial has no credential for.  Direct aliases (sonnet, haiku, opus, ...)
    # are resolved by afk itself (src/agent/session/model-slots.ts
    # DIRECT_MODEL_ALIASES) and are not guaranteed to follow these bindings.
    slots = ALL_SLOTS if bind_all_slots else ("local",)
    config_obj = {"models": {slot: dict(binding) for slot in slots}}
    config_json = json.dumps(config_obj)
    config_dir = f"{afk_home}/config"
    config_path = f"{config_dir}/afk.config.json"
    # Use printf '%s' to avoid printf format-string interpretation of the JSON.
    # shlex.quote wraps the JSON in single quotes, neutralising all metacharacters.
    return (
        f"mkdir -p {shlex.quote(config_dir)} && "
        f"printf '%s' {shlex.quote(config_json)} > {shlex.quote(config_path)}"
    )
