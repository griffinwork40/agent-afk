/**
 * The "OS sandbox unavailable" warning must reach the human from inside a
 * forked read-only agent. The last suite drives the real path: root session →
 * SubagentManager fork → provider → dispatcher → bash handler. Only the model
 * wire and the host's sandbox availability are faked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../tools/handlers/bash-sandbox.js', async (importOriginal) => {
  const { SandboxUnavailableError } = await import('../tools/handlers/bash-sandbox.unavailable.js');
  return {
    ...(await importOriginal<typeof import('../tools/handlers/bash-sandbox.js')>()),
    buildSandboxedCommand: () => { throw new SandboxUnavailableError('none', 'not-installed', 'linux'); },
  };
});
import { AgentSession } from '../session/agent-session.js';
import {
  anthropicText, anthropicToolUse, installWire, ofType, runTurn, uninstallWire, type WireLog,
} from '../session/__test-utils__/model-fallback-wire.js';
import { useTmpAfkHome } from '../journal/__test-utils__/helpers.js';
import { SubagentManager } from '../subagent.js';
import { buildReadOnlyReconProvider } from '../tools/nesting.js';
import type { ModelProvider, ProviderEvent, ProviderQuery, ProviderQueryArgs } from '../provider.js';
import type { OutputEvent } from '../types.js';
import { _resetSandboxNoticeForTests, onSandboxUnavailable, reportSandboxUnavailable } from './sandbox-notice.js';

useTmpAfkHome();

/** A provider whose every turn runs `work` and then answers "ok". */
function rootProvider(work: () => void | Promise<void>): ModelProvider {
  return {
    name: 'stub',
    query(args: ProviderQueryArgs): ProviderQuery {
      async function* events(): AsyncGenerator<ProviderEvent> {
        yield {
          type: 'session.init',
          info: {
            sessionId: 'root-session', model: 'sonnet', permissionMode: 'bypassPermissions', cwd: process.cwd(),
            tools: [], mcpServers: [], slashCommands: [], skills: [], plugins: [],
            apiKeySource: 'user', version: 'test', outputStyle: 'default',
          },
        } as ProviderEvent;
        for await (const _message of args.prompt as AsyncIterable<unknown>) {
          await work();
          yield { type: 'assistant.message', text: 'ok' };
          yield {
            type: 'turn.completed', sessionId: 'root-session',
            usage: { resultSubtype: 'success', stopReason: 'end_turn', durationMs: 1, totalCostUsd: 0, inputTokens: 1, outputTokens: 1, raw: {} },
          } as ProviderEvent;
        }
      }
      return {
        interrupt: async () => undefined,
        close: () => undefined,
        [Symbol.asyncIterator]: () => events(),
      } as unknown as ProviderQuery;
    },
  };
}

const rootSession = (work: () => void | Promise<void>): AgentSession =>
  new AgentSession({ model: 'sonnet', apiKey: 'test-key', provider: rootProvider(work) });
const warningsIn = (events: OutputEvent[]): string[] =>
  ofType(events, 'notice').filter((n) => n.kind === 'sandbox-unavailable').map((n) => n.text);

