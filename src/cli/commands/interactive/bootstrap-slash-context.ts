import type { SlashContext } from '../../slash/types.js';
import type { SurfaceCapability } from '../../slash/capabilities.js';
import { createReplInteractions } from '../../slash/interaction.repl.js';
import type { SessionRef } from '../../../agent/session-ref.js';
import type { SessionStats } from '../../slash/types.js';
import type { StatusLine } from '../../status-line.js';
import type { ContextSampler } from '../../context-sampler.js';
import type { GitStatusSampler } from '../../git-status-sampler.js';
import type { TrustedSkillLedger } from '../../trusted-skill-ledger.js';
import type { McpManager } from '../../../agent/mcp/index.js';
import type { createConsoleWriter } from '../../slash/writer.js';
import { formatStatusFields } from './shared.js';
import type { FastModeController } from '../../../agent/fast-mode.js';
import type { AgentModelInput } from '../../../agent/types.js';
import { getDefaultSubagentModel } from '../../../agent/session/default-subagent-model.js';
import { resolveModelId } from '../../../agent/session/model-resolution.js';
import { providerForModel } from '../../../agent/providers/index.js';
import { openaiEndpointFor } from '../../../agent/session/slot-credentials.js';
import { isCustomOpenAIEndpoint } from '../../../agent/providers/openai-compatible/query/fast-tier-session.js';
import { isCatalogModelPriorityEligible } from '../../../agent/providers/openai-compatible/models-catalog.js';

/** Assemble the `SlashContext` every slash command dispatches through. */
export function createReplSlashContext(a: {
  sessionRef: SessionRef;
  stats: SessionStats;
  writer: ReturnType<typeof createConsoleWriter>;
  statusLine: StatusLine;
  contextSampler: ContextSampler;
  gitStatusSampler: GitStatusSampler;
  ledger: TrustedSkillLedger;
  mcpManager: McpManager | undefined;
  fastModeController: FastModeController;
  /** Broadcast setter for /subagent-model; wired onto the returned context. */
  setDefaultSubagentModel?: (model: AgentModelInput) => void;
  anthropicBaseUrl?: string;
  openaiBaseUrl?: string;
  explicitProvider?: string;
  /** Session-level turn cap from `--max-turns`. Passed to `formatStatusFields` so
   *  the status line can render `turn N/M` instead of bare `turn N`. `0` or
   *  `undefined` means unconstrained — the indicator shows just `turn N`. */
  maxTurns?: number;
}): SlashContext {
  // Start with the shared session-control declaration and add the facilities
  // the REPL owner wires (including its shell registry and submit consumer).
  const capabilities = new Set<SurfaceCapability>([
    'sessionControl', 'progress', 'permissionMode', 'conversationRetry',
    'hostCredentials', 'shellJobs', 'consoleOutput',
  ]);
  // Piped REPLs retain owner facilities, but cannot promise terminal input and
  // display. InputSurface uses the same two-stream terminal check.
  if (process.stdin.isTTY && process.stdout.isTTY) capabilities.add('tty');
  const slashCtx: SlashContext = {
    capabilities,
    session: a.sessionRef,
    stats: a.stats,
    out: a.writer,
    ui: {
      clearScreen: () => {
        // Invariant: reset the compositor's retained state BEFORE the wipe.
        // External constraint: CSI erase/home clears terminal cells and homes
        // the cursor, but cannot invalidate what the compositor remembers.
        // - Overlay: at idle it still holds the prior turn's composed slots
        //   (borrow-dispose re-composes via overlayComposer.flush() rather
        //   than setOverlay('')), so it is zeroed first; that call can repaint.
        // - Committed band: a surviving band is re-pinned onto the cleared
        //   screen by the next shrink repaint (slash menu open then collapse).
        // - Geometry: a stale banner floor and frame top make the first
        //   post-clear commit scroll the whole screen to "evict" rows that no
        //   longer exist, dragging a copy of the new footer up with it.
        // getCompositor is late-bound by the REPL; undefined on non-TTY
        // surfaces. Restart the footer only after the wipe.
        const compositor = slashCtx.getCompositor?.();
        compositor?.setOverlay('');
        compositor?.prepareForScreenWipe();
        a.statusLine.stop();
        a.contextSampler.reset();
        // CSI 3J clears scrollback, 2J clears viewport, H homes cursor.
        process.stdout.write('\x1b[3J\x1b[2J\x1b[H');
        a.statusLine.start();
        // Read contextSampler at call time so any swap-replaced sampler is used.
        a.statusLine.repaint(formatStatusFields(a.stats, a.contextSampler, a.gitStatusSampler, a.maxTurns));
      },
      // Read contextSampler at call time (not at closure-capture time) so
      // a mid-session swap that calls contextSampler.attach(newSession) is
      // reflected on the next repaint.
      repaintStatusLine: () => a.statusLine.repaint(formatStatusFields(a.stats, a.contextSampler, a.gitStatusSampler, a.maxTurns)),
    },
    ledger: a.ledger,
    fastMode: a.fastModeController,
    getFastModeContext: () => {
      const model = String(a.stats.model);
      const family = providerForModel(model, {
        ...(a.explicitProvider ? { explicit: a.explicitProvider } : {}),
        ...(a.openaiBaseUrl ? { openaiBaseUrl: a.openaiBaseUrl } : {}),
      });
      // OpenAI: a user-set base URL is custom; the first-party ChatGPT backend is not.
      const isOpenAI = family === 'openai-compatible';
      const resolvedModelId = resolveModelId(a.stats.model) ?? model;
      const catalogEligible = isOpenAI ? isCatalogModelPriorityEligible(resolvedModelId) : undefined;
      const hasCustomEndpoint = isOpenAI ? isCustomOpenAIEndpoint(openaiEndpointFor(model, a.openaiBaseUrl)) : a.anthropicBaseUrl !== undefined;
      return {
        resolvedModelId,
        providerFamily: family,
        hasCustomEndpoint,
        executionPath: 'top-level',
        ...(catalogEligible !== undefined ? { modelEligible: catalogEligible } : {}),
      };
    },
    // Expose mcpManager so `/mcp auth complete` can call completeAuth().
    ...(a.mcpManager !== undefined ? { mcpManager: a.mcpManager } : {}),
    ...(a.setDefaultSubagentModel !== undefined ? { setDefaultSubagentModel: a.setDefaultSubagentModel } : {}),
  };
  a.stats.defaultSubagentModel ??= getDefaultSubagentModel(a.stats.model);
  const interactions = createReplInteractions({
    out: a.writer, getCompositor: () => slashCtx.getCompositor?.() ?? null,
  });
  slashCtx.progress = interactions.progress;
  if (capabilities.has('tty')) {
    capabilities.add('choose');
    slashCtx.choose = interactions.choose;
  }
  return slashCtx;
}
