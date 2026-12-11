/**
 * Tests for src/web-server/user-store.ts
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

// ---------------------------------------------------------------------------
// Mock env and paths before importing the module under test
// ---------------------------------------------------------------------------

let mockUserStorePath: string | undefined = undefined;

vi.mock('../config/env.js', () => ({
  env: new Proxy({} as Record<string, string | undefined>, {
    get(_target, prop: string) {
      if (prop === 'AFK_USER_STORE_PATH') return mockUserStorePath;
      return undefined;
    },
  }),
}));

vi.mock('../paths.js', () => ({
  getAfkStateDir: () => path.join(os.tmpdir(), 'afk-user-store-test-state'),
}));

vi.mock('../utils/atomic-write.js', () => ({
  atomicWriteFile: (filePath: string, content: string) => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content, 'utf-8');
  },
}));

import { UserStore, defaultUserStorePath } from './user-store.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

let storeFile: string;

function uniqueStorePath(): string {
  return path.join(os.tmpdir(), `afk-user-store-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
}

beforeEach(() => {
  mockUserStorePath = undefined;
  storeFile = uniqueStorePath();
});

function cleanup(p: string): void {
  try { fs.unlinkSync(p); } catch { /* ignore */ }
}

// ---------------------------------------------------------------------------
// defaultUserStorePath
// ---------------------------------------------------------------------------

