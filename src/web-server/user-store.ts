/**
 * JSON file-backed user store for the hosted `afk serve` surface.
 *
 * MVP single-tenant prototype: users and refresh tokens are persisted in a
 * local JSON file. Writes use `atomicWriteFile` (INV-023) so a crash never
 * leaves a corrupt store.
 *
 * Password hashing: salted SHA-256 (`crypto.createHash('sha256')`). No bcrypt
 * dependency — this is a dev prototype, not a production auth system.
 *
 * @module web-server/user-store
 */

import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFile } from '../utils/atomic-write.js';
import { getAfkStateDir } from '../paths.js';
import { env } from '../config/env.js';

// ---------------------------------------------------------------------------
// Interfaces
// ---------------------------------------------------------------------------

export interface User {
  id: string;
  email: string;
  passwordHash: string;
  salt: string;
  createdAt: string;
  /** Hash algorithm used; absent means legacy sha256. */
  hashAlgo?: 'scrypt' | 'sha256';
}

export interface RefreshToken {
  token: string;
  userId: string;
  expiresAt: string;
}

export interface UserStoreData {
  users: User[];
  refreshTokens: RefreshToken[];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Constant-time token comparison that does NOT leak length information.
 *
 * Both inputs are HMAC'd with a fixed per-process key so the two buffers are
 * always the same length regardless of `a` and `b`. A differing length is
 * therefore invisible to timing measurement.
 */
const _tokenEqualKey = randomBytes(32);
function safeTokenEqual(a: string, b: string): boolean {
  const ha = createHmac('sha256', _tokenEqualKey).update(a).digest();
  const hb = createHmac('sha256', _tokenEqualKey).update(b).digest();
  return timingSafeEqual(ha, hb);
}

/** Default store path: <AFK_STATE_DIR>/users.json (overrideable via env). */
export function defaultUserStorePath(): string {
  const override = env.AFK_USER_STORE_PATH;
  if (override) return override;
  return join(getAfkStateDir(), 'users.json');
}

function generateId(): string {
  return randomBytes(16).toString('hex');
}

/** Hash a password with scrypt (N=16384, r=8, p=1, keylen=64). */
function hashPassword(password: string, salt: string): string {
  return scryptSync(password, salt, 64).toString('hex');
}

/** Legacy SHA-256 path retained for migrating existing hashes. */
function hashPasswordLegacy(password: string, salt: string): string {
  return createHash('sha256').update(password + salt).digest('hex');
}

// ---------------------------------------------------------------------------
// UserStore
// ---------------------------------------------------------------------------

export class UserStore {
  private readonly path: string;
  /** Serialises all mutating operations to prevent read-modify-write races (fix #7). */
  private writeLock: Promise<void> = Promise.resolve();

  constructor(filePath: string) {
    this.path = filePath;
  }

  /** Run `fn` exclusively — each call waits for the previous mutation to finish. */
  private withLock<T>(fn: () => T): Promise<T> {
    const next = this.writeLock.then(() => fn());
    // Keep the chain moving even when `fn` throws.
    this.writeLock = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  // ---- I/O ------------------------------------------------------------------

  private load(): UserStoreData {
    if (!existsSync(this.path)) {
      return { users: [], refreshTokens: [] };
    }
    try {
      const raw = readFileSync(this.path, 'utf-8');
      const parsed = JSON.parse(raw) as unknown;
      if (
        typeof parsed === 'object' &&
        parsed !== null &&
        'users' in parsed &&
        'refreshTokens' in parsed
      ) {
        return parsed as UserStoreData;
      }
      return { users: [], refreshTokens: [] };
    } catch {
      return { users: [], refreshTokens: [] };
    }
  }

  private save(data: UserStoreData): void {
    atomicWriteFile(this.path, JSON.stringify(data, null, 2));
  }

  // ---- User operations -------------------------------------------------------

  findByEmail(email: string): User | undefined {
    const data = this.load();
    return data.users.find((u) => u.email === email);
  }

  findById(id: string): User | undefined {
    return this.load().users.find((u) => u.id === id);
  }

  createUser(email: string, password: string): Promise<User> {
    return this.withLock(() => this._createUser(email, password));
  }

  private _createUser(email: string, password: string): User {
    const data = this.load();
    const salt = randomBytes(16).toString('hex');
    const user: User = {
      id: generateId(),
      email,
      passwordHash: hashPassword(password, salt),
      salt,
      hashAlgo: 'scrypt',
      createdAt: new Date().toISOString(),
    };
    data.users.push(user);
    this.save(data);
    return user;
  }

  validatePassword(user: User, password: string): boolean {
    const algo = user.hashAlgo ?? 'sha256';
    const hash = algo === 'scrypt'
      ? hashPassword(password, user.salt)
      : hashPasswordLegacy(password, user.salt);
    const ba = Buffer.from(hash);
    const bb = Buffer.from(user.passwordHash);
    if (ba.length !== bb.length) return false;
    return timingSafeEqual(ba, bb);
  }

  // ---- Refresh token operations ---------------------------------------------

  storeRefreshToken(userId: string, token: string, expiresAt: Date): Promise<void> {
    return this.withLock(() => this._storeRefreshToken(userId, token, expiresAt));
  }

  private _storeRefreshToken(userId: string, token: string, expiresAt: Date): void {
    const data = this.load();
    // Prune expired tokens before adding the new one (fix #11).
    const now = new Date();
    data.refreshTokens = data.refreshTokens.filter(
      (rt) => new Date(rt.expiresAt) > now,
    );
    data.refreshTokens.push({
      token,
      userId,
      expiresAt: expiresAt.toISOString(),
    });
    this.save(data);
  }

  findRefreshToken(token: string): RefreshToken | undefined {
    const data = this.load();
    return data.refreshTokens.find((rt) => safeTokenEqual(rt.token, token));
  }

  removeRefreshToken(token: string): Promise<void> {
    return this.withLock(() => this._removeRefreshToken(token));
  }

  private _removeRefreshToken(token: string): void {
    const data = this.load();
    data.refreshTokens = data.refreshTokens.filter((rt) => !safeTokenEqual(rt.token, token));
    this.save(data);
  }

  /**
   * Atomic rotate: store new token BEFORE removing the old one so a crash
   * between the two writes never locks the user out (fix #5).
   */
  rotateRefreshToken(
    oldToken: string,
    userId: string,
    newToken: string,
    expiresAt: Date,
  ): Promise<void> {
    return this.withLock(() => {
      const data = this.load();
      const now = new Date();
      // Prune expired tokens.
      data.refreshTokens = data.refreshTokens.filter(
        (rt) => new Date(rt.expiresAt) > now,
      );
      // Add new token first.
      data.refreshTokens.push({ token: newToken, userId, expiresAt: expiresAt.toISOString() });
      // Then remove old.
      data.refreshTokens = data.refreshTokens.filter(
        (rt) => !safeTokenEqual(rt.token, oldToken),
      );
      this.save(data);
    });
  }
}
