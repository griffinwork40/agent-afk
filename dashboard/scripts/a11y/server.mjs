// A real `afk web` server on loopback, with a scripted model and a disposable
// home. No account, key or outside network is used: the only model endpoint the
// server is given is the stub below.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const TOKEN = 'a11y-token';
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

const ANSWER = [
  'Here is the **overview** you asked for.', '', '## Architecture', '', '1. **Sessions** own the turn loop.',
  '2. **Providers** stream model output.', '', '| Layer | Path |', '|---|---|', '| Harness | `src/agent` |', '',
  '```ts', '// A comment that explains why the retry is bounded', 'export const limit = 3;', '```', '',
  '> This answer came from the local stub.', '', 'See [the docs](https://example.com/docs).',
].join('\n');

/** First word of the newest prompt picks the behaviour. */
const TOOLS = {
  CONFIRM: ['ask_question', { question: 'Deploy the synthetic build?', type: 'confirm', context: 'This publishes version 2.4.0 to staging. Nothing is sent to customers, and it can be rolled back from the releases page.' }],
  CHOICE: ['ask_question', { question: 'Which lane should the release take?', type: 'choice', choices: ['Fast lane', 'Slow lane', 'Pit stop'], allow_custom: true }],
  NUMBER: ['ask_question', { question: 'How many laps?', type: 'number', min: 1, max: 10 }],
  TOOL: ['bash', { command: 'printf "alpha\\nbeta\\n"' }],
  FAILTOOL: ['bash', { command: 'echo boom >&2; exit 3' }],
};

function behaviour(body) {
  const parts = (m) => (typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content);
  const users = (body.messages ?? []).filter((m) => m.role === 'user').map(parts);
  const answered = users.at(-1)?.some((p) => p.type === 'tool_result') ?? false;
  const prompt = users.filter((p) => !p.some((x) => x.type === 'tool_result')).at(-1) ?? [];
  const key = /\bQA:(\w+)/.exec(prompt.map((p) => p.text ?? '').join('\n'))?.[1];
  return { key, answered };
}

