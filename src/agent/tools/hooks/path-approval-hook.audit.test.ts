/**
 * An approval-driven grant writes its `session-grants.jsonl` audit row with
 * the session id of the PreToolUse call that raised the prompt, and the
 * "Once" cleanup revoke carries the PostToolUse session id. Uses the real
 * PathGrantManager so the row shape is the production one.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { elicitationRouter } from '../../elicitation-router.js';
import { PathGrantManager } from '../grant-manager.js';
import { createPathApprovalHook } from './path-approval-hook.js';
import { getSessionGrantsPath } from '../../../paths.js';

let tmp: string;
let prevStateDir: string | undefined;

beforeEach(() => {
  tmp = mkdtempSync(path.join(tmpdir(), 'pah-audit-'));
  prevStateDir = process.env['AFK_STATE_DIR'];
  process.env['AFK_STATE_DIR'] = tmp;
  elicitationRouter.uninstall();
});

afterEach(() => {
  if (prevStateDir === undefined) delete process.env['AFK_STATE_DIR'];
  else process.env['AFK_STATE_DIR'] = prevStateDir;
  elicitationRouter.uninstall();
  rmSync(tmp, { recursive: true, force: true });
});

function rows(): Array<Record<string, unknown>> {
  const p = getSessionGrantsPath();
  if (!existsSync(p)) return [];
  return readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
}

function manager(base: string): PathGrantManager {
  const readRoots = [base];
  const writeRoots = [base];
  return new PathGrantManager({
    getReadRoots: () => readRoots,
    getWriteRoots: () => writeRoots,
    getProtectedRoot: () => base,
    getAllowAll: () => false,
  });
}

describe('path-approval grants carry the session id into the audit log', () => {
  it('session grant row has the PreToolUse session id', async () => {
    const base = path.join(tmp, 'repo');
    const target = path.join(tmp, 'outside', 'notes.txt');
    elicitationRouter.install(async () => ({ action: 'accept', content: { choice: 'session' } }));
    const gm = manager(base);
    const { preToolUse } = createPathApprovalHook({ getCwd: () => base, surface: 'repl' });

    await preToolUse({ event: 'PreToolUse', toolName: 'read_file', input: { file_path: target }, sessionId: 'sess-audit', grantManager: gm });

    const grant = rows().find((r) => r['action'] === 'grant-read');
    expect(grant?.['sessionId']).toBe('sess-audit');
    expect(gm.getGrants().readRoots).toContain(path.resolve(target));
  });

  it('once grant and its PostToolUse revoke both carry the session id', async () => {
    const base = path.join(tmp, 'repo');
    const target = path.join(tmp, 'outside', 'once.txt');
    elicitationRouter.install(async () => ({ action: 'accept', content: { choice: 'once' } }));
    const gm = manager(base);
    const { preToolUse, postToolUse } = createPathApprovalHook({ getCwd: () => base, surface: 'repl' });
    const input = { file_path: target };

    await preToolUse({ event: 'PreToolUse', toolName: 'read_file', input, sessionId: 'sess-once', grantManager: gm });
    await postToolUse({ event: 'PostToolUse', toolName: 'read_file', input, sessionId: 'sess-once', grantManager: gm } as never);

    const actions = rows().map((r) => [r['action'], r['sessionId']]);
    expect(actions).toEqual([['grant-read', 'sess-once'], ['revoke', 'sess-once']]);
  });
});