describe('defaultUserStorePath', () => {
  it('uses AFK_USER_STORE_PATH override when set', () => {
    mockUserStorePath = '/custom/path/users.json';
    expect(defaultUserStorePath()).toBe('/custom/path/users.json');
  });

  it('falls back to <stateDir>/users.json when env is unset', () => {
    mockUserStorePath = undefined;
    const result = defaultUserStorePath();
    expect(result).toContain('users.json');
    expect(path.isAbsolute(result)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// UserStore.createUser
// ---------------------------------------------------------------------------

describe('UserStore.createUser', () => {
  it('returns a user with all required fields', async () => {
    const store = new UserStore(storeFile);
    const user = await store.createUser('alice@example.com', 'hunter2');
    expect(typeof user.id).toBe('string');
    expect(user.id.length).toBeGreaterThan(0);
    expect(user.email).toBe('alice@example.com');
    expect(typeof user.passwordHash).toBe('string');
    expect(user.passwordHash.length).toBeGreaterThan(0);
    expect(typeof user.salt).toBe('string');
    expect(user.salt.length).toBeGreaterThan(0);
    expect(typeof user.createdAt).toBe('string');
    cleanup(storeFile);
  });

  it('persists to the file', async () => {
    const store = new UserStore(storeFile);
    await store.createUser('bob@example.com', 'pass');
    expect(fs.existsSync(storeFile)).toBe(true);
    const raw = JSON.parse(fs.readFileSync(storeFile, 'utf-8')) as { users: unknown[] };
    expect(raw.users.length).toBe(1);
    cleanup(storeFile);
  });

  it('accumulates multiple users', async () => {
    const store = new UserStore(storeFile);
    await store.createUser('a@example.com', 'pass1');
    await store.createUser('b@example.com', 'pass2');
    const raw = JSON.parse(fs.readFileSync(storeFile, 'utf-8')) as { users: unknown[] };
    expect(raw.users.length).toBe(2);
    cleanup(storeFile);
  });

  it('assigns unique ids to each user', async () => {
    const store = new UserStore(storeFile);
    const u1 = await store.createUser('x@example.com', 'p1');
    const u2 = await store.createUser('y@example.com', 'p2');
    expect(u1.id).not.toBe(u2.id);
    cleanup(storeFile);
  });

  it('does not store the plaintext password', async () => {
    const store = new UserStore(storeFile);
    const user = await store.createUser('c@example.com', 'secret123');
    const raw = fs.readFileSync(storeFile, 'utf-8');
    expect(raw).not.toContain('secret123');
    expect(user.passwordHash).not.toBe('secret123');
    cleanup(storeFile);
  });
});

// ---------------------------------------------------------------------------
// UserStore.findByEmail
// ---------------------------------------------------------------------------

describe('UserStore.findByEmail', () => {
  it('returns the user for a known email', async () => {
    const store = new UserStore(storeFile);
    await store.createUser('found@example.com', 'pw');
    const user = store.findByEmail('found@example.com');
    expect(user).toBeDefined();
    expect(user?.email).toBe('found@example.com');
    cleanup(storeFile);
  });

  it('returns undefined for an unknown email', async () => {
    const store = new UserStore(storeFile);
    await store.createUser('real@example.com', 'pw');
    expect(store.findByEmail('ghost@example.com')).toBeUndefined();
    cleanup(storeFile);
  });

  it('returns undefined when file does not exist', () => {
    const store = new UserStore(uniqueStorePath());
    expect(store.findByEmail('anyone@example.com')).toBeUndefined();
  });

  it('is case-sensitive', async () => {
    const store = new UserStore(storeFile);
    await store.createUser('Case@example.com', 'pw');
    expect(store.findByEmail('case@example.com')).toBeUndefined();
    cleanup(storeFile);
  });
});

// ---------------------------------------------------------------------------
// UserStore.validatePassword
// ---------------------------------------------------------------------------

describe('UserStore.validatePassword', () => {
  it('returns true for the correct password', async () => {
    const store = new UserStore(storeFile);
    const user = await store.createUser('v@example.com', 'correct-pass');
    expect(store.validatePassword(user, 'correct-pass')).toBe(true);
    cleanup(storeFile);
  });

  it('returns false for a wrong password', async () => {
    const store = new UserStore(storeFile);
    const user = await store.createUser('v2@example.com', 'correct-pass');
    expect(store.validatePassword(user, 'wrong-pass')).toBe(false);
    cleanup(storeFile);
  });

  it('returns false for an empty string', async () => {
    const store = new UserStore(storeFile);
    const user = await store.createUser('v3@example.com', 'correct-pass');
    expect(store.validatePassword(user, '')).toBe(false);
    cleanup(storeFile);
  });

  it('two users with the same password have different hashes (different salts)', async () => {
    const store = new UserStore(storeFile);
    const u1 = await store.createUser('s1@example.com', 'samepassword');
    const u2 = await store.createUser('s2@example.com', 'samepassword');
    expect(u1.passwordHash).not.toBe(u2.passwordHash);
    expect(u1.salt).not.toBe(u2.salt);
    cleanup(storeFile);
  });
});

// ---------------------------------------------------------------------------
// Refresh token operations
// ---------------------------------------------------------------------------

describe('UserStore — refresh tokens', () => {
  it('storeRefreshToken persists and findRefreshToken retrieves it', async () => {
    const store = new UserStore(storeFile);
    const user = await store.createUser('rt@example.com', 'pw');
    const token = 'a'.repeat(128);
    const expiresAt = new Date(Date.now() + 3600_000);
    await store.storeRefreshToken(user.id, token, expiresAt);

    const found = store.findRefreshToken(token);
    expect(found).toBeDefined();
    expect(found?.token).toBe(token);
    expect(found?.userId).toBe(user.id);
    expect(new Date(found!.expiresAt).getTime()).toBeCloseTo(expiresAt.getTime(), -2);
    cleanup(storeFile);
  });

  it('findRefreshToken returns undefined for unknown token', () => {
    const store = new UserStore(storeFile);
    expect(store.findRefreshToken('nonexistent-token')).toBeUndefined();
  });

  it('removeRefreshToken deletes the token', async () => {
    const store = new UserStore(storeFile);
    const user = await store.createUser('del@example.com', 'pw');
    const token = 'b'.repeat(128);
    await store.storeRefreshToken(user.id, token, new Date(Date.now() + 3600_000));
    await store.removeRefreshToken(token);
    expect(store.findRefreshToken(token)).toBeUndefined();
    cleanup(storeFile);
  });

  it('removeRefreshToken only removes the targeted token', async () => {
    const store = new UserStore(storeFile);
    const user = await store.createUser('multi@example.com', 'pw');
    const t1 = 'c'.repeat(128);
    const t2 = 'd'.repeat(128);
    await store.storeRefreshToken(user.id, t1, new Date(Date.now() + 3600_000));
    await store.storeRefreshToken(user.id, t2, new Date(Date.now() + 3600_000));
    await store.removeRefreshToken(t1);
    expect(store.findRefreshToken(t1)).toBeUndefined();
    expect(store.findRefreshToken(t2)).toBeDefined();
    cleanup(storeFile);
  });

  it('removeRefreshToken on a nonexistent token is a no-op', async () => {
    const store = new UserStore(storeFile);
    await expect(store.removeRefreshToken('ghost-token')).resolves.not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// Empty / missing / corrupt file handling
// ---------------------------------------------------------------------------

describe('UserStore — file edge cases', () => {
  it('handles a missing file gracefully (returns empty state)', () => {
    const store = new UserStore(path.join(os.tmpdir(), 'does-not-exist-' + Date.now() + '.json'));
    expect(store.findByEmail('anyone@example.com')).toBeUndefined();
    expect(store.findRefreshToken('anything')).toBeUndefined();
  });

  it('handles an empty file gracefully', () => {
    const p = uniqueStorePath();
    fs.writeFileSync(p, '', 'utf-8');
    const store = new UserStore(p);
    expect(store.findByEmail('x@example.com')).toBeUndefined();
    cleanup(p);
  });

  it('handles a file with invalid JSON gracefully', () => {
    const p = uniqueStorePath();
    fs.writeFileSync(p, '{ not valid json }', 'utf-8');
    const store = new UserStore(p);
    expect(store.findByEmail('x@example.com')).toBeUndefined();
    cleanup(p);
  });

  it('handles a file with wrong schema gracefully', () => {
    const p = uniqueStorePath();
    fs.writeFileSync(p, JSON.stringify({ something: 'else' }), 'utf-8');
    const store = new UserStore(p);
    expect(store.findByEmail('x@example.com')).toBeUndefined();
    cleanup(p);
  });
});
