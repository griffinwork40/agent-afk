import { afterEach, describe, it, expect } from 'vitest';
import type { ServerResponse } from 'node:http';
import { handleListModels } from './routes.models.js';
import { buildFlatModelList, buildModelGroups } from './model-catalog-groups.js';
import { computeSlotBindings, resetSlotBindings, resolveModelInput, setSlotBindings } from '../agent/session/model-slots.js';

// ---- helpers ---------------------------------------------------------------

function makeRes(): { res: ServerResponse; json: () => { status: number; body: unknown } } {
  let status = 0;
  const chunks: string[] = [];
  const res = {
    writeHead(s: number) {
      status = s;
    },
    end(payload: string) {
      chunks.push(payload);
    },
  } as unknown as ServerResponse;
  return {
    res,
    json: () => ({ status, body: JSON.parse(chunks.join('')) as unknown }),
  };
}

// ---- tests -----------------------------------------------------------------

describe('routes.models', () => {
  describe('handleListModels', () => {
    it('returns the launch default and resolved human-readable alias labels', () => {
      const { res, json } = makeRes();
      handleListModels(res, 'haiku');
      const body = json().body as { default: string; models: Array<{ id: string; label: string }> };
      expect(body.default).toBe('haiku');
      expect(body.models.find((model) => model.id === 'haiku')?.label).toMatch(/haiku · Claude Haiku \d/);
    });

    it('includes raw launch models outside the starter list', () => {
      const { res, json } = makeRes();
      handleListModels(res, 'org/custom');
      expect(json().body).toMatchObject({ default: 'org/custom', models: expect.arrayContaining([{ id: 'org/custom', label: 'org/custom' }]) });
    });

    it('labels extended-context aliases and includes the slash model catalogue', () => {
      const { res, json } = makeRes();
      handleListModels(res, 'haiku');
      const body = json().body as { models: Array<{ id: string; label: string }> };
      expect(body.models.find((model) => model.id === 'opus_1m')?.label).toMatch(/Claude Opus .*1M context/);
      expect(body.models.find((model) => model.id === 'grok')?.label).toContain('grok-');
    });

    it.each(['large', 'medium', 'claude-opus-5-6', 'opus_1m'])(
      'launch model %s is listed and never yields an unresolvable _1m id',
      (launch) => {
        const { res, json } = makeRes();
        handleListModels(res, launch);
        const { models, groups } = json().body as {
          models: Array<{ id: string; label: string }>;
          groups: Array<{ rows: Array<{ id: string; aliases: string[]; oneMId?: string }> }>;
        };
        const ids = models.map((m) => m.id);
        expect(ids).toContain(launch);
        expect(ids).toContain('opus');
        for (const id of ids.filter((i) => i.endsWith('_1m'))) {
          expect(resolveModelInput(id), id).not.toBe(id);
        }
        const rows = groups.flatMap((g) => g.rows);
        expect(rows.some((r) => r.aliases.includes(launch))).toBe(true);
        const opusRow = rows.find((r) => r.aliases.includes('opus'));
        expect(opusRow?.oneMId).toBe('opus_1m');
      },
    );

    describe('with rebound tiers', () => {
      afterEach(() => resetSlotBindings());

      it('a non-Claude `large` gets its own row and leaves opus alone', () => {
        setSlotBindings({ ...computeSlotBindings(), large: { id: 'gpt-5.5' } });
        const rows = buildModelGroups('large').flatMap((g) => g.rows);
        const large = rows.find((r) => r.id === 'large');
        expect(large).toMatchObject({ resolvedId: 'gpt-5.5', provider: 'openai' });
        expect(large?.oneMId).toBeUndefined();
        expect(rows.find((r) => r.id === 'opus')?.oneMId).toBe('opus_1m');
      });

      it('a custom slot name owns its row', () => {
        const base = computeSlotBindings();
        setSlotBindings({ ...base, large: { ...base.large, name: 'work' } });
        const row = buildModelGroups('work').flatMap((g) => g.rows).find((r) => r.id === 'work');
        expect(row?.aliases).toEqual(expect.arrayContaining(['large', 'opus']));
        expect(row?.oneMId).toBe('opus_1m');
      });

      it.each(['large', 'opus', 'opus_1m', 'claude-opus-5-6', 'unknown_1m'])(
        'flat list for %s has unique ids and includes it',
        (launch) => {
          const ids = buildFlatModelList(launch).map((m) => m.id);
          expect(new Set(ids).size).toBe(ids.length);
          expect(ids).toContain(launch);
        },
      );
    });

    it('a launch tier owns its row, so picking the row keeps the slot overrides', () => {
      const { res, json } = makeRes();
      handleListModels(res, 'large');
      const { groups } = json().body as {
        groups: Array<{ rows: Array<{ id: string; aliases: string[] }> }>;
      };
      const row = groups.flatMap((g) => g.rows).find((r) => r.aliases.includes('large'));
      expect(row?.id).toBe('large');
      expect(row?.aliases.slice(0, 2)).toEqual(['large', 'opus']);
    });

    it('returns 200', () => {
      const { res, json } = makeRes();
      handleListModels(res);
      expect(json().status).toBe(200);
    });

    it('returns a models array', () => {
      const { res, json } = makeRes();
      handleListModels(res);
      const body = json().body as { models: unknown[] };
      expect(body).toHaveProperty('models');
      expect(Array.isArray(body.models)).toBe(true);
    });

    it('includes the expected tier ids (sonnet, haiku, opus)', () => {
      const { res, json } = makeRes();
      handleListModels(res);
      const { models } = json().body as { models: Array<{ id: string; label: string }> };
      const ids = models.map((m) => m.id);
      expect(ids).toContain('sonnet');
      expect(ids).toContain('haiku');
      expect(ids).toContain('opus');
    });

    it('every entry has an id (string) and a label (string)', () => {
      const { res, json } = makeRes();
      handleListModels(res);
      const { models } = json().body as { models: Array<{ id: string; label: string }> };
      for (const m of models) {
        expect(typeof m.id).toBe('string');
        expect(m.id.length).toBeGreaterThan(0);
        expect(typeof m.label).toBe('string');
        expect(m.label.length).toBeGreaterThan(0);
      }
    });

    it('returns the same list on repeated calls (static, no side effects)', () => {
      const { res: res1, json: json1 } = makeRes();
      const { res: res2, json: json2 } = makeRes();
      handleListModels(res1);
      handleListModels(res2);
      expect(json1().body).toEqual(json2().body);
    });
  });
});
