import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as path from 'node:path';
import * as os from 'node:os';
import { EventEmitter } from 'node:events';

// _sips.ts (used by downscaleWithSips) shells out via node:child_process spawn.
const { mockSpawn } = vi.hoisted(() => ({ mockSpawn: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn: mockSpawn }));
vi.mock('node:fs/promises', () => ({ readFile: vi.fn(), unlink: vi.fn() }));

import { downscaleWithSips, buildAttachedImage } from './desktop-screenshot.downscale.js';
import { readFile, unlink } from 'node:fs/promises';

const source = path.join(os.tmpdir(), 'private-screenshot.png');
const out = path.join(os.tmpdir(), 'private-attachment.png');

/** Build a minimal fake ChildProcess that fires 'close' (or 'error') asynchronously. */
function fakeChild(code: number | null, emitError = false): ReturnType<typeof mockSpawn> {
  const ee = new EventEmitter();
  setImmediate(() => {
    if (emitError) ee.emit('error', new Error('spawn failed'));
    else ee.emit('close', code);
  });
  return ee as ReturnType<typeof mockSpawn>;
}

beforeEach(() => {
  mockSpawn.mockReturnValue(fakeChild(0));
  vi.mocked(readFile).mockResolvedValue(Buffer.alloc(33) as unknown as string);
  vi.mocked(unlink).mockResolvedValue(undefined);
});
afterEach(() => vi.resetAllMocks());

describe('sips downscale', () => {
  it('passes the abort signal to the child and always removes the temporary output', async () => {
    const signal = new AbortController().signal;
    const result = await downscaleWithSips(source, out, 1092, signal);
    expect(result).toEqual(Buffer.alloc(33));
    expect(mockSpawn).toHaveBeenCalledWith(
      'sips',
      ['--resampleHeightWidthMax', '1092', source, '--out', out],
      expect.objectContaining({ signal }),
    );
    expect(vi.mocked(unlink)).toHaveBeenCalledWith(out);
  });

  it('cleans the temporary output when the resize child errors', async () => {
    mockSpawn.mockReturnValue(fakeChild(null, true));
    expect(await downscaleWithSips(source, out, 1092, new AbortController().signal)).toBeNull();
    expect(vi.mocked(readFile)).not.toHaveBeenCalled();
    expect(vi.mocked(unlink)).toHaveBeenCalledWith(out);
  });

  it('keeps valid original images without launching a resize', async () => {
    const downscale = vi.fn();
    expect(await buildAttachedImage('small', 100, 50, source, new AbortController().signal, downscale)).toEqual({
      dataBase64: 'small', attachedWidth: 100, attachedHeight: 50,
    });
    expect(downscale).not.toHaveBeenCalled();
  });
});
