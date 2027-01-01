/**
 * Tests for the Zod event-payload schemas.
 *
 * These tests are the executable form of the per-event taxonomy in
 * `docs/philosophy/afk-contract.md`. If a schema changes shape, this
 * file changes too — and the diff is the audit trail for the contract.
 */

import { describe, expect, it } from 'vitest';

import {
  AbortPayloadSchema,
  BudgetPayloadSchema,
  ClaimPayloadSchema,
  ClosurePayloadSchema,
  CompactionPayloadInputSchema,
  CompactionPayloadPersistedSchema,
  HookDecisionPayloadSchema,
  SessionSealedPayloadSchema,
  SubagentLifecyclePayloadSchema,
  ToolCallPayloadSchema,
  TraceEventInputSchema,
  TraceEventSchema,
} from './events.js';

describe('tool_call payload', () => {
  it('accepts started phase', () => {
    expect(() =>
      ToolCallPayloadSchema.parse({
        phase: 'started',
        toolUseId: 't1',
        name: 'bash',
        inputBytes: 100,
        argsFingerprint: 'a'.repeat(64),
      }),
    ).not.toThrow();
  });

  it('accepts completed phase with all fields', () => {
    expect(() =>
      ToolCallPayloadSchema.parse({
        phase: 'completed',
        toolUseId: 't1',
        name: 'bash',
        resultBytes: 1024,
        isError: false,
        truncated: false,
        durationMs: 50,
      }),
    ).not.toThrow();
  });

  it('accepts completed phase with a valid failureClass', () => {
    for (const failureClass of ['policy-refusal', 'timeout', 'permission-denied', 'hook-block', 'abort']) {
      expect(() =>
        ToolCallPayloadSchema.parse({
          phase: 'completed',
          toolUseId: 't1',
          name: 'browser_open',
          resultBytes: 64,
          isError: true,
          truncated: false,
          durationMs: 5,
          failureClass,
        }),
      ).not.toThrow();
    }
  });

  it('rejects an unknown failureClass', () => {
    expect(() =>
      ToolCallPayloadSchema.parse({
        phase: 'completed',
        toolUseId: 't1',
        name: 'bash',
        resultBytes: 0,
        isError: true,
        truncated: false,
        durationMs: 1,
        failureClass: 'made-up-class',
      }),
    ).toThrow();
  });

  it('accepts and preserves batchIndex/batchSize on the completed phase', () => {
    const parsed = ToolCallPayloadSchema.parse({
      phase: 'completed',
      toolUseId: 't1',
      name: 'read_file',
      resultBytes: 64,
      isError: false,
      truncated: false,
      durationMs: 5,
      batchIndex: 2,
      batchSize: 3,
    });
    expect(parsed).toMatchObject({ batchIndex: 2, batchSize: 3 });
  });

  it('rejects a non-positive or non-integer batchIndex/batchSize', () => {
    for (const bad of [{ batchIndex: 0, batchSize: 2 }, { batchIndex: 1, batchSize: 1.5 }, { batchIndex: -1, batchSize: 2 }]) {
      expect(() =>
        ToolCallPayloadSchema.parse({
          phase: 'completed',
          toolUseId: 't1',
          name: 'grep',
          resultBytes: 0,
          isError: false,
          truncated: false,
          durationMs: 1,
          ...bad,
        }),
      ).toThrow();
    }
  });

  it('accepts and PRESERVES incomplete/incompleteReason on the completed phase (round-trip)', () => {
    // Proves the schema was updated alongside the TS type: a field the type
    // carries but the schema omits would be silently STRIPPED by zod's
    // default non-strict `.object()` behavior (0 `.strict()` calls in this
    // module) rather than rejected — this assertion would go RED if that
    // regressed.
    const parsed = ToolCallPayloadSchema.parse({
      phase: 'completed',
      toolUseId: 't1',
      name: 'agent',
      resultBytes: 64,
      isError: false,
      truncated: false,
      durationMs: 5,
      incomplete: true,
      incompleteReason: 'tool_use_loop_capped',
    });
    expect(parsed).toMatchObject({
      incomplete: true,
      incompleteReason: 'tool_use_loop_capped',
    });
  });

  it('omits incomplete/incompleteReason when absent (no default injected)', () => {
    const parsed = ToolCallPayloadSchema.parse({
      phase: 'completed',
      toolUseId: 't1',
      name: 'bash',
      resultBytes: 2,
      isError: false,
      truncated: false,
      durationMs: 1,
    });
    expect('incomplete' in parsed).toBe(false);
    expect('incompleteReason' in parsed).toBe(false);
  });

  it('rejects unknown phase', () => {
    expect(() =>
      ToolCallPayloadSchema.parse({
        phase: 'pending',
        toolUseId: 't1',
        name: 'bash',
        inputBytes: 0,
      }),
    ).toThrow();
  });

  it('rejects negative byte counts', () => {
    expect(() =>
      ToolCallPayloadSchema.parse({
        phase: 'started',
        toolUseId: 't1',
        name: 'bash',
        inputBytes: -1,
        argsFingerprint: 'a'.repeat(64),
      }),
    ).toThrow();
  });
});

