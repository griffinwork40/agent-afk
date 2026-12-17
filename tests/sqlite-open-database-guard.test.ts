/**
 * Regression guard for #5241: every production better-sqlite3 open must go
 * through `openDatabase` (src/agent/storage/open-database.ts) so Windows loads
 * the cached native binding instead of the copy in node_modules, which would
 * block `afk update`. A direct `new Database(` or a value import of
 * better-sqlite3 anywhere else under src/ (tests excluded) fails this test.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(ROOT, 'src');
const HELPER = ['src', 'agent', 'storage', 'open-database.ts'].join('/');

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') && !full.includes(`${sep}__test-utils__${sep}`)) out.push(full);
  }
  return out;
}

const VALUE_IMPORT = /import\s+(?!type\b)[^;]*?from\s+['"]better-sqlite3['"]|import\(\s*['"]better-sqlite3['"]\s*\)|require\(\s*['"]better-sqlite3['"]\s*\)/;
const NEW_DATABASE = /new\s+Database\s*\(/;

/** Strip comments so doc examples do not trip the guard. */
function code(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

describe('better-sqlite3 open guard', () => {
  it('no production file outside the helper constructs or value-imports better-sqlite3', () => {
    const offenders = walk(SRC)
      .map((f) => ({ rel: relative(ROOT, f).split(sep).join('/'), text: code(readFileSync(f, 'utf8')) }))
      .filter(({ rel }) => rel !== HELPER)
      .filter(({ text }) => NEW_DATABASE.test(text) || VALUE_IMPORT.test(text))
      .map(({ rel }) => rel);
    expect(offenders, 'use openDatabase() from src/agent/storage/open-database.ts').toEqual([]);
  });

  it('the helper itself still constructs Database (guard is not vacuous)', () => {
    expect(NEW_DATABASE.test(code(readFileSync(join(ROOT, HELPER), 'utf8')))).toBe(true);
  });
});
