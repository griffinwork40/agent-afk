import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { ModelPickerDialog } from './model-picker-dialog';
import { apiFetch } from '@/lib/api';

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn() }));
beforeEach(() => { vi.mocked(apiFetch).mockReset().mockResolvedValue({}); });

const groups = [{ label: 'Anthropic', rows: [
  { id: 'large', name: 'Opus', aliases: ['large', 'opus', 'opus_1m'], oneMId: 'opus_1m' },
  { id: 'sonnet', name: 'Sonnet', aliases: ['sonnet', 'medium'] },
] }];
const mount = () => render(<ModelPickerDialog sessionId="s" groups={groups} currentModel="sonnet" onAnswered={vi.fn()}
  request={{ corrId: 'c', title: 'Select model', default: 'sonnet', options: [] }} />);
const press = (key: string) => fireEvent.keyDown(document.activeElement!, { key });
const tabStops = () => screen.getAllByRole('radio').filter((r) => r.tabIndex === 0);

it('can be driven by keyboard alone, aliases and 1M variant included', async () => {
  mount();
  expect(screen.getByRole('textbox', { name: 'Filter models' })).toHaveFocus();
  press('ArrowDown');
  expect(screen.getByRole('radio', { name: 'Sonnet' })).toHaveFocus();
  press('ArrowUp');
  expect(screen.getByRole('radio', { name: 'Opus' })).toBeChecked();
  press('ArrowRight');
  press('ArrowRight');
  const oneM = screen.getByRole('radio', { name: 'Opus, opus_1m' });
  expect(oneM).toHaveFocus();
  expect(screen.getAllByRole('radio', { checked: true })).toEqual([oneM]);
  expect(tabStops()).toEqual([oneM]);
  fireEvent.click(screen.getByRole('button', { name: 'Select' }));
  await waitFor(() => expect(apiFetch).toHaveBeenCalledWith('/api/sessions/s/choices/c', { method: 'POST', body: JSON.stringify({ value: 'opus_1m' }) }));
});

it('always leaves one model in the Tab order, even when the filter hides the chosen one', () => {
  mount();
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'opus' } });
  expect(tabStops()).toEqual([screen.getByRole('radio', { name: 'Opus' })]);
  expect(screen.getByText('1 model')).toBeInTheDocument();
});
