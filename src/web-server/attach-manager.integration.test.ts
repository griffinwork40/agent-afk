/**
 * Integration: the web AttachManager against the REAL REPL-side AttachServer
 * (src/agent/attach/server.ts), so both halves of the protocol agree.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { AttachServer } from '../agent/attach/server.js';
import type { AttachState } from '../agent/attach/protocol.js';
import { AttachManager } from './attach-manager.js';
import { LiveBroker } from './live-broker.js';
import type { LiveSsePayload } from './shared/live-wire.js';
import { tempAttachSocketPath } from '../__test-utils__/fake-attach-server.js';
import { waitFor } from '../__test-utils__/wait-for.js';
import type { OutputEvent } from '../agent/types/session-types.js';

const text = (content: string): OutputEvent => ({ type: 'chunk', chunk: { type: 'content', content } });

let server: AttachServer | undefined;
let manager: AttachManager | undefined;
afterEach(async () => {
  manager?.stop();
  await server?.stop('test');
  server = undefined;
  manager = undefined;
});

describe('AttachManager x AttachServer', () => {
  it('joins mid-turn, streams, forwards sends with queued acks, and sees state', async () => {
    const state: AttachState = { turnState: 'idle', queued: [] };
    const sent: string[] = [];
    const srv = new AttachServer({
      socketPath: tempAttachSocketPath(),
      sessionId: 'repl',
      host: {
        getState: () => state,
        send: (t) => { sent.push(t); return { queued: state.turnState !== 'idle' }; },
        interrupt: () => undefined,
      },
    });
    server = srv;
    expect(await srv.start()).toBe(true);
    srv.beginTurn('hello');
    state.turnState = 'busy';
    srv.broadcastState();
    srv.pushEvent(text('Hel'));

    const broker = new LiveBroker(0);
    const frames: LiveSsePayload[] = [];
    broker.subscribe('repl', (f) => frames.push(f));
    const mgr = new AttachManager(broker, { listPresence: async () => [{ sessionId: 'repl', attachSocket: srv.socketPath, attachToken: srv.token }], presenceTtlMs: 0 });
    manager = mgr;
    await mgr.ensure('repl');
    expect(frames[0]).toEqual({ type: 'live_snapshot', turn: 1, seg: 0, part: 'text', text: 'Hel' });
    expect(mgr.statePayload('repl').turnState).toBe('busy');

    srv.pushEvent(text('lo'));
    await waitFor(() => expect(frames).toContainEqual({ type: 'live_delta', turn: 1, seg: 0, part: 'text', offset: 3, text: 'lo' }));
    await expect(mgr.send('repl', '/compact')).resolves.toEqual({ queued: true });
    expect(sent).toEqual(['/compact']);
    srv.endTurn('done');
    await waitFor(() => expect(frames.at(-1)).toEqual({ type: 'live_end', turn: 1, reason: 'done' }));
  });
});
