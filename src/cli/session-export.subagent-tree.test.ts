/** loadSubagentTree over real journal files, rendered through both exporters. */
import * as fs from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

import { createMessageJournal } from '../agent/journal/writer.js';
import { assistant, toolResult, user, useTmpAfkHome } from '../agent/journal/__test-utils__/helpers.js';
import type { JournalMessage, MessageJournal } from '../agent/journal/types.js';
import { getSubagentJournalPath } from '../paths.js';
import { createSessionStats } from './slash/session-stats.js';
import type { SessionStats, TurnRecord } from './slash/types.js';
import { loadSubagentTree, renderSessionExport, type SubagentTree } from './session-export.js';

const readFileSpy = vi.hoisted(() => ({ paths: [] as string[] }));
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  const readFileSync = ((...args: Parameters<typeof real.readFileSync>) => {
    readFileSpy.paths.push(String(args[0]));
    return real.readFileSync(...args);
  }) as typeof real.readFileSync;
  return { ...real, readFileSync };
});

useTmpAfkHome();
const ROOT = 'root-sess';

const call = (id: string, name = 'agent'): JournalMessage => ({
  role: 'assistant',
  content: [{ type: 'tool_use', id, name, input: { command: `run-${id}` } }],
});

function rootTurns(...ids: string[]): TurnRecord[] {
  return [{
    user: 'go', assistant: 'ok', timestamp: 0,
    toolEvents: ids.map((toolUseId) => ({ toolName: 'agent', toolUseId, input: '{}', result: 'done', isError: false })),
  }];
}

type ChildSpec = [id: string, parentToolUseId: string | undefined, messages: JournalMessage[]];

async function writeChildren(specs: ChildSpec[], after?: (id: string, j: MessageJournal) => void): Promise<void> {
  const root = createMessageJournal({ getSessionId: () => ROOT });
  for (const [id, parentToolUseId, messages] of specs) {
    const j = root.forSubagent(id, { model: 'm', ...(parentToolUseId ? { parentToolUseId } : {}) });
    messages.forEach((m, i) => j.append(i, m));
    after?.(id, j);
    await j.close();
  }
}

const ids = (tree: SubagentTree, toolUseId: string): string[] =>
  (tree.byToolUseId.get(toolUseId) ?? []).map((c) => c.subagentId);
const unlinkedIds = (tree: SubagentTree): string[] => tree.unlinked.map((c) => c.subagentId);

/** How many times each child's transcript is rendered, per format. */
function headerCounts(turns: TurnRecord[], tree: SubagentTree, childIds: string[]): number[] {
  const stats: SessionStats = { ...createSessionStats('m'), turns };
  const md = renderSessionExport(stats, 'md', tree);
  const html = renderSessionExport(stats, 'html', tree);
  return childIds.flatMap((id) => [
    md.split(`**Subagent** \`${id}\``).length - 1,
    html.split(`Subagent <code>${id}</code>`).length - 1,
  ]);
}

