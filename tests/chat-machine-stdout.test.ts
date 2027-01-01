/**
 * Real-process check of the `afk chat` stdout contract: the CLI is spawned
 * against a loopback model that makes it dispatch a subagent, and each stream
 * is captured separately. No network beyond 127.0.0.1, no credentials.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { rmSyncRetry } from '../src/__test-utils__/rm-sync-retry.js';
import { waitFor } from '../src/__test-utils__/wait-for.js';
import {
  startScriptedAnthropicServer, type ScriptedReply, type ScriptedServer,
} from './fixtures/scripted-anthropic-server.js';

const CLI = fileURLToPath(new URL('../src/cli/index.ts', import.meta.url));
const TSX = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
/** Transpiling the whole CLI takes seconds on a cold or slow runner. */
const PROCESS_TIMEOUT_MS = 90_000;

const LABEL = 'stdout-probe';
const CHILD_PROMPT = 'You are the scripted child.';

let home: string;
let server: ScriptedServer | undefined;
let child: ChildProcess | undefined;

beforeEach(() => { home = mkdtempSync(path.join(os.tmpdir(), 'afk-chat-stdout-')); });
afterEach(async () => {
  if (child !== undefined && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  child = undefined;
  await server?.close();
  server = undefined;
  rmSyncRetry(home);
});

/** Parent dispatches one subagent, then answers `afterTool`; the child answers `childReply`. */
function script(opts: { mode?: string; childReply: ScriptedReply; afterTool: ScriptedReply }) {
  return (lastMessage: string): ScriptedReply => {
    if (lastMessage.includes('tool_result')) return opts.afterTool;
    if (lastMessage.includes(CHILD_PROMPT)) return opts.childReply;
    return {
      tool: 'agent',
      input: { prompt: CHILD_PROMPT, id_prefix: LABEL, ...(opts.mode !== undefined ? { mode: opts.mode } : {}) },
    };
  };
}

interface Run {
  out: { stdout: string; stderr: string };
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

async function startChat(format: string, reply: (lastMessage: string) => ScriptedReply): Promise<Run> {
  server = await startScriptedAnthropicServer(reply);
  const proc = spawn(process.execPath, ['--import', TSX, CLI, 'chat', 'dispatch a subagent', '--model', 'haiku', '-f', format], {
    cwd: home,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      AFK_HOME: path.join(home, 'afk'),
      ANTHROPIC_API_KEY: 'sk-ant-dummy-offline',
      ANTHROPIC_BASE_URL: server.url,
      NO_UPDATE_NOTIFIER: '1',
    },
  });
  child = proc;
  const out = { stdout: '', stderr: '' };
  proc.stdout.setEncoding('utf8').on('data', (data: string) => { out.stdout += data; });
  proc.stderr.setEncoding('utf8').on('data', (data: string) => { out.stderr += data; });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    proc.once('error', reject);
    proc.once('close', (code, signal) => { resolve({ code, signal }); });
  });
  return { out, exited };
}

const foreground = script({ childReply: { text: 'child done' }, afterTool: { text: 'OK' } });

describe('afk chat stdout in a real process that dispatches a subagent', { timeout: PROCESS_TIMEOUT_MS }, () => {
  it('json: stdout is one JSON document and the completion line is on stderr', async () => {
    const { out, exited } = await startChat('json', foreground);
    expect(await exited, out.stderr).toEqual({ code: 0, signal: null });
    const result = JSON.parse(out.stdout) as Record<string, unknown>;
    expect(result).toMatchObject({ success: true, message: 'OK' });
    expect(out.stdout).toBe(JSON.stringify(result, null, 2) + '\n');
    expect(out.stderr).toContain(`✓ ${LABEL}`);
  });

  it('json: a background child cancelled at close does not print after the document', async () => {
    const { out, exited } = await startChat('json', script({
      mode: 'background', childReply: 'hang', afterTool: { text: 'OK' },
    }));
    expect(await exited, out.stderr).toEqual({ code: 0, signal: null });
    expect(JSON.parse(out.stdout)).toMatchObject({ success: true, message: 'OK' });
    expect(out.stderr).toContain(`⊘ ${LABEL}`);
  });

  it('json: a reader that closed the pipe does not fail the run or skip teardown', async () => {
    const { out, exited } = await startChat('json', () => ({ text: 'OK' }));
    child?.stdout?.destroy();
    expect(await exited, out.stderr).toEqual({ code: 0, signal: null });
    expect(out.stderr).toContain('Receipt: '); // printed after the session has closed
  });

  it('stream-json: every stdout line is a JSON object', async () => {
    const { out, exited } = await startChat('stream-json', foreground);
    expect(await exited, out.stderr).toEqual({ code: 0, signal: null });
    const events = out.stdout.trimEnd().split('\n').map((line) => JSON.parse(line) as { type: string });
    expect(events.at(-1)?.type).toBe('done');
    expect(out.stderr).toContain(`✓ ${LABEL}`);
  });

  it('json: a run terminated after a subagent finished leaves stdout empty', async () => {
    const { out, exited } = await startChat('json', script({ childReply: { text: 'child done' }, afterTool: 'hang' }));
    await waitFor(() => { expect(out.stderr).toContain(`✓ ${LABEL}`); }, { timeout: PROCESS_TIMEOUT_MS / 2 });
    child?.kill('SIGTERM');
    // Windows has no signal delivery: kill() ends the process outright.
    expect(await exited).toEqual(process.platform === 'win32'
      ? { code: null, signal: 'SIGTERM' }
      : { code: 143, signal: null });
    expect(out.stdout).toBe('');
  });

  it('text: the completion line stays on stdout, before the answer', async () => {
    const { out, exited } = await startChat('text', foreground);
    expect(await exited, out.stderr).toEqual({ code: 0, signal: null });
    expect(out.stdout).toMatch(new RegExp(`^ {2}✓ ${LABEL}[^\\n]*\\n\\n🤖 Claude:\\n`));
    expect(out.stderr).not.toContain(LABEL);
  });
});
