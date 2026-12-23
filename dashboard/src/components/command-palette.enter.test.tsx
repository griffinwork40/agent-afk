import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { CommandPalette } from './command-palette';

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn(), ApiError: class extends Error {} }));
vi.mock('./composer', () => ({
  fetchCommands: vi.fn().mockResolvedValue([
    { name: '/memory', summary: 'Inspect and edit the AFK.md prompt overlay', kind: 'native', web: 'ok' },
    { name: '/cost', summary: 'Show session cost', kind: 'native', web: 'ok' },
  ]),
  Composer: () => null,
}));

afterEach(() => { vi.clearAllMocks(); localStorage.clear(); });
beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never;
});

// Contract: typing a view's exact name and pressing Enter opens that view,
// even when a slash command (/memory) and a session title ("Memory research")
// also match. The ranking comes from the palette's scoring (exact label 1.0 >
// slash-name 0.99 > title prefix 0.95), and cmdk selects the top-scored item.
// A change that re-mounts the Navigation group while the user types breaks
// this: cmdk sorts not-yet-scored items last and Enter lands on /memory.
it('Enter on an exact view name opens the view, not a matching command or session', async () => {
  const onNavigate = vi.fn();
  const onSelectSession = vi.fn();
  const onInsertCommand = vi.fn();
  render(
    <CommandPalette
      onNavigate={onNavigate}
      sessions={[{ id: 's-mem', mode: 'live', title: 'Memory research session', model: 'haiku' }]}
      onSelectSession={onSelectSession}
      onInsertCommand={onInsertCommand}
    />,
  );
  act(() => { fireEvent.keyDown(window, { key: 'k', metaKey: true }); });
  const input = screen.getByPlaceholderText('Search sessions, commands, views…');
  await waitFor(() => expect(document.querySelector('[data-value$="command:/memory"]')).not.toBeNull());

  // Type the way a person does: one character at a time.
  for (const typed of ['M', 'Me', 'Mem', 'Memo', 'Memor', 'Memory']) {
    fireEvent.change(input, { target: { value: typed } });
  }
  await waitFor(() => expect(document.querySelector('[cmdk-item][data-selected="true"]')?.getAttribute('data-value')).toBe('nav:memory'));

  fireEvent.keyDown(input, { key: 'Enter' });
  expect(onNavigate).toHaveBeenCalledWith('memory');
  expect(onInsertCommand).not.toHaveBeenCalled();
  expect(onSelectSession).not.toHaveBeenCalled();
});

it('arrow keys still move the selection after an exact view name was picked', async () => {
  const onNavigate = vi.fn();
  const onInsertCommand = vi.fn();
  render(<CommandPalette onNavigate={onNavigate} sessions={[]} onSelectSession={vi.fn()} onInsertCommand={onInsertCommand} />);
  act(() => { fireEvent.keyDown(window, { key: 'k', metaKey: true }); });
  const input = screen.getByPlaceholderText('Search sessions, commands, views…');
  await waitFor(() => expect(document.querySelector('[data-value$="command:/memory"]')).not.toBeNull());
  fireEvent.change(input, { target: { value: 'Memory' } });
  const selected = () => document.querySelector('[cmdk-item][data-selected="true"]')?.getAttribute('data-value');
  await waitFor(() => expect(selected()).toBe('nav:memory'));

  fireEvent.keyDown(input, { key: 'ArrowUp' });
  await waitFor(() => expect(selected()).not.toBe('nav:memory'));
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(onNavigate).not.toHaveBeenCalled();
  expect(onInsertCommand).toHaveBeenCalledTimes(1);
});
