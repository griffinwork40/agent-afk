import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { vi } from 'vitest';

export interface FakeChildOptions {
  stdout?: Buffer;
  exitCode?: number | null;
}

/** A `spawn()` result that emits `stdout`, then `close` with `exitCode`. */
export function fakeSpawnChild({ stdout = Buffer.alloc(0), exitCode = 0 }: FakeChildOptions = {}): ChildProcess {
  const out = Object.assign(new EventEmitter(), { destroy: vi.fn() });
  const child = Object.assign(new EventEmitter(), { stdout: out, kill: vi.fn() });
  setImmediate(() => {
    out.emit('data', stdout);
    child.emit('close', exitCode);
  });
  return child as unknown as ChildProcess;
}

/** A `spawn()` result for EMFILE/ENFILE: no stdout, `error` on the next tick. */
export function fakeSpawnFailure(): ChildProcess {
  const child = Object.assign(new EventEmitter(), { stdout: undefined, kill: vi.fn() });
  process.nextTick(() => child.emit('error', new Error('spawn EMFILE')));
  return child as unknown as ChildProcess;
}
