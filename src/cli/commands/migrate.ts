/**
 * `afk migrate` — import plugins, skills, and MCP servers from other agent
 * CLIs (Claude Code, Codex) into AFK.
 *
 * This is a CONFIG-POPULATION helper, not a file mover. The asset formats are
 * already identical across tools; the only difference is install location. So
 * rather than copy files, `afk migrate` records a per-binary trust grant in
 * afk.config.json's `importFrom` block, and AFK live-reads the trusted binary's
 * dirs on every session. A plugin installed in Claude Code tomorrow shows up in
 * AFK tomorrow — no re-run, no drift.
 *
 * Trust is per-binary and opt-in. MCP import is off by default even for a
 * trusted binary (MCP servers auto-run a command on session start), and is only
 * enabled with `--mcp` after the command discloses each server's command.
 *
 * @module cli/commands/migrate
 */

import type { Command } from 'commander';
import { existsSync, readFileSync } from 'fs';
import { writeJsonFile } from '../../utils/json-file.js';
import { createInterface } from 'node:readline/promises';
import { palette } from '../palette.js';
import { getJsonConfigPath } from '../../paths.js';
import {
  detectSources,
  KNOWN_IMPORT_BINARIES,
  parseImportFromConfig,
  type DetectedSource,
  type ImportSourceBinary,
} from '../../config/import-sources.js';
import { errorMessage } from '../../utils/errors.js';

interface MigrateOptions {
  from?: string;
  dryRun?: boolean;
  mcp?: boolean;
  yes?: boolean;
}

export function registerMigrateCommand(program: Command): void {
  program
    .command('migrate [binary]')
    .description('Import plugins, skills, and MCP servers from Claude Code / Codex into AFK')
    .option('--from <binary>', 'Source binary to import from (claude-code | codex)')
    .option('--dry-run', 'Show what would be imported without writing config')
    .option('--mcp', 'Also import MCP servers (off by default — discloses each command first)')
    .option('-y, --yes', 'Apply without the interactive confirmation (non-interactive / CI)')
    .action(async (binaryArg: string | undefined, opts: MigrateOptions) => {
      const requested = normalizeBinary(binaryArg ?? opts.from);
      if ((binaryArg ?? opts.from) !== undefined && requested === null) {
        console.error(palette.error(`Unknown source binary "${binaryArg ?? opts.from}". Known: ${KNOWN_IMPORT_BINARIES.join(', ')}`));
        process.exit(1);
      }

      const detected = detectSources().filter((s) => s.present);
      const targets = requested ? detected.filter((s) => s.binary === requested) : detected;

      if (targets.length === 0) {
        if (requested) {
          console.log(palette.dim(`${labelFor(requested)} not detected on this machine (looked for its plugins/skills/MCP config).`));
        } else {
          console.log(palette.dim('No supported source tools detected (looked for Claude Code, Codex, and Hermes).'));
        }
        process.exit(0);
      }

      for (const src of targets) printSourceSummary(src, opts.mcp === true);

      // For Hermes: interactively ask which categories to import (unless --yes).
      const hermesTarget = targets.find((t) => t.binary === 'hermes');
      let selectedHermesCategories: string[] | undefined;
      if (hermesTarget !== undefined && hermesTarget.skills.length > 0) {
        const allCategories = [...new Set(
          hermesTarget.skills.map((s) => {
            const parts = s.path.split('/');
            return parts[parts.length - 2] ?? '';
          }).filter((c) => c.length > 0),
        )].sort();

        if (opts.yes === true || !process.stdin.isTTY) {
          selectedHermesCategories = allCategories;
        } else {
          const rl = createInterface({ input: process.stdin, output: process.stdout });
          try {
            console.log(''); // console-ok
            console.log(palette.bold(`Hermes categories available: ${allCategories.join(', ')}`));
            const answer = (
              await rl.question(
                palette.bold(`  Which categories to import? (comma-separated, or 'all') [all] `),
              )
            ).trim();
            if (answer === '' || answer.toLowerCase() === 'all') {
              selectedHermesCategories = allCategories;
            } else {
              const requested2 = answer.split(',').map((s) => s.trim()).filter((s) => s.length > 0);
              selectedHermesCategories = requested2.filter((c) => allCategories.includes(c));
              const unknown = requested2.filter((c) => !allCategories.includes(c));
              if (unknown.length > 0) {
                console.log(palette.warning(`  Unknown categories ignored: ${unknown.join(', ')}`));
              }
              if (selectedHermesCategories.length === 0) {
                console.log(palette.dim('No valid categories selected — skipping Hermes.'));
                selectedHermesCategories = [];
              }
            }
          } finally {
            rl.close();
          }
        }
      }

      const importBlock = buildImportBlock(targets, opts.mcp === true, selectedHermesCategories);

      if (opts.dryRun === true) {
        console.log(''); // console-ok
        console.log(palette.bold('Dry run — would write to afk.config.json:'));
        console.log(palette.dim(JSON.stringify({ importFrom: importBlock }, null, 2)));
        console.log(''); // console-ok
        console.log(palette.dim('Re-run without --dry-run to apply.'));
        process.exit(0);
      }

      // Confirmation gate. Interactive TTY → prompt; otherwise require --yes.
      if (opts.yes !== true) {
        if (!process.stdin.isTTY) {
          console.log(''); // console-ok
          console.log(palette.warning('Non-interactive shell: re-run with --yes to apply, or --dry-run to preview.'));
          process.exit(0);
        }
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        try {
          const answer = (
            await rl.question(palette.bold(`\nTrust ${targets.map((t) => t.label).join(' + ')} and live-read these assets? [y/N] `))
          )
            .trim()
            .toLowerCase();
          if (answer !== 'y' && answer !== 'yes') {
            console.log(palette.dim('Aborted — nothing written.'));
            process.exit(0);
          }
        } finally {
          rl.close();
        }
      }

      const configPath = getJsonConfigPath();
      try {
        writeImportFrom(configPath, importBlock);
      } catch (err) {
        console.error(palette.error(`Failed to write ${configPath}: ${errorMessage(err)}`));
        process.exit(1);
      }

      console.log(''); // console-ok
      console.log(palette.success(`✓ Recorded import trust in ${configPath}`));
      console.log(palette.dim('  Your imported plugins and skills are now live on the next `afk` session.'));
      console.log(palette.dim('  Run `afk doctor` to verify, or `afk migrate --dry-run` to review.'));
      if (opts.mcp !== true && targets.some((t) => t.mcpServers.length > 0)) {
        console.log(palette.dim('  MCP servers were NOT imported (they auto-run commands). Re-run with --mcp to include them.'));
      }
      process.exit(0);
    });
}

