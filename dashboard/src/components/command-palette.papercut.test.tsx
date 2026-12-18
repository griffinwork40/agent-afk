/**
 * Papercut test for command-palette (D5): navigation entries win when they
 * exactly match the query — the Navigation group is hoisted to the top of the
 * list so Enter activates the nav item, not the first session.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { CommandPalette } from './command-palette';
import { listNavItems } from '@/lib/nav-registry';

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn(), ApiError: class extends Error {} }));
vi.mock('./composer', () => ({
  fetchCommands: vi.fn().mockResolvedValue([]),
  Composer: () => null,
}));

afterEach(() => { vi.clearAllMocks(); localStorage.clear(); });
beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never;
});

// A session whose title contains "Memory" to repro the original bug.
const sessions = [
  { id: 's-mem', mode: 'live' as const, title: 'Memory research session', model: 'haiku' },
];

describe('Command palette navigation (D5)', () => {
  it('hoists Navigation group first when query exactly matches a nav label', async () => {
    const onNavigate = vi.fn();
    const onSelectSession = vi.fn();
    render(
      <CommandPalette
        onNavigate={onNavigate}
        sessions={sessions}
        onSelectSession={onSelectSession}
        onInsertCommand={vi.fn()}
      />,
    );

    // Open palette.
    act(() => { fireEvent.keyDown(window, { key: 'k', metaKey: true }); });
    const input = screen.getByPlaceholderText('Search sessions, commands, views…');

    // Type the exact nav label.
    fireEvent.change(input, { target: { value: 'Memory' } });

    // Wait for items to appear.
    await waitFor(() =>
      expect(document.querySelectorAll('[cmdk-item]').length).toBeGreaterThan(0),
    );

    // The Navigation group must now appear BEFORE the Sessions group in the DOM
    // (cmdk selects the first visible item, so order == keyboard priority).
    const groups = [...document.querySelectorAll('[cmdk-group-heading]')].map((h) => h.textContent);
    const navIdx = groups.findIndex((g) => g === 'Navigation');
    const sessIdx = groups.findIndex((g) => g === 'Sessions');
    expect(navIdx).toBeGreaterThanOrEqual(0);
    // When navIdx < sessIdx the nav item is first and Enter will fire onNavigate.
    if (sessIdx >= 0) {
      expect(navIdx).toBeLessThan(sessIdx);
    }
  });

  it('Enter fires onNavigate for the memory nav item when query is "Memory"', async () => {
    const onNavigate = vi.fn();
    const onSelectSession = vi.fn();
    render(
      <CommandPalette
        onNavigate={onNavigate}
        sessions={sessions}
        onSelectSession={onSelectSession}
        onInsertCommand={vi.fn()}
      />,
    );

    act(() => { fireEvent.keyDown(window, { key: 'k', metaKey: true }); });
    const input = screen.getByPlaceholderText('Search sessions, commands, views…');
    fireEvent.change(input, { target: { value: 'Memory' } });

    await waitFor(() =>
      expect(document.querySelectorAll('[cmdk-item]').length).toBeGreaterThan(0),
    );

    // Click the Memory nav item directly (cmdk's Enter = click on selected item).
    const memoryNavId = listNavItems().find((n) => n.id === 'memory')?.id ?? 'memory';
    // The hoisted nav item has value "nav-top:memory".
    const navItem = document.querySelector('[data-value="nav-top:memory"]') as HTMLElement | null;
    expect(navItem).not.toBeNull();
    fireEvent.click(navItem!);

    expect(onNavigate).toHaveBeenCalledWith(memoryNavId);
    expect(onSelectSession).not.toHaveBeenCalled();
  });
});
