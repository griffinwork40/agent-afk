"""Offline tests for the paired history analysis and its fixed protocol."""
from datetime import date, timedelta
import json
from pathlib import Path
import subprocess
import sys

import pytest

from bench.harbor.nightly_paired import analyze
from bench.harbor.nightly_report import spec_fingerprint

SPECS = {arm: json.loads(Path(__file__).with_name(filename).read_text()) for arm, filename in
         [("full", "nightly.json"), ("minimal", "nightly-minimal.json")]}
TASKS = SPECS["full"]["tasks"]


def row(arm, night, *, reward=1, valid=True, attempt=1, event="schedule", sha="a"):
    return dict(spec=SPECS[arm], spec_fingerprint=spec_fingerprint(SPECS[arm]),
                metadata=dict(date=str(date(2026, 1, 1) + timedelta(days=night)),
                              run_id=f"{night}-{attempt}", event=event, sha=sha),
                tasks={name: dict(reward=reward, error=None) for name in TASKS},
                valid_for_comparison=valid, usage_incomplete=False)


def test_minimal_spec_only_differs_in_name_and_variant():
    assert SPECS["full"]["variant"] == "full"
    assert SPECS["minimal"]["variant"] == "minimal"
    assert SPECS["full"]["name"] != SPECS["minimal"]["name"]
    assert SPECS["minimal"] == {**SPECS["full"], "name": SPECS["minimal"]["name"],
                                "variant": "minimal"}


def test_pairs_require_valid_scheduled_matching_attempt_commit_and_protocol():
    history = [row(arm, n) for n in range(13) for arm in SPECS]
    history.extend([row("full", 13), row("minimal", 13, valid=False),
                    row("full", 14), row("minimal", 14, attempt=2),
                    row("full", 15), row("minimal", 15, sha="b"),
                    row("full", 16, event="workflow_dispatch"),
                    row("minimal", 16, event="workflow_dispatch"),
                    row("full", 17), {**row("minimal", 17), "spec_fingerprint": "other"},
                    row("full", 0, attempt=2), row("minimal", 0, attempt=2)])
    assert analyze(history, SPECS) == dict(status="insufficient_data", valid_paired_nights=13,
                                           excluded_nights=4, required_nights=14)


def test_fixed_length_counts_failures_and_uses_task_level_deltas():
    history = [row(arm, n, reward=int(arm == "full")) for n in range(15) for arm in SPECS]
    history[0]["tasks"][TASKS[0]] = dict(reward=1, error="AgentTimeoutError")
    history[0]["tasks"][TASKS[1]] = dict(reward=1, error="NonZeroAgentExitCodeError", agent_crash=True)
    history[0]["tasks"][TASKS[2]] = dict(reward=0, error="AgentTimeoutError", missing_reward=True)
    history[1]["tasks"][TASKS[3]] = dict(reward=1, error="AfkBudgetCapError")
    history[1]["tasks"][TASKS[4]] = dict(reward=None, error=None)
    history[0]["usage_incomplete"] = True
    # A later pair shouldn't enter the fixed-length estimate.
    history[-1]["tasks"][TASKS[0]]["reward"] = 1
    result = analyze(history, SPECS)
    assert result["valid_paired_nights"] == 15
    assert len(result["dates"]) == 14
    assert result["passes_by_task"][TASKS[0]] == {"full": 13, "minimal": 0}
    assert result["passes_by_task"][TASKS[3]] == {"full": 14, "minimal": 0}
    assert result["paired_difference"] == pytest.approx(137 / 140)
    lo, hi = result["task_t_interval_95"]
    assert (lo, hi) == pytest.approx((0.953888, 1), abs=1e-5)
    assert result["task_sign_flip_p_two_sided"] == 2 / 1024
    assert result["counts_by_arm"] == {
        "full": dict(missing_rewards=1, timeouts=2, agent_crashes=1, budget_caps=0,
                     usage_incomplete_nights=1),
        "minimal": dict(missing_rewards=1, timeouts=0, agent_crashes=0, budget_caps=1,
                        usage_incomplete_nights=0),
    }


def test_cli_does_not_report_effect_before_14(tmp_path):
    history = tmp_path / "history.jsonl"
    history.write_text(json.dumps(row("full", 0)) + "\n")
    result = subprocess.run([sys.executable, "-m", "bench.harbor.nightly_paired", history],
                            text=True, capture_output=True)
    assert result.returncode == 1
    assert "Need 14 valid paired nights; found 0" in result.stderr
    assert "paired_difference" not in json.loads(result.stdout)
