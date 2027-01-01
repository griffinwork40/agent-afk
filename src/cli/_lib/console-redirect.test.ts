import { Console } from 'node:console';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installConsoleRedirect } from './console-redirect.js';

const METHODS = ['log', 'info', 'debug', 'dir', 'dirxml', 'table', 'group', 'groupEnd', 'count'] as const;

afterEach(() => { vi.restoreAllMocks(); });

describe('installConsoleRedirect', () => {
  it('leaves no console method that still prints to stdout, and restores the originals', () => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    // Collected as it arrives: one read() after the fact returns a single chunk on some Node versions.
    let out = '';
    let err = '';
    stdout.on('data', (data: Buffer) => { out += data.toString(); });
    stderr.on('data', (data: Buffer) => { err += data.toString(); });
    const ordinary = new Console({ stdout, stderr });
    // `ordinary` calls its own log from table/group/count; route that through the
    // global, as the real global console does.
    ordinary.log = (...args: unknown[]) => { console.log(...args); };
    const plain = new Console({ stdout, stderr });
    for (const method of METHODS) {
      const target = ['log', 'info', 'debug', 'dir', 'dirxml'].includes(method) ? plain : ordinary;
      vi.spyOn(console, method).mockImplementation(target[method].bind(target) as never);
    }
    const originals = METHODS.map((method) => console[method]);

    const release = installConsoleRedirect(stderr);
    try {
      console.log('from log');
      console.info('from info');
      console.debug('from debug');
      console.dir({ from: 'dir' });
      console.dirxml('from dirxml');
      console.table([{ from: 'table' }]);
      console.group('from group');
      console.groupEnd();
      console.count('from count');
    } finally { release(); }

    expect(out).toBe('');
    for (const text of ['from log', 'from info', 'from debug', "from: 'dir'", 'from dirxml', 'table', 'from group', 'from count: 1']) {
      expect(err).toContain(text);
    }
    expect(METHODS.map((method) => console[method])).toEqual(originals);
  });
});
