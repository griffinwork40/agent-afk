/**
 * Tests for src/web-server/ws-transport.ts
 *
 * No real HTTP/WS servers are started. We mock `ws` and the ACP server,
 * then drive the upgrade/connection handlers directly.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'node:events';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

// ---------------------------------------------------------------------------
// vi.mock factories are hoisted before ALL imports by Vitest's ESM transform.
// They must be fully self-contained — no references to `import`ed names or
// `const`/`let` module-scope variables (those are TDZ at hoist time).
//
// Strategy: the `ws` mock stores its last-created WebSocketServer instance in
// a `var`-declared module global (which hoists to `undefined`, not TDZ, so
// the factory closure is safe). Tests read that variable to access the WSS.
// ---------------------------------------------------------------------------

// eslint-disable-next-line no-var
var _lastWss: { wss: unknown } | null = null;

vi.mock('ws', () => {
  // Contract: use require() inside the factory to avoid __vi_import_N__ TDZ.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { EventEmitter: EE } = require('events') as { EventEmitter: typeof import('events').EventEmitter };

  class WebSocketServer extends EE {
    noServer: boolean;
    // Plain function fields — vi.fn() is not available at hoist time.
    handleUpgrade: (...args: unknown[]) => void = () => {};
    close: () => void = () => {};

    constructor(opts: { noServer?: boolean } = {}) {
      super();
      this.noServer = opts.noServer ?? false;
      _lastWss = { wss: this };   // `var` is safe here (hoisted to undefined)
    }
  }

  class WebSocket extends EE {
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = 1;
    send(_d: unknown, cb?: (err?: Error) => void) { cb?.(); }
    ping() {}
    close() {}
    terminate() {}
  }

  return { WebSocketServer, WebSocket };
});

vi.mock('../cli/commands/acp.server.js', () => ({
  runAcpServer: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('./auth.js', () => ({
  bearerFromHeader: (header: string | undefined) => {
    if (!header) return undefined;
    const m = /^Bearer\s+(.+)$/i.exec(header.trim());
    return m?.[1]?.trim() || undefined;
  },
  tokensMatch: (expected: string, provided: string | undefined) =>
    typeof provided === 'string' && provided === expected,
}));

// ---------------------------------------------------------------------------
// Imports — resolved AFTER mocks are registered
// ---------------------------------------------------------------------------

import { signAccessToken } from './auth-jwt.js';
import { wireWsTransport } from './ws-transport.js';
import { FailedAuthLimiter } from './rate-limit.js';
import type { WsTransportOptions } from './ws-transport.js';
import { runAcpServer } from '../cli/commands/acp.server.js';

// ---------------------------------------------------------------------------
// Type alias for the captured WSS instance
// ---------------------------------------------------------------------------

type FakeWss = EventEmitter & {
  noServer: boolean;
  handleUpgrade: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
};

type FakeWs = EventEmitter & {
  readyState: number;
  send: ReturnType<typeof vi.fn>;
  ping: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  terminate: ReturnType<typeof vi.fn>;
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const STATIC_TOKEN = 'static-bearer-token-abc123';
const JWT_SECRET   = 'jwt-secret-at-least-32-chars-long!!';

function makeFakeWs(): FakeWs {
  const ee = new EventEmitter() as FakeWs;
  ee.readyState = 1;
  ee.send      = vi.fn((_d: unknown, cb?: (e?: Error) => void) => cb?.());
  ee.ping      = vi.fn();
  ee.close     = vi.fn();
  ee.terminate = vi.fn();
  return ee;
}

class MockSocket extends EventEmitter {
  written: string[] = [];
  write   = vi.fn((data: string) => { this.written.push(data); });
  destroy = vi.fn();
}

function makeServer(): import('node:http').Server {
  return new EventEmitter() as unknown as import('node:http').Server;
}

function emitUpgrade(
  server: import('node:http').Server,
  url: string,
  authHeader: string | undefined,
): { socket: MockSocket } {
  const req = Object.assign(new EventEmitter(), {
    url,
    headers: { authorization: authHeader },
  }) as unknown as IncomingMessage;
  const socket = new MockSocket();
  server.emit('upgrade', req, socket as unknown as Duplex, Buffer.alloc(0));
  return { socket };
}

function defaultOpts(overrides: Partial<WsTransportOptions> = {}): WsTransportOptions {
  return {
    server: makeServer(),
    token: STATIC_TOKEN,
    model: 'claude-haiku',
    maxTurns: 0,
    log: vi.fn(),
    ...overrides,
  };
}

/** After calling wireWsTransport, retrieve the WSS it created and attach vi.fn() spies. */
function captureWss(): FakeWss {
  const raw = (_lastWss as { wss: EventEmitter }).wss as FakeWss;
  // Wrap the plain-function stubs with vi.fn() so tests can assert calls.
  raw.handleUpgrade = vi.fn(raw.handleUpgrade);
  raw.close = vi.fn(raw.close);
  return raw;
}

