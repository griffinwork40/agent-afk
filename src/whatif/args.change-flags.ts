/**
 * Change-flag parser for `parseWhatifArgs`.
 *
 * Extracted from args.ts to keep that file within the 350-code-line ceiling.
 * Public surface is unchanged — `parseChangeFlagToken` and `ChangeFlagResult`
 * are imported directly by args.ts.
 *
 * @module whatif/args.change-flags
 */

import { readFileSync } from 'node:fs';
import { WHATIF_USAGE } from './args.usage.js';
import type { Change } from './types.js';

/** Result from parseChangeFlagToken. */
export interface ChangeFlagResult {
  change?: Change;
  newCategory?: 'preference' | 'convention' | 'decision' | 'learning';
  advance: number;
}

const MEMORY_CATEGORIES = new Set<string>(['preference', 'convention', 'decision', 'learning']);

/**
 * Parse a single change flag, returning a `ChangeFlagResult` on success,
 * an error string on failure, or `null` when the token is not a change flag.
 */
export function parseChangeFlagToken(
  token: string,
  nextVal: string | undefined,
  pendingMemoryCategory: 'preference' | 'convention' | 'decision' | 'learning',
): ChangeFlagResult | string | null {
  switch (token) {
    case '--append': {
      if (!nextVal) return `--append requires a text argument\n\n${WHATIF_USAGE}`;
      return { change: { kind: 'append', target: 'user-afk-md', text: nextVal }, advance: 2 };
    }
    case '--append-project': {
      if (!nextVal) return `--append-project requires a text argument\n\n${WHATIF_USAGE}`;
      return { change: { kind: 'append', target: 'project-afk-md', text: nextVal }, advance: 2 };
    }
    case '--file': {
      if (!nextVal) return `--file requires a <path>=<localfile> argument\n\n${WHATIF_USAGE}`;
      const eqIdx = nextVal.indexOf('=');
      if (eqIdx < 1) return `--file: expected <path>=<localfile>, got: ${nextVal}\n\n${WHATIF_USAGE}`;
      const path = nextVal.slice(0, eqIdx);
      const localFile = nextVal.slice(eqIdx + 1);
      if (!path.startsWith('home:') && !path.startsWith('project:')) {
        return `--file: path must start with home: or project:, got: ${path}\n\n${WHATIF_USAGE}`;
      }
      let content: string;
      try { content = readFileSync(localFile, 'utf8'); }
      catch { return `--file: cannot read local file: ${localFile}`; }
      return { change: { kind: 'file', path, content }, advance: 2 };
    }
    case '--hot': {
      if (!nextVal) return `--hot requires a local file path\n\n${WHATIF_USAGE}`;
      let content: string;
      try { content = readFileSync(nextVal, 'utf8'); }
      catch { return `--hot: cannot read local file: ${nextVal}`; }
      return { change: { kind: 'hot', content }, advance: 2 };
    }
    case '--memory-add': {
      if (!nextVal) return `--memory-add requires a text argument\n\n${WHATIF_USAGE}`;
      return {
        change: { kind: 'memory-add', content: nextVal, category: pendingMemoryCategory },
        newCategory: 'preference',
        advance: 2,
      };
    }
    case '--memory-category': {
      if (!nextVal || !MEMORY_CATEGORIES.has(nextVal)) {
        return `--memory-category must be one of: preference|convention|decision|learning\n\n${WHATIF_USAGE}`;
      }
      return {
        newCategory: nextVal as 'preference' | 'convention' | 'decision' | 'learning',
        advance: 2,
      };
    }
    case '--memory-remove': {
      if (!nextVal) return `--memory-remove requires a numeric id\n\n${WHATIF_USAGE}`;
      const id = parseInt(nextVal, 10);
      if (isNaN(id)) return `--memory-remove: id must be a number, got: ${nextVal}\n\n${WHATIF_USAGE}`;
      return { change: { kind: 'memory-remove', id }, advance: 2 };
    }
    case '--disable-skill': {
      if (!nextVal) return `--disable-skill requires a name\n\n${WHATIF_USAGE}`;
      return { change: { kind: 'disable-skill', name: nextVal }, advance: 2 };
    }
    case '--disable-plugin': {
      if (!nextVal) return `--disable-plugin requires a name\n\n${WHATIF_USAGE}`;
      return { change: { kind: 'disable-plugin', name: nextVal }, advance: 2 };
    }
    case '--model': {
      if (!nextVal) return `--model requires a model id\n\n${WHATIF_USAGE}`;
      return { change: { kind: 'model', model: nextVal }, advance: 2 };
    }
    case '--effort': {
      if (!nextVal) return `--effort requires a level\n\n${WHATIF_USAGE}`;
      return { change: { kind: 'effort', effort: nextVal }, advance: 2 };
    }
    case '--env': {
      if (!nextVal) return `--env requires KEY=VALUE\n\n${WHATIF_USAGE}`;
      const eqIdx = nextVal.indexOf('=');
      if (eqIdx < 1) return `--env: expected KEY=VALUE, got: ${nextVal}\n\n${WHATIF_USAGE}`;
      const key = nextVal.slice(0, eqIdx);
      const value = nextVal.slice(eqIdx + 1);
      return { change: { kind: 'env', key, value }, advance: 2 };
    }
    default: return null; // not a change flag
  }
}
