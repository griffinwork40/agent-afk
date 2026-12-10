"""Write only the manifest-aware pilot scorer's fields from one Harbor shard."""

import argparse
from datetime import datetime
import json
import math
from pathlib import Path
import re

from bench.harbor.pilot_draw import SPEC_PATH
from bench.harbor.pilot_run import selected_tasks


def timestamp(value: object) -> bool:
    if not isinstance(value, str) or not re.fullmatch(
        r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})", value, re.ASCII
    ):
        return False
    try:
        datetime.fromisoformat(value)
    except ValueError:
        return False
    return True


def number(value: object) -> bool:
    try:
        return type(value) in (int, float) and math.isfinite(value)
    except OverflowError:
        return False


def pick(record: dict, schema: dict) -> dict:
    """Rebuild each object, never copy an arbitrary object or free-form string."""
    result = {}
    for key, rule in schema.items():
        if key not in record:
            continue
        value = record[key]
        if value is None:
            result[key] = None
        elif isinstance(rule, dict):
            if isinstance(value, dict):
                result[key] = pick(value, rule)
        elif rule(value):
            result[key] = value
    return result


def sanitize(job_dir: Path, output: Path, task: str) -> tuple[int, int]:
    """Return written/skipped counts; missing slots stay missing for the scorer."""
    if output.resolve().is_relative_to(job_dir.resolve()) or job_dir.resolve().is_relative_to(output.resolve()):
        raise ValueError("Raw and sanitized directories must be separate")
    output.mkdir(parents=True, exist_ok=False)
    written = skipped = 0
    # Harbor 0.23 generates the on-disk trial name, not the agent or verifier.
    prefix = task[:32].rstrip("_-")
    trial_dir_name = re.compile(re.escape(prefix) + r"__[a-zA-Z0-9]{7}")
    for path in sorted(job_dir.glob("*/result.json")):
        name = path.parent.name
        if path.is_symlink() or path.parent.is_symlink() or not trial_dir_name.fullmatch(name):
            skipped += 1
            continue
        try:
            record = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError, RecursionError):
            skipped += 1
            continue
        if not isinstance(record, dict) or record.get("task_name") != task or record.get("trial_name") != name:
            skipped += 1
            continue
        clean = pick(record, {
            "task_name": lambda value: value == task,
            "trial_name": lambda value: value == name,
            "started_at": timestamp,
            "agent_info": {"name": lambda value: value in ("afk", "claude-code")},
            "config": {"agent": {"kwargs": {"variant": lambda value: value == "full"}}},
            "verifier_result": {"rewards": {"reward": number}},
            # Harbor sets this to type(e).__name__; never export messages or tracebacks.
            "exception_info": {"exception_type": lambda value: isinstance(value, str)
                               and re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{0,79}", value)},
            "agent_result": {"cost_usd": number, "n_input_tokens": number,
                             "n_output_tokens": number, "n_cache_tokens": number},
            "agent_execution": {"started_at": timestamp, "finished_at": timestamp},
        })
        target = output / name / "result.json"
        target.parent.mkdir()
        target.write_text(json.dumps(clean, allow_nan=False, indent=2) + "\n", encoding="utf-8")
        written += 1
    return written, skipped


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--task", required=True)
    parser.add_argument("--job-dir", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    try:
        spec = json.loads(SPEC_PATH.read_text(encoding="utf-8"))
        selected_tasks(spec, args.task)
        written, skipped = sanitize(args.job_dir, args.output, args.task)
    except (OSError, ValueError):
        # The runner is public; never dump data or paths from invalid records.
        parser.exit(1, "Pilot sanitization failed; inspect the sanitizer and shard paths.\n")
    print(f"Sanitized {written} trial records; skipped {skipped} unreadable or unexpected records.")


if __name__ == "__main__":
    main()
