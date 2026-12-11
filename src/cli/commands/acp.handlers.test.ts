/**
 * Handler-level tests: turn cap answered as a stop reason (profile §3),
 * original-cwd rule for session/load and session/resume (profile §2), and
 * session-count cap (issue #5190 item 1).
 *
 * @module cli/commands/acp.handlers.test
 */
import { mkdtempSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { OutputEvent } from '../../agent/types/session-types.js';

vi.mock('./acp.session.js', () => ({ buildAcpSession: vi.fn(), closeAcpSession: vi.fn(async () => undefined) }));
vi.mock('../../agent/journal/reader.js', () => ({
  journalExists: vi.fn(() => true),
  checkJournalExists: vi.fn(() => 'exists' as const),
  readJournalMetaCwd: vi.fn(() => undefined),
}));
vi.mock('./acp.replay.js', () => ({ emitReplayUpdates: vi.fn(async () => undefined) }));

import * as acpSession from './acp.session.js';
import { AcpError, handleRestore, handleSessionNew, readMaxSessions, startPrompt, type ServerContext } from './acp.handlers.js';
import { writeAcpSessionMap } from './acp.session-map.js';
import { readAcpSessionRecord, writeAcpSessionRecord } from './acp.session-record.js';
import { INVALID_PARAMS, RESOURCE_EXHAUSTED } from './acp.server.protocol.js';

const mBuild = vi.mocked(acpSession.buildAcpSession);
const WS = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'acp-h-ws-')));
const OTHER = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'acp-h-other-')));

/** A fake session whose completed-turn count advances once per finished stream. */
function fakeHandle(): acpSession.AcpSessionHandle {
  let turns = 0;
  const session = {
    getTurnCount: () => turns,
    getSessionIdentity: () => ({}),
    interrupt: vi.fn(async () => undefined),
    sendMessageStream: vi.fn(async function* (): AsyncGenerator<OutputEvent> {
      turns++;
      yield { type: 'done', metadata: {} } as OutputEvent;
    }),
  };
  return { session, memoryStore: {}, stateStore: {} } as unknown as acpSession.AcpSessionHandle;
}

function makeCtx(maxTurns: number): ServerContext {
  return {
    opts: { model: 'sonnet', maxTurns },
    peer: { request: vi.fn(), notify: vi.fn(async () => undefined) } as unknown as ServerContext['peer'],
    initialized: true, sessions: new Map(), restoring: new Set(), promptWrites: new Map(), pendingSessions: 0, log: () => {},
  };
}

const prompt = (sessionId: string) => ({ sessionId, prompt: [{ type: 'text', text: 'hi' }] });

beforeEach(() => {
  vi.clearAllMocks();
  mBuild.mockImplementation(async () => fakeHandle());
});

describe('turn cap (profile §3)', () => {
  it('answers the prompt past --max-turns with max_turn_requests and keeps the session', async () => {
    const ctx = makeCtx(1);
    const { sessionId } = await handleSessionNew(ctx, { cwd: WS, mcpServers: [] });
    expect(await startPrompt(ctx, prompt(sessionId))).toEqual({ stopReason: 'end_turn' });
    expect(await startPrompt(ctx, prompt(sessionId))).toEqual({ stopReason: 'max_turn_requests' });
    expect(ctx.sessions.has(sessionId)).toBe(true);
    expect(vi.mocked(acpSession.closeAcpSession)).not.toHaveBeenCalled();
    // Still usable: a further prompt is answered the same way, not as an error.
    expect(await startPrompt(ctx, prompt(sessionId))).toEqual({ stopReason: 'max_turn_requests' });
  });
});

