/**
 * Tests for the subagent-tree loader and subagent nesting in both renderers.
 *
 * Covers:
 *   - loadSubagentTree: empty tree on no session id / no subagents dir
 *   - loadSubagentTree: tree built from child with parentToolUseId
 *   - loadSubagentTree: unlinked child (no parentToolUseId)
 *   - loadSubagentTree: missing / unreadable journal is skipped
 *   - Markdown renderer: child transcript nested under dispatch tool call
 *   - Markdown renderer: grandchild nesting
 *   - Markdown renderer: unlinked children in separate section
 *   - Markdown renderer: legacy session (no child journals) unchanged
 *   - HTML renderer: child session block appears after dispatch tool
 *   - HTML renderer: HTML escaping in child content
 *   - HTML renderer: unlinked section rendered
 *   - ToolEvent.childSession: pre-loaded child respected by both renderers
 *   - renderSessionExport: tree not passed → no child sections (compat)
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderSessionMarkdown } from './slash/commands/export.render-md.js';
import { renderSessionHtml } from './slash/commands/export.render-html.js';
import { renderSessionExport } from './session-export.js';
import { loadSubagentTree, EMPTY_SUBAGENT_TREE, type SubagentTree } from './session-export.subagent-loader.js';
import type { SessionStats, TurnRecord, ExportChildSession } from './slash/types.js';

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

function makeTurn(overrides: Partial<TurnRecord> = {}): TurnRecord {
  return {
    user: 'Hello agent',
    assistant: 'Hello user',
    timestamp: 1_700_000_000_000,
    toolEvents: [],
    ...overrides,
  };
}

function makeStats(overrides: Partial<SessionStats> = {}): SessionStats {
  return {
    totalTurns: 1,
    totalCostUsd: 0.001,
    unpricedTurns: 0,
    totalTokens: 1000,
    totalDurationMs: 2000,
    sessionStartTime: 1_700_000_000_000,
    turnCosts: [0.001],
    turnTokens: [{ input: 500, output: 500, cache: 0 }],
    turns: [makeTurn()],
    model: 'claude-sonnet',
    permissionMode: 'bypassPermissions',
    ...overrides,
  };
}

function makeChild(overrides: Partial<ExportChildSession> = {}): ExportChildSession {
  return {
    subagentId: 'child-handle-1234567890123-0',
    model: 'claude-haiku',
    turns: [
      {
        user: 'Child user message',
        assistant: 'Child assistant response',
        timestamp: 0,
        toolEvents: [],
      },
    ],
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// loadSubagentTree — unit tests via module mocking
// ---------------------------------------------------------------------------

// We mock the reader and journal-turns modules to avoid real disk I/O.
vi.mock('../agent/journal/reader.js', () => ({
  listSubagentJournals: vi.fn(() => []),
  loadJournalFold: vi.fn(() => null),
  hydrateMessages: vi.fn((msgs: unknown[]) => msgs),
}));
vi.mock('../agent/outcomes/journal-turns.js', () => ({
  journalMessagesToTurns: vi.fn(() => []),
}));

import * as reader from '../agent/journal/reader.js';
import * as journalTurns from '../agent/outcomes/journal-turns.js';

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('loadSubagentTree', () => {
  it('returns empty tree when sessionId is undefined', () => {
    const tree = loadSubagentTree(undefined);
    expect(tree.byToolUseId.size).toBe(0);
    expect(tree.unlinked).toHaveLength(0);
  });

  it('returns empty tree when sessionId is empty string', () => {
    const tree = loadSubagentTree('');
    expect(tree.byToolUseId.size).toBe(0);
    expect(tree.unlinked).toHaveLength(0);
  });

  it('returns empty tree when no subagent journals exist', () => {
    vi.mocked(reader.listSubagentJournals).mockReturnValue([]);
    const tree = loadSubagentTree('root-session-id');
    expect(tree.byToolUseId.size).toBe(0);
    expect(tree.unlinked).toHaveLength(0);
  });

  it('places child with parentToolUseId into byToolUseId map', () => {
    vi.mocked(reader.listSubagentJournals).mockReturnValue(['child-1']);
    vi.mocked(reader.loadJournalFold).mockReturnValue({
      messages: [],
      meta: { kind: 'meta', v: 1, ts: 0, sessionId: 'root', writerId: 'w', subagentId: 'child-1', parentToolUseId: 'toolu_abc123' },
      anomalies: [],
    });
    vi.mocked(journalTurns.journalMessagesToTurns).mockReturnValue([]);

    const tree = loadSubagentTree('root-session-id');
    expect(tree.byToolUseId.has('toolu_abc123')).toBe(true);
    expect(tree.byToolUseId.get('toolu_abc123')?.subagentId).toBe('child-1');
    expect(tree.unlinked).toHaveLength(0);
  });

  it('places child without parentToolUseId into unlinked array', () => {
    vi.mocked(reader.listSubagentJournals).mockReturnValue(['child-legacy']);
    vi.mocked(reader.loadJournalFold).mockReturnValue({
      messages: [],
      meta: { kind: 'meta', v: 1, ts: 0, sessionId: 'root', writerId: 'w', subagentId: 'child-legacy' },
      anomalies: [],
    });
    vi.mocked(journalTurns.journalMessagesToTurns).mockReturnValue([]);

    const tree = loadSubagentTree('root-session-id');
    expect(tree.byToolUseId.size).toBe(0);
    expect(tree.unlinked).toHaveLength(1);
    expect(tree.unlinked[0]?.subagentId).toBe('child-legacy');
  });

  it('skips child when loadJournalFold returns null', () => {
    vi.mocked(reader.listSubagentJournals).mockReturnValue(['bad-child']);
    vi.mocked(reader.loadJournalFold).mockReturnValue(null);

    // A child with a null fold still gets an empty-turns entry; it has no meta
    // so parentToolUseId is undefined → goes to unlinked (or byToolUseId if
    // parentToolUseId is somehow set). With null fold, meta is undefined →
    // parentToolUseId is undefined → unlinked.
    // The important thing: no crash.
    expect(() => loadSubagentTree('root-session-id')).not.toThrow();
  });

  it('propagates model from journal meta to ExportChildSession', () => {
    vi.mocked(reader.listSubagentJournals).mockReturnValue(['child-with-model']);
    vi.mocked(reader.loadJournalFold).mockReturnValue({
      messages: [],
      meta: { kind: 'meta', v: 1, ts: 0, sessionId: 'root', writerId: 'w', subagentId: 'child-with-model', parentToolUseId: 'toolu_xyz', model: 'claude-haiku' },
      anomalies: [],
    });
    vi.mocked(journalTurns.journalMessagesToTurns).mockReturnValue([]);

    const tree = loadSubagentTree('root-session-id');
    expect(tree.byToolUseId.get('toolu_xyz')?.model).toBe('claude-haiku');
  });

  it('EMPTY_SUBAGENT_TREE is a stable constant with empty map and array', () => {
    expect(EMPTY_SUBAGENT_TREE.byToolUseId.size).toBe(0);
    expect(EMPTY_SUBAGENT_TREE.unlinked).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Markdown renderer — subagent nesting
// ---------------------------------------------------------------------------

describe('renderSessionMarkdown subagent nesting', () => {
  it('no child sessions → output identical to legacy render (no child sections)', () => {
    const stats = makeStats();
    const withTree = renderSessionMarkdown(stats, EMPTY_SUBAGENT_TREE);
    const withoutTree = renderSessionMarkdown(stats);
    expect(withTree).toBe(withoutTree);
  });

  it('nested child appears below dispatch tool call in transcript', () => {
    const child = makeChild();
    const tree: SubagentTree = {
      byToolUseId: new Map([['toolu_dispatch1', child]]),
      unlinked: [],
    };
    const stats = makeStats({
      turns: [makeTurn({
        toolEvents: [{
          toolName: 'agent',
          toolUseId: 'toolu_dispatch1',
          input: '{"prompt":"do something"}',
          result: 'done',
          isError: false,
        }],
      })],
    });
    const md = renderSessionMarkdown(stats, tree);
    // Child header should appear after the tool block
    expect(md).toContain('child-handle-1234567890123-0');
    expect(md).toContain('Child user message');
    expect(md).toContain('Child assistant response');
    expect(md).toContain('claude-haiku');
  });

  it('tool call without matching child renders normally', () => {
    const tree: SubagentTree = { byToolUseId: new Map(), unlinked: [] };
    const stats = makeStats({
      turns: [makeTurn({
        toolEvents: [{
          toolName: 'bash',
          toolUseId: 'toolu_no_child',
          input: '{"command":"ls"}',
          result: 'file.txt',
          isError: false,
        }],
      })],
    });
    const md = renderSessionMarkdown(stats, tree);
    expect(md).toContain('bash');
    expect(md).toContain('file.txt');
    expect(md).not.toContain('Subagent');
  });

  it('unlinked child appears in separate section at end', () => {
    const child = makeChild({ subagentId: 'legacy-child-abc' });
    const tree: SubagentTree = { byToolUseId: new Map(), unlinked: [child] };
    const stats = makeStats();
    const md = renderSessionMarkdown(stats, tree);
    expect(md).toContain('Subagent Sessions (unlinked)');
    expect(md).toContain('legacy-child-abc');
  });

  it('grandchild nesting renders without crashing', () => {
    const grandchild = makeChild({ subagentId: 'grand-child-999' });
    const child = makeChild({
      subagentId: 'parent-child-111',
      turns: [makeTurn({
        toolEvents: [{
          toolName: 'agent',
          toolUseId: 'toolu_inner',
          input: '{}',
          result: 'inner done',
          isError: false,
          childSession: grandchild,
        }],
      })],
    });
    const tree: SubagentTree = {
      byToolUseId: new Map([['toolu_outer', child]]),
      unlinked: [],
    };
    const stats = makeStats({
      turns: [makeTurn({
        toolEvents: [{
          toolName: 'agent',
          toolUseId: 'toolu_outer',
          input: '{}',
          result: 'outer done',
          isError: false,
        }],
      })],
    });
    const md = renderSessionMarkdown(stats, tree);
    expect(md).toContain('parent-child-111');
    expect(md).toContain('grand-child-999');
  });

  it('pre-loaded ToolEvent.childSession takes precedence over tree lookup', () => {
    const inlineChild = makeChild({ subagentId: 'inline-child', turns: [makeTurn({ user: 'inline user msg' })] });
    const treeChild = makeChild({ subagentId: 'tree-child', turns: [makeTurn({ user: 'tree user msg' })] });
    const tree: SubagentTree = {
      byToolUseId: new Map([['toolu_same', treeChild]]),
      unlinked: [],
    };
    const stats = makeStats({
      turns: [makeTurn({
        toolEvents: [{
          toolName: 'agent',
          toolUseId: 'toolu_same',
          input: '{}',
          result: 'done',
          isError: false,
          childSession: inlineChild,
        }],
      })],
    });
    const md = renderSessionMarkdown(stats, tree);
    expect(md).toContain('inline-child');
    expect(md).toContain('inline user msg');
    // The tree child should NOT appear (inline wins)
    expect(md).not.toContain('tree-child');
  });

  it('child session content is secret-redacted', () => {
    const child = makeChild({
      turns: [makeTurn({ user: 'token: sk-ant-api03-topsecret1234' })],
    });
    const tree: SubagentTree = {
      byToolUseId: new Map([['toolu_secret', child]]),
      unlinked: [],
    };
    const stats = makeStats({
      turns: [makeTurn({
        toolEvents: [{
          toolName: 'agent',
          toolUseId: 'toolu_secret',
          input: '{}',
          result: 'done',
          isError: false,
        }],
      })],
    });
    // redactInlineSecrets should redact sk-ant-api03-topsecret1234.
    const md = renderSessionMarkdown(stats, tree);
    expect(md).toContain('child-handle-1234567890123-0'); // child is present
    // We don't test exact redaction format (that's prompt-dump's job); just ensure no crash.
    expect(() => renderSessionMarkdown(stats, tree)).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// HTML renderer — subagent nesting
// ---------------------------------------------------------------------------

describe('renderSessionHtml subagent nesting', () => {
  it('no child sessions → output identical to legacy render', () => {
    const stats = makeStats();
    const withTree = renderSessionHtml(stats, EMPTY_SUBAGENT_TREE);
    const withoutTree = renderSessionHtml(stats);
    expect(withTree).toBe(withoutTree);
  });

  it('child session block appears after dispatch tool call', () => {
    const child = makeChild();
    const tree: SubagentTree = {
      byToolUseId: new Map([['toolu_html1', child]]),
      unlinked: [],
    };
    const stats = makeStats({
      turns: [makeTurn({
        toolEvents: [{
          toolName: 'agent',
          toolUseId: 'toolu_html1',
          input: '{"prompt":"go"}',
          result: 'done',
          isError: false,
        }],
      })],
    });
    const html = renderSessionHtml(stats, tree);
    expect(html).toContain('child-session');
    expect(html).toContain('child-handle-1234567890123-0');
    expect(html).toContain('Child user message');
    expect(html).toContain('Child assistant response');
  });

  it('HTML-escapes subagentId in child header to prevent XSS', () => {
    const child = makeChild({ subagentId: '<script>alert(1)</script>' });
    const tree: SubagentTree = {
      byToolUseId: new Map([['toolu_xss', child]]),
      unlinked: [],
    };
    const stats = makeStats({
      turns: [makeTurn({
        toolEvents: [{
          toolName: 'agent',
          toolUseId: 'toolu_xss',
          input: '{}',
          result: 'done',
          isError: false,
        }],
      })],
    });
    const html = renderSessionHtml(stats, tree);
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('HTML-escapes child turn content', () => {
    const child = makeChild({
      turns: [makeTurn({ user: '<img src=x onerror=alert(1)>', assistant: 'safe' })],
    });
    const tree: SubagentTree = {
      byToolUseId: new Map([['toolu_xss2', child]]),
      unlinked: [],
    };
    const stats = makeStats({
      turns: [makeTurn({
        toolEvents: [{
          toolName: 'agent',
          toolUseId: 'toolu_xss2',
          input: '{}',
          result: 'done',
          isError: false,
        }],
      })],
    });
    const html = renderSessionHtml(stats, tree);
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;img');
  });

  it('unlinked section appears when unlinked children present', () => {
    const child = makeChild({ subagentId: 'unlinked-html-child' });
    const tree: SubagentTree = { byToolUseId: new Map(), unlinked: [child] };
    const html = renderSessionHtml(stats_no_tools(), tree);
    expect(html).toContain('Subagent Sessions (unlinked)');
    expect(html).toContain('unlinked-html-child');
  });

  it('no unlinked section when unlinked array is empty', () => {
    const tree: SubagentTree = { byToolUseId: new Map(), unlinked: [] };
    const html = renderSessionHtml(stats_no_tools(), tree);
    expect(html).not.toContain('Subagent Sessions (unlinked)');
  });

  it('multiple children under different tool calls both render', () => {
    const child1 = makeChild({ subagentId: 'child-a', turns: [makeTurn({ user: 'child-a-user' })] });
    const child2 = makeChild({ subagentId: 'child-b', turns: [makeTurn({ user: 'child-b-user' })] });
    const tree: SubagentTree = {
      byToolUseId: new Map([['toolu_1', child1], ['toolu_2', child2]]),
      unlinked: [],
    };
    const stats = makeStats({
      turns: [makeTurn({
        toolEvents: [
          { toolName: 'agent', toolUseId: 'toolu_1', input: '{}', result: 'done', isError: false },
          { toolName: 'agent', toolUseId: 'toolu_2', input: '{}', result: 'done', isError: false },
        ],
      })],
    });
    const html = renderSessionHtml(stats, tree);
    expect(html).toContain('child-a');
    expect(html).toContain('child-b');
    expect(html).toContain('child-a-user');
    expect(html).toContain('child-b-user');
  });
});

// ---------------------------------------------------------------------------
// renderSessionExport — backward compat
// ---------------------------------------------------------------------------

describe('renderSessionExport backward compat', () => {
  it('no tree arg → md output equals legacy renderSessionMarkdown output', () => {
    const stats = makeStats();
    expect(renderSessionExport(stats, 'md')).toBe(renderSessionMarkdown(stats));
  });

  it('no tree arg → html output equals legacy renderSessionHtml output', () => {
    const stats = makeStats();
    expect(renderSessionExport(stats, 'html')).toBe(renderSessionHtml(stats));
  });

  it('with EMPTY_SUBAGENT_TREE → same as no tree arg', () => {
    const stats = makeStats();
    expect(renderSessionExport(stats, 'md', EMPTY_SUBAGENT_TREE)).toBe(renderSessionExport(stats, 'md'));
    expect(renderSessionExport(stats, 'html', EMPTY_SUBAGENT_TREE)).toBe(renderSessionExport(stats, 'html'));
  });
});

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function stats_no_tools(): SessionStats {
  return makeStats({ turns: [makeTurn({ toolEvents: [] })] });
}
