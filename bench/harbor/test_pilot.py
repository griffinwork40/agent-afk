"""Offline preregistration tests. No job, container or API is started."""

from collections import Counter
from copy import deepcopy
from decimal import Decimal
import hashlib
import io
import json
from pathlib import Path
import shlex
import subprocess
import tarfile
from uuid import UUID

import pytest

from bench.harbor import pilot_draw, pilot_run

SPEC = json.loads(pilot_draw.SPEC_PATH.read_text(encoding="utf-8"))
NIGHTLY = json.loads(pilot_draw.SPEC_PATH.with_name("nightly.json").read_text(encoding="utf-8"))
OCTOBER = set("""
    break-filter-js-from-html gpt2-codegolf largest-eigenval llm-inference-batching-scheduler
    log-summary-date-ranges merge-diff-arc-agi-task pytorch-model-cli reshard-c4-data
    winning-avg-corewars write-compressor
""".split())
MEASUREMENTS = json.loads(pilot_draw.UNIVERSE_PATH.read_text(encoding="utf-8"))
UNIVERSE = [row["name"] for row in MEASUREMENTS["tasks"]]


def test_draw_determinism_and_freeze():
    assert pilot_draw.draw_tasks(UNIVERSE, SPEC) == pilot_draw.draw_tasks(reversed(UNIVERSE), SPEC)
    pilot_draw.check_draw(UNIVERSE, SPEC)
    with pytest.raises(ValueError, match="universe_sha256"):
        pilot_draw.check_draw(["a-different-task" if name == "video-processing" else name
                               for name in UNIVERSE], SPEC)


def test_check_mode_rejects_different_draw(tmp_path, capsys):
    task_list = tmp_path / "task-names.txt"
    task_list.write_text("\n".join(reversed(UNIVERSE)) + "\n", encoding="utf-8")
    pilot_draw.main([str(task_list), "--check"])
    assert "Frozen draw verified: 16 of 66" in capsys.readouterr().out
    task_list.write_text("\n".join(UNIVERSE[:-1]) + "\n", encoding="utf-8")
    with pytest.raises(SystemExit, match="2"):
        pilot_draw.main([str(task_list), "--check"])
    assert "Excluded tasks missing" in capsys.readouterr().err


def test_spec_consistency_and_exclusions():
    for key in ("dataset", "task_repository", "task_commit", "harbor_version"):
        assert SPEC[key] == NIGHTLY[key]
    assert SPEC["version"] == 2
    assert SPEC["host_runner"] == "ubuntu-latest"
    assert SPEC["sharding"] == "per-task"
    assert SPEC["max_parallel_shards"] == 2
    assert SPEC["shard_timeout_minutes"] == 350
    assert SPEC["n_attempts"] == 2
    assert SPEC["concurrency"] == 2
    assert SPEC["max_retries"] == 0
    assert SPEC["environment"] == "docker"
    assert SPEC["timeout_multiplier"] == 1.0
    assert SPEC["arms"][0]["build_commit"] == "4b3a12c4bec97e5c87f289c27ea88ddecfb90fea"
    assert SPEC["arms"][0]["package_version"] == "7.4.0"
    assert set(SPEC["tasks"]).isdisjoint(SPEC["excluded_tasks"])
    assert len(set(SPEC["tasks"])) == SPEC["draw"]["sample_size"] == 16
    assert [arm["label"] for arm in SPEC["arms"]] == ["afk-full", "claude-code"]


