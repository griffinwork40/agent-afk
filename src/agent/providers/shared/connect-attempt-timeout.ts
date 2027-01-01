/**
 * How long one resolved address may take to connect before Node tries the next.
 *
 * @module agent/providers/shared/connect-attempt-timeout
 */

import { getDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';
import { env } from '../../../config/env.js';

/**
 * Invariant: this must exceed TCP's usual initial retransmission timeout of 1 s
 * (RFC 6298). Node's own default (250 ms on Node 22, 500 ms on Node 26) gives
 * up before the kernel resends a lost SYN. When a host's other address is
 * unreachable, as with an AAAA record on a machine with no IPv6 route, one lost
 * packet then fails the whole request as "timed out".
 *
 * 2.5 s leaves about 1.5 s for the resent SYN to be answered, and lets the
 * fourth address of a 2xA + 2xAAAA host start about 7.5 s in, ahead of the 10 s
 * overall connect cap. Node gives the last address whatever time remains.
 */
export const DEFAULT_CONNECT_ATTEMPT_TIMEOUT_MS = 2_500;

/** undici's default overall connect timeout; a longer per-address limit has no effect. */
const OVERALL_CONNECT_CAP_MS = 10_000;

/**
 * Contract: returns an integer `net.connect` accepts (it throws on 0, fractions
 * and values past int32), or undefined to leave Node's own setting in charge.
 * That happens when there is no valid override and Node is already configured
 * (`--network-family-autoselection-attempt-timeout`) to wait at least as long.
 */
export function connectAttemptTimeoutMs(): number | undefined {
  const raw = env.AFK_CONNECT_ATTEMPT_TIMEOUT_MS;
  const value = raw?.trim() ? Math.trunc(Number(raw)) : NaN;
  if (Number.isFinite(value) && value >= 1) return Math.min(value, OVERALL_CONNECT_CAP_MS);
  return getDefaultAutoSelectFamilyAttemptTimeout() >= DEFAULT_CONNECT_ATTEMPT_TIMEOUT_MS
    ? undefined
    : DEFAULT_CONNECT_ATTEMPT_TIMEOUT_MS;
}