let warn: ReturnType<typeof vi.spyOn>;
let sessions: AgentSession[];
beforeEach(() => {
  sessions = [];
  _resetSandboxNoticeForTests();
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(async () => {
  for (const session of sessions) await session.close();
  _resetSandboxNoticeForTests();
  vi.restoreAllMocks();
});
function open(work: () => void | Promise<void>): AgentSession {
  const session = rootSession(work);
  sessions.push(session);
  return session;
}

describe('sandbox warning delivery', () => {
  it('joins the event stream before the reply, once per session', async () => {
    const session = open(() => { reportSandboxUnavailable('W'); reportSandboxUnavailable('W'); });
    const first = await runTurn(session, 'one');
    expect(warningsIn(first)).toEqual(['W']);
    expect(first.findIndex((e) => e.type === 'notice')).toBeLessThan(first.findIndex((e) => e.type === 'message'));
    expect(warningsIn(await runTurn(session, 'two'))).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('warns in each session of one process', async () => {
    const work = (): void => reportSandboxUnavailable('W');
    expect(warningsIn(await runTurn(open(work), 'a'))).toEqual(['W']);
    expect(warningsIn(await runTurn(open(work), 'b'))).toEqual(['W']);
  });

  it('a warning raised after the turn ended is shown in the next turn', async () => {
    let release: () => void = () => undefined;
    let late: Promise<void> | undefined;
    const session = open(() => {
      late ??= new Promise<void>((resolve) => { release = resolve; }).then(() => reportSandboxUnavailable('W'));
    });
    expect(warningsIn(await runTurn(session, 'one'))).toEqual([]);
    release();
    await late;
    expect(warningsIn(await runTurn(session, 'two'))).toEqual(['W']);
  });

  it('sendMessage (one-shot chat, daemon) warns on stderr and leaves the reply and stdout alone', async () => {
    const stdout = vi.spyOn(process.stdout, 'write');
    const log = vi.spyOn(console, 'log');
    const reply = await open(() => reportSandboxUnavailable('W')).sendMessage('hi');
    expect(reply.content).toBe('ok');
    expect(warn.mock.calls).toEqual([['⚠ W']]);
    expect(log).not.toHaveBeenCalled();
    expect(stdout.mock.calls.flat().join('')).not.toContain('W');
  });

  it('a registered surface gets it immediately instead of the stream, and observers still see it', async () => {
    const shown: string[] = [];
    const stop = onSandboxUnavailable((text) => { shown.push(text); });
    const session = open(() => reportSandboxUnavailable('W'));
    const observer = session.getOutputStream()[Symbol.asyncIterator]();
    expect(warningsIn(await runTurn(session, 'one'))).toEqual([]);
    expect(shown).toEqual(['W']);
    expect((await observer.next()).value).toMatchObject({ type: 'notice', kind: 'sandbox-unavailable', text: 'W' });
    stop();
  });

  it('outside any session it still warns, once per process', () => {
    reportSandboxUnavailable('W');
    reportSandboxUnavailable('W');
    expect(warn).toHaveBeenCalledOnce();
  });

  it('falls back to stderr when the surface cannot print', () => {
    onSandboxUnavailable(() => { throw new Error('renderer broke'); });
    reportSandboxUnavailable('W');
    expect(warn).toHaveBeenCalledOnce();
  });
});

describe('from a real forked read-only agent', () => {
  let wire: WireLog;

  beforeEach(() => {
    vi.stubEnv('AFK_BASH_SANDBOX', undefined);
    wire = installWire((model, n) => ({
      events: n % 2 === 0 ? anthropicToolUse(model, 'bash', { command: 'echo hi' }) : anthropicText(model, 'done'),
    }));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    uninstallWire();
  });

  it('two agents in one session: one warning for the human, a note for each agent', { timeout: 30_000 }, async () => {
    const model = 'claude-sonnet-4-6';
    const events = await runTurn(open(async () => {
      const manager = new SubagentManager({ cwd: process.cwd() });
      for (let i = 0; i < 2; i += 1) {
        const handle = await manager.forkSubagent({
          parent: { sessionId: undefined },
          config: { model, apiKey: 'sk-ant-api03-test', provider: buildReadOnlyReconProvider(model) },
        });
        await handle.run('look');
        await handle.teardown();
      }
      await manager.teardownAll();
    }), 'go');

    const warnings = warningsIn(events);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('Filesystem isolation is NOT enforced');
    const afterTool = wire.bodies.filter((_b, i) => i % 2 === 1).map((b) => JSON.stringify(b.body['messages']));
    expect(afterTool).toHaveLength(2);
    for (const messages of afterTool) expect(messages).toContain('[sandbox unavailable]');
  });
});
