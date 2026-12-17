# agent-afk

## What This Is

Standalone TypeScript CLI + daemon + Telegram bot built on `@anthropic-ai/sdk`. Binary: `afk`. Node `^22.22.2 || ^24.15.0 || >=26.0.0`, pnpm 11 only (pinned via `package.json#packageManager`). Releases via `pnpm release patch|minor|major` from `main` (`scripts/release.mjs`; CI publishes on tag push).

## Commands

```bash
pnpm install                                       # pnpm exclusively
pnpm build                                         # tsc + web UI (dashboard/) + copy *.md prompts → dist/
pnpm test                                          # vitest run (all)
pnpm test src/agent/session.test.ts                # single file (NO --; pnpm 10+ drops args after --)
pnpm test src/agent/session.test.ts -t "sends a message"   # single test by name
pnpm test:coverage                                 # CI gate with coverage floors
pnpm test:pty                                      # PTY suite (separate config, own CI job)
pnpm lint                                          # tsc --noEmit (strict)
pnpm lint:tests:check                             # CI gate: error-count ratchet

pnpm audit:sdk:check                               # CI gate: unlocked SDK symbols
pnpm audit:env:check                               # CI gate: no raw process.env reads
pnpm scan:env:check                                # CI gate: env-registry in sync
pnpm audit:chalk:check                             # CI gate: no raw chalk.<color>
pnpm audit:styledlen:check                         # CI gate: no .length/.padEnd/.padStart on palette-styled strings
pnpm audit:filesize:check                          # 350-code-line ceiling
pnpm audit:filesize:update                         # regenerate baseline after a split
pnpm audit:funcsize:check                          # 200-line function ceiling
pnpm audit:funcsize:update                         # regenerate function baseline
pnpm audit:module-state:check                      # no duplicated singletons across siblings
pnpm audit:test-waits:check                        # no new bare vi.waitFor calls or fixed sleeps in tests
pnpm audit:test-waits:update                       # regenerate baseline after migration
pnpm audit:clones:check                            # no NEW copy-paste clones vs origin/main
pnpm fix:pins:check                                # SHA-256 pins for vendored agents + bundled skills
pnpm audit:deps                                    # pnpm audit --audit-level=critical --prod
pnpm check:audits                                  # run all CI audit gates locally
pnpm regen:generated                               # resolve all generated-file merge conflicts
pnpm release                                       # release pipeline (scripts/release.mjs)
```

Every gate above plus `pnpm lint` and `pnpm build` runs on each PR — run locally before pushing.

## Keeping the docs site current

The docs site (`website/`, docs.agentafk.com) is kept honest by deterministic gates in CI lint-build and `pnpm check:audits` (so also pre-push). When one fails, fix the docs in the same PR:

| Gate fails | Meaning | Fix |
|---|---|---|
| `scan:cli:check` / `scan:slash:check` / `scan:config:check` / `scan:env:check` | a generated reference page is out of date | run the matching `pnpm scan:<x>` and commit; never hand-edit `reference/{cli,slash-commands,config-keys,environment-variables}.mdx` |
| `scan:surface:check` | `docs/public-surface.json` no longer matches the code registries | `pnpm scan:surface` and commit the snapshot |
| `docs:surface:check` | a command, slash command, tool, config key, or hook is named on no hand-written page | document it on the page for that task (see `pnpm docs:impact --base origin/main` for where), or add a reasoned entry to `website/docs-backlog.json`; remove entries once documented |
| `docs:refs:check` | a hand-written page names a command, flag, slash command, `AFK_*` var, config key, tool, or hook that no longer exists | update the page to the current name (verify in code); `{/* docs-refs-ignore-next-line */}` only for deliberate historical examples |
| `scan:docs-coverage:check` / `docs:links:check` | a tool or hook is missing from its reference page, or a link/sidebar entry is broken | add the entry or fix the link |

