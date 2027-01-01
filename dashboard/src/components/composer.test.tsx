import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { Composer, clearCommandsCache } from './composer';
import * as api from '@/lib/api';
import type { SlashCommand } from '@/types/api';
import type { CommandResponse } from '@/types/command-wire';

vi.mock('@/lib/api', () => ({
  apiFetch: vi.fn(),
  ApiError: class ApiError extends Error {
    status: number;
    body: Record<string, unknown> | undefined;
    constructor(status: number, message: string, body?: Record<string, unknown>) {
      super(`API ${status}: ${message}`);
      this.name = 'ApiError';
      this.status = status;
      this.body = body;
    }
  },
}));

/** Server-shaped helpers — names include the leading slash. */
function skill(name: string, web: 'ok' | 'gated' = 'ok'): SlashCommand {
  const n = name.startsWith('/') ? name : `/${name}`;
  return { name: n, summary: 'test', kind: 'skill', web };
}
function native(name: string, web: 'ok' | 'gated' = 'ok', gateReason?: string): SlashCommand {
  const n = name.startsWith('/') ? name : `/${name}`;
  return { name: n, summary: 'test', kind: 'native', web, gateReason };
}

const baseProps = {
  sessionId: 'sess-1',
  sessionMode: 'live' as const,
  isBusy: false,
};

/** Type a value that closes autocomplete (trailing space => slashQuery becomes null) */
function typeAndSubmit(ta: HTMLElement, value: string) {
  fireEvent.change(ta, { target: { value } });
  fireEvent.keyDown(ta, { key: 'Enter' });
}

beforeEach(() => {
  vi.clearAllMocks();
  clearCommandsCache();
});

// ---------------------------------------------------------------------------
// Routing branches
// ---------------------------------------------------------------------------

describe('Composer routing — skill command', () => {
  it('routes skill command to /prompt', async () => {
    vi.mocked(api.apiFetch)
      .mockResolvedValueOnce({ commands: [skill('/my-skill')] })
      .mockResolvedValueOnce({});

    render(<Composer {...baseProps} />);
    const ta = screen.getByRole('textbox');
    typeAndSubmit(ta, '/my-skill do stuff');

    await waitFor(() => {
      const calls = vi.mocked(api.apiFetch).mock.calls;
      const promptCall = calls.find((c) => String(c[0]).includes('/prompt'));
      expect(promptCall).toBeTruthy();
    });
  });
});

describe('Composer routing — native ok command', () => {
  it('routes native ok command to /commands', async () => {
    const response: CommandResponse = { blocks: [], control: { kind: 'continue' } };
    vi.mocked(api.apiFetch)
      .mockResolvedValueOnce({ commands: [native('/help')] })
      .mockResolvedValueOnce(response);

    const onCommandOutput = vi.fn();
    render(<Composer {...baseProps} onCommandOutput={onCommandOutput} />);
    const ta = screen.getByRole('textbox');
    typeAndSubmit(ta, '/help ');

    await waitFor(() => {
      const calls = vi.mocked(api.apiFetch).mock.calls;
      const cmdCall = calls.find((c) => String(c[0]).includes('/commands'));
      expect(cmdCall).toBeTruthy();
    });
    await waitFor(() => expect(onCommandOutput).toHaveBeenCalled());
  });
});

describe('Composer routing — native gated command', () => {
  it('shows gate reason toast and makes no /commands or /prompt call', async () => {
    vi.mocked(api.apiFetch).mockResolvedValueOnce({
      commands: [native('/sh', 'gated', 'Requires TTY')],
    });

    const onToast = vi.fn();
    render(<Composer {...baseProps} onToast={onToast} />);
    const ta = screen.getByRole('textbox');
    typeAndSubmit(ta, '/sh some-cmd ');

    await waitFor(() => expect(onToast).toHaveBeenCalledWith('Requires TTY'));
    const calls = vi.mocked(api.apiFetch).mock.calls;
    const nonCommandCalls = calls.filter(
      (c) => !String(c[0]).includes('/api/commands'),
    );
    expect(nonCommandCalls).toHaveLength(0);
  });
});

