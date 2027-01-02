/**
 * Shared model-catalog grouping helper.
 *
 * Produces a deduplicated, provider-grouped catalogue from the slot bindings
 * and model-alias hints. Both GET /api/models and the /model picker options
 * use this helper so both surfaces always agree on order, deduplication, and
 * human labels.
 *
 * Resolution rules (in priority order):
 *   1. Each alias from MODEL_ALIASES_HINT is resolved to its concrete model id.
 *   2. Aliases that resolve to the same concrete id as a previous entry are
 *      collected as aliases of that canonical row (no duplicate rows).
 *   3. The `_1m` variants of a model are surfaced as a sibling alias chip on
 *      the same row, not as a separate row.
 *   4. Rows are grouped by provider: Anthropic → OpenAI → xAI → Local.
 *
 * @module web-server/model-catalog-groups
 */

import {
  getSlotBindings,
  resolveModelInput,
  SLOT_NAMES,
  MODEL_ALIASES_HINT,
} from '../agent/session/model-slots.js';
import { loadConfig } from '../cli/config.js';

// ── types ──────────────────────────────────────────────────────────────────

export type ModelProvider = 'anthropic' | 'openai' | 'xai' | 'local';

export interface ModelRow {
  /** The primary alias the user should send (e.g. "sonnet", "haiku"). */
  id: string;
  /** Human-readable name, e.g. "Claude Sonnet 4.6". */
  name: string;
  /** All aliases that resolve to the same concrete model id (incl. id itself). */
  aliases: string[];
  /** Concrete resolved model id, e.g. "claude-sonnet-4-6-20251120". */
  resolvedId: string;
  /**
   * Selectable id of the 1M-context variant, when there is one. Not derivable
   * from `id`: a row owned by a tier has `opus_1m`, never `large_1m`.
   */
  oneMId?: string;
  provider: ModelProvider;
}

export interface ModelGroup {
  label: string;
  rows: ModelRow[];
}

// ── helpers ─────────────────────────────────────────────────────────────────

function detectProvider(id: string): ModelProvider {
  const lower = id.toLowerCase();
  if (lower.startsWith('claude-') || lower === 'anthropic') return 'anthropic';
  if (lower.startsWith('gpt-') || lower.startsWith('o1') || lower.startsWith('o3') ||
      lower.startsWith('o4') || lower.startsWith('codex-')) return 'openai';
  if (lower.startsWith('grok')) return 'xai';
  return 'local';
}

function slotToProvider(slotId: string): ModelProvider {
  const resolved = resolveModelInput(slotId);
  return resolved ? detectProvider(resolved) : 'local';
}

/** Build a human-friendly display name from a resolved concrete model id. */
export function modelDisplayName(resolvedId: string): string {
  // Claude: claude-haiku-5-5 → "Claude Haiku 5.5", claude-sonnet-4-6 → "Claude Sonnet 4.6"
  const claude = /^claude-(haiku|sonnet|opus|fable)-(\d+)(?:-(\d+))?/.exec(resolvedId);
  if (claude) {
    const tier = claude[1]![0]!.toUpperCase() + claude[1]!.slice(1);
    const major = claude[2]!;
    const minor = claude[3] ? `.${claude[3]}` : '';
    return `Claude ${tier} ${major}${minor}`;
  }
  // GPT: gpt-6.1-sol → "GPT 6.1 Sol", gpt-5.5 → "GPT 5.5"
  const gpt = /^gpt-(.+)$/.exec(resolvedId);
  if (gpt) {
    const parts = gpt[1]!.split('-').map((p) => p.charAt(0).toUpperCase() + p.slice(1));
    return `GPT ${parts.join(' ')}`;
  }
  // grok-4.5 → "Grok 4.5"  (keep wire id in name so label includes "grok-...")
  const grok = /^grok-(.+)$/.exec(resolvedId);
  if (grok) return `Grok ${grok[1]} (${resolvedId})`;
  // fallback: title-case the id
  return resolvedId;
}

// ── main export ──────────────────────────────────────────────────────────────

const PROVIDER_ORDER: ModelProvider[] = ['anthropic', 'openai', 'xai', 'local'];
const PROVIDER_LABEL: Record<ModelProvider, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  xai: 'xAI',
  local: 'Local',
};

/** Fixed-identity aliases (never tier names), most common first. */
const IDENTITY_ALIASES: readonly string[] = [
  'sonnet', 'haiku', 'opus',
  ...MODEL_ALIASES_HINT.filter((id) => !SLOT_NAMES.includes(id as typeof SLOT_NAMES[number])),
];

/**
 * Build the full grouped model catalogue.
 *
 * @param defaultModel - The server's launch model (used as the canonical
 *   "current" marker by the picker; not mutated here).
 * @param servable - Keep only ids this surface can run. Filtered per id, before
 *   grouping, so a row is never owned by an id that would be refused.
 */
