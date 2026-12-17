import { describe, expect, it, vi } from 'vitest';
import {
  buildWin32StartTimeScript,
  parseWin32StartTimes,
  probeWindowsStartTimes,
} from './process-liveness.start-time.win32.js';

describe('probeWindowsStartTimes', () => {
  it('batches every PID into one Get-Process call and maps start times', async () => {
    const exec = vi.fn(async () => ({ stdout: '123 1700000000123\r\n456 1700000000456\r\n' }));
    const out = await probeWindowsStartTimes([123, 456, 789, 123], exec);
    expect(exec).toHaveBeenCalledTimes(1);
    expect(exec.mock.calls[0]?.[0]).toBe('powershell');
    expect(exec.mock.calls[0]?.[1]).toContain(buildWin32StartTimeScript([123, 456, 789]));
    expect([...out]).toEqual([[123, 1700000000123], [456, 1700000000456], [789, undefined]]);
  });

  it('maps every PID to unknown when the probe throws, and skips exec for no PIDs', async () => {
    const out = await probeWindowsStartTimes([5], async () => { throw new Error('no powershell'); });
    expect([...out]).toEqual([[5, undefined]]);
    const exec = vi.fn(async () => ({ stdout: '' }));
    expect((await probeWindowsStartTimes([0, -1], exec)).size).toBe(0);
    expect(exec).not.toHaveBeenCalled();
  });

  it('skips malformed lines', () => {
    expect([...parseWin32StartTimes('garbage\n7 x\n8 0\n9 1700000000009 extra\n10 1700000000010')]).toEqual([
      [10, 1700000000010],
    ]);
  });
});
