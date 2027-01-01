/** Keyboard and screen-reader contract of the message field. */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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