describe('hook_decision payload', () => {
  it('accepts a block decision with reason and blockedTool', () => {
    expect(() =>
      HookDecisionPayloadSchema.parse({
        hookEvent: 'PreToolUse',
        decision: 'block',
        reason: 'plan-mode',
        blockedTool: 'write_file',
      }),
    ).not.toThrow();
  });

  it('accepts undefined decision (no handler intervened)', () => {
    expect(() =>
      HookDecisionPayloadSchema.parse({
        hookEvent: 'PostToolUse',
        decision: undefined,
      }),
    ).not.toThrow();
  });

  // Regression: the pass-through case writes `decision: undefined`, and
  // JSON.stringify drops undefined-valued keys, so a PERSISTED line has no
  // `decision` key at all. The reader must accept the absent-key form. Under a
  // `z.union([..., z.undefined()])` field, zod ≥4.4 rejected the missing key
  // ("expected nonoptional"), silently invalidating ~every hook_decision line
  // in `afk improve scan`. `.optional()` is what makes absence valid.
  it('accepts a payload with the decision key entirely absent', () => {
    expect(() =>
      HookDecisionPayloadSchema.parse({ hookEvent: 'SessionStart' }),
    ).not.toThrow();
  });

  it('round-trips a pass-through event through JSON (the reader path)', () => {
    const event = {
      ts: '2026-06-23T16:08:08.736Z',
      seq: 7,
      kind: 'hook_decision' as const,
      payload: { hookEvent: 'SessionStart' as const, decision: undefined },
    };
    // JSON.stringify drops `decision: undefined`; the on-disk line has no key.
    const onDisk = JSON.parse(JSON.stringify(event));
    expect(Object.prototype.hasOwnProperty.call(onDisk.payload, 'decision')).toBe(false);
    expect(TraceEventSchema.safeParse(onDisk).success).toBe(true);
  });

  it('accepts durationMs and approvalOutcome from the AFK high-risk gate', () => {
    expect(() =>
      HookDecisionPayloadSchema.parse({
        hookEvent: 'PreToolUse',
        decision: 'block',
        reason: 'the operator denied it',
        blockedTool: 'bash',
        durationMs: 1234,
        approvalOutcome: 'denied',
      }),
    ).not.toThrow();
  });

  it('accepts approvalOutcome:approved with no decision key (pass-through)', () => {
    expect(() =>
      HookDecisionPayloadSchema.parse({
        hookEvent: 'PreToolUse',
        durationMs: 42,
        approvalOutcome: 'approved',
      }),
    ).not.toThrow();
  });

  it('parses a legacy on-disk hook_decision row carrying approvalOutcome:hard-block', () => {
    // Traces written before the AFK gate was removed still carry this field.
    const legacyLine = '{"ts":"2026-10-01T12:00:00.000Z","seq":3,"kind":"hook_decision",'
      + '"payload":{"hookEvent":"PreToolUse","decision":"block","blockedTool":"bash",'
      + '"durationMs":5,"approvalOutcome":"hard-block"}}';
    const parsed = TraceEventSchema.safeParse(JSON.parse(legacyLine));
    expect(parsed.success).toBe(true);
  });

  it('rejects an unknown approvalOutcome value', () => {
    expect(() =>
      HookDecisionPayloadSchema.parse({
        hookEvent: 'PreToolUse',
        durationMs: 10,
        approvalOutcome: 'maybe',
      }),
    ).toThrow();
  });

  it('rejects unknown hookEvent', () => {
    expect(() =>
      HookDecisionPayloadSchema.parse({
        hookEvent: 'BogusEvent',
        decision: 'block',
      }),
    ).toThrow();
  });

  // ── riskCategory (#3900) ──────────────────────────────────────────────────
  it('accepts riskCategory on a block event', () => {
    expect(() =>
      HookDecisionPayloadSchema.parse({
        hookEvent: 'PreToolUse',
        decision: 'block',
        reason: 'bash-pattern: matched \'rm -rf\'',
        blockedTool: 'bash',
        durationMs: 5,
        approvalOutcome: 'hard-block',
        riskCategory: 'bash-destructive',
      }),
    ).not.toThrow();
  });

  it('accepts riskCategory on an approved event', () => {
    expect(() =>
      HookDecisionPayloadSchema.parse({
        hookEvent: 'PreToolUse',
        durationMs: 42,
        approvalOutcome: 'approved',
        riskCategory: 'workspace-write',
      }),
    ).not.toThrow();
  });

  it('accepts payload without riskCategory (backward compat — pre-#3900 traces)', () => {
    expect(() =>
      HookDecisionPayloadSchema.parse({
        hookEvent: 'PreToolUse',
        decision: 'block',
        blockedTool: 'bash',
        approvalOutcome: 'hard-block',
      }),
    ).not.toThrow();
  });

  it('rejects an unknown riskCategory value', () => {
    expect(() =>
      HookDecisionPayloadSchema.parse({
        hookEvent: 'PreToolUse',
        riskCategory: 'not-a-real-category',
      }),
    ).toThrow();
  });

  it('round-trips riskCategory through JSON (the reader path)', () => {
    const event = {
      ts: '2026-10-17T00:00:00.000Z',
      seq: 1,
      kind: 'hook_decision' as const,
      payload: {
        hookEvent: 'PreToolUse' as const,
        decision: 'block' as const,
        blockedTool: 'bash',
        approvalOutcome: 'hard-block' as const,
        riskCategory: 'bash-destructive' as const,
      },
    };
    const onDisk = JSON.parse(JSON.stringify(event));
    expect(TraceEventSchema.safeParse(onDisk).success).toBe(true);
    const parsed = TraceEventSchema.parse(onDisk);
    expect(parsed.kind === 'hook_decision' && parsed.payload.riskCategory).toBe('bash-destructive');
  });
});

