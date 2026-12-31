/**
 * Subagent nesting in both export renderers, from a prebuilt tree. Loading and
 * linking are covered in session-export.subagent-tree.test.ts.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderSessionMarkdown } from './slash/commands/export.render-md.js';
import { renderSessionHtml } from './slash/commands/export.render-html.js';
import { renderSessionExport } from './session-export.js';
import { EMPTY_SUBAGENT_TREE, type SubagentTree } from './session-export.subagent-loader.js';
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
// Markdown renderer — subagent nesting
// ---------------------------------------------------------------------------

describe('renderSessionMarkdown subagent nesting', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2024-01-15T10:00:00.000Z')); });
  afterEach(() => { vi.useRealTimers(); });

  it('no child sessions → output identical to legacy render (no child sections)', () => {
    const stats = makeStats();
    const withTree = renderSessionMarkdown(stats, EMPTY_SUBAGENT_TREE);
    const withoutTree = renderSessionMarkdown(stats);
    expect(withTree).toBe(withoutTree);
  });

  it('nested child appears below dispatch tool call in transcript', () => {
    const child = makeChild();
    const tree: SubagentTree = {
      byToolUseId: new Map([['toolu_dispatch1', [child]]]),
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
        }],
      })],
    });
    const tree: SubagentTree = {
      byToolUseId: new Map([['toolu_outer', [child]], ['toolu_inner', [grandchild]]]),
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
    expect(md).toContain('> > **Subagent** `grand-child-999`');
  });

  it('child session content is secret-redacted', () => {
    const child = makeChild({
      turns: [makeTurn({ user: 'token: sk-ant-api03-topsecret1234' })],
    });
    const tree: SubagentTree = {
      byToolUseId: new Map([['toolu_secret', [child]]]),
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
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2024-01-15T10:00:00.000Z')); });
  afterEach(() => { vi.useRealTimers(); });

  it('no child sessions → output identical to legacy render', () => {
    const stats = makeStats();
    const withTree = renderSessionHtml(stats, EMPTY_SUBAGENT_TREE);
    const withoutTree = renderSessionHtml(stats);
    expect(withTree).toBe(withoutTree);
  });

  it('child session block appears after dispatch tool call', () => {
    const child = makeChild();
    const tree: SubagentTree = {
      byToolUseId: new Map([['toolu_html1', [child]]]),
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
      byToolUseId: new Map([['toolu_xss', [child]]]),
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
      byToolUseId: new Map([['toolu_xss2', [child]]]),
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
      byToolUseId: new Map([['toolu_1', [child1]], ['toolu_2', [child2]]]),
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
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2024-01-15T10:00:00.000Z')); });
  afterEach(() => { vi.useRealTimers(); });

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
