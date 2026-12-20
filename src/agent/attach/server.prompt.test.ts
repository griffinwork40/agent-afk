import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AttachServer, type AttachServerHost } from './server.js';
import { AttachClient, AttachRejectedError } from './client.js';
import { TestAttachClient } from './server.test-helpers.js';
import type { AttachPrompt } from './protocol.js';
import type { ElicitationResult } from '../types/sdk-types.js';

let dir: string;
let server: AttachServer | undefined;
const closers: (() => void)[] = [];

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'afk-attp-')); });
afterEach(async () => {
  for (const c of closers.splice(0)) c();
  await server?.stop('test-end');
  server = undefined;
  fs.rmSync(dir, { recursive: true, force: true });
});

const PROMPT: AttachPrompt = { id: 'rp_1', createdAt: '2026-01-01T00:00:00.000Z', request: { serverName: 'agent', origin: 'agent', type: 'confirm', message: 'install?' } };

function host(): AttachServerHost & { prompt: AttachPrompt | undefined; answers: { id: string; r: ElicitationResult }[] } {
  const h = {
    prompt: undefined as AttachPrompt | undefined,
    answers: [] as { id: string; r: ElicitationResult }[],
    getState: () => ({ turnState: 'idle' as const, queued: [] }),
    send: () => ({ queued: false }),
    interrupt: () => undefined,
    getPrompt: () => h.prompt,
    answer(id: string, r: ElicitationResult): { ok: true } | { error: string } {
      if (h.prompt?.id !== id) return { error: 'unknown_prompt' };
      h.answers.push({ id, r });
      h.prompt = undefined;
      return { ok: true };
    },
  };
  return h;
}

async function start(h: AttachServerHost): Promise<AttachServer> {
  const socketPath = process.platform === 'win32' ? `\\\\.\\pipe\\afk-attp-${path.basename(dir)}` : path.join(dir, 's.sock');
  server = new AttachServer({ socketPath, sessionId: 'sess', host: h });
  expect(await server.start()).toBe(true);
  return server;
}

describe('attach prompt relay protocol', () => {
  it('welcome carries the pending prompt; prompt / prompt_end are broadcast', async () => {
    const h = host();
    h.prompt = PROMPT;
    const srv = await start(h);
    const c = await TestAttachClient.connect(srv.socketPath, srv.token);
    closers.push(() => c.close());
    expect((await c.next('welcome')).prompt).toEqual(PROMPT);
    srv.broadcastPromptEnd('rp_1', 'terminal');
    expect(await c.next('prompt_end')).toEqual({ t: 'prompt_end', id: 'rp_1', by: 'terminal' });
    const p2 = { ...PROMPT, id: 'rp_2' };
    srv.broadcastPrompt(p2);
    expect(await c.next('prompt')).toEqual({ t: 'prompt', prompt: p2 });
  });

  it('welcome omits prompt when none is pending', async () => {
    const srv = await start(host());
    const c = await TestAttachClient.connect(srv.socketPath, srv.token);
    closers.push(() => c.close());
    expect('prompt' in (await c.next('welcome'))).toBe(false);
  });

  it('answer: first wins, stale/unknown and malformed answers are refused', async () => {
    const h = host();
    h.prompt = PROMPT;
    const srv = await start(h);
    const c = await TestAttachClient.connect(srv.socketPath, srv.token);
    closers.push(() => c.close());
    await c.next('welcome');
    c.send({ t: 'answer', id: 'a1', promptId: 'rp_1', response: { action: 'accept', content: { value: true } } });
    expect(await c.next('ack')).toEqual({ t: 'ack', id: 'a1', ok: true });
    c.send({ t: 'answer', id: 'a2', promptId: 'rp_1', response: { action: 'accept', content: { value: false } } });
    expect(await c.next('ack')).toEqual({ t: 'ack', id: 'a2', ok: false, error: 'unknown_prompt' });
    c.send({ t: 'answer', id: 'a3', promptId: 'rp_1', response: { action: 'yes' } as unknown as ElicitationResult });
    expect(await c.next('ack')).toMatchObject({ id: 'a3', ok: false, error: 'bad answer' });
    expect(h.answers).toEqual([{ id: 'rp_1', r: { action: 'accept', content: { value: true } } }]);
  });

  it('AttachClient: onPrompt / onPromptEnd handlers and answer() rejection on a stale id', async () => {
    const h = host();
    const srv = await start(h);
    const seen: string[] = [];
    let ended!: () => void;
    const endedP = new Promise<void>((r) => { ended = r; });
    let prompted!: () => void;
    const promptedP = new Promise<void>((r) => { prompted = r; });
    const client = new AttachClient({ socketPath: srv.socketPath, token: srv.token, handlers: {
      onPrompt: (p) => { seen.push(`prompt:${p.id}`); prompted(); },
      onPromptEnd: (id, by) => { seen.push(`end:${id}:${by}`); ended(); },
    } });
    closers.push(() => client.close());
    await client.connect();
    h.prompt = PROMPT;
    srv.broadcastPrompt(PROMPT);
    await promptedP;
    await client.answer('rp_1', { action: 'accept', content: { value: true } });
    await expect(client.answer('rp_1', { action: 'decline' })).rejects.toBeInstanceOf(AttachRejectedError);
    srv.broadcastPromptEnd('rp_1', 'remote');
    await endedP;
    expect(seen).toEqual(['prompt:rp_1', 'end:rp_1:remote']);
  });
});
