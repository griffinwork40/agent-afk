import { formatTerminalTitle, setTerminalTitleIfEnabled } from './capture-mode.js';

// Only the foreground REPL turn owns the terminal title. A fresh set per
// turn prevents a late prompt cleanup from touching idle, exit, or a new turn.
let pendingPrompts: Set<symbol> | undefined;

export function setReplTitle(state: 'idle' | 'closed'): void {
  pendingPrompts = undefined;
  if (state === 'closed') setTerminalTitleIfEnabled(process.stdout, '');
  else writeTitle(false);
}

export function startReplTitleTurn(): () => void {
  const prompts = new Set<symbol>();
  pendingPrompts = prompts;
  writeTitle(true);
  return () => { if (pendingPrompts === prompts) setReplTitle('idle'); };
}

function writeTitle(state: boolean | 'needs input'): void {
  setTerminalTitleIfEnabled(process.stdout, formatTerminalTitle(process.cwd(), state));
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
