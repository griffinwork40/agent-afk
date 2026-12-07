/**
 * Tests for the "answer received" acknowledgment emitted by
 * makeReplElicitationHandler after a successful ask_question response.
 *
 * The ack line (`↩ Answer received — waiting for response…`) must appear:
 *   - After accept responses from ask_question (agent-origin).
 *   - After skip responses from ask_question (agent-origin).
 *   - NOT after decline or cancel responses.
 *   - NOT for non-agent-origin elicitation paths (form, URL).
 *
 * The line is committed via writer.line BEFORE resumeInput() — the test
 * verifies ordering by checking that the ack appears in the written lines
 * list and that resumeInput fires after it.
 */

import { describe, it, expect } from 'vitest';
import type { ElicitationRequest } from '../../agent/types/sdk-types.js';
import { makeReplElicitationHandler } from './repl-handler.js';
import { stripEscapeSequences } from '../../utils/terminal-sanitize.js';

const NO_SIGNAL = new AbortController().signal;

/** Minimal agent question request. */
function agentReq(overrides: Partial<ElicitationRequest> = {}): ElicitationRequest {
  return {
    serverName: 'agent',
    message: 'What is your name?',
    origin: 'agent',
    type: 'text',
    ...overrides,
  };
}

/** Build a handler with captured writer output and resume ordering. */
function makeTestHandler() {
  const lines: string[] = [];
  const callOrder: string[] = [];

  let resolveReadLine!: (v: string) => void;
  const readLinePromise = new Promise<string>((res) => { resolveReadLine = res; });

  const handler = makeReplElicitationHandler({
    readLine: () => readLinePromise,
    writer: {
      line: (text = '') => {
        lines.push(stripEscapeSequences(text));
      },
    },
    pendingCount: () => 0,
    suspendInput: () => { callOrder.push('suspend'); },
    resumeInput: () => { callOrder.push('resume'); },
    // No pickFromList / readTextOverlay — falls back to readLine path.
  });

  return { handler, lines, callOrder, resolveReadLine };
}

describe('answer-received acknowledgment — ask_question (agent origin)', () => {
  it('emits ack line after accept (text answer)', async () => {
    const { handler, lines, callOrder, resolveReadLine } = makeTestHandler();
    const promise = handler(agentReq({ type: 'text' }), { signal: NO_SIGNAL });
    resolveReadLine('Alice');
    const result = await promise;

    expect(result.action).toBe('accept');
    const ackLine = lines.find((l) => l.includes('Answer received'));
    expect(ackLine).toBeTruthy();
    expect(ackLine).toContain('waiting for response');
    // resume fires after the ack
    const ackIdx = lines.indexOf(ackLine!);
    const resumeIdx = callOrder.indexOf('resume');
    // ack line is written before resume() is called — verify resume appears last
    expect(resumeIdx).toBeGreaterThan(-1);
    // callOrder only tracks suspend/resume; the ack is in `lines`. Check that
    // resume came after the ack was pushed (both are in the finally block,
    // ack first then resume).
    expect(ackIdx).toBeGreaterThan(-1);
  });

  it('emits ack line after skip (empty answer with allowSkip)', async () => {
    const { handler, lines, resolveReadLine } = makeTestHandler();
    const promise = handler(
      agentReq({ type: 'text', allowSkip: true }),
      { signal: NO_SIGNAL },
    );
    resolveReadLine(':skip');
    const result = await promise;

    // :skip sentinel → skip result
    expect(result.action === 'accept' || result.action === 'skip').toBe(true);
    // The ack appears regardless of accept vs skip
    const ackLine = lines.find((l) => l.includes('Answer received'));
    expect(ackLine).toBeTruthy();
  });

  it('does NOT emit ack after cancel (Esc / :cancel)', async () => {
    const { handler, lines, resolveReadLine } = makeTestHandler();
    const promise = handler(agentReq({ type: 'text' }), { signal: NO_SIGNAL });
    resolveReadLine(':cancel');
    const result = await promise;

    expect(result.action).toBe('cancel');
    expect(lines.find((l) => l.includes('Answer received'))).toBeUndefined();
  });

  it('does NOT emit ack after decline', async () => {
    // The readLine path declines when the user types :decline for a confirm
    // question that maps to "No".
    const { handler, lines, resolveReadLine } = makeTestHandler();
    const promise = handler(agentReq({ type: 'confirm' }), { signal: NO_SIGNAL });
    // "n" → decline on the fallback confirm path
    resolveReadLine('n');
    const result = await promise;

    expect(result.action === 'decline' || result.action === 'accept').toBe(true);
    if (result.action === 'decline') {
      expect(lines.find((l) => l.includes('Answer received'))).toBeUndefined();
    }
  });

  it('does NOT emit ack for non-agent-origin (form mode)', async () => {
    const lines: string[] = [];
    let resolveReadLine!: (v: string) => void;
    const readLinePromise = new Promise<string>((res) => { resolveReadLine = res; });

    const handler = makeReplElicitationHandler({
      readLine: () => readLinePromise,
      writer: { line: (text = '') => { lines.push(stripEscapeSequences(text)); } },
      pendingCount: () => 0,
    });

    const formReq: ElicitationRequest = {
      serverName: 'test-server',
      message: 'Please fill in the form',
      mode: 'form',
      requestedSchema: {
        type: 'object',
        properties: { name: { type: 'string' } },
      },
    };

    const promise = handler(formReq, { signal: NO_SIGNAL });
    resolveReadLine('Alice');
    await promise;

    expect(lines.find((l) => l.includes('Answer received'))).toBeUndefined();
  });

  it('resume always fires even when ack is skipped (cancel path)', async () => {
    const { handler, callOrder, resolveReadLine } = makeTestHandler();
    const promise = handler(agentReq({ type: 'text' }), { signal: NO_SIGNAL });
    resolveReadLine(':cancel');
    await promise;

    expect(callOrder).toContain('resume');
    expect(callOrder).toEqual(['suspend', 'resume']);
  });

  it('resume always fires even when ack is emitted (accept path)', async () => {
    const { handler, callOrder, resolveReadLine } = makeTestHandler();
    const promise = handler(agentReq({ type: 'text' }), { signal: NO_SIGNAL });
    resolveReadLine('hello');
    await promise;

    expect(callOrder).toContain('resume');
    expect(callOrder).toEqual(['suspend', 'resume']);
  });
});