describe('Composer routing — plain text', () => {
  it('sends plain text to /prompt without fetching commands', async () => {
    vi.mocked(api.apiFetch).mockResolvedValueOnce({});
    render(<Composer {...baseProps} />);
    const ta = screen.getByRole('textbox');
    typeAndSubmit(ta, 'hello world');

    await waitFor(() => {
      const calls = vi.mocked(api.apiFetch).mock.calls;
      const promptCall = calls.find((c) => String(c[0]).includes('/prompt'));
      expect(promptCall).toBeTruthy();
    });
  });
});

describe('Composer routing — unknown command falls through to /commands', () => {
  it('unknown command goes to /commands and surfaces error toast', async () => {
    const { ApiError } = await import('@/lib/api');
    const errBody = { error: 'unknown_command', message: 'not found', suggestion: '/help' };
    vi.mocked(api.apiFetch)
      .mockResolvedValueOnce({ commands: [] }) // no match in cache
      .mockRejectedValueOnce(new ApiError(404, JSON.stringify(errBody), errBody));

    const onToast = vi.fn();
    render(<Composer {...baseProps} onToast={onToast} />);
    const ta = screen.getByRole('textbox');
    typeAndSubmit(ta, '/nope ');

    await waitFor(() => {
      const calls = vi.mocked(api.apiFetch).mock.calls;
      const cmdCall = calls.find((c) => String(c[0]).includes('/commands'));
      expect(cmdCall).toBeTruthy();
    });
    await waitFor(() => expect(onToast).toHaveBeenCalled());
    const msg: string = onToast.mock.calls[0]?.[0] ?? '';
    expect(msg).toMatch(/Did you mean/i);
  });
});

// ---------------------------------------------------------------------------
// Control kind handling
// ---------------------------------------------------------------------------

describe('Composer control — prefill', () => {
  it('fills composer with control.message without submitting', async () => {
    const response: CommandResponse = {
      blocks: [],
      control: { kind: 'prefill', message: 'prefilled text' },
    };
    vi.mocked(api.apiFetch)
      .mockResolvedValueOnce({ commands: [native('/prefill-cmd')] })
      .mockResolvedValueOnce(response);

    const onCommandOutput = vi.fn();
    render(<Composer {...baseProps} onCommandOutput={onCommandOutput} />);
    const ta = screen.getByRole('textbox') as HTMLTextAreaElement;
    typeAndSubmit(ta, '/prefill-cmd args ');

    await waitFor(() => expect(onCommandOutput).toHaveBeenCalled(), { timeout: 2000 });
    await waitFor(() => {
      expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('prefilled text');
    }, { timeout: 2000 });
    const calls = vi.mocked(api.apiFetch).mock.calls;
    expect(calls.every((c) => !String(c[0]).includes('/prompt'))).toBe(true);
  });
});

describe('Composer control — submit', () => {
  it('submits control.message via prompt path', async () => {
    const response: CommandResponse = {
      blocks: [],
      control: { kind: 'submit', message: 'auto-submit me' },
    };
    vi.mocked(api.apiFetch)
      .mockResolvedValueOnce({ commands: [native('/submit-cmd')] })
      .mockResolvedValueOnce(response)
      .mockResolvedValueOnce({});

    render(<Composer {...baseProps} />);
    const ta = screen.getByRole('textbox');
    typeAndSubmit(ta, '/submit-cmd ');

    await waitFor(() => {
      const calls = vi.mocked(api.apiFetch).mock.calls;
      const promptCall = calls.find(
        (c) =>
          String(c[0]).includes('/prompt') &&
          ((c[1] as { body?: string })?.body ?? '').includes('auto-submit me'),
      );
      expect(promptCall).toBeTruthy();
    });
  });
});

