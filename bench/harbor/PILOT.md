# Terminal-Bench paired harness pilot — preregistration v2 (2026-12-08)

**Question:** With the same configured primary model, tasks and limits, what is
the difference in task pass fraction between the full agent-afk harness and
Claude Code? This compares the harnesses as shipped (prompts, tools, delegation,
and default internal behavior), not individual features or identical token use.

## Fixed design

[`pilot.json`](pilot.json) is the protocol. The workflow runs on Linux amd64
GitHub-hosted `ubuntu-latest` runners with Docker. Harbor **0.23.0** runs **one
job per task**: two attempts by each of two arms on the same runner in the same
window. Harbor queues `afk-full`, then `claude-code`, for each attempt, at
concurrency **2**; actual start and finish order may vary. At most **2** shards
run in parallel. There are 16 tasks and 64 slots, zero Harbor retries, no reruns,
resume, replacement slots, or paid smoke run. A shard has a 350-minute job
limit (330 minutes for the launch step, leaving time for validation and upload).
The two slowest shards by configured phase timeouts are `distribution-search`
and `portfolio-optimization`: two waves × (600 s build + 360 s setup + 3600 s
agent + 3600 s verifier) = **4 h 32 min**, plus orchestration and teardown.
That is a phase-time estimate, not a hard bound; the workflow timeout is the limit.

Both arms run the same pinned Terminal-Bench **2.0** instructions, environment,
and verifier. The pinned commit has 89 top-level `task.toml` parents.
Before ranking any names, exclude the 16 distinct October/nightly tuning tasks
and, across the **entire** universe, exclude tasks with any of:

- More than **2 GB** (2,000,000,000 bytes) of compressed Linux amd64 image layers,
  or an image size not verified after two attempts.
- Agent timeout above **7200 s**, declared memory above **7G** (Harbor's binary
  units), declared CPU count above **2**, or any GPU requirement.

[`pilot-universe.json`](pilot-universe.json) records the pinned TOML values and
sizes, measured with `docker manifest inspect --verbose` by summing the Linux
amd64 layer descriptor sizes, not by pulling images. Four exceed the image
threshold, one exceeds the agent timeout, and the same two exceed both memory
and CPU thresholds; no GPU declarations or unverified sizes. All seven are
outside the tuning sets, leaving **66 eligible**. The 16 selected image sizes
sum to **1,756,537,421 compressed bytes**. These filters do not guarantee runtime
fit: uncompressed disk, model and package downloads, and runner load can vary.
Results describe tasks that fit the preregistered standard hosted runner
screen, not all of Terminal-Bench. Heavy-image and very long tasks are excluded.

The seed comes only from the pinned commit; the hash-ranked draw and the SHA-256
of the full sorted, LF-terminated name list are recorded in the spec. No further
redraws or task substitutions.

| Arm | Version and settings |
| --- | --- |
| `afk-full` | agent-afk **7.4.0**, built once from the pinned source commit and shared as one `pnpm pack` tarball across the shards. `max_turns=1,000,000` is intentionally non-binding relative to time and spend; the CLI otherwise defaults to 10. |
| `claude-code` | Harbor built-in Claude Code adapter, CLI pinned to **2.1.337** via `kwargs.version`; auto-update disabled. `max_turns=null` leaves the CLI's unlimited default and suppresses Harbor's environment fallback. |

Both use `anthropic/claude-sonnet-4-6`, explicit effort `high`, the task's own
execution, build and verifier time limits at **1.0×**, and the same 360-second
Harbor agent-setup default. No per-arm time overrides, added prompt text, or
operator-injected skills, MCP, settings, or memory. Turn counts are not comparable
across harnesses; optional internal model/tool choices remain part of the harness.

Both hosted arms receive the same single credential, chosen at dispatch with the
`credential` input: the `ANTHROPIC_API_KEY` Actions secret (`api-key`, the default)
or the `CLAUDE_CODE_OAUTH_TOKEN` Actions secret (`oauth`). Only the chosen secret
is expanded, only in the launch step, and the runner refuses to start unless
exactly one credential type is present. There is no endpoint override. Record the
credential type with the results. A subscription OAuth token is subject to usage
limits and expiry: a limit or expiry during the run is an infrastructure failure,
the affected slots count as 0 in the primary analysis, and they are not rerun.
Prefer the API key unless the subscription has headroom for all 64 trials.
Check provider terms, account limits and model access before launch. Use a
credential with no unrelated concurrent use and no other credentials mounted
into task environments. The pilot and nightly workflow share a concurrency group.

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
behavior. Use structured exception types, not arm win/loss or hand-selected
exclusions. An unreadable record that cannot be exported safely counts as missing.

Report the primary effect, its interval and interval width, and the sensitivity result.
If the primary interval includes zero, say **“no detectable difference”**; that
is not equivalence. Never state a ranking or winner or make a leaderboard claim
from this pilot. Sixteen tasks can only reveal large gaps. The realized interval
width is the honest statement of precision. Do not use ancillary p-values as a
decision rule; the interval is descriptive with this small a task sample.

