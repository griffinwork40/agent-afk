/**
 * In `json` and `stream-json` formats `afk chat` keeps stdout for the machine
 * output until the process ends: human lines printed during the send, while the
 * session closes or after the action has resolved go to stderr. Text format
 * prints them on stdout as it always has.
 *
 * The session is faked; the completion callback is the one chat really registers.
 */

import { Console } from 'node:console';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SubagentCompleteInfo } from '../../agent/default-hook-registry.js';
import type { OutputEvent } from '../../agent/types/session-types.js';

const fake = vi.hoisted(() => ({
  onSubagentComplete: undefined as ((info: unknown) => void) | undefined,
  send: async (): Promise<void> => {},
  close: async (): Promise<void> => {},
}));

vi.mock('../../agent/session.js', () => ({
  AgentSession: vi.fn(function () {
    return {
      sessionId: 'session-1',
      abortSignal: new AbortController().signal,
      sendMessage: async () => {
        await fake.send();
        return { content: 'the answer', timestamp: new Date(0) };
      },
      sendMessageStream: async function* (): AsyncIterable<OutputEvent> {
        yield { type: 'chunk', chunk: { type: 'content', content: 'the answer' } };
        await fake.send();
        yield { type: 'done' };
      },
      getLastResponseMetadata: () => null,
      close: () => fake.close(),
    };
  }),
}));
vi.mock('../../agent/default-hook-registry.js', () => ({
  createDefaultHookRegistry: (onSubagentComplete: (info: unknown) => void) => {
    fake.onSubagentComplete = onSubagentComplete;
    return { registry: undefined };
  },
}));
vi.mock('../../agent/session/wire-executors.js', () => ({
  wireExecutors: () => ({
    rootManager: { setOnSubagentSucceeded: () => {} },
    composeExecutor: { setOnSubagentSucceeded: () => {} },
    subagentExecutor: {}, skillExecutor: {}, continuationRegistry: {},
  }),
}));
vi.mock('../../agent/session/manager-shutdown-config.js', () => ({ managerShutdownConfig: () => ({}) }));
vi.mock('../../agent/subagent/continuation-dispose.js', () => ({ withContinuationDispose: () => ({}) }));
vi.mock('../../agent/tools/skill-bridge.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../agent/tools/skill-bridge.js')>()),
  ensurePluginEntrypointsLoaded: async () => {},
}));
vi.mock('../../agent/trace/factory.js', () => ({ createDefaultTraceWriter: () => null }));
vi.mock('./chat.mcp-setup.js', () => ({ connectMcpForChat: async () => undefined }));
// The real one ends the process.
vi.mock('../errors/index.js', () => ({ handleCommandError: (err: unknown): never => { throw err; } }));

import { debugLog } from '../../utils/debug.js';
import { palette } from '../palette.js';
import { renderMarkdownToTerminal } from '../formatter.js';
import { formatSubagentCompletion } from './interactive/progress-banner.js';
import { registerChatCommand } from './chat.js';
import { _restoreConsoleForTests, writeJsonResult } from './chat.machine-stdout.js';

const DURING_SEND: SubagentCompleteInfo = { subagentId: 'a', agentType: 'first-child', status: 'succeeded', durationMs: 2000 };
const DURING_CLOSE: SubagentCompleteInfo = { subagentId: 'b', agentType: 'late-child', status: 'cancelled' };
const line = (info: SubagentCompleteInfo): string => palette.info(formatSubagentCompletion(info)) + '\n';

const METHODS = ['log', 'info', 'debug', 'dir', 'dirxml'] as const;
let originals: unknown[];
let stdout: string;
let stderr: string;

/** Collect what is written to a real stream, completing each write like the stream does. */
function capture(stream: NodeJS.WriteStream, onText: (text: string) => void): void {
  vi.spyOn(stream, 'write').mockImplementation((chunk: unknown, encoding?: unknown, cb?: unknown) => {
    onText(String(chunk));
    const done = typeof encoding === 'function' ? encoding : cb;
    if (typeof done === 'function') setImmediate(() => { (done as () => void)(); });
    return true;
  });
}

beforeEach(() => {
  stdout = '';
  stderr = '';
  capture(process.stdout, (text) => { stdout += text; });
  capture(process.stderr, (text) => { stderr += text; });
  // Vitest's console does not write to process.stdout; the CLI's does.
  const cliConsole = new Console({ stdout: process.stdout, stderr: process.stderr });
  for (const method of METHODS) {
    vi.spyOn(console, method).mockImplementation(cliConsole[method].bind(cliConsole) as never);
  }
  originals = METHODS.map((method) => console[method]);
  fake.send = async () => {
    fake.onSubagentComplete?.(DURING_SEND);
    vi.stubEnv('AFK_DEBUG', '1');
    debugLog('debug during send');
    vi.unstubAllEnvs();
  };
  fake.close = async () => { fake.onSubagentComplete?.(DURING_CLOSE); };
});

