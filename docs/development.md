# Development

Internal reference for working on `agent-afk` itself — building, testing, releasing, and the conventions enforced across the codebase. The npm package readers don't see this file; it's for collaborators and future-you.

## Prerequisites

- **Node.js `^22.22.2 || ^24.15.0 || >=26.0.0`** (enforced by `package.json#engines`). The floor is set by `jsdom` 30 (used by the `web_scrape` markdown extractor), which declares exactly this range; keep `engines.node` matching it so `npm install -g agent-afk` never warns `EBADENGINE` on a Node version we claim to support. pnpm 11 itself requires ≥ 22.13. Node 20 is EOL and `better-sqlite3` ≥ 12.10 ships no prebuilt binaries for it — installs on Node 20 fall back to a node-gyp source build, which fails on machines without Python/build tools.
- **pnpm 11** — pinned by `package.json#packageManager`; the lockfile is pnpm-specific, so `npm install` will desync it.
  - Fast path: `corepack enable` (bundled with Node ≥ 16.9), then use `pnpm` directly; corepack runs the pinned version.
  - An existing global pnpm ≥ 10 also works: it switches to the pinned version automatically (`manage-package-manager-versions`).
  - Dependency build scripts are allowlisted in `pnpm-workspace.yaml` (`allowBuilds`; `dashboard/` has its own). pnpm 11 fails the install on any unlisted build script, so a new native dependency must be added there.
- A valid Anthropic API key, or an OpenAI key for the Codex provider.

## Setup

```bash
git clone <repo>
cd agent-afk
corepack enable          # optional, pins pnpm to the repo's version
pnpm install
pnpm build
```

`pnpm build` runs `tsc` and then `scripts/copy-prompts.js`, which copies every `src/**/*.md` file into `dist/` at matching relative paths. Skills read their prompts via `readFileSync` at import time, so those markdown files must live next to the compiled `.js` output. It also copies the macOS desktop input helper's Swift source to `dist/desktop/swift/`.

