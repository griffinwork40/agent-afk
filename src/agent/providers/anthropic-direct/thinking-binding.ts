/**
 * Which models get the `drop_block` prefix-binding policy.
 *
 * Contract: these models bind each thinking block to the exact conversation
 * prefix (system prompt, tools, earlier messages) it was produced under. AFK
 * edits that prefix during normal operation: compaction replaces old turns with
 * a summary while keeping the recent tail and its thinking blocks, and
 * microcompaction rewrites old `tool_result` content. Without the policy the
 * next request fails with HTTP 400 "bound to a different conversation"; with it
 * the API drops the mismatched blocks and the turn succeeds.
 *
 * The policy rides the `thinking-binding-controls-2026-08-01` beta. As before
 * this helper existed, it is sent only when no custom `baseUrl` (proxy or
 * gateway) is configured.
 *
 * Sources (verified 2026-12-22):
 *  - https://platform.claude.com/docs/en/models/opus-5-6/migration-guide
 *    ("Editing earlier turns returns an error by default"; Opus 5.5 does not
 *    run the check)
 *  - https://platform.claude.com/docs/en/models/fable-5-1/whats-new-fable-5-1
 */

import { isFable51, isFable52, isOpus56 } from './resolve-params.js';

export type ThinkingBlockBinding = { prefix_mismatch_behavior: 'drop_block' };

/** True when `model` runs the server-side thinking-block prefix check. */
export function isPrefixBoundThinkingModel(model: string): boolean {
  return isFable51(model) || isFable52(model) || isOpus56(model);
}

/** The `block_binding` policy to send for `model`, or undefined for none. */
export function thinkingBlockBindingFor(
  model: string,
  baseUrl: string | undefined,
): ThinkingBlockBinding | undefined {
  return isPrefixBoundThinkingModel(model) && baseUrl === undefined
    ? { prefix_mismatch_behavior: 'drop_block' }
    : undefined;
}
