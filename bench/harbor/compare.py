#!/usr/bin/env python3
"""compare.py — score every scheduled (arm, task, attempt) slot in Harbor job dirs
and print a per-task table, pass rates, per-arm resources, and a paired comparison
of each arm against a baseline.

Harbor writes one <job>/<trial>/result.json per trial; the reward is at
verifier_result.rewards.reward. Pass means reward >= 1.0.

Usage:
    python bench/harbor/compare.py jobs/arm-a jobs/arm-b [jobs/arm-c ...]
    python bench/harbor/compare.py jobs/one-job --arm-by agent \\
        --manifest bench/harbor/pilot.json --baseline claude-code --json out.json

Every scheduled slot is scored exactly once; a slot with no trial, an unreadable
result.json, or no valid reward scores 0. Per task, pass fraction = passes /
scheduled attempts (no majority vote). Each arm is compared to the baseline in a
PRIMARY analysis (all slots) and a SENSITIVITY analysis (infrastructure-affected
pairs dropped). `--help` documents the scheduling, labelling and statistics rules.

Pure stdlib; results never depend on scipy.
"""

from __future__ import annotations

import argparse
import json
import statistics
import sys
from collections import Counter, defaultdict
from datetime import datetime
from fractions import Fraction
from pathlib import Path

try:  # imported as bench.harbor.compare (tests) ...
    from bench.harbor import compare_stats as stats
    from bench.harbor.nightly_report import _BEHAVIOUR_ERRORS
except ImportError:  # ... or run as a script (bench/harbor is sys.path[0])
    import compare_stats as stats  # type: ignore[no-redef]
    from nightly_report import _BEHAVIOUR_ERRORS  # type: ignore[no-redef]

_RULES = """\
Slot scheduling:
  With --manifest: slots = manifest arms x manifest tasks x n_attempts. Each of the
  keys `arms`, `tasks`, `n_attempts` is optional (falls back to the rule below);
  all other keys are ignored. Manifest arms may be strings or {"label": ...}.
  Without it: arms = the job dirs (--arm-by dir) or the agent labels found
  (--arm-by agent, sorted); tasks = union of tasks observed in any arm; attempts
  for a task = the most trials observed for that task in any arm.
  Agent label = agent_info.name, plus "-<variant>" when config.agent.kwargs.variant
  is set (e.g. afk-full, claude-code).
Attempt order and surplus trials:
  Trials of one (arm, task) are ordered by started_at (unknown last), then trial
  dir name; the k-th trial fills attempt k. Trials beyond the scheduled attempts
  are excluded and counted. Trials for unscheduled arms/tasks are excluded and
  counted. Attempts are paired across arms by this index.
Scoring and labels:
  Pass means a finite numeric reward >= 1.0. A slot with no trial (missing), an
  unparseable result.json (unreadable), no reward (no_reward) or a non-numeric or
  non-finite reward (invalid_reward) scores 0 and stays in the denominator.
  Exceptions listed in nightly_report._BEHAVIOUR_ERRORS (timeouts, budget caps)
  are behaviour; other exceptions, and non-ok slots without one, are
  infrastructure. PRIMARY uses every slot; SENSITIVITY drops each (task, attempt)
  pair where either compared arm has an infrastructure or non-ok slot.
Statistics: effect = mean over tasks of (arm - baseline) pass fraction in pp;
  95% CI = percentile paired bootstrap over tasks (--seed, --resamples); p =
  exact two-sided sign-flip test on task differences; exact McNemar is added
  when every task has one attempt.
Multiplicity: with more than two arms each arm is compared to the baseline and
  p-values are NOT adjusted for multiple comparisons."""

_RESULT_FIELDS = ("n_input_tokens", "n_output_tokens", "n_cache_tokens")


