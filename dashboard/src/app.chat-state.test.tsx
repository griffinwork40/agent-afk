/** Whole-app behaviour with several chats: questions, queues and states stay with their own chat. */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
  Element.prototype.scrollIntoView = vi.fn();
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never;
});
beforeEach(() => {
  clearCommandsCache();
  streams = [];
  sessionStorage.clear();
  state.sessions = [
    { id: 'one', mode: 'live', title: 'First chat', titleExplicit: true, busy: false },
    { id: 'two', mode: 'live', title: 'Second chat', titleExplicit: true, busy: false },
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
const field = () => screen.getByTestId('composer-textarea');

describe('a waiting question', () => {
  it('is answered in its own chat and only pointed to elsewhere', async () => {
    const { rerender } = render(<App />);
    await openChat('Second chat');
    const announcer = screen.getByTestId('question-announcer');
    expect(announcer).toBeEmptyDOMElement(); // mounted before there is anything to say
    state.approvals = [question('one')];
    rerender(<App />);

    expect(screen.queryByRole('dialog', { name: 'Approval required' })).toBeNull();
    expect(screen.getByTestId('question-announcer')).toBe(announcer);
    expect(announcer).toHaveTextContent('First chat needs you. Approval required: Deploy the build?');
    expect(document.title).toBe('(1 waiting) Second chat · AFK');
    expect(sidebar().getByText('Needs Input')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Answer in First chat' }));
    const card = await screen.findByRole('dialog', { name: 'Approval required' });
    await waitFor(() => expect(card).toHaveFocus());
    expect(card).toHaveTextContent('Deploy the build?');
    expect(screen.queryByRole('region', { name: 'Waiting for you' })).toBeNull();
    fireEvent.click(within(card).getByRole('button', { name: 'Yes' }));
    await waitFor(() => expect(field()).toHaveFocus());
  });

  it('shows where you are when its own chat cannot be opened', async () => {
    state.approvals = [question('gone')];
    render(<App />);
    await openChat('Second chat');
    expect(screen.getByRole('dialog', { name: 'Approval required' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Waiting for you' })).toBeNull();
  });

  it('is announced again when the next question has the same words', async () => {
    const { rerender } = render(<App />);
    await openChat('Second chat');
    state.approvals = [question('one')];
    rerender(<App />);
    const first = screen.getByTestId('question-announcer').firstChild;
    state.approvals = [{ ...question('one'), id: 'another' }];
    rerender(<App />);
    expect(screen.getByTestId('question-announcer').firstChild).not.toBe(first);
  });

  it('can be reached from any other view', async () => {
    state.approvals = [question('one')];
    render(<App />);
    fireEvent.click(sidebar().getByRole('button', { name: 'Settings' }));
    expect(screen.getByRole('button', { name: 'Answer in First chat' })).toBeInTheDocument();
  });
});

describe('leaving a chat that is working', () => {
  it('keeps its queued messages, and keeps saying Running', async () => {
    render(<App />);
    await openChat('First chat');
    await emit({ kind: 'user', text: 'Long job' });
    fireEvent.change(field(), { target: { value: 'then this' } });
    fireEvent.keyDown(field(), { key: 'Enter' });
    expect(screen.getByText(/^Queued \(/).parentElement!).toHaveTextContent('then this');

    await openChat('Second chat');
    expect(screen.queryByText(/^Queued \(/)).toBeNull();
    const first = sidebar().getByText('First chat').closest('.group')!;
    expect(first).toHaveTextContent('Running');
    expect(first).toHaveTextContent('1 queued');
    expect(sidebar().getByText('Second chat').closest('.group')).toHaveTextContent('Idle');

    await openChat('First chat');
    expect(screen.getByText(/^Queued \(/).parentElement!).toHaveTextContent('then this');
    expect(vi.mocked(apiFetch).mock.calls.some(([url]) => String(url).endsWith('/prompt'))).toBe(false);
  });

  it('/clear stops a send that is on its way, even after the chat was left', async () => {
    const respond: Record<string, (v: unknown) => void> = {};
    let signal: AbortSignal | undefined;
    const base = vi.mocked(apiFetch).getMockImplementation()!;
    vi.mocked(apiFetch).mockImplementation((url, init) => {
      if (url === '/api/sessions/one/commands') return new Promise((resolve) => { respond['clear'] = resolve; });
      if (url === '/api/sessions/one/prompt') { signal = init?.signal ?? undefined; return new Promise(() => {}); }
      if (url === '/api/commands') return Promise.resolve({ commands: [{ name: '/clear', summary: 'Clear', kind: 'native', web: 'ok' }] });
      return base(url, init);
    });
    render(<App />);
    await openChat('First chat');
    await emit({ kind: 'user', text: 'Job' });
    fireEvent.change(field(), { target: { value: 'queued' } });
    fireEvent.keyDown(field(), { key: 'Enter' });
    await emit({ kind: 'done', durationMs: 1 });
    await waitFor(() => expect(signal).toBeDefined());
    fireEvent.change(field(), { target: { value: '/clear ' } });
    fireEvent.keyDown(field(), { key: 'Enter' });
    await waitFor(() => expect(respond['clear']).toBeDefined());
    await openChat('Second chat');
    expect(signal!.aborted).toBe(false);
    await act(async () => respond['clear']!({ blocks: [], control: { kind: 'clear' } }));
    expect(signal!.aborted).toBe(true);
    expect(sidebar().getByText('First chat').closest('.group')).not.toHaveTextContent('queued');
  });

  it('still shows messages that were queued when the chat ended', async () => {
    const { rerender } = render(<App />);
    await openChat('First chat');
    await emit({ kind: 'user', text: 'Long job' });
    fireEvent.change(field(), { target: { value: 'never sent' } });
    fireEvent.keyDown(field(), { key: 'Enter' });
    state.sessions = state.sessions.map((s) => (s.id === 'one' ? { ...s, mode: 'readonly', alive: false } : s));
    rerender(<App />);
    expect(screen.getByText(/ended before these messages were sent/)).toBeInTheDocument();
    expect(screen.getByText(/^Queued \(/).parentElement!).toHaveTextContent('never sent');
  });

  it('shows a failed turn as Failed, in the open chat and after leaving it', async () => {
    const { rerender } = render(<App />);
    await openChat('First chat');
    await emit({ kind: 'user', text: 'Go' });
    await emit({ kind: 'error', message: 'provider exploded' });
    const row = () => sidebar().getByText('First chat').closest('.group');
    expect(row()).toHaveTextContent('Failed');
    expect(screen.getByRole('img', { name: 'Last turn failed' })).toBeInTheDocument();
    state.sessions = state.sessions.map((s) => (s.id === 'one' ? { ...s, lastTurnFailed: true } : s));
    rerender(<App />);
    await openChat('Second chat');
    expect(row()).toHaveTextContent('Failed');
    expect(sidebar().getByText('Second chat').closest('.group')).toHaveTextContent('Idle');
  });

  it('does not guess about a session in another program', () => {
    state.sessions = [{ id: 'x', mode: 'readonly', alive: true, title: 'Elsewhere', titleExplicit: true }];
    render(<App />);
    expect(sidebar().getByText('Elsewhere').closest('.group')).toHaveTextContent('Open');
  });
});
