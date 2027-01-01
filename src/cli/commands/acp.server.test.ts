/**
 * Tests for the ACP v1 stdio server (acp.server.ts). Seams owned by other
 * lanes (translate, permission, session-load) and acp.session are mocked;
 * golden transcripts from tests/fixtures/acp drive the protocol scenarios.
 */
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { PassThrough } from 'node:stream';
import { readFileSync, mkdtempSync, realpathSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { OutputEvent } from '../../agent/types/session-types.js';
import type { SessionUpdate } from './acp.wire.js';

vi.mock('./acp.session.js', () => ({ buildAcpSession: vi.fn(), closeAcpSession: vi.fn() }));
vi.mock('./acp.translate.js', () => ({
  createTranslatorState: vi.fn(() => ({ tools: new Map(), cancelled: false })),
  translateOutputEvent: vi.fn((ev: { __acp?: SessionUpdate[] }) => ev.__acp ?? []),
  finishTurn: vi.fn(() => ({ updates: [], stopReason: 'end_turn' })),
  clearTurnTitle: vi.fn(),
}));
vi.mock('./acp.session-load.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('./acp.session-load.js')>(), loadAcpSession: vi.fn(), replayHistory: vi.fn(),
}));

import { exitAfterServer, readMaxWriteQueue, runAcpServer, type AcpServerOptions } from './acp.server.js';
import { waitFor } from '../../__test-utils__/wait-for.js';
import * as acpSession from './acp.session.js';
import * as translate from './acp.translate.js';
import * as sessionLoad from './acp.session-load.js';
import { substitute } from './__test-utils__/acp-replay.js';
import { isContained } from './acp.tool-display.js';

const mBuild = vi.mocked(acpSession.buildAcpSession);
const mClose = vi.mocked(acpSession.closeAcpSession);
const mFinish = vi.mocked(translate.finishTurn);
const mLoad = vi.mocked(sessionLoad.loadAcpSession);
const mReplay = vi.mocked(sessionLoad.replayHistory);

const WS = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'acp-ws-')));
mkdirSync(path.join(WS, 'sub'));
const FILE_IN_WS = path.join(WS, 'plain.txt');
writeFileSync(FILE_IN_WS, 'x');
afterAll(() => { rmSync(WS, { recursive: true, force: true }); });

/** Fake AgentSession: scripted stream, interrupt releases a blocked stream. */
let script: () => AsyncIterable<OutputEvent> = async function* () { /* empty */ };
let interrupted: () => void = () => {};
const interruptSpy = vi.fn(async () => { interrupted(); });
function waitInterrupt(): Promise<void> { return new Promise((r) => { interrupted = r; }); }
function fakeHandle(): never {
  return { session: { sendMessageStream: vi.fn(() => script()), interrupt: interruptSpy, abort: vi.fn() } } as never;
}
const ev = (updates: SessionUpdate[]): OutputEvent =>
  ({ type: 'chunk', chunk: { type: 'content', content: '' }, __acp: updates }) as unknown as OutputEvent;

beforeEach(() => {
  vi.clearAllMocks();
  mBuild.mockImplementation(async () => fakeHandle());
  mLoad.mockImplementation(async () => fakeHandle());
  mClose.mockResolvedValue(undefined);
  mFinish.mockImplementation(() => ({ updates: [], stopReason: 'end_turn' }));
  script = async function* () { /* empty */ };
});

const FIXTURE_ID = '11111111-1111-4111-8111-111111111111';

interface Harness {
  frames: unknown[];
  logs: string[];
  send(frame: unknown): void;
  sendRaw(raw: string | Buffer): void;
  waitFor(n: number): Promise<unknown[]>;
  end(): Promise<void>;
  rawOutput(): string;
  /** The promise returned by runAcpServer — resolves when the server exits. */
  done: Promise<void>;
  /** The stdin PassThrough fed to the server. */
  input: PassThrough;
}

function startServer(opts: Partial<AcpServerOptions> = {}): Harness {
  const input = new PassThrough();
  const output = new PassThrough();
  const frames: unknown[] = [];
  const logs: string[] = [];
  let raw = '';
  let buf = '';
  output.on('data', (c: Buffer) => {
    raw += c.toString('utf-8');
    buf += c.toString('utf-8');
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      frames.push(JSON.parse(buf.slice(0, i)) as unknown);
      buf = buf.slice(i + 1);
    }
  });
  const done = runAcpServer({
    model: 'sonnet', maxTurns: 10, input, output, cancelGraceMs: 20,
    log: (l) => { logs.push(l); }, ...opts,
  });
  return {
    frames,
    logs,
    send: (f) => { input.write(JSON.stringify(f) + '\n'); },
    sendRaw: (r) => { input.write(r); },
    async waitFor(n) {
      const start = Date.now();
      while (frames.length < n) {
        if (Date.now() - start > 2000) throw new Error(`timed out waiting for ${n} frames, got ${JSON.stringify(frames)}`);
        await new Promise((r) => setTimeout(r, 2));
      }
      return frames;
    },
    async end() {
      input.end();
      await done;
      await new Promise((r) => setImmediate(r));
    },
    rawOutput: () => raw,
    done,
    input,
  };
}

