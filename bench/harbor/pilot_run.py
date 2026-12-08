"""Build or launch the preregistered paired pilot (see PILOT.md)."""

import argparse
from collections.abc import Mapping
from decimal import Decimal, InvalidOperation
import hashlib
from importlib.metadata import PackageNotFoundError, version
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile

from bench.harbor.pilot_draw import SPEC_PATH, TASK_NAME, UNIVERSE_PATH, check_draw, check_universe

API_KEY = "ANTHROPIC_API_KEY"
OAUTH_TOKEN = "CLAUDE_CODE_OAUTH_TOKEN"
# The installed Claude Code adapter also reads host env, not just AgentConfig.env.
# These can select another endpoint or auth method (or force OAuth over an API key).
AUTH_OVERRIDES = (
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "CLAUDE_FORCE_OAUTH",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
    "AWS_BEARER_TOKEN_BEDROCK",
)


def select_credential(environ: Mapping[str, str], *, required: bool) -> str | None:
    keys = [key for key in (API_KEY, OAUTH_TOKEN) if environ.get(key, "").strip()]
    if not keys and required:
        raise ValueError(f"Set exactly one of {API_KEY} or {OAUTH_TOKEN}")
    if len(keys) > 1:
        raise ValueError(f"Ambiguous credential types: unset one of {API_KEY} or {OAUTH_TOKEN}")
    if overrides := [key for key in AUTH_OVERRIDES if environ.get(key, "").strip()]:
        raise ValueError(f"Credential or endpoint mismatch risk; unset {', '.join(overrides)}")
    if not keys:
        return None
    key = keys[0]
    value = environ[key]
    # AFK selects Bearer vs x-api-key from the token prefix, not its env-var name.
    if value != value.strip() or value.startswith("sk-ant-oat01-") != (key == OAUTH_TOKEN):
        raise ValueError(f"Credential type or whitespace mismatch in {key}")
    return key


def selected_tasks(spec: dict, task: str | None) -> list[str]:
    if task is None:
        return spec["tasks"]
    if not TASK_NAME.fullmatch(task) or task not in spec["tasks"]:
        raise ValueError("Shard task must be a literal name from the frozen pilot draw")
    return [task]


def harbor_config(spec: dict, package: Path, tasks: Path, output: Path,
                  *, credential: str | None = None, task: str | None = None) -> dict:
    if credential not in (None, API_KEY, OAUTH_TOKEN):
        raise ValueError("Unknown pilot credential type")
    shared_env = {credential: "${" + credential + "}"} if credential else {}
    agents = []
    for arm in spec["arms"]:
        kwargs = {**arm["kwargs"], "max_budget_usd": spec["max_budget_usd"]}
        if arm["label"] == "afk-full":
            agent = {"import_path": arm["import_path"]}
            kwargs.update(afk_package=str(package.resolve()), effort=spec["reasoning_effort"])
        else:
            agent = {"name": arm["name"]}
            kwargs["reasoning_effort"] = spec["reasoning_effort"]
        agents.append(dict(agent, model_name=spec["model"],
                           env={**arm.get("env", {}), **shared_env}, kwargs=kwargs))
    return dict(
        job_name=spec["name"], jobs_dir=str(output.resolve()), n_attempts=spec["n_attempts"],
        n_concurrent_trials=spec["concurrency"], retry={"max_retries": spec["max_retries"]},
        environment={"type": spec["environment"]}, timeout_multiplier=spec["timeout_multiplier"],
        # DatasetConfig(path=...) enumerates Path.iterdir() order. Explicit local
        # tasks preserve the frozen order and avoid glob matching.
        tasks=[{"path": str(tasks.resolve() / name), "source": spec["dataset"]}
               for name in selected_tasks(spec, task)],
        agents=agents,
    )


def validate_spec(spec: dict) -> None:
    if not spec["tasks"]:
        raise ValueError("PILOT DRAW NOT FROZEN")
    if [arm["label"] for arm in spec["arms"]] != ["afk-full", "claude-code"]:
        raise ValueError("Expected afk-full then claude-code")
    if not spec["model"].startswith("anthropic/claude-"):
        raise ValueError("The pilot requires one direct Anthropic Claude model")
    selected = set(spec["tasks"])
    if (len(selected) != len(spec["tasks"]) or len(selected) != spec["draw"]["sample_size"]
            or selected.intersection(spec["excluded_tasks"])):
        raise ValueError("Invalid frozen task selection")
    if spec["n_attempts"] != 2 or spec["max_retries"] != 0:
        raise ValueError("The pilot requires two attempts per arm, with no Harbor retries")
    cap = Decimal(spec["max_budget_usd"])
    slots = len(spec["tasks"]) * len(spec["arms"]) * spec["n_attempts"]
    stop = Decimal(spec["total_stop_usd"])
    if (not cap.is_finite() or not stop.is_finite() or cap <= 0 or slots <= 0
            or cap * slots != stop):
        raise ValueError("Trial caps exceed the preregistered aggregate stop")
    if (spec["version"] != 2 or spec["host_runner"] != "ubuntu-latest"
            or spec["sharding"] != "per-task" or spec["concurrency"] != 2
            or spec["max_parallel_shards"] != 2 or not 1 <= spec["shard_timeout_minutes"] <= 350):
        raise ValueError("Invalid hosted shard configuration")
    check_universe(spec, json.loads(UNIVERSE_PATH.read_text(encoding="utf-8")))


def validate_spec_and_tasks(spec: dict, tasks: Path) -> None:
    validate_spec(spec)
    for name in spec["tasks"]:
        if not (tasks / name / "task.toml").is_file():
            raise ValueError(f"Missing or invalid pinned task: {name}")


