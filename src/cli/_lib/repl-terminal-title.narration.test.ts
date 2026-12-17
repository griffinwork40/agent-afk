import { basename } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { beginReplTitlePrompt, setReplTitle, setReplTitleNarration, startReplTitleTurn } from './repl-terminal-title.js';

const base = `afk — ${basename(process.cwd())}`;
const t = (s: string) => `\x1b]2;${s}\x07`;

describe('REPL terminal title narration suffix', () => {
  const titles: string[] = [];
  const originalTTY = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');

  beforeEach(() => {
    titles.length = 0;
    Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });
    vi.stubEnv('AFK_TERM_TITLE', undefined);
    vi.spyOn(process.stdout, 'write').mockImplementation((data) => {
      if (typeof data === 'string' && data.startsWith('\x1b]2;')) titles.push(data);
      return true;
    });
  });

  afterEach(() => {
    setReplTitle('closed');
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (originalTTY) Object.defineProperty(process.stdout, 'isTTY', originalTTY);
    else Reflect.deleteProperty(process.stdout, 'isTTY');
  });

  it('appends narration to the busy title and the turn-end reset wins', () => {
    const end = startReplTitleTurn();
    setReplTitleNarration('Tracing the retry layer');
    setReplTitleNarration(undefined);
    end();
    setReplTitleNarration('Late narration');
    expect(titles).toEqual([
      t(`${base} · running`),
      t(`${base} · running · Tracing the retry layer`),
      t(`${base} · running`),
      t(base),
    ]);
  });

  it('a fresh turn starts without the previous narration', () => {
    const end1 = startReplTitleTurn();
    setReplTitleNarration('Old');
    end1();
    titles.length = 0;
    const end2 = startReplTitleTurn();
    end2();
    expect(titles[0]).toBe(t(`${base} · running`));
  });

  it('needs-input wins while a prompt is pending, then narration returns', () => {
    const end = startReplTitleTurn();
    const ctl = new AbortController();
    const done = beginReplTitlePrompt(ctl.signal);
    setReplTitleNarration('Reading config');
    expect(titles.at(-1)).toBe(t(`${base} · needs input`));
    done?.();
    expect(titles.at(-1)).toBe(t(`${base} · running · Reading config`));
    end();
  });

  it('respects AFK_TERM_TITLE=0', () => {
    vi.stubEnv('AFK_TERM_TITLE', '0');
    const end = startReplTitleTurn();
    setReplTitleNarration('Hidden');
    end();
    expect(titles).toEqual([]);
  });
});
