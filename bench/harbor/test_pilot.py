"""Offline preregistration tests. No job, container or API is started."""

from collections import Counter
from copy import deepcopy
from decimal import Decimal
import json
from pathlib import Path
import shlex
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
# Non-network fixture: top-level task.toml parents in the pinned GitHub tree.
UNIVERSE = """
adaptive-rejection-sampler bn-fit-modify break-filter-js-from-html build-cython-ext build-pmars
build-pov-ray caffe-cifar-10 cancel-async-tasks chess-best-move circuit-fibsqrt cobol-modernization
code-from-image compile-compcert configure-git-webserver constraints-scheduling count-dataset-tokens
crack-7z-hash custom-memory-heap-crash db-wal-recovery distribution-search dna-assembly dna-insert
extract-elf extract-moves-from-video feal-differential-cryptanalysis feal-linear-cryptanalysis
filter-js-from-html financial-document-processor fix-code-vulnerability fix-git fix-ocaml-gc
gcode-to-text git-leak-recovery git-multibranch gpt2-codegolf headless-terminal hf-model-inference
install-windows-3.11 kv-store-grpc large-scale-text-editing largest-eigenval
llm-inference-batching-scheduler log-summary-date-ranges mailman make-doom-for-mips
make-mips-interpreter mcmc-sampling-stan merge-diff-arc-agi-task model-extraction-relu-logits
modernize-scientific-stack mteb-leaderboard mteb-retrieve multi-source-data-merger
nginx-request-logging openssl-selfsigned-cert overfull-hbox password-recovery path-tracing-reverse
path-tracing polyglot-c-py polyglot-rust-c portfolio-optimization protein-assembly prove-plus-comm
pypi-server pytorch-model-cli pytorch-model-recovery qemu-alpine-ssh qemu-startup query-optimize
raman-fitting regex-chess regex-log reshard-c4-data rstan-to-pystan sam-cell-seg sanitize-git-repo
schemelike-metacircular-eval sparql-university sqlite-db-truncate sqlite-with-gcov
torch-pipeline-parallelism torch-tensor-parallelism train-fasttext tune-mjcf video-processing
vulnerable-secret winning-avg-corewars write-compressor
""".split()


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
    assert "Frozen draw verified: 16 of 73" in capsys.readouterr().out
    task_list.write_text("\n".join(UNIVERSE[:-1]) + "\n", encoding="utf-8")
    with pytest.raises(SystemExit, match="2"):
        pilot_draw.main([str(task_list), "--check"])
    assert "Excluded tasks missing" in capsys.readouterr().err


def test_spec_consistency_and_exclusions():
    for key in ("dataset", "task_repository", "task_commit", "harbor_version"):
        assert SPEC[key] == NIGHTLY[key]
    assert SPEC["version"] == 1
    assert SPEC["n_attempts"] == 2
    assert SPEC["concurrency"] == 2
    assert SPEC["max_retries"] == 0
    assert SPEC["environment"] == "docker"
    assert SPEC["timeout_multiplier"] == 1.0
    assert set(SPEC["excluded_tasks"]) == OCTOBER | set(NIGHTLY["tasks"])
    for name, reasons in SPEC["excluded_tasks"].items():
        assert ("October exploratory tuning set" in reasons) == (name in OCTOBER)
        assert ("nightly tuning set" in reasons) == (name in NIGHTLY["tasks"])
    assert set(SPEC["tasks"]).isdisjoint(SPEC["excluded_tasks"])
    assert len(set(SPEC["tasks"])) == SPEC["draw"]["sample_size"] == 16
    assert [arm["label"] for arm in SPEC["arms"]] == ["afk-full", "claude-code"]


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
    assert Decimal(SPEC["max_budget_usd"]) * slots == Decimal(SPEC["total_stop_usd"]) == Decimal("80.00")
    with pytest.raises(ValueError, match="aggregate stop"):
        pilot_run.validate_spec_and_tasks({**SPEC, "max_budget_usd": "1.26"}, tmp_path)


def test_harbor_model_and_trial_expansion(tmp_path, monkeypatch):
    config_module = pytest.importorskip("harbor.models.job.config")
    plan_module = pytest.importorskip("harbor.job_plan")
    factory_module = pytest.importorskip("harbor.agents.factory")
    # The immutable null in the Claude options must suppress this Harbor fallback.
    monkeypatch.setenv("CLAUDE_CODE_MAX_TURNS", "3")
    raw = pilot_run.harbor_config(SPEC, tmp_path / "build.tgz", tmp_path, tmp_path / "out")
    config = config_module.JobConfig.model_validate(raw)
    slots = plan_module.JobPlan.build_trial_configs(config, config.tasks, job_id=UUID(int=0))
    assert [slot.task.path.name for slot in slots] == [
        name for _ in range(SPEC["n_attempts"]) for name in SPEC["tasks"] for _ in SPEC["arms"]
    ]
    assert Counter((slot.task.path.name, slot.agent.name or slot.agent.import_path) for slot in slots) == {
        (name, arm.get("name", arm.get("import_path"))): 2
        for name in SPEC["tasks"] for arm in SPEC["arms"]
    }
    assert all(slot.agent_timeout_multiplier is None and slot.timeout_multiplier == 1.0 for slot in slots)
    factory = factory_module.AgentFactory
    afk, cc = (factory.create_agent_from_config(arm, logs_dir=tmp_path) for arm in config.agents)
    assert (afk.name(), cc.name()) == ("afk", "claude-code")
    for flags in (afk._build_cli_flags(), cc.build_cli_flags()):
        args = shlex.split(flags)
        assert args[args.index("--effort") + 1] == "high"
        assert args[args.index("--max-budget-usd") + 1] == "1.25"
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
    assert pilot_run.main([*cli_args, "--prepare-only"]) == 0
    out = capsys.readouterr().out
    if token:
        assert token not in out
    for arm in json.loads(out)["agents"]:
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
    name = SPEC["tasks"][0]
    (Path(cli_args[3]) / name / "task.toml").unlink()
    with pytest.raises(SystemExit, match="2"):
        pilot_run.main(cli_args)
    assert f"Missing or invalid pinned task: {name}" in capsys.readouterr().err
    assert not Path(cli_args[-1]).exists()


def test_unfrozen_spec_cannot_launch(tmp_path):
    spec = deepcopy(SPEC)
    spec["tasks"].clear()
    with pytest.raises(ValueError, match="NOT FROZEN"):
        pilot_run.validate_spec_and_tasks(spec, tmp_path)
