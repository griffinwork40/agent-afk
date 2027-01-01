import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkCredential } from './auth-wizard.check.js';
import { oneShotCompletionWithStop } from '../agent/providers/anthropic-direct/oneshot.js';

vi.mock('../agent/providers/anthropic-direct/oneshot.js', () => ({ oneShotCompletionWithStop: vi.fn() }));
const fakeKey = 'sk-ant-api03-obviously-fake';
beforeEach(() => { vi.resetAllMocks(); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe('credential live check', () => {
  it('makes one minimal request with the pasted credential and a deadline', async () => {
    vi.mocked(oneShotCompletionWithStop).mockResolvedValue({ text: 'ok', stopReason: 'end' });
    expect(await checkCredential(fakeKey)).toEqual({ kind: 'accepted' });
    expect(oneShotCompletionWithStop).toHaveBeenCalledOnce();
    // Verify a 10 s deadline is passed, not just any AbortSignal.
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    vi.mocked(oneShotCompletionWithStop).mockClear();
    vi.mocked(oneShotCompletionWithStop).mockResolvedValue({ text: 'ok', stopReason: 'end' });
    await checkCredential(fakeKey);
    expect(timeoutSpy).toHaveBeenCalledWith(10_000);
    timeoutSpy.mockRestore();
    expect(oneShotCompletionWithStop).toHaveBeenCalledWith(expect.objectContaining({
      token: fakeKey, maxTokens: 1, signal: expect.any(AbortSignal),
    }));
  });
  it.each(['', 'http://127.0.0.1:9'])('AFK_LOCAL_BASE_URL=%j: leaves the endpoint to the SDK, never the local server', async (url) => {
    vi.stubEnv('AFK_LOCAL_BASE_URL', url);
    await checkCredential(fakeKey);
    expect(vi.mocked(oneShotCompletionWithStop).mock.calls[0]![0]).not.toHaveProperty('baseUrl');
  });
  it.each([401, 403])('distinguishes provider rejection: %s', async (status) => {
    vi.mocked(oneShotCompletionWithStop).mockRejectedValue(Object.assign(new Error('fake rejection'), { status }));
    expect(await checkCredential(fakeKey)).toEqual({ kind: 'rejected' });
  });
  it('recognizes no-credit responses using the existing usage classifier', async () => {
    vi.mocked(oneShotCompletionWithStop).mockRejectedValue(Object.assign(new Error('invalid_request_error: Your credit balance is too low'), { status: 400 }));
    expect(await checkCredential(fakeKey)).toEqual({ kind: 'credit' });
  });
  it.each([new Error('fake offline'), Object.assign(new Error('fake overload'), { status: 503 }), Object.assign(new Error('fake unknown'), { status: 400 }), new Error('fake timeout')])('returns unknown for uncertain failures without leaking errors', async (error) => {
    vi.mocked(oneShotCompletionWithStop).mockRejectedValue(error);
    expect(await checkCredential(fakeKey)).toEqual({ kind: 'unknown' });
  });
});
