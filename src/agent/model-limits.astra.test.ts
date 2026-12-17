import { beforeEach, describe, expect, it, vi } from 'vitest';
import { autoCompactLimitFor, contextLimitFor, maxOutputTokensFor } from './model-limits.js';
import { loadModelsCatalog } from './providers/openai-compatible/models-catalog.js';
import { checkContextOverflow } from './providers/openai-compatible/query/context-overflow.js';
import { contextWindowOverrideFor } from './session/model-slots.js';

vi.mock('./providers/openai-compatible/models-catalog.js', () => ({ loadModelsCatalog: vi.fn() }));
vi.mock('./session/model-slots.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('./session/model-slots.js')>(),
  contextWindowOverrideFor: vi.fn(),
  maxOutputTokensOverrideFor: vi.fn(),
}));

const id = 'gpt-6.3-astra';
const entry = { slug: id, context_window: 272_000, max_context_window: 872_000, effective_context_window_percent: 95 };

describe('Astra ChatGPT OAuth context window', () => {
  beforeEach(() => {
    vi.mocked(contextWindowOverrideFor).mockReturnValue(undefined);
    vi.mocked(loadModelsCatalog).mockReturnValue(new Map([[id, entry]]));
  });

  it('uses the effective maximum for display and compaction, including the alias', () => {
    expect(contextLimitFor(id, true)).toBe(828_400);
    expect(autoCompactLimitFor('astra', true)).toBe(828_400);
  });

  it('admits 166,700 input plus 128,000 output while still enforcing the limit', () => {
    expect(maxOutputTokensFor(id)).toBe(128_000);
    const check = (inputTokens: number) => checkContextOverflow({ inputTokens }, id, 128_000, id, true);
    expect(check(166_700)).toBeNull();
    expect(check(700_400)).toBeNull();
    expect(check(700_401)?.message).toContain('Context-window overflow');
  });

  it('keeps the ordinary API and earlier Astra OAuth windows', () => {
    const slug = 'gpt-6.2-astra';
    vi.mocked(loadModelsCatalog).mockReturnValue(new Map([[id, entry], [slug, { ...entry, slug }]]));
    expect(contextLimitFor(id, false)).toBe(272_000);
    expect(contextLimitFor(slug, true)).toBe(258_400);
  });

  it('respects a slot override before the catalog', () => {
    vi.mocked(contextWindowOverrideFor).mockReturnValue(300_000);
    expect(contextLimitFor(id, true)).toBe(300_000);
  });

  it.each([undefined, 0, 200_000, Infinity, 872_000.5])('falls back for maximum %s', (max_context_window) => {
    vi.mocked(loadModelsCatalog).mockReturnValue(new Map([[id, { ...entry, max_context_window }]]));
    expect(contextLimitFor(id, true)).toBe(258_400);
  });
});
