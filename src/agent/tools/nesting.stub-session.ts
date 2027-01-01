/**
 * Stub parent session for child executors.
 *
 * A leaf module so `nesting.skill-factory.ts` can use it without importing a
 * value from `nesting.ts`. Import it through `./nesting.js`, which re-exports it.
 *
 * @module agent/tools/nesting.stub-session
 */

import type { IAgentSession } from '../types.js';

/** Minimal session stub for child executors that only need an abort signal. */
export function createStubParentSession(
  signal: AbortSignal,
): Pick<IAgentSession, 'sessionId' | 'getInputStreamRef' | 'abortSignal'> {
  return {
    sessionId: undefined,
    getInputStreamRef: () => ({ pushUserMessage: () => {} }),
    abortSignal: signal,
  };
}