Behaviour changes that rename nothing are not caught mechanically: when you change what a user-facing feature does, update its guide. `pnpm docs:report` prints the backlog, symbols only covered by generated pages, `feat` commits since the last docs change, and a ready prompt for drafting the docs.

### Running

```bash
pnpm dev                                     # tsx — runs CLI once (no watch mode)
afk chat "hi" / afk interactive / afk daemon # one-shot / REPL / cron headless
pnpm telegram:start                          # Telegram bot
```

### Pre-push hook

`pnpm install` installs a pre-push hook that refuses direct updates to `main` unless **every** new commit subject starts with `chore(release):` or `docs(changelog):`. Open a PR for other changes. An intentional human override is `AFK_ALLOW_MAIN_PUSH=1 git push` (audits still run). Refusals name the offending commit's short SHA and subject; unreadable ranges instead suggest `git fetch`. New remote `main` branches check the entire reachable history before examining subjects; seeding a new remote `main` needs the intentional human override `AFK_ALLOW_MAIN_PUSH=1 git push` to avoid that full-history scan. Merge commits and all their parents are checked too. Deletions, tags and other branches are unaffected by this guard.

The hook then runs `pnpm check:audits`. Audit checks fail open for a broken environment (missing dependencies, Node or pnpm); the main-push guard runs first and does not. Bypass the entire hook: `git push --no-verify`.

Branch rulesets can require the stable **CI Gate** check from `.github/workflows/ci.yml`. Only macOS shard skips on pull requests and both platform shard skips on pushes to `main` are allowed. Nightly and manual runs require every job to succeed. Failed or cancelled jobs block the gate on every event. `tests/ci-gate.test.ts` checks the skip policy and that the gate depends on every other job.

### Observability & Introspection

Quick orientation: `/where` in the REPL shows branch, cwd, session identity, and pointers to deeper tools at a glance.

**Witness traces** — every session writes `$AFK_HOME/state/witness/<sessionLabel>/trace.jsonl`:

```bash
afk trace list                       # recent sessions by mtime
afk trace show [session]             # pretty-print trace (--all, -n 40, --json)
afk trace show --results             # include full tool outputs from journal
afk trace export-otlp [session]      # convert to OpenTelemetry spans
```

**Witness search** — query across sessions:

```bash
afk witness read [session]           # read/filter events by kind, tool, errors-only
afk witness search "rate limit"      # text-search across recent sessions (--since, --kinds)
```

**Runtime state** (agent tool `get_runtime_state`; human via `/debug`, `/tools`, `/info`):

| View | What it shows |
|------|---------------|
| `self` | sessionId, surface, depth, cwd, model, permissionMode |
| `tools` | enabled tool names, MCP servers (name + tool count), failed servers |
| `subagents` | active foreground handles, background jobs (id, status, label) |
| `workspace` | branch, headSha, dirty, dirtyCount, remoteUrl |
| `hooks` | merged disk hook config (opt-in, excluded from `all`) |
| `all` | union of self/tools/subagents/workspace + usage + clock |

For trace internals, journal sync points, witness retention rules: `memory_search "trace internals"` or read `docs/`.

### Subagent tool-round budget

Budget unit is tool-use **rounds** (5 parallel calls = 1 round). Fork fallback is 50 rounds (skill and compose forks). Unnamed `agent` dispatches are uncapped. Named agent types set their own default. `0` = unbounded. Cap triggers wind-down, not kill. Spec: `docs/subagent-tool-budget.md`.

## Architecture

Key layers under `src/`:

