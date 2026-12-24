/**
 * "✂ N chars" notice, end to end: the real /copy and /fork handlers against a
 * real compositor armed by the real InputSurface on a fake TTY, read back from
 * a headless terminal. Handler output commits through `commitAbove`, and the
 * prompt re-arms through `readLine`, as in the REPL. Both repaint the frame,
 * so a notice consumed by its first paint fails here.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Interface as ReadlineInterface } from 'node:readline';
import { Terminal as HeadlessTerminal } from '@xterm/headless';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../clipboard.js', () => ({ copyToClipboard: vi.fn() }));
vi.mock('../terminal-spawn/index.js', () => ({
  trySpawnTab: vi.fn(() => ({
    spawned: false,
    kind: 'unknown',
    capability: 'none',
    reason: 'no-tab-mechanism',
  })),
}));

import { copyToClipboard } from '../clipboard.js';
import {
  disableCodeBlockRegister,
  enableCodeBlockRegister,
  registerCodeBlock,
  resetCodeBlockRegister,
} from '../code-block-register.js';
import { InputSurface } from '../input/input-surface.js';
import { cycleCopy } from '../permission-mode-cycle.js';
import { __resetStdinClaimForTests } from '../input/stdin-claim.js';
import type { TerminalCompositor } from '../terminal-compositor.js';
import { makeMockStdin, makeMockStdout } from '../terminal-compositor.test-helpers.js';
import { copyCmd } from './commands/copy.js';
import { stripMarkdown } from './commands/copy.strip-markdown.js';
import { forkCmd } from './commands/fork.js';
import { createSessionStats, recordTurn } from './session-stats.js';
import type { SlashCommand, SlashContext } from './types.js';
import { createConsoleWriter } from './writer.js';

const RESPONSE = `**${'x'.repeat(1500)}**`;
const BLOCK = 'echo hello';
const mockedCopy = vi.mocked(copyToClipboard);

interface Rig {
  compositor: TerminalCompositor;
  run(cmd: SlashCommand, args: string): Promise<void>;
  /** Re-arm the prompt the way the REPL loop does; leaves the read pending. */
  prompt(): void;
  press(name: string): void;
  /** Whole terminal buffer: scrollback plus the live frame. */
  screen(): Promise<string>;
  dispose(): Promise<void>;
}

async function makeRig(): Promise<Rig> {
  const stdout = makeMockStdout();
  const stdin = makeMockStdin();
  const term = new HeadlessTerminal({
    cols: stdout.columns, rows: stdout.rows, scrollback: 500, allowProposedApi: true, convertEol: true,
  });
  stdout.on('data', (chunk: unknown) => term.write(String(chunk)));

  const surface = new InputSurface({
    rl: {} as ReadlineInterface,
    history: { back: () => null, forward: () => null, resetRecall: () => {}, inRecall: false },
  });
  await surface.armCompositor({ promptFn: () => '> ', onCancel: () => {}, stdout, stdin });
  const compositor = surface.getCompositor();
  if (!compositor) throw new Error('compositor did not arm');

  const stats = createSessionStats('sonnet');
  recordTurn(stats, 'hi', RESPONSE, { sessionId: 'parent-id' });
  const ctx = {
    session: { current: {} },
    stats,
    out: createConsoleWriter({ fn: (line) => compositor.commitAbove(line) }),
    ui: { clearScreen: vi.fn(), repaintStatusLine: vi.fn() },
    requestResume: vi.fn(),
    getCompositor: () => surface.getCompositor(),
  } as unknown as SlashContext;

  const reads: Promise<unknown>[] = [];
  return {
    compositor,
    async run(cmd, args) { await cmd.handler(ctx, args); },
    prompt() { reads.push(surface.readLine({ promptFn: () => '> ' })); },
    press(name) { stdin.emit('keypress', name, { name, sequence: name }); },
    async screen() {
      await new Promise<void>((resolve) => term.write('', resolve));
      const buffer = term.buffer.active;
      return Array.from({ length: buffer.length }, (_, i) =>
        buffer.getLine(i)?.translateToString(true) ?? '').join('\n');
    },
    async dispose() {
      surface.abortPendingRead();
      await Promise.all(reads);
      await surface.dispose();
      term.dispose();
    },
  };
}

