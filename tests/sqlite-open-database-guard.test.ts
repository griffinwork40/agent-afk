/**
 * Regression guard for #5241: every production better-sqlite3 open must go
 * through `openDatabase` (src/agent/storage/open-database.ts) so Windows loads
 * the cached native binding instead of the copy in node_modules, which would
 * block `afk update`. A direct `new Database(` or any non-`import type`
 * reference to the `'better-sqlite3'` module literal (value import, re-export,
 * `import()`, `require`, `createRequire(...)(...)`) anywhere else under src/
 * (tests excluded) fails this test.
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

/** Any `'better-sqlite3'` / `"better-sqlite3"` / backtick string literal (subpaths like `better-sqlite3/package.json` excluded). */
const PACKAGE_LITERAL = /(['"`])better-sqlite3\1/;
/** A whole `import type ... from 'better-sqlite3'` statement — the only literal use allowed everywhere. */
const TYPE_IMPORT = /import\s+type\s[^;]*?from\s+(['"])better-sqlite3\1/g;

/**
 * True when `text` references the better-sqlite3 module by name other than in
 * a type-only import: value imports, re-exports (`export { default } from`),
 * dynamic `import()`, `require()`, `createRequire(...)('better-sqlite3')`, or
 * the name passed around as a string.
 */
function valueReference(text: string): boolean {
  return PACKAGE_LITERAL.test(text.replace(TYPE_IMPORT, ''));
}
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
      .filter(({ text }) => NEW_DATABASE.test(text) || valueReference(text))
      .map(({ rel }) => rel);
    expect(offenders, 'use openDatabase() from src/agent/storage/open-database.ts').toEqual([]);
  });

  it.each([
    "export { default } from 'better-sqlite3';",
    "const Db = createRequire(import.meta.url)('better-sqlite3');",
    'import Database from "better-sqlite3";',
    "import Database, { type Options } from 'better-sqlite3';",
    "const m = await import('better-sqlite3');",
    'const name = `better-sqlite3`;',
  ])('flags a non-type reference: %s', (line) => {
    expect(valueReference(code(line))).toBe(true);
  });

  it.each([
    "import type BetterSqlite3 from 'better-sqlite3';",
    "import type { Database } from 'better-sqlite3';",
    "// require('better-sqlite3')",
    "const p = req.resolve('better-sqlite3/package.json');",
  ])('allows a type-only or non-module reference: %s', (line) => {
    expect(valueReference(code(line))).toBe(false);
  });

  it('the helper itself still constructs Database (guard is not vacuous)', () => {
    expect(NEW_DATABASE.test(code(readFileSync(join(ROOT, HELPER), 'utf8')))).toBe(true);
  });
});
