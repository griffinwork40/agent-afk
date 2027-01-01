import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { SchedulesView } from './schedules-view';
import { apiFetch } from '@/lib/api';

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn(), ApiError: class extends Error {} }));
const schedule = (id: string, name: string, enabled: boolean) => ({ id, name, command: '/x', cron: '0 2 * * *', enabled, createdAt: '' });
let failing = false;
beforeEach(() => {
  failing = false;
  vi.mocked(apiFetch).mockReset().mockImplementation(async (url, init) => {
    if (failing && init?.method) throw new Error('server down');
    if (url === '/api/schedules') return { schedules: [schedule('n', 'Nightly triage', true), schedule('w', 'Weekly reflection', false)] };
    if (String(url).endsWith('/history')) return { history: [{ taskId: 'n', triggeredAt: '2027-01-01T02:00:00Z', durationMs: 1200, status: 'error', errorMessage: 'boom' }] };
    if (String(url).endsWith('/toggle')) return { ok: true, enabled: false, daemonSynced: true };
    return { running: true };
  });
});
const mount = async () => { render(<SchedulesView />); await screen.findByText('Nightly triage'); };

it('names every switch after its schedule, with the state left to aria-checked', async () => {
  await mount();
  expect(screen.getByRole('switch', { name: 'Nightly triage schedule' })).toBeChecked();
  expect(screen.getByRole('switch', { name: 'Weekly reflection schedule' })).not.toBeChecked();
  fireEvent.click(screen.getByRole('button', { name: '+ New Schedule' }));
  const form = within(screen.getByRole('form', { name: 'New schedule' }));
  for (const name of ['Name *', 'Cron expression *', 'Command *']) expect(form.getByRole('textbox', { name })).toBeInTheDocument();
  for (const name of ['Trigger', 'Notify on']) expect(form.getByRole('combobox', { name })).toBeInTheDocument();
  expect(form.getByRole('switch', { name: 'Enabled' })).toBeChecked();
});

it('opens run history from a button, as a labelled modal that gives focus back', async () => {
  await mount();
  const open = screen.getByRole('button', { name: 'Run history for Nightly triage' });
  open.focus();
  fireEvent.click(open);
  const dialog = screen.getByRole('dialog', { name: 'Nightly triage: run history' });
  expect(dialog).toHaveAttribute('aria-modal', 'true');
  expect(dialog).toContainElement(document.activeElement as HTMLElement);
  await within(dialog).findByText('boom');
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(open).toHaveFocus();
});

it('says why a toggle or delete failed, and keeps the list', async () => {
  await mount();
  failing = true;
  fireEvent.click(screen.getByRole('switch', { name: 'Nightly triage schedule' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not change the schedule: server down');
  vi.stubGlobal('confirm', () => true);
  fireEvent.click(screen.getByRole('button', { name: 'Delete schedule Nightly triage' }));
  await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Could not delete the schedule'));
  expect(screen.getByText('Nightly triage')).toBeInTheDocument();
  vi.unstubAllGlobals();
});

it('keeps focus on the page after a delete removes the focused button', async () => {
  await mount();
  vi.stubGlobal('confirm', () => true);
  const del = screen.getByRole('button', { name: 'Delete schedule Nightly triage' });
  del.focus();
  fireEvent.click(del);
  await waitFor(() => expect(screen.queryByText('Nightly triage')).toBeNull());
  expect(screen.getByRole('heading', { name: 'Schedules' })).toHaveFocus();
  vi.unstubAllGlobals();
});

it('keeps the switch focusable while the change is saved, and ignores a second press', async () => {
  await mount();
  let save!: (v: unknown) => void;
  vi.mocked(apiFetch).mockImplementation(() => new Promise((resolve) => { save = resolve; }));
  vi.mocked(apiFetch).mockClear();
  const toggle = screen.getByRole('switch', { name: 'Nightly triage schedule' });
  toggle.focus();
  fireEvent.click(toggle);
  fireEvent.click(toggle);
  expect(apiFetch).toHaveBeenCalledTimes(1);
  expect(toggle).toBeEnabled();
  expect(toggle).toHaveAttribute('aria-busy', 'true');
  save({ ok: true, enabled: false, daemonSynced: true });
  await waitFor(() => expect(toggle).not.toBeChecked());
  expect(toggle).toHaveFocus();
});
