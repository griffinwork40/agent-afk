# Terminal-Bench paired harness pilot — preregistration v1 (2026-12-08)

**Question:** With the same configured primary model, tasks and limits, what is
the difference in task pass fraction between the full agent-afk harness and
Claude Code? This compares the harnesses as shipped (prompts, tools, delegation,
and default internal behavior), not individual features or identical token use.

## Fixed design

[`pilot.json`](pilot.json) is the protocol. Harbor **0.23.0** schedules both arms
in **one local Docker job**: 16 tasks × 2 attempts × 2 arms = 64 slots, concurrency
2, zero Harbor retries. No restart, resume, replacement slots, or paid smoke run.
The arms run the same pinned Terminal-Bench **2.0** task instructions, environment
and verifier. The recursive pinned GitHub tree yielded 89 top-level `task.toml`
parents. The union of the October and nightly tuning sets excludes 16 distinct
names, leaving 73 eligible. The seed comes only from the pinned commit; the
hash-ranked draw and the SHA-256 of the full sorted, LF-terminated name list are
recorded in the spec. No redraws or task substitutions. Harbor queues slots in
attempt → frozen task order → arm order (`afk-full`, then `claude-code`); the
actual start/finish order may vary under concurrency.

| Arm | Version and settings |
| --- | --- |
| `afk-full` | agent-afk **7.4.0**, built from the source commit recorded in the spec, supplied as a local `pnpm pack` tarball to the full adapter. `max_turns=1,000,000`: intentionally non-binding relative to time/spend; the CLI otherwise defaults to 10. |
| `claude-code` | Harbor built-in Claude Code adapter, CLI pinned to **2.1.337** via `kwargs.version`; auto-update disabled. `max_turns=null` leaves the CLI's unlimited default and suppresses Harbor's environment fallback. |

Both use `anthropic/claude-sonnet-4-6`, explicit effort `high`, the task's own
execution, build and verifier time limits at **1.0×**, and the same 360-second
Harbor agent-setup default. There are no per-arm time overrides, added prompt text, or
operator-injected skills, MCP, settings, or memory. Turn counts are not comparable
across harnesses; optional internal model/tool choices remain part of the harness
under test. Check observed CLI versions and reported primary models against the
pins. If changing the primary model, commit the shared spec field before launch.

Both receive the **same credential**, either one direct Anthropic API key or one
Claude Code OAuth token. The runner refuses ambiguous or inconsistent credential
inputs or routing overrides. No proxy or provider override. Use one dedicated
credential with no concurrent use by unrelated jobs; record credential *type*
only. Check provider terms, account limits, and model access before launch. Run
on one isolated Linux amd64 Docker host, with no shared workspace, mounted host
credentials or other benchmark jobs. Record the Docker version and host resources.

## Analysis and reporting

**Primary:** A pass is a finite numeric `verifier_result.rewards.reward >= 1`
(booleans and strings are not numeric). Missing, unreadable or invalid rewards
are zero; all 64 scheduled slots count.
For each task, compute `afk-full` passes / 2 minus `claude-code` passes / 2. Average
those 16 differences with equal task weights. Report in percentage points, with
a 95% paired percentile bootstrap interval: resample the 16 task differences
with replacement, 10,000 sample means, fixed seed **0**, using the scorer's
2.5th and 97.5th percentile rule. Do not bootstrap individual attempts.

**Sensitivity:** Pair attempts by ordinal within each task and arm, in trial
start-time order (unknown last, tie by trial directory name), without looking at
rewards. Harbor does not emit an explicit attempt index, so the ordinal can be
ambiguous after a trial record is lost. Report missing/unattributed results and
this limitation. Drop each pair with an infrastructure failure in either arm,
then recompute per-task fractions using the retained pairs; omit tasks with no
remaining pair and bootstrap the remaining task differences by the same method.
Report dropped pair and task counts; if none remain, report sensitivity as
unavailable. The primary includes all scheduled slots regardless.

Infrastructure includes load/build/install/setup failures (including setup
and build timeouts), credential/auth or provider availability/quota failures,
broken verifier execution, and missing/unreadable/invalid results without a
known behavioral stop. **Agent execution timeouts and budget-cap stops in either
arm are behavior, not infrastructure**, even when they leave no valid reward.
Retain them in sensitivity as zero if there is no valid reward. Normal task
failures, policy refusals, and unexpected binding of the AFK turn limit are also
behavior. Resolve ambiguous failures using structured status/phase and machine
error codes under the above rules, not arm win/loss or hand-selected exclusions.

Report the primary effect, its interval and interval width, and the sensitivity result.
If the primary interval includes zero, say **“no detectable difference”**; that
is not equivalence. Never state a ranking or winner or make a leaderboard claim
from this pilot. Sixteen tasks can only reveal large gaps. The realized interval
width is the honest statement of precision. Do not use ancillary p-values as a
decision rule; the interval is descriptive with this small a task sample.