const req = (id: number | string, method: string, params?: unknown): unknown =>
  ({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) });
const note = (method: string, params?: unknown): unknown => ({ jsonrpc: '2.0', method, params });

interface TranscriptLine { direction: 'client_to_agent' | 'agent_to_client'; frame: Record<string, unknown> }

/**
 * Load a golden transcript with the README's substitutions applied to the PARSED
 * values (the e2e helper's `substitute`), never to the JSON text: a Windows
 * workspace path holds backslashes, which are escapes inside JSON source.
 */
function loadTranscript(stem: string, cwd: string): TranscriptLine[] {
  const url = new URL(`../../../tests/fixtures/acp/transcripts/${stem}.ndjson`, import.meta.url);
  return readFileSync(url, 'utf-8').split('\n').filter((l) => l.trim())
    .map((l) => substitute(JSON.parse(l), cwd, FIXTURE_ID) as TranscriptLine);
}

vi.mock('node:crypto', async (orig) => ({ ...(await orig<typeof import('node:crypto')>()), randomUUID: () => '11111111-1111-4111-8111-111111111111' }));

interface Plan { before: SessionUpdate[]; after: SessionUpdate[]; cancel: boolean }

/** Split a transcript's agent frames per prompt into stream parts. */
function plansFor(lines: TranscriptLine[]): Plan[] {
  const plans: Plan[] = [];
  let cur: Plan | undefined;
  for (const { direction, frame } of lines) {
    if (direction === 'client_to_agent') {
      if (frame['method'] === 'session/prompt') { cur = { before: [], after: [], cancel: false }; plans.push(cur); }
      if (frame['method'] === 'session/cancel' && cur) cur.cancel = true;
      continue;
    }
    if (!cur) continue;
    if ('id' in frame && !('method' in frame)) { cur = undefined; continue; }
    const update = (frame['params'] as { update: SessionUpdate }).update;
    cur.before.push(update);
  }
  return plans;
}

function installScript(plans: Plan[]): void {
  script = async function* () {
    const plan = plans[0]!;
    const interruptedP = waitInterrupt();
    for (const u of plan.before) yield ev([u]);
    if (plan.cancel) await interruptedP;
    for (const u of plan.after) yield ev([u]);
    plans.shift();
  };
}

async function replay(stem: string): Promise<void> {
  const lines = loadTranscript(stem, WS);
  const plans = plansFor(lines);
  installScript(plans);
  mReplay.mockImplementation(async (sessionId, peer) => {
    const start = lines.findIndex((l) => l.frame['method'] === 'session/load');
    for (const l of lines.slice(start + 1)) {
      if (l.frame['method'] !== 'session/update') break;
      await peer.notify('session/update', { ...(l.frame['params'] as object), sessionId });
    }
  });
  const h = startServer();
  let expected = 0;
  for (const l of lines) {
    if (l.direction === 'agent_to_client') { expected++; continue; }
    await h.waitFor(expected);
    h.send(l.frame);
  }
  await h.waitFor(expected);
  await new Promise((r) => setTimeout(r, 30));
  expect(h.frames).toEqual(lines.filter((l) => l.direction === 'agent_to_client').map((l) => l.frame));
  await h.end();
}

describe('ACP server — golden transcripts', () => {
  for (const stem of [
    'text-turn', 'tool-read', 'tool-edit-diff', 'tool-bash-failed',
    'cancel-during-stream', 'load-replay', 'resume',
    'close-idempotent', 'bad-version-negotiation',
  ]) {
    it(`replays ${stem}`, async () => { await replay(stem); });
  }
});

const init = req(1, 'initialize', { protocolVersion: 1 });
type Res = { id: unknown; result?: Record<string, unknown>; error?: { code: number; message: string } };
async function run(frames: unknown[], opts: Partial<AcpServerOptions> = {}): Promise<{ out: Res[]; h: Harness }> {
  const h = startServer(opts);
  for (const f of frames) h.send(f);
  await h.end();
  return { out: h.frames as Res[], h };
}
/** One frame per request, each sent only after the previous reply: no handler races. */
async function seq(frames: unknown[], opts: Partial<AcpServerOptions> = {}): Promise<{ out: Res[]; h: Harness }> {
  const h = startServer(opts);
  for (const [i, f] of frames.entries()) { h.send(f); await h.waitFor(i + 1); }
  await h.end();
  return { out: h.frames as Res[], h };
}
const newSession = (id = 2, params: Record<string, unknown> = {}): unknown =>
  req(id, 'session/new', { cwd: WS, mcpServers: [], ...params });

