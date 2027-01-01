/**
 * Tests for src/web-server/server.dispatch-error.ts
 *
 * Verifies that sendDispatchError handles headersSent, writableEnded,
 * HttpError, RequestAbortedError, and unknown errors correctly.
 */

import { describe, it, expect, vi } from 'vitest';
import type { ServerResponse } from 'node:http';
import { HttpError, RequestAbortedError } from './http-error.js';
import { sendDispatchError } from './server.dispatch-error.js';

function makeRes(opts: { headersSent?: boolean; writableEnded?: boolean } = {}): {
  res: ServerResponse;
  ended: () => boolean;
  written: () => Array<[number, unknown]>;
} {
  let ended = false;
  const writes: Array<[number, unknown]> = [];
  const res = {
    headersSent: opts.headersSent ?? false,
    writableEnded: opts.writableEnded ?? false,
    end() { ended = true; },
    writeHead(s: number) { writes.push([s, undefined]); },
  } as unknown as ServerResponse;
  // Patch writeHead to capture status + body via end
  const origEnd = (res as unknown as { end: (p?: string) => void }).end.bind(res);
  (res as unknown as { end: (p?: string) => void }).end = (payload?: string) => {
    if (payload) {
      const last = writes[writes.length - 1];
      if (last) last[1] = JSON.parse(payload) as unknown;
    }
    ended = true;
    origEnd(payload);
  };
  return { res, ended: () => ended, written: () => writes };
}

describe('sendDispatchError', () => {
  it('calls res.end() without writing when RequestAbortedError and !writableEnded', () => {
    const { res, ended } = makeRes({ writableEnded: false });
    sendDispatchError(res, new RequestAbortedError());
    expect(ended()).toBe(true);
  });

  it('skips res.end() when RequestAbortedError and writableEnded', () => {
    const { res, ended } = makeRes({ writableEnded: true });
    sendDispatchError(res, new RequestAbortedError());
    expect(ended()).toBe(false);
  });

  it('calls res.end() when headersSent and !writableEnded', () => {
    const { res, ended } = makeRes({ headersSent: true, writableEnded: false });
    sendDispatchError(res, new Error('something'));
    expect(ended()).toBe(true);
  });

  it('skips res.end() when headersSent and writableEnded', () => {
    const { res, ended } = makeRes({ headersSent: true, writableEnded: true });
    sendDispatchError(res, new Error('something'));
    expect(ended()).toBe(false);
  });

  it('sends the HttpError status and envelope when headers not yet sent', () => {
    let capturedStatus = 0;
    let capturedBody: unknown;
    const res = {
      headersSent: false,
      writableEnded: false,
      writeHead(s: number) { capturedStatus = s; },
      end(payload: string) { capturedBody = JSON.parse(payload) as unknown; },
    } as unknown as ServerResponse;
    sendDispatchError(res, new HttpError(422, { error: 'bad', message: 'nope' }));
    expect(capturedStatus).toBe(422);
    expect(capturedBody).toMatchObject({ error: 'bad', message: 'nope' });
  });

  it('sends 500 and logs for unknown errors when headers not yet sent', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    let capturedStatus = 0;
    const res = {
      headersSent: false,
      writableEnded: false,
      writeHead(s: number) { capturedStatus = s; },
      end() {},
    } as unknown as ServerResponse;
    const err = new Error('disk gone');
    sendDispatchError(res, err);
    expect(capturedStatus).toBe(500);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('[web]'), err);
    log.mockRestore();
  });
});