describe('original cwd on load/resume (profile §2)', () => {
  it('session/new records the canonical cwd', async () => {
    const ctx = makeCtx(0);
    const { sessionId } = await handleSessionNew(ctx, { cwd: WS, mcpServers: [] });
    expect(readAcpSessionRecord(sessionId)).toEqual({ cwd: WS });
  });

  it.each(['load', 'resume'] as const)('%s of a non-live session with another cwd is invalid params', async (mode) => {
    const id = `cwd-mismatch-${mode}`;
    writeAcpSessionRecord(id, { cwd: WS });
    const err = await handleRestore(makeCtx(0), { sessionId: id, cwd: OTHER, mcpServers: [] }, mode).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AcpError);
    expect((err as AcpError).code).toBe(INVALID_PARAMS);
    expect(mBuild).not.toHaveBeenCalled();
  });

  it('the live-session mismatch path uses the same code', async () => {
    const ctx = makeCtx(0);
    const { sessionId } = await handleSessionNew(ctx, { cwd: WS, mcpServers: [] });
    const err = await handleRestore(ctx, { sessionId, cwd: OTHER, mcpServers: [] }, 'resume').catch((e: unknown) => e);
    expect((err as AcpError).code).toBe(INVALID_PARAMS);
  });

  it('a session without a record is restored and its record written', async () => {
    const id = 'legacy-entry';
    await writeAcpSessionMap({ [id]: id });
    await expect(handleRestore(makeCtx(0), { sessionId: id, cwd: OTHER, mcpServers: [] }, 'resume')).resolves.toEqual({});
    expect(readAcpSessionRecord(id)).toEqual({ cwd: OTHER });
  });
});

describe('session cap (issue #5190 item 1)', () => {
  it('readMaxSessions returns the default (20) when env is unset', () => {
    vi.stubEnv('AFK_ACP_MAX_SESSIONS', '');
    expect(readMaxSessions()).toBe(20);
    vi.unstubAllEnvs();
  });

  it('readMaxSessions returns 0 (unlimited) when set to 0', () => {
    vi.stubEnv('AFK_ACP_MAX_SESSIONS', '0');
    expect(readMaxSessions()).toBe(0);
    vi.unstubAllEnvs();
  });

  it('readMaxSessions falls back to default on non-integer input', () => {
    vi.stubEnv('AFK_ACP_MAX_SESSIONS', 'banana');
    expect(readMaxSessions()).toBe(20);
    vi.unstubAllEnvs();
  });

  it('session/new rejects with RESOURCE_EXHAUSTED when cap is reached', async () => {
    vi.stubEnv('AFK_ACP_MAX_SESSIONS', '2');
    try {
      const ctx = makeCtx(0);
      await handleSessionNew(ctx, { cwd: WS, mcpServers: [] });
      await handleSessionNew(ctx, { cwd: WS, mcpServers: [] });
      expect(ctx.sessions.size).toBe(2);
      const err = await handleSessionNew(ctx, { cwd: WS, mcpServers: [] }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AcpError);
      expect((err as AcpError).code).toBe(RESOURCE_EXHAUSTED);
      // No new session was added.
      expect(ctx.sessions.size).toBe(2);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('session/load rejects with RESOURCE_EXHAUSTED on a non-live id when cap is reached', async () => {
    vi.stubEnv('AFK_ACP_MAX_SESSIONS', '1');
    try {
      const ctx = makeCtx(0);
      await handleSessionNew(ctx, { cwd: WS, mcpServers: [] });
      expect(ctx.sessions.size).toBe(1);
      // A fresh (non-live) load should be blocked.
      const id = 'cap-test-load';
      writeAcpSessionRecord(id, { cwd: WS });
      const err = await handleRestore(ctx, { sessionId: id, cwd: WS, mcpServers: [] }, 'resume').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AcpError);
      expect((err as AcpError).code).toBe(RESOURCE_EXHAUSTED);
      expect(ctx.sessions.size).toBe(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('reopening a live session does not count toward the cap', async () => {
    vi.stubEnv('AFK_ACP_MAX_SESSIONS', '1');
    try {
      const ctx = makeCtx(0);
      const { sessionId } = await handleSessionNew(ctx, { cwd: WS, mcpServers: [] });
      expect(ctx.sessions.size).toBe(1);
      // Reopening the already-live session must not be blocked by the cap.
      await expect(handleRestore(ctx, { sessionId, cwd: WS, mcpServers: [] }, 'resume')).resolves.toEqual({});
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('after a session is closed, a new one can be created under the cap', async () => {
    vi.stubEnv('AFK_ACP_MAX_SESSIONS', '1');
    try {
      const ctx = makeCtx(0);
      const { sessionId } = await handleSessionNew(ctx, { cwd: WS, mcpServers: [] });
      ctx.sessions.delete(sessionId); // simulate close
      await expect(handleSessionNew(ctx, { cwd: WS, mcpServers: [] })).resolves.toBeDefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
