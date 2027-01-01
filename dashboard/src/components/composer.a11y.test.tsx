/** Keyboard and screen-reader contract of the message field. */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from './toast';
import { Composer, clearCommandsCache } from './composer';
import { apiFetch } from '@/lib/api';

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn(), ApiError: class extends Error {} }));
beforeAll(() => { HTMLElement.prototype.scrollIntoView = vi.fn(); });
beforeEach(() => { vi.mocked(apiFetch).mockReset(); clearCommandsCache(); localStorage.clear(); });

const field = () => screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement;
function mount(props: Partial<React.ComponentProps<typeof Composer>> = {}) {
  render(<Composer sessionId="s" sessionMode="live" isBusy={false} {...props} />);
  field().focus();
  return field();
}
const type = (value: string) => fireEvent.change(field(), { target: { value } });
const press = (key: string) => fireEvent.keyDown(field(), { key });

describe('sending', () => {
  it('keeps focus and the words typed while the message is on its way', async () => {
    let accept!: (v: unknown) => void;
    vi.mocked(apiFetch).mockImplementation(() => new Promise((resolve) => { accept = resolve; }));
    const ta = mount();
    type('first');
    press('Enter');
    expect(ta).toHaveFocus();
    expect(ta).toBeEnabled();
    expect(ta.value).toBe('');
    type('next thought');
    await act(async () => accept({}));
    expect(ta).toHaveFocus();
    expect(ta.value).toBe('next thought');
  });

  it('puts a refused message back in front of what was typed since', async () => {
    let refuse!: (e: Error) => void;
    vi.mocked(apiFetch).mockImplementation(() => new Promise((_, reject) => { refuse = reject; }));
    mount({ onToast: vi.fn() });
    type('first');
    press('Enter');
    type('second');
    await act(async () => refuse(new Error('offline')));
    expect(field().value).toBe('first\nsecond');
  });

  it('keeps a refused message even when its chat was left before the refusal', async () => {
    let refuse!: (e: Error) => void;
    vi.mocked(apiFetch).mockImplementation(() => new Promise((_, reject) => { refuse = reject; }));
    const props = { sessionMode: 'live', isBusy: false, onToast: vi.fn() } as const;
    const { rerender } = render(<Composer key="a" sessionId="a" {...props} />);
    type('precious words');
    press('Enter');
    rerender(<Composer key="b" sessionId="b" {...props} />);
    await act(async () => refuse(new Error('offline')));
    expect(field().value).toBe(''); // not in the wrong chat
    rerender(<Composer key="a" sessionId="a" {...props} />);
    expect(field().value).toBe('precious words');
  });

  it('hands focus to the field when Stop is pressed with the keyboard', () => {
    vi.mocked(apiFetch).mockResolvedValue({});
    mount({ isBusy: true });
    const stop = screen.getByRole('button', { name: 'Stop' });
    stop.focus();
    fireEvent.click(stop, { detail: 0 });
    expect(field()).toHaveFocus();
  });
});

describe('nothing typed is lost, nothing is sent twice', () => {
  const props = { sessionMode: 'live', isBusy: false } as const;
  const prompts = () => vi.mocked(apiFetch).mock.calls.filter(([url]) => String(url).endsWith('/prompt')).map(([, init]) => JSON.parse(String(init?.body)).text as string);

  it('keeps a message on its way in the draft, so a reload cannot lose it', async () => {
    let accept!: (v: unknown) => void;
    vi.mocked(apiFetch).mockImplementation(() => new Promise((resolve) => { accept = resolve; }));
    const { unmount } = render(<Composer sessionId="a" {...props} />);
    type('long message');
    press('Enter');
    expect(localStorage.getItem('afk:draft:a')).toBe('long message');
    await act(async () => accept({}));
    expect(localStorage.getItem('afk:draft:a')).toBeNull();
    unmount();
  });

  it('shows no message that is still being sent when its chat is opened again', async () => {
    vi.mocked(apiFetch).mockImplementation(() => new Promise(() => {}));
    const { rerender } = render(<Composer key="a" sessionId="a" {...props} />);
    type('on its way');
    press('Enter');
    type('typed after');
    rerender(<Composer key="b" sessionId="b" {...props} />);
    rerender(<Composer key="a" sessionId="a" {...props} />);
    expect(field().value).toBe('typed after');
  });

  it('keeps words typed while the command list loads', async () => {
    let list!: (v: unknown) => void;
    vi.mocked(apiFetch).mockImplementation(async (url) => (url === '/api/commands' ? new Promise((r) => { list = r; }) : {}));
    mount();
    type('/review now');
    press('Enter');
    type('/review now and then this');
    await act(async () => list({ commands: [{ name: '/review', summary: '', kind: 'skill', web: 'ok' }] }));
    await waitFor(() => expect(prompts()).toEqual(['/review now']));
    expect(field().value).toBe('and then this');
  });

  it('Retry sends the refused message, not what the field holds by then', async () => {
    const refusal = Object.assign(new Error('busy'), { status: 409, body: { error: 'session_busy' } });
    vi.mocked(apiFetch).mockRejectedValueOnce(refusal).mockResolvedValue({});
    render(<ToastProvider><Composer sessionId="a" {...props} /></ToastProvider>);
    type('the original');
    press('Enter');
    const retry = await screen.findByRole('button', { name: 'Retry' });
    type('something else');
    await act(async () => { fireEvent.click(retry); });
    expect(prompts()).toEqual(['the original', 'the original']);
    expect(field().value).toBe('something else');
  });

  it('offers no Retry when the server may have accepted the message', async () => {
    vi.mocked(apiFetch).mockRejectedValue(new TypeError('Failed to fetch'));
    render(<ToastProvider><Composer sessionId="a" {...props} /></ToastProvider>);
    type('maybe sent');
    press('Enter');
    expect(await screen.findByText(/Check the chat before sending again/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(field().value).toBe('maybe sent');
  });

  it('leaves Enter to the input method while composing', () => {
    mount();
    type('にほ');
    fireEvent.keyDown(field(), { key: 'Enter', isComposing: true });
    fireEvent.keyDown(field(), { key: 'Enter', keyCode: 229 });
    expect(prompts()).toEqual([]);
  });
});

describe('slash menu', () => {
  const COMMANDS = ['/help', '/cost', '/model', '/review'].map((name) => ({ name, summary: `About ${name}`, kind: 'native', web: 'ok' }));

  it('names the highlighted row to assistive tech, and Enter picks that same row', async () => {
    vi.mocked(apiFetch).mockResolvedValue({ commands: COMMANDS });
    mount();
    type('/');
    await screen.findByRole('listbox');
    const active = () => document.getElementById(field().getAttribute('aria-activedescendant')!)!;
    expect(active()).toHaveAttribute('aria-selected', 'true');
    const before = active().textContent;
    press('ArrowDown');
    expect(active().textContent).not.toBe(before);
    expect(screen.getAllByRole('option', { selected: true })).toEqual([active()]);
    const name = /^\/\w+?(?=About)/.exec(active().textContent!)![0];
    press('Enter');
    await waitFor(() => expect(field().value).toBe(`${name} `));
    expect(field()).not.toHaveAttribute('aria-activedescendant');
  });
});
