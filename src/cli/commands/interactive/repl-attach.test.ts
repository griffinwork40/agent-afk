import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OutputBroadcast } from '../../../agent/session/output-broadcast.js';
import { TestAttachClient } from '../../../agent/attach/server.test-helpers.js';
import { readPresenceFiles, writePresenceFileSync, type PresenceFileInfo } from '../../../agent/awareness/presence.js';
import { getPresenceDir } from '../../../paths.js';
import { emitBlocked } from '../../../agent/attach/blocked-signal.js';
import { classifyTurnEnd, startReplAttach, type ReplAttach, type ReplAttachDeps } from './repl-attach.js';
import type { SubmissionPayload } from '../../terminal-compositor.types.js';

let dir: string;
let attach: ReplAttach | undefined;
const clients: TestAttachClient[] = [];

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'afk-ra-')); });
afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  await attach?.dispose();
  attach = undefined;
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

function fakeCompositor() {
  const c = {
    pendingSubmissions: [] as SubmissionPayload[],
    queuedReservations: new Set<SubmissionPayload>(),
    queued: false, postEscCoalesce: false, postEscPayload: null as SubmissionPayload | null,
    submitted: [] as string[],
    awaiting: true,
    mode: 'idle' as string,
    isArmed: () => true,
    getInputMode: () => c.mode,
    repaint: () => undefined,
    /** Mirrors the real idle flush: drain one payload into the pending readLine. */
    setInputMode(mode: string) {
      if (mode === 'idle' && c.awaiting && c.pendingSubmissions.length > 0) {
        c.awaiting = false;
        c.submitted.push(c.pendingSubmissions.shift()!.text);
        c.queued = c.pendingSubmissions.length > 0;
      }
    },
  };
  return c;
}

function makeDeps(sessionId: { id: string | undefined }) {
  const broadcast = new OutputBroadcast();
  const compositor = fakeCompositor();
  const lines: string[] = [];
  const turnState = { turnInFlight: false, requestSoftStop: vi.fn() as (() => void) | null };
  const deps: ReplAttachDeps = {
    getSessionId: () => sessionId.id,
    getOutputStream: () => broadcast.subscribe(),
    surface: { isAwaitingInput: () => compositor.awaiting, getCompositor: () => compositor as never },
    turnState,
    writeLine: (l) => lines.push(l),
    socketPathFor: (id) => (process.platform === 'win32' ? `\\\\.\\pipe\\afk-ra-${path.basename(dir)}-${id}` : path.join(dir, `${id}.sock`)),
    pollMs: 0,
  };
  return { deps, broadcast, compositor, lines, turnState };
}

async function connect(socketPath: string, token = attach?.token): Promise<TestAttachClient> {
  const c = await TestAttachClient.connect(socketPath, token);
  clients.push(c);
  await c.next('welcome');
  return c;
}