describe('ACP server — initialize', () => {
  it('negotiates version 1 and rejects a string version as invalid params', async () => {
    const { out } = await run([req(1, 'initialize', { protocolVersion: '1.0' }), req(2, 'initialize', { protocolVersion: 7 })]);
    expect(out[0]).toEqual({ jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'Invalid params' } });
    expect(out[1]!.result!['protocolVersion']).toBe(1);
  });
  it('rejects duplicate initialize and session methods before initialize', async () => {
    const { out } = await run([newSession(1), init, req(3, 'initialize', { protocolVersion: 1 })]);
    expect(out.map((r) => r.error?.code ?? 'ok')).toEqual([-32600, 'ok', -32600]);
  });
  it('unknown and unadvertised methods are method not found', async () => {
    const { out } = await run([init, req(2, 'session/list', {}), req(3, 'session/set_mode', {})]);
    expect(out.slice(1).map((r) => r.error)).toEqual([
      { code: -32601, message: 'Method not found' }, { code: -32601, message: 'Method not found' }]);
  });
});

describe('ACP server — session/new', () => {
  it('passes cwd, id and converted MCP config to buildAcpSession', async () => {
    const mcp = [{ name: 'fs', command: '/bin/fs', args: ['-x'], env: [{ name: 'K', value: 'v' }] }];
    const { out } = await run([init, newSession(2, { cwd: path.join(WS, 'sub'), mcpServers: mcp })]);
    expect(out[1]!.result).toEqual({ sessionId: FIXTURE_ID });
    expect(mBuild).toHaveBeenCalledWith(expect.objectContaining({
      cwd: path.join(WS, 'sub'), sessionId: FIXTURE_ID,
      mcpServers: { fs: { type: 'stdio', command: '/bin/fs', args: ['-x'], env: { K: 'v' } } },
    }));
  });
  it('D14: accepts an existing cwd outside the server launch directory, canonicalised', async () => {
    const elsewhere = mkdtempSync(path.join(os.tmpdir(), 'acp-elsewhere-'));
    try {
      // Precondition: outside the launch directory, including on another drive
      // (Windows CI: checkout on D:, temp on C:, where path.relative is absolute).
      expect(isContained(process.cwd(), realpathSync.native(elsewhere))).toBe(false);
      const { out } = await run([init, newSession(2, { cwd: elsewhere })]);
      expect(out[1]!.result).toEqual({ sessionId: FIXTURE_ID });
      expect(mBuild).toHaveBeenCalledWith(expect.objectContaining({ cwd: realpathSync.native(elsewhere) }));
    } finally { rmSync(elsewhere, { recursive: true, force: true }); }
  });
  it.each([
    ['cwd that is a file', { cwd: FILE_IN_WS }],
    ['missing cwd', { cwd: path.join(WS, 'nope') }],
    ['relative cwd', { cwd: 'sub' }],
    ['http mcp', { mcpServers: [{ type: 'http', name: 'h', url: 'https://x', headers: [] }] }],
    ['duplicate mcp name', { mcpServers: [{ name: 'a', command: '/a', args: [], env: [] }, { name: 'a', command: '/b', args: [], env: [] }] }],
    ['duplicate env name', { mcpServers: [{ name: 'a', command: '/a', args: [], env: [{ name: 'K', value: '1' }, { name: 'K', value: '2' }] }] }],
    ['relative mcp command', { mcpServers: [{ name: 'a', command: 'a', args: [], env: [] }] }],
    ['additional directories', { additionalDirectories: [WS] }],
    ['missing mcpServers', { mcpServers: undefined }],
  ])('rejects %s as invalid params without leaking details', async (_n, params) => {
    const { out } = await run([init, newSession(2, params)]);
    expect(out[1]!.error).toEqual({ code: -32602, message: 'Invalid params' });
    expect(mBuild).not.toHaveBeenCalled();
  });
  it('session construction failure is a generic internal error', async () => {
    mBuild.mockRejectedValueOnce(new Error('ANTHROPIC_API_KEY missing at /secret/path'));
    const { out, h } = await run([init, newSession()]);
    expect(out[1]!.error).toEqual({ code: -32603, message: 'Internal error' });
    expect(h.rawOutput()).not.toMatch(/secret|ANTHROPIC/);
    expect(h.logs.join('\n')).toMatch(/ANTHROPIC_API_KEY/);
  });
});

