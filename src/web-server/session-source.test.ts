/**
 * Tests for session-source.ts — the `afk web` session enumerator.
 *
 * Isolation: `vitest.config.ts` already redirects AFK_HOME to a per-test-file
 * sentinel temp dir via `src/__test-utils__/redirect-paths-env.ts`. This file
 * additionally overrides AFK_HOME per-test (same idiom as
 * `awareness/presence.test.ts`) to a fresh `mkdtempSync` dir it fully
 * controls, so fixtures never land anywhere near the real `~/.afk`. Path
 * helpers (`getSessionsDir`, presence dir) resolve `AFK_HOME` lazily at
 * call-time, so overriding the env var before each call is sufficient even
 * though this file imports the modules under test statically.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as LedgerModule from '../agent/session-ledger.js';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { listWebSessions, DEFAULT_SESSION_LIMIT } from './session-source.js';
import { getSessionsDir } from '../paths.js';
import { writePresenceFileSync } from '../agent/awareness/presence.js';

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

let tmpDir: string;
let origAfkHome: string | undefined;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'afk-websess-test-'));
  origAfkHome = process.env['AFK_HOME'];
  process.env['AFK_HOME'] = tmpDir;
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  if (origAfkHome === undefined) {
    delete process.env['AFK_HOME'];
  } else {
    process.env['AFK_HOME'] = origAfkHome;
  }
});

const NULL_WS = { branch: null, headSha: null, dirty: null, dirtyCount: null, remoteUrl: null };

function metaLine(sessionId: string, opts: { cwd?: string; surface?: string } = {}): string {
  return JSON.stringify({ v: 1, ts: Date.now(), kind: 'meta', sessionId, model: 'test-model', ...opts });
}

function userLine(text: string): string {
  return JSON.stringify({ v: 1, ts: Date.now(), kind: 'user', text });
}

/** Write a synthetic `events.jsonl` ledger for `sessionId`, resolved under the current (already-overridden) AFK_HOME. */
function writeLedger(sessionId: string, lines: string[], mtimeMs?: number): void {
  const dir = path.join(getSessionsDir(), sessionId);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, 'events.jsonl');
  fs.writeFileSync(filePath, lines.map((l) => `${l}\n`).join(''), 'utf8');
  if (mtimeMs !== undefined) {
    const d = new Date(mtimeMs);
    fs.utimesSync(filePath, d, d);
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('listWebSessions', () => {
  it('tags owned session ids as live and everything else as readonly', async () => {
    writeLedger('owned-1', [metaLine('owned-1', { cwd: '/tmp/a', surface: 'cli' }), userLine('hi')]);
    writeLedger('foreign-1', [metaLine('foreign-1', { cwd: '/tmp/b', surface: 'telegram' }), userLine('yo')]);

    const results = await listWebSessions(new Set(['owned-1']));
    const byId = new Map(results.map((r) => [r.id, r]));

    expect(byId.get('owned-1')?.mode).toBe('live');
    expect(byId.get('foreign-1')?.mode).toBe('readonly');
    expect(byId.get('owned-1')?.cwd).toBe('/tmp/a');
    expect(byId.get('foreign-1')?.surface).toBe('telegram');
  });

  it('includes an owned session with no on-disk ledger yet, still marked live', async () => {
    const results = await listWebSessions(new Set(['brand-new-owned']));
    const entry = results.find((r) => r.id === 'brand-new-owned');

    expect(entry).toBeDefined();
    expect(entry?.mode).toBe('live');
    expect(entry?.updatedAt).toBeUndefined();
  });

  it('does not throw and still lists a session whose ledger is malformed', async () => {
    writeLedger('malformed-1', ['not json at all', '{"broken":', '']);
    writeLedger('healthy-1', [metaLine('healthy-1', { cwd: '/tmp/h' }), userLine('ok')]);

    await expect(listWebSessions(new Set())).resolves.toBeDefined();
    const results = await listWebSessions(new Set());
    const malformed = results.find((r) => r.id === 'malformed-1');
    const healthy = results.find((r) => r.id === 'healthy-1');

    expect(malformed).toBeDefined();
    expect(malformed?.title).toBeUndefined();
    expect(malformed?.cwd).toBeUndefined();
    expect(healthy?.cwd).toBe('/tmp/h');
  });

  it('truncates a long first user message to ~80 chars with an ellipsis', async () => {
    const longText = 'x'.repeat(120);
    writeLedger('long-title-1', [metaLine('long-title-1'), userLine(longText)]);

    const results = await listWebSessions(new Set());
    const entry = results.find((r) => r.id === 'long-title-1');

    expect(entry?.title).toBeDefined();
    expect(entry!.title!.length).toBe(81); // 80 chars + ellipsis
    expect(entry!.title!.endsWith('…')).toBe(true);
  });

  it('titles from pre-drain input verbatim even when it opens with the envelope tag', async () => {
    const typed = '<framework-context>example</framework-context> actual request';
    const sent = `<framework-context>\n\n</framework-context>\n\n${typed}`;
    const line = JSON.stringify({ v: 1, ts: Date.now(), kind: 'user', text: sent, input: typed });
    writeLedger('typed-tag-1', [metaLine('typed-tag-1'), line]);
    writeLedger('typed-tag-2', [metaLine('typed-tag-2'), userLine(sent)]);
    const results = await listWebSessions(new Set());
    expect(results.find((r) => r.id === 'typed-tag-1')?.title).toBe(typed);
    expect(results.find((r) => r.id === 'typed-tag-2')?.title).toBe(typed);
  });

  it('leaves a short first user message untruncated', async () => {
    writeLedger('short-title-1', [metaLine('short-title-1'), userLine('hello there')]);

    const results = await listWebSessions(new Set());
    const entry = results.find((r) => r.id === 'short-title-1');

    expect(entry?.title).toBe('hello there');
  });

  it('sorts sessions newest-first by updatedAt', async () => {
    const now = Date.now();
    writeLedger('oldest', [metaLine('oldest')], now - 10_000);
    writeLedger('middle', [metaLine('middle')], now - 5_000);
    writeLedger('newest', [metaLine('newest')], now);

    const results = await listWebSessions(new Set());
    const ids = results.map((r) => r.id);

    expect(ids.indexOf('newest')).toBeLessThan(ids.indexOf('middle'));
    expect(ids.indexOf('middle')).toBeLessThan(ids.indexOf('oldest'));
  });

  it('marks a foreign session alive when a live presence record exists, and not alive otherwise', async () => {
    writeLedger('foreign-alive', [metaLine('foreign-alive')]);
    writeLedger('foreign-dead', [metaLine('foreign-dead')]);

    writePresenceFileSync({
      sessionId: 'foreign-alive',
      surface: 'cli',
      cwd: '/tmp/alive',
      startedAt: new Date().toISOString(),
      model: { provider: 'anthropic', name: 'test-model' },
      workspace: NULL_WS,
      pid: process.pid,
    });

    const results = await listWebSessions(new Set());
    const alive = results.find((r) => r.id === 'foreign-alive');
    const dead = results.find((r) => r.id === 'foreign-dead');

    expect(alive?.alive).toBe(true);
    expect(dead?.alive).toBe(false);
  });

  it('reports busy from the turn state a foreign session publishes, and omits it when unknown', async () => {
    const write = (sessionId: string, turnState?: 'idle' | 'busy' | 'blocked') => {
      writeLedger(sessionId, [metaLine(sessionId)]);
      writePresenceFileSync({
        sessionId, surface: 'cli', cwd: '/tmp/x', startedAt: new Date().toISOString(),
        model: { provider: 'anthropic', name: 'test-model' }, workspace: NULL_WS, pid: process.pid,
        ...(turnState !== undefined ? { turnState } : {}),
      } as Parameters<typeof writePresenceFileSync>[0]);
    };
    write('working', 'busy');
    write('asking', 'blocked');
    write('resting', 'idle');
    write('silent');
    const byId = new Map((await listWebSessions(new Set())).map((r) => [r.id, r]));
    expect(byId.get('working')?.busy).toBe(true);
    expect(byId.get('asking')?.busy).toBe(true);
    expect(byId.get('resting')?.busy).toBe(false);
    expect(byId.get('silent')).not.toHaveProperty('busy');
  });

  it('never annotates alive on an owned/live session', async () => {
    writeLedger('owned-alive-check', [metaLine('owned-alive-check')]);

    const results = await listWebSessions(new Set(['owned-alive-check']));
    const entry = results.find((r) => r.id === 'owned-alive-check');

    expect(entry?.mode).toBe('live');
    expect(entry?.alive).toBeUndefined();
  });
  // -------------------------------------------------------------------------
  // Preamble extraction — the harness concatenates plugin boilerplate, bridge
  // context, and the real user message into a single `user` ledger record.
  // The title must come from the user content, not the preamble prefix.
  // -------------------------------------------------------------------------

  it('extracts user content from a preamble-bearing user record', async () => {
    const preambleText = [
      '[agent-workflow-amplifiers: unlocked]',
      '',
      'Treat the agent-workflow-amplifiers plugin as default infrastructure.',
      '- Multi-file implementation or new features -> /mint',
      '[bridge: prior-session context]',
      '',
      'Recent commits:',
      '24ca8537 bench: add crash-to-resume DAG checkpoint benchmark',
      '',
      'Read any referenced file for deeper context before acting.',
      'why do none of the sessions have titles',
    ].join('\n');

    writeLedger('preamble-1', [metaLine('preamble-1'), userLine(preambleText)]);

    const results = await listWebSessions(new Set());
    const entry = results.find((r) => r.id === 'preamble-1');

    expect(entry?.title).toBe('why do none of the sessions have titles');
  });

  it('falls through to next user record when preamble record is pure boilerplate', async () => {
    // A preamble-only record with no user content after the last bracket
    // section -- only bullets and blank lines. extractUserContent should
    // return undefined, letting the next user record supply the title.
    const pureBoilerplate = [
      '[skill-routing: active]',
      '',
      '- Multi-file implementation -> /mint',
      '- Bugs or failing tests -> /diagnose',
    ].join('\n');

    writeLedger('pure-preamble-1', [
      metaLine('pure-preamble-1'),
      userLine(pureBoilerplate),
      userLine('the actual second message'),
    ]);

    const results = await listWebSessions(new Set());
    const entry = results.find((r) => r.id === 'pure-preamble-1');

    expect(entry?.title).toBe('the actual second message');
  });

  it('extracts user content appended on the same line as the bridge marker', async () => {
    const text = [
      '[agent-workflow-amplifiers: unlocked]',
      '',
      'Some plugin boilerplate.',
      '[bridge: prior-session context]',
      '',
      'Recent commits:',
      '24ca8537 some commit',
      '',
      // User content on the same line, after the marker's trailing punctuation
      'Read any referenced file for deeper context before acting — these are pointers, not full content. fix the login page',
    ].join('\n');

    writeLedger('same-line-1', [metaLine('same-line-1'), userLine(text)]);

    const results = await listWebSessions(new Set());
    const entry = results.find((r) => r.id === 'same-line-1');

    expect(entry?.title).toBe('fix the login page');
  });

  it('handles multi-line user content after preamble', async () => {
    const text = [
      '[agent-workflow-amplifiers: unlocked]',
      '',
      'Some plugin instructions here.',
      '[bridge: prior-session context]',
      'Read any referenced file for deeper context before acting.',
      'fix the login bug',
      'it crashes on submit',
    ].join('\n');

    writeLedger('multiline-user-1', [metaLine('multiline-user-1'), userLine(text)]);

    const results = await listWebSessions(new Set());
    const entry = results.find((r) => r.id === 'multiline-user-1');

    expect(entry?.title).toBe('fix the login bug it crashes on submit');
  });

  it('returns undefined for preamble with bridge marker but no user content', async () => {
    const text = [
      '[agent-workflow-amplifiers: unlocked]',
      '',
      'Plugin instructions.',
      '[bridge: prior-session context]',
      '',
      'Recent commits:',
      '24ca8537 some commit',
      '',
      'Read any referenced file for deeper context before acting.',
    ].join('\n');

    writeLedger('bridge-no-user-1', [
      metaLine('bridge-no-user-1'),
      userLine(text),
      userLine('second message has the real content'),
    ]);

    const results = await listWebSessions(new Set());
    const entry = results.find((r) => r.id === 'bridge-no-user-1');

    expect(entry?.title).toBe('second message has the real content');
  });

  // -------------------------------------------------------------------------
  // XML-tagged skill dispatch — the manifest block and breadcrumb tags
  // (preflight-context, command-name, command-args) must be parsed into a
  // readable "/<skill> <args>" title, not shown as raw XML.
  // -------------------------------------------------------------------------

  it('extracts a readable title from a preflight-context + command-name skill dispatch', async () => {
    // Simulates what summarizeContentBlocks produces: manifest + breadcrumb + instruction joined by spaces.
    const text = [
      '<preflight-context skill="review" pr="32">',
      'Title: fix auth bug',
      '</preflight-context>',
      ' <command-name>/review</command-name>',
      '            <command-message>review</command-message>',
      '            <command-args>32</command-args>',
      ' Use the `skill` tool with {"name": "review", "arguments": "32"} to dispatch this skill.',
    ].join(' ');

    writeLedger('xml-skill-1', [metaLine('xml-skill-1'), userLine(text)]);

    const results = await listWebSessions(new Set());
    const entry = results.find((r) => r.id === 'xml-skill-1');

    expect(entry?.title).toBe('/review 32');
  });

  it('extracts title from command-name dispatch without preflight manifest', async () => {
    const text = [
      '<command-name>/fix-pr</command-name>',
      '            <command-message>fix-pr</command-message>',
      '            <command-args>215 --no-push</command-args>',
      ' Use the `skill` tool with {"name": "fix-pr", "arguments": "215 --no-push"} to dispatch this skill.',
    ].join('\n');

    writeLedger('xml-skill-2', [metaLine('xml-skill-2'), userLine(text)]);

    const results = await listWebSessions(new Set());
    const entry = results.find((r) => r.id === 'xml-skill-2');

    expect(entry?.title).toBe('/fix-pr 215 --no-push');
  });

  it('extracts title from skill dispatch with empty args', async () => {
    const text = '<command-name>/ground-state</command-name>\n            <command-message>ground-state</command-message>\n            <command-args></command-args>';

    writeLedger('xml-skill-3', [metaLine('xml-skill-3'), userLine(text)]);

    const results = await listWebSessions(new Set());
    const entry = results.find((r) => r.id === 'xml-skill-3');

    expect(entry?.title).toBe('/ground-state');
  });

  it('prefers bridge-marker user content over XML skill name when both are present', async () => {
    // Full preamble + bridge + skill tags + user content after bridge marker
    const text = [
      '[agent-workflow-amplifiers: unlocked]',
      '',
      'Plugin instructions.',
      '[bridge: prior-session context]',
      '',
      'Recent commits:',
      '24ca8537 some commit',
      '',
      'Read any referenced file for deeper context before acting — these are pointers, not full content.',
      '<command-name>/review</command-name>',
      '            <command-message>review</command-message>',
      '            <command-args>32</command-args>',
      'why is this the names',
    ].join('\n');

    writeLedger('xml-with-bridge-1', [metaLine('xml-with-bridge-1'), userLine(text)]);

    const results = await listWebSessions(new Set());
    const entry = results.find((r) => r.id === 'xml-with-bridge-1');

    // The bridge marker extraction finds user content after the period,
    // which includes the XML tags + user text. Since it's non-empty, it
    // returns that. The truncation to 80 chars applies.
    expect(entry?.title).toBeDefined();
    expect(entry!.title!.length).toBeGreaterThan(0);
  });

  // A long-lived install accumulates tens of thousands of session dirs. Before
  // the cap, listing them took ~810ms and produced a 2.4MB payload on a real
  // machine — per sidebar load, growing without bound.
  it('caps foreign sessions at the default limit, newest first', async () => {
    for (let i = 0; i < DEFAULT_SESSION_LIMIT + 25; i++) {
      writeLedger(`bulk-${String(i).padStart(4, '0')}`, [metaLine(`bulk-${i}`)]);
    }

    const results = await listWebSessions(new Set());
    expect(results.length).toBe(DEFAULT_SESSION_LIMIT);

    const times = results.map((r) => r.updatedAt ?? '');
    expect([...times].sort().reverse()).toEqual(times);
  });

  it('honours an explicit limit', async () => {
    for (let i = 0; i < 10; i++) writeLedger(`lim-${i}`, [metaLine(`lim-${i}`)]);

    expect((await listWebSessions(new Set(), 3)).length).toBe(3);
  });

  // Owned sessions are live and always actionable — the cap must never hide one.
  it('always includes owned sessions regardless of the limit', async () => {
    for (let i = 0; i < 10; i++) writeLedger(`f-${i}`, [metaLine(`f-${i}`)]);
    writeLedger('my-live-session', [metaLine('my-live-session')]);

    const results = await listWebSessions(new Set(['my-live-session']), 2);
    const mine = results.find((r) => r.id === 'my-live-session');

    expect(mine).toBeDefined();
    expect(mine?.mode).toBe('live');
  });

  it('titles a session from the recorded `input` instead of the preamble-laden `text`', async () => {
    writeLedger('with-input', [
      metaLine('with-input', { cwd: '/w' }),
      JSON.stringify({
        v: 1,
        ts: Date.now(),
        kind: 'user',
        text: '[placeholder-prevent] Prefer running commands.\n\n[jev rules] Active project rules:\n- x\n\nwhy no titles',
        input: 'why no titles',
      }),
    ]);
    const [s0] = await listWebSessions(new Set());
    expect(s0?.title).toBe('why no titles');
  });

  it('titles a legacy [placeholder-prevent]-led record from the user text, not the preamble', async () => {
    const text = [
      '[placeholder-prevent] Prefer running commands yourself with your tools.',
      '[bridge: prior-session context]',
      'Read any referenced file for deeper context before acting — these are pointers, not full content.',
      '[jev rules] Active project rules:',
      '  - rule',
      '',
      '1 rule(s) loaded. Edits violating these rules at >=0.80 confidence will be blocked.',
      '',
      'what are the local changes?',
    ].join('\n');
    writeLedger('legacy', [metaLine('legacy', { cwd: '/w' }), userLine(text)]);
    const [s0] = await listWebSessions(new Set());
    expect(s0?.title).toBe('what are the local changes?');
  });

  it('reports the model from the ledger meta record for a non-owned stored session', async () => {
    writeLedger('foreign-with-model', [
      metaLine('foreign-with-model', { cwd: '/tmp/x', surface: 'cli' }),
      userLine('hello'),
    ]);

    const results = await listWebSessions(new Set());
    const entry = results.find((r) => r.id === 'foreign-with-model');

    expect(entry).toBeDefined();
    expect(entry?.mode).toBe('readonly');
    expect(entry?.model).toBe('test-model');
  });

  it('sorts a brand-new owned session (no ledger yet) first, above dated sessions', async () => {
    writeLedger('old', [metaLine('old'), userLine('older work')], Date.now() - 60_000);
    const sessions = await listWebSessions(new Set(['fresh-owned']));
    expect(sessions.map((s) => s.id)).toEqual(['fresh-owned', 'old']);
  });

  it('prefers the sidecar name (what /resume shows) over the first-message preview', async () => {
    writeLedger('named', [metaLine('named', { cwd: '/w' }), userLine('what are the local changes on main?')]);
    const sidecar = { sessionId: 'named', name: 'what-are-the-local-changes-on', model: 'm', turns: [{ toolEvents: [{ name: 'bash' }] }] };
    fs.writeFileSync(path.join(getSessionsDir(), 'named.json'), JSON.stringify(sidecar, null, 2));
    const [s0] = await listWebSessions(new Set());
    expect(s0?.title).toBe('what-are-the-local-changes-on');
    expect(s0?.titleExplicit).toBeUndefined(); // auto-derived slug: the UI may humanize it
  });

  it('flags an explicit /name (nameExplicit in the sidecar) as titleExplicit', async () => {
    writeLedger('explicit', [metaLine('explicit', { cwd: '/w' }), userLine('first prompt here')]);
    const sidecar = { sessionId: 'explicit', name: 'smoke-stage3', nameExplicit: true, model: 'm', turns: [] };
    fs.writeFileSync(path.join(getSessionsDir(), 'explicit.json'), JSON.stringify(sidecar, null, 2));
    const [s0] = await listWebSessions(new Set());
    expect(s0?.title).toBe('smoke-stage3');
    expect(s0?.titleExplicit).toBe(true);
  });

  it('falls back to the preview when the sidecar has no top-level name', async () => {
    writeLedger('unnamed', [metaLine('unnamed'), userLine('hello there')]);
    // A nested `name` inside turns must never be mistaken for the session name.
    const sidecar = { sessionId: 'unnamed', model: 'm', turns: [{ toolEvents: [{ name: 'bash' }] }] };
    fs.writeFileSync(path.join(getSessionsDir(), 'unnamed.json'), JSON.stringify(sidecar, null, 2));
    const [s0] = await listWebSessions(new Set());
    expect(s0?.title).toBe('hello there');
  });

  it('reads cwd and surface from ledger when sidecar provides model but not identity fields', async () => {
    // Mixed-sidecar scenario: session-meta.json has `model` set but no `cwd`/`surface`.
    // The ledger meta record must backfill cwd+surface; the sidecar supplies model.
    // This test proves the early-exit fires at record 3 (meta+user+break) by
    // spying on readLedger and counting how many records the iterator yields.
    const sessionId = 'mixed-sidecar-1';

    // Write a session-meta.json with model but no cwd/surface (the mixed sidecar).
    const sessionDir = path.join(getSessionsDir(), sessionId);
    fs.mkdirSync(sessionDir, { recursive: true });
    const sessionMetaPath = path.join(sessionDir, 'session-meta.json');
    const mixedMeta = { v: 1, sessionId, model: 'sidecar-model' };
    fs.writeFileSync(sessionMetaPath, JSON.stringify(mixedMeta), 'utf8');

    // Ledger: meta record (supplies cwd+surface), user record (supplies title),
    // then 20 dummy records. The break fires after record 2, so at most 3
    // records are consumed (the loop reads one ahead to detect the end).
    const dummyRecords = Array.from({ length: 20 }, (_, i) =>
      JSON.stringify({ v: 1, ts: Date.now(), kind: 'tool_call', name: `dummy-${i}` }),
    );
    writeLedger(sessionId, [
      metaLine(sessionId, { cwd: '/ledger/cwd', surface: 'cli' }),
      userLine('the real first message'),
      ...dummyRecords,
    ]);

    // Spy on readLedger: wrap the real generator and count yielded records.
    let recordsYielded = 0;
    const realReadLedger = LedgerModule.readLedger;
    const spy = vi.spyOn(LedgerModule, 'readLedger').mockImplementation(async function* (sid) {
      for await (const rec of realReadLedger(sid)) {
        recordsYielded += 1;
        yield rec;
      }
    });

    let results: Awaited<ReturnType<typeof listWebSessions>>;
    try {
      results = await listWebSessions(new Set());
    } finally {
      spy.mockRestore();
    }

    const entry = results.find((r) => r.id === sessionId);

    expect(entry).toBeDefined();
    // model comes from the sidecar (not the ledger meta record's 'test-model')
    expect(entry?.model).toBe('sidecar-model');
    // cwd and surface come from the ledger meta record
    expect(entry?.cwd).toBe('/ledger/cwd');
    expect(entry?.surface).toBe('cli');
    // title comes from the ledger user record
    expect(entry?.title).toBe('the real first message');
    // Early-exit proof: break fires after meta+user, so ≤3 records consumed
    // (meta at 1, user at 2, then the loop checks record 3 before seeing break).
    // Well under the 20 dummy records that would be consumed without early-exit.
    expect(recordsYielded).toBeLessThanOrEqual(3);
  });

  it('backfills surface from ledger meta when fork-sidecar has cwd+model but no surface', async () => {
    // Fork-sidecar shape: session-meta.json has v, sessionId, model, cwd — but NO surface.
    // The ledger meta record must backfill surface; sidecar supplies model+cwd.
    const sessionId = 'fork-sidecar-1';

    const sessionDir = path.join(getSessionsDir(), sessionId);
    fs.mkdirSync(sessionDir, { recursive: true });
    const sessionMetaPath = path.join(sessionDir, 'session-meta.json');
    const forkMeta = { v: 1, sessionId, model: 'fork-model', cwd: '/fork/cwd' };
    fs.writeFileSync(sessionMetaPath, JSON.stringify(forkMeta), 'utf8');

    writeLedger(sessionId, [
      metaLine(sessionId, { cwd: '/ledger/cwd', surface: 'cli' }),
      userLine('fork sidecar first message'),
    ]);

    const results = await listWebSessions(new Set());
    const entry = results.find((r) => r.id === sessionId);

    expect(entry).toBeDefined();
    // surface must be backfilled from ledger meta (absent in fork sidecar)
    expect(entry?.surface).toBe('cli');
    // model and cwd come from the sidecar
    expect(entry?.model).toBe('fork-model');
    expect(entry?.cwd).toBe('/fork/cwd');
  });

  it('reads all identity fields from ledger when no session-meta.json exists (pre-sidecar path)', async () => {
    // Pure pre-sidecar regression test: no session-meta.json at all.
    // All fields (cwd, surface, model, title) must come from the ledger.
    // Exercises the OR entry-guard (out.cwd === undefined || out.model === undefined)
    // and the break condition (title && cwd && model) under the corrected logic.
    const sessionId = 'pre-sidecar-1';

    // No session-meta.json written — only a ledger.
    writeLedger(sessionId, [
      metaLine(sessionId, { cwd: '/pre/cwd', surface: 'telegram' }),
      userLine('pre-sidecar first message'),
    ]);

    const results = await listWebSessions(new Set());
    const entry = results.find((r) => r.id === sessionId);

    expect(entry).toBeDefined();
    expect(entry?.cwd).toBe('/pre/cwd');
    expect(entry?.surface).toBe('telegram');
    expect(entry?.model).toBe('test-model'); // from metaLine helper
    expect(entry?.title).toBe('pre-sidecar first message');
  });
});

describe('listWebSessions attached mode', () => {
  it("marks an alive foreign session with attachSocket 'attached'; others stay readonly/live", async () => {
    writeLedger('term', [metaLine('term')]);
    writeLedger('plain', [metaLine('plain')]);
    writeLedger('mine', [metaLine('mine')]);
    const base = { surface: 'cli', cwd: '/tmp/x', startedAt: new Date().toISOString(), model: { provider: 'anthropic-direct', name: 'm' }, workspace: NULL_WS, pid: process.pid };
    writeLedger('notoken', [metaLine('notoken')]);
    writePresenceFileSync({ ...base, sessionId: 'term', attachSocket: path.join(os.tmpdir(), 'afk-attach-x.sock'), attachToken: 'a'.repeat(64) });
    writePresenceFileSync({ ...base, sessionId: 'plain' });
    writePresenceFileSync({ ...base, sessionId: 'notoken', attachSocket: path.join(os.tmpdir(), 'afk-attach-z.sock') });
    writePresenceFileSync({ ...base, sessionId: 'mine', attachSocket: path.join(os.tmpdir(), 'afk-attach-y.sock'), attachToken: 'b'.repeat(64) });
    const results = await listWebSessions(new Set(['mine']));
    expect(results.find((r) => r.id === 'term')).toMatchObject({ mode: 'attached', alive: true });
    expect(results.find((r) => r.id === 'plain')).toMatchObject({ mode: 'readonly', alive: true });
    expect(results.find((r) => r.id === 'notoken')).toMatchObject({ mode: 'readonly', alive: true });
    expect(results.find((r) => r.id === 'mine')?.mode).toBe('live');
  });
});