async function startStub() {
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const json = (status, value) => { res.writeHead(status, { 'content-type': 'application/json', 'x-should-retry': 'false' }); res.end(JSON.stringify(value)); };
    if (!req.url.includes('/v1/messages')) return json(200, { data: [] });
    if (req.url.includes('count_tokens')) return json(200, { input_tokens: 1200 });
    const body = JSON.parse(raw || '{}');
    const { key, answered } = behaviour(body);
    if (key === 'FAIL') return json(400, { type: 'error', error: { type: 'invalid_request_error', message: 'the stub rejected this request' } });
    const tool = answered ? undefined : TOOLS[key];
    const text = tool ? 'Let me check.' : answered ? 'Thanks. Answer received.' : key === 'SLOW' ? 'Working on it. '.repeat(1000) : ANSWER;
    const block = tool && { type: 'tool_use', id: `toolu_${Date.now()}`, name: tool[0], input: tool[1] };
    const stop = tool ? 'tool_use' : 'end_turn';
    const message = { id: `msg_${Date.now()}`, type: 'message', role: 'assistant', model: body.model, usage: { input_tokens: 1200, output_tokens: 180 } };
    if (!body.stream) return json(200, { ...message, content: [{ type: 'text', text }, ...(block ? [block] : [])], stop_reason: stop });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    let gone = false;
    res.on('close', () => { gone = true; });
    const emit = (type, data) => { if (!gone) res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`); };
    emit('message_start', { message: { ...message, content: [], stop_reason: null } });
    emit('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    for (let i = 0; i < text.length && !gone; i += 24) {
      emit('content_block_delta', { index: 0, delta: { type: 'text_delta', text: text.slice(i, i + 24) } });
      await sleep(key === 'SLOW' ? 60 : 4);
    }
    emit('content_block_stop', { index: 0 });
    if (block) {
      emit('content_block_start', { index: 1, content_block: { ...block, input: {} } });
      emit('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } });
      emit('content_block_stop', { index: 1 });
    }
    emit('message_delta', { delta: { stop_reason: stop }, usage: message.usage });
    emit('message_stop', {});
    res.end();
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections(); server.close(); } };
}

/** One of everything the other views can show. */
function seed(home) {
  const now = Date.now();
  const write = (path, value) => {
    const file = join(home, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  };
  const schedule = (id, name, enabled) => ({ id, name, command: '/synthetic --auto', cron: '0 2 * * *', trigger: 'cron', enabled, notifyOn: 'failure', createdAt: new Date(now).toISOString() });
  write('config/schedules.json', [schedule('nightly', 'Nightly triage', true), schedule('weekly', 'Weekly reflection', false)]);
  const job = (id, label, status, extra = {}) => write(`state/bg/${id}/meta.json`, { jobId: id, subagentId: `sub-${id}`, label, promptHash: 'a'.repeat(64), model: 'claude-sonnet-4-6', startedAt: now - 9e5, status, schemaVersion: 1, ...extra });
  job('bg-run', 'Trace the slow query', 'running', { ownerPid: process.pid });
  job('bg-done', 'Summarise the changelog', 'completed', { endedAt: now - 8e5 });
  job('bg-fail', 'Draft the migration plan', 'failed', { endedAt: now - 8e5, stopReason: 'provider_error: stub' });
  const handoff = (taskId, question) => write(`state/handoffs/${taskId}.json`, { taskId, sessionId: 'synthetic', question, requestType: 'ask_question', createdAt: new Date(now - 3e5).toISOString(), status: 'pending', originalCommand: 'synthetic' });
  handoff('q-1-aaaa', { message: 'Publish the synthetic report?', type: 'confirm' });
  handoff('q-2-bbbb', { message: 'What should the title say?', type: 'text' });
  write('state/memory/HOT.md', `# Synthetic memory\n${Array.from({ length: 40 }, (_, i) => `- Preference ${i + 1}: cite the file and line.`).join('\n')}\n`);
}

export async function startApp() {
  const stub = await startStub();
  const root = mkdtempSync(join(tmpdir(), 'afk-web-a11y-'));
  for (const dir of ['home', 'afk/config', 'work']) mkdirSync(join(root, dir), { recursive: true });
  seed(join(root, 'afk'));
  const tiers = Object.fromEntries(['LARGE', 'MEDIUM', 'SMALL', 'LOCAL'].flatMap((tier) => [
    [`AFK_MODEL_${tier}_BASE_URL`, stub.url], [`AFK_MODEL_${tier}_API_KEY`, 'stub']]));
  const port = 4600 + Math.floor(Math.random() * 300);
  const child = spawn(process.execPath, [join(REPO, 'dist/cli/index.js'), 'web', '--port', String(port), '--no-open', '--token', TOKEN], {
    cwd: join(root, 'work'),
    // A fresh environment: nothing of the developer's keys or settings leaks in.
    env: { PATH: process.env.PATH, LANG: 'en_US.UTF-8', HOME: join(root, 'home'), USERPROFILE: join(root, 'home'), AFK_HOME: join(root, 'afk'), ANTHROPIC_API_KEY: 'sk-ant-api03-stub', ANTHROPIC_BASE_URL: stub.url, ...tiers },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (d) => { log += d; });
  const origin = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) {
    const up = await fetch(`${origin}/?token=${TOKEN}`).then((r) => r.ok, () => false);
    if (up) break;
    if (i > 100 || child.exitCode !== null) throw new Error(`afk web did not start:\n${log}`);
    await sleep(200);
  }
  return {
    url: (session) => `${origin}/?token=${TOKEN}${session ? `&session=${session}` : ''}`,
    log: () => log,
    async close() {
      const exited = new Promise((done) => child.once('exit', done));
      child.kill('SIGTERM');
      await Promise.race([exited, sleep(5000).then(() => child.kill('SIGKILL'))]);
      stub.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