describe('ACP server — session/prompt', () => {
  it('rejects bad prompts: unknown session, image media, string prompt', async () => {
    const { out } = await run([init, newSession(),
      req(3, 'session/prompt', { sessionId: 'nope', prompt: [] }),
      req(4, 'session/prompt', { sessionId: FIXTURE_ID, prompt: [{ type: 'image', data: 'x', mimeType: 'image/png' }] }),
      req(5, 'session/prompt', { sessionId: FIXTURE_ID, prompt: 'hello' })]);
    // Match replies by request id, not arrival order. `session/new` checks the
    // directory on disk, so the unknown-session rejection for request 3 can
    // overtake its reply; JSON-RPC allows that. All five must still arrive.
    const codeFor = (id: number): number | undefined => out.find((r) => r.id === id)?.error?.code;
    expect(out).toHaveLength(5);
    expect(out.find((r) => r.id === 2)?.result).toEqual({ sessionId: FIXTURE_ID });
    expect([3, 4, 5].map(codeFor)).toEqual([-32002, -32602, -32602]);
  });
  it('normalizes content blocks in order joined by newlines', async () => {
    const { h } = await run([init, newSession(), req(3, 'session/prompt', { sessionId: FIXTURE_ID, prompt: [
      { type: 'text', text: 'a' }, { type: 'resource_link', name: 'n', uri: 'file:///x' },
      { type: 'resource', resource: { uri: 'file:///y', text: 'body' } },
      { type: 'resource', resource: { uri: 'file:///z', blob: 'AAAA' } }] })]);
    expect(h.frames[h.frames.length - 1]).toEqual({ jsonrpc: '2.0', id: 3, result: { stopReason: 'end_turn' } });
    const session = (await mBuild.mock.results[0]!.value) as { session: { sendMessageStream: ReturnType<typeof vi.fn> } };
    expect(session.session.sendMessageStream).toHaveBeenCalledWith('a\nn (file:///x)\nfile:///y\nbody\nfile:///z (binary resource omitted)');
  });
  it('a second prompt during an active turn is invalid request', async () => {
    script = async function* () { await waitInterrupt(); };
    const h = startServer();
    h.send(init); h.send(newSession());
    await h.waitFor(2);
    h.send(req(3, 'session/prompt', { sessionId: FIXTURE_ID, prompt: [] }));
    h.send(req(4, 'session/prompt', { sessionId: FIXTURE_ID, prompt: [] }));
    await h.waitFor(3);
    expect(h.frames[2]).toEqual({ jsonrpc: '2.0', id: 4, error: { code: -32600, message: 'Invalid request' } });
    await h.end();
    expect(h.frames[3]).toEqual({ jsonrpc: '2.0', id: 3, result: { stopReason: 'cancelled' } });
  });
  it('a provider error is a generic internal error, removes the dead session', async () => {
    script = async function* () { yield { type: 'error', error: new Error('sk-ant-secret 401') } as OutputEvent; };
    const { out, h } = await run([init, newSession(),
      req(3, 'session/prompt', { sessionId: FIXTURE_ID, prompt: [] }),
    ]);
    expect(out[2]).toEqual({ jsonrpc: '2.0', id: 3, error: { code: -32603, message: 'Internal error' } });
    expect(h.rawOutput()).not.toMatch(/sk-ant/);
    expect(mClose).toHaveBeenCalledTimes(1);
  });
  it('a dead session is not reused after an error', async () => {
    script = async function* () { yield { type: 'error', error: new Error('boom') } as OutputEvent; };
    const h = startServer();
    h.send(init); h.send(newSession());
    h.send(req(3, 'session/prompt', { sessionId: FIXTURE_ID, prompt: [] }));
    await h.waitFor(3);
    h.send(req(4, 'session/prompt', { sessionId: FIXTURE_ID, prompt: [] }));
    await h.waitFor(4);
    expect((h.frames[3] as Res).error?.code).toBe(-32002);
    await h.end();
  });
  it('maps finishTurn stop reasons', async () => {
    mFinish.mockImplementation(() => ({ updates: [], stopReason: 'max_tokens' }));
    const { out } = await run([init, newSession(), req(3, 'session/prompt', { sessionId: FIXTURE_ID, prompt: [] })]);
    expect(out[2]!.result).toEqual({ stopReason: 'max_tokens' });
  });
});

describe('ACP server — cancel and close', () => {
  it('cancel of an idle or unknown session, or malformed, sends nothing', async () => {
    const { out, h } = await run([init, newSession(), note('session/cancel', { sessionId: FIXTURE_ID }),
      note('session/cancel', { sessionId: 'nope' }), note('session/cancel', {})]);
    expect(out).toHaveLength(2);
    expect(h.logs.join('\n')).toMatch(/malformed session\/cancel/);
  });
  it('close during a turn resolves the prompt cancelled before replying {}', async () => {
    script = async function* () { await waitInterrupt(); };
    const h = startServer();
    h.send(init); h.send(newSession());
    await h.waitFor(2);
    h.send(req(3, 'session/prompt', { sessionId: FIXTURE_ID, prompt: [] }));
    await new Promise((r) => setTimeout(r, 10));
    h.send(req(4, 'session/close', { sessionId: FIXTURE_ID }));
    await h.waitFor(4);
    expect(h.frames.slice(2)).toEqual([
      { jsonrpc: '2.0', id: 3, result: { stopReason: 'cancelled' } }, { jsonrpc: '2.0', id: 4, result: {} }]);
    expect(mClose).toHaveBeenCalledTimes(1);
    await h.end();
  });
  it('EOF cancels active turns and releases sessions', async () => {
    script = async function* () { await waitInterrupt(); };
    const h = startServer();
    h.send(init); h.send(newSession());
    await h.waitFor(2);
    h.send(req(3, 'session/prompt', { sessionId: FIXTURE_ID, prompt: [] }));
    await new Promise((r) => setTimeout(r, 10));
    await h.end();
    expect(h.frames[h.frames.length - 1]).toEqual({ jsonrpc: '2.0', id: 3, result: { stopReason: 'cancelled' } });
    expect(mClose).toHaveBeenCalledTimes(1);
  });
});

