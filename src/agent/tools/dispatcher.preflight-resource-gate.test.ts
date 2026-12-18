/**
 * Unit tests for the pre-flight resource gate consumer (#4476 item 2).
 *
 * Covers:
 *  - checkPreflightResourceGate: no precondition → pass through
 *  - checkPreflightResourceGate: below threshold → pass through
 *  - checkPreflightResourceGate: at threshold → block with quoted error
 *  - checkPreflightResourceGate: success clears the streak
 *  - checkPreflightResourceGate: failure-isolated (throwing ledger or predicate → null)
 *  - checkPreflightResourceGate: gate releases once the turn window prunes entries
 *  - checkPreflightResourceGate: non-exhaustion errors do not count
 *  - DEFAULT_PREFLIGHT_REGISTRY: web_scrape rate-limit signal recognised
 *  - DEFAULT_PREFLIGHT_REGISTRY: web_scrape non-rate-limit signal passes through
 *  - Integration: wired through SessionToolDispatcher (uses ToolCallLedgerWiring)
 *
 * @module agent/tools/dispatcher.preflight-resource-gate.test
 */

import { describe, it, expect } from 'vitest';
import {
  checkPreflightResourceGate,
  DEFAULT_PREFLIGHT_REGISTRY,
  DEFAULT_RESOURCE_GATE_THRESHOLD,
  PreflightResourceRegistry,
  WEB_SCRAPE_RATE_LIMIT_PRECONDITION,
  type ResourcePrecondition,
} from './dispatcher.preflight-resource-gate.js';
import type { ToolCall, ToolResult } from '../providers/anthropic-direct/types.js';
import type { LedgerHistory } from './tool-call-ledger.js';
import { ToolCallLedger } from './tool-call-ledger.js';
import { ToolCallLedgerWiring } from './dispatcher.ledger.js';
import type { ToolCallLedgerReader } from './dispatcher.ledger.js';
import { repeatFailureFingerprint } from './repeat-failure-guard.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function toolCall(name: string, input: Record<string, unknown> = {}): ToolCall {
  return { id: `id_${name}`, name, input, signal: new AbortController().signal };
}

function ok(content = 'ok'): ToolResult {
  return { content, isError: false };
}

function err(content = 'error'): ToolResult {
  return { content, isError: true };
}

function rateLimitErr(): ToolResult {
  return {
    content: 'web_scrape blocked: rate limit exceeded (429 Too Many Requests)',
    isError: true,
  };
}

/**
 * Build a minimal ToolCallLedgerReader from a canned history array.
 * Avoids fingerprint coupling: unit tests control the returned history directly.
 */
function makeMockReader(history: LedgerHistory): ToolCallLedgerReader {
  const ledger = new ToolCallLedger();
  return {
    currentRound: 0,
    ledger,
    lookup: () => history,
  };
}

/** Build a custom registry with a single test precondition. */
function makeRegistry(toolName: string, threshold?: number): PreflightResourceRegistry {
  const precondition: ResourcePrecondition = {
    toolName,
    isExhaustionError: (c) => c.includes('RESOURCE_EXHAUSTED'),
    ...(threshold !== undefined ? { threshold } : {}),
  };
  return new PreflightResourceRegistry([precondition]);
}

/** Build a history of N exhaustion errors, all at distinct turns. */
function exhaustionHistory(n: number, msg = 'RESOURCE_EXHAUSTED'): LedgerHistory {
  return Array.from({ length: n }, (_, i) => ({ result: err(msg), turnIndex: i }));
}

// ---------------------------------------------------------------------------
// No matching precondition
// ---------------------------------------------------------------------------

