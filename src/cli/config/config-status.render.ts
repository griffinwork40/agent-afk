/**
 * Renderers for the shared config status view-model (config-status.ts).
 *
 * Contract: these functions turn a resolved `ConfigStatus` into display lines
 * and do nothing else — no env reads, no resolution, no I/O. `afk config` and
 * `/config view` keep their own layouts (title-case labels vs. the compact
 * column dump) but share the wording helpers below, so the same fact reads the
 * same on both surfaces. Adding a section = one line in each `render*` fn.
 *
 * Column padding is applied to RAW strings before styling (ANSI escapes would
 * otherwise be counted as columns — see `pnpm audit:styledlen:check`).
 *
 * @module cli/config/config-status.render
 */

import { palette } from '../palette.js';
import type { ConfigStatus, SlotStatus } from './config-status.js';
import { getDefaultSubagentModel } from '../../agent/session/default-subagent-model.js';

/** `✓ set (ANTHROPIC_API_KEY)` / `✓ set (per-slot key …)` / `⚠ not set — falls back to …`. */
function apiKeyText(s: ConfigStatus): string {
  const k = s.apiKey;
  if (k.present && k.source) return palette.success(`✓ set (${k.source})`);
  if (k.present && !k.source) return palette.success(`✓ set (${k.fallbackNote})`);
  return palette.warning(`⚠ not set (${k.candidates.join(' / ')}) — ${k.fallbackNote}`);
}

function unsetText(value: string | null): string {
  return value ? palette.info(value) : palette.dim('(unset — SDK default)');
}

function permissionText(s: ConfigStatus): string {
  const { mode, bypass } = s.permissionMode;
  return bypass
    ? palette.warning(`${mode} (unrestricted — path containment off)`)
    : palette.info(`${mode} (path containment on)`);
}

function toolsOffText(s: ConfigStatus): string {
  return s.disabledTools.length > 0 ? palette.warning(s.disabledTools.join(', ')) : palette.dim('(none)');
}

function pad(text: string, width: number): string {
  return text + ' '.repeat(Math.max(0, width - text.length));
}

/**
 * The model-slot table, one row per slot. Unconfigured slots render as
 * `local  (unconfigured)`, except `subagent`, whose empty id falls through to
 * the default subagent model: `subagentDefault` when the caller knows the live
 * value (REPL `/subagent-model`), else `getDefaultSubagentModel(parentModel)`.
 * Never prints key values; base URLs are already redacted by the view-model.
 */
export function renderSlotTable(
  slots: readonly SlotStatus[],
  indent: string,
  parentModel?: string,
  subagentDefault?: string,
): string[] {
  const nameW = Math.max(...slots.map((r) => r.slot.length)) + 2;
  const modelW = Math.max(...slots.map((r) => (r.model ?? '').length)) + 2;
  const provW = Math.max(...slots.map((r) => (r.provider ?? '').length)) + 2;
  return slots.map((r) => {
    const name = palette.meta(pad(r.slot, nameW));
    if (!r.configured || r.model === null) {
      const extra = [r.baseUrl ? `url ${r.baseUrl}` : '', r.apiKeySet ? 'key set' : ''].filter(Boolean);
      const state = r.slot === 'subagent'
        ? `unset → ${subagentDefault ?? getDefaultSubagentModel(parentModel)}`
        : 'unconfigured';
      const note = extra.length > 0 ? `(${state}; ${extra.join(', ')})` : `(${state})`;
      return `${indent}${name}${palette.dim(note)}`;
    }
    const cols = [
      palette.info(pad(r.model, modelW)),
      palette.plan(pad(r.provider ?? '', provW)),
      r.baseUrl ? palette.info(`url ${r.baseUrl}`) : palette.dim('url default'),
      r.apiKeySet ? palette.success('key set') : palette.dim('key global'),
      palette.meta(`(${r.source})`),
    ];
    return `${indent}${name}${cols.join('  ')}`;
  });
}

/** Lines for `afk config` (text format). */
export function renderConfigStatusText(s: ConfigStatus): string[] {
  const lines = [
    palette.info('📋 Current Configuration:\n'),
    `  Model: ${palette.info(s.model.model)} ${palette.meta(`(${s.model.sourceLabel})`)}`,
  ];
  if (s.model.shadowNote) lines.push(`    ${palette.warning(`⚠ ${s.model.shadowNote}`)}`);
  lines.push(
    `  Provider: ${palette.plan(s.provider)}`,
    `  API Key: ${apiKeyText(s)}`,
    `  Thinking: ${unsetText(s.thinking)}`,
    `  Effort: ${unsetText(s.effort)}`,
    `  Permission Mode: ${permissionText(s)}`,
    `  Disabled Tools: ${toolsOffText(s)}`,
    '  Model Slots:',
    ...renderSlotTable(s.slots, '    ', s.model.model),
  );
  return lines;
}

/** Lines for the `Configuration` block of `/config view`. */
export function renderConfigStatusView(s: ConfigStatus): string[] {
  const lines = [`  model       ${palette.info(s.model.model)} ${palette.meta(`(${s.model.sourceLabel})`)}`];
  if (s.model.shadowNote) lines.push(`              ${palette.warning(`⚠ ${s.model.shadowNote}`)}`);
  lines.push(
    `  provider    ${palette.plan(s.provider)}`,
    `  api key     ${apiKeyText(s)}`,
    `  thinking    ${unsetText(s.thinking)}`,
    `  effort      ${unsetText(s.effort)}`,
    `  perm mode   ${permissionText(s)}`,
    `  tools off   ${toolsOffText(s)}`,
  );
  return lines;
}
