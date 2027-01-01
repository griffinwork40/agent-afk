/**
 * /global through its real wiring: the real command, view, background
 * connection, client, and file stores, over a fake WebSocket. Nothing here
 * reaches a network.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { globalCmd } from './global-wiring.js';
import type { SlashContext } from '../types.js';
import { FileIdentityStore } from '../../../global-chat/identity.js';
import { FileMuteStore } from '../../../global-chat/mute-store.js';
import { NOTICE_VERSION, type ChatIdentity } from '../../../global-chat/client-types.js';
import type { Msg } from '../../../global-chat/protocol.js';
import {
  FakeSocketFactory, makeKeyPair, makeMsg, sentOfType, type FakeSocket, type KeyPairCtx,
} from '../../../global-chat/client.test.helpers.js';
import { runCleanupFunctions } from '../../../utils/cleanupRegistry.js';
import { waitFor } from '../../../__test-utils__/wait-for.js';
import { stripAnsi } from '../../display.js';
import { FakeStdin, FakeStdout } from '../../commands/interactive/global-chat-view.test-helpers.js';

let home: string;
let sockets: FakeSocketFactory;
let me: ChatIdentity;
let alice: KeyPairCtx;
let bob: KeyPairCtx;
const ttyBefore = [process.stdin, process.stdout].map((s) => [s, Object.getOwnPropertyDescriptor(s, 'isTTY')] as const);

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'afk-global-wiring-'));
  vi.stubEnv('AFK_HOME', home);
  vi.stubEnv('AFK_GLOBAL_CHAT_URL', 'wss://relay.invalid/v1/room/global');
  sockets = new FakeSocketFactory();
  vi.stubGlobal('WebSocket', sockets.Constructor);
  for (const [stream] of ttyBefore) Object.defineProperty(stream, 'isTTY', { value: true, configurable: true });
  const store = new FileIdentityStore();
  const created = await store.create('griffin');
  if (!created.ok) throw new Error(created.code);
  me = created.identity;
  await store.acceptNotice(NOTICE_VERSION);
  [alice, bob] = await Promise.all([makeKeyPair('alice'), makeKeyPair('bobby')]);
});
afterEach(async () => {
  await runCleanupFunctions();
  for (const [stream, before] of ttyBefore) {
    if (before) Object.defineProperty(stream, 'isTTY', before);
    else Reflect.deleteProperty(stream, 'isTTY');
  }
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

function context() {
  const stdin = new FakeStdin();
  const stdout = new FakeStdout([]);
  const compositor = { stdin, stdout, isArmed: () => true, suspendInput: vi.fn(), resumeInput: vi.fn(), repaint: vi.fn() };
  const out = { line: vi.fn(), raw: vi.fn(), success: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { stdin, stdout, ctx: { out, getCompositor: () => compositor } as unknown as SlashContext };
}
/** Run /global and hand back the live view. */
function openView() {
  const { stdin, stdout, ctx } = context();
  const done = globalCmd.handler(ctx, '');
  const frame = (): string => {
    const last = stdout.writes.filter((w) => w.startsWith('\x1b[1;1H')).at(-1) ?? '';
    return stripAnsi(last);
  };
  return {
    stdin, frame,
    shows: (text: string) => waitFor(() => { expect(frame()).toContain(text); }),
    async leave(key = '\x03') { stdin.type(key); await done; },
  };
}
const run = (args: string) => globalCmd.handler(context().ctx, args);

async function welcome(socket: FakeSocket, backlog: Msg[] = [], name = me.name): Promise<void> {
  socket.triggerOpen();
  await waitFor(() => { expect(sentOfType(socket, 'hello')).toHaveLength(1); });
  socket.triggerMessageStr({ t: 'welcome', online: 2, mode: 'open', backlog, you: { pubkey: me.pubkey, name } });
}
async function dialled(count: number): Promise<FakeSocket> {
  await waitFor(() => { expect(sockets.sockets).toHaveLength(count); });
  return sockets.latest;
}