export function normalizeBinary(value: string | undefined): ImportSourceBinary | null {
  if (value === undefined) return null;
  const v = value.trim().toLowerCase();
  return (KNOWN_IMPORT_BINARIES as readonly string[]).includes(v) ? (v as ImportSourceBinary) : null;
}

function labelFor(binary: ImportSourceBinary): string {
  if (binary === 'claude-code') return 'Claude Code';
  if (binary === 'codex') return 'Codex';
  return 'Hermes';
}

function printSourceSummary(src: DetectedSource, includeMcp: boolean): void {
  console.log(''); // console-ok
  console.log(palette.bold(`${src.label}`));
  if (src.binary === 'hermes') {
    // Group skills by parent category dir (the skillRoots are category dirs)
    const byCategory = new Map<string, string[]>();
    for (const skill of src.skills) {
      // skill.path is <hermesHome>/skills/<category>/<skillName>
      const parts = skill.path.split('/');
      const category = parts[parts.length - 2] ?? 'unknown';
      const existing = byCategory.get(category) ?? [];
      existing.push(skill.name);
      byCategory.set(category, existing);
    }
    const categories = [...byCategory.keys()].sort();
    console.log(palette.dim(`  ${categories.length} category(ies), ${src.skills.length} skill(s) total`));
    for (const cat of categories) {
      const names = byCategory.get(cat) ?? [];
      console.log(palette.dim(`    ${cat}: ${names.length} skill(s)`));
    }
  } else {
    console.log(palette.dim(`  ${src.plugins.length} plugin(s), ${src.skills.length} skill(s)`));
    if (src.plugins.length > 0) {
      console.log(palette.dim(`    plugins: ${src.plugins.map((p) => p.name).join(', ')}`));
    }
    if (src.skills.length > 0) {
      console.log(palette.dim(`    skills:  ${src.skills.map((s) => s.name).join(', ')}`));
    }
  }
  if (src.mcpServers.length > 0) {
    if (includeMcp) {
      // Disclose each command so the user sees exactly what will auto-run.
      console.log(palette.warning(`  ${src.mcpServers.length} MCP server(s) — these auto-run on session start:`));
      for (const s of src.mcpServers) {
        console.log(palette.dim(`    ${s.name}: ${s.command}`));
      }
      if (src.mcpFormat === 'toml') {
        console.log(palette.warning('    (Codex MCP loading is not yet supported — detection only. mcp will be recorded false.)'));
      }
    } else {
      console.log(palette.dim(`  ${src.mcpServers.length} MCP server(s) available (use --mcp to import)`));
    }
  }
}

