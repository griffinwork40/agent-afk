/**
 * CLI command: `afk whatif`
 *
 * Registers `afk whatif [change...]` and delegates to `runWhatif` in
 * `src/whatif/run.ts`. Argument parsing is via `parseWhatifArgs` so the
 * grammar stays identical to the REPL `/whatif` surface.
 *
 * Usage examples:
 *   afk whatif "turn off auto-routing"
 *   afk whatif --append "Always ask before tools" --verify
 *   afk whatif --spec ./my-change.json --judge claude
 *
 * @module cli/commands/whatif
 */

import { Command } from 'commander';
import ora from 'ora';
import { loadConfig } from '../config.js';
import { handleCommandError } from '../errors/index.js';
import { getAfkHome, getSkillsDir, getPluginsDir } from '../../paths.js';
import { palette } from '../palette.js';
import { REPL_SPINNER_OPTIONS } from './interactive/shared.js';
import { confirmSpec } from './whatif.confirm.js';
import { renderTerminal } from '../../whatif/report.js';
import { describeChange } from '../../whatif/operators/index.js';
import {
  parseWhatifArgs,
} from '../../whatif/args.js';
import { decideMdeAction } from './whatif.mde-handler.js';
import {
  resolveSpec,
  buildWhatifDeps,
  buildWhatifRunOptions,
  readDirNames,
} from '../../whatif/surface.js';
import type { ChangeSpec, WhatifReport } from '../../whatif/types.js';

// ---------------------------------------------------------------------------
// Budget error — imported from run.ts once the sibling agent writes it.
// We import lazily via dynamic import to tolerate the file not existing yet
// during tsc; the static import below is what callers see at runtime.
// ---------------------------------------------------------------------------
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
import type {
  WhatifBudgetError as WhatifBudgetErrorType,
  WhatifMdeError as WhatifMdeErrorType,
} from '../../whatif/run.js';

function isBudgetError(err: unknown): err is WhatifBudgetErrorType {
  return (
    err instanceof Error &&
    'estimateUsd' in err &&
    'maxUsd' in err
  );
}

function isMdeError(err: unknown): err is WhatifMdeErrorType {
  return err instanceof Error && err.name === 'WhatifMdeError';
}

// ---------------------------------------------------------------------------
// Dry-run plan printer (#4870)
// ---------------------------------------------------------------------------

/**
 * Print the resolved ChangeSpec and run plan to stdout, then return.
 * Called when --dry-run is set; no sandbox, snapshot, prediction, or episode
 * runs after this point.
 */
