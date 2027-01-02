import { afterEach, describe, expect, it } from 'vitest';
import { elicitationRouter } from '../agent/elicitation-router.js';
import type { ElicitationRequest } from '../agent/types/sdk-types.js';
import { WebElicitationBridge } from './elicitation-web.js';

const REQUEST: ElicitationRequest = { serverName: 'test', message: 'Deploy?', mode: 'form' };
const ask = (sessionId: string) => elicitationRouter.route(REQUEST, { signal: new AbortController().signal, sessionId });
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('WebElicitationBridge', () => {
  let bridge: WebElicitationBridge | undefined;
  afterEach(() => bridge?.uninstall());

  it('lists the questions of two chats at once and answers them independently', async () => {
    bridge = new WebElicitationBridge();
    bridge.install();
    const a = ask('a');
    const b = ask('b');
    await settle();
    expect(bridge.list().map((p) => p.sessionId)).toEqual(['a', 'b']);
    bridge.resolve(bridge.list()[1]!.id, { action: 'accept' });
    expect((await b).action).toBe('accept');
    expect(bridge.list().map((p) => p.sessionId)).toEqual(['a']);
    bridge.resolve(bridge.list()[0]!.id, { action: 'decline' });
    expect((await a).action).toBe('decline');
  });

  it('files a question under the id the client knows the chat by', async () => {
    bridge = new WebElicitationBridge((id) => (id === 'after-clear' ? 'chat' : id));
    bridge.install();
    const answer = ask('after-clear');
    await settle();
    const [pending] = bridge.list();
    expect(pending?.sessionId).toBe('chat');
    expect(bridge.sessionFor(pending!.id)).toBe('chat');
    bridge.resolve(pending!.id, { action: 'accept' });
    await answer;
  });

  it('declines every question when it stops, including one still in line', async () => {
    bridge = new WebElicitationBridge();
    bridge.install();
    const answers = [ask('a'), ask('a')];
    await settle();
    bridge.uninstall();
    expect((await Promise.all(answers)).map((r) => r.action)).toEqual(['decline', 'decline']);
    expect(bridge.list()).toEqual([]);
  });
});
