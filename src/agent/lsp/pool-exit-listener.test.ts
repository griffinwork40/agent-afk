import { describe, expect, it } from 'vitest';
import { getLspPool } from './pool.js';

describe('LSP pool exit cleanup', () => {
  it('leaves hard-exit cleanup to the spawn-time guardian without a duplicate listener', () => {
    const before = process.listeners('exit');
    const pool = getLspPool();
    // Singleton: repeated calls return the exact same instance.
    expect(getLspPool()).toBe(pool);
    // No process 'exit' listener added: hard-exit cleanup is handled by the
    // spawn-time guardian in client-process.ts, not by a pool-level listener.
    expect(process.listeners('exit')).toEqual(before);
    // The pool exposes an acquire() method, confirming it is a usable pool
    // instance and not an empty stub (guards against getLspPool returning {}).
    expect(typeof pool.acquire).toBe('function');
  });
});