describe('subagent_lifecycle payload', () => {
  it('accepts started variant', () => {
    expect(() =>
      SubagentLifecyclePayloadSchema.parse({
        transition: 'started',
        subagentId: 'child-1',
        parentId: 'root',
        model: 'claude-sonnet-4',
      }),
    ).not.toThrow();
  });

  it('accepts cancelled variant with source discriminant', () => {
    expect(() =>
      SubagentLifecyclePayloadSchema.parse({
        transition: 'cancelled',
        subagentId: 'child-1',
        source: 'cascade',
      }),
    ).not.toThrow();
  });

  it('rejects mixed-shape payload', () => {
    expect(() =>
      SubagentLifecyclePayloadSchema.parse({
        transition: 'started',
        subagentId: 'child-1',
        // missing parentId + model
      }),
    ).toThrow();
  });

  // Observability additions (PR: env-configurable timeout + observable forks).
  it('accepts started variant with promptHead + agentType', () => {
    const parsed = SubagentLifecyclePayloadSchema.parse({
      transition: 'started',
      subagentId: 'child-1',
      parentId: 'root',
      model: 'claude-sonnet-4',
      promptHead: 'Investigate the failing auth test and report root cause',
      agentType: 'research-agent',
    });
    expect(parsed).toMatchObject({
      promptHead: 'Investigate the failing auth test and report root cause',
      agentType: 'research-agent',
    });
  });

  it('accepts started variant with resolvedAgentType (clean registered type)', () => {
    const parsed = SubagentLifecyclePayloadSchema.parse({
      transition: 'started',
      subagentId: 'child-1',
      parentId: 'root',
      model: 'claude-haiku-4',
      agentType: 'Explore',
      resolvedAgentType: 'Explore',
    });
    expect(parsed).toMatchObject({ resolvedAgentType: 'Explore' });
  });

  it('accepts started variant with maxToolUseIterations (0 = unbounded) and rejects a negative budget', () => {
    const base = { transition: 'started', subagentId: 'child-1', parentId: 'root', model: 'sonnet' };
    expect(SubagentLifecyclePayloadSchema.parse({ ...base, maxToolUseIterations: 80 })).toMatchObject({
      maxToolUseIterations: 80,
    });
    expect(SubagentLifecyclePayloadSchema.parse({ ...base, maxToolUseIterations: 0 })).toMatchObject({
      maxToolUseIterations: 0,
    });
    expect(() => SubagentLifecyclePayloadSchema.parse({ ...base, maxToolUseIterations: -1 })).toThrow();
  });

  it('D10: accepts started variant with continuation chain fields; rejects a non-positive index', () => {
    const base = { transition: 'started', subagentId: 'child-2', parentId: 'root', model: 'sonnet' };
    const fields = { chainId: 'chain_ab', continuationOf: 'child-1', continuationIndex: 1 };
    expect(SubagentLifecyclePayloadSchema.parse({ ...base, ...fields })).toMatchObject(fields);
    expect(SubagentLifecyclePayloadSchema.parse(base)).not.toHaveProperty('chainId');
    expect(() => SubagentLifecyclePayloadSchema.parse({ ...base, ...fields, continuationIndex: 0 })).toThrow();
  });

  it("accepts failed variant with failureClass 'timeout'", () => {
    const parsed = SubagentLifecyclePayloadSchema.parse({
      transition: 'failed',
      subagentId: 'child-1',
      errorClass: 'TimeoutError',
      errorMessage: 'timed out after 2700000ms',
      partialOutputBytes: 42,
      failureClass: 'timeout',
    });
    expect(parsed).toMatchObject({ failureClass: 'timeout' });
  });

  it('rejects an unknown failureClass on the failed variant', () => {
    expect(() =>
      SubagentLifecyclePayloadSchema.parse({
        transition: 'failed',
        subagentId: 'child-1',
        errorClass: 'Error',
        errorMessage: 'boom',
        partialOutputBytes: 0,
        failureClass: 'made-up-class',
      }),
    ).toThrow();
  });

  it('accepts cancelled variant with the timeout flag', () => {
    const parsed = SubagentLifecyclePayloadSchema.parse({
      transition: 'cancelled',
      subagentId: 'child-1',
      source: 'cascade',
      timeout: true,
    });
    expect(parsed).toMatchObject({ source: 'cascade', timeout: true });
  });
});