describe('/global connection ownership', () => {
  it.each([['Esc', '\x1b'], ['Ctrl+C', '\x03']])('%s keeps the connection and reopening shows what was missed', async (_n, key) => {
    const first = openView();
    const socket = await dialled(1);
    await welcome(socket, [await makeMsg(alice, { text: 'before closing' })]);
    await first.shows('before closing');
    await first.leave(key);
    expect(socket.closed).toBe(false);

    socket.triggerMessageStr({ t: 'msg', m: await makeMsg(alice, { text: 'while closed' }) });
    socket.triggerMessageStr({ t: 'presence', online: 7 });
    socket.triggerMessageStr({ t: 'mode', mode: 'readonly' });

    const second = openView();
    await second.shows('while closed');
    await second.shows('read-only');
    const frame = second.frame();
    expect(frame.match(/before closing/g)).toHaveLength(1);
    expect(frame.indexOf('before closing')).toBeLessThan(frame.indexOf('while closed'));
    expect(frame).toContain('7 online');
    expect(frame).toContain('connected');
    expect(frame).toContain(`you: ${me.name}#${me.tag}`);
    expect(sockets.sockets).toHaveLength(1);
    expect(sentOfType(socket, 'hello')).toHaveLength(1);

    // The reopened view is live, and can still post on the same socket.
    socket.triggerMessageStr({ t: 'msg', m: await makeMsg(alice, { text: 'live again' }) });
    await second.shows('live again');
    second.stdin.type('hello back');
    second.stdin.type('\r'); // a separate chunk: text with a line break in it is a paste
    await waitFor(() => { expect(sentOfType(socket, 'post')).toHaveLength(1); });
    await second.leave();
  });

  it('does not show deleted messages or muted users on reopen', async () => {
    const first = openView();
    const socket = await dialled(1);
    const doomed = await makeMsg(alice, { text: 'deleted later' });
    await welcome(socket, [doomed]);
    await first.shows('deleted later');
    await first.leave();
    await new FileMuteStore().add(bob.pubkey, 'bobby');
    socket.triggerMessageStr({ t: 'deleted', id: doomed.id });
    socket.triggerMessageStr({ t: 'msg', m: await makeMsg(bob, { text: 'from a muted user' }) });
    socket.triggerMessageStr({ t: 'msg', m: await makeMsg(alice, { text: 'still here' }) });

    const second = openView();
    await second.shows('still here');
    expect(second.frame()).not.toContain('deleted later');
    expect(second.frame()).not.toContain('[removed]');
    expect(second.frame()).not.toContain('from a muted user');
    await second.leave();
  });

  it('/global off closes the connection, and only a new opt-in makes another', async () => {
    const first = openView();
    const socket = await dialled(1);
    await welcome(socket, [await makeMsg(alice, { text: 'old connection' })]);
    await first.shows('old connection');
    await first.leave();
    await run('status');
    expect(socket.closed).toBe(false);
    await run('off');
    expect(socket.closed).toBe(true);

    const second = openView();
    await second.shows('Join? Press y');
    expect(sockets.sockets).toHaveLength(1);
    second.stdin.type('y');
    const fresh = await dialled(2);
    await welcome(fresh, [await makeMsg(alice, { text: 'new connection' })]);
    await second.shows('new connection');
    expect(second.frame()).not.toContain('old connection');
    await second.leave();
    expect(fresh.closed).toBe(false);
  });

  it('disconnects when the notice is declined after consent was withdrawn elsewhere', async () => {
    const first = openView();
    const socket = await dialled(1);
    await welcome(socket);
    await first.leave();
    await new FileIdentityStore().disable();
    const second = openView();
    await second.shows('Join? Press y');
    second.stdin.type('n');
    await waitFor(() => { expect(socket.closed).toBe(true); });
    expect(sockets.sockets).toHaveLength(1);
  });

  it('reconnects under the new name after a rename', async () => {
    const first = openView();
    const socket = await dialled(1);
    await welcome(socket);
    await first.shows('connected');
    await first.leave();
    const tomorrow = Date.now() + 25 * 60 * 60 * 1000;
    expect(await new FileIdentityStore({ now: () => tomorrow }).rename('newname')).toMatchObject({ ok: true });
    const second = openView();
    const fresh = await dialled(2);
    expect(socket.closed).toBe(true);
    await welcome(fresh, [], 'newname');
    await second.shows(`you: newname#${me.tag}`);
    await second.leave();
  });

  it('session exit closes the connection, with the view closed or open', async () => {
    const first = openView();
    const socket = await dialled(1);
    await welcome(socket);
    await first.shows('connected');
    await first.leave();
    await runCleanupFunctions();
    expect(socket.closed).toBe(true);

    openView();
    const fresh = await dialled(2);
    await runCleanupFunctions();
    expect(fresh.closed).toBe(true);
    expect(sockets.sockets).toHaveLength(2);
  });
});