## Stop rules and public output

The per-trial `max_budget_usd` is **$3.00** in each arm. The v1 $1.25 cap was set
only to fit `64 × $1.25 = $80`. In the uncapped October run on the same model,
3 of 6 `afk-full` passes cost more than $1.25 ($1.75, $1.82, $2.00), whereas
both Claude Code trials over $1.25 failed ($2.11, $4.01). A low cap would therefore
risk suppressing passes asymmetrically. The $3 cap is the same for both arms,
covers those observed passes with headroom, and was set before any pilot trial ran.

The workflow can run unattended. Per-trial caps are the spend control;
**$192** (`64 × $3`) is a nominal ceiling, **not a billing guarantee**. It is not
an aggregate meter. In-flight work and provider accounting can overshoot local
estimates. Do not launch if you need a hard billing ceiling that the account
cannot enforce. Cancel the workflow run on a pin, credential, quota, spend or
shared infrastructure problem; inspect costs and infrastructure, not interim
pass rates. An isolated task failure is not a reason to stop. Never stop on the
observed effect. For a cancelled or incomplete run, score all scheduled slots
using the sanitized records that survived and report the stop and counts. Do
not restart to fill missing slots.

Only the [scorer's allowlisted fields](pilot_sanitize.py) leave a trial runner.
No raw console output, logs, trajectories, configs or unsanitized records are
published or retained outside the runner. Report the protocol/scorer SHA, the
pinned AFK build commit and tarball digest (in the secret-free build log), and
credential type, not value. Report scheduled/passed and failure/missing counts,
effect and interval, sensitivity/counts, usage and agent wall time by arm and
its missing counts (never impute missing usage as zero). Publication cannot
independently confirm observed CLI versions/model beyond the configured pins;
no extra trial fields are exported to do so.

## Commands (maintainer only)

Run only on merged `main` in `griffinwork40/agent-afk`. A dry run builds the
shared tarball, installs the hash-checked Harbor wheel and validates every shard,
including the presence and type of the credential, without starting Harbor or
calling the model. It does not prove provider access or run the scorer.

```sh
gh workflow run harbor-paired-pilot.yml -f dry_run=true   # add -f credential=oauth to use CLAUDE_CODE_OAUTH_TOKEN
```

**Do not start a paid run until the dry run passes, the manifest-aware scorer
(PR #5646) has landed, and you have verified sensitivity handling of budget
stops and timeouts from both harnesses.** Review the pins and authorize the
spend and public reporting first. Dispatch exactly once; do not use Re-run Jobs.

```sh
gh workflow run harbor-paired-pilot.yml -f dry_run=false  # same -f credential=... as the dry run
# To stop a running pilot:
gh run cancel <run-id>
```

The score job writes a text step summary and uploads `report.txt` and `score.json`.
For offline scoring of the available public trial records, with the same scorer
commit, unpack the `paired-pilot-records-*` artifacts into a common `records/`
folder (each contains `<task>/<trial>/result.json`):

```sh
python bench/harbor/compare.py records/*/ --arm-by agent \
  --manifest bench/harbor/pilot.json --baseline claude-code --json score.json
```

If no artifacts survived, pass one empty directory to count all slots as missing.
Keep the scorer's bootstrap defaults (`--seed 0 --resamples 10000`).

## Pre-launch amendments (2026-12-08, before any trial)

- **Cap:** $1.25 → $3.00 in both arms; $80 → $192 nominal aggregate. October
  costs indicated that the original cap would not constrain both arms equally.
- **Host and pairing:** one local Docker job → one two-arm, two-attempt Harbor
  job per task on a standard GitHub-hosted amd64 runner. The available local
  host is arm64 with limited free disk. Per-task sharding fits the hosted runner
  duration, preserves matched conditions, and keeps concurrency 2 per job with
  no more than two simultaneous shards.
- **Feasibility and redraw:** measured all 89 tasks before ranking; kept the
  16 tuning exclusions and removed seven additional tasks for runner fit. The
  seed, ranking algorithm, sample size and full universe hash did not change.
  Left: `hf-model-inference`, `mteb-leaderboard`, `mteb-retrieve` (image size),
  `build-pov-ray` (timeout). Entered: `vulnerable-secret`, `polyglot-c-py`,
  `gcode-to-text`, `distribution-search`. The task/model/arm/package pins and
  primary and sensitivity rules did not change.
- **Operation:** manual main-only workflow, dry run by default, one pinned build,
  explicit per-task launch, one launch-step-only credential (API key by default,
  or the Claude Code OAuth token when selected at dispatch; never both),
  no overlapping nightly, unattended caps and cancel-to-stop instead of a live
  $80 monitor. Scoring is skipped in dry run and requires the manifest-aware
  scorer for any paid run.
- **Publication and validation:** public Actions logs and artifacts cannot contain
  raw Harbor output; only the allowlisted trial records and derived report/JSON
  are published from the evaluation. Added offline checks for the frozen scope,
  shard shape, sanitizer and workflow security contract.

## Deviations
