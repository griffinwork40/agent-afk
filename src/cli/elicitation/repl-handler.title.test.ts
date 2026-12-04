import { basename } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ElicitationRequest } from '../../agent/types/sdk-types.js';
import { setReplTitle, startReplTitleTurn } from '../_lib/repl-terminal-title.js';
import { makeReplElicitationHandler } from './repl-handler.js';

const agentQuestion: ElicitationRequest = {
  serverName: 'agent', message: 'What is your name?', origin: 'agent', type: 'text', allowSkip: true,
};
const urlQuestion: ElicitationRequest = { serverName: 'test-server', message: 'Continue?', mode: 'url' };
const base = `afk — ${basename(process.cwd())}`;
const idle = `\x1b]2;${base}\x07`;
const running = `\x1b]2;${base} · running\x07`;
const needsInput = `\x1b]2;${base} · needs input\x07`;
const cleared = '\x1b]2;\x07';

function openQuestion(request = agentQuestion, controller = new AbortController()) {
  let resolveAnswer!: (value: string) => void;
  const answer = new Promise<string>((resolve) => { resolveAnswer = resolve; });
  const handler = makeReplElicitationHandler({
    readLine: () => answer,
    writer: { line: () => {} },
    pendingCount: () => 0,
  });
  return { answer: { resolve: resolveAnswer }, result: handler(request, { signal: controller.signal }) };
}

describe('REPL elicitation terminal title', () => {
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

  it.each([
    ['accept', agentQuestion, 'Alice'],
    ['skip', agentQuestion, ''],
    ['cancel', agentQuestion, ':cancel'],
    ['decline', urlQuestion, 'no'],
  ] as const)('returns to running when the prompt ends with %s', async (action, request, reply) => {
    const endTurn = startReplTitleTurn();
    const { answer, result } = openQuestion(request);
    expect(titles).toEqual([running, needsInput]);
    answer.resolve(reply);
    await expect(result).resolves.toMatchObject({ action });
    expect(titles).toEqual([running, needsInput, running]);
    endTurn();
    expect(titles).toEqual([running, needsInput, running, idle]);
  });

  it('returns to running on abort even when stdin has not settled', async () => {
    startReplTitleTurn();
    const controller = new AbortController();
    const { answer, result } = openQuestion(agentQuestion, controller);
    expect(titles).toEqual([running, needsInput]);
    controller.abort();
    expect(titles).toEqual([running, needsInput, running]);
    answer.resolve('late answer');
    await expect(result).resolves.toMatchObject({ action: 'cancel' });
    expect(titles).toEqual([running, needsInput, running]);
  });

  it('does not set needs input when the signal is already aborted', async () => {
    startReplTitleTurn();
    const controller = new AbortController();
    controller.abort();
    await expect(openQuestion(agentQuestion, controller).result).resolves.toMatchObject({ action: 'decline' });
    expect(titles).toEqual([running]);
  });

  it('does not set needs input for a form that auto-declines without prompting', async () => {
    startReplTitleTurn();
    const { result } = openQuestion({ serverName: 'test-server', message: 'Empty form', mode: 'form' });
    await expect(result).resolves.toMatchObject({ action: 'decline' });
    expect(titles).toEqual([running]);
  });

  it('returns to running when rendering throws', async () => {
    startReplTitleTurn();
    const handler = makeReplElicitationHandler({
      readLine: vi.fn(),
      writer: { line: () => { throw new Error('cannot render'); } },
      pendingCount: () => 0,
    });
    await expect(handler(urlQuestion, { signal: new AbortController().signal })).rejects.toThrow('cannot render');
    expect(titles).toEqual([running, needsInput, running]);
  });

  it('stays in needs input until the last overlapping prompt settles', async () => {
    startReplTitleTurn();
    const first = openQuestion();
    const second = openQuestion();
    first.answer.resolve('Alice');
    await first.result;
    expect(titles).toEqual([running, needsInput]);
    second.answer.resolve('Bob');
    await second.result;
    expect(titles).toEqual([running, needsInput, running]);
  });

  it('ignores late cleanup after teardown, including during the next prompt', async () => {
    const endTurn = startReplTitleTurn();
    const old = openQuestion();
    endTurn();
    expect(titles).toEqual([running, needsInput, idle]);
    const anotherEnd = startReplTitleTurn();
    const current = openQuestion();
    old.answer.resolve('late answer');
    await old.result;
    expect(titles).toEqual([running, needsInput, idle, running, needsInput]);
    current.answer.resolve('new answer');
    await current.result;
    expect(titles.at(-1)).toBe(running);
    anotherEnd();
    expect(titles.at(-1)).toBe(idle);
  });

  it('does not overwrite the cleared title on REPL exit', async () => {
    const endTurn = startReplTitleTurn();
    const { answer, result } = openQuestion();
    setReplTitle('closed');
    endTurn();
    answer.resolve('late answer');
    await result;
    expect(titles).toEqual([running, needsInput, cleared]);
  });

  it('does not set needs input outside an active title turn', async () => {
    const { answer, result } = openQuestion();
    answer.resolve('Alice');
    await result;
    expect(titles).toEqual([]);
  });
});
