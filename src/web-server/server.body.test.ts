/**
 * Tests for src/web-server/server.body.ts
 *
 * Exercises readBody edge cases: empty body, oversized body,
 * invalid JSON sentinel, and valid JSON.
 */

import { describe, it, expect } from 'vitest';
import { Readable } from 'node:stream';
import type { IncomingMessage } from 'node:http';
import { readBody } from './server.body.js';
import { HttpError } from './http-error.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Wrap an async iterable of chunks as a minimal IncomingMessage stand-in. */
function makeReq(chunks: Buffer[]): IncomingMessage {
  const r = Readable.from(
    (async function* () {
      for (const chunk of chunks) yield chunk;
    })(),
  );
  return r as unknown as IncomingMessage;
}

// ---------------------------------------------------------------------------
// readBody — edge cases
// ---------------------------------------------------------------------------

describe('readBody', () => {
  it('returns undefined for an empty body', async () => {
    const result = await readBody(makeReq([]));
    expect(result).toBeUndefined();
  });

  it('returns parsed JSON for a valid JSON body', async () => {
    const body = JSON.stringify({ hello: 'world', n: 42 });
    const result = await readBody(makeReq([Buffer.from(body)]));
    expect(result).toEqual({ hello: 'world', n: 42 });
  });

  it('returns the _parseError sentinel for invalid JSON', async () => {
    const result = await readBody(makeReq([Buffer.from('not json {{{')]));
    expect(result).toMatchObject({ _parseError: true, message: 'invalid JSON' });
  });

  it('throws an HttpError(413) when the body exceeds MAX_BODY_BYTES (1 MB)', async () => {
    // Stream 1 MB + 1 byte in a single chunk.
    const oversized = Buffer.alloc(1_000_001, 0x61); // 'a' × 1_000_001
    const err = await readBody(makeReq([oversized])).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).status).toBe(413);
    expect((err as HttpError).envelope.error).toBe('payload_too_large');
    expect((err as HttpError).envelope.message).toMatch(/1,000,000/);
  });

  it('accumulates multiple chunks before parsing', async () => {
    const part1 = Buffer.from('{"key":');
    const part2 = Buffer.from('"value"}');
    const result = await readBody(makeReq([part1, part2]));
    expect(result).toEqual({ key: 'value' });
  });
});