def test_exclusions_are_exactly_the_tuning_sets_and_measured_rules():
    assert MEASUREMENTS["task_commit"] == SPEC["task_commit"]
    assert len(UNIVERSE) == len(set(UNIVERSE)) == 89
    assert SPEC["draw"]["universe_sha256"] == "3778b86071c74c8a342222cfff41089916adb5c7338d1afa69f42c9cae21fe3e"
    assert SPEC["draw"]["seed"] == "d7de946b7fa50b5aa439753edf1cbb2e9a210a40e9ceefe35c1c6129788186ed"
    expected = {}
    for name in OCTOBER:
        expected.setdefault(name, []).append("October exploratory tuning set")
    for name in NIGHTLY["tasks"]:
        expected.setdefault(name, []).append("nightly tuning set")
    feasibility = pilot_draw.feasibility_exclusions(MEASUREMENTS["tasks"])
    assert set(feasibility) == {
        "build-pov-ray", "hf-model-inference", "mcmc-sampling-stan", "mteb-leaderboard",
        "mteb-retrieve", "pytorch-model-recovery", "rstan-to-pystan",
    }
    for name, reasons in feasibility.items():
        expected.setdefault(name, []).extend(reasons)
    assert SPEC["excluded_tasks"] == expected
    pilot_draw.check_universe(SPEC, MEASUREMENTS)


def test_feasibility_strict_thresholds_and_unverified_images():
    limits = dict(name="task", agent_timeout_sec=7200, memory="7G", cpus=2, gpu=0,
                  compressed_amd64_bytes=2_000_000_000)
    assert pilot_draw.feasibility_exclusions([limits]) == {}
    assert pilot_draw.feasibility_exclusions([dict(limits, compressed_amd64_bytes=None)]) == {
        "task": ["image size unverified"],
    }
    assert pilot_draw.feasibility_exclusions([dict(limits, gpu=1)]) == {
        "task": ["declared GPU requirement: 1"],
    }


def test_config_has_two_symmetric_arms(tmp_path):
    package, tasks, output = (tmp_path / name for name in ("build.tgz", "tasks", "out"))
    config = pilot_run.harbor_config(SPEC, package, tasks, output)
    assert config["tasks"] == [{"path": str(tasks.resolve() / name), "source": SPEC["dataset"]}
                               for name in SPEC["tasks"]]
    assert config["n_attempts"] == SPEC["n_attempts"]
    assert config["n_concurrent_trials"] == SPEC["concurrency"]
    assert config["retry"] == {"max_retries": 0}
    assert config["environment"] == {"type": "docker"}
    assert config["timeout_multiplier"] == 1.0
    afk, cc = config["agents"]
    assert afk["import_path"] == "bench.harbor.afk_agent:AfkAgent"
    assert cc["name"] == "claude-code"
    assert afk["kwargs"]["variant"] == "full" and "variant" not in cc["kwargs"]
    assert afk["kwargs"]["afk_package"] == str(package.resolve())
    assert afk["kwargs"]["max_turns"] == 1000000 and cc["kwargs"]["max_turns"] is None
    assert cc["kwargs"]["version"] == "2.1.337"
    assert afk["kwargs"]["effort"] == cc["kwargs"]["reasoning_effort"] == "high"
    for arm in (afk, cc):
        assert arm["model_name"] == SPEC["model"]
        assert arm["kwargs"]["max_budget_usd"] == SPEC["max_budget_usd"]
        assert not {"override_timeout_sec", "max_timeout_sec", "override_setup_timeout_sec"}.intersection(arm)


def test_cap_arithmetic_and_rejection(tmp_path):
    slots = len(SPEC["arms"]) * len(SPEC["tasks"]) * SPEC["n_attempts"]
    assert slots == 64
    assert SPEC["max_budget_usd"] == "3.00"
    assert Decimal(SPEC["max_budget_usd"]) * slots == Decimal(SPEC["total_stop_usd"]) == Decimal("192.00")
    with pytest.raises(ValueError, match="aggregate stop"):
        pilot_run.validate_spec_and_tasks({**SPEC, "max_budget_usd": "3.01"}, tmp_path)
    with pytest.raises(ValueError, match="aggregate stop"):
        pilot_run.validate_spec_and_tasks({**SPEC, "total_stop_usd": "193.00"}, tmp_path)