## Stop rules and publication

The per-trial `max_budget_usd` is **$1.25** in each arm; the configured aggregate
bound is **$80** (`64 × $1.25`). It is **not a billing guarantee**: AFK can overshoot
slightly (in-flight requests, delegation, and provider accounting; see
[README.md, lines 291–293](README.md#L291-L293)). Claude Code uses a client-side
estimate and can likewise exceed it. OAuth may consume subscription allowance;
reported cost is not necessarily billed dollars. The launcher is not a live
aggregate meter. The operator must be present to monitor available usage and
interrupt the single job at observed/estimated aggregate spend of **$80** or
quota exhaustion; delayed or missing accounting can make the realized total
higher. Do not launch if a hard $80 billing ceiling is required but cannot be
enforced by the account. Monitor infrastructure and cost, not interim pass rates.

Stop at completion of the scheduled slots, or abort on a pin, auth, or shared
infrastructure problem that makes continued execution invalid (such as a Docker
or provider outage). A single isolated task failure is not a reason to stop.
Never stop on the observed effect. On abort, retain the partial job, score all
scheduled slots as specified, and report the stop and counts as an incomplete
pilot. Do not restart to fill missing slots.

Publish the protocol SHA, the effective sanitized configuration, AFK tarball
SHA-256 and source commit, observed versions and model, credential type (not
value), task-level scheduled/passed counts by arm, failure/missing counts, effect
and interval, sensitivity/counts, and sanitized score JSON after review. Report
known cost, tokens and agent wall time and their missing counts by arm; do not
impute zero for missing usage. Retain raw job artifacts locally, including on
abort. Do not upload raw logs/trajectories, credential material, absolute local
paths, or task solutions.

## Commands (maintainer only)

**Do not start the pilot until the separate manifest-aware scorer lands and its
sensitivity handling is verified against the rule above for both harnesses.**
Use a fresh checkout containing the merged pilot and scorer, and Python 3.13
with Harbor 0.23.0 (wheel hash in `requirements-harness.txt`). Build the tarball
in a separate clean checkout at the exact commit in `pilot.json`, using its
pinned pnpm and Node 22, as the nightly does. Review the source commit before
packing: the runner checks tarball name/version and records the digest, but
cannot infer the source commit from the archive. Run the following from the
checkout containing the protocol and scorer:

```sh
umask 077
ROOT=$(pwd)
DATA="$ROOT/bench/harbor/jobs/pilot-data"
BUILD="$DATA/afk-build"
TASKS="$DATA/terminal-bench"
PACK="$DATA/package"
OUT="$ROOT/bench/harbor/jobs/paired-pilot-v1"
PY="$(uv tool dir)/harbor/bin/python"  # or equivalent Python 3.13 with the pinned Harbor
COMMIT=$("$PY" -c 'import json; print(json.load(open("bench/harbor/pilot.json"))["task_commit"])')
AFK_COMMIT=$("$PY" -c 'import json; print(json.load(open("bench/harbor/pilot.json"))["arms"][0]["build_commit"])')
mkdir -p "$PACK"
git worktree add --detach "$BUILD" "$AFK_COMMIT"
(
  cd "$BUILD" && pnpm install --frozen-lockfile &&
    pnpm --dir dashboard install --frozen-lockfile && pnpm build:dist &&
    pnpm pack --pack-destination "$PACK"
)
git init "$TASKS"
git -C "$TASKS" fetch --depth=1 https://github.com/laude-institute/terminal-bench-2.git "$COMMIT"
git -C "$TASKS" checkout --detach FETCH_HEAD
git -C "$TASKS" ls-tree -r --name-only HEAD | sed -n 's|^\([^/]*\)/task\.toml$|\1|p' > "$DATA/task-universe.txt"
"$PY" -m bench.harbor.pilot_draw "$DATA/task-universe.txt" --check
"$PY" -m bench.harbor.pilot_run --package "$PACK/agent-afk-7.4.0.tgz" --tasks "$TASKS" --output "$OUT" --prepare-only
```

Export exactly one approved credential out of band (no shell tracing). Only
when the prerequisites above are met, run the following once and score after
it finishes or stops:

```sh
"$PY" -m bench.harbor.pilot_run --package "$PACK/agent-afk-7.4.0.tgz" --tasks "$TASKS" --output "$OUT"
python bench/harbor/compare.py "$OUT/terminal-bench-paired-harness-pilot" --arm-by agent --manifest bench/harbor/pilot.json --baseline claude-code --json "$OUT/score.json"
```

The scorer interface above lands separately. Preserve its bootstrap defaults
(`--seed 0 --resamples 10000`) and record the scorer commit.

## Deviations