afterEach(() => {
  _restoreConsoleForTests(); // before the spies it was installed over are undone
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

async function runChat(format: string): Promise<void> {
  const program = new Command().exitOverride();
  registerChatCommand(program);
  await program.parseAsync(['node', 'afk', 'chat', 'hello', '--model', 'haiku', '--format', format]);
}

const consoleMethods = (): unknown[] => METHODS.map((method) => console[method]);

describe('afk chat stdout ownership', () => {
  it('json: stdout is exactly the result document', async () => {
    await runChat('json');
    const result = JSON.parse(stdout) as Record<string, unknown>;
    expect(result).toMatchObject({ success: true, message: 'the answer' });
    expect(stdout).toBe(JSON.stringify(result, null, 2) + '\n');
  });

  it('stream-json: stdout is exactly the event lines', async () => {
    await runChat('stream-json');
    expect(stdout).toBe(
      '{"type":"chunk","chunk":{"type":"content","content":"the answer"}}\n{"type":"done"}\n',
    );
  });

  it.each(['json', 'stream-json'])('%s: human lines from the send and from close are on stderr', async (format) => {
    await runChat(format);
    expect(stderr).toContain(line(DURING_SEND));
    expect(stderr).toContain('debug during send\n');
    expect(stderr).toContain(line(DURING_CLOSE));
  });

  it('text: every byte stays on stdout, in the same order', async () => {
    await runChat('text');
    expect(stdout).toBe(
      line(DURING_SEND) + 'debug during send\n' +
      palette.heading('\n🤖 Claude:') + '\n' + renderMarkdownToTerminal('the answer') + '\n\n' +
      line(DURING_CLOSE),
    );
    expect(stderr).not.toContain('child');
    expect(stderr).not.toContain('debug during send');
  });

  it.each(['json', 'stream-json'])('%s: a line printed after the action resolved is on stderr', async (format) => {
    await runChat(format);
    const document = stdout;
    console.log('printed late');
    expect(stdout).toBe(document);
    expect(stderr).toContain('printed late\n');
  });

  it('text: a line printed after the action resolved is on stdout', async () => {
    await runChat('text');
    expect(consoleMethods()).toEqual(originals);
    console.log('printed late');
    expect(stdout.endsWith('printed late\n')).toBe(true);
    expect(stderr).not.toContain('printed late');
  });

  it('json: a failed send leaves stdout empty, also for lines printed later', async () => {
    const send = fake.send;
    fake.send = async () => { await send(); throw new Error('provider failed'); };
    await expect(runChat('json')).rejects.toThrow('provider failed');
    console.log('printed late');
    expect(stdout).toBe('');
    expect(stderr).toContain(line(DURING_CLOSE));
    expect(stderr).toContain('printed late\n');
  });

  it('stream-json: a failed send ends with an error event, also when lines are printed later', async () => {
    const send = fake.send;
    fake.send = async () => { await send(); throw new Error('provider failed'); };
    await expect(runChat('stream-json')).rejects.toThrow('provider failed');
    console.log('printed late');
    const events = stdout.trimEnd().split('\n').map((text) => JSON.parse(text) as { type: string });
    expect(events.map((event) => event.type)).toEqual(['chunk', 'error']);
  });

  it.each(['json', 'stream-json'])('%s: a line printed after teardown threw is on stderr', async (format) => {
    fake.close = async () => { throw new Error('close failed'); };
    await expect(runChat(format)).rejects.toThrow('close failed');
    console.log('printed late');
    expect(stdout).not.toContain('printed late');
    expect(stderr).toContain('printed late\n');
  });

  it('the test-only restore undoes repeated runs in one step', async () => {
    await runChat('json');
    await runChat('stream-json');
    _restoreConsoleForTests();
    expect(consoleMethods()).toEqual(originals);
  });
});

describe('writeJsonResult', () => {
  const errorListeners = (): number => process.stdout.listenerCount('error');

  /** Fail writes the way a real stdout does: callback first, then the 'error' event. */
  function failWrites(code: string, shouldFail: (chunk: string) => boolean = () => true): void {
    vi.mocked(process.stdout.write).mockImplementation(((chunk: string, cb: (err?: Error) => void) => {
      const error = Object.assign(new Error(`write ${code}`), { code });
      process.nextTick(() => {
        if (!shouldFail(chunk)) { cb(); return; }
        cb(error);
        process.nextTick(() => { process.stdout.emit('error', error); });
      });
      return true;
    }) as never);
  }

  it('ignores a reader that closed the pipe', async () => {
    const before = process.stdout.listeners('error');
    failWrites('EPIPE');
    try {
      await expect(writeJsonResult({ success: true })).resolves.toBeUndefined();
    } finally {
      for (const listener of process.stdout.listeners('error')) {
        if (!before.includes(listener)) process.stdout.removeListener('error', listener as () => void);
      }
    }
  });

  it.each(['ENOSPC', 'EIO'])('rethrows any other write error (%s) and leaves no error listener', async (code) => {
    const before = errorListeners();
    failWrites(code);
    await expect(writeJsonResult({ success: true })).rejects.toMatchObject({ code });
    expect(errorListeners()).toBe(before);
  });

  it('fails when only the end of the document could not be written', async () => {
    failWrites('ENOSPC', (chunk) => chunk === '\n');
    await expect(writeJsonResult({ success: true })).rejects.toMatchObject({ code: 'ENOSPC' });
  });

  it('leaves no error listener after a complete write', async () => {
    const before = errorListeners();
    await writeJsonResult({ success: true });
    expect(stdout).toBe('{\n  "success": true\n}\n');
    expect(errorListeners()).toBe(before);
  });

  it('json: a result that cannot be written fails the run', async () => {
    failWrites('ENOSPC');
    await expect(runChat('json')).rejects.toMatchObject({ code: 'ENOSPC' });
  });
});