function printDryRunPlan(
  spec: ChangeSpec,
  parsed: import('../../whatif/args.js').ParsedWhatifArgs,
  agentModel: string,
  analystModel: string,
): void {
  const o = parsed.options;
  const lines: string[] = [];
  lines.push('=== whatif dry-run ===');
  lines.push('');
  lines.push(`Title   : ${spec.title}`);
  lines.push('Changes :');
  for (const ch of spec.changes) {
    lines.push(`  • ${describeChange(ch)}`);
  }
  lines.push('');
  lines.push('Run plan:');
  lines.push(`  Agent model    : ${agentModel}`);
  lines.push(`  Analyst model  : ${analystModel}`);
  lines.push(`  Verify         : ${o.verify ? 'yes' : 'no'}`);
  if (o.verify) {
    lines.push(`  Samples        : ${o.samples}`);
    lines.push(`  Probes/predict : ${o.probes ?? 6} (default)`);
    lines.push(`  Max predictions: ${o.maxPredictions ?? '(resolved from probes)'}`);
    lines.push(`  Real turns     : ${o.turns}`);
    lines.push(`  Concurrency    : ${o.concurrency}`);
    lines.push(`  Max turns/ep   : ${o.maxTurns}`);
    lines.push(`  Timeout        : ${o.episodeTimeoutMs / 1000}s`);
    lines.push(`  Budget cap     : $${o.maxUsd}`);
    lines.push(`  Judge          : ${o.judge}`);
  }
  lines.push('');
  lines.push('(dry-run: no sandbox, prediction, or episode ran)');
  for (const l of lines) process.stdout.write(l + '\n');
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

export function registerWhatifCommand(program: Command): void {
  program
    .command('whatif [change...]')
    .description(
      'Predict how a proposed change to your AFK environment will affect the\n' +
        'agent\'s behaviour. Optionally run episodes to verify empirically.\n\n' +
        'Pass a plain-English description, explicit flags, or a --spec file.',
    )
    .option('--append <text>', 'Append text to your AFK.md (user scope)')
    .option('--append-project <text>', 'Append text to project AFK.md')
    .option('--file <path=localfile>', 'Set a file (path: home:<rel> or project:<rel>)')
    .option('--hot <localfile>', 'Replace HOT.md with a local file')
    .option('--memory-add <text>', 'Add a memory fact')
    .option('--memory-category <cat>', 'Category for next --memory-add (default: preference)')
    .option('--memory-remove <id>', 'Remove a memory fact by numeric id')
    .option('--disable-skill <name>', 'Disable a skill by name')
    .option('--disable-plugin <name>', 'Disable a plugin by name')
    .option('--model <id>', 'Test a candidate model change')
    .option('--effort <level>', 'Test a candidate effort level')
    .option('--env <KEY=VALUE>', 'Set an env var in the candidate sandbox')
    .option('--spec <file>', 'Load a ChangeSpec from a JSON file')
    .option('--agent-model <id>', 'Model the agent under test uses')
    .option('--analyst-model <id>', 'Model for compile/predict/judge (default: sonnet)')
    .option('--verify', 'Run episodes and verify predictions empirically')
    .option('--quick', 'Single-turn episodes (sets --max-turns 1)')
    .option('--turns <n>', 'Real turns to replay (default: 12)')
    .option('--samples <n>', 'Samples per episode per environment (default: 3)')
    .option('--max-usd <n>', 'Budget cap in USD (default: 5)')
    .option('--judge <auto|jev|claude>', 'Judge to use (default: auto)')
    .option('--concurrency <n>', 'Parallel episodes (default: 4)')
    .option('--max-turns <n>', 'Max turns per episode (default: 3)')
    .option('--timeout <sec>', 'Episode timeout in seconds (default: 180)')
    .option('--probes <n>', 'Synthetic probe episodes per prediction (1–12; default 6)')
    .option('--max-predictions <n>', 'Max predictions to retain (1–8; default 3 when probes>2, else 8)')
    .option('--keep-sandboxes', 'Keep sandbox directories after run')
    .option('--no-baseline-sample', 'Skip the baseline-sample preflight (#2511)')
    .option('--aa', 'A/A calibration: snapshot both arms with zero changes; structural diff only, not with --verify (#2415)')
    .option('--predict <text>', 'Supply a prediction directly (can be repeated; skips analyst model)', (v: string, p: string[]) => [...p, v], [] as string[])
    .option('--yes', 'Skip confirmation of compiled spec')
    .option('--force', 'Bypass the MDE underpowered gate (--verify only)')
    .option('--json', 'Print results as JSON to stdout')
    .option('--dry-run', 'Resolve spec and print run plan, then exit (no sandbox/episodes)')
    .action(async (changeParts: string[], opts: Record<string, unknown>) => {
      try {
        await runWhatifCommand(changeParts, opts);
      } catch (err) {
        handleCommandError(err);
      }
    });
}

// ---------------------------------------------------------------------------
// Action implementation (extracted for testability)
// ---------------------------------------------------------------------------

async function runWhatifCommand(
  changeParts: string[],
  opts: Record<string, unknown>,
): Promise<void> {
  // Build argv from Commander's parsed values so parseWhatifArgs handles logic.
  const argv = buildArgvFromOpts(changeParts, opts);
  const parsed = parseWhatifArgs(argv);

  if (typeof parsed === 'string') {
    process.stderr.write(parsed + '\n');
    process.exit(1);
  }

  // Load CLI config and validate credentials.
  const config = loadConfig();
  const token = config.apiKey;
  if (!token) {
    process.stderr.write(
      `${palette.error('afk whatif')} requires an Anthropic API key.\n` +
        'Set ANTHROPIC_API_KEY or run: afk login\n',
    );
    process.exit(1);
  }

  const realHome = getAfkHome();
  const realCwd = process.cwd();
  const analystModel = parsed.options.analystModel ?? 'claude-sonnet-4-5';
  const agentModel = parsed.options.agentModel ?? (config.model as string) ?? 'claude-sonnet-4-5';

  const deps = buildWhatifDeps({
    token,
    analystModel,
    signal: undefined,
    onProgress: (p) => {
      if (process.stdout.isTTY) return; // spinner handles it
      process.stderr.write(`[whatif] ${p.stage}: ${p.message}\n`);
    },
  });

  const skills = readDirNames(getSkillsDir());
  const plugins = readDirNames(getPluginsDir());

  // Resolve the ChangeSpec.
  const spec = await resolveSpec(parsed, {
    complete: deps.complete,
    analystModel,
    realHome,
    skills,
    plugins,
  });

  // Confirmation gate for plain-English specs when stdin is a TTY.
  if (!parsed.yes && parsed.text && !parsed.specFile) {
    const lines = spec.changes.map((c) => describeChange(c));
    if (process.stdin.isTTY) {
      const ok = await confirmSpec(lines);
      if (!ok) {
        process.stderr.write('Aborted.\n');
        process.exit(0);
      }
    } else {
      process.stderr.write(
        'Non-interactive mode: pass --yes to run without confirmation.\n',
      );
      process.exit(1);
    }
  }

  // --dry-run: print the resolved spec and run plan, then exit.
  if (parsed.dryRun) {
    printDryRunPlan(spec, parsed, agentModel, analystModel);
    return;
  }

  // Run with ora progress spinner (TTY) or plain stderr lines (non-TTY).
  const spinner = process.stdout.isTTY
    ? ora({ ...REPL_SPINNER_OPTIONS, text: 'whatif: analysing…' }).start()
    : null;

  let report: WhatifReport;

  // Hoist runOpts and depsWithProgress so the MDE-gate catch path can re-run.
  const depsWithProgress: typeof deps = {
    ...deps,
    onProgress: (p) => {
      const msg = `${p.stage}: ${p.message}`;
      if (spinner) {
        spinner.text = msg;
      } else {
        process.stderr.write(`[whatif] ${msg}\n`);
      }
    },
  };

  const runOpts = buildWhatifRunOptions(parsed, {
    spec,
    realHome,
    realCwd,
    agentModel,
    analystModel,
  });

  try {
    // Dynamic import tolerates run.ts not existing during type-check if this
    // file is compiled before the sibling agent writes it.
    const { runWhatif } = await import('../../whatif/run.js');

    report = await runWhatif(runOpts, depsWithProgress);
  } catch (err) {
    spinner?.stop();

    if (isBudgetError(err)) {
      const be = err as WhatifBudgetErrorType;
      process.stderr.write(
        `${palette.error('whatif: budget exceeded')} — ` +
          `estimated $${be.estimateUsd.toFixed(2)}, limit $${be.maxUsd.toFixed(2)}.\n` +
          `Raise the cap with: --max-usd ${Math.ceil(be.estimateUsd * 1.5)}\n`,
      );
      process.exit(2);
    }

    if (isMdeError(err)) {
      const me = err as WhatifMdeErrorType;
      const action = decideMdeAction(me, parsed.yes, !!process.stdin.isTTY);

      if (action.kind === 'refuse') {
        process.stderr.write(`${palette.error('whatif:')} ${action.message}\n`);
        process.exit(2);
      }

      // action.kind === 'prompt': interactive session, clearable refusal.
      process.stderr.write(`\n${palette.warning('whatif: underpowered run')}\n  ${action.detail}\n`);
      const proceed = await confirmSpec([], 'Proceed anyway?');
      if (!proceed) {
        process.stderr.write('Aborted.\n');
        process.exit(0);
      }
      // Re-run with force=true after user confirms, then fall through to
      // the shared render block below instead of duplicating it here.
      const { runWhatif: rerun } = await import('../../whatif/run.js');
      spinner?.start();
      try {
        report = await rerun({ ...runOpts, force: true }, depsWithProgress);
      } catch (err2) {
        spinner?.stop();
        throw err2;
      }
      spinner?.stop();
      // Fall through to shared render block.
    } else {
      throw err;
    }
  }

  spinner?.stop();

  if (parsed.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    return;
  }

  // Terminal output.
  const termLines = renderTerminal(report, palette);
  for (const line of termLines) process.stdout.write(line + '\n');
  process.stdout.write(`\nFull report: ${report.runDir}/report.md\n`);
  if (report.keptSandboxes) {
    process.stdout.write(`Sandboxes kept — baseline: ${report.keptSandboxes.baseline}\n`);
    process.stdout.write(`              candidate: ${report.keptSandboxes.candidate}\n`);
    process.stdout.write(`(mapping written to ${report.runDir}/sandboxes.json)\n`);
  }
}

// ---------------------------------------------------------------------------
// Argv builder
// ---------------------------------------------------------------------------

/**
 * Reconstruct a raw argv from Commander's parsed opts + positionals.
 * This keeps parseWhatifArgs as the single source of truth for flag logic.
 */
function buildArgvFromOpts(
  changeParts: string[],
  opts: Record<string, unknown>,
): string[] {
  const argv: string[] = [...changeParts];

  function push(flag: string, val: unknown): void {
    if (val === undefined || val === null || val === false) return;
    if (val === true) { argv.push(flag); return; }
    argv.push(flag, String(val));
  }

  push('--append', opts['append']);
  push('--append-project', opts['appendProject']);
  push('--file', opts['file']);
  push('--hot', opts['hot']);
  push('--memory-add', opts['memoryAdd']);
  push('--memory-category', opts['memoryCategory']);
  push('--memory-remove', opts['memoryRemove']);
  push('--disable-skill', opts['disableSkill']);
  push('--disable-plugin', opts['disablePlugin']);
  push('--model', opts['model']);
  push('--effort', opts['effort']);
  push('--env', opts['env']);
  push('--spec', opts['spec']);
  push('--agent-model', opts['agentModel']);
  push('--analyst-model', opts['analystModel']);
  push('--verify', opts['verify']);
  push('--quick', opts['quick']);
  push('--turns', opts['turns']);
  push('--samples', opts['samples']);
  push('--max-usd', opts['maxUsd']);
  push('--judge', opts['judge']);
  push('--concurrency', opts['concurrency']);
  push('--max-turns', opts['maxTurns']);
  push('--timeout', opts['timeout']);
  push('--probes', opts['probes']);
  push('--max-predictions', opts['maxPredictions']);
  push('--keep-sandboxes', opts['keepSandboxes']);
  push('--no-baseline-sample', opts['noBaselineSample']);
  const predictVals = opts['predict'];
  if (Array.isArray(predictVals)) {
    for (const v of predictVals) push('--predict', v);
  } else {
    push('--predict', predictVals);
  }
  push('--yes', opts['yes']);
  push('--force', opts['force']);
  push('--json', opts['json']);
  push('--aa', opts['aa']);
  push('--dry-run', opts['dryRun']);

  return argv;
}
