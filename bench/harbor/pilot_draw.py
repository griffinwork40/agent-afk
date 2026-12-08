"""Recompute or check the pilot draw from a one-task-name-per-line universe."""

import argparse
from collections.abc import Iterable
import hashlib
import json
from pathlib import Path
import re

SPEC_PATH = Path(__file__).with_name("pilot.json")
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
            check_draw(names, spec)
            print(f"Frozen draw verified: {len(spec['tasks'])} of {spec['draw']['eligible_count']} eligible tasks")
        else:
            print(json.dumps(draw_tasks(names, spec), indent=2))
    except (OSError, ValueError) as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    main()
