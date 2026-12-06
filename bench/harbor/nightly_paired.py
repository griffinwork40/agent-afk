"""Analyze the fixed 14-night full/minimal pilot from sanitized JSONL history."""
import argparse
from collections import defaultdict
from itertools import product
import json
from math import sqrt
from pathlib import Path
from statistics import mean, stdev

from bench.harbor.nightly_report import load_history, spec_fingerprint, variant

NIGHTS = 14
ARMS = ("full", "minimal")


def analyze(history: list[dict], specs: dict) -> dict:
    protocols = {arm: {k: v for k, v in specs[arm].items() if k not in {"name", "variant"}}
                 for arm in ARMS}
    tasks = specs["full"]["tasks"]
    if (any(specs[arm]["variant"] != arm for arm in ARMS)
            or protocols["full"] != protocols["minimal"] or len(tasks) != 10 or len(set(tasks)) != 10):
        raise ValueError("Expected matched full/minimal protocols with ten unique tasks")
    fingerprints = {arm: spec_fingerprint(specs[arm]) for arm in ARMS}
    by_run = defaultdict(dict)
    dates = set()
    for row in history:
        arm, meta = variant(row), row["metadata"]
        if meta["event"] != "schedule" or row["spec_fingerprint"] != fingerprints.get(arm):
            continue
        dates.add(meta["date"])
        if row["valid_for_comparison"]:
            key = (meta["date"], meta["run_id"], meta["sha"])
            by_run[key].setdefault(arm, row)

    # Do not stitch reruns or commits together, even on the same date. Use the
    # first published valid pair per date and per workflow run (without attempt).
    by_date = {}
    seen_runs = set()
    for (day, run_id, _), pair in by_run.items():
        run = run_id.rsplit("-", 1)[0]
        if len(pair) == len(ARMS) and day not in by_date and run not in seen_runs:
            by_date[day] = pair
            seen_runs.add(run)
    n = len(by_date)
    result = dict(valid_paired_nights=n, excluded_nights=len(dates - by_date.keys()),
                  required_nights=NIGHTS)
    if n < NIGHTS:
        return {**result, "status": "insufficient_data"}

    selected = list(by_date)[:NIGHTS]
    per_task = {task: dict.fromkeys(ARMS, 0) for task in tasks}
    counts = {arm: dict(missing_rewards=0, timeouts=0, agent_crashes=0, budget_caps=0,
                        usage_incomplete_nights=0) for arm in ARMS}
    for day in selected:
        for arm, row in by_date[day].items():
            tally = counts[arm]
            tally["usage_incomplete_nights"] += row.get("usage_incomplete") is not False
            for task in tasks:
                trial = row["tasks"].get(task, {})
                reward, error = trial.get("reward"), trial.get("error")
                missing = bool(trial.get("missing_reward")) or reward is None or error in {
                    "MissingReward", "MissingTrial"}
                timeout = error == "AgentTimeoutError"
                crash = bool(trial.get("agent_crash"))
                capped = error == "AfkBudgetCapError"
                tally["missing_rewards"] += missing
                tally["timeouts"] += timeout
                tally["agent_crashes"] += crash
                tally["budget_caps"] += capped
                per_task[task][arm] += reward == 1 and not (missing or error or crash)

    # Use one delta per task, not one per trial/night. The exact two-sided
    # sign-flip test assumes independent, sign-symmetric task deltas under H0.
    deltas = [passes["full"] - passes["minimal"] for passes in per_task.values()]
    signed_sums = [abs(sum(d * s for d, s in zip(deltas, signs)))
                   for signs in product((-1, 1), repeat=len(deltas))]
    p_value = sum(s >= abs(sum(deltas)) for s in signed_sums) / len(signed_sums)
    rates = [d / NIGHTS for d in deltas]
    difference = mean(rates)
    # 95% paired t interval, 9 df for the ten task-level rates. It is only
    # approximate and assumes independent, approximately normal task deltas.
    margin = 2.262157 * stdev(rates) / sqrt(len(rates))
    return {**result, "status": "complete", "dates": selected, "passes_by_task": per_task,
            "counts_by_arm": counts, "paired_difference": difference,
            "task_t_interval_95": [max(-1, difference - margin), min(1, difference + margin)],
            "task_sign_flip_p_two_sided": p_value}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("history", type=Path)
    args = parser.parse_args()
    specs = {arm: json.loads(Path(__file__).with_name(name).read_text()) for arm, name in
             zip(ARMS, ("nightly.json", "nightly-minimal.json"))}
    result = analyze(load_history(args.history), specs)
    print(json.dumps(result, indent=2))
    if result["status"] == "insufficient_data":
        parser.exit(1, f"Need {NIGHTS} valid paired nights; found {result['valid_paired_nights']}.\n")


if __name__ == "__main__":
    main()
