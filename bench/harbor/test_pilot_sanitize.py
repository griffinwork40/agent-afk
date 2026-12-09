"""Offline checks for the public-record boundary."""

import json

import pytest

from bench.harbor.pilot_sanitize import sanitize

TASK = "sqlite-db-truncate"
FIRST = f"{TASK}__abcd123"
SECOND = f"{TASK}__abcd124"
SECRET = "sk-ant-api03-fake-do-not-export"
STAMP = "2026-12-08T18:00:00.123456Z"


def write_trial(job, name, record):
    path = job / name / "result.json"
    path.parent.mkdir(parents=True)
    path.write_text(json.dumps(record), encoding="utf-8")
    return path


def test_only_allowlisted_scorer_fields_leave_runner(tmp_path):
    job, output = tmp_path / "raw", tmp_path / "out"
    path = write_trial(job, FIRST, {
        "task_name": TASK, "trial_name": FIRST, "started_at": STAMP,
        "agent_info": {"name": "afk", "version": SECRET},
        "config": {"agent": {"kwargs": {"variant": "full", "secret": SECRET}, "env": {"key": SECRET}}},
        "verifier_result": {"rewards": {"reward": 1, "key": SECRET}},
        "exception_info": {"exception_type": "AfkBudgetCapError", "exception_message": SECRET},
        "agent_result": {"cost_usd": 2.1, "n_input_tokens": 20, "n_output_tokens": 10,
                         "n_cache_tokens": 5, "metadata": {"key": SECRET}},
        "agent_execution": {"started_at": STAMP, "finished_at": STAMP, "key": SECRET},
        "key": SECRET,
    })
    (job / "result.json").write_text(SECRET, encoding="utf-8")
    (path.parent / "config.json").write_text(SECRET, encoding="utf-8")
    (path.parent / "agent.log").write_text(SECRET, encoding="utf-8")
    write_trial(job, SECOND, {"task_name": TASK, "trial_name": SECOND, "agent_info": {"name": "claude-code"},
                              "agent_result": None, "exception_info": None})

    assert sanitize(job, output, TASK) == (2, 0)
    assert {p.relative_to(output).as_posix() for p in output.rglob("*") if p.is_file()} == {
        f"{FIRST}/result.json", f"{SECOND}/result.json",
    }
    text = (output / FIRST / "result.json").read_text(encoding="utf-8")
    assert SECRET not in text
    assert json.loads(text) == {
        "task_name": TASK, "trial_name": FIRST, "started_at": STAMP,
        "agent_info": {"name": "afk"}, "config": {"agent": {"kwargs": {"variant": "full"}}},
        "verifier_result": {"rewards": {"reward": 1}}, "exception_info": {"exception_type": "AfkBudgetCapError"},
        "agent_result": {"cost_usd": 2.1, "n_input_tokens": 20, "n_output_tokens": 10, "n_cache_tokens": 5},
        "agent_execution": {"started_at": STAMP, "finished_at": STAMP},
    }
    assert json.loads((output / SECOND / "result.json").read_text()) == {
        "task_name": TASK, "trial_name": SECOND, "agent_info": {"name": "claude-code"},
        "agent_result": None, "exception_info": None,
    }


def test_rejects_malformed_records_and_values_inside_allowed_fields(tmp_path):
    job, output = tmp_path / "raw", tmp_path / "out"
    path = write_trial(job, FIRST, {
        "task_name": TASK, "trial_name": FIRST, "started_at": SECRET,
        "agent_info": {"name": SECRET}, "config": SECRET,
        "exception_info": {"exception_type": SECRET},
        "agent_result": {"cost_usd": float("nan"), "n_cache_tokens": True, "n_input_tokens": {"env": SECRET}},
        "verifier_result": {"rewards": {"reward": SECRET}},
    })
    write_trial(job, SECOND, {}).write_text("{" + SECRET, encoding="utf-8")
    write_trial(job, f"{TASK}__unexpected", {"task_name": TASK, "trial_name": f"{TASK}__unexpected"})
    assert sanitize(job, output, TASK) == (1, 2)
    clean = (output / path.parent.name / "result.json").read_text()
    assert SECRET not in clean
    assert json.loads(clean) == {
        "task_name": TASK, "trial_name": FIRST, "agent_info": {},
        "exception_info": {}, "agent_result": {}, "verifier_result": {"rewards": {}},
    }
    # Never reuse a destination that could contain an earlier artifact or raw file.
    with pytest.raises(FileExistsError):
        sanitize(job, output, TASK)


def test_missing_job_is_safe_during_dry_run_or_early_failure(tmp_path):
    output = tmp_path / "out"
    assert sanitize(tmp_path / "absent", output, TASK) == (0, 0)
    assert not list(output.iterdir())