def test_harbor_model_and_trial_expansion(tmp_path, monkeypatch):
    config_module = pytest.importorskip("harbor.models.job.config")
    plan_module = pytest.importorskip("harbor.job_plan")
    factory_module = pytest.importorskip("harbor.agents.factory")
    # The immutable null in the Claude options must suppress this Harbor fallback.
    monkeypatch.setenv("CLAUDE_CODE_MAX_TURNS", "3")
    task = SPEC["tasks"][0]
    raw = pilot_run.harbor_config(SPEC, tmp_path / "build.tgz", tmp_path, tmp_path / "out", task=task)
    assert raw["tasks"] == [{"path": str(tmp_path.resolve() / task), "source": SPEC["dataset"]}]
    config = config_module.JobConfig.model_validate(raw)
    slots = plan_module.JobPlan.build_trial_configs(config, config.tasks, job_id=UUID(int=0))
    assert [slot.task.path.name for slot in slots] == [task] * 4
    assert [slot.agent.name or slot.agent.import_path for slot in slots] == [
        SPEC["arms"][0]["import_path"], "claude-code",
    ] * 2
    assert Counter((slot.task.path.name, slot.agent.name or slot.agent.import_path) for slot in slots) == {
        (task, arm.get("name", arm.get("import_path"))): 2 for arm in SPEC["arms"]
    }
    assert all(slot.agent_timeout_multiplier is None and slot.timeout_multiplier == 1.0 for slot in slots)
    factory = factory_module.AgentFactory
    afk, cc = (factory.create_agent_from_config(arm, logs_dir=tmp_path) for arm in config.agents)
    assert (afk.name(), cc.name()) == ("afk", "claude-code")
    for flags in (afk._build_cli_flags(), cc.build_cli_flags()):
        args = shlex.split(flags)
        assert args[args.index("--effort") + 1] == "high"
        assert args[args.index("--max-budget-usd") + 1] == "3.00"
    assert "--max-turns" not in cc.build_cli_flags()
    assert cc.version() == "2.1.337"


@pytest.mark.parametrize("key, token", [
    (pilot_run.API_KEY, "test-api-key"),
    (pilot_run.OAUTH_TOKEN, "sk-ant-oat01-test-token"),
])
def test_harbor_resolves_same_credential_for_both_arms(tmp_path, monkeypatch, key, token):
    config_module = pytest.importorskip("harbor.models.job.config")
    factory_module = pytest.importorskip("harbor.agents.factory")
    for name in (*pilot_run.AUTH_OVERRIDES, pilot_run.API_KEY, pilot_run.OAUTH_TOKEN):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv(key, token)
    config = pilot_run.harbor_config(SPEC, tmp_path / "build.tgz", tmp_path, tmp_path, credential=key)
    agents = config_module.JobConfig.model_validate(config).agents
    factory = factory_module.AgentFactory
    afk, cc = (factory.create_agent_from_config(arm, logs_dir=tmp_path) for arm in agents)
    # Harbor's Trial scopes AFK's extra_env into agent.run(); Claude Code also
    # resolves credentials explicitly and can override that scoped environment.
    assert afk.extra_env == {key: token}
    assert cc._resolve_auth_env() == {key: token}
    assert token not in json.dumps(config)


@pytest.fixture
def cli_args(tmp_path, monkeypatch):
    for key in (*pilot_run.AUTH_OVERRIDES, pilot_run.API_KEY, pilot_run.OAUTH_TOKEN):
        monkeypatch.delenv(key, raising=False)

    def forbidden(*args, **kwargs):
        pytest.fail("A prepare-only or rejected launch must not start a process or launch Harbor")

    monkeypatch.setattr(pilot_run, "launch", forbidden)
    monkeypatch.setattr(pilot_run.subprocess, "run", forbidden)
    monkeypatch.setattr(pilot_run, "preflight", lambda *args: "fixture-package-digest")
    tasks = tmp_path / "tasks"
    for name in SPEC["tasks"]:
        (tasks / name).mkdir(parents=True)
        (tasks / name / "task.toml").touch()
    return ["--package", str(tmp_path / "build.tgz"), "--tasks", str(tasks),
            "--output", str(tmp_path / "out")]