| Path | Purpose |
|------|---------|
| `src/agent/` | Provider-agnostic session harness. `AgentSession` → `ModelProvider` via `providerForModel()`. |
| `src/agent/providers/anthropic-direct/` | `@anthropic-ai/sdk` Messages API. Default for `claude-*`. |
| `src/agent/providers/openai-compatible/` | OpenAI Chat Completions + compatible endpoints. Default for `gpt-*`, `o1*`, `o3*`, `o4*`, local shims. |
| `src/cli/` | Commander terminal surface. REPL: `commands/interactive/`. Slash commands: `src/cli/slash/`. |
| `src/telegram/` | Telegraf bot, per-chat sessions, allowlist. |
| `src/skills/` | Headless skill mirrors. Vendored agents in `_agents/`. |
| `src/config/` | `env.ts` = canonical `process.env` read-point (`ENV_REGISTRY`). |
| `src/paths.ts` | All AFK path helpers. Never hand-join `~/.afk/` paths. |
| `src/browser/` | Playwright browser-control tools. |
| `src/http-client/` | `web_scrape` pipeline. |
| `src/remote/` | `remote_agent` over SSH. Docs: `docs/remote-dispatch.md`. |
| `src/utils/` | Leaf helpers. No upward imports. |
| `website/` | Next.js docs site (separate package). |

For cross-cutting subsystems (hooks, effect ledger, subagent manager, abort graph, MCP, plugins, peer messaging, usage awareness): `memory_search "<subsystem>"` or read `docs/`.

## Conventions

- **`tsconfig.json` is maximally strict**: `noUnusedLocals`, `noUnusedParameters`, `noUncheckedIndexedAccess`, `noPropertyAccessFromIndexSignature`.
- `AgentSession` constructor is **synchronous**; SDK lifecycle runs async via `initSdkLifecycle()`.
- **SDK dependency tracking**: every `@anthropic-ai/sdk` import locked in `.sdk-dependency.lock.json`. Run `pnpm audit:sdk:update-lock` after adding one.
- **Three mandatory indirections** (CI-enforced): Env vars via `src/config/env.ts`, styling via `src/cli/palette.ts`, paths via `src/paths.ts`. Never `process.env`, `chalk.<color>()`, or hand-join `~/.afk/`.
- **No model SDK imported outside `src/agent/providers/`** — the rest imports only the SDK's `ContentBlockParam` *type*.
- Build copies `*.md` prompts from `src/` to `dist/` via `scripts/copy-prompts.js`.
- Vendored agents (`src/skills/_agents/`) and bundled skills (`src/bundled-plugins/`) are SHA-256 pinned. Run `pnpm fix:pins` after intentional edits.
- Two instruction files: this file (repo-specific), `AGENTS.md` (generic protocol). No tracked `CLAUDE.md`.

### The 350-code-line ceiling

No source file under `src/` or `scripts/` exceeds 350 code lines (comments/blanks excluded). At the ceiling, extract one concern into `src/foo/bar.<concern>.ts`; the original never moves. `.filesize-baseline.json` is a one-way ratchet; regenerate with `pnpm audit:filesize:update` (never hand-edit `loc`; `--allow-growth --reason` for growth). `pnpm regen:generated` resolves conflicts. State must stay singular: `pnpm audit:module-state:check`. Full protocol: `docs/file-size-ceiling.md`.

### The 200-line function ceiling

CI-blocking via `pnpm audit:funcsize:check`. At the ceiling, extract a **named helper taking explicit parameters** (not a closure). `.funcsize-baseline.json` ratchet; regenerate with `pnpm audit:funcsize:update`. `pnpm audit:funcsize:list` ranks worst.

### POSIX-assumption guard

`tests/posix-guard.test.ts` enforces static rules every PR: use `resolveShell()` not `/bin/sh`; `path.join(os.tmpdir(), ...)` not `/`-rooted literals; `path.posix.*` for POSIX paths; never skip tests on win32. Baseline: `.posix-guard-baseline.json` (growth-only ratchet). `pnpm audit:posix:update`.

### Long-comment prefix convention

Comment blocks ≥15 lines must open with `// Invariant:`, `// Contract:`, or `// History:`. Review-enforced, no linter gate.

### Ordered-operation sequences

Name the external constraint, emit it as a code comment, write teardown before setup in TUI code, no optimistic rendering.
