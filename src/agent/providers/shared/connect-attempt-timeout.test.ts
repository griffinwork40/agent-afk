/**
 * Per-address connect limit for model calls: value resolution, and proof that
 * the value reaches the real socket layer through {@link h1ModelFetch}.
 *
 * The wiring tests spy on `tls.connect` / `net.connect` (the functions undici
 * itself calls) and dial a loopback server that hangs up, so they need no
 * network, no certificate and no timing assumptions.
 */
import net, { type AddressInfo } from 'node:net';
import tls from 'node:tls';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_CONNECT_ATTEMPT_TIMEOUT_MS,
  connectAttemptTimeoutMs,
} from './connect-attempt-timeout.js';

const KEY = 'AFK_CONNECT_ATTEMPT_TIMEOUT_MS';
/** Node's flag accepts values past int32 that its own setter rejects, so clamp before restoring. */
const originalNodeDefault = Math.min(net.getDefaultAutoSelectFamilyAttemptTimeout(), 2 ** 31 - 1);
/** Pinned so the suite does not depend on the Node version or NODE_OPTIONS. */
const NODE_DEFAULT = 250;

beforeEach(() => {
  vi.stubEnv(KEY, undefined);
  net.setDefaultAutoSelectFamilyAttemptTimeout(NODE_DEFAULT);
});
afterEach(() => {
  net.setDefaultAutoSelectFamilyAttemptTimeout(originalNodeDefault);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
});

describe('connectAttemptTimeoutMs', () => {
  it('defaults to 2500 ms, past the ~1 s first SYN retransmit', () => {
    expect(DEFAULT_CONNECT_ATTEMPT_TIMEOUT_MS).toBe(2_500);
    expect(connectAttemptTimeoutMs()).toBe(2_500);
  });

  it.each([['4000', 4_000], ['250', 250], ['1500.9', 1_500], [' 3000 ', 3_000]])(
    'honours override %j', (raw, expected) => {
      vi.stubEnv(KEY, raw);
      expect(connectAttemptTimeoutMs()).toBe(expected);
    },
  );

  // Node throws ERR_OUT_OF_RANGE for 0, fractions and values past int32, which
  // would turn a typo into a failure of every model call.
  it.each(['', '  ', '0', '0.5', '-1', 'NaN', 'Infinity', 'abc'])('falls back on invalid %j', (raw) => {
    vi.stubEnv(KEY, raw);
    expect(connectAttemptTimeoutMs()).toBe(2_500);
  });

  it.each(['10001', '99999999999'])('clamps %s to the 10 s overall connect cap', (raw) => {
    vi.stubEnv(KEY, raw);
    expect(connectAttemptTimeoutMs()).toBe(10_000);
  });

  it('defers to a longer process-wide Node setting, unless explicitly overridden', () => {
    net.setDefaultAutoSelectFamilyAttemptTimeout(5_000);
    expect(connectAttemptTimeoutMs()).toBeUndefined();
    vi.stubEnv(KEY, '1000');
    expect(connectAttemptTimeoutMs()).toBe(1_000);
  });
});

describe('h1ModelFetch socket options', () => {
  let server: net.Server;
  beforeEach(async () => {
    server = net.createServer((socket) => { socket.on('error', () => {}); socket.destroy(); });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  });
  afterEach(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });

  /** Import fresh, set env only afterwards, dial, and return what undici passed down. */
  async function dial(scheme: 'https' | 'http', override?: string): Promise<Record<string, unknown>> {
    const { h1ModelFetch } = await import('./h1-fetch.js');
    vi.stubEnv(KEY, override);
    const spy = scheme === 'https' ? vi.spyOn(tls, 'connect') : vi.spyOn(net, 'connect');
    const { port } = server.address() as AddressInfo;
    await expect(h1ModelFetch(`${scheme}://127.0.0.1:${port}/`)).rejects.toThrow();
    expect(spy).toHaveBeenCalled();
    return spy.mock.calls[0]![0] as unknown as Record<string, unknown>;
  }

  it.each(['https', 'http'] as const)('passes the default to %s sockets', async (scheme) => {
    expect(await dial(scheme)).toMatchObject({ autoSelectFamilyAttemptTimeout: 2_500 });
  });

  it('reads the override at first use, because the CLI loads afk.env after its imports run', async () => {
    expect(await dial('https', '3200')).toMatchObject({ autoSelectFamilyAttemptTimeout: 3_200 });
  });

  it('passes nothing when Node is already set to wait longer', async () => {
    net.setDefaultAutoSelectFamilyAttemptTimeout(5_000);
    expect(await dial('https')).not.toHaveProperty('autoSelectFamilyAttemptTimeout');
  });

  it('keeps HTTP/1.1, default TLS verification and family selection', async () => {
    const options = await dial('https');
    expect(options['ALPNProtocols']).toEqual(['http/1.1']);
    expect(options).not.toHaveProperty('rejectUnauthorized');
    expect(options).not.toHaveProperty('autoSelectFamily');
  });

  it('leaves the process-wide default alone, so other clients are unaffected', async () => {
    await dial('https');
    expect(net.getDefaultAutoSelectFamilyAttemptTimeout()).toBe(NODE_DEFAULT);
  });
});