describe('budget payload', () => {
  it('accepts monetary kind with stop subKind', () => {
    expect(() =>
      BudgetPayloadSchema.parse({
        kind: 'monetary',
        subKind: 'stop',
        runningCostUsd: 0.5,
        maxBudgetUsd: 1.0,
        lastTurnCostUsd: 0.1,
      }),
    ).not.toThrow();
  });

  it('accepts monetary kind with warning subKind', () => {
    expect(() =>
      BudgetPayloadSchema.parse({
        kind: 'monetary',
        subKind: 'warning',
        runningCostUsd: 0.5,
        maxBudgetUsd: 1.0,
        lastTurnCostUsd: 0.1,
      }),
    ).not.toThrow();
  });

  it('legacy budget event without subKind parses as stop via TraceEventSchema', () => {
    // Budget events written before subKind was added had no subKind field.
    // They were only ever emitted at the 100% hard-stop crossing, so a missing
    // value defaults to 'stop'. TraceEventSchema must accept them for backward compat.
    const legacy = {
      ts: '2024-01-01T00:00:00.000Z',
      seq: 0,
      kind: 'budget',
      payload: {
        kind: 'monetary',
        runningCostUsd: 0.5,
        maxBudgetUsd: 1.0,
        lastTurnCostUsd: 0.1,
      },
    };
    const result = TraceEventSchema.safeParse(legacy);
    expect(result.success).toBe(true);
    if (result.success && result.data.kind === 'budget') {
      expect(result.data.payload.subKind).toBe('stop');
    }
  });

  it('rejects missing subKind at the payload level but accepts it end-to-end (backward compat)', () => {
    // After the fix, BudgetPayloadSchema itself also accepts missing subKind.
    const result = BudgetPayloadSchema.safeParse({
      kind: 'monetary',
      runningCostUsd: 0.5,
      maxBudgetUsd: 1.0,
      lastTurnCostUsd: 0.1,
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.subKind).toBe('stop');
    }
  });

  it('rejects unknown kind (structural limits are not budget events)', () => {
    expect(() =>
      BudgetPayloadSchema.parse({
        kind: 'turns',
        runningCostUsd: 0,
        maxBudgetUsd: 0,
        lastTurnCostUsd: 0,
      }),
    ).toThrow();
  });
});