export function buildModelGroups(defaultModel?: string, servable: (id: string) => boolean = () => true): ModelGroup[] {
  const selected = defaultModel ?? String(loadConfig().model);
  const bindings = getSlotBindings();

  // Collect all candidate alias ids in display order. The launch model comes
  // first so it owns its row: picking the row must submit `large`, not `opus`,
  // because an identity alias drops the slot's endpoint/key overrides. A `_1m`
  // launch model attaches to its base row, so it has to wait for that row.
  const candidateIds = new Set<string>([
    ...(selected.endsWith('_1m') ? [] : [selected]),
    ...IDENTITY_ALIASES,
    selected,
    ...SLOT_NAMES.filter((slot) => bindings[slot].id.length > 0),
    ...Object.values(bindings).flatMap((b) => (b.name ? [b.name] : [])),
  ]);

  // Map: resolvedId → ModelRow (dedup by concrete id).
  const byResolved = new Map<string, ModelRow>();
  // Map: alias → resolvedId (for grouping _1m variants).
  const aliasToResolved = new Map<string, string>();

  for (const alias of candidateIds) {
    if (!servable(alias)) continue;
    // Strip _1m suffix to find the base alias.
    const isOneMContext = alias.endsWith('_1m');
    const baseAlias = isOneMContext ? alias.slice(0, -3) : alias;

    const resolved = resolveModelInput(alias) ?? alias;
    // For _1m, the "base" resolved id is without the 1m suffix.
    const baseResolved = resolveModelInput(baseAlias) ?? baseAlias;

    if (isOneMContext) {
      // Attach to the base row, if it exists, as its selectable 1M id.
      if (byResolved.has(baseResolved)) {
        const base = byResolved.get(baseResolved)!;
        base.oneMId ??= alias;
        base.aliases.push(alias);
      }
      aliasToResolved.set(alias, baseResolved);
      continue;
    }

    if (byResolved.has(resolved)) {
      // Duplicate: add alias to existing row.
      const row = byResolved.get(resolved)!;
      if (!row.aliases.includes(alias)) row.aliases.push(alias);
      aliasToResolved.set(alias, resolved);
      continue;
    }

    const provider = SLOT_NAMES.includes(alias as typeof SLOT_NAMES[number])
      ? slotToProvider(alias)
      : detectProvider(resolved);

    const row: ModelRow = {
      id: alias,
      name: modelDisplayName(resolved),
      aliases: [alias],
      resolvedId: resolved,
      provider,
    };
    byResolved.set(resolved, row);
    aliasToResolved.set(alias, resolved);
  }

  // Group rows by provider.
  const grouped = new Map<ModelProvider, ModelRow[]>();
  for (const p of PROVIDER_ORDER) grouped.set(p, []);
  for (const row of byResolved.values()) {
    grouped.get(row.provider)!.push(row);
  }

  return PROVIDER_ORDER
    .filter((p) => (grouped.get(p)?.length ?? 0) > 0)
    .map((p) => ({ label: PROVIDER_LABEL[p], rows: grouped.get(p)! }));
}

/**
 * Flat list of {id, label} for the legacy ModelInfo API shape.
 * `id` is the primary alias; `label` is "alias · Human Name".
 */
export function buildFlatModelList(defaultModel?: string, servable: (id: string) => boolean = () => true): Array<{ id: string; label: string }> {
  const selected = defaultModel ?? String(loadConfig().model);
  const groups = buildModelGroups(selected, servable);
  const out: Array<{ id: string; label: string }> = [];
  for (const group of groups) {
    for (const row of group.rows) {
      const resolved = resolveModelInput(row.id) ?? row.id;
      const display = row.id === resolved ? row.name : `${row.id} · ${row.name}`;
      out.push({ id: row.id, label: display });
      // A row owned by the launch tier still lists its identity alias, so
      // `opus` stays selectable when the launch model is `large`.
      const identity = row.aliases.find((a) => IDENTITY_ALIASES.includes(a) && !a.endsWith('_1m'));
      if (identity !== undefined && identity !== row.id) {
        out.push({ id: identity, label: `${identity} · ${row.name}` });
      }
      if (row.oneMId !== undefined) {
        out.push({ id: row.oneMId, label: `${row.oneMId} · ${row.name} (1M context)` });
      }
    }
  }
  // A `_1m` launch model with no base row is dropped above, but the <select>
  // still needs an entry for its value.
  if (servable(selected) && !out.some((m) => m.id === selected)) {
    const resolved = resolveModelInput(selected) ?? selected;
    out.unshift({ id: selected, label: `${selected} · ${modelDisplayName(resolved)}` });
  }
  return out;
}
