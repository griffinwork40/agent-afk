import { formatTerminalTitle, setTerminalTitleIfEnabled } from './capture-mode.js';

// Only the foreground REPL turn owns the terminal title. A fresh set per
// turn prevents a late prompt cleanup from touching idle, exit, or a new turn.
let pendingPrompts: Set<symbol> | undefined;
// Live narration suffix for the busy title (src/cli/narration/). Cleared by
// every reset so the turn-end idle title always wins over a late narration.
let narration: string | undefined;

export function setReplTitle(state: 'idle' | 'closed'): void {
  pendingPrompts = undefined;
  narration = undefined;
  if (state === 'closed') setTerminalTitleIfEnabled(process.stdout, '');
  else writeTitle(false);
}

export function startReplTitleTurn(): () => void {
  const prompts = new Set<symbol>();
  pendingPrompts = prompts;
  narration = undefined;
  writeTitle(true);
  return () => { if (pendingPrompts === prompts) setReplTitle('idle'); };
}

/**
 * Set or clear the narration shown on the busy title. No-op outside a turn
 * (so a late reply cannot resurrect a busy title after turn end) and while a
 * prompt is pending (the needs-input title wins until it resolves).
 */
export function setReplTitleNarration(text: string | undefined): void {
  if (!pendingPrompts) return;
  narration = text;
  if (pendingPrompts.size === 0) writeTitle(true);
}

function writeTitle(state: boolean | 'needs input'): void {
  const base = formatTerminalTitle(process.cwd(), state);
  const title = state === true && narration ? `${base} · ${narration}` : base;
  setTerminalTitleIfEnabled(process.stdout, title);
}

export function beginReplTitlePrompt(signal: AbortSignal): (() => void) | undefined {
  const prompts = pendingPrompts;
  if (!prompts || signal.aborted) return undefined;

  const prompt = Symbol();
  prompts.add(prompt);
  // The router can unblock on abort before the underlying stdin read settles.
  const end = () => {
    signal.removeEventListener('abort', end);
    if (prompts.delete(prompt) && prompts === pendingPrompts && prompts.size === 0) {
      writeTitle(true);
    }
  };
  signal.addEventListener('abort', end, { once: true });
  if (prompts.size === 1) writeTitle('needs input');
  return end;
}
