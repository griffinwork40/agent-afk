import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { expect, it, vi } from 'vitest';
import { cliAdapterSchemas, cliAdapterToolNames } from '../agent/tools/cli-adapter-surface.js';
import { executeCliTool } from '../agent/tools/cli-adapter/executor.js';
import { gogDriver } from '../agent/tools/cli-adapter/drivers/gog.js';
import { GMAIL_MANIFEST } from '../agent/tools/cli-adapter/manifests/gmail.js';
import { registerGmailCommand } from '../cli/commands/gmail.js';
import { readGmailPolicy, type GmailPolicy } from './policy.js';

const { gog, settings } = vi.hoisted(() => ({ gog: vi.fn(), settings: {} as Record<string, string> }));
let config: string;
vi.mock('../config/env.js', () => ({ env: settings }));
vi.mock('node:fs/promises', async original => ({ ...await original<typeof import('node:fs/promises')>(), access: vi.fn() }));
vi.mock('../paths.js', () => ({
  getGogBinPath: () => '/mock/gog',
  getGmailPolicyPath: () => join(config, 'gmail-policy.json'),
  getEnvConfigPath: () => join(config, 'afk.env'),
}));
vi.mock('../cli/auth-wizard.js', () => import('../utils/envFile.js'));
vi.mock('./install.js', () => ({ installGog: vi.fn() }));
vi.mock('../agent/tools/handlers/bash-env-scrub.js', () => ({ scrubBashEnv: () => ({}) }));
vi.mock('node:child_process', () => ({
  execFile: Object.assign(() => { throw new Error('Unexpected subprocess'); }, {
    [Symbol.for('nodejs.util.promisify.custom')]: gog,
  }),
  spawnSync: () => { throw new Error('Unexpected terminal auth'); },
}));

const reader = { email: 'reader@example.org', alias: 'home', access: 'read-only' } as const;
const sender = { email: 'sender@example.org', alias: 'work', access: 'read-send' } as const;

function simulateGog(bin: string, args: string[]) {
  if (bin !== '/mock/gog') throw new Error('Unexpected binary');
  const json = (data: unknown) => ({ stdout: JSON.stringify(data), stderr: '' });
  if (args[0] === '--version') return { stdout: 'v0.49.0', stderr: '' };
  if (args[0] === 'auth' && args[1] === 'credentials') return json({ clients: [{ client: 'default', path: 'mock' }] });
  if (args[0] === 'auth' && args[1] === 'list') {
    return json({ accounts: [reader, sender].map(({ email }) => ({ email, scopes: ['https://mail.google.com/'] })) });
  }
  if (args.includes('sendas')) return json([{ sendAsEmail: args[1], isPrimary: true }]);
  if (args.includes('in:anywhere')) return json([]);
  if (args.includes('messages')) return json([{ id: 'abcd' }]);
  if (args.includes('send')) return json({ messageId: 'ef01' });
  throw new Error('Unexpected gog command');
}

async function gmail(...args: string[]) {
  const program = new Command().exitOverride();
  registerGmailCommand(program);
  const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const exitCode = process.exitCode;
  try {
    await program.parseAsync(['node', 'afk', 'gmail', ...args]);
    expect(stdout).toHaveBeenCalledTimes(1);
    return JSON.parse(String(stdout.mock.calls[0]?.[0]));
  } finally {
    stdout.mockRestore();
    process.exitCode = exitCode;
  }
}

async function configure(policy: GmailPolicy, ...flags: string[]) {
  expect(await gmail('configure', JSON.stringify(policy), ...flags)).toMatchObject({ ok: true });
  expect(readGmailPolicy()).toEqual(policy);
}

function run(name: string, input: Record<string, string>) {
  const entry = GMAIL_MANIFEST.entries.find(tool => tool.name === name)!;
  return executeCliTool(gogDriver, entry, input, new AbortController().signal);
}

it('applies CLI selections to discovery, schemas and direct execution through disconnect', async () => {
  config = mkdtempSync(join(tmpdir(), 'afk-gmail-'));
  gog.mockImplementation(async (bin, args) => simulateGog(bin, args));
  try {
    expect(cliAdapterToolNames()).toEqual([]);
    await configure({ accounts: [reader], defaultAccount: reader.email });
    expect(cliAdapterToolNames()).toEqual(['gmail_search', 'gmail_read']);
    expect(cliAdapterSchemas().find(tool => tool.name === 'gmail_search')?.input_schema).toMatchObject({
      required: ['query'], properties: { account: { type: 'string' } },
    });
    const search = await run('gmail_search', { query: 'is:unread' });
    expect(JSON.parse(search.content).results).toEqual([{ id: 'abcd', account: reader.email }]);
    expect(gog.mock.lastCall?.[1]).toEqual(expect.arrayContaining(['--readonly', '--gmail-no-send', '--account', reader.email]));

    await configure({ accounts: [reader, sender], defaultAccount: reader.email }, '--allow-send');
    // Emulate the next CLI process loading only the newly written test setting.
    const saved = readFileSync(join(config, 'afk.env'), 'utf8').trim();
    expect(saved).toBe('AFK_GMAIL_ALLOW_SEND=1');
    settings.AFK_GMAIL_ALLOW_SEND = saved.slice(saved.indexOf('=') + 1);
    expect(await gmail('check')).toMatchObject({
      enabled: true, sendEnabled: true, accounts: [
        { email: reader.email, effectiveAccess: 'read-only' },
        { email: sender.email, effectiveAccess: 'read-send' },
      ],
    });
    expect(cliAdapterToolNames()).toContain('gmail_send');
    const message = { to: 'test@example.org', subject: 'Test', body: 'Hello' };
    gog.mockClear();
    expect(await run('gmail_send', { ...message, account: 'home' })).toMatchObject({
      isError: true, content: expect.stringMatching(/read-only/),
    });
    expect(gog).not.toHaveBeenCalled();
    expect((await run('gmail_send', { ...message, account: 'work' })).isError).toBeFalsy();
    expect(gog.mock.lastCall?.[1]).toEqual(expect.arrayContaining(['send', '--account', sender.email]));

    gog.mockClear();
    settings.AFK_GOG_BIN = '/mock/gog'; // Empty policy must override legacy activation.
    await configure({ accounts: [] });
    expect(cliAdapterToolNames()).toEqual([]);
    expect(cliAdapterSchemas()).toEqual([]);
    expect((await run('gmail_search', { query: 'is:unread', account: reader.email })).isError).toBe(true);
    expect((await run('gmail_send', { ...message, account: sender.email })).isError).toBe(true);
    expect(gog).not.toHaveBeenCalled();
  } finally {
    delete settings.AFK_GOG_BIN;
    delete settings.AFK_GMAIL_ALLOW_SEND;
    gog.mockReset();
    rmSync(config, { recursive: true, force: true });
  }
});
