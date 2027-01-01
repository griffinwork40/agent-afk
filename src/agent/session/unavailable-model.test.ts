import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computeSlotBindings, resetSlotBindings, setSlotBindings, type ModelSlotBinding } from './model-slots.js';
import { unavailableModelReason } from './unavailable-model.js';
import { setSessionModel } from '../session-control/model.js';

beforeEach(() => {
  resetSlotBindings();
  for (const name of ['AFK_PROVIDER', 'AFK_LOCAL_BASE_URL', 'AFK_OPENAI_BASE_URL']) vi.stubEnv(name, '');
});
afterEach(() => { resetSlotBindings(); vi.unstubAllEnvs(); });
const bindLocal = (local: ModelSlotBinding): void => setSlotBindings({ ...computeSlotBindings(), local });

describe('unavailableModelReason', () => {
  it('refuses a local-* id, or a tier bound to one, when there is no local server', () => {
    bindLocal({ id: 'local-qwen' });
    for (const model of ['local-qwen', 'LOCAL-qwen', 'local']) expect(unavailableModelReason(model)).toMatch(/AFK_LOCAL_BASE_URL/);
  });

  it('accepts it once any route to a server exists', () => {
    expect(unavailableModelReason('local-qwen', 'http://127.0.0.1:9')).toBeUndefined();
    expect(unavailableModelReason('local-qwen', undefined, { explicit: 'openai' })).toBeUndefined();
    bindLocal({ id: 'local-qwen', baseUrl: 'http://127.0.0.1:9' });
    expect(unavailableModelReason('local')).toBeUndefined();
    vi.stubEnv('AFK_LOCAL_BASE_URL', 'http://127.0.0.1:9');
    expect(unavailableModelReason('local-other')).toBeUndefined();
  });

  it('keeps the unconfigured-tier message and leaves other models alone', () => {
    expect(unavailableModelReason('local')).toMatch(/not configured/);
    for (const model of ['sonnet', 'gpt-4o', 'localhost-model', undefined]) expect(unavailableModelReason(model)).toBeUndefined();
  });

  it('/model accepts it when --provider sends it elsewhere, and refuses it when --provider is Anthropic', async () => {
    bindLocal({ id: 'local-qwen' });
    const setModel = vi.fn(async () => {});
    const stats = { model: 'sonnet' } as Parameters<typeof setSessionModel>[1];
    expect(await setSessionModel({ setModel }, stats, 'local', 'openai')).toMatchObject({ ok: true });
    vi.stubEnv('AFK_PROVIDER', 'openai');
    expect(await setSessionModel({ setModel }, stats, 'local', 'anthropic')).toMatchObject({ ok: false });
    expect(setModel).toHaveBeenCalledTimes(1);
  });

  it('/model refuses it before the provider changes', async () => {
    bindLocal({ id: 'local-qwen' });
    const setModel = vi.fn(async () => {});
    const stats = { model: 'sonnet' } as Parameters<typeof setSessionModel>[1];
    expect(await setSessionModel({ setModel }, stats, 'local')).toMatchObject({ ok: false, message: expect.stringContaining('AFK_LOCAL_BASE_URL') });
    expect(setModel).not.toHaveBeenCalled();
    expect(stats.model).toBe('sonnet');
  });
});
