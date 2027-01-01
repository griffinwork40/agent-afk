import { afterEach, expect, it, vi } from 'vitest';
import { keepFocus } from './keep-focus';

const tick = () => new Promise((r) => setTimeout(r, 5));
function button(): HTMLButtonElement {
  const el = document.createElement('button');
  document.body.append(el);
  return el;
}
afterEach(() => { document.body.replaceChildren(); });

it('returns focus after the control was disabled, also when the action failed', async () => {
  const el = button();
  el.focus();
  await expect(keepFocus(async () => { el.blur(); throw new Error('no'); })).rejects.toThrow('no');
  await tick();
  expect(el).toHaveFocus();
});

it('uses the fallback when the control is gone, and never steals focus', async () => {
  const gone = button(), heading = button();
  gone.focus();
  await keepFocus(async () => { gone.remove(); }, () => heading);
  await tick();
  expect(heading).toHaveFocus();

  const first = button(), chosen = button();
  first.focus();
  const fallback = vi.fn(() => heading);
  await keepFocus(async () => { chosen.focus(); }, fallback);
  await tick();
  expect(chosen).toHaveFocus();
  expect(fallback).not.toHaveBeenCalled();
});
