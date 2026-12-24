import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getSessionsDir } from '../../paths.js';
import { GOAL_FIELD_CAP_BYTES } from '../tools/handlers/_output-cap.js';
import { projectFacet } from './memory-store.facet-index.js';
import { MemoryStore } from './memory-store.js';
import { createMemoryHandlers } from './memory-tools.js';

// AWS's documented example secret, split so secret scanners ignore this file.
const KEY = ['wJalrXUtnFEMI/K7MDENG', 'bPxRfiCYEXAMPLEKEY'].join('/');
const KEY_ID = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
const SHA = '350b2716331b5bafbe4f25351be6ea60ed188dad';

function projectTurns(...turns: string[]): string {
  mkdirSync(getSessionsDir(), { recursive: true });
  writeFileSync(join(getSessionsDir(), 's-redact.json'),
    JSON.stringify({ turns: turns.map((user) => ({ user })) }));
  return projectFacet({ session_id: 's-redact' }, { sidecarId: 's-redact' })?.extra_text ?? '';
}

describe('AWS secret key redaction', () => {
  it.each([
    ['after a label', [`aws secret: ${KEY} thanks`]],
    ['before a label', [`${KEY} is the secret`]],
    ['in the turn after an access key id', [`use ${KEY_ID}`, KEY, 'carry on']],
    ['in the turn before a label', [KEY, 'that was the credential']],
  ])('redacts a key %s', (_name, turns) => {
    const indexed = projectTurns(...turns);
    expect(indexed).not.toContain(KEY);
    expect(indexed).toContain('<REDACTED>');
  });

  it('redacts the visible head of a key that a summary cut off', () => {
    const summary = `aws secret: ${KEY.slice(0, 30)}…`;
    expect(projectFacet({ session_id: 's', brief_summary: summary })?.brief_summary).not.toContain(KEY.slice(0, 20));
  });

  it('keeps git SHAs, even beside a secret-like label', () => {
    expect(projectTurns(`the token fix is ${SHA}`, `secret: ${SHA.toUpperCase()}`))
      .toBe(`the token fix is ${SHA}\nsecret: ${SHA.toUpperCase()}`);
  });

  it('keeps an unlabelled 40-character token (the documented limit)', () => {
    expect(projectTurns(`look at ${KEY}`)).toContain(KEY);
  });
});

describe('whole session goals', () => {
  let dir: string;
  let store: MemoryStore;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'afk-facet-goal-'));
    store = new MemoryStore(dir, join(dir, 'facets'));
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('finds a word past character 1,000 of a goal and bounds the memory_search result', async () => {
    const goal = `${'filler '.repeat(3000)}zirconword ${'filler '.repeat(3000)}`;
    store.indexFacet({ session_id: 's-goal', underlying_goal: goal });
    const search = createMemoryHandlers(store, 's-caller', 'test').get('memory_search')!;
    const res = await search({ query: 'zirconword' }, new AbortController().signal);
    const results = JSON.parse(res.content) as { content: string; source_session: string }[];
    expect(results.map((r) => r.source_session)).toEqual(['s-goal']);
    expect(Buffer.byteLength(results[0]!.content, 'utf8')).toBeLessThanOrEqual(GOAL_FIELD_CAP_BYTES);
    expect(results[0]!.content).toContain('get_facet'); // The hint at the end survives the cut.
  });

  it('still redacts credentials past character 1,000 of a goal', () => {
    const goal = `${'filler '.repeat(300)}aws secret: ${KEY}`;
    const indexed = projectFacet({ session_id: 's', underlying_goal: goal })?.underlying_goal;
    expect(indexed).toContain('filler');
    expect(indexed).not.toContain(KEY);
  });
});