@pytest.mark.parametrize("key, token", [
    (None, None),
    (pilot_run.API_KEY, "test-key-not-a-secret"),
    (pilot_run.OAUTH_TOKEN, "sk-ant-oat01-test-not-a-secret"),
])
def test_prepare_only_prints_placeholders_not_values(cli_args, key, token, monkeypatch, capsys):
    if key:
        monkeypatch.setenv(key, token)
    task = SPEC["tasks"][0]
    assert pilot_run.main([*cli_args, "--task", task, "--prepare-only"]) == 0
    out = capsys.readouterr().out
    raw = json.loads(out)
    assert len(raw["tasks"]) == 1 and Path(raw["tasks"][0]["path"]).name == task
    if token:
        assert token not in out
    for arm in raw["agents"]:
        assert {k: v for k, v in arm["env"].items() if k in (pilot_run.API_KEY, pilot_run.OAUTH_TOKEN)} == (
            {key: "${" + key + "}"} if key else {}
        )
    assert not Path(cli_args[-1]).exists()


@pytest.mark.parametrize("env, message", [
    ({}, "Set exactly one"),
    ({pilot_run.API_KEY: "test-key", pilot_run.OAUTH_TOKEN: "sk-ant-oat01-fake"}, "Ambiguous"),
    ({pilot_run.API_KEY: "test-key", "CLAUDE_FORCE_OAUTH": "true"}, "mismatch risk"),
    ({pilot_run.OAUTH_TOKEN: "sk-ant-oat01-fake", "ANTHROPIC_AUTH_TOKEN": "other-key"}, "mismatch risk"),
    ({pilot_run.API_KEY: "sk-ant-oat01-fake"}, "type or whitespace mismatch"),
])
def test_bad_credentials_refuse_to_launch(cli_args, env, message, monkeypatch, capsys):
    for key, value in env.items():
        monkeypatch.setenv(key, value)
    with pytest.raises(SystemExit, match="2"):
        pilot_run.main(cli_args)
    error = capsys.readouterr().err
    assert message in error
    assert all(value not in error for value in env.values())
    assert not Path(cli_args[-1]).exists()


def test_missing_task_refuses_to_launch(cli_args, monkeypatch, capsys):
    monkeypatch.setenv(pilot_run.API_KEY, "test-key")
    shard, name = SPEC["tasks"][:2]
    (Path(cli_args[3]) / name / "task.toml").unlink()
    with pytest.raises(SystemExit, match="2"):
        pilot_run.main([*cli_args, "--task", shard])
    assert f"Missing or invalid pinned task: {name}" in capsys.readouterr().err
    assert not Path(cli_args[-1]).exists()


@pytest.mark.parametrize("task", ["build-pov-ray", "unknown-task", "../sqlite-db-truncate"])
def test_bad_shards_are_rejected_before_prepare(cli_args, task, capsys):
    with pytest.raises(SystemExit, match="2"):
        pilot_run.main([*cli_args, "--task", task, "--prepare-only"])
    assert "literal name from the frozen pilot draw" in capsys.readouterr().err


def test_launch_requires_explicit_shard(cli_args, monkeypatch, capsys):
    monkeypatch.setenv(pilot_run.API_KEY, "test-key")
    with pytest.raises(SystemExit, match="2"):
        pilot_run.main(cli_args)
    assert "requires --task" in capsys.readouterr().err


def test_manifest_guard_explains_legacy_scorer(monkeypatch):
    monkeypatch.setattr(pilot_run.subprocess, "run", lambda *args, **kwargs:
                        subprocess.CompletedProcess(args, 1, stdout="Usage: compare.py JOB_A JOB_B"))
    with pytest.raises(ValueError, match=r"compare.py lacks .*--manifest.*PR #5646"):
        pilot_run.require_scorer()


def test_unfrozen_spec_cannot_launch(tmp_path):
    spec = deepcopy(SPEC)
    spec["tasks"].clear()
    with pytest.raises(ValueError, match="NOT FROZEN"):
        pilot_run.validate_spec_and_tasks(spec, tmp_path)


