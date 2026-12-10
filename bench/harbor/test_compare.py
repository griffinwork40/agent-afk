"""Tests for bench/harbor/compare.py and compare_stats.py.

Covers slot accounting (every scheduled slot scored once, missing/unreadable/
no_reward/invalid_reward score 0 and stay in the denominator), behaviour vs
infrastructure labelling and the sensitivity exclusion, per-attempt pairing with
no majority vote, the stdlib statistics, resources, and the CLI.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from fractions import Fraction
from pathlib import Path

import pytest

_REPO_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
if _REPO_ROOT not in sys.path:
    sys.path.insert(0, _REPO_ROOT)

from bench.harbor import compare_stats as stats  # noqa: E402
from bench.harbor.compare import (  # noqa: E402
    _mcnemar_p, agent_label, build_slots, load_trials, main, pass_rate, resources, run,
)

_SCRIPT = Path(__file__).with_name("compare.py")

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

_MISSING = object()


def _write_trial(job_dir, trial_name, task_name, reward=_MISSING, *, agent=None, variant=None,
                 error=None, cost=None, started="2026-12-01T00:00:00", seconds=None,
                 tokens=None):
    """Write a minimal Harbor result.json under job_dir/trial_name/."""
    trial_dir = Path(job_dir) / trial_name
    trial_dir.mkdir(parents=True, exist_ok=True)
    payload: dict = {"task_name": task_name, "started_at": started}
    if reward is not _MISSING and reward is not None:
        payload["verifier_result"] = {"rewards": {"reward": reward}}
    if agent:
        payload["agent_info"] = {"name": agent}
        payload["config"] = {"agent": {"kwargs": {"variant": variant} if variant else {}}}
    if error:
        payload["exception_info"] = {"exception_type": error}
    if cost is not None or tokens is not None:
        payload["agent_result"] = {"cost_usd": cost, **(tokens or {})}
    if seconds is not None:
        payload["agent_execution"] = {"started_at": "2026-12-01T00:00:00",
                                      "finished_at": f"2026-12-01T00:00:{seconds:02d}"}
    (trial_dir / "result.json").write_text(json.dumps(payload))


@pytest.fixture
def job(tmp_path):
    """A job dir named "arm", so --arm-by dir labels its trials "arm"."""
    path = tmp_path / "arm"
    path.mkdir()
    return path


def _slot(result, arm, task, attempt=1):
    return next(s for s in result["slots"]
                if (s["arm"], s["task"], s["attempt"]) == (arm, task, attempt))


# ---------------------------------------------------------------------------
# Loading and slot accounting
# ---------------------------------------------------------------------------

class TestSlots:
    def test_top_level_result_json_skipped(self, tmp_path):
        (tmp_path / "result.json").write_text(json.dumps({"task_name": "should-skip"}))
        _write_trial(tmp_path, "t1", "task-ok", 1.0)
        assert [t["task"] for t in load_trials(tmp_path)] == ["task-ok"]

    def test_empty_job_dir(self, tmp_path):
        assert load_trials(tmp_path) == []

    def test_replicates_become_attempts(self, job):
        _write_trial(job, "math__a", "math", 1.0, started="2026-12-01T00:00:00")
        _write_trial(job, "math__b", "math", 0.0, started="2026-12-01T01:00:00")
        result = build_slots(load_trials(job), ["arm"])
        assert [s["reward"] for s in result["slots"]] == [1.0, 0.0]
        assert [s["attempt"] for s in result["slots"]] == [1, 2]

    def test_missing_reward_stays_in_denominator(self, job):
        _write_trial(job, "a__1", "a", 1.0)
        _write_trial(job, "b__1", "b", None)
        result = build_slots(load_trials(job), ["arm"])
        assert pass_rate(result["slots"], "arm") == (1, 2)
        assert _slot(result, "arm", "b")["status"] == "no_reward"

    @pytest.mark.parametrize("bad", [float("nan"), "1.0", True, [1]])
    def test_invalid_reward_scores_zero(self, job, bad):
        trial = job / "a__1"
        trial.mkdir()
        # json.dumps writes NaN as a bare token, which Python's json reads back.
        (trial / "result.json").write_text(json.dumps(
            {"task_name": "a", "verifier_result": {"rewards": {"reward": bad}}}))
        s = build_slots(load_trials(job), ["arm"])["slots"][0]
        assert (s["status"], s["passed"], s["error_class"]) == ("invalid_reward", False,
                                                               "infrastructure")

    def test_unreadable_result_is_a_scored_slot(self, job):
        bad = job / "task-x__abc"
        bad.mkdir()
        (bad / "result.json").write_text("{not valid json")
        result = build_slots(load_trials(job), ["arm"])
        assert [(s["task"], s["status"], s["passed"]) for s in result["slots"]] == [
            ("task-x", "unreadable", False)]

    def test_unreadable_only_task_not_dropped_arm_by_agent(self, tmp_path):
        """Regression: build_slots() must not silently drop tasks whose only trials are
        unreadable under --arm-by agent (arm=None).  Before the fix, the task set was
        derived from trials where arm in arms, excluding arm=None, so an all-unreadable
        task vanished from the schedule entirely -- never scored, never in the denominator.

        Under --arm-by agent the unreadable trial has arm=None (no agent label was
        readable), so it cannot be attributed to a specific arm.  The slot is therefore
        scored as "missing" (not "unreadable") but the task stays in the denominator.
        """
        job = tmp_path / "some-job"
        job.mkdir()
        # One readable trial for arm "afk" so the arm is known.
        _write_trial(job, "good__1", "good", 1.0, agent="afk")
        # One unreadable trial for a different task; arm will be None under --arm-by agent.
        bad = job / "broken__1"
        bad.mkdir()
        (bad / "result.json").write_text("{not valid json")
        trials = load_trials(job, arm_by="agent")
        assert any(t["task"] == "broken" and t["arm"] is None for t in trials), \
            "unreadable trial should have arm=None under --arm-by agent"
        result = build_slots(trials, ["afk"])
        tasks_in_slots = {s["task"] for s in result["slots"]}
        assert "broken" in tasks_in_slots, \
            "task with only unreadable trials must still appear in the slot schedule"
        # The slot can't be attributed to an arm, so it scores as missing (not unreadable),
        # but it is present in the denominator and counts as a failure.
        broken_slot = next(s for s in result["slots"] if s["task"] == "broken")
        assert broken_slot["passed"] is False
        assert pass_rate(result["slots"], "afk") == (1, 2)

    def test_manifest_schedules_slot_with_no_trial_dir(self, job):
        _write_trial(job, "a__1", "a", 1.0)
        result = build_slots(load_trials(job), ["arm"], tasks=["a", "b"], n_attempts=2)
        assert len(result["slots"]) == 4
        assert pass_rate(result["slots"], "arm") == (1, 4)
        assert sum(s["status"] == "missing" for s in result["slots"]) == 3

    def test_no_manifest_attempts_are_max_observed_in_any_arm(self, tmp_path):
        a, b = tmp_path / "A", tmp_path / "B"
        _write_trial(a, "t__1", "t", 1.0)
        _write_trial(a, "t__2", "t", 1.0)
        _write_trial(b, "t__1", "t", 1.0)
        result = run([a, b], "dir")
        assert result["attempts"] == {"t": 2}
        assert _slot(result, "B", "t", 2)["status"] == "missing"

    def test_surplus_trials_excluded_deterministically_and_counted(self, job):
        _write_trial(job, "t__z", "t", 1.0, started="2026-12-01T00:00:00")
        _write_trial(job, "t__a", "t", 0.0, started="2026-12-01T02:00:00")
        _write_trial(job, "t__m", "t", 0.0, started="2026-12-01T01:00:00")
        result = build_slots(load_trials(job), ["arm"], n_attempts=2)
        assert [s["trial"].split("/")[1] for s in result["slots"]] == ["t__z", "t__m"]
        assert result["surplus_trials"] == {"arm": 1}

    def test_manifest_arm_with_no_trials_fully_scheduled(self, tmp_path):
        _write_trial(tmp_path, "t__1", "t", 1.0, agent="claude-code")
        manifest = {"arms": ["claude-code", {"label": "afk-full", "extra": 1}],
                    "tasks": ["t"], "n_attempts": 2, "unrelated": {"x": 1}}
        result = run([tmp_path], "agent", manifest)
        assert result["pass_rates"]["afk-full"] == {"passes": 0, "slots": 2}
        assert {s["status"] for s in result["slots"] if s["arm"] == "afk-full"} == {"missing"}


# ---------------------------------------------------------------------------
# Labelling and the paired comparison
# ---------------------------------------------------------------------------

class TestComparison:
    def test_agent_label(self):
        assert agent_label({"agent_info": {"name": "afk"},
                            "config": {"agent": {"kwargs": {"variant": "full"}}}}) == "afk-full"
        assert agent_label({"agent_info": {"name": "claude-code"},
                            "config": {"agent": {"kwargs": {}}}}) == "claude-code"

    def test_one_pass_one_fail_contributes_half(self, tmp_path):
        _write_trial(tmp_path, "t__1", "t", 1.0, agent="arm", started="2026-12-01T00:00:00")
        _write_trial(tmp_path, "t__2", "t", 0.0, agent="arm", started="2026-12-01T01:00:00")
        _write_trial(tmp_path, "t__3", "t", 0.0, agent="base")
        _write_trial(tmp_path, "t__4", "t", 0.0, agent="base")
        result = run([tmp_path], "agent", baseline="base")
        assert result["comparisons"][0]["primary"]["effect_pp"] == pytest.approx(50.0)
        assert result["pass_rates"]["arm"] == {"passes": 1, "slots": 2}
        assert result["comparisons"][0]["primary"]["mcnemar"] is None  # 2 attempts

    def test_error_labels_and_sensitivity_exclusion(self, tmp_path):
        a, b = tmp_path / "A", tmp_path / "B"
        for task in ("t1", "t2", "t3"):
            _write_trial(a, f"{task}__1", task, 1.0)
        _write_trial(b, "t1__1", "t1", 0.0, error="AgentTimeoutError")   # behaviour
        _write_trial(b, "t2__1", "t2", 0.0, error="DockerBuildError")    # infrastructure
        # t3 never ran in B -> missing -> infrastructure
        result = run([a, b], "dir")
        assert _slot(result, "B", "t1")["error_class"] == "behaviour"
        assert _slot(result, "B", "t2")["error_class"] == "infrastructure"
        assert _slot(result, "B", "t3")["status"] == "missing"
        comp = result["comparisons"][0]
        assert comp["primary"]["n_pairs"] == 3
        assert comp["primary"]["effect_pp"] == pytest.approx(-100.0)
        assert comp["sensitivity"]["n_pairs"] == 1
        assert comp["sensitivity"]["dropped_pairs"] == 2

    def test_behaviour_stop_without_reward_stays_in_sensitivity(self, tmp_path):
        a, b = tmp_path / "A", tmp_path / "B"
        for task in ("t1", "t2"):
            _write_trial(a, f"{task}__1", task, 1.0)
        _write_trial(b, "t1__1", "t1", error="AgentTimeoutError")   # timeout, no reward
        _write_trial(b, "t2__1", "t2", error="AfkBudgetCapError")   # budget stop, no reward
        result = run([a, b], "dir")
        for task in ("t1", "t2"):
            slot = _slot(result, "B", task)
            assert slot["status"] == "no_reward"
            assert slot["error_class"] == "behaviour"
            assert slot["passed"] is False
            assert slot["sensitivity_excluded"] is False
        comp = result["comparisons"][0]
        assert comp["sensitivity"]["n_pairs"] == 2
        assert comp["sensitivity"]["dropped_pairs"] == 0
        assert comp["sensitivity"]["effect_pp"] == pytest.approx(-100.0)

    def test_single_attempt_reports_exact_mcnemar(self, tmp_path):
        a, b = tmp_path / "A", tmp_path / "B"
        for i in range(5):
            _write_trial(a, f"t{i}__1", f"t{i}", 0.0)
            _write_trial(b, f"t{i}__1", f"t{i}", 1.0)
        m = run([a, b], "dir")["comparisons"][0]["primary"]["mcnemar"]
        assert (m["arm_wins"], m["baseline_wins"]) == (5, 0)
        assert m["p"] == pytest.approx(0.0625)


# ---------------------------------------------------------------------------
# Statistics
# ---------------------------------------------------------------------------

class TestStats:
    def test_mcnemar_hand_computed(self):
        assert stats.mcnemar_exact_p(5, 0) == pytest.approx(0.0625)
        assert stats.mcnemar_exact_p(1, 0) == 1.0
        assert stats.mcnemar_exact_p(10, 0) == pytest.approx(2 / 1024)
        assert stats.mcnemar_exact_p(8, 2) == pytest.approx(2 * 56 / 1024)

    def test_mcnemar_wrapper_contract(self):
        assert isinstance(_mcnemar_p(0, 0), str)
        for n10 in range(6):
            for n01 in range(6):
                if n10 or n01:
                    assert 0.0 <= _mcnemar_p(n10, n01) <= 1.0
        assert _mcnemar_p(5, 5) == 1.0
        assert _mcnemar_p(10, 0) < _mcnemar_p(5, 5)

    def test_sign_flip_exact(self):
        assert stats.sign_flip_p([Fraction(1)] * 10) == pytest.approx(2 / 1024)
        assert stats.sign_flip_p([Fraction(0)] * 10) == 1.0
        assert stats.sign_flip_p([Fraction(1, 2), Fraction(-1, 2)]) == 1.0
        # Brute force over 2^4 sign patterns for mixed fractional deltas.
        import itertools
        d = [Fraction(1, 2), Fraction(1), Fraction(-1, 2), Fraction(1)]
        obs = abs(sum(d))
        brute = sum(abs(sum(x * s for x, s in zip(d, signs))) >= obs
                    for signs in itertools.product((-1, 1), repeat=4)) / 16
        assert stats.sign_flip_p(d) == pytest.approx(brute)

    def test_bootstrap_deterministic_and_contains_point(self):
        diffs = [0.0, 0.5, 1.0, 0.0, 0.5, -0.5, 1.0, 0.0]
        first = stats.bootstrap_ci(diffs, 2000, seed=7)
        assert first == stats.bootstrap_ci(diffs, 2000, seed=7)
        assert first[0] <= sum(diffs) / len(diffs) <= first[1]
        assert stats.bootstrap_ci([0.25] * 5, 500, seed=1) == (0.25, 0.25)


# ---------------------------------------------------------------------------
# Resources and CLI
# ---------------------------------------------------------------------------

class TestResourcesAndCli:
    def test_unknown_cost_is_not_zero(self, job):
        _write_trial(job, "a__1", "a", 1.0, cost=2.0, seconds=10,
                     tokens={"n_input_tokens": 5, "n_output_tokens": 7, "n_cache_tokens": None})
        _write_trial(job, "b__1", "b", 0.0, seconds=30)  # no agent_result at all
        r = resources(build_slots(load_trials(job), ["arm"])["slots"], "arm")
        assert (r["cost_usd_known"], r["cost_unknown_slots"]) == (2.0, 1)
        assert r["cost_per_solve"] == 2.0 and r["cost_per_solve_is_lower_bound"]
        assert (r["n_input_tokens"], r["n_output_tokens"], r["n_cache_tokens_unknown_slots"]) == (
            5, 7, 2)
        assert (r["wall_clock_total_s"], r["wall_clock_median_s"], r["wall_clock_p90_s"]) == (
            40, 20, 30)

    def test_cost_per_solve_na_without_passes(self, job):
        _write_trial(job, "a__1", "a", 0.0, cost=1.0)
        r = resources(build_slots(load_trials(job), ["arm"])["slots"], "arm")
        assert r["cost_per_solve"] is None and not r["cost_per_solve_is_lower_bound"]

    def test_arm_by_agent_groups_one_job_dir(self, tmp_path, capsys):
        for task in ("t1", "t2"):
            _write_trial(tmp_path, f"{task}__x", task, 1.0, agent="afk", variant="full")
            _write_trial(tmp_path, f"{task}__y", task, 0.0, agent="claude-code")
        out = tmp_path / "out.json"
        manifest = tmp_path / "m.json"
        manifest.write_text(json.dumps({"arms": [{"label": "claude-code"}, "afk-full"],
                                        "tasks": ["t1", "t2"], "n_attempts": 1}))
        assert main([str(tmp_path), "--manifest", str(manifest), "--baseline", "claude-code",
                     "--json", str(out)]) == 0
        data = json.loads(out.read_text())
        assert data["arms"] == ["claude-code", "afk-full"]
        assert data["pass_rates"]["afk-full"] == {"passes": 2, "slots": 2}
        assert data["comparisons"][0]["primary"]["effect_pp"] == pytest.approx(100.0)
        assert len(data["slots"]) == 4
        assert "PRIMARY" in capsys.readouterr().out

    def test_old_two_directory_form(self, tmp_path):
        a, b = tmp_path / "arm-a", tmp_path / "arm-b"
        _write_trial(a, "t__1", "t", 1.0)
        _write_trial(b, "t__1", "t", 0.0)
        proc = subprocess.run([sys.executable, str(_SCRIPT), str(a), str(b)],
                              capture_output=True, text=True, check=True)
        assert "arm-a: 100.0%  (1/1)" in proc.stdout
        assert "arm-b: 0.0%  (0/1)" in proc.stdout
        assert "exact McNemar" in proc.stdout
        assert "PASS" in proc.stdout and "FAIL" in proc.stdout

    def test_three_arms_state_multiplicity(self, tmp_path, capsys):
        dirs = [tmp_path / n for n in ("a", "b", "c")]
        for d in dirs:
            _write_trial(d, "t__1", "t", 1.0)
        assert main([str(d) for d in dirs]) == 0
        assert "no correction applied" in capsys.readouterr().out

    def test_unknown_baseline_errors(self, tmp_path):
        _write_trial(tmp_path / "a", "t__1", "t", 1.0)
        _write_trial(tmp_path / "b", "t__1", "t", 1.0)
        assert main([str(tmp_path / "a"), str(tmp_path / "b"), "--baseline", "zzz"]) == 1