describe('ACP server — shutdown bound (D17)', () => {
  let sigintBefore = 0;
  let sigtermBefore = 0;
  beforeEach(() => {
    sigintBefore = process.listenerCount('SIGINT');
    sigtermBefore = process.listenerCount('SIGTERM');
  });
  afterEach(() => {
    // Guard: remove any SIGINT/SIGTERM listeners installed by tests that threw before h.end().
    // Count down to the pre-test baseline; removeListener is a no-op if already removed.
    while (process.listenerCount('SIGINT') > sigintBefore) process.removeAllListeners('SIGINT');
    while (process.listenerCount('SIGTERM') > sigtermBefore) process.removeAllListeners('SIGTERM');
  });
  it('EOF closes sessions concurrently; a hung close is abandoned at the deadline', async () => {
    let n = 0;
    mBuild.mockImplementation(async () => ({ ...(fakeHandle() as object), tag: ++n }) as never);
    mLoad.mockImplementation(async () => ({ ...(fakeHandle() as object), tag: ++n }) as never);
    const closed: number[] = [];
    mClose.mockImplementation(async (handle) => {
      const tag = (handle as unknown as { tag?: number }).tag;
      if (tag === 1) await new Promise(() => { /* a close that never finishes */ });
      closed.push(tag ?? 0);
    });
    const h = startServer({ shutdownDeadlineMs: 50 });
    h.send(init); h.send(newSession(2));
    h.send(req(3, 'session/resume', { sessionId: 'other-session', cwd: WS }));
    await h.waitFor(3);
    const started = Date.now();
    await h.end();
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(closed).toEqual([2]);
    expect(mClose).toHaveBeenCalledTimes(2);
    expect(h.logs.join('\n')).toMatch(/session close still running after 50ms/);
  });
  it('exitAfterServer flushes output then exits with the process exit code', async () => {
    const output = new PassThrough();
    const exit = vi.fn();
    await exitAfterServer(output, exit);
    expect(exit).toHaveBeenCalledWith(0);
  });
  it('SIGINT while the for-await loop is idle (no active prompt) resolves h.end()', async () => {
    // The for-await loop blocks on readLines with no pending work after init.
    // Emitting SIGINT here exercises the signal path with the loop in its idle state.
    const h = startServer({ shutdownDeadlineMs: 200 });
    h.send(init);
    await h.waitFor(1);
    process.emit('SIGINT', 'SIGINT');
    // Await the server's done promise directly — NOT h.end(), which calls
    // input.end() and independently unblocks the for-await loop via EOF.
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('timed out waiting for server to shut down after idle SIGINT')), 1_000);
      h.done.then(() => { clearTimeout(t); resolve(); }, reject);
    });
    // The signal handler must have called input.destroy() to break the loop.
    // If onSignal's input.destroy() were removed, done would never resolve
    // (input is still open and the for-await loop would block forever).
    expect(h.input.destroyed).toBe(true);
    expect(h.logs.join('\n')).toMatch(/signal received/);
    // Clean up: end the input so the harness is fully torn down.
    h.input.end();
    expect(process.listenerCount('SIGINT')).toBe(sigintBefore);
  });
  it('SIGINT routes into the bounded teardown: sessions are released and handlers are removed', async () => {
    script = async function* () { await waitInterrupt(); };
    const h = startServer({ shutdownDeadlineMs: 200 });
    h.send(init); h.send(newSession());
    await h.waitFor(2);
    h.send(req(3, 'session/prompt', { sessionId: FIXTURE_ID, prompt: [] }));
    await new Promise((r) => setTimeout(r, 10));
    // Emit SIGINT — should trigger the same bounded teardown as EOF.
    process.emit('SIGINT', 'SIGINT');
    // runAcpServer should resolve (not hang) and close the session.
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('timed out waiting for server to shut down after SIGINT')), 1_000);
      h.end().then(() => { clearTimeout(t); resolve(); }, reject);
    });
    expect(mClose).toHaveBeenCalledTimes(1);
    expect(h.logs.join('\n')).toMatch(/signal received/);
    // Listener must be removed after teardown — restored to pre-test count.
    expect(process.listenerCount('SIGINT')).toBe(sigintBefore);
  });
  it('SIGTERM routes into the bounded teardown and removes its listener', async () => {
    const h = startServer({ shutdownDeadlineMs: 200 });
    h.send(init); h.send(newSession());
    await h.waitFor(2);
    process.emit('SIGTERM', 'SIGTERM');
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('timed out waiting for server to shut down after SIGTERM')), 1_000);
      h.end().then(() => { clearTimeout(t); resolve(); }, reject);
    });
    expect(mClose).toHaveBeenCalledTimes(1);
    // Listener must be removed after teardown — restored to pre-test count.
    expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore);
  });
});