After build, `pnpm start` and friends invoke `node dist/cli/index.js` (the `tsc` tree output) directly. The published binary is different — see [Releasing](#releasing) below.

## Scripts

```bash
# Build / dev
pnpm build                  # tsc && node scripts/copy-prompts.js
pnpm build:dist             # esbuild bundle into dist/ for release artifacts
pnpm dev                    # tsx watch src/cli/index.ts
pnpm start                  # node dist/cli/index.js
pnpm start:chat             # shortcut for `chat`
pnpm start:interactive      # shortcut for `interactive`
pnpm start:status           # shortcut for `status`
pnpm clean                  # rm -rf dist

# Testing
pnpm test                   # vitest run (all)
pnpm test:coverage          # with coverage report
pnpm test:watch             # watch mode
pnpm lint                   # tsc --noEmit (type-check only)

# SDK dependency audit
pnpm audit:sdk              # regenerate docs/sdk-dependency.md
pnpm audit:sdk:check        # CI gate: fail on unlocked SDK symbols
pnpm audit:sdk:update-lock  # add new symbols → .sdk-dependency.lock.json

# Telegram daemon
pnpm telegram               # foreground
pnpm telegram:setup         # interactive setup wizard
pnpm telegram:start         # background service
pnpm telegram:stop
pnpm telegram:status
pnpm telegram:restart
pnpm telegram:logs

# Release
pnpm release                # scripts/release.mjs — version bump + publish flow
pnpm release:dry            # dry-run release flow
```

## Testing

Tests are colocated as `*.test.ts` next to the implementation under `src/`, plus cross-cutting suites under `tests/agent/` and `tests/telegram/`.

```bash
pnpm test                                   # all
pnpm test src/agent/session.test.ts         # single file
pnpm test -t "sends a message"              # single test by name
pnpm test:watch                             # watch
pnpm test:coverage                          # with coverage
```

### Live provider tests (`*.live.test.ts`)

Live tests hit real provider APIs (billed). They are excluded from `pnpm test` by default.
Opt in with `RUN_LIVE_API=1`:

```bash
# Anthropic direct provider (needs ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN)
RUN_LIVE_API=1 ANTHROPIC_API_KEY=sk-ant-... \
  pnpm exec vitest run src/agent/providers/anthropic-direct.live.test.ts

# …or using an OAuth token instead of an API key:
RUN_LIVE_API=1 CLAUDE_CODE_OAUTH_TOKEN=... \
  pnpm exec vitest run src/agent/providers/anthropic-direct.live.test.ts

# OpenAI-compatible provider (needs OPENAI_API_KEY)
RUN_LIVE_API=1 OPENAI_API_KEY=sk-... \
  pnpm exec vitest run src/agent/providers/openai-compatible/openai-compatible.live.test.ts
```

The nightly `.github/workflows/live-provider-tests.yml` CI job runs both files
automatically using repository secrets. On failure it opens (or comments on) a
GitHub issue labelled `live-test-failure`; it does **not** block PR checks.

Repository secrets for the nightly workflow:
- `ANTHROPIC_API_KEY` — Anthropic API key (preferred)
- `CLAUDE_CODE_OAUTH_TOKEN` — Anthropic Claude OAuth token (fallback; either suffices)
- `OPENAI_API_KEY` — OpenAI API key

At least one Anthropic credential and `OPENAI_API_KEY` must be set for the
tests to run. If either side is missing, the workflow's `gate` job names what
is absent in the run summary and the `live-tests` job is skipped. A skipped
run means nothing was tested; it is not a pass.

**What to test:**
- New provider events and stream transitions
- Hook lifecycle (SessionStart/End, SubagentStart/Stop, PreToolUse/PostToolUse)
- Subagent fork + abort cascades
- Skill registration and dispatch through the slash registry
- Any change to `~/.afk/` paths or config resolution

Vendored agents under `src/skills/_agents/` must stay byte-equal to upstream — drift is enforced by `vendored.test.ts`.

## Conventions

- **`tsconfig.json` is maximally strict**: `noUnusedLocals`, `noUnusedParameters`, `noUncheckedIndexedAccess`, `noPropertyAccessFromIndexSignature`. All code must pass `tsc --noEmit`.
- The agent-afk system prompt is the framework base (`system-prompt.md`) with the operator overlay (env/config/AFK.md) appended via `resolveBaseSystemPrompt()`, sent as a raw string. No SDK preset is loaded.
- `AgentSession` constructor is **synchronous**; SDK lifecycle runs async via `initSdkLifecycle()` and surfaces through the provider event stream.
- DAG executor (`src/agent/dag.ts`, 266 LOC) is fully implemented: layer-by-layer Kahn execution (`runDAG` at `dag.ts:140`), per-node `AbortController`s, fail-fast with transitive skip, and node-level timeouts.
- **SDK dependency tracking**: every import from `@anthropic-ai/sdk` is in `.sdk-dependency.lock.json`. CI fails on unlocked new symbols. After adding an SDK import, run `pnpm audit:sdk:update-lock` and edit the new entry's `reason` field before commit.
- Build copies `*.md` prompt files from `src/` into `dist/` via `scripts/copy-prompts.js`.
- Vendored agents under `src/skills/_agents/` must stay byte-equal to upstream.

### Ordered-operation sequences

Before generating sequences of terminal writes, async state mutations, or persistence-then-UI ops:

- Name the external constraint governing the sequence (protocol / event-loop boundary / semantic invariant).
- Emit the constraint as a code comment, not just in reasoning.
- TUI code: write teardown **before** setup in the source file so the inverse is never orphaned.
- No optimistic rendering — never emit a UI update before its dependent write has a confirmed result, unless explicitly specified.

### Commit messages

Conventional Commits format:

```
<type>(<scope>): <subject>

<body>
```

Types: `feat`, `fix`, `docs`, `style`, `refactor`, `test`, `chore`, `perf`, `ci`.

Examples:

```
feat(provider): add Codex streaming support
fix(telegram): resolve bot entrypoint in bundled dist layout
docs(readme): rewrite for npm audience
refactor(session): extract stream consumer
```

## Project structure

```
agent-afk/
├── src/
│   ├── cli/
│   │   ├── index.ts                # CLI entry (commander)
│   │   ├── commands/               # chat, interactive, status, config, daemon,
│   │   │                           # login, plugin, marketplace, doctor,
│   │   │                           # completion, telegram, etc.
│   │   ├── slash/                  # REPL slash registry + commands/
│   │   ├── input/                  # raw-mode, bracketed paste, clipboard images
│   │   ├── background-status-bar.ts
│   │   ├── context-sampler.ts
│   │   ├── update-checker.ts
│   │   └── config.ts, shared-helpers.ts
│   ├── agent/
│   │   ├── session.ts              # AgentSession barrel
│   │   ├── session/                # agent-session, query-options, …
│   │   ├── subagent.ts             # SubagentManager barrel
│   │   ├── subagent/               # forkSubagent implementation
│   │   ├── subagent-hooks.ts
│   │   ├── routing-telemetry.ts    # appends routing-decisions.jsonl
│   │   ├── daemon/                 # long-running headless agent
│   │   ├── plugins/                # afk plugin install / update / remove
│   │   ├── marketplaces/           # marketplace install / resolve / manifest
│   │   ├── providers/              # anthropic-direct, openai-codex
│   │   ├── memory/                 # cross-session memory + HOT.md loader
│   │   ├── tools/                  # built-in tool dispatcher + handlers
│   │   ├── elicitation-router.ts
│   │   ├── hook-registry.ts, hooks.ts, default-hook-registry.ts
│   │   ├── permissions.ts, abort-graph.ts, dag.ts, message-queue.ts
│   │   ├── output-extractor.ts, plugins-scanner.ts, timeout.ts
│   │   └── types.ts, types/
│   ├── skills/
│   │   ├── all.ts                  # canonical skill registry
│   │   ├── mint/                   # /mint
│   │   ├── diagnose/               # /diagnose
│   │   ├── audit-fit/              # /audit-fit (internal tier)
│   │   ├── _agents/                # vendored subagents
│   │   ├── _lib/                   # prompt-loader, shared helpers
│   │   └── user-skills.ts          # lazy scan of ~/.afk/skills
│   ├── telemetry/                  # shared telemetry schemas
│   ├── telegram/                   # telegram bridge (incl. entry.ts — the real entrypoint)
│   ├── telegram.ts                 # thin shim: calls telegram/entry.ts's main()
│   ├── utils/
│   ├── paths.ts
│   └── index.ts
├── tests/
│   ├── agent/                      # cross-cutting integration suites
│   └── telegram/                   # telegram bridge tests
├── scripts/
│   ├── copy-prompts.js             # bundles src/**/*.md into dist/ after tsc
│   ├── build-dist.mjs              # esbuild release bundle
│   ├── release.mjs                 # version bump + publish flow
│   ├── generate-changelog.mjs
│   ├── audit-sdk-dependency.ts
│   ├── colocate-tests.mjs
│   ├── telegram-manager.sh
│   └── verify-install.sh
├── docs/                           # internal docs (this directory)
├── AGENTS.md                       # operator/agent runtime brief
├── CHANGELOG.md
├── AFK.md                          # session system prompt
├── afk.config.json.example
├── pnpm-lock.yaml
├── package.json
├── tsconfig.json
├── vitest.config.ts
└── README.md
```

## Releasing

Release flow is automated by `scripts/release.mjs`:

```bash
pnpm release:dry           # rehearse — no git push, no npm publish
pnpm release               # version bump + CHANGELOG entry + git tag + publish
```

Under the hood:

1. **`prepublishOnly`** runs `clean && build:dist`. This deletes `dist/` and rebuilds via esbuild (not `tsc`).
2. **`scripts/build-dist.mjs`** bundles three entry points to flat ESM:
   - `src/cli/index.ts` → `dist/cli.mjs`
   - `src/telegram.ts` → `dist/telegram.mjs`
   - `src/index.ts` → `dist/index.mjs`
3. Post-process: shebang injection + chmod +x on `cli.mjs` and `telegram.mjs`.
4. `scripts/postinstall.mjs` is **not** copied into `dist/` — the `postinstall` lifecycle script runs it in place from the source tree.
   It ships to npm consumers via its own `package.json#files` entry (not as part of `dist/`).
5. `src/desktop/swift/afk-desktop-input.swift` is copied to `dist/swift/`, beside the flat bundles that look for it. The build fails if the source is missing.
6. `package.json#bin.afk` → `dist/cli.mjs` matches the esbuild output.
7. `package.json#files` whitelists what ships: `dist/`, `scripts/postinstall.mjs`, `NOTICE`, and the demo asset. The whitelist overrides `.npmignore`, which otherwise excludes `scripts/`; everything else under source, tests, scripts, and prompts stays out.

**Two parallel build pipelines, by design:**

| Pipeline | Output | Used by |
|---|---|---|
| `pnpm build` (tsc) | `dist/cli/index.js` (tree form) | `pnpm start`, local development |
| `pnpm build:dist` (esbuild) | `dist/cli.mjs` (flat bundle) | npm tarball, `package.json#bin` |

## Build process

```bash
pnpm clean && pnpm build    # full clean rebuild
pnpm dev                    # auto-rebuild (tsx watch)
pnpm lint                   # type-check without emitting
```

For more on the architecture (providers, hooks, subagents, abort graph), see [`architecture.md`](architecture.md). For the full env-var reference and slash-command taxonomy, see [`reference.md`](reference.md).

## postinstall and pnpm 10+

`scripts/postinstall.mjs` ships in the tarball and runs as a lifecycle hook. It:

1. Detects whether the npm bin directory is on `PATH` and prints a remediation hint if not.
2. **macOS only:** restarts the `afk daemon` launchd service so it picks up the new code — only when `npm_config_global === "true"` AND the package root has no `.git` marker (i.e. `isGlobalInstall()` is true, ruling out a local source checkout or worktree). On Linux/systemd, the hook never restarts any service.
3. If a manually-started Telegram bot (`afk telegram start`) is still running the old version, prints a notice and suggests `afk telegram restart`.

**pnpm 10 and later block build scripts by default.** Running `pnpm add -g agent-afk` will print:

```
! Ignored build scripts: agent-afk@<version>.
  Run "pnpm approve-builds -g" to pick which dependencies should be allowed to run scripts.
```

The postinstall hook is **skipped (with an easy-to-miss warning)** — no PATH hint, no daemon restart, no Telegram notice.

**Remedies for end-users:**

| Method | Command |
|---|---|
| Approve after install | `pnpm approve-builds -g` (interactive picker, persists to global pnpm config) |
| Per-install flag | `pnpm add -g --allow-build=agent-afk agent-afk` |
| Use npm instead | `npm install -g agent-afk` (npm does not block build scripts) |

If a daemon is already running and pnpm skipped the hook, restart it manually:

```bash
afk service restart daemon
```

> **Platform note:** on macOS, the hook restarts the launchd-supervised daemon automatically when it runs (i.e. when pnpm did **not** skip it). On Linux/systemd, the hook never restarts the daemon — you must run `afk service restart daemon` after every upgrade, even when the hook ran.

**Evidence** (pnpm 10.32.1, 2026-09-25, issue [#2199](https://github.com/griffinwork40/agent-afk/issues/2199)):

- `pnpm add -g <tarball>` — postinstall **skipped** (warning printed; `~/.afk/state/telegram/bot.pid` not checked (no Telegram notice printed), daemon not restarted).
- `pnpm add -g --allow-build=agent-afk <tarball>` — postinstall **runs**; `npm_config_global=true` confirmed in env; daemon restarted on macOS.
- `npm_config_global` is set to `"true"` whenever postinstall does run, so `isGlobalInstall()` correctly gates daemon restarts on macOS.