describe('loadSubagentTree', () => {
  it('returns an empty tree without a session id or subagent journals', () => {
    for (const id of [undefined, '', ROOT]) {
      const tree = loadSubagentTree(id, []);
      expect(tree.byToolUseId.size).toBe(0);
      expect(tree.unlinked).toEqual([]);
    }
  });

  it('nests a grandchild only under the child that dispatched it', async () => {
    await writeChildren([
      ['a', 't-a', [user('task a'), call('t-g'), toolResult('t-g', 'ok'), assistant('a done')]],
      ['b', 't-b', [user('task b'), assistant('b done')]],
      ['g', 't-g', [user('task g'), assistant('g done')]],
    ]);
    const turns = rootTurns('t-a', 't-b');
    const tree = loadSubagentTree(ROOT, turns);
    expect([ids(tree, 't-a'), ids(tree, 't-b'), ids(tree, 't-g')]).toEqual([['a'], ['b'], ['g']]);
    expect(tree.byToolUseId.get('t-a')?.[0]?.model).toBe('m');
    expect(tree.unlinked).toEqual([]);
    expect(headerCounts(turns, tree, ['a', 'b', 'g'])).toEqual([1, 1, 1, 1, 1, 1]);
    const md = renderSessionExport({ ...createSessionStats('m'), turns }, 'md', tree);
    expect(md).toContain('> > **Subagent** `g`');
    expect(md.indexOf('`g`')).toBeLessThan(md.indexOf('`b`'));
  });

  it('reads each journal once, however many siblings there are', async () => {
    const siblings = Array.from({ length: 8 }, (_, i) => `s${i}`);
    await writeChildren(siblings.map((s) => [s, `t-${s}`, [user(s), assistant('done')]]));
    const turns = rootTurns(...siblings.map((s) => `t-${s}`));
    readFileSpy.paths.length = 0;
    const tree = loadSubagentTree(ROOT, turns);
    expect(readFileSpy.paths.filter((p) => p.endsWith('.jsonl'))).toHaveLength(siblings.length);
    expect(headerCounts(turns, tree, siblings)).toEqual(siblings.flatMap(() => [1, 1]));
  });

  it('keeps every node of one compose call', async () => {
    const nodes = ['n1', 'n2', 'n3'];
    await writeChildren(nodes.map((n) => [n, 't-compose', [user(n), assistant('done')]]));
    const turns = rootTurns('t-compose');
    const tree = loadSubagentTree(ROOT, turns);
    expect(ids(tree, 't-compose')).toEqual(nodes);
    expect(headerCounts(turns, tree, nodes)).toEqual([1, 1, 1, 1, 1, 1]);
  });

  it('keeps turns that contain only tool calls', async () => {
    await writeChildren([['a', 't-a', [user('task'), call('t-x', 'bash'), toolResult('t-x', 'tool output'), assistant('end')]]]);
    const turns = rootTurns('t-a');
    const tree = loadSubagentTree(ROOT, turns);
    expect(tree.byToolUseId.get('t-a')?.[0]?.turns[1]?.toolEvents).toMatchObject([
      { toolName: 'bash', toolUseId: 't-x', result: 'tool output' },
    ]);
    for (const format of ['md', 'html'] as const) {
      expect(renderSessionExport({ ...createSessionStats('m'), turns }, format, tree)).toContain('tool output');
    }
  });

  it('lists children without exactly one dispatch call as unlinked, once each', async () => {
    await writeChildren([
      ['legacy', undefined, [user('x'), call('t-under-legacy')]],
      ['nested', 't-under-legacy', [user('x')]],
      ['rewound', 't-gone', [user('x')]],
      ['dup1', 't-dup1', [user('x'), call('call_0')]],
      ['dup2', 't-dup2', [user('x'), call('call_0')]],
      ['ambiguous', 'call_0', [user('x')]],
    ]);
    const turns = rootTurns('t-dup1', 't-dup2');
    const tree = loadSubagentTree(ROOT, turns);
    expect(unlinkedIds(tree)).toEqual(['ambiguous', 'legacy', 'rewound']);
    const all = ['legacy', 'nested', 'rewound', 'dup1', 'dup2', 'ambiguous'];
    expect(headerCounts(turns, tree, all)).toEqual(all.flatMap(() => [1, 1]));
  });

  it('breaks a parent cycle and still lists both members once', async () => {
    await writeChildren([
      ['a', 't-in-b', [user('x'), call('t-in-a')]],
      ['b', 't-in-a', [user('x'), call('t-in-b')]],
    ]);
    const tree = loadSubagentTree(ROOT, []);
    expect(unlinkedIds(tree)).toEqual(['a']);
    expect(headerCounts([], tree, ['a', 'b'])).toEqual([1, 1, 1, 1]);
  });

  it('renders chains deeper than six levels', async () => {
    const chain = Array.from({ length: 9 }, (_, i) => `d${i}`);
    await writeChildren(chain.map((d, i) => [d, `t${i}`, [user(d), call(`t${i + 1}`)]]));
    const turns = rootTurns('t0');
    expect(headerCounts(turns, loadSubagentTree(ROOT, turns), chain)).toEqual(chain.flatMap(() => [1, 1]));
  });

  it('links a grandchild whose dispatch call was compacted away', async () => {
    await writeChildren(
      [['a', 't-a', [user('x'), call('t-g'), toolResult('t-g', 'ok')]], ['g', 't-g', [user('y')]]],
      (id, j) => {
        if (id !== 'a') return;
        j.truncate(0, 'compact');
        j.append(0, assistant('after compaction'));
      },
    );
    const tree = loadSubagentTree(ROOT, rootTurns('t-a'));
    expect(ids(tree, 't-g')).toEqual(['g']);
    expect(tree.unlinked).toEqual([]);
  });

  it('lists an unreadable journal instead of dropping it', async () => {
    await writeChildren([['bad', 't-bad', [user('x')]]]);
    fs.writeFileSync(getSubagentJournalPath(ROOT, 'bad'), 'not json\n');
    const tree = loadSubagentTree(ROOT, rootTurns('t-bad'));
    expect(tree.unlinked).toEqual([{ subagentId: 'bad', turns: [] }]);
    expect(renderSessionExport({ ...createSessionStats('m') }, 'md', tree)).toContain('No readable messages');
  });

  // Fixture: session recorded before #4909 — tool events have no toolUseId (the
  // field is absent/empty). The child journal also has no parentToolUseId, because
  // that meta field was not written before #4909. Such children must appear as
  // unlinked (not dropped), and both renderers must succeed.
  it('pre-#4909 fixture: child with no parentToolUseId listed as unlinked, export succeeds', async () => {
    // Write child journal with no parentToolUseId (parentToolUseId === undefined,
    // simulating a journal written before #4909 introduced the field).
    const root = createMessageJournal({ getSessionId: () => ROOT });
    const j = root.forSubagent('pre4909-child', { model: 'm' }); // no parentToolUseId
    j.append(0, user('legacy task'));
    j.append(0, assistant('legacy response'));
    await j.close();

    // Root turns whose agent call has no toolUseId (pre-#4909 style).
    const turns: TurnRecord[] = [{
      user: 'run something',
      assistant: 'done',
      timestamp: 0,
      toolEvents: [{ toolName: 'agent', toolUseId: '', input: '{}', result: 'done', isError: false }],
    }];
    const tree = loadSubagentTree(ROOT, turns);
    // Child must be listed once as unlinked, not dropped.
    expect(unlinkedIds(tree)).toEqual(['pre4909-child']);
    expect(tree.byToolUseId.size).toBe(0);
    // Both renderers must succeed and include the child in the unlinked section.
    for (const format of ['md', 'html'] as const) {
      const out = renderSessionExport({ ...createSessionStats('m'), turns }, format, tree);
      expect(out).toContain('pre4909-child');
      expect(out).toContain('Subagent Sessions (unlinked)');
    }
  });
});
