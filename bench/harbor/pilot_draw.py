"""Recompute or check the pilot draw from a one-task-name-per-line universe."""

import argparse
from collections.abc import Iterable
from decimal import Decimal
import hashlib
import json
from pathlib import Path
import re

SPEC_PATH = Path(__file__).with_name("pilot.json")
UNIVERSE_PATH = SPEC_PATH.with_name("pilot-universe.json")
TUNING_REASONS = {"October exploratory tuning set", "nightly tuning set"}
TASK_NAME = re.compile(r"[a-z0-9]+(?:[.-][a-z0-9]+)*")


def sha256(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def canonical_universe(names: Iterable[str]) -> list[str]:
    names = sorted(names)
    if any(not TASK_NAME.fullmatch(name) for name in names):
        raise ValueError("Task list must contain literal task names, one per line")
    if len(names) != len(set(names)):
        raise ValueError("Duplicate task names in task list")
    return names


def feasibility_exclusions(rows: Iterable[dict]) -> dict[str, list[str]]:
    excluded = {}
    for row in rows:
        reasons = []
        size = row["compressed_amd64_bytes"]
        if size is None:
            reasons.append("image size unverified")
        elif type(size) is not int or size <= 0:
            raise ValueError("Invalid compressed amd64 image size")
        elif size > 2_000_000_000:
            reasons.append(f"compressed amd64 image {size} bytes > 2000000000 bytes")
        if (seconds := row["agent_timeout_sec"]) > 7200:
            reasons.append(f"agent timeout {seconds:g} s > 7200 s")
        if (memory := row["memory"]) is not None:
            # Harbor interprets task.toml's legacy G/M/K as binary units.
            if not re.fullmatch(r"[0-9]+(?:\.[0-9]+)?[GMK]", memory):
                raise ValueError("Invalid declared task memory")
            gib = Decimal(memory[:-1]) / {"G": 1, "M": 1024, "K": 1024**2}[memory[-1]]
            if gib > 7:
                reasons.append(f"declared memory {memory} > 7G")
        if (cpus := row["cpus"]) is not None and cpus > 2:
            reasons.append(f"declared cpus {cpus} > 2")
        if gpu := row["gpu"]:
            reasons.append(f"declared GPU requirement: {gpu}")
        if reasons:
            excluded[row["name"]] = reasons
    return excluded


def check_universe(spec: dict, universe: dict) -> None:
    if universe["task_commit"] != spec["task_commit"]:
        raise ValueError("Pilot measurements must be from the pinned task commit")
    check_draw((row["name"] for row in universe["tasks"]), spec)
    expected = {name: [r for r in reasons if r in TUNING_REASONS]
                for name, reasons in spec["excluded_tasks"].items()}
    for name, reasons in feasibility_exclusions(universe["tasks"]).items():
        expected.setdefault(name, []).extend(reasons)
    if {name: reasons for name, reasons in expected.items() if reasons} != spec["excluded_tasks"]:
        raise ValueError("Frozen feasibility exclusions do not match the universe measurements")


def draw_tasks(names: Iterable[str], spec: dict) -> dict:
    universe = canonical_universe(names)
    excluded = set(spec["excluded_tasks"])
    if missing := excluded.difference(universe):
        raise ValueError(f"Excluded tasks missing from universe: {', '.join(sorted(missing))}")
    eligible = [name for name in universe if name not in excluded]
    size = spec["draw"]["sample_size"]
    if not 0 < size <= len(eligible):
        raise ValueError("Not enough eligible tasks for the requested draw")
    seed = sha256(spec["task_commit"])
    return {
        "seed": seed,
        "universe_count": len(universe),
        "eligible_count": len(eligible),
        "universe_sha256": sha256("".join(f"{name}\n" for name in universe)),
        "tasks": sorted(eligible, key=lambda name: (sha256(f"{seed}\n{name}"), name))[:size],
    }


def check_draw(names: Iterable[str], spec: dict) -> None:
    if not spec["tasks"]:
        raise ValueError("PILOT DRAW NOT FROZEN")
    for key, actual in draw_tasks(names, spec).items():
        expected = spec["tasks"] if key == "tasks" else spec["draw"][key]
        if expected != actual:
            raise ValueError(f"Frozen pilot draw mismatch: {key}")


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("task_list", type=Path)
    parser.add_argument("--check", action="store_true", help="Require an exact match to pilot.json")
    args = parser.parse_args(argv)
    try:
        spec = json.loads(SPEC_PATH.read_text(encoding="utf-8"))
        names = args.task_list.read_text(encoding="utf-8").splitlines()
        if args.check:
            check_universe(spec, json.loads(UNIVERSE_PATH.read_text(encoding="utf-8")))
            check_draw(names, spec)
            print(f"Frozen draw verified: {len(spec['tasks'])} of {spec['draw']['eligible_count']} eligible tasks")
        else:
            print(json.dumps(draw_tasks(names, spec), indent=2))
    except (OSError, ValueError) as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    main()