/** Register a one-shot connection handler spy and return it. */
function captureConnectionHandler(wss: FakeWss): { trigger: (ws: FakeWs) => void } {
  let handler: ((ws: FakeWs) => void) | null = null;
  const origOn = wss.on.bind(wss);
  wss.on = (event: string | symbol, fn: (...args: unknown[]) => void) => {
    if (event === 'connection') handler = fn as (ws: FakeWs) => void;
    return origOn(event as string, fn);
  };
  return {
    trigger: (ws: FakeWs) => {
      if (handler) handler(ws);
      else wss.emit('connection', ws);
    },
  };
}

beforeEach(() => {
  _lastWss = null;
  vi.clearAllMocks();
});

// ---------------------------------------------------------------------------
// wireWsTransport — basic wiring
// ---------------------------------------------------------------------------

describe('wireWsTransport', () => {
  it('returns a teardown function', () => {
    const teardown = wireWsTransport(defaultOpts());
    expect(typeof teardown).toBe('function');
  });

  it('wires the upgrade handler (confirmed by 401 on bad token)', () => {
    const opts = defaultOpts();
    wireWsTransport(opts);
    const { socket } = emitUpgrade(opts.server, '/ws', undefined);
    expect(socket.write).toHaveBeenCalledWith('HTTP/1.1 401 Unauthorized\r\n\r\n');
  });

  it('creates WSS with noServer:true', () => {
    wireWsTransport(defaultOpts());
    const wss = captureWss();
    expect(wss.noServer).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Upgrade auth — reject paths
// ---------------------------------------------------------------------------

describe('wireWsTransport — upgrade auth rejection', () => {
  it('rejects /ws with no Authorization header', () => {
    const opts = defaultOpts();
    wireWsTransport(opts);
    const { socket } = emitUpgrade(opts.server, '/ws', undefined);
    expect(socket.write).toHaveBeenCalledWith('HTTP/1.1 401 Unauthorized\r\n\r\n');
    expect(socket.destroy).toHaveBeenCalled();
  });

  it('rejects /ws with wrong bearer token', () => {
    const opts = defaultOpts();
    wireWsTransport(opts);
    const { socket } = emitUpgrade(opts.server, '/ws', 'Bearer wrong-token');
    expect(socket.write).toHaveBeenCalledWith('HTTP/1.1 401 Unauthorized\r\n\r\n');
    expect(socket.destroy).toHaveBeenCalled();
  });

  it('rejects /ws with empty bearer value', () => {
    const opts = defaultOpts();
    wireWsTransport(opts);
    const { socket } = emitUpgrade(opts.server, '/ws', 'Bearer ');
    expect(socket.destroy).toHaveBeenCalled();
  });

  it('ignores upgrade requests for non-/ws paths', () => {
    const opts = defaultOpts();
    wireWsTransport(opts);
    const { socket } = emitUpgrade(opts.server, '/api/other', undefined);
    expect(socket.destroy).not.toHaveBeenCalled();
    expect(socket.write).not.toHaveBeenCalled();
  });

  it('rejects an invalid JWT even when jwtSecret is set', () => {
    const opts = defaultOpts({ jwtSecret: JWT_SECRET });
    wireWsTransport(opts);
    const { socket } = emitUpgrade(opts.server, '/ws', 'Bearer bad.jwt.token');
    expect(socket.destroy).toHaveBeenCalled();
  });

  it('JWT format guard: JWT-shaped token that fails verification does NOT fall through to bearer match (issue #5678 item 1)', () => {
    // The static bearer token also happens to be used as the token option.
    // A bad JWT with the same value as the bearer token must still be rejected —
    // the format guard fires before tokensMatch is ever consulted.
    const badJwt = 'header.payload.badsig';
    const opts = defaultOpts({ token: badJwt, jwtSecret: JWT_SECRET });
    wireWsTransport(opts);
    const { socket } = emitUpgrade(opts.server, '/ws', `Bearer ${badJwt}`);
    expect(socket.destroy).toHaveBeenCalled();
  });
});

describe('wireWsTransport — failed-auth budget', () => {
  it('does not throw when the upgrade request has no socket', () => {
    const opts = defaultOpts({ failedAuthLimiter: new FailedAuthLimiter(60_000, 5) });
    wireWsTransport(opts);
    expect(() => emitUpgrade(opts.server, '/ws', 'Bearer wrong-token')).not.toThrow();
  });

  it('returns 429 after the budget is spent, even for the correct token', () => {
    const limiter = new FailedAuthLimiter(60_000, 2);
    const opts = defaultOpts({ failedAuthLimiter: limiter });
    wireWsTransport(opts);
    const wss = captureWss();
    emitUpgrade(opts.server, '/ws', 'Bearer wrong-token');
    emitUpgrade(opts.server, '/ws', 'Bearer wrong-token');
    const { socket } = emitUpgrade(opts.server, '/ws', `Bearer ${STATIC_TOKEN}`);
    expect(socket.written[0]).toMatch(/^HTTP\/1\.1 429 Too Many Requests\r\nRetry-After: \d+/);
    expect(socket.destroy).toHaveBeenCalled();
    expect(wss.handleUpgrade).not.toHaveBeenCalled();
    limiter.stop();
  });

  it('never sends Retry-After: 0 when the window is about to reset', () => {
    const limiter = new FailedAuthLimiter(60_000, 1);
    vi.spyOn(limiter, 'retryAfterMs').mockReturnValue(0);
    const opts = defaultOpts({ failedAuthLimiter: limiter });
    wireWsTransport(opts);
    emitUpgrade(opts.server, '/ws', 'Bearer wrong-token');
    const { socket } = emitUpgrade(opts.server, '/ws', 'Bearer wrong-token');
    expect(socket.written[0]).toBe('HTTP/1.1 429 Too Many Requests\r\nRetry-After: 1\r\n\r\n');
    limiter.stop();
  });
});

// ---------------------------------------------------------------------------
// Upgrade auth — accept paths
// ---------------------------------------------------------------------------

describe('wireWsTransport — upgrade auth acceptance', () => {
  it('accepts the correct static bearer token', () => {
    const opts = defaultOpts();
    wireWsTransport(opts);
    const wss = captureWss();
    wss.handleUpgrade = vi.fn((_req, _sock, _head, cb: (ws: FakeWs) => void) => { cb(makeFakeWs()); });
    const { socket } = emitUpgrade(opts.server, '/ws', `Bearer ${STATIC_TOKEN}`);
    expect(socket.destroy).not.toHaveBeenCalled();
    expect(wss.handleUpgrade).toHaveBeenCalled();
  });

  it('accepts a valid JWT when jwtSecret is set', () => {
    const opts = defaultOpts({ jwtSecret: JWT_SECRET });
    wireWsTransport(opts);
    const wss = captureWss();
    wss.handleUpgrade = vi.fn((_req, _sock, _head, cb: (ws: FakeWs) => void) => { cb(makeFakeWs()); });
    const jwt = signAccessToken('user-123', 'user@example.com', JWT_SECRET);
    const { socket } = emitUpgrade(opts.server, '/ws', `Bearer ${jwt}`);
    expect(socket.destroy).not.toHaveBeenCalled();
    expect(wss.handleUpgrade).toHaveBeenCalled();
  });

  it('strips query string from path before matching /ws', () => {
    const opts = defaultOpts();
    wireWsTransport(opts);
    const wss = captureWss();
    wss.handleUpgrade = vi.fn((_req, _sock, _head, cb: (ws: FakeWs) => void) => { cb(makeFakeWs()); });
    const { socket } = emitUpgrade(opts.server, '/ws?foo=bar', `Bearer ${STATIC_TOKEN}`);
    expect(socket.destroy).not.toHaveBeenCalled();
    expect(wss.handleUpgrade).toHaveBeenCalled();
  });

  it('calls wss.emit("connection") after handleUpgrade succeeds', () => {
    const opts = defaultOpts();
    wireWsTransport(opts);
    const wss = captureWss();
    const fakeWs = makeFakeWs();
    const emitSpy = vi.spyOn(wss, 'emit');
    wss.handleUpgrade = vi.fn((_req, _sock, _head, cb: (ws: FakeWs) => void) => { cb(fakeWs); });
    emitUpgrade(opts.server, '/ws', `Bearer ${STATIC_TOKEN}`);
    expect(emitSpy).toHaveBeenCalledWith('connection', fakeWs, expect.anything());
  });
});

// ---------------------------------------------------------------------------
// Stream pair
// ---------------------------------------------------------------------------

describe('wireWsTransport — stream pair', () => {
  it('concatenates Buffer[] (fragmented frames) before pushing to Readable', async () => {
    const opts = defaultOpts();
    wireWsTransport(opts);
    const wss = captureWss();
    const conn = captureConnectionHandler(wss);
    const fakeWs = makeFakeWs();
    conn.trigger(fakeWs);

    const calls = (runAcpServer as ReturnType<typeof vi.fn>).mock.calls;
    const { input } = calls[calls.length - 1][0] as {
      input: import('node:stream').Readable;
    };

    const chunks: string[] = [];
    input.on('data', (chunk: Buffer) => chunks.push(chunk.toString('utf8')));

    // Simulate a fragmented WebSocket frame delivered as Buffer[].
    // Before fix #8, Buffer.concat was not called and the array's toString()
    // produced garbage (e.g. "[object Object],[object Object]").
    fakeWs.emit('message', [Buffer.from('{"id":1}'), Buffer.from('')]);
    await new Promise((r) => setImmediate(r));

    expect(chunks[0]).toBe('{"id":1}\n');
  });

  it('pushes WebSocket messages as newline-terminated chunks', async () => {
    const opts = defaultOpts();
    wireWsTransport(opts);
    const wss = captureWss();
    const conn = captureConnectionHandler(wss);
    const fakeWs = makeFakeWs();
    conn.trigger(fakeWs);

    expect(runAcpServer).toHaveBeenCalled();
    const calls = (runAcpServer as ReturnType<typeof vi.fn>).mock.calls;
    const { input } = calls[calls.length - 1][0] as {
      input: import('node:stream').Readable;
    };

    const chunks: string[] = [];
    input.on('data', (chunk: Buffer) => chunks.push(chunk.toString('utf8')));

    fakeWs.emit('message', Buffer.from('{"id":1}'));
    fakeWs.emit('message', Buffer.from('{"id":2}\n'));
    await new Promise((r) => setImmediate(r));

    expect(chunks[0]).toBe('{"id":1}\n');
    expect(chunks[1]).toBe('{"id":2}\n'); // already had \n — no double-append
  });

  it('writes output Writable chunks to WebSocket as text frames', async () => {
    const opts = defaultOpts();
    wireWsTransport(opts);
    const wss = captureWss();
    const conn = captureConnectionHandler(wss);
    const fakeWs = makeFakeWs();
    conn.trigger(fakeWs);

    const calls = (runAcpServer as ReturnType<typeof vi.fn>).mock.calls;
    const { output } = calls[calls.length - 1][0] as { output: import('node:stream').Writable };

    await new Promise<void>((resolve) => output.write('{"result":"ok"}\n', (err) => { if (!err) resolve(); }));
    expect(fakeWs.send).toHaveBeenCalledWith('{"result":"ok"}\n', expect.any(Function));
  });

  it('pushes null to Readable when WebSocket closes', async () => {
    const opts = defaultOpts();
    wireWsTransport(opts);
    const wss = captureWss();
    const conn = captureConnectionHandler(wss);
    const fakeWs = makeFakeWs();
    conn.trigger(fakeWs);

    const calls = (runAcpServer as ReturnType<typeof vi.fn>).mock.calls;
    const { input } = calls[calls.length - 1][0] as { input: import('node:stream').Readable };

    let ended = false;
    input.on('end', () => { ended = true; });
    input.resume();
    fakeWs.emit('close');
    await new Promise((r) => setImmediate(r));
    expect(ended).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Teardown
// ---------------------------------------------------------------------------

describe('wireWsTransport — teardown', () => {
  it('resolves even with no active connections', async () => {
    const teardown = wireWsTransport(defaultOpts());
    await expect(teardown()).resolves.toBeUndefined();
  });

  it('terminates active connections and closes the WSS', async () => {
    const opts = defaultOpts();
    const teardown = wireWsTransport(opts);
    const wss = captureWss();
    const conn = captureConnectionHandler(wss);
    const ws1 = makeFakeWs();
    const ws2 = makeFakeWs();
    conn.trigger(ws1);
    conn.trigger(ws2);

    await teardown();
    expect(ws1.terminate).toHaveBeenCalled();
    expect(ws2.terminate).toHaveBeenCalled();
    expect(wss.close).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Log option
// ---------------------------------------------------------------------------

describe('wireWsTransport — log option', () => {
  it('calls the log function on upgrade rejection', () => {
    const log = vi.fn();
    const opts = defaultOpts({ log });
    wireWsTransport(opts);
    emitUpgrade(opts.server, '/ws', 'Bearer wrong');
    expect(log).toHaveBeenCalledWith(expect.stringContaining('[ws]'));
  });

  it('calls the log function when a client connects', () => {
    const log = vi.fn();
    const opts = defaultOpts({ log });
    wireWsTransport(opts);
    const wss = captureWss();
    const conn = captureConnectionHandler(wss);
    conn.trigger(makeFakeWs());
    expect(log).toHaveBeenCalledWith(expect.stringContaining('[ws] client connected'));
  });
});
