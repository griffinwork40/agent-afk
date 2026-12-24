# Contributing to Agent AFK

Thanks for your interest in contributing! Here's everything you need to get started.

## Prerequisites

- **Node.js `^22.22.2 || ^24.15.0 || >=26.0.0`** (check with `node --version`). See [development prerequisites](docs/development.md) for details.
- **pnpm only** — the lockfile is pnpm-specific; npm/yarn are not supported

## Dev loop

```bash
pnpm install        # install dependencies (also installs the pre-push hook — see below)
pnpm build          # tsc compile + copy prompt *.md files → dist/
pnpm test           # run all tests with vitest
pnpm lint           # tsc --noEmit (strict type-check, no emit)
pnpm check:audits   # run all deterministic CI audit gates locally before pushing
```

### Pre-push hook

`pnpm install` installs a git pre-push launcher (via the `prepare` lifecycle script) that runs `pnpm check:audits` before every push. This runs the same audit gates CI checks in the lint-build job. The hook is fail-open: if node_modules is missing or pnpm is not on PATH it exits 0 and lets the push through. Bypass with `git push --no-verify`.

Run a single test file:
```bash
pnpm test src/agent/session.test.ts
```

Run a single test by name:
```bash
pnpm test -t "sends a message"
```

## Docs

For user-facing changes, update a handwritten page under `website/content/docs/`, or add the uncovered public symbol with an honest dated reason to `website/docs-backlog.json`. Run `pnpm docs:report` to see gaps, then `pnpm scan:surface:check`, `pnpm docs:surface:check`, `pnpm docs:refs:check`, and `pnpm docs:links:check`. Regenerate generated references and `docs/public-surface.json` with their `pnpm scan:*` commands rather than editing them directly.

## TypeScript — strict mode

`tsconfig.json` is maximally strict: `noUnusedLocals`, `noUnusedParameters`,
`noUncheckedIndexedAccess`, `noPropertyAccessFromIndexSignature`. All code must
pass `pnpm lint` (`tsc --noEmit`) before submitting.

## Code style conventions

- Long comment blocks (≥15 lines) must open with `// Invariant:`, `// Contract:`, or `// History:`.
- No source code under `src/` imports from any model SDK directly — only through `src/agent/providers/`.
- After adding an `@anthropic-ai/sdk` import, run `pnpm audit:sdk:update-lock` and fill in the `reason` field.

## Credibility signals — no download badges

Do **not** add npm download-count badges (e.g. `shields.io/npm/dm/agent-afk`) to
README.md, the website, or any documentation. The npm download counter is inflated by
registry mirrors and security scanners and does not reflect real adoption.

Preferred signals (all unfakeable and publicly auditable on GitHub):

- **Merged PRs** — each is a date-stamped public event.
- **Test file count** — each `*.test.ts` must pass CI.
- **Published versions** — visible on npmjs.com.
- **Custom CI audit gates** — project-specific invariant checks under `tests/`.

See [`docs/decisions/0003-credibility-signals-no-download-counts.md`](docs/decisions/0003-credibility-signals-no-download-counts.md)
for the full rationale.

## Submitting a pull request

1. Fork the repo and create a branch from `main`.
2. Make your changes, ensuring `pnpm lint` and `pnpm test` pass locally.
3. Open a PR using the pull request template.
4. **Sign off your commits (DCO).** This project uses the
   [Developer Certificate of Origin](https://developercertificate.org/) instead
   of a CLA. Add a `Signed-off-by` line to every commit:

   ```bash
   git commit -s -m "your message"
   ```

   By signing off, you certify the DCO and agree that your contribution is
   licensed under **Apache-2.0** (inbound = outbound — the same license the
   project ships under). No copyright assignment, no separate agreement.

See [LICENSING.md](LICENSING.md) for the open-core model.

## Support

> **The free/OSS tier carries no support promise.** Bug reports and PRs are
> welcome, but response time is best-effort. Priority support is a Pro/Team
> offering — see [LICENSING.md](LICENSING.md).

## Code of Conduct

This project follows the [Contributor Covenant](CODE_OF_CONDUCT.md).
Please read it before participating.
