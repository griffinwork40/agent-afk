import { describe, expect, it } from 'vitest';

import {
  DEFAULT_INTERVAL_MS,
  DEFAULT_TIMEOUT_MS,
  defaultTimeout,
  waitFor,
  WIN32_TIMEOUT_MS,
} from './wait-for.js';

describe('wait-for helper', () => {
  it('resolves when the callback passes on the first attempt', async () => {
    let calls = 0;
    const result = await waitFor(() => {
      calls++;
      expect(1 + 1).toBe(2);
      return 'done';
    });
    expect(result).toBe('done');
    expect(calls).toBe(1);
  });

  it('retries until the callback stops throwing', async () => {
    let calls = 0;
    const result = await waitFor(() => {
      calls++;
      if (calls < 3) throw new Error('not yet');
      return calls;
    });
    expect(result).toBe(3);
    expect(calls).toBe(3);
  });

  it('rejects when the ceiling is exceeded', async () => {
    await expect(
      waitFor(
        () => {
          throw new Error('never');
        },
        { timeout: 50, interval: 10 },
      ),
    ).rejects.toThrow();
  });

  it('honours an explicit timeout override', async () => {
    // Should resolve quickly with a callback that passes on attempt 2
    let n = 0;
    await expect(
      waitFor(
        () => {
          n++;
          if (n < 2) throw new Error('wait');
        },
        { timeout: 500, interval: 10 },
      ),
    ).resolves.toBeUndefined();
  });

  it('exports the correct default constants', () => {
    expect(DEFAULT_TIMEOUT_MS).toBe(10_000);
    expect(WIN32_TIMEOUT_MS).toBe(12_000);
    expect(DEFAULT_INTERVAL_MS).toBe(50);
  });

  it('defaultTimeout returns a positive integer', () => {
    const t = defaultTimeout();
    expect(t).toBeGreaterThan(0);
    expect(Number.isInteger(t)).toBe(true);
  });

  it('defaultTimeout returns WIN32_TIMEOUT_MS on win32 and DEFAULT_TIMEOUT_MS elsewhere', () => {
    const original = process.platform;
    // Vitest runs on the real platform; we just verify the branching logic.
    if (original === 'win32') {
      expect(defaultTimeout()).toBe(WIN32_TIMEOUT_MS);
    } else {
      expect(defaultTimeout()).toBe(DEFAULT_TIMEOUT_MS);
    }
  });

  it('passes through the return value from vi.waitFor', async () => {
    const obj = { x: 42 };
    const result = await waitFor(() => obj);
    expect(result).toBe(obj);
  });

  it('works with async callbacks', async () => {
    let ready = false;
    // Simulate async side-effect completing after one polling tick
    void (async () => {
      await new Promise<void>((r) => setTimeout(r, 60));
      ready = true;
    })();
    await waitFor(async () => {
      expect(ready).toBe(true);
    });
  });

  it('resolves a returning (non-throwing) callback to its return value', async () => {
    // Full delegation to vi.waitFor is proven by the retries/rejects tests;
    // this confirms the happy-path return type is preserved end-to-end.
    await expect(waitFor(() => 42)).resolves.toBe(42);
  });
});