describe('ACP server — load and resume', () => {
  it('unknown id is resource not found; failed replay releases the session', async () => {
    // The real load module's not-found signal (a class, no numeric code), not an invented coded error.
    mLoad.mockRejectedValueOnce(new sessionLoad.AcpNotFoundError('Unknown session'));
    mReplay.mockRejectedValueOnce(new Error('corrupt journal /x'));
    const params = { sessionId: FIXTURE_ID, cwd: WS, mcpServers: [] };
    const h = startServer();
    const steps = [init, req(2, 'session/load', params), req(3, 'session/load', params),
      req(4, 'session/prompt', { sessionId: FIXTURE_ID, prompt: [] })];
    for (const [i, f] of steps.entries()) { h.send(f); await h.waitFor(i + 1); }
    await h.end();
    const out = h.frames as Res[];
    expect(out.slice(1).map((r) => r.error?.code)).toEqual([-32002, -32603, -32002]);
    expect(h.rawOutput()).not.toMatch(/corrupt|journal/);
    expect(mClose).toHaveBeenCalledTimes(1);
  });
  it('load replays with the restored canonical cwd so relative tool locations resolve', async () => {
    await run([init, req(2, 'session/load', { sessionId: FIXTURE_ID, cwd: path.join(WS, 'sub'), mcpServers: [] })]);
    expect(mReplay).toHaveBeenCalledWith(FIXTURE_ID, expect.anything(), path.join(WS, 'sub'));
  });
  it('D15: resume of a live idle id succeeds on the same handle; resume omits replay and defaults mcpServers to []', async () => {
    const { out } = await seq([init, req(2, 'session/resume', { sessionId: FIXTURE_ID, cwd: WS }),
      req(3, 'session/resume', { sessionId: FIXTURE_ID, cwd: WS }),
      req(4, 'session/resume', { sessionId: FIXTURE_ID, cwd: WS, mcpServers: [] })]);
    expect(out.slice(1).map((r) => r.result)).toEqual([{}, {}, {}]);
    expect(mReplay).not.toHaveBeenCalled();
    expect(mLoad).toHaveBeenCalledTimes(1);
    expect(mLoad).toHaveBeenCalledWith({ sessionId: FIXTURE_ID, cwd: WS, mcpServers: [] }, expect.objectContaining({ mcpServers: {} }));
    expect(mClose).toHaveBeenCalledTimes(1);
  });
  it('D15: load of a live idle id (from session/new) replays again and keeps the live handle', async () => {
    const { out } = await seq([init, newSession(),
      req(3, 'session/load', { sessionId: FIXTURE_ID, cwd: WS, mcpServers: [] }),
      req(4, 'session/load', { sessionId: FIXTURE_ID, cwd: WS, mcpServers: [] }),
      req(5, 'session/prompt', { sessionId: FIXTURE_ID, prompt: [{ type: 'text', text: 'hi' }] })]);
    expect(out.slice(2)).toEqual([
      { jsonrpc: '2.0', id: 3, result: {} }, { jsonrpc: '2.0', id: 4, result: {} },
      { jsonrpc: '2.0', id: 5, result: { stopReason: 'end_turn' } }]);
    expect(mReplay).toHaveBeenCalledTimes(2);
    expect(mReplay).toHaveBeenCalledWith(FIXTURE_ID, expect.anything(), WS);
    expect(mLoad).not.toHaveBeenCalled();
    expect(mBuild).toHaveBeenCalledTimes(1);
  });
  it('D15: load or resume while a prompt is in flight is invalid request and does not disturb the turn', async () => {
    script = async function* () { await waitInterrupt(); };
    const h = startServer();
    h.send(init); h.send(newSession());
    await h.waitFor(2);
    h.send(req(3, 'session/prompt', { sessionId: FIXTURE_ID, prompt: [] }));
    await new Promise((r) => setTimeout(r, 10));
    h.send(req(4, 'session/load', { sessionId: FIXTURE_ID, cwd: WS, mcpServers: [] }));
    h.send(req(5, 'session/resume', { sessionId: FIXTURE_ID, cwd: WS }));
    await h.waitFor(4);
    expect(h.frames.slice(2)).toEqual([
      { jsonrpc: '2.0', id: 4, error: { code: -32600, message: 'Invalid request' } },
      { jsonrpc: '2.0', id: 5, error: { code: -32600, message: 'Invalid request' } }]);
    expect(interruptSpy).not.toHaveBeenCalled();
    expect(mReplay).not.toHaveBeenCalled();
    await h.end();
    expect(h.frames[h.frames.length - 1]).toEqual({ jsonrpc: '2.0', id: 3, result: { stopReason: 'cancelled' } });
  });
  it('D15: reopening a live session with another cwd or MCP list is invalid params, session kept', async () => {
    const mcp = [{ name: 'a', command: '/a', args: [], env: [] }];
    const { out } = await seq([init, newSession(),
      req(3, 'session/load', { sessionId: FIXTURE_ID, cwd: path.join(WS, 'sub'), mcpServers: [] }),
      req(4, 'session/resume', { sessionId: FIXTURE_ID, cwd: WS, mcpServers: mcp }),
      req(5, 'session/prompt', { sessionId: FIXTURE_ID, prompt: [] })]);
    expect(out.slice(2).map((r) => r.error?.code ?? r.result)).toEqual([-32602, -32602, { stopReason: 'end_turn' }]);
    expect(mReplay).not.toHaveBeenCalled();
    // Released once, by EOF only: the rejected reopen did not close it.
    expect(mClose).toHaveBeenCalledTimes(1);
  });
  it('D16: session errors carry data.sessionId; other errors carry no data', async () => {
    mLoad.mockRejectedValueOnce(new sessionLoad.AcpNotFoundError('Unknown session'));
    mLoad.mockRejectedValueOnce(new sessionLoad.AcpNotFoundError('Unknown session'));
    const { out } = await seq([init, newSession(),
      req(3, 'session/prompt', { sessionId: 'tck-never', prompt: [] }),
      req(4, 'session/load', { sessionId: 'gone-1', cwd: WS, mcpServers: [] }),
      req(5, 'session/resume', { sessionId: 'gone-2', cwd: WS }),
      req(6, 'session/close', { sessionId: FIXTURE_ID }),
      req(7, 'session/prompt', { sessionId: FIXTURE_ID, prompt: [] }),
      req(8, 'session/prompt', { sessionId: FIXTURE_ID, prompt: 'not an array' }),
      req(9, 'session/new', { cwd: 'relative', mcpServers: [] })]);
    const nf = (id: number, sessionId: string) =>
      ({ jsonrpc: '2.0', id, error: { code: -32002, message: 'Resource not found', data: { sessionId } } });
    expect(out.slice(2)).toEqual([nf(3, 'tck-never'), nf(4, 'gone-1'), nf(5, 'gone-2'),
      { jsonrpc: '2.0', id: 6, result: {} }, nf(7, FIXTURE_ID),
      { jsonrpc: '2.0', id: 8, error: { code: -32602, message: 'Invalid params' } },
      { jsonrpc: '2.0', id: 9, error: { code: -32602, message: 'Invalid params' } }]);
  });
});

