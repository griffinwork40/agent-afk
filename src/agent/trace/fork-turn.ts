import { AsyncLocalStorage } from 'node:async_hooks';

/** Only an immutable local turn UUID crosses the tool → fork boundary. Never
 * infer the parent from the last event in a shared sink (siblings interleave).
 * An unwired dispatcher explicitly masks any inherited ancestor. */
export const forkTurn = new AsyncLocalStorage<string | undefined>();