describe('abort payload', () => {
  it('accepts cascade with empty cascadedTo', () => {
    expect(() =>
      AbortPayloadSchema.parse({ origin: 'cascade', cascadedTo: [] }),
    ).not.toThrow();
  });

  it('accepts user_signal with cascaded ids', () => {
    expect(() =>
      AbortPayloadSchema.parse({
        origin: 'user_signal',
        cascadedTo: ['child-a', 'child-b'],
        reason: 'user pressed ctrl-c',
      }),
    ).not.toThrow();
  });

  it('rejects unknown origin', () => {
    expect(() =>
      AbortPayloadSchema.parse({ origin: 'mystery', cascadedTo: [] }),
    ).toThrow();
  });
});

describe('compaction payload', () => {
  it('round-trips optional cap drops and rejects invalid counts in both forms', () => {
    const common = {
      trigger: 'manual', summary: 'summary', keptTailCount: 1,
      keepLastNConfig: 3, messagesBefore: 5, messagesAfter: 2,
    };
    const forms = [
      { schema: CompactionPayloadInputSchema, payload: { ...common, preCompactionMessages: [] } },
      { schema: CompactionPayloadPersistedSchema, payload: { ...common,
        preCompactionMessagesRef: { path: 'sidecar.json', sizeBytes: 2, sha256: 'a'.repeat(64) } } },
    ];
    for (const { schema, payload } of forms) {
      expect(schema.parse(payload)).not.toHaveProperty('summarizerInputCharsDropped');
      for (const count of [0, 901]) {
        expect(schema.parse({ ...payload, summarizerInputCharsDropped: count }))
          .toHaveProperty('summarizerInputCharsDropped', count);
      }
      for (const count of [-1, 1.5, '901']) {
        expect(() => schema.parse({ ...payload, summarizerInputCharsDropped: count })).toThrow();
      }
    }
  });

  it('input form accepts inline messages array', () => {
    expect(() =>
      CompactionPayloadInputSchema.parse({
        trigger: 'manual',
        preCompactionMessages: [{ role: 'user', content: 'x' }],
        summary: 'summary',
        keptTailCount: 1,
        keepLastNConfig: 3,
        messagesBefore: 5,
        messagesAfter: 2,
      }),
    ).not.toThrow();
  });

  it('persisted form requires sidecar reference', () => {
    expect(() =>
      CompactionPayloadPersistedSchema.parse({
        trigger: 'manual',
        preCompactionMessagesRef: {
          path: '/tmp/x.json',
          sizeBytes: 100,
          sha256: 'a'.repeat(64),
        },
        summary: 'summary',
        keptTailCount: 1,
        keepLastNConfig: 3,
        messagesBefore: 5,
        messagesAfter: 2,
      }),
    ).not.toThrow();
  });

  it('persisted form rejects non-sha256 hash', () => {
    expect(() =>
      CompactionPayloadPersistedSchema.parse({
        trigger: 'manual',
        preCompactionMessagesRef: {
          path: '/tmp/x.json',
          sizeBytes: 100,
          sha256: 'not-a-hash',
        },
        summary: '',
        keptTailCount: 0,
        keepLastNConfig: 0,
        messagesBefore: 0,
        messagesAfter: 0,
      }),
    ).toThrow();
  });
});

describe('closure payload', () => {
  it('accepts max_turns_exceeded reason', () => {
    expect(() =>
      ClosurePayloadSchema.parse({
        reason: 'max_turns_exceeded',
        finalTurnCount: 50,
        finalCostUsd: 5,
        finalTokens: {},
      }),
    ).not.toThrow();
  });

  it('rejects unknown reason', () => {
    expect(() =>
      ClosurePayloadSchema.parse({
        reason: 'finished',
        finalTurnCount: 1,
        finalCostUsd: 0,
        finalTokens: {},
      }),
    ).toThrow();
  });
});

describe('claim payload', () => {
  it('accepts a minimal claim', () => {
    expect(() =>
      ClaimPayloadSchema.parse({
        source: 'verifier-1',
        assertion: 'X holds',
        evidence: ['file.ts:42'],
        confidence: 0.8,
      }),
    ).not.toThrow();
  });

  it('rejects confidence outside [0,1]', () => {
    expect(() =>
      ClaimPayloadSchema.parse({
        source: 'x',
        assertion: 'y',
        evidence: [],
        confidence: 1.5,
      }),
    ).toThrow();
  });
});