const cases: Array<{ label: string; cmd: SlashCommand; args: string; copied?: string }> = [
  { label: '/copy', cmd: copyCmd, args: '', copied: RESPONSE },
  { label: '/copy N', cmd: copyCmd, args: '1', copied: BLOCK },
  { label: '/copy plain', cmd: copyCmd, args: 'plain', copied: stripMarkdown(RESPONSE) },
  // The copied resume command carries a generated id, so its text is not fixed.
  { label: '/fork', cmd: forkCmd, args: '' },
];

describe('copy-count notice', () => {
  const originalIsTTY = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  let home: string;
  let rig: Rig;

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'afk-copy-notice-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('AFK_HOME', join(home, '.afk'));
    vi.stubEnv('AFK_PLAIN_OUTPUT', '');
    Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });
    __resetStdinClaimForTests();
    mockedCopy.mockReset().mockReturnValue(true);
    enableCodeBlockRegister();
    resetCodeBlockRegister();
    registerCodeBlock('bash', BLOCK);
    rig = await makeRig();
  });

  afterEach(async () => {
    await rig.dispose();
    resetCodeBlockRegister();
    disableCodeBlockRegister();
    if (originalIsTTY) Object.defineProperty(process.stdout, 'isTTY', originalIsTTY);
    else Reflect.deleteProperty(process.stdout, 'isTTY');
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it.each(cases)('$label: shown after the handler and the re-armed prompt, gone on a keypress',
    async ({ cmd, args, copied }) => {
      await rig.run(cmd, args);
      const text = mockedCopy.mock.calls[0]?.[0] ?? '';
      if (copied !== undefined) expect(text).toBe(copied);
      expect(text.length).toBeGreaterThan(0);
      const notice = `✂ ${text.length.toLocaleString()} chars`;
      expect(await rig.screen(), 'after the handler').toContain(notice);

      rig.prompt();
      expect(await rig.screen(), 'after the prompt re-arms').toContain(notice);

      rig.press('h');
      expect(rig.compositor.getBuffer().text).toBe('h');
      // Checked over scrollback too: the notice must never be committed.
      expect(await rig.screen(), 'after a keypress').not.toContain('✂');
    });

  it.each(cases)('$label: no notice when the clipboard write fails', async ({ cmd, args }) => {
    mockedCopy.mockReturnValue(false);
    await rig.run(cmd, args);
    expect(mockedCopy).toHaveBeenCalledTimes(1);
    expect(await rig.screen()).not.toContain('✂');
    rig.prompt();
    expect(await rig.screen()).not.toContain('✂');
  });

  it('never replaces a live mode notice, which a queued /copy reaches with no keypress', async () => {
    rig.compositor.setModeNotice(cycleCopy('bypassPermissions'));
    await rig.run(copyCmd, '');
    rig.prompt();
    const screen = await rig.screen();
    expect(screen).toContain('⚡ unrestricted');
    expect(screen).not.toContain('✂');
  });

  it('a newer copy replaces the previous count', async () => {
    await rig.run(copyCmd, '');
    await rig.run(copyCmd, '1');
    const screen = await rig.screen();
    expect(screen).toContain(`✂ ${BLOCK.length} chars`);
    expect(screen).not.toContain(`✂ ${RESPONSE.length.toLocaleString()} chars`);
  });

  it('a keypress clears the notice while an attachment hides it, so it never resurfaces', async () => {
    rig.compositor.attachments = [
      { id: 'a', mediaType: 'image/png', bytes: Buffer.from('x'), sizeBytes: 1 },
    ];
    await rig.run(copyCmd, '');
    rig.prompt();
    const attached = await rig.screen();
    expect(attached).toContain('1 image');
    expect(attached).not.toContain('✂');

    rig.press('h');
    rig.compositor.attachments = [];
    rig.compositor.repaint();
    const removed = await rig.screen();
    expect(removed).not.toContain('1 image');
    expect(removed).not.toContain('✂');
  });
});
