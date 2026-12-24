/** startPresenceTurn against real presence files in a temporary AFK_HOME. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rmSyncRetry } from '../../../__test-utils__/rm-sync-retry.js';
import { patchPresenceFile, readPresenceFiles, writePresenceFileSync } from '../../../agent/awareness/presence.js';
import { startPresenceTurn } from './turn-presence.js';

const ID = 'resumed-session';
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'afk-turn-presence-'));
  vi.stubEnv('AFK_HOME', home);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSyncRetry(home);
});

function createFile(sessionId = ID): void {
  writePresenceFileSync({
    sessionId, surface: 'cli', cwd: home, startedAt: new Date().toISOString(),
    model: { provider: 'test', name: 'test' }, pid: process.pid,
    workspace: { branch: null, headSha: null, dirty: null, dirtyCount: null, remoteUrl: null },
  });
}

/** Wait for every write queued so far, then read the record. */
async function settled(sessionId = ID) {
  await patchPresenceFile(sessionId, () => {});
  return (await readPresenceFiles()).find((rec) => rec.sessionId === sessionId);
}

/** A resumed session whose provider has not created its presence file yet. */
function pendingSession() {
  let resolve!: (metadata: { sessionId: string }) => void;
  let reject!: (error: Error) => void;
  const init = new Promise<{ sessionId: string }>((res, rej) => { resolve = res; reject = rej; });
  const session: Parameters<typeof startPresenceTurn>[0] = { sessionId: ID, waitForInitialization: () => init };
  return {
    session,
    async initialize(metadataId = ID) {
      createFile();
      resolve({ sessionId: metadataId });
      await init; // registered last, so every turn's callback has run
    },
    async fail() {
      reject(new Error('init failed'));
      await init.catch(() => {});
    },
  };
}

describe('known session ID', () => {
  it('publishes busy and the prompt once initialization creates the file', async () => {
    const { session, initialize } = pendingSession();
    const stats = { totalTurns: 5 };
    const end = startPresenceTurn(session, 'first prompt', stats);
    expect(await settled()).toBeUndefined();

    await initialize();
    expect(await settled()).toMatchObject({ turnState: 'busy', activity: { promptHead: 'first prompt' } });

    stats.totalTurns = 6;
    end();
    expect(await settled()).toMatchObject({ turnState: 'idle', activity: { promptHead: 'first prompt', turns: 6 } });
  });

  it('records a turn that ended before initialization, and stays idle', async () => {
    const { session, initialize } = pendingSession();
    const stats = { totalTurns: 5 };
    const end = startPresenceTurn(session, 'quick prompt', stats);
    stats.totalTurns = 6;
    end();
    expect(await settled()).toBeUndefined();

    await initialize();
    expect(await settled()).toMatchObject({
      turnState: 'idle', activity: { promptHead: 'quick prompt', turns: 6, lastTurnEndedAt: expect.any(String) },
    });
  });

  it('publishes when initialization is already complete', async () => {
    const { session, initialize } = pendingSession();
    await initialize();
    const stats = { totalTurns: 0 };
    const end = startPresenceTurn(session, 'later prompt', stats);
    await session.waitForInitialization();
    expect(await settled()).toMatchObject({ turnState: 'busy', activity: { promptHead: 'later prompt' } });
    stats.totalTurns = 1;
    end();
    expect(await settled()).toMatchObject({ turnState: 'idle', activity: { turns: 1 } });
  });

  it('keeps back-to-back turns in order when both waited for initialization', async () => {
    const { session, initialize } = pendingSession();
    const stats = { totalTurns: 0 };
    const endFirst = startPresenceTurn(session, 'turn one', stats);
    stats.totalTurns = 1;
    endFirst();
    const endSecond = startPresenceTurn(session, 'turn two', stats);

    await initialize();
    expect(await settled()).toMatchObject({ turnState: 'busy', activity: { promptHead: 'turn two', turns: 1 } });
    stats.totalTurns = 2;
    endSecond();
    expect(await settled()).toMatchObject({ turnState: 'idle', activity: { promptHead: 'turn two', turns: 2 } });
  });

  it('keeps the ID from turn start over the live ID and the metadata ID', async () => {
    const { session, initialize } = pendingSession();
    createFile('other');
    const end = startPresenceTurn(session, 'pinned', { totalTurns: 1 });
    Object.assign(session, { sessionId: 'other' });
    await initialize('other');
    end();
    expect(await settled()).toMatchObject({ turnState: 'idle', activity: { promptHead: 'pinned' } });
    expect(await settled('other')).not.toHaveProperty('activity');
  });

  it('does not leave an existing record busy when initialization fails', async () => {
    const { session, fail } = pendingSession();
    createFile();
    const end = startPresenceTurn(session, 'failed start', { totalTurns: 0 });
    end();
    await fail();
    expect(await settled()).toMatchObject({ turnState: 'idle', activity: { promptHead: 'failed start', turns: 0 } });
  });
});