describe('checkPreflightResourceGate — no precondition', () => {
  it('returns null when tool has no registered precondition', () => {
    const registry = makeRegistry('other_tool');
    const history = exhaustionHistory(10);
    const reader = makeMockReader(history);
    expect(checkPreflightResourceGate(toolCall('unknown_tool'), reader, registry)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Below threshold
// ---------------------------------------------------------------------------

describe('checkPreflightResourceGate — below threshold', () => {
  it('returns null when exhaustion errors are below threshold', () => {
    const registry = makeRegistry('my_tool', 3);
    const reader = makeMockReader(exhaustionHistory(2)); // 2 < threshold 3
    expect(checkPreflightResourceGate(toolCall('my_tool'), reader, registry)).toBeNull();
  });

  it('returns null when errors are present but do not match exhaustion predicate', () => {
    const registry = makeRegistry('my_tool', 2);
    const history: LedgerHistory = Array.from({ length: 5 }, (_, i) => ({
      result: err('generic error, not exhaustion'),
      turnIndex: i,
    }));
    expect(checkPreflightResourceGate(toolCall('my_tool'), makeMockReader(history), registry)).toBeNull();
  });

  it('returns null when history is empty', () => {
    const registry = makeRegistry('my_tool', 1);
    expect(checkPreflightResourceGate(toolCall('my_tool'), makeMockReader([]), registry)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Fires at threshold
// ---------------------------------------------------------------------------

describe('checkPreflightResourceGate — fires at threshold', () => {
  it('returns a blocking ToolResult at threshold', () => {
    const registry = makeRegistry('my_tool', 2);
    const reader = makeMockReader(exhaustionHistory(2)); // exactly at threshold
    const result = checkPreflightResourceGate(toolCall('my_tool'), reader, registry);
    expect(result).not.toBeNull();
    expect(result?.isError).toBe(true);
    expect(result?.failureClass).toBe('repeat-failure');
    expect(result?.content).toMatch(/pre-flight resource gate/i);
    expect(result?.content).toMatch(/my_tool/);
    expect(result?.content).toMatch(/2/); // exhaustion count
  });

  it('quotes the most recent exhaustion error in the message', () => {
    const registry = makeRegistry('my_tool', 2);
    const history: LedgerHistory = [
      { result: err('RESOURCE_EXHAUSTED: first'), turnIndex: 0 },
      { result: err('RESOURCE_EXHAUSTED: most recent'), turnIndex: 1 },
    ];
    const result = checkPreflightResourceGate(toolCall('my_tool'), makeMockReader(history), registry);
    expect(result?.content).toMatch(/most recent/);
    expect(result?.content).not.toMatch(/first/);
  });

  it('uses DEFAULT_RESOURCE_GATE_THRESHOLD when precondition omits threshold', () => {
    const registry = makeRegistry('my_tool'); // no explicit threshold
    // One below default → null
    const belowReader = makeMockReader(exhaustionHistory(DEFAULT_RESOURCE_GATE_THRESHOLD - 1));
    expect(checkPreflightResourceGate(toolCall('my_tool'), belowReader, registry)).toBeNull();
    // At default → fires
    const atReader = makeMockReader(exhaustionHistory(DEFAULT_RESOURCE_GATE_THRESHOLD));
    expect(checkPreflightResourceGate(toolCall('my_tool'), atReader, registry)).not.toBeNull();
  });

  it('fires above threshold as well', () => {
    const registry = makeRegistry('my_tool', 2);
    const reader = makeMockReader(exhaustionHistory(5)); // 5 > threshold 2
    expect(checkPreflightResourceGate(toolCall('my_tool'), reader, registry)).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Success clears the gate
// ---------------------------------------------------------------------------

describe('checkPreflightResourceGate — success clears the gate', () => {
  it('does not fire after a success resets the streak', () => {
    const registry = makeRegistry('my_tool', 2);
    // threshold errors, then ONE success, then ONE more error (post-success count=1 < 2)
    const history: LedgerHistory = [
      { result: err('RESOURCE_EXHAUSTED'), turnIndex: 0 },
      { result: err('RESOURCE_EXHAUSTED'), turnIndex: 1 },
      { result: ok(), turnIndex: 2 },                        // success resets
      { result: err('RESOURCE_EXHAUSTED'), turnIndex: 3 },   // post-success count=1
    ];
    expect(checkPreflightResourceGate(toolCall('my_tool'), makeMockReader(history), registry)).toBeNull();
  });

  it('fires again once post-success errors reach threshold', () => {
    const registry = makeRegistry('my_tool', 2);
    const history: LedgerHistory = [
      { result: err('RESOURCE_EXHAUSTED'), turnIndex: 0 }, // pre-success
      { result: err('RESOURCE_EXHAUSTED'), turnIndex: 1 }, // pre-success
      { result: err('RESOURCE_EXHAUSTED'), turnIndex: 2 }, // pre-success
      { result: ok(), turnIndex: 3 },                      // success resets
      { result: err('RESOURCE_EXHAUSTED'), turnIndex: 4 }, // post-success count=1
      { result: err('RESOURCE_EXHAUSTED'), turnIndex: 5 }, // post-success count=2 → fires
    ];
    const result = checkPreflightResourceGate(toolCall('my_tool'), makeMockReader(history), registry);
    expect(result).not.toBeNull();
    expect(result?.content).toMatch(/pre-flight resource gate/i);
  });

  it('a success at the end of history clears everything', () => {
    const registry = makeRegistry('my_tool', 1);
    const history: LedgerHistory = [
      { result: err('RESOURCE_EXHAUSTED'), turnIndex: 0 },
      { result: err('RESOURCE_EXHAUSTED'), turnIndex: 1 },
      { result: ok(), turnIndex: 2 }, // most recent is success → tail is empty
    ];
    expect(checkPreflightResourceGate(toolCall('my_tool'), makeMockReader(history), registry)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Failure isolation
// ---------------------------------------------------------------------------

describe('checkPreflightResourceGate — failure isolation', () => {
  it('returns null when registry.get() throws (fail-open contract)', () => {
    // A custom PreflightResourceRegistry whose get() throws — must degrade gracefully.
    const throwingRegistry = new PreflightResourceRegistry([]);
    // Override get() to throw after construction.
    (throwingRegistry as unknown as { get: () => never }).get = (): never => {
      throw new Error('registry.get() exploded');
    };
    const reader = makeMockReader(exhaustionHistory(5));
    expect(() =>
      checkPreflightResourceGate(toolCall('my_tool'), reader, throwingRegistry),
    ).not.toThrow();
    expect(checkPreflightResourceGate(toolCall('my_tool'), reader, throwingRegistry)).toBeNull();
  });

  it('returns null when the ledger lookup throws', () => {
    const throwingReader: ToolCallLedgerReader = {
      currentRound: 0,
      ledger: new ToolCallLedger(),
      lookup(): never {
        throw new Error('ledger exploded');
      },
    };
    const registry = makeRegistry('my_tool', 1);
    expect(() =>
      checkPreflightResourceGate(toolCall('my_tool'), throwingReader, registry),
    ).not.toThrow();
    expect(checkPreflightResourceGate(toolCall('my_tool'), throwingReader, registry)).toBeNull();
  });

  it('returns null when the isExhaustionError predicate throws', () => {
    const registry = new PreflightResourceRegistry([
      {
        toolName: 'my_tool',
        isExhaustionError: () => {
          throw new Error('predicate exploded');
        },
        threshold: 1,
      },
    ]);
    const reader = makeMockReader(exhaustionHistory(5));
    expect(() => checkPreflightResourceGate(toolCall('my_tool'), reader, registry)).not.toThrow();
    expect(checkPreflightResourceGate(toolCall('my_tool'), reader, registry)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Registry immutability
// ---------------------------------------------------------------------------

describe('PreflightResourceRegistry — immutability', () => {
  it('stored precondition objects are frozen', () => {
    const precondition: ResourcePrecondition = {
      toolName: 'my_tool',
      isExhaustionError: () => false,
    };
    const registry = new PreflightResourceRegistry([precondition]);
    const stored = registry.get('my_tool');
    expect(stored).toBeDefined();
    expect(Object.isFrozen(stored)).toBe(true);
  });

  it('mutating the original precondition after registration does not affect the stored copy', () => {
    const precondition = {
      toolName: 'my_tool',
      isExhaustionError: (_c: string) => false,
      threshold: 2,
    };
    const registry = new PreflightResourceRegistry([precondition]);
    // Mutate the original — stored copy must be unaffected.
    (precondition as { threshold: number }).threshold = 999;
    expect(registry.get('my_tool')?.threshold).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Turn-window release
// ---------------------------------------------------------------------------

describe('checkPreflightResourceGate — turn-window release', () => {
  it('releases the gate once ledger pruning drops entries below threshold', () => {
    const turnWindow = 3;
    const wiring = new ToolCallLedgerWiring(new ToolCallLedger(turnWindow));
    const registry = makeRegistry('my_tool', 2);
    const c = toolCall('my_tool', { q: 'x' });
    const record = (): void => {
      // Record through the same fingerprint the dispatcher uses.
      wiring.record(c.name, repeatFailureFingerprint(c), err('RESOURCE_EXHAUSTED'));
    };

    wiring.beginRound();
    record();
    wiring.beginRound();
    record();
    expect(checkPreflightResourceGate(c, wiring, registry)).not.toBeNull();

    // Advance past the window with no further observations of this call.
    for (let i = 0; i <= turnWindow + 1; i++) wiring.beginRound();
    expect(wiring.lookup(c)).toHaveLength(0);
    expect(checkPreflightResourceGate(c, wiring, registry)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// DEFAULT_PREFLIGHT_REGISTRY — web_scrape
// ---------------------------------------------------------------------------

describe('DEFAULT_PREFLIGHT_REGISTRY — web_scrape', () => {
  it('recognises rate-limit errors for web_scrape', () => {
    expect(WEB_SCRAPE_RATE_LIMIT_PRECONDITION.isExhaustionError('rate limit exceeded')).toBe(true);
    expect(WEB_SCRAPE_RATE_LIMIT_PRECONDITION.isExhaustionError('429 Too Many Requests')).toBe(true);
    expect(WEB_SCRAPE_RATE_LIMIT_PRECONDITION.isExhaustionError('search mode is unavailable')).toBe(true);
    expect(WEB_SCRAPE_RATE_LIMIT_PRECONDITION.isExhaustionError('quota exceeded')).toBe(true);
    expect(
      WEB_SCRAPE_RATE_LIMIT_PRECONDITION.isExhaustionError(
        'web_scrape search mode requires a search backend. Set EXA_API_KEY (free tier at https://exa.ai)',
      ),
    ).toBe(true);
  });

  it('does not flag errors that merely mention EXA_API_KEY', () => {
    expect(
      WEB_SCRAPE_RATE_LIMIT_PRECONDITION.isExhaustionError('invalid URL; note EXA_API_KEY is configured'),
    ).toBe(false);
  });

  it('does not flag unrelated web_scrape errors', () => {
    expect(WEB_SCRAPE_RATE_LIMIT_PRECONDITION.isExhaustionError('DNS lookup failed')).toBe(false);
    expect(WEB_SCRAPE_RATE_LIMIT_PRECONDITION.isExhaustionError('timeout after 30s')).toBe(false);
    expect(WEB_SCRAPE_RATE_LIMIT_PRECONDITION.isExhaustionError('404 Not Found')).toBe(false);
  });

  it('gates web_scrape after threshold rate-limit errors', () => {
    const history: LedgerHistory = Array.from({ length: DEFAULT_RESOURCE_GATE_THRESHOLD }, (_, i) => ({
      result: rateLimitErr(),
      turnIndex: i,
    }));
    const c = toolCall('web_scrape', { url: 'https://example.com', mode: 'search' });
    const result = checkPreflightResourceGate(c, makeMockReader(history), DEFAULT_PREFLIGHT_REGISTRY);
    expect(result).not.toBeNull();
    expect(result?.content).toMatch(/web_scrape/);
    expect(result?.content).toMatch(/pre-flight resource gate/i);
  });

  it('passes through web_scrape with below-threshold rate-limit errors', () => {
    const history: LedgerHistory = [{ result: rateLimitErr(), turnIndex: 0 }];
    const c = toolCall('web_scrape', { url: 'https://example.com' });
    expect(checkPreflightResourceGate(c, makeMockReader(history), DEFAULT_PREFLIGHT_REGISTRY)).toBeNull();
  });

  it('passes through web_scrape with non-exhaustion errors', () => {
    const history: LedgerHistory = Array.from({ length: 5 }, (_, i) => ({
      result: err('timeout'),
      turnIndex: i,
    }));
    const c = toolCall('web_scrape', { url: 'https://example.com' });
    expect(checkPreflightResourceGate(c, makeMockReader(history), DEFAULT_PREFLIGHT_REGISTRY)).toBeNull();
  });

  it('DEFAULT_PREFLIGHT_REGISTRY has web_scrape registered', () => {
    expect(DEFAULT_PREFLIGHT_REGISTRY.get('web_scrape')).toBeDefined();
    expect(DEFAULT_PREFLIGHT_REGISTRY.size).toBeGreaterThanOrEqual(1);
  });

  it.each([
    ['web_scrape HTTP 404 Not Found for https://api.example.com/rate-limit/v2', false],
    ['Exa Search HTTP 429', true],
    ['Exa Search HTTP 4290', false],
  ] as const)('classifies %s as exhaustion: %s', (content, expected) => {
    expect(WEB_SCRAPE_RATE_LIMIT_PRECONDITION.isExhaustionError(content)).toBe(expected);
  });
});

// ---------------------------------------------------------------------------
// Integration: SessionToolDispatcher wires DEFAULT_PREFLIGHT_REGISTRY
// ---------------------------------------------------------------------------

describe('integration — SessionToolDispatcher wires preflight gate', () => {
  it('gates web_scrape via the dispatcher after threshold rate-limit errors', async () => {
    const { SessionToolDispatcher } = await import('./dispatcher.js');
    const wiring = new ToolCallLedgerWiring(new ToolCallLedger(10));

    // One session-lifetime dispatcher: each execute() call is one provider-loop
    // entry, so beginRound() advances the shared ledger's round per call.
    let handlerCalls = 0;
    const dispatcher = new SessionToolDispatcher({
      handlers: new Map([
        [
          'web_scrape',
          async () => {
            handlerCalls += 1;
            return rateLimitErr();
          },
        ],
      ]),
      schemas: [
        {
          name: 'web_scrape',
          description: 'scrape',
          input_schema: { type: 'object' as const, properties: {} },
        },
      ],
      hookRegistry: undefined,
      toolCallLedger: wiring,
    });

    const webScrapeCall = toolCall('web_scrape', { url: 'https://example.com', mode: 'search' });

    // Execute threshold times — the gate checks BEFORE execution so each of
    // these actually runs and records an error. Gate fires on call threshold+1.
    for (let i = 0; i < DEFAULT_RESOURCE_GATE_THRESHOLD; i++) {
      const result = await dispatcher.execute(webScrapeCall);
      expect(result.isError).toBe(true);
      expect(result.content).not.toMatch(/pre-flight resource gate/i);
    }
    // Each execute() advanced the round exactly once (round index is 0-based).
    expect(wiring.currentRound).toBe(DEFAULT_RESOURCE_GATE_THRESHOLD - 1);
    expect(handlerCalls).toBe(DEFAULT_RESOURCE_GATE_THRESHOLD);

    // Next call: threshold errors are in the ledger, gate fires before execution
    const suppressed = await dispatcher.execute(webScrapeCall);
    expect(handlerCalls).toBe(DEFAULT_RESOURCE_GATE_THRESHOLD);
    expect(suppressed.isError).toBe(true);
    expect(suppressed.failureClass).toBe('repeat-failure');
    expect(suppressed.content).toMatch(/pre-flight resource gate/i);
    expect(suppressed.content).toMatch(/web_scrape/);
  });

  it('custom preflightRegistry overrides DEFAULT_PREFLIGHT_REGISTRY', async () => {
    const { SessionToolDispatcher } = await import('./dispatcher.js');
    const wiring = new ToolCallLedgerWiring(new ToolCallLedger(10));

    // Empty registry — no preconditions → gate never fires
    const emptyRegistry = new PreflightResourceRegistry([]);

    const dispatcher = new SessionToolDispatcher({
      handlers: new Map([['web_scrape', async () => rateLimitErr()]]),
      schemas: [
        {
          name: 'web_scrape',
          description: 'scrape',
          input_schema: { type: 'object' as const, properties: {} },
        },
      ],
      hookRegistry: undefined,
      toolCallLedger: wiring,
      preflightRegistry: emptyRegistry,
    });

    const webScrapeCall = toolCall('web_scrape', { url: 'https://example.com', mode: 'search' });

    // Well above threshold — but empty registry means gate never fires
    for (let i = 0; i < DEFAULT_RESOURCE_GATE_THRESHOLD + 5; i++) {
      const result = await dispatcher.execute(webScrapeCall);
      expect(result.content).not.toMatch(/pre-flight resource gate/i);
    }
  });
});
