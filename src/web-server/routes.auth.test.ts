/**
 * Tests for src/web-server/routes.auth.ts
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ServerResponse } from 'node:http';

// ---------------------------------------------------------------------------
// Mock sendJson from routes.js and auth-jwt.js before importing handlers
// ---------------------------------------------------------------------------

type SendJsonFn = (res: ServerResponse, status: number, body: unknown) => void;
let capturedSendJson: SendJsonFn;

vi.mock('./routes.js', () => ({
  sendJson: (res: ServerResponse, status: number, body: unknown) =>
    capturedSendJson(res, status, body),
}));

// We let signAccessToken and signRefreshToken run for real (they are pure crypto
// functions with no I/O), so we do NOT mock auth-jwt.js.

import { handleSignup, handleLogin, handleRefresh } from './routes.auth.js';
import type { UserStore, User, RefreshToken } from './user-store.js';

// ---------------------------------------------------------------------------
// Test doubles
// ---------------------------------------------------------------------------

type ResCapture = { status: number; body: unknown };

function makeResWithCapture(): { res: ServerResponse; get: () => ResCapture } {
  let result: ResCapture = { status: 0, body: null };
  capturedSendJson = (_res, status, body) => { result = { status, body }; };
  const res = {} as ServerResponse;
  return { res, get: () => result };
}

type StoreMock = {
  findByEmail: ReturnType<typeof vi.fn>;
  findById: ReturnType<typeof vi.fn>;
  createUser: ReturnType<typeof vi.fn>;
  validatePassword: ReturnType<typeof vi.fn>;
  storeRefreshToken: ReturnType<typeof vi.fn>;
  findRefreshToken: ReturnType<typeof vi.fn>;
  removeRefreshToken: ReturnType<typeof vi.fn>;
  rotateRefreshToken: ReturnType<typeof vi.fn>;
};

function makeStore(overrides: Partial<StoreMock> = {}): UserStore {
  const store: StoreMock = {
    findByEmail: vi.fn().mockReturnValue(undefined),
    findById: vi.fn().mockReturnValue(undefined),
    // createUser / storeRefreshToken / removeRefreshToken / rotateRefreshToken
    // are now async (return Promise) — mocks must resolve, not return sync values.
    createUser: vi.fn().mockResolvedValue({
      id: 'uid-001',
      email: 'new@example.com',
      passwordHash: 'hash',
      salt: 'salt',
      createdAt: new Date().toISOString(),
    } satisfies User),
    validatePassword: vi.fn().mockReturnValue(true),
    storeRefreshToken: vi.fn().mockResolvedValue(undefined),
    findRefreshToken: vi.fn().mockReturnValue(undefined),
    removeRefreshToken: vi.fn().mockResolvedValue(undefined),
    rotateRefreshToken: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
  return store as unknown as UserStore;
}

const JWT_SECRET = 'test-jwt-secret-at-least-32-chars-xx';

beforeEach(() => {
  capturedSendJson = vi.fn() as unknown as SendJsonFn;
  vi.clearAllMocks();
});

// ---------------------------------------------------------------------------
// handleSignup
// ---------------------------------------------------------------------------

describe('handleSignup', () => {
  it('creates user and returns 200 with tokens', async () => {
    const { res, get } = makeResWithCapture();
    const store = makeStore();
    await handleSignup(res, { email: 'new@example.com', password: 'password123' }, store, JWT_SECRET);
    expect(store.createUser).toHaveBeenCalledWith('new@example.com', 'password123');
    expect(store.storeRefreshToken).toHaveBeenCalledOnce();
    const body = get().body as Record<string, unknown>;
    expect(get().status).toBe(200);
    expect(typeof body['accessToken']).toBe('string');
    expect(typeof body['refreshToken']).toBe('string');
    expect(body['expiresIn']).toBe(3600);
    expect(body['user']).toMatchObject({ id: 'uid-001', email: 'new@example.com' });
  });

  it('returns 409 when email is already registered', async () => {
    const { res, get } = makeResWithCapture();
    const existing: User = {
      id: 'uid-existing',
      email: 'taken@example.com',
      passwordHash: 'h',
      salt: 's',
      createdAt: new Date().toISOString(),
    };
    const store = makeStore({ findByEmail: vi.fn().mockReturnValue(existing) });
    await handleSignup(res, { email: 'taken@example.com', password: 'password123' }, store, JWT_SECRET);
    expect(get().status).toBe(409);
    expect((get().body as Record<string, string>)['error']).toBe('conflict');
    expect(store.createUser).not.toHaveBeenCalled();
  });

  it('returns 400 when email is missing', () => {
    const { res, get } = makeResWithCapture();
    const store = makeStore();
    handleSignup(res, { password: 'pw' }, store, JWT_SECRET);
    expect(get().status).toBe(400);
    expect((get().body as Record<string, string>)['error']).toBe('bad_request');
  });

  it('returns 400 when email is empty string', () => {
    const { res, get } = makeResWithCapture();
    const store = makeStore();
    handleSignup(res, { email: '', password: 'pw' }, store, JWT_SECRET);
    expect(get().status).toBe(400);
  });

  it('returns 400 when password is missing', () => {
    const { res, get } = makeResWithCapture();
    const store = makeStore();
    handleSignup(res, { email: 'e@example.com' }, store, JWT_SECRET);
    expect(get().status).toBe(400);
    expect((get().body as Record<string, string>)['error']).toBe('bad_request');
  });

  it('returns 400 when password is empty string', () => {
    const { res, get } = makeResWithCapture();
    const store = makeStore();
    handleSignup(res, { email: 'e@example.com', password: '' }, store, JWT_SECRET);
    expect(get().status).toBe(400);
  });

  it('returns 400 when body is not an object', () => {
    const { res, get } = makeResWithCapture();
    const store = makeStore();
    handleSignup(res, 'not-an-object', store, JWT_SECRET);
    expect(get().status).toBe(400);
  });

  it('returns 400 when body is null', () => {
    const { res, get } = makeResWithCapture();
    const store = makeStore();
    handleSignup(res, null, store, JWT_SECRET);
    expect(get().status).toBe(400);
  });

  it('returns 400 when body is an array', () => {
    const { res, get } = makeResWithCapture();
    const store = makeStore();
    handleSignup(res, ['email@example.com', 'pw'], store, JWT_SECRET);
    expect(get().status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// handleLogin
// ---------------------------------------------------------------------------

describe('handleLogin', () => {
  const existingUser: User = {
    id: 'uid-login',
    email: 'login@example.com',
    passwordHash: 'hash',
    salt: 'salt',
    createdAt: new Date().toISOString(),
  };

  it('returns 200 with tokens for valid credentials', async () => {
    const { res, get } = makeResWithCapture();
    const store = makeStore({
      findByEmail: vi.fn().mockReturnValue(existingUser),
      validatePassword: vi.fn().mockReturnValue(true),
    });
    await handleLogin(res, { email: 'login@example.com', password: 'correct' }, store, JWT_SECRET);
    expect(get().status).toBe(200);
    const body = get().body as Record<string, unknown>;
    expect(typeof body['accessToken']).toBe('string');
    expect(typeof body['refreshToken']).toBe('string');
    expect(body['user']).toMatchObject({ id: 'uid-login', email: 'login@example.com' });
  });

  it('stores a refresh token on success', () => {
    const { res } = makeResWithCapture();
    const store = makeStore({
      findByEmail: vi.fn().mockReturnValue(existingUser),
      validatePassword: vi.fn().mockReturnValue(true),
    });
    handleLogin(res, { email: 'login@example.com', password: 'correct' }, store, JWT_SECRET);
    expect(store.storeRefreshToken).toHaveBeenCalledOnce();
  });

  it('returns 401 for wrong password', () => {
    const { res, get } = makeResWithCapture();
    const store = makeStore({
      findByEmail: vi.fn().mockReturnValue(existingUser),
      validatePassword: vi.fn().mockReturnValue(false),
    });
    handleLogin(res, { email: 'login@example.com', password: 'wrong' }, store, JWT_SECRET);
    expect(get().status).toBe(401);
    expect((get().body as Record<string, string>)['error']).toBe('unauthorized');
  });

  it('returns 401 when email is not registered', () => {
    const { res, get } = makeResWithCapture();
    const store = makeStore({ findByEmail: vi.fn().mockReturnValue(undefined) });
    handleLogin(res, { email: 'ghost@example.com', password: 'pw' }, store, JWT_SECRET);
    expect(get().status).toBe(401);
  });

  it('returns 400 when email is missing', () => {
    const { res, get } = makeResWithCapture();
    const store = makeStore();
    handleLogin(res, { password: 'pw' }, store, JWT_SECRET);
    expect(get().status).toBe(400);
  });

  it('returns 400 when password is missing', () => {
    const { res, get } = makeResWithCapture();
    const store = makeStore();
    handleLogin(res, { email: 'e@example.com' }, store, JWT_SECRET);
    expect(get().status).toBe(400);
  });

  it('returns 400 when body is not an object', () => {
    const { res, get } = makeResWithCapture();
    const store = makeStore();
    handleLogin(res, 42, store, JWT_SECRET);
    expect(get().status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// handleRefresh
// ---------------------------------------------------------------------------

describe('handleRefresh', () => {
  const userId = 'uid-refresh';
  const userEmail = 'refresh@example.com';
  const rawToken = 'r'.repeat(128);
  const futureExpiry = new Date(Date.now() + 3_600_000).toISOString();

  const storedToken: RefreshToken = {
    token: rawToken,
    userId,
    expiresAt: futureExpiry,
  };

  function makeRefreshStore(): UserStore {
    return makeStore({
      findRefreshToken: vi.fn().mockReturnValue(storedToken),
      removeRefreshToken: vi.fn(),
      findById: vi.fn().mockReturnValue({ id: userId, email: userEmail }),
    });
  }

  it('rotates tokens and returns 200 for a valid refresh token', async () => {
    const { res, get } = makeResWithCapture();
    const store = makeRefreshStore();
    await handleRefresh(res, { refreshToken: rawToken }, store, JWT_SECRET);
    // Rotation now uses rotateRefreshToken (atomic: add-then-remove in one op).
    expect(store.rotateRefreshToken).toHaveBeenCalledOnce();
    const [oldArg, , newArg] = (store.rotateRefreshToken as ReturnType<typeof vi.fn>).mock.calls[0] as [string, string, string];
    expect(oldArg).toBe(rawToken);
    expect(newArg).not.toBe(rawToken);
    const body = get().body as Record<string, unknown>;
    expect(get().status).toBe(200);
    expect(typeof body['accessToken']).toBe('string');
    expect(typeof body['refreshToken']).toBe('string');
    expect(body['refreshToken']).not.toBe(rawToken);
  });

  it('returns 401 for an unknown refresh token', () => {
    const { res, get } = makeResWithCapture();
    const store = makeStore({ findRefreshToken: vi.fn().mockReturnValue(undefined) });
    handleRefresh(res, { refreshToken: 'unknown-token' }, store, JWT_SECRET);
    expect(get().status).toBe(401);
    expect((get().body as Record<string, string>)['error']).toBe('unauthorized');
  });

  it('returns 401 and removes expired token', async () => {
    const { res, get } = makeResWithCapture();
    const expiredToken: RefreshToken = {
      token: rawToken,
      userId,
      expiresAt: new Date(Date.now() - 1000).toISOString(), // in the past
    };
    const store = makeStore({
      findRefreshToken: vi.fn().mockReturnValue(expiredToken),
      removeRefreshToken: vi.fn().mockResolvedValue(undefined),
    });
    await handleRefresh(res, { refreshToken: rawToken }, store, JWT_SECRET);
    expect(get().status).toBe(401);
    expect(store.removeRefreshToken).toHaveBeenCalledWith(rawToken);
  });

  it('returns 400 when refreshToken field is missing', () => {
    const { res, get } = makeResWithCapture();
    const store = makeStore();
    handleRefresh(res, {}, store, JWT_SECRET);
    expect(get().status).toBe(400);
    expect((get().body as Record<string, string>)['error']).toBe('bad_request');
  });

  it('returns 400 when refreshToken is empty string', () => {
    const { res, get } = makeResWithCapture();
    const store = makeStore();
    handleRefresh(res, { refreshToken: '' }, store, JWT_SECRET);
    expect(get().status).toBe(400);
  });

  it('returns 400 when body is not an object', () => {
    const { res, get } = makeResWithCapture();
    const store = makeStore();
    handleRefresh(res, null, store, JWT_SECRET);
    expect(get().status).toBe(400);
  });

  it('returns 401 when user is not found after token lookup', async () => {
    const { res, get } = makeResWithCapture();
    // Token exists but findById returns undefined
    const store = makeStore({
      findRefreshToken: vi.fn().mockReturnValue(storedToken),
      removeRefreshToken: vi.fn().mockResolvedValue(undefined),
      findById: vi.fn().mockReturnValue(undefined),
    });
    await handleRefresh(res, { refreshToken: rawToken }, store, JWT_SECRET);
    expect(get().status).toBe(401);
  });
});
