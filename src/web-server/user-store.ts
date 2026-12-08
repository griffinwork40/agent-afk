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

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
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

/** Default store path: <AFK_STATE_DIR>/users.json (overrideable via env). */
export function defaultUserStorePath(): string {
  const override = env.AFK_USER_STORE_PATH;
  if (override) return override;
  return join(getAfkStateDir(), 'users.json');
}

function generateId(): string {
  return randomBytes(16).toString('hex');
}

function hashPassword(password: string, salt: string): string {
  return createHash('sha256').update(password + salt).digest('hex');
}

/** Constant-time token comparison to prevent timing attacks. */
function tokensEqual(a: string, b: string): boolean {
  const aBuf = Buffer.from(a);
  const bBuf = Buffer.from(b);
  return aBuf.length === bBuf.length && timingSafeEqual(aBuf, bBuf);
}

// ---------------------------------------------------------------------------
// UserStore
// ---------------------------------------------------------------------------

export class UserStore {
  private readonly path: string;

  constructor(filePath: string) {
    this.path = filePath;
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
    atomicWriteFile(this.path, JSON.stringify(data, null, 2), { mode: 0o600 });
  }

  // ---- User operations -------------------------------------------------------

  findByEmail(email: string): User | undefined {
    const data = this.load();
    return data.users.find((u) => u.email === email);
  }

  findById(id: string): User | undefined {
    return this.load().users.find((u) => u.id === id);
  }

  listUsers(): Array<{ id: string; email: string }> {
    return this.load().users.map(({ id, email }) => ({ id, email }));
  }

  createUser(email: string, password: string): User {
    const data = this.load();
    const salt = randomBytes(16).toString('hex');
    const user: User = {
      id: generateId(),
      email,
      passwordHash: hashPassword(password, salt),
      salt,
      createdAt: new Date().toISOString(),
    };
    data.users.push(user);
    this.save(data);
    return user;
  }

  validatePassword(user: User, password: string): boolean {
    const hash = hashPassword(password, user.salt);
    const a = Buffer.from(hash, 'hex');
    const b = Buffer.from(user.passwordHash, 'hex');
    return a.length === b.length && timingSafeEqual(a, b);
  }

  // ---- Refresh token operations ---------------------------------------------

  storeRefreshToken(userId: string, token: string, expiresAt: Date): void {
    const data = this.load();
    data.refreshTokens.push({
      token,
      userId,
      expiresAt: expiresAt.toISOString(),
    });
    this.save(data);
  }

  findRefreshToken(token: string): RefreshToken | undefined {
    const data = this.load();
    for (const rt of data.refreshTokens) {
      if (tokensEqual(rt.token, token)) return rt;
    }
    return undefined;
  }

  removeRefreshToken(token: string): void {
    const data = this.load();
    data.refreshTokens = data.refreshTokens.filter((rt) => !tokensEqual(rt.token, token));
    this.save(data);
  }
}
