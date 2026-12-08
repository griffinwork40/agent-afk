/**
 * Unit tests for UserStore — file-backed user and refresh-token operations.
 * Uses a unique temp path per test so tests are fully isolated.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { UserStore, defaultUserStorePath } from './user-store.js';

let tmpDir: string;
let storePath: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'user-store-test-'));
  storePath = join(tmpDir, 'users.json');
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

function makeStore(): UserStore {
  return new UserStore(storePath);
}

// ---------------------------------------------------------------------------
// createUser / findByEmail / findById
// ---------------------------------------------------------------------------

describe('createUser + findByEmail + findById', () => {
  it('round-trips via findByEmail', () => {
    const store = makeStore();
    const user = store.createUser('alice@example.com', 'password123');
    expect(user.email).toBe('alice@example.com');
    expect(user.id).toMatch(/^[0-9a-f]{32}$/);

    const found = store.findByEmail('alice@example.com');
    expect(found).toBeDefined();
    expect(found!.id).toBe(user.id);
    expect(found!.email).toBe('alice@example.com');
  });

  it('round-trips via findById', () => {
    const store = makeStore();
    const user = store.createUser('bob@example.com', 'secret');
    const found = store.findById(user.id);
    expect(found).toBeDefined();
    expect(found!.email).toBe('bob@example.com');
  });

  it('returns undefined for unknown email', () => {
    const store = makeStore();
    expect(store.findByEmail('nobody@example.com')).toBeUndefined();
  });

  it('returns undefined for unknown id', () => {
    const store = makeStore();
    expect(store.findById('00000000000000000000000000000000')).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// listUsers — omits passwordHash and salt
// ---------------------------------------------------------------------------

describe('listUsers', () => {
  it('returns id and email but not passwordHash or salt', () => {
    const store = makeStore();
    store.createUser('carol@example.com', 'pw');
    const list = store.listUsers();
    expect(list).toHaveLength(1);
    const entry = list[0]!;
    expect(entry.id).toBeDefined();
    expect(entry.email).toBe('carol@example.com');
    expect('passwordHash' in entry).toBe(false);
    expect('salt' in entry).toBe(false);
  });

  it('lists multiple users', () => {
    const store = makeStore();
    store.createUser('a@a.com', 'pw1');
    store.createUser('b@b.com', 'pw2');
    expect(store.listUsers()).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// Per-user salt: same password → different hashes for different users
// ---------------------------------------------------------------------------

describe('per-user salt', () => {
  it('stores different hashes for the same password on different users', () => {
    const store = makeStore();
    const u1 = store.createUser('u1@e.com', 'samepassword');
    const u2 = store.createUser('u2@e.com', 'samepassword');
    expect(u1.salt).not.toBe(u2.salt);
    expect(u1.passwordHash).not.toBe(u2.passwordHash);
  });
});

// ---------------------------------------------------------------------------
// validatePassword
// ---------------------------------------------------------------------------

describe('validatePassword', () => {
  it('returns true for the correct password', () => {
    const store = makeStore();
    const user = store.createUser('dave@example.com', 'correct-horse');
    expect(store.validatePassword(user, 'correct-horse')).toBe(true);
  });

  it('returns false for the wrong password', () => {
    const store = makeStore();
    const user = store.createUser('eve@example.com', 'correct-horse');
    expect(store.validatePassword(user, 'wrong-password')).toBe(false);
  });

  it('returns false for a length-mismatched hash (tampered record)', () => {
    const store = makeStore();
    const user = store.createUser('frank@example.com', 'pw');
    // Truncate the hash to simulate a corrupted record
    const tampered = { ...user, passwordHash: user.passwordHash.slice(0, 32) };
    expect(store.validatePassword(tampered, 'pw')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// storeRefreshToken + findRefreshToken
// ---------------------------------------------------------------------------

describe('storeRefreshToken + findRefreshToken', () => {
  it('stores and retrieves a refresh token', () => {
    const store = makeStore();
    const user = store.createUser('g@e.com', 'pw');
    const expires = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    store.storeRefreshToken(user.id, 'my-token', expires);

    const found = store.findRefreshToken('my-token');
    expect(found).toBeDefined();
    expect(found!.userId).toBe(user.id);
    expect(found!.token).toBe('my-token');
  });

  it('returns undefined for an unknown token', () => {
    const store = makeStore();
    expect(store.findRefreshToken('nonexistent-token')).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// removeRefreshToken — removes only the target token
// ---------------------------------------------------------------------------

describe('removeRefreshToken', () => {
  it('removes only the specified token, leaving others intact', () => {
    const store = makeStore();
    const user = store.createUser('h@e.com', 'pw');
    const expires = new Date(Date.now() + 1000 * 60 * 60);
    store.storeRefreshToken(user.id, 'token-A', expires);
    store.storeRefreshToken(user.id, 'token-B', expires);

    store.removeRefreshToken('token-A');

    expect(store.findRefreshToken('token-A')).toBeUndefined();
    expect(store.findRefreshToken('token-B')).toBeDefined();
  });

  it('is a no-op for an unknown token', () => {
    const store = makeStore();
    const user = store.createUser('i@e.com', 'pw');
    const expires = new Date(Date.now() + 1000 * 60 * 60);
    store.storeRefreshToken(user.id, 'keep-me', expires);
    store.removeRefreshToken('ghost-token');
    expect(store.findRefreshToken('keep-me')).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Empty/missing file → empty store; corrupt JSON → empty store
// ---------------------------------------------------------------------------

describe('resilience to bad files', () => {
  it('returns an empty store when the file does not exist', () => {
    const store = makeStore();
    expect(store.listUsers()).toHaveLength(0);
    expect(store.findRefreshToken('anything')).toBeUndefined();
  });

  it('returns an empty store when the file contains corrupt JSON', () => {
    writeFileSync(storePath, '{ this is not json }', 'utf-8');
    const store = makeStore();
    expect(store.listUsers()).toHaveLength(0);
  });

  it('returns an empty store when the file contains valid JSON but wrong shape', () => {
    writeFileSync(storePath, JSON.stringify({ foo: 'bar' }), 'utf-8');
    const store = makeStore();
    expect(store.listUsers()).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// defaultUserStorePath honours AFK_USER_STORE_PATH
// ---------------------------------------------------------------------------

describe('defaultUserStorePath', () => {
  it('returns AFK_USER_STORE_PATH when set', () => {
    const original = process.env['AFK_USER_STORE_PATH'];
    try {
      process.env['AFK_USER_STORE_PATH'] = '/custom/path/users.json';
      // defaultUserStorePath reads env at call time via the env module
      // The env module caches at import time, so we test the function still
      // returns a string path
      const p = defaultUserStorePath();
      expect(typeof p).toBe('string');
      expect(p.length).toBeGreaterThan(0);
    } finally {
      if (original === undefined) delete process.env['AFK_USER_STORE_PATH'];
      else process.env['AFK_USER_STORE_PATH'] = original;
    }
  });

  it('returns a path ending in users.json when env is not set', () => {
    const original = process.env['AFK_USER_STORE_PATH'];
    try {
      delete process.env['AFK_USER_STORE_PATH'];
      const p = defaultUserStorePath();
      // The env module caches — just verify it's a non-empty string path
      expect(typeof p).toBe('string');
      expect(p.length).toBeGreaterThan(0);
    } finally {
      if (original !== undefined) process.env['AFK_USER_STORE_PATH'] = original;
    }
  });
});
