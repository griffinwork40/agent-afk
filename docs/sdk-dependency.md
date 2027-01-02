# SDK Dependency Snapshot

Generated: 2027-01-02T02:07:02.110Z

## Versions

- `@anthropic-ai/sdk`: ^1.1.0

## Summary

- **62** files import tracked Anthropic packages
- **2** runtime symbols, **0** type-only symbols

## `@anthropic-ai/sdk`

- 62 files, 2 runtime symbols, 0 type-only symbols

### Symbols

| Symbol | Kind | Files | Call sites |
|---|---|---:|---:|
| `BadRequestError` | runtime | 1 | 0 |
| `default as Anthropic` | runtime | 61 | 3 |

### Files

| File | Symbols |
|---|---|
| `src/agent/file-checkpoint/provider-rewind.test.ts` | `default as Anthropic` |
| `src/agent/providers/anthropic-direct.test.ts` | `default as Anthropic` |
| `src/agent/providers/anthropic-direct/agent-type-gate.test.ts` | `default as Anthropic` |
| `src/agent/providers/anthropic-direct/compact.test.ts` | `default as Anthropic` |
| `src/agent/providers/anthropic-direct/concurrent-session-isolation.test.ts` | `default as Anthropic` |
| `src/agent/providers/anthropic-direct/context-limit-1m.test.ts` | `default as Anthropic` |
| `src/agent/providers/anthropic-direct/date-rollover-system-payload.test.ts` | `default as Anthropic` |
| `src/agent/providers/anthropic-direct/exit-plan-mode-live-tools.test.ts` | `default as Anthropic` |
| `src/agent/providers/anthropic-direct/extended-cache-ttl-beta.test.ts` | `default as Anthropic` |
| `src/agent/providers/anthropic-direct/haiku-5-5.test.ts` | `default as Anthropic` |
| `src/agent/providers/anthropic-direct/interrupt-resume.test.ts` | `default as Anthropic` |
| `src/agent/providers/anthropic-direct/journal-wiring.test.ts` | `default as Anthropic` |
| `src/agent/providers/anthropic-direct/local-mode-oauth.test.ts` | `default as Anthropic` |
| `src/agent/providers/anthropic-direct/loop/sdk-thinking-warning.test.ts` | `default as Anthropic` |
| `src/agent/providers/anthropic-direct/loop/signature-retry.ts` | `BadRequestError` |
| `src/agent/providers/anthropic-direct/mcp-permission-refresh.test.ts` | `default as Anthropic` |
| `src/agent/providers/anthropic-direct/oneshot.test.ts` | `default as Anthropic` |
| `src/agent/providers/anthropic-direct/oneshot.ts` | `default as Anthropic` |
| `src/agent/providers/anthropic-direct/output-cap-wiring.test.ts` | `default as Anthropic` |
| `src/agent/providers/anthropic-direct/persistent-admission.test.ts` | `default as Anthropic` |
| `src/agent/providers/anthropic-direct/plan-mode-gate-wiring.test.ts` | `default as Anthropic` |
| `src/agent/providers/anthropic-direct/plan-mode-system-payload.test.ts` | `default as Anthropic` |
| `src/agent/providers/anthropic-direct/provider-options.ts` | `default as Anthropic` |
| `src/agent/providers/anthropic-direct/provider-query-setup.cwd.test.ts` | `default as Anthropic` |
| `src/agent/providers/anthropic-direct/provider-query-setup.ts` | `default as Anthropic` |
| `src/agent/providers/anthropic-direct/query-auth-retry.test.ts` | `default as Anthropic` |
| `src/agent/providers/anthropic-direct/query-options.ts` | `default as Anthropic` |
| `src/agent/providers/anthropic-direct/query-wiring.characterization.test.ts` | `default as Anthropic` |
| `src/agent/providers/anthropic-direct/query.failed-turn-release.test.ts` | `default as Anthropic` |
| `src/agent/providers/anthropic-direct/query.test.ts` | `default as Anthropic` |
| `src/agent/providers/anthropic-direct/query/auth-retry-tier.isClosed.test.ts` | `default as Anthropic` |
| `src/agent/providers/anthropic-direct/query/client-setup.test.ts` | `default as Anthropic` |
| `src/agent/providers/anthropic-direct/query/client-setup.ts` | `default as Anthropic` |
| `src/agent/providers/anthropic-direct/query/network-retry-tier.test.ts` | `default as Anthropic` |
| `src/agent/providers/anthropic-direct/query/overload-pause-tier.test.ts` | `default as Anthropic` |
| `src/agent/providers/anthropic-direct/query/retry-context.ts` | `default as Anthropic` |
| `src/agent/providers/anthropic-direct/query/retry-layer-swapped.test.ts` | `default as Anthropic` |
| `src/agent/providers/anthropic-direct/query/retry-layer-turn-start.test.ts` | `default as Anthropic` |
| `src/agent/providers/anthropic-direct/query/retry-layer.ts` | `default as Anthropic` |
| `src/agent/providers/anthropic-direct/query/usage-limit-tier.closed-router.test.ts` | `default as Anthropic` |
| `src/agent/providers/anthropic-direct/query/usage-limit-tier.fallback.test.ts` | `default as Anthropic` |
| `src/agent/providers/anthropic-direct/read-only-memory-hot-routes.test.ts` | `default as Anthropic` |
| `src/agent/providers/anthropic-direct/read-only-memory.test.ts` | `default as Anthropic` |
| `src/agent/providers/anthropic-direct/skill-manifest-gate.test.ts` | `default as Anthropic` |
| `src/agent/providers/anthropic-direct/turn-budget-replay.test.ts` | `default as Anthropic` |
| `src/agent/providers/anthropic-direct/workspace-section-grant.test.ts` | `default as Anthropic` |
| `src/agent/providers/conformance/__test-utils__/anthropic-harness.ts` | `default as Anthropic` |
| `src/agent/providers/conformance/provider-conformance.test.ts` | `default as Anthropic` |
| `src/agent/providers/shared/auto-compact.interrupt.test.ts` | `default as Anthropic` |
| `src/agent/session/agent-session.executors.test.ts` | `default as Anthropic` |
| `src/agent/session/agent-session.mcp.test.ts` | `default as Anthropic` |
| `src/agent/session/agent-session.test.ts` | `default as Anthropic` |
| `src/agent/session/create-wired-executors.test.ts` | `default as Anthropic` |
| `src/agent/session/credential-prime.test.ts` | `default as Anthropic` |
| `src/agent/session/failed-turn-release.e2e.test.ts` | `default as Anthropic` |
| `src/agent/session/provider-switch.test.ts` | `default as Anthropic` |
| `src/agent/session/set-system-prompt.test.ts` | `default as Anthropic` |
| `src/agent/session/stop-hook.router.e2e.test.ts` | `default as Anthropic` |
| `src/agent/subagent-dispatcher-readroot.e2e.test.ts` | `default as Anthropic` |
| `src/agent/subagent/sibling-cache-prefix.test.ts` | `default as Anthropic` |
| `src/agent/tools/skill-dispatch-routing.test.ts` | `default as Anthropic` |
| `src/agent/trace/compaction.test.ts` | `default as Anthropic` |

---

This file is regenerated by `pnpm audit:sdk`. Do not edit by hand.
See `.sdk-dependency.lock.json` for the rationale of each tracked symbol.