describe('Composer control — forward', () => {
  it('forwards original input to /prompt', async () => {
    const response: CommandResponse = { blocks: [], control: { kind: 'forward' } };
    vi.mocked(api.apiFetch)
      .mockResolvedValueOnce({ commands: [native('/fwd-cmd')] })
      .mockResolvedValueOnce(response)
      .mockResolvedValueOnce({});

    render(<Composer {...baseProps} />);
    const ta = screen.getByRole('textbox');
    typeAndSubmit(ta, '/fwd-cmd ');

    await waitFor(() => {
      const calls = vi.mocked(api.apiFetch).mock.calls;
      const promptCall = calls.find(
        (c) =>
          String(c[0]).includes('/prompt') &&
          ((c[1] as { body?: string })?.body ?? '').includes('/fwd-cmd'),
      );
      expect(promptCall).toBeTruthy();
    });
  });
});

describe('Composer control — exit', () => {
  it('shows toast about exit, no session close', async () => {
    const response: CommandResponse = { blocks: [], control: { kind: 'exit' } };
    vi.mocked(api.apiFetch)
      .mockResolvedValueOnce({ commands: [native('/exit-cmd')] })
      .mockResolvedValueOnce(response);

    const onToast = vi.fn();
    render(<Composer {...baseProps} onToast={onToast} />);
    const ta = screen.getByRole('textbox');
    typeAndSubmit(ta, '/exit-cmd ');

    await waitFor(() => expect(onToast).toHaveBeenCalled());
    const msg: string = onToast.mock.calls[0]?.[0] ?? '';
    expect(msg.toLowerCase()).toContain('session');
  });
});

// ---------------------------------------------------------------------------
// Tab-order: keyboard route back to transcript (issue #4333)
// ---------------------------------------------------------------------------

describe('Composer tab-order — Escape idle → onEscapeIdle', () => {
  it('calls onEscapeIdle when Escape is pressed while not busy', () => {
    const onEscapeIdle = vi.fn();
    render(<Composer {...baseProps} isBusy={false} onEscapeIdle={onEscapeIdle} />);
    const ta = screen.getByRole('textbox');
    fireEvent.keyDown(ta, { key: 'Escape' });
    expect(onEscapeIdle).toHaveBeenCalledTimes(1);
  });

  it('does not call onEscapeIdle when Escape is pressed while busy', () => {
    const onEscapeIdle = vi.fn();
    render(<Composer {...baseProps} isBusy={true} onEscapeIdle={onEscapeIdle} />);
    const ta = screen.getByRole('textbox');
    fireEvent.keyDown(ta, { key: 'Escape' });
    expect(onEscapeIdle).not.toHaveBeenCalled();
  });

  it('does not throw when onEscapeIdle is not provided', () => {
    render(<Composer {...baseProps} isBusy={false} />);
    const ta = screen.getByRole('textbox');
    expect(() => fireEvent.keyDown(ta, { key: 'Escape' })).not.toThrow();
  });
});