/**
 * Build the `importFrom` block to record. plugins+skills are imported whenever
 * present; mcp is imported only when `--mcp` is passed AND the binary's MCP
 * config is in a loadable format (JSON — Codex's TOML is detection-only today).
 *
 * For Hermes, `skills` is a `string[]` of selected category basenames derived
 * from the skill paths (each skill path is `<hermesHome>/skills/<cat>/<name>`),
 * or `false` when no skills were detected.
 */
export function buildImportBlock(
  targets: DetectedSource[],
  includeMcp: boolean,
  hermesCategories?: string[],
): Record<ImportSourceBinary, { plugins: boolean; skills: boolean | string[]; mcp: boolean }> {
  const block = {} as Record<ImportSourceBinary, { plugins: boolean; skills: boolean | string[]; mcp: boolean }>;
  for (const src of targets) {
    if (src.binary === 'hermes') {
      // Use caller-supplied category selection when provided; otherwise derive from skills
      const categories = hermesCategories !== undefined
        ? hermesCategories
        : [...new Set(
            src.skills.map((s) => {
              const parts = s.path.split('/');
              return parts[parts.length - 2] ?? '';
            }).filter((c) => c.length > 0),
          )].sort();
      block[src.binary] = {
        plugins: false,
        skills: categories.length > 0 ? categories : false,
        mcp: false,
      };
    } else {
      block[src.binary] = {
        plugins: src.plugins.length > 0,
        skills: src.skills.length > 0,
        mcp: includeMcp && src.mcpFormat === 'json' && src.mcpServers.length > 0,
      };
    }
  }
  return block;
}

/**
 * Merge skills toggles additively. Rules:
 *   - If either side is `true`, result is `true` (all categories).
 *   - If both sides are `string[]`, union them (sorted, deduplicated).
 *   - If one side is `string[]` and the other is `false`, keep the array.
 *   - If both are `false`, result is `false`.
 */
function mergeSkills(
  prior: boolean | string[],
  next: boolean | string[],
): boolean | string[] {
  if (prior === true || next === true) return true;
  if (Array.isArray(prior) && Array.isArray(next)) {
    return [...new Set([...prior, ...next])].sort();
  }
  if (Array.isArray(prior)) return prior;
  if (Array.isArray(next)) return next;
  return false;
}

/**
 * Merge the `importFrom` block into the user-global afk.config.json, preserving
 * all other fields. Atomic (temp-file + rename), matching the codebase pattern.
 */
export function writeImportFrom(
  configPath: string,
  importBlock: Record<string, { plugins: boolean; skills: boolean | string[]; mcp: boolean }>,
): void {
  let existing: Record<string, unknown> = {};
  if (existsSync(configPath)) {
    try {
      const parsed = JSON.parse(readFileSync(configPath, 'utf-8'));
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        existing = parsed as Record<string, unknown>;
      }
    } catch {
      // Malformed existing config — refuse to clobber it silently.
      throw new Error('existing config is not valid JSON; fix it before running migrate');
    }
  }

  // Invariant: re-runs are additive — a prior opt-in is never silently cleared.
  // New values may turn a toggle ON but must never turn a previously-enabled
  // toggle OFF. We normalize the prior entry first (expanding a bare `true`
  // shorthand to {plugins,skills,mcp}) so spread-merging cannot lose implied
  // trues, then OR-merge per toggle for each binary present in importBlock.
  // Binaries not mentioned in importBlock are preserved verbatim (raw).
  const rawPrior =
    existing['importFrom'] !== null &&
    typeof existing['importFrom'] === 'object' &&
    !Array.isArray(existing['importFrom'])
      ? (existing['importFrom'] as Record<string, unknown>)
      : {};
  const normalizedPrior = parseImportFromConfig(rawPrior) ?? {};

  const merged: Record<string, unknown> = { ...rawPrior };
  for (const [binary, newToggles] of Object.entries(importBlock)) {
    const priorToggles = normalizedPrior[binary as ImportSourceBinary] ?? {
      plugins: false,
      skills: false,
      mcp: false,
    };
    merged[binary] = {
      plugins: priorToggles.plugins || newToggles.plugins,
      skills: mergeSkills(priorToggles.skills, newToggles.skills),
      mcp: priorToggles.mcp || newToggles.mcp,
    };
  }
  existing['importFrom'] = merged;

  writeJsonFile(configPath, existing);
}
