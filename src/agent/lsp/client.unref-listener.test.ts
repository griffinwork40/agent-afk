/**
 * LspClient.start: unrefSignal listener is removed after a successful
 * initialize so that a later abort does NOT call client.unref() (#5809).
 */

import { describe, it, expect, afterEach, afterAll } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  writeFakeLspServer,
  fakeServerCmd,
} from './__test-utils__/fake-lsp-server.js';
import { LspClient } from './client.js';
import { TYPESCRIPT_SERVER_DEFINITION } from './typescript-default.js';
import type { ServerSpec } from './server-spec.js';

const tempDir = path.join(
  os.tmpdir(),
  `afk-lsp-client-unref-test-${process.pid}-${randomBytes(4).toString('hex')}`,
);
mkdirSync(tempDir, { recursive: true });
let counter = 0;
const clients: LspClient[] = [];

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.dispose()));
});
afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

function makeSpec(): { spec: ServerSpec; logFile: string } {
  const id = ++counter;
  const logFile = path.join(tempDir, `log-${id}.jsonl`);
  const script = path.join(tempDir, `server-${id}.js`);
  writeFakeLspServer(script, { logFile });
  const [command, ...args] = fakeServerCmd(script) as [string, ...string[]];
  const spec: ServerSpec = {
    definition: TYPESCRIPT_SERVER_DEFINITION,
    command,
    args,
    source: 'override',
  };
  return { spec, logFile };
}

describe('LspClient.start unrefSignal listener removal', () => {
  it('does not call unref() when unrefSignal aborts after a successful start', async () => {
    const { spec } = makeSpec();
    const unrefController = new AbortController();

    const client = await LspClient.start(spec, tempDir, {
      timeoutMs: 10_000,
      unrefSignal: unrefController.signal,
    });
    clients.push(client);

    // Track whether unref() fires post-initialize
    let unrefCalled = false;
    const original = client.unref.bind(client);
    client.unref = () => { unrefCalled = true; original(); };

    // Abort the signal — the listener should have been removed already
    unrefController.abort();

    // Give any microtask/event-listener a tick to run
    await new Promise((r) => setTimeout(r, 10));

    expect(unrefCalled).toBe(false);
  }, 15_000);
});
