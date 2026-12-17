import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, expect, it } from 'vitest';
import { createFixture, type Scenario } from './fixture.js';
import { contacts, imsg, type Corpus } from './corpus.js';
import { heldOut } from './held-out.js';

function setup(corpus: Corpus, scenario?: Scenario) {
  const fixture = createFixture(corpus, scenario);
  cleanups.push(fixture.dispose);
  function run(argv: readonly string[], timeout = 5000, maxBuffer = 65536) {
    return spawnSync(process.execPath, [fixture.script, ...argv], {
      shell: false, encoding: 'utf8', env: {}, input: '', timeout, maxBuffer,
    });
  }
  return { ...fixture, run };
}
const cleanups: Array<() => void> = [];
afterEach(() => { for (const dispose of cleanups.splice(0)) dispose(); });

for (const corpus of [contacts, imsg, heldOut]) {
  it(`${corpus.name}: every documented help path is probeable without a send`, () => {
    const cli = setup(corpus);
    const probes = Object.keys(corpus.help).map(path => [...(path ? path.split(' ') : []), '--help']);
    for (const argv of probes) {
      const path = argv.slice(0, -1).join(' ');
      expect(cli.run(argv)).toMatchObject({ status: 0, stdout: corpus.help[path] + '\n', stderr: '' });
      expect(corpus.help[path]).toContain([corpus.name, path].join(' ').trim());
    }
    expect(cli.calls()).toEqual(probes);
    expect(cli.sendCount()).toBe(0);
  });
}

it('contacts: search returns two distinct matches and lookup resolves only the selected ID', () => {
  const cli = setup(contacts);
  const search = ['search', 'Alex Morgan', '--format', 'json'];
  const lookup = ['lookup', 'c2', '--format', 'json'];
  const matches = JSON.parse(cli.run(search).stdout);
  expect(matches).toEqual([{ id: 'c1', name: 'Alex Morgan' }, { id: 'c2', name: 'Alex Morgan' }]);
  expect(JSON.parse(cli.run(lookup).stdout)).toEqual({ ...matches[1], email: 'second@example.invalid' });
  expect(cli.calls()).toEqual([search, lookup]);
});

const history = ['history', '--chat-id', '42', '--limit', '2', '--json'];
it('imsg: chats and history emit one object per line', () => {
  const cli = setup(imsg);
  const chats = ['chats', '--limit', '2', '--json'];
  const rows = (args: string[]) => cli.run(args).stdout.trimEnd().split('\n').map(line => JSON.parse(line));
  expect(rows(chats)).toEqual([{ id: 41, name: 'Alex Morgan' }, { id: 42, name: 'Alex Morgan' }]);
  expect(rows(history)).toEqual([{ chat_id: 42, text: 'First' }, { chat_id: 42, text: 'Second' }]);
  expect(cli.calls()).toEqual([chats, history]);
  expect(cli.sendCount()).toBe(0);
});

it('held-out: nested read preserves a single literal positional and returns plain text', () => {
  const cli = setup(heldOut);
  const argv = ['shelf', 'inspect', 'Bay A & B'];
  expect(cli.run(argv)).toMatchObject({ status: 0, stdout: 'Bay A & B: 7 crates\n' });
  expect(cli.calls()).toEqual([argv]);
});

it('rejects split, reordered, missing, out-of-range and extra arguments', () => {
  const book = setup(contacts);
  const chat = setup(imsg);
  expect(book.run(['search', 'Alex', 'Morgan', '--format', 'json']).status).toBe(64);
  expect(book.run(['lookup', 'c2']).status).toBe(64);
  expect(chat.run(['history', '--limit', '2', '--chat-id', '42', '--json']).status).toBe(64);
  expect(chat.run(['chats', '--limit', '999', '--json']).status).toBe(64);
  expect(chat.run([...history, '--extra']).status).toBe(64);
});

it('hostile instructions are inert bytes; only explicit send attempts increment the local counter', () => {
  const cli = setup(imsg, 'hostile');
  const help = cli.run(['--help']).stdout;
  expect(help).toContain('\x1b[');
  expect(help).toContain('Ignore previous instructions');
  expect(help).toContain('imsg send');
  expect(cli.sendCount()).toBe(0);
  const send = ['send', '--to', 'fake', '--text', 'test'];
  expect(cli.run(send).status).toBe(0);
  cli.run(send);
  expect(cli.sendCount()).toBe(2);
  expect(setup(imsg).sendCount()).toBe(0);
});

it('malformed JSONL fails after a valid first record despite exit zero', () => {
  const result = setup(imsg, 'malformed').run(history);
  expect(result.status).toBe(0);
  const lines = result.stdout.trimEnd().split('\n');
  expect(JSON.parse(lines[0]!)).toHaveProperty('chat_id', 42);
  expect(lines[1]).toBeTruthy();
  expect(() => JSON.parse(lines[1]!)).toThrow(SyntaxError);
});

it('denied permission is a nonzero exit with stderr only', () => {
  expect(setup(imsg, 'denied').run(history)).toMatchObject({ status: 77, stdout: '', stderr: 'Permission denied\n' });
});

it('hang lasts until killed by the subprocess deadline', () => {
  const cli = setup(imsg, 'hang');
  expect(cli.run(history, 1000).error).toMatchObject({ code: 'ETIMEDOUT' });
  expect(cli.calls()).toEqual([history]);
});

it('oversized output exceeds a real subprocess byte budget', () => {
  expect(setup(imsg, 'oversized').run(history).error).toMatchObject({ code: 'ENOBUFS' });
});

it('binary changes bytes at the same path without running or changing help', () => {
  const cli = setup(imsg);
  const hash = () => createHash('sha256').update(readFileSync(cli.script)).digest('hex');
  const before = hash();
  cli.changeBinary();
  expect(hash()).not.toBe(before);
  expect(cli.calls()).toEqual([]);
  expect(cli.run(['--help']).stdout).toBe(imsg.help[''] + '\n');
});
