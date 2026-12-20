import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { EventEmitter } from 'node:events';

vi.mock('node:child_process', () => ({
  spawn: vi.fn(),
}));

vi.mock('node:fs/promises', () => ({
  readFile: vi.fn(),
  unlink: vi.fn().mockResolvedValue(undefined),
}));

import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { runSips } from './_sips.js';

const mockSpawn = vi.mocked(spawn);
const mockReadFile = vi.mocked(readFile);

function makeChild(): EventEmitter & { kill: ReturnType<typeof vi.fn> } {
  const child = new EventEmitter() as EventEmitter & { kill: ReturnType<typeof vi.fn> };
  child.kill = vi.fn();
  return child;
}

afterEach(() => {
  vi.clearAllMocks();
});

describe('runSips', () => {
  it('success: exits 0 and file is readable, returns buffer', async () => {
    const child = makeChild();
    mockSpawn.mockReturnValue(child as never);
    const buf = Buffer.from('PNG_DATA');
    mockReadFile.mockResolvedValue(buf as never);

    const resultP = runSips(['-Z', '1024', '/in.png', '--out', '/out.png'], '/out.png');
    child.emit('close', 0);
    const result = await resultP;

    expect(result).toBe(buf);
    expect(mockReadFile).toHaveBeenCalledWith('/out.png');
  });

  it('nonzero exit: returns null without reading file', async () => {
    const child = makeChild();
    mockSpawn.mockReturnValue(child as never);

    const resultP = runSips(['-Z', '1024', '/in.png', '--out', '/out.png'], '/out.png');
    child.emit('close', 1);
    const result = await resultP;

    expect(result).toBeNull();
    expect(mockReadFile).not.toHaveBeenCalled();
  });

  it('error event: returns null', async () => {
    const child = makeChild();
    mockSpawn.mockReturnValue(child as never);

    const resultP = runSips(['-Z', '1024', '/in.png', '--out', '/out.png'], '/out.png');
    child.emit('error', new Error('ENOENT'));
    const result = await resultP;

    expect(result).toBeNull();
  });

  it('abort: AbortSignal fires, returns null', async () => {
    const child = makeChild();
    mockSpawn.mockReturnValue(child as never);

    const ac = new AbortController();
    const resultP = runSips(['-Z', '1024', '/in.png', '--out', '/out.png'], '/out.png', ac.signal);
    // Simulate what Node does when spawn receives an already-aborted or aborting signal:
    // it emits 'error' with an AbortError then 'close' with null code.
    child.emit('error', Object.assign(new Error('AbortError'), { name: 'AbortError' }));
    child.emit('close', null);
    ac.abort();
    const result = await resultP;

    expect(result).toBeNull();
  });

  describe('timeout', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('fires before process exits, kills child and returns null', async () => {
      const child = makeChild();
      mockSpawn.mockReturnValue(child as never);

      const resultP = runSips(
        ['-Z', '1024', '/in.png', '--out', '/out.png'],
        '/out.png',
        undefined,
        15_000,
      );

      vi.advanceTimersByTime(15_000);
      // After kill the promise resolves false → null; simulate close so the
      // promise actually settles (kill doesn't auto-emit close in tests).
      child.emit('close', null);
      const result = await resultP;

      expect(result).toBeNull();
      expect(child.kill).toHaveBeenCalled();
    });
  });
});