describe('ACP server — session cap (issue #5190 item 1)', () => {
  it('session/new returns resource-exhausted (-32003) once the cap is hit', async () => {
    // randomUUID is mocked to a fixed ID, so each session/new overwrites the
    // map entry — sessions.size stays 1. Use cap=1 so the SECOND session/new hits it.
    vi.stubEnv('AFK_ACP_MAX_SESSIONS', '1');
    try {
      const { out } = await seq([init, newSession(2), newSession(3)]);
      expect(out[1]!.result).toBeDefined();
      expect(out[2]!.error?.code).toBe(-32003);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('after a session is closed a new session can be created under the cap', async () => {
    vi.stubEnv('AFK_ACP_MAX_SESSIONS', '1');
    try {
      const h = startServer();
      h.send(init); h.send(newSession(2));
      await h.waitFor(2);
      // Second session/new hits cap.
      h.send(newSession(3));
      await h.waitFor(3);
      expect((h.frames[2] as Res).error?.code).toBe(-32003);
      // Close the live session.
      h.send(req(4, 'session/close', { sessionId: FIXTURE_ID }));
      await h.waitFor(4);
      expect((h.frames[3] as Res).result).toEqual({});
      // Now a new session/new must succeed.
      h.send(newSession(5));
      await h.waitFor(5);
      expect((h.frames[4] as Res).result).toEqual({ sessionId: FIXTURE_ID });
      await h.end();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('ACP server — write queue cap (issue #5190 item 2)', () => {
  it('readMaxWriteQueue returns 64 when env is unset', () => {
    vi.stubEnv('AFK_ACP_MAX_WRITE_QUEUE', '');
    expect(readMaxWriteQueue()).toBe(64);
    vi.unstubAllEnvs();
  });

  it('readMaxWriteQueue returns 0 (unlimited) when set to 0', () => {
    vi.stubEnv('AFK_ACP_MAX_WRITE_QUEUE', '0');
    expect(readMaxWriteQueue()).toBe(0);
    vi.unstubAllEnvs();
  });

  it('readMaxWriteQueue falls back to 64 on a non-integer value', () => {
    vi.stubEnv('AFK_ACP_MAX_WRITE_QUEUE', 'banana');
    expect(readMaxWriteQueue()).toBe(64);
    vi.unstubAllEnvs();
  });

  it('server processes all requests correctly with a tight queue cap (maxWriteQueue=1)', async () => {
    // Backpressure kicks in after the first queued write; all requests must still complete.
    const { out } = await seq([init, newSession()], { maxWriteQueue: 1 });
    expect(out[0]!.result).toBeDefined();
    expect(out[1]!.result).toEqual({ sessionId: FIXTURE_ID });
  });

  it('server with maxWriteQueue=0 (unlimited) processes requests without blocking', async () => {
    const { out } = await seq([init, newSession()], { maxWriteQueue: 0 });
    expect(out[0]!.result).toBeDefined();
    expect(out[1]!.result).toEqual({ sessionId: FIXTURE_ID });
  });

  it('backpressure log fires once per stall, not once per frame', async () => {
    // With queueMax=2 and 10 rapid-fire requests, frames 3–10 arrive while the
    // queue is full. The fix clears backpressureActive only when a NEW frame
    // arrives and finds room — so the stall logs exactly once per episode.
    // With the OLD logic (clearing in onWriteSettled), stallLogs.length would
    // equal the number of frames that waited (8), not 1.
    const h = startServer({ maxWriteQueue: 2 });
    h.send(init);
    for (let i = 2; i <= 10; i++) h.send(newSession(i));
    await h.waitFor(10);
    await h.end();
    const stallLogs = h.logs.filter((l) => l.includes('applying backpressure'));
    const resumeLogs = h.logs.filter((l) => l.includes('write queue resumed'));
    // Exactly one stall log for the whole episode, and exactly one resume log.
    expect(stallLogs.length).toBe(1);
    expect(resumeLogs.length).toBe(1);
    expect(h.frames).toHaveLength(10);
  });
});

describe('ACP server — output error unblocks drain waiters (issue #5659 item a)', () => {
  it('wakeDrainWaiters is called on output error: stalled waiters unblock and server exits', async () => {
    // Strategy: use a custom output stream whose write() never drains, so
    // queueDepth stays at the cap and the second request parks in drainWaiters.
    // Destroying the output triggers onOutputError → wakeDrainWaiters, which
    // resolves the parked promise and lets the server exit cleanly.
    const input = new PassThrough();
    const { Writable } = await import('node:stream');
    // A Writable that accepts data but never calls the write callback, keeping
    // every write "in flight" so queueDepth never decrements via onWriteSettled.
    let writeCount = 0;
    const neverDrains = new Writable({
      write(_chunk, _enc, _cb) { writeCount++; /* intentionally never call _cb */ },
    });
    const logs: string[] = [];

    const done = runAcpServer({
      model: 'sonnet', maxTurns: 10, input, output: neverDrains, cancelGraceMs: 20,
      shutdownDeadlineMs: 200,
      log: (l) => { logs.push(l); },
      maxWriteQueue: 1,
    });

    // Send init — the response write is queued but never drained (queueDepth=1).
    input.write(JSON.stringify(req(1, 'initialize', { protocolVersion: 1 })) + '\n');

    // Poll until the write has been attempted (init response queued).
    await waitFor(() => { expect(writeCount).toBeGreaterThanOrEqual(1); });

    // Send a second request — queueDepth is at cap=1, so this parks in drainWaiters.
    input.write(JSON.stringify(newSession()) + '\n');

    // Poll until the second request has been received by the server (it will
    // block in waitForQueueCapacity, so we detect it via the backpressure log).
    await waitFor(() => {
      expect(logs.some((l) => l.includes('write queue full') || l.includes('backpressure'))).toBe(true);
    });

    // Destroy the output — onOutputError fires, calls wakeDrainWaiters, and
    // also destroys input so the for-await loop exits.
    neverDrains.destroy(new Error('EPIPE'));

    // The server must resolve. If wakeDrainWaiters did NOT fire, the parked
    // waiter in drainWaiters never resolves and waitFor times out.
    await waitFor(() => done);
  });
});

describe('ACP server — admission with MAX_SESSIONS=0 (issue #5659 item b)', () => {
  it('AFK_ACP_MAX_SESSIONS=0 disables the session cap: all session/new calls succeed', async () => {
    vi.stubEnv('AFK_ACP_MAX_SESSIONS', '0');
    try {
      // With max=0 (no limit) even N rapid session/new calls must all succeed;
      // none should receive -32003 Resource exhausted.
      const { out } = await seq([init, newSession(2), newSession(3), newSession(4)]);
      expect(out[0]!.result).toBeDefined();
      for (let i = 1; i <= 3; i++) {
        expect(out[i]!.result).toEqual({ sessionId: FIXTURE_ID });
        expect(out[i]!.error).toBeUndefined();
      }
      expect(out.map((r) => r.error?.code)).not.toContain(-32003);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('ACP server — transport safety', () => {
  it('parse error, invalid envelope and oversize lines use null ids; blank lines are skipped', async () => {
    const big = JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'initialize', params: { pad: 'x'.repeat(1_048_577) } });
    const h = startServer();
    h.sendRaw('\n  \nnot json\n');
    h.sendRaw(Buffer.from([0xff, 0xfe, 0x0a]));
    h.send({ jsonrpc: '2.0', id: 1 });
    h.send({ jsonrpc: '1.0', id: 2, method: 'initialize' });
    h.sendRaw(big + '\n');
    h.send(init);
    await h.end();
    expect(h.frames).toEqual([
      { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } },
      { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } },
      { jsonrpc: '2.0', id: 1, error: { code: -32600, message: 'Invalid request' } },
      { jsonrpc: '2.0', id: 2, error: { code: -32600, message: 'Invalid request' } },
      { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } },
      expect.objectContaining({ id: 1, result: expect.objectContaining({ protocolVersion: 1 }) }),
    ]);
  });
  it('stdout carries protocol frames only; unknown response ids are ignored and logged', async () => {
    const { h } = await run([init, { jsonrpc: '2.0', id: 'acp:42', result: {} }]);
    for (const line of h.rawOutput().trim().split('\n')) expect(JSON.parse(line)).toHaveProperty('jsonrpc', '2.0');
    expect(h.frames).toHaveLength(1);
    expect(h.logs.join('\n')).toMatch(/acp:42/);
  });
});