describe('ReplAttach', () => {
  it('is disabled by AFK_REPL_ATTACH=0', () => {
    vi.stubEnv('AFK_REPL_ATTACH', '0');
    const { deps } = makeDeps({ id: 's1' });
    expect(startReplAttach(deps)).toBeUndefined();
  });

  it('tees a tracked turn: turn_begin, events, turn_end done', async () => {
    const t = makeDeps({ id: 's1' });
    attach = startReplAttach(t.deps)!;
    await attach.sync();
    const c = await connect(attach.socketPath!);
    await attach.track('hi', async () => {
      t.broadcast.push({ type: 'chunk', content: 'x' } as never);
      t.broadcast.push({ type: 'done' });
    });
    expect(await c.next('turn_begin')).toEqual({ t: 'turn_begin', seq: 1, text: 'hi' });
    expect((await c.next('event')).event).toEqual({ type: 'chunk', content: 'x' });
    expect((await c.next('turn_end')).reason).toBe('done');
  });

  it('send while idle submits through the compositor queue; busy queues it', async () => {
    const t = makeDeps({ id: 's1' });
    attach = startReplAttach(t.deps)!;
    await attach.sync();
    const c = await connect(attach.socketPath!);
    c.send({ t: 'send', id: 'a', text: '/help' });
    expect(await c.next('ack')).toEqual({ t: 'ack', id: 'a', ok: true, queued: false });
    expect(t.compositor.submitted).toEqual(['/help']);
    // Now busy: the readLine is not pending.
    c.send({ t: 'send', id: 'b', text: 'later' });
    expect(await c.next('ack')).toEqual({ t: 'ack', id: 'b', ok: true, queued: true });
    expect(t.compositor.pendingSubmissions.map((p) => p.text)).toEqual(['later']);
    expect((await c.next('state')).state.queued).toEqual(['later']);
    expect(t.lines.some((l) => l.includes('afk web'))).toBe(true);
  });

  it('interrupt soft-stops only while a turn is in flight and ends the turn as aborted', async () => {
    const t = makeDeps({ id: 's1' });
    attach = startReplAttach(t.deps)!;
    await attach.sync();
    const c = await connect(attach.socketPath!);
    c.send({ t: 'interrupt', id: 'idle' });
    await c.next('ack');
    expect(t.turnState.requestSoftStop).not.toHaveBeenCalled();
    let release!: () => void;
    const span = attach.track('work', () => new Promise<void>((r) => { release = r; }));
    await c.next('turn_begin');
    c.send({ t: 'interrupt', id: 'busy' });
    await c.next('ack');
    expect(t.turnState.requestSoftStop).toHaveBeenCalledTimes(1);
    t.broadcast.push({ type: 'done', metadata: { stopReason: 'interrupted' } as never });
    release();
    await span;
    expect((await c.next('turn_end')).reason).toBe('aborted');
  });

  it('reports blocked while an elicitation for this session is open', async () => {
    const t = makeDeps({ id: 's1' });
    attach = startReplAttach(t.deps)!;
    await attach.sync();
    const c = await connect(attach.socketPath!);
    emitBlocked('other-session', true);
    emitBlocked('s1', true);
    expect((await c.next('state')).state.turnState).toBe('blocked');
    c.send({ t: 'send', id: 'blk', text: 'yes' });
    expect(await c.next('ack')).toMatchObject({ id: 'blk', ok: false });
    expect(t.compositor.submitted).toEqual([]);
    emitBlocked('s1', false);
    expect((await c.next('state')).state.turnState).toBe('idle');
  });

  it('refuses sends while a terminal picker is open, leaving the picker untouched', async () => {
    const t = makeDeps({ id: 's1' });
    attach = startReplAttach(t.deps)!;
    await attach.sync();
    const c = await connect(attach.socketPath!);
    t.compositor.mode = 'picker';
    const setMode = vi.spyOn(t.compositor, 'setInputMode');
    c.send({ t: 'send', id: 'p', text: 'hello' });
    const ack = await c.next('ack');
    expect(ack).toMatchObject({ id: 'p', ok: false });
    expect(ack.error).toMatch(/picker is open in the terminal/);
    expect(setMode).not.toHaveBeenCalled();
    expect(t.compositor.pendingSubmissions).toEqual([]);
    expect(t.compositor.submitted).toEqual([]);
    expect(t.lines).toEqual([]);
    t.compositor.mode = 'idle';
    c.send({ t: 'send', id: 'q', text: 'hello' });
    expect(await c.next('ack')).toMatchObject({ id: 'q', ok: true });
    expect(t.compositor.submitted).toEqual(['hello']);
  });

  it('advertises socket + token in presence, rotates the token on swap, clears both on dispose', async () => {
    const base: Omit<PresenceFileInfo, 'sessionId'> = {
      surface: 'cli', cwd: dir, startedAt: new Date().toISOString(), model: { provider: 'anthropic-direct', name: 'm' } as never,
      workspace: { branch: null, headSha: null, dirty: null, dirtyCount: null, remoteUrl: null } as never, pid: process.pid,
    };
    writePresenceFileSync({ ...base, sessionId: 's1' } as PresenceFileInfo);
    writePresenceFileSync({ ...base, sessionId: 's2' } as PresenceFileInfo);
    const rec = async (id: string) => (await readPresenceFiles()).find((r) => r.sessionId === id);
    const sid = { id: 's1' as string | undefined };
    const t = makeDeps(sid);
    attach = startReplAttach(t.deps)!;
    await attach.sync();
    const first = attach.token!;
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(await rec('s1')).toMatchObject({ attachSocket: attach.socketPath, attachToken: first });
    // An old token does not open the new server.
    sid.id = 's2';
    await attach.sync();
    expect(attach.token).not.toBe(first);
    const s1 = await rec('s1');
    expect(s1?.attachSocket).toBeUndefined();
    expect(s1?.attachToken).toBeUndefined();
    expect(await rec('s2')).toMatchObject({ attachToken: attach.token });
    const stale = await TestAttachClient.connect(attach.socketPath!, first);
    clients.push(stale);
    await stale.closed;
    expect(stale.bytes).toBe(0);
    await attach.dispose();
    const s2 = await rec('s2');
    expect(s2?.attachSocket).toBeUndefined();
    expect(s2?.attachToken).toBeUndefined();
  });

  it('process exit clears attachSocket + attachToken from presence synchronously', async () => {
    writePresenceFileSync({
      sessionId: 'sx', surface: 'cli', cwd: dir, startedAt: new Date().toISOString(), model: { provider: 'anthropic-direct', name: 'm' } as never,
      workspace: { branch: null, headSha: null, dirty: null, dirtyCount: null, remoteUrl: null } as never, pid: process.pid,
    } as PresenceFileInfo);
    const t = makeDeps({ id: 'sx' });
    attach = startReplAttach(t.deps)!;
    await attach.sync();
    const rec = async () => (await readPresenceFiles()).find((r) => r.sessionId === 'sx');
    expect((await rec())?.attachToken).toBe(attach.token);
    const socketPath = attach.socketPath!;
    attach.runExitCleanup();
    // No await between the call and the read: the clear must already be on disk.
    const raw = JSON.parse(fs.readFileSync(path.join(getPresenceDir(), 'sx.json'), 'utf8')) as PresenceFileInfo;
    expect(raw.attachSocket).toBeUndefined();
    expect(raw.attachToken).toBeUndefined();
    if (process.platform !== 'win32') expect(fs.existsSync(socketPath)).toBe(false);
  });

  it('a session swap says bye to old clients and never leaks the new session', async () => {
    const sid = { id: 's1' as string | undefined };
    const t = makeDeps(sid);
    attach = startReplAttach(t.deps)!;
    await attach.sync();
    const old = await connect(attach.socketPath!);
    sid.id = 's2';
    await attach.track('new session turn', async () => {
      t.broadcast.push({ type: 'chunk', content: 'secret' } as never);
    });
    expect(await old.next('bye')).toEqual({ t: 'bye', reason: 'session-replaced' });
    await old.closed;
    expect(old.received.some((m) => m.t === 'event' || m.t === 'turn_begin')).toBe(false);
    expect(attach.sessionId).toBe('s2');
    const fresh = await TestAttachClient.connect(attach.socketPath!, attach.token);
    clients.push(fresh);
    expect((await fresh.next('welcome')).sessionId).toBe('s2');
  });

  it('dispose closes clients with bye and removes the socket', async () => {
    const t = makeDeps({ id: 's1' });
    attach = startReplAttach(t.deps)!;
    await attach.sync();
    const p = attach.socketPath!;
    const c = await connect(p);
    await attach.dispose();
    expect((await c.next('bye')).reason).toBe('shutdown');
    if (process.platform !== 'win32') expect(fs.existsSync(p)).toBe(false);
  });
});

describe('classifyTurnEnd', () => {
  it('distinguishes done / error / aborted', () => {
    expect(classifyTurnEnd([{ type: 'done' }], false)).toBe('done');
    expect(classifyTurnEnd([], false)).toBe('done');
    expect(classifyTurnEnd([], false, true)).toBe('aborted');
    expect(classifyTurnEnd([{ type: 'chunk', content: 'x' } as never], false)).toBe('aborted');
    expect(classifyTurnEnd([{ type: 'done', metadata: { stopReason: 'interrupted' } as never }], false)).toBe('aborted');
    expect(classifyTurnEnd([{ type: 'error', error: new Error('x') }], false)).toBe('error');
    expect(classifyTurnEnd([], true)).toBe('error');
  });
});