describe('Composer control — continue', () => {
  it('does nothing extra on continue', async () => {
    const response: CommandResponse = { blocks: [], control: { kind: 'continue' } };
    vi.mocked(api.apiFetch)
      .mockResolvedValueOnce({ commands: [native('/noop-cmd')] })
      .mockResolvedValueOnce(response);

    const onToast = vi.fn();
    render(<Composer {...baseProps} onToast={onToast} />);
    const ta = screen.getByRole('textbox');
    typeAndSubmit(ta, '/noop-cmd ');

    await waitFor(() => {
      const calls = vi.mocked(api.apiFetch).mock.calls;
      expect(calls.length).toBe(2);
    });
    expect(onToast).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Slash-menu Escape behaviour (issue #6160 / blocking finding)
// ---------------------------------------------------------------------------

describe('Composer slash-menu — Escape closes menu, keeps focus', () => {
  function setupWithMenu() {
    // Prime the commands cache so the autocomplete becomes visible on '/'.
    vi.mocked(api.apiFetch).mockResolvedValue({ commands: [skill('/my-skill')] });
    const onEscapeIdle = vi.fn();
    render(<Composer {...baseProps} isBusy={false} onEscapeIdle={onEscapeIdle} />);
    const ta = screen.getByRole('textbox');
    return { ta, onEscapeIdle };
  }

  it('Escape with menu open does NOT call onEscapeIdle', async () => {
    const { ta, onEscapeIdle } = setupWithMenu();
    // Type '/' to trigger the autocomplete fetch.
    fireEvent.change(ta, { target: { value: '/' } });
    // Wait for the autocomplete list to appear.
    await waitFor(() => expect(screen.getByRole('listbox')).toBeInTheDocument());
    // Escape should close the menu, not route to transcript.
    fireEvent.keyDown(ta, { key: 'Escape' });
    expect(onEscapeIdle).not.toHaveBeenCalled();
  });

  it('Escape with menu open hides the menu', async () => {
    const { ta } = setupWithMenu();
    fireEvent.change(ta, { target: { value: '/' } });
    await waitFor(() => expect(screen.getByRole('listbox')).toBeInTheDocument());
    fireEvent.keyDown(ta, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('listbox')).not.toBeInTheDocument());
  });

  it('second Escape (menu gone, idle) calls onEscapeIdle', async () => {
    const { ta, onEscapeIdle } = setupWithMenu();
    fireEvent.change(ta, { target: { value: '/' } });
    await waitFor(() => expect(screen.getByRole('listbox')).toBeInTheDocument());
    // First Escape: close menu.
    fireEvent.keyDown(ta, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('listbox')).not.toBeInTheDocument());
    // Second Escape: now idle, should route to transcript.
    fireEvent.keyDown(ta, { key: 'Escape' });
    expect(onEscapeIdle).toHaveBeenCalledTimes(1);
  });

  it('typing after Escape reopens the menu', async () => {
    const { ta } = setupWithMenu();
    fireEvent.change(ta, { target: { value: '/' } });
    await waitFor(() => expect(screen.getByRole('listbox')).toBeInTheDocument());
    fireEvent.keyDown(ta, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('listbox')).not.toBeInTheDocument());
    // Typing more characters resets menuDismissed, so the menu should reappear.
    fireEvent.change(ta, { target: { value: '/m' } });
    await waitFor(() => expect(screen.getByRole('listbox')).toBeInTheDocument());
  });

  it('Escape while busy interrupts and does not call onEscapeIdle', async () => {
    // Route by URL so commands and interrupt mocks do not collide.
    vi.mocked(api.apiFetch).mockImplementation(async (url: unknown) => {
      if (String(url).includes('/api/commands')) return { commands: [skill('/my-skill')] };
      return {};
    });
    const onEscapeIdle = vi.fn();
    render(<Composer {...baseProps} isBusy={true} onEscapeIdle={onEscapeIdle} />);
    const ta = screen.getByRole('textbox');
    fireEvent.change(ta, { target: { value: '/' } });
    // Wait for the listbox so the menu is visible before pressing Escape.
    await waitFor(() => expect(screen.getByRole('listbox')).toBeInTheDocument(), { timeout: 3000 });
    // Busy Escape fires interrupt regardless of menu state.
    fireEvent.keyDown(ta, { key: 'Escape' });
    expect(onEscapeIdle).not.toHaveBeenCalled();
    // interrupt() calls apiFetch for /interrupt
    await waitFor(() => {
      const calls = vi.mocked(api.apiFetch).mock.calls;
      expect(calls.some((c) => String(c[0]).includes('/interrupt'))).toBe(true);
    });
  });
});

// ---------------------------------------------------------------------------
// Escape edge cases from the #6160 review
// ---------------------------------------------------------------------------

describe('Composer IME composition', () => {
  it('Escape during IME composition does not call onEscapeIdle', () => {
    const onEscapeIdle = vi.fn();
    render(<Composer {...baseProps} isBusy={false} onEscapeIdle={onEscapeIdle} />);
    const ta = screen.getByRole('textbox');
    // isComposing=true simulates an active IME session.
    fireEvent.keyDown(ta, { key: 'Escape', isComposing: true });
    expect(onEscapeIdle).not.toHaveBeenCalled();
  });

  it('Escape with keyCode 229 (legacy IME sentinel) does not call onEscapeIdle', () => {
    const onEscapeIdle = vi.fn();
    render(<Composer {...baseProps} isBusy={false} onEscapeIdle={onEscapeIdle} />);
    const ta = screen.getByRole('textbox');
    fireEvent.keyDown(ta, { key: 'Escape', keyCode: 229 });
    expect(onEscapeIdle).not.toHaveBeenCalled();
  });

  it('Enter during IME composition does not submit', async () => {
    vi.mocked(api.apiFetch).mockResolvedValue({});
    render(<Composer {...baseProps} isBusy={false} />);
    const ta = screen.getByRole('textbox');
    fireEvent.change(ta, { target: { value: 'hello' } });
    fireEvent.keyDown(ta, { key: 'Enter', isComposing: true });
    // Flush any async submit; none must have started.
    await act(async () => {});
    const calls = vi.mocked(api.apiFetch).mock.calls;
    expect(calls.every((c) => !String(c[0]).includes('/prompt'))).toBe(true);
  });
});

describe('Composer slash query ends at any whitespace', () => {
  it('slash followed by tab shows no listbox (query treated as absent)', async () => {
    vi.mocked(api.apiFetch).mockResolvedValue({ commands: [skill('/my-skill')] });
    render(<Composer {...baseProps} isBusy={false} />);
    const ta = screen.getByRole('textbox');
    fireEvent.change(ta, { target: { value: '/\t' } });
    // Commands fetch may complete; the list must not appear because slashQuery is null.
    await act(async () => {});
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('slash followed by newline shows no listbox', async () => {
    vi.mocked(api.apiFetch).mockResolvedValue({ commands: [skill('/my-skill')] });
    render(<Composer {...baseProps} isBusy={false} />);
    const ta = screen.getByRole('textbox');
    fireEvent.change(ta, { target: { value: '/\n' } });
    await act(async () => {});
    expect(screen.queryByRole('listbox')).toBeNull();
  });
});

describe('Composer idle Escape while commands are loading', () => {
  it('list does not open after focus moves when Escape fired before commands loaded', async () => {
    // Suspend the fetch so Escape fires while commands are still loading.
    let resolve!: (v: unknown) => void;
    vi.mocked(api.apiFetch).mockReturnValue(new Promise((r) => { resolve = r; }) as never);
    const onEscapeIdle = vi.fn();
    render(<Composer {...baseProps} isBusy={false} onEscapeIdle={onEscapeIdle} />);
    const ta = screen.getByRole('textbox');
    fireEvent.change(ta, { target: { value: '/' } });
    // Escape before the fetch resolves; onEscapeIdle fires and menu is pre-dismissed.
    fireEvent.keyDown(ta, { key: 'Escape' });
    expect(onEscapeIdle).toHaveBeenCalledTimes(1);
    // Now let the fetch resolve — the list must not appear.
    await act(async () => { resolve({ commands: [skill('/my-skill')] }); });
    expect(screen.queryByRole('listbox')).toBeNull();
  });
});

describe('Composer held Escape', () => {
  it('repeated Escape after menu is closed does not call onEscapeIdle', async () => {
    vi.mocked(api.apiFetch).mockResolvedValue({ commands: [skill('/my-skill')] });
    const onEscapeIdle = vi.fn();
    render(<Composer {...baseProps} isBusy={false} onEscapeIdle={onEscapeIdle} />);
    const ta = screen.getByRole('textbox');
    fireEvent.change(ta, { target: { value: '/' } });
    await waitFor(() => expect(screen.getByRole('listbox')).toBeInTheDocument());
    // First Escape closes the menu (consumed by autocomplete handler).
    fireEvent.keyDown(ta, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
    // Autorepeat Escape — must not route to transcript.
    fireEvent.keyDown(ta, { key: 'Escape', repeat: true });
    expect(onEscapeIdle).not.toHaveBeenCalled();
  });
});
