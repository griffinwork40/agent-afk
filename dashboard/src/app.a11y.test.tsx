/**
 * Whole-app accessibility behaviour: focus goes somewhere sensible and axe
 * finds nothing. (Colour is measured in globals.contrast.test.ts; layout, zoom and
 * forced colours need a real browser: scripts/a11y-browser.mjs.)
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import axe from 'axe-core';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './app';
import { clearCommandsCache } from './components/composer';
import { apiFetch } from './lib/api';
import type { PendingApproval, SessionSummary } from './types/api';

vi.mock('./lib/api', () => ({ apiFetch: vi.fn(), getToken: () => null, ApiError: class extends Error {} }));

const state = vi.hoisted(() => ({ sessions: [] as SessionSummary[], approvals: [] as PendingApproval[] }));
vi.mock('./hooks/use-sessions', () => ({ useSessions: () => ({ sessions: state.sessions, loading: false, refresh: async () => {} }) }));
vi.mock('./hooks/use-pending-approvals', () => ({
  usePendingApprovals: () => ({ approvals: state.approvals, pendingSessionIds: new Set(state.approvals.map((a) => a.sessionId)) }),
}));

const question = (sessionId: string): PendingApproval => ({ id: `q-${sessionId}`, sessionId, request: { type: 'confirm', message: 'Deploy the build?' } });
let streams: ReadableStreamDefaultController<Uint8Array>[];

beforeAll(() => {
  // index.html sets both in the real page.
  document.documentElement.lang = 'en';
  document.title = 'AFK';
  Element.prototype.scrollIntoView = vi.fn();
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never;
});
beforeEach(() => {
  clearCommandsCache();
  streams = [];
  state.sessions = [
    { id: 'one', mode: 'live', title: 'First chat', titleExplicit: true },
    { id: 'two', mode: 'live', title: 'Second chat', titleExplicit: true },
  ];
  state.approvals = [];
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true, body: new ReadableStream<Uint8Array>({ start: (c) => { streams.push(c); } }),
  })));
  vi.mocked(apiFetch).mockReset().mockImplementation(async (url) => {
    if (url === '/api/models') return { models: [{ id: 'sonnet', label: 'Sonnet' }] };
    if (url === '/api/commands') return { commands: [] };
    if (url === '/api/schedules') return { schedules: [{ id: 'n', name: 'Nightly triage', command: '/t', cron: '0 2 * * *', enabled: true, createdAt: '' }] };
    if (url === '/api/daemon/status') return { running: true, tasks: 1 };
    if (url === '/api/memory/hot') return { content: '# Notes', usage: { chars: 7, tokens: 2, maxTokens: 1500, pct: 1, truncated: false } };
    if (url === '/api/bg-jobs') return { jobs: [{ jobId: 'j', subagentId: 's', label: 'Trace', model: 'claude-sonnet-4-6', startedAt: 1, status: 'running', promptHash: 'h', schemaVersion: 1 }] };
    if (url === '/api/handoffs') return { handoffs: [{ taskId: 't', sessionId: 's', createdAt: new Date().toISOString(), status: 'pending', question: { message: 'Publish?', type: 'text' } }] };
    if (url === '/api/config') return { version: '1', nodeVersion: '22', model: 'sonnet', stateDir: '/s', configDir: '/c', afkHome: '/h', webPort: 1, webHost: 'h' };
    return {};
  });
});
afterEach(() => vi.unstubAllGlobals());

/** The permanent sidebar; the phone drawer holds a second, inert copy. */
const sidebar = () => within(document.querySelector<HTMLElement>('.md\\:block')!);
const openChat = async (title: string) => {
  const seen = streams.length;
  fireEvent.click(sidebar().getByText(title).closest('button')!);
  await waitFor(() => expect(streams.length).toBeGreaterThan(seen));
};
const emit = (record: unknown, replay = false) => act(async () => {
  streams.at(-1)!.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ record, replay })}\n\n`));
});
const field = () => screen.getByRole('textbox', { name: 'Message' });

describe('getting around by keyboard', () => {
  it('starts with skip links that move focus', async () => {
    render(<App />);
    await openChat('First chat');
    expect(document.querySelector('a[href],button')).toHaveTextContent('Skip to message field');
    fireEvent.click(screen.getByRole('link', { name: 'Skip to message field' }));
    expect(field()).toHaveFocus();
    fireEvent.click(screen.getByRole('link', { name: 'Skip to content' }));
    expect(screen.getByRole('main')).toHaveFocus();
  });

  it('moves to the view chosen in the palette, and opens no palette over a dialog', async () => {
    render(<App />);
    fireEvent.click(sidebar().getByRole('button', { name: 'Schedules' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Run history for Nightly triage' }));
    fireEvent.keyDown(document.activeElement!, { key: 'k', metaKey: true });
    expect(screen.queryByTestId('command-palette')).toBeNull();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    fireEvent.keyDown(document.activeElement!, { key: 'k', metaKey: true });
    const input = screen.getByPlaceholderText(/Search sessions/);
    fireEvent.change(input, { target: { value: 'memory' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(screen.getByRole('main')).toHaveFocus());
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Memory');
  });

  it('puts a new chat straight into the message field', async () => {
    vi.mocked(apiFetch).mockImplementation(async (url, init) => {
      if (url === '/api/sessions' && init?.method === 'POST') {
        state.sessions = [...state.sessions, { id: 'new', mode: 'live' }];
        return { session: { id: 'new' } };
      }
      return { models: [], commands: [] };
    });
    render(<App />);
    fireEvent.click(sidebar().getByRole('button', { name: 'New chat' }));
    await waitFor(() => expect(field()).toHaveFocus());
  });
});

describe('structure', () => {
  const check = async () => {
    const { violations } = await axe.run(document, { rules: { 'color-contrast': { enabled: false } } });
    expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html.slice(0, 120)).join(' | ')}`)).toEqual([]);
  };
  it.each(['Memory', 'Schedules', 'Jobs', 'Handoffs', 'Settings'])('%s has no violations and one h1', async (view) => {
    render(<App />);
    fireEvent.click(sidebar().getByRole('button', { name: view }));
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    await check();
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
  });
  it('lists the chats and marks the open one', async () => {
    render(<App />);
    await openChat('First chat');
    const items = within(sidebar().getByRole('region', { name: 'Chats' })).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(items.map((li) => within(li).getAllByRole('button')[0]!.getAttribute('aria-current'))).toEqual(['true', null]);
  });
  it('a chat with a question, a queue and an answer has no violations', async () => {
    const { rerender } = render(<App />);
    await openChat('First chat');
    await emit({ kind: 'user', text: 'Hello' });
    await emit({ kind: 'assistant', text: '# Title\n\nAnswer with `code`.' });
    fireEvent.change(field(), { target: { value: 'queued' } });
    fireEvent.keyDown(field(), { key: 'Enter' });
    state.approvals = [question('one'), question('two')];
    rerender(<App />);
    await check();
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
  });
  it('the command palette has no violations', async () => {
    render(<App />);
    fireEvent.keyDown(window, { key: 'k', metaKey: true });
    await screen.findByTestId('command-palette');
    await check();
  });
});