describe('session_sealed payload', () => {
  it('accepts a sealed-clean record', () => {
    expect(() =>
      SessionSealedPayloadSchema.parse({
        status: 'succeeded',
        finalCostUsd: 0.1,
        finalTurnCount: 3,
        closedAt: '2026-05-17T12:00:00.000Z',
      }),
    ).not.toThrow();
  });

  it('rejects non-ISO closedAt', () => {
    expect(() =>
      SessionSealedPayloadSchema.parse({
        status: 'succeeded',
        finalCostUsd: 0,
        finalTurnCount: 0,
        closedAt: 'yesterday',
      }),
    ).toThrow();
  });
});

describe('TraceEventInputSchema (whole-event)', () => {
  it('accepts every kind in the contract', () => {
    const kinds = [
      {
        kind: 'tool_call' as const,
        payload: {
          phase: 'started' as const,
          toolUseId: 't',
          name: 'b',
          inputBytes: 0,
          argsFingerprint: 'a'.repeat(64),
        },
      },
      {
        kind: 'hook_decision' as const,
        payload: { hookEvent: 'PreToolUse' as const, decision: undefined },
      },
      {
        kind: 'subagent_lifecycle' as const,
        payload: {
          transition: 'started' as const,
          subagentId: 'c',
          parentId: 'p',
          model: 'm',
        },
      },
      {
        kind: 'budget' as const,
        payload: {
          kind: 'monetary' as const,
          subKind: 'stop' as const,
          runningCostUsd: 0,
          maxBudgetUsd: 1,
          lastTurnCostUsd: 0,
        },
      },
      {
        kind: 'abort' as const,
        payload: { origin: 'user_signal' as const, cascadedTo: [] },
      },
      {
        kind: 'compaction' as const,
        payload: {
          trigger: 'manual' as const,
          preCompactionMessages: [],
          summary: '',
          keptTailCount: 0,
          keepLastNConfig: 0,
          messagesBefore: 0,
          messagesAfter: 0,
        },
      },
      {
        kind: 'closure' as const,
        payload: {
          reason: 'model_end_turn' as const,
          finalTurnCount: 1,
          finalCostUsd: 0,
          finalTokens: {},
        },
      },
      {
        kind: 'claim' as const,
        payload: {
          source: 's',
          assertion: 'a',
          evidence: [],
          confidence: 0.5,
        },
      },
    ];
    for (const event of kinds) {
      expect(() => TraceEventInputSchema.parse(event)).not.toThrow();
    }
  });

  it('rejects session_sealed in input form (writer-owned)', () => {
    expect(() =>
      TraceEventInputSchema.parse({
        kind: 'session_sealed',
        payload: {
          status: 'succeeded',
          finalCostUsd: 0,
          finalTurnCount: 0,
          closedAt: new Date().toISOString(),
        },
      }),
    ).toThrow();
  });
});

describe('TraceEventSchema (persisted form)', () => {
  it('accepts a persisted event with ts + seq + persisted compaction', () => {
    expect(() =>
      TraceEventSchema.parse({
        ts: '2026-05-17T12:00:00.000Z',
        seq: 0,
        kind: 'compaction',
        payload: {
          trigger: 'manual',
          preCompactionMessagesRef: {
            path: '/tmp/x.json',
            sizeBytes: 1,
            sha256: 'b'.repeat(64),
          },
          summary: '',
          keptTailCount: 0,
          keepLastNConfig: 0,
          messagesBefore: 0,
          messagesAfter: 0,
        },
      }),
    ).not.toThrow();
  });

  it('accepts a persisted session_sealed event', () => {
    expect(() =>
      TraceEventSchema.parse({
        ts: '2026-05-17T12:00:00.000Z',
        seq: 0,
        kind: 'session_sealed',
        payload: {
          status: 'succeeded',
          finalCostUsd: 0,
          finalTurnCount: 0,
          closedAt: '2026-05-17T12:00:00.000Z',
        },
      }),
    ).not.toThrow();
  });

  it('rejects a persisted event missing ts/seq', () => {
    expect(() =>
      TraceEventSchema.parse({
        kind: 'claim',
        payload: {
          source: 's',
          assertion: 'a',
          evidence: [],
          confidence: 1,
        },
      }),
    ).toThrow();
  });
});