def verify_task_checkout(spec: dict, tasks: Path) -> None:
    def git(*args: str) -> str:
        return subprocess.check_output(["git", "-C", str(tasks), *args], text=True).strip()

    if (Path(git("rev-parse", "--show-toplevel")).resolve() != tasks.resolve()
            or git("rev-parse", "HEAD") != spec["task_commit"]
            or git("status", "--porcelain", "--untracked-files=all")):
        raise ValueError("Use a clean checkout at the pinned task commit")
    check_draw((p.parent.name for p in tasks.glob("*/task.toml") if p.is_file()), spec)


def package_digest(package: Path, package_version: str) -> str:
    if package.suffix != ".tgz":
        raise ValueError("Supply a local .tgz from pnpm pack")
    with tarfile.open(package, "r:gz") as archive:
        manifest = archive.extractfile("package/package.json")
        if manifest is None:
            raise ValueError("Missing package.json in the AFK tarball")
        with manifest:
            raw = manifest.read(65 * 1024)
        if len(raw) >= 65 * 1024:
            raise ValueError("package.json in the AFK tarball exceeds 64 KiB")
        metadata = json.loads(raw)
    if (metadata.get("name"), metadata.get("version")) != ("agent-afk", package_version):
        raise ValueError("The tarball is not the pinned agent-afk package version")
    with package.open("rb") as reader:
        return hashlib.file_digest(reader, "sha256").hexdigest()


def preflight(spec: dict, config: dict, package: Path, tasks: Path) -> str:
    """Validate a prepared job without launching Harbor or expanding credentials."""
    try:
        installed_harbor = version("harbor")
    except PackageNotFoundError:
        installed_harbor = None
    if installed_harbor != spec["harbor_version"]:
        raise ValueError(f"Use Python with Harbor {spec['harbor_version']} installed")
    from harbor.models.job.config import JobConfig
    from harbor.models.task.task import Task

    JobConfig.model_validate(config)
    verify_task_checkout(spec, tasks)
    for name in spec["tasks"]:
        if not Task.is_valid_dir(tasks / name):
            raise ValueError(f"Harbor cannot load the pinned task: {name}")
    return package_digest(package, spec["arms"][0]["package_version"])


def require_scorer() -> None:
    scorer = SPEC_PATH.with_name("compare.py")
    if not scorer.is_file():
        raise ValueError(f"Scorer script not found: {scorer}")
    # The pre-manifest scorer exits 1 on --help, not 0 like argparse does.
    probe = subprocess.run([sys.executable, str(scorer), "--help"],
                           capture_output=True, text=True, check=False)
    missing = [flag for flag in ("--arm-by", "--manifest", "--baseline") if flag not in probe.stdout]
    if probe.returncode != 0 or missing or not re.search(r"--json(?![\w-])", probe.stdout):
        raise ValueError("compare.py lacks the manifest-aware CLI (--manifest); merge PR #5646 before launch")


def launch(spec: dict, config: dict, digest: str, output: Path, credential: str) -> int:
    require_scorer()
    afk = spec["arms"][0]
    output.mkdir(parents=True, exist_ok=True)
    if (output / config["job_name"]).exists():
        raise ValueError("Pilot job already exists; do not resume or retry")
    config_path = output / "config.json"
    with config_path.open("x", encoding="utf-8") as file:
        json.dump(config, file, indent=2)
        file.write("\n")
    (output / "launch.json").write_text(json.dumps({
        "credential_type": credential,
        "afk_build_commit": afk["build_commit"],  # Build provenance per PILOT.md.
        "afk_package_sha256": digest,
    }, indent=2) + "\n", encoding="utf-8")
    env = dict(os.environ, HARBOR_TELEMETRY="0", PYTHON_DOTENV_DISABLED="1")
    # Do not let Harbor's .env.local fallback reintroduce other credential types.
    for key in (*AUTH_OVERRIDES, API_KEY, OAUTH_TOKEN, "CLAUDE_CODE_MAX_OUTPUT_TOKENS",
                "CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING"):
        if key != credential:
            env.pop(key, None)
    return subprocess.run([sys.executable, "-m", "harbor.cli.main", "run", "-c", str(config_path)],
                          env=env, check=False).returncode


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--package", type=Path, required=True, help="Pinned agent-afk .tgz")
    parser.add_argument("--tasks", type=Path, required=True, help="Pinned Terminal-Bench checkout")
    parser.add_argument("--output", type=Path, required=True, help="New launch output directory")
    parser.add_argument("--task", help="One task from the frozen draw (required to launch)")
    parser.add_argument("--prepare-only", action="store_true", help="Validate and print config without starting Harbor")
    args = parser.parse_args(argv)
    try:
        spec = json.loads(SPEC_PATH.read_text(encoding="utf-8"))
        validate_spec_and_tasks(spec, args.tasks)
        credential = select_credential(os.environ, required=not args.prepare_only)
        if not args.prepare_only and args.task is None:
            raise ValueError("A hosted pilot launch requires --task")
        config = harbor_config(spec, args.package, args.tasks, args.output,
                               credential=credential, task=args.task)
        digest = preflight(spec, config, args.package, args.tasks)
        if args.prepare_only:
            print(json.dumps(config, indent=2))
            return 0
        assert credential is not None
        return launch(spec, config, digest, args.output, credential)
    except (ValueError, InvalidOperation, OSError, tarfile.TarError, subprocess.CalledProcessError) as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    sys.exit(main())