def _make_tgz(path: Path, pkg_json: bytes) -> Path:
    """Build a minimal .tgz with package/package.json at the given path."""
    with tarfile.open(path, "w:gz") as archive:
        info = tarfile.TarInfo(name="package/package.json")
        info.size = len(pkg_json)
        archive.addfile(info, io.BytesIO(pkg_json))
    return path


def test_package_digest_happy_path(tmp_path):
    pkg_json = json.dumps({"name": "agent-afk", "version": "1.2.3"}).encode()
    tgz = _make_tgz(tmp_path / "build.tgz", pkg_json)
    digest = pilot_run.package_digest(tgz, "1.2.3")
    assert digest == hashlib.sha256(tgz.read_bytes()).hexdigest()


def test_package_digest_wrong_suffix(tmp_path):
    p = tmp_path / "build.tar.gz"
    p.write_bytes(b"")
    with pytest.raises(ValueError, match="Supply a local .tgz"):
        pilot_run.package_digest(p, "1.0.0")


def test_package_digest_wrong_version(tmp_path):
    pkg_json = json.dumps({"name": "agent-afk", "version": "1.2.3"}).encode()
    tgz = _make_tgz(tmp_path / "build.tgz", pkg_json)
    with pytest.raises(ValueError, match="not the pinned agent-afk"):
        pilot_run.package_digest(tgz, "9.9.9")


def test_package_digest_wrong_name(tmp_path):
    pkg_json = json.dumps({"name": "other-pkg", "version": "1.0.0"}).encode()
    tgz = _make_tgz(tmp_path / "build.tgz", pkg_json)
    with pytest.raises(ValueError, match="not the pinned agent-afk"):
        pilot_run.package_digest(tgz, "1.0.0")


def test_verify_task_checkout_happy_path(tmp_path, monkeypatch):
    tasks = tmp_path / "tasks"
    tasks.mkdir()
    # check_draw needs the full universe (all 73 tasks including excluded ones)
    for name in UNIVERSE:
        (tasks / name).mkdir()
        (tasks / name / "task.toml").touch()

    calls = []
    def fake_check_output(argv, *, text):
        calls.append(argv)
        subcmd = argv[3]  # git -C <tasks> <subcmd> ...
        if subcmd == "rev-parse" and "--show-toplevel" in argv:
            return str(tasks) + "\n"
        if subcmd == "rev-parse" and "HEAD" in argv:
            return SPEC["task_commit"] + "\n"
        if subcmd == "status":
            return ""
        raise AssertionError(f"Unexpected git call: {argv}")

    monkeypatch.setattr(pilot_run.subprocess, "check_output", fake_check_output)
    # check_draw reads SPEC universe_sha256; we just ensure no exception
    pilot_run.verify_task_checkout(SPEC, tasks)
    # All calls used -C <tasks>
    assert all(argv[2] == str(tasks) for argv in calls)


@pytest.mark.parametrize("bad_case,git_responses", [
    ("wrong_toplevel", {"--show-toplevel": "/other/path", "HEAD": "", "status": ""}),
    ("wrong_head",     {"--show-toplevel": None, "HEAD": "0" * 40, "status": ""}),
    ("dirty_tree",     {"--show-toplevel": None, "HEAD": None, "status": " M task.toml"}),
])
def test_verify_task_checkout_rejects(tmp_path, monkeypatch, bad_case, git_responses):
    tasks = tmp_path / "tasks"
    tasks.mkdir()

    def fake_check_output(argv, *, text):
        if "--show-toplevel" in argv:
            val = git_responses["--show-toplevel"]
            return (str(tasks) if val is None else val) + "\n"
        if "HEAD" in argv and "status" not in argv:
            val = git_responses["HEAD"]
            return (SPEC["task_commit"] if val is None else val) + "\n"
        if "status" in argv:
            return git_responses["status"]
        raise AssertionError(f"Unexpected: {argv}")

    monkeypatch.setattr(pilot_run.subprocess, "check_output", fake_check_output)
    with pytest.raises(ValueError, match="clean checkout"):
        pilot_run.verify_task_checkout(SPEC, tasks)