def _number(value) -> float | None:
    """Finite real number or None (bools, strings, NaN and inf are not numbers)."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return float(value) if value == value and abs(value) != float("inf") else None


def _seconds(span) -> float | None:
    try:
        start = datetime.fromisoformat(span["started_at"])
        end = datetime.fromisoformat(span["finished_at"])
    except (TypeError, KeyError, ValueError):
        return None
    return (end - start).total_seconds()


def agent_label(data: dict) -> str | None:
    """Arm label for --arm-by agent (interface shared with the pilot spec)."""
    name = (data.get("agent_info") or {}).get("name")
    agent_cfg = (data.get("config") or {}).get("agent") or {}
    name = name or agent_cfg.get("name")
    if not name:
        return None
    variant = (agent_cfg.get("kwargs") or {}).get("variant")
    return f"{name}-{variant}" if variant else name


def load_trials(job_dir: Path, arm_by: str = "dir") -> list[dict]:
    """Every trial dir under *job_dir* (one with result.json or config.json).

    A trial whose result.json is absent or unparseable is kept as unreadable; its
    task comes from the dir name (Harbor names trials <task>__<suffix>) and, under
    --arm-by agent, its arm is unknown (None).
    """
    trials = []
    for trial_dir in sorted(p for p in job_dir.iterdir() if p.is_dir()):
        path = trial_dir / "result.json"
        if not path.exists() and not (trial_dir / "config.json").exists():
            continue
        rec = dict(trial=f"{job_dir.name}/{trial_dir.name}", readable=False,
                   task=trial_dir.name.split("__")[0], started_at=None,
                   arm=job_dir.name if arm_by == "dir" else None, data={})
        try:
            data = json.loads(path.read_text())
            if not isinstance(data, dict):
                raise ValueError("result.json is not an object")
        except (OSError, ValueError):
            trials.append(rec)
            continue
        rec.update(readable=True, data=data, started_at=data.get("started_at"),
                   task=data.get("task_name") or data.get("trial_name") or rec["task"])
        if arm_by == "agent":
            rec["arm"] = agent_label(data)
        trials.append(rec)
    return trials


def _load_trials(job_dir: Path) -> dict[str, list[float | None]]:
    """Legacy view kept for test_exit_reason.py: {task: [reward or None, ...]}.

    Not used for scoring: it omits unreadable trials and knows nothing of the
    schedule. Use load_trials + build_slots instead.
    """
    out: dict[str, list[float | None]] = {}
    for t in load_trials(job_dir):
        if t["readable"]:
            raw = ((t["data"].get("verifier_result") or {}).get("rewards") or {}).get("reward")
            out.setdefault(t["task"], []).append(_number(raw))
    return out


def score_slot(arm: str, task: str, attempt: int, trial: dict | None) -> dict:
    """One scheduled slot; anything but a finite numeric reward scores 0."""
    slot = dict(arm=arm, task=task, attempt=attempt, trial=None, status="missing",
                reward=None, passed=False, error_type=None, error_class=None,
                cost_usd=None, agent_seconds=None, **{f: None for f in _RESULT_FIELDS})
    if trial is not None:
        slot["trial"] = trial["trial"]
        slot["status"] = "unreadable"
    if trial is not None and trial["readable"]:
        data = trial["data"]
        raw = ((data.get("verifier_result") or {}).get("rewards") or {}).get("reward")
        reward = _number(raw)
        slot["status"] = "no_reward" if raw is None else "ok" if reward is not None else "invalid_reward"
        slot["reward"] = reward
        slot["passed"] = reward is not None and reward >= 1.0
        slot["error_type"] = (data.get("exception_info") or {}).get("exception_type")
        result = data.get("agent_result") or {}
        slot["cost_usd"] = _number(result.get("cost_usd"))
        for field in _RESULT_FIELDS:
            slot[field] = _number(result.get(field))
        slot["agent_seconds"] = _seconds(data.get("agent_execution"))
    if slot["error_type"]:
        slot["error_class"] = ("behaviour" if slot["error_type"] in _BEHAVIOUR_ERRORS
                               else "infrastructure")
    elif slot["status"] != "ok":
        slot["error_class"] = "infrastructure"
    # Sensitivity drops infrastructure only. A behaviour stop (timeout, budget cap)
    # is a genuine failure and stays in as 0 even when it left no valid reward;
    # a reward-less slot with no behaviour stop was labelled infrastructure above.
    slot["sensitivity_excluded"] = slot["error_class"] == "infrastructure"
    return slot


def _manifest_arms(manifest: dict) -> list[str] | None:
    arms = manifest.get("arms")
    if arms is None:
        return None
    return [a["label"] if isinstance(a, dict) else str(a) for a in arms]


def build_slots(trials: list[dict], arms: list[str] | None = None,
                tasks: list[str] | None = None, n_attempts: int | None = None) -> dict:
    """Lay trials onto the schedule. Returns slots plus accounting of excluded trials."""
    unattributed = [t["trial"] for t in trials if t["arm"] is None]
    if arms is None:
        arms = sorted({t["arm"] for t in trials if t["arm"] is not None})
    if tasks is None:
        tasks = sorted({t["task"] for t in trials if t["arm"] in arms or t["arm"] is None})
    groups: dict[tuple[str, str], list[dict]] = defaultdict(list)
    unscheduled = 0
    # Count unreadable (arm=None) trials per task so attempt inference treats a task
    # that has only unreadable trials as having at least 1 attempt rather than 0.
    unattributed_per_task: dict[str, int] = Counter()
    for t in trials:
        if t["arm"] in arms and t["task"] in tasks:
            groups[(t["arm"], t["task"])].append(t)
        elif t["arm"] is None and t["task"] in tasks:
            unattributed_per_task[t["task"]] += 1
        elif t["arm"] is not None:
            unscheduled += 1
    attempts = {task: n_attempts if n_attempts is not None
                else max(max((len(groups[(a, task)]) for a in arms), default=0),
                         unattributed_per_task.get(task, 0))
                for task in tasks}
    slots, surplus = [], Counter()
    for arm in arms:
        for task in tasks:
            ordered = sorted(groups[(arm, task)], key=lambda t: (
                t["started_at"] is None, t["started_at"] or "", t["trial"]))
            for i in range(attempts[task]):
                slots.append(score_slot(arm, task, i + 1, ordered[i] if i < len(ordered) else None))
            surplus[arm] += max(0, len(ordered) - attempts[task])
    return dict(arms=arms, tasks=tasks, attempts=attempts, slots=slots,
                surplus_trials={a: surplus[a] for a in arms},
                unscheduled_trials=unscheduled, unattributed_trials=unattributed)


def pass_rate(slots: list[dict], arm: str) -> tuple[int, int]:
    """(passes, scheduled slots) for *arm*; every scheduled slot is in the denominator."""
    mine = [s for s in slots if s["arm"] == arm]
    return sum(s["passed"] for s in mine), len(mine)


def resources(slots: list[dict], arm: str) -> dict:
    mine = [s for s in slots if s["arm"] == arm]
    passes = sum(s["passed"] for s in mine)
    costs = [s["cost_usd"] for s in mine if s["cost_usd"] is not None]
    secs = [s["agent_seconds"] for s in mine if s["agent_seconds"] is not None]
    out = dict(passes=passes, slots=len(mine), cost_usd_known=sum(costs),
               cost_unknown_slots=len(mine) - len(costs),
               cost_per_solve=sum(costs) / passes if passes else None,
               cost_per_solve_is_lower_bound=bool(passes) and len(costs) < len(mine),
               wall_clock_known_slots=len(secs), wall_clock_total_s=sum(secs),
               wall_clock_median_s=statistics.median(secs) if secs else None,
               wall_clock_p90_s=stats.nearest_rank(secs, 0.9))
    for field in _RESULT_FIELDS:
        out[field] = sum(s[field] for s in mine if s[field] is not None)
        out[field + "_unknown_slots"] = sum(s[field] is None for s in mine)
    return out


def compare(slots: list[dict], baseline: str, arm: str, sensitivity: bool,
            resamples: int, seed: int) -> dict:
    """Paired arm-vs-baseline comparison over (task, attempt) pairs."""
    index = {(s["arm"], s["task"], s["attempt"]): s for s in slots}
    per_task: dict[str, list[tuple[bool, bool]]] = defaultdict(list)
    dropped = 0
    for s in slots:
        if s["arm"] != baseline:
            continue
        other = index[(arm, s["task"], s["attempt"])]
        if sensitivity and (s["sensitivity_excluded"] or other["sensitivity_excluded"]):
            dropped += 1
            continue
        per_task[s["task"]].append((s["passed"], other["passed"]))
    tasks = sorted(per_task)
    base = [Fraction(sum(b for b, _ in per_task[t]), len(per_task[t])) for t in tasks]
    mine = [Fraction(sum(a for _, a in per_task[t]), len(per_task[t])) for t in tasks]
    out = stats.paired_effect(base, mine, resamples, seed)
    out.update(n_pairs=sum(len(v) for v in per_task.values()), dropped_pairs=dropped,
               mcnemar=None)
    if tasks and all(len(per_task[t]) == 1 for t in tasks):
        n10 = sum(a and not b for t in tasks for b, a in per_task[t])
        n01 = sum(b and not a for t in tasks for b, a in per_task[t])
        out["mcnemar"] = dict(arm_wins=n10, baseline_wins=n01,
                              p=stats.mcnemar_exact_p(n10, n01))
    return out


def _mcnemar_p(n10: int, n01: int) -> float | str:
    """Exact two-sided McNemar p in [0, 1]; a string when there are no discordant pairs."""
    if n10 + n01 == 0:
        return "n/a (no discordant pairs)"
    return stats.mcnemar_exact_p(n10, n01)


def _cell(cell_slots: list[dict]) -> str:
    passes = sum(s["passed"] for s in cell_slots)
    text = ("PASS" if passes else "FAIL") if len(cell_slots) == 1 else f"{passes}/{len(cell_slots)}"
    return text + ("!" if any(s["sensitivity_excluded"] for s in cell_slots) else "")


def _fmt(x: float | None, spec: str = ".1f", unit: str = "s") -> str:
    return "n/a" if x is None else format(x, spec) + unit


def report(result: dict) -> None:
    arms, slots = result["arms"], result["slots"]
    by_cell = defaultdict(list)
    for s in slots:
        by_cell[(s["arm"], s["task"])].append(s)
    col_w, arm_w = 40, max(12, *(len(a) + 2 for a in arms))
    header = f"{'task':<{col_w}}" + "".join(f"{a:>{arm_w}}" for a in arms)
    print(header + "\n" + "-" * len(header))
    for task in result["tasks"]:
        print(f"{task[:col_w - 1]:<{col_w}}"
              + "".join(f"{_cell(by_cell[(a, task)]):>{arm_w}}" for a in arms))
    print("(k/n = passes/scheduled attempts; ! = a slot the sensitivity analysis drops)\n")
    status = Counter((s["arm"], s["status"]) for s in slots)
    print("Pass rates (all scheduled slots):")
    for arm in arms:
        passes, n = pass_rate(slots, arm)
        tags = ", ".join(f"{k}={v}" for (a, k), v in sorted(status.items()) if a == arm)
        print(f"  {arm}: {passes / n if n else 0:.1%}  ({passes}/{n})  [{tags}]")
    print(f"Excluded trials: beyond schedule {result['surplus_trials']}, "
          f"unscheduled arm/task {result['unscheduled_trials']}, "
          f"arm unknown (unreadable) {len(result['unattributed_trials'])}\n")
    print("Resources (scheduled slots; unknown cost is not zero):")
    for arm, r in result["resources"].items():
        cps = "n/a" if r["cost_per_solve"] is None else f"${r['cost_per_solve']:.2f}"
        cps = (">= " + cps + " (lower bound)") if r["cost_per_solve_is_lower_bound"] else cps
        token_gaps = sum(r[f + "_unknown_slots"] for f in _RESULT_FIELDS)
        print(f"  {arm}: cost ${r['cost_usd_known']:.2f} known, {r['cost_unknown_slots']} "
              f"unknown; cost/solve {cps}; tokens in {r['n_input_tokens']:.0f} out "
              f"{r['n_output_tokens']:.0f} cache {r['n_cache_tokens']:.0f} ({token_gaps} unknown); "
              f"agent wall-clock "
              f"total {r['wall_clock_total_s']:.0f}s median {_fmt(r['wall_clock_median_s'], '.0f')} "
              f"p90 {_fmt(r['wall_clock_p90_s'], '.0f')} (n={r['wall_clock_known_slots']})")
    for comp in result["comparisons"]:
        print(f"\n{comp['arm']} vs baseline {comp['baseline']} "
              f"(bootstrap seed={result['seed']}, resamples={result['resamples']}):")
        for name in ("primary", "sensitivity"):
            c = comp[name]
            label = ("PRIMARY (all scheduled slots)" if name == "primary" else
                     "SENSITIVITY (drops pairs with an infrastructure/missing slot in either arm)")
            print(f"  {label}:")
            if c["effect_pp"] is None:
                print(f"    no pairs left (dropped {c['dropped_pairs']})")
                continue
            print(f"    effect {c['effect_pp']:+.1f} pp, 95% CI [{c['ci95_pp'][0]:+.1f}, "
                  f"{c['ci95_pp'][1]:+.1f}], sign-flip p={c['sign_flip_p']:.4f} "
                  f"({c['n_tasks']} tasks, {c['n_pairs']} pairs, {c['dropped_pairs']} dropped)")
            if c["mcnemar"]:
                m = c["mcnemar"]
                print(f"    exact McNemar: {comp['arm']} wins={m['arm_wins']}, "
                      f"{comp['baseline']} wins={m['baseline_wins']}, p={m['p']:.4f}")
    if len(result["comparisons"]) > 1:
        print("\nMultiplicity: no correction applied; p-values are per comparison.")


def run(job_dirs: list[Path], arm_by: str, manifest: dict | None = None,
        baseline: str | None = None, seed: int = 0, resamples: int = 10_000) -> dict:
    trials = [t for d in job_dirs for t in load_trials(d, arm_by)]
    manifest = manifest or {}
    arms = _manifest_arms(manifest)
    if arms is None and arm_by == "dir":
        arms = [d.name for d in job_dirs]
    n_attempts = manifest.get("n_attempts")
    if n_attempts is not None and (isinstance(n_attempts, bool) or not isinstance(n_attempts, int)
                                   or n_attempts < 1):
        raise ValueError(f"manifest n_attempts must be a positive integer, got {n_attempts!r}")
    tasks = manifest.get("tasks")
    if tasks is not None and len(set(tasks)) != len(tasks):
        raise ValueError("manifest tasks must be unique")
    if arms is not None and len(set(arms)) != len(arms):
        raise ValueError("manifest arms must be unique")
    if resamples < 1:
        raise ValueError("--resamples must be at least 1")
    result = build_slots(trials, arms, tasks, n_attempts)
    baseline = baseline or (result["arms"][0] if result["arms"] else None)
    if baseline not in result["arms"]:
        raise ValueError(f"baseline {baseline!r} is not one of the arms {result['arms']}")
    result.update(baseline=baseline, seed=seed, resamples=resamples,
                  multiplicity_correction="none",
                  pass_rates={a: dict(zip(("passes", "slots"), pass_rate(result["slots"], a)))
                              for a in result["arms"]},
                  resources={a: resources(result["slots"], a) for a in result["arms"]})
    result["comparisons"] = [
        dict(arm=a, baseline=baseline,
             **{name: compare(result["slots"], baseline, a, name == "sensitivity",
                              resamples, seed) for name in ("primary", "sensitivity")})
        for a in result["arms"] if a != baseline]
    return result


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Score every scheduled Harbor slot and compare arms to a baseline.",
        epilog=_RULES, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("job_dirs", nargs="+", type=Path)
    parser.add_argument("--arm-by", choices=("dir", "agent"),
                        help="arm = job dir name or agent label "
                             "(default: dir with 2+ dirs, agent with one)")
    parser.add_argument("--manifest", type=Path, help="JSON with tasks, n_attempts, arms")
    parser.add_argument("--baseline", help="baseline arm (default: first arm)")
    parser.add_argument("--json", type=Path, dest="json_out", help="write slots and summaries")
    parser.add_argument("--seed", type=int, default=0)
    parser.add_argument("--resamples", type=int, default=10_000)
    args = parser.parse_args(argv)
    for d in args.job_dirs:
        if not d.is_dir():
            print(f"Error: not a directory: {d}", file=sys.stderr)
            return 1
    arm_by = args.arm_by or ("agent" if len(args.job_dirs) == 1 else "dir")
    manifest = json.loads(args.manifest.read_text()) if args.manifest else None
    try:
        result = run(args.job_dirs, arm_by, manifest, args.baseline, args.seed, args.resamples)
    except ValueError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1
    if not result["slots"]:
        print("No trials found in any of the supplied job directories.")
        return 1
    report(result)
    if args.json_out:
        args.json_out.write_text(json.dumps(result, indent=2, default=str) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
