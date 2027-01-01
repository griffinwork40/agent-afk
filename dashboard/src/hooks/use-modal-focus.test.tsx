import { useRef, useState } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { isModalOpen, useModalFocus } from './use-modal-focus';

function Modal({ name, onClose, children }: { name: string; onClose: () => void; children?: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useModalFocus(ref, { onEscape: onClose });
  return (
    <div ref={ref} role="dialog" aria-label={name} tabIndex={-1}>
      <button>{name} first</button>
      <button disabled>{name} disabled</button>
      <button tabIndex={-1}>{name} roving</button>
      <button>{name} last</button>
      {children}
    </div>
  );
}
function Page({ onEscapeBehind = () => {} }: { onEscapeBehind?: () => void }) {
  const [outer, setOuter] = useState(false);
  const [inner, setInner] = useState(false);
  return (
    <div onKeyDown={(e) => { if (e.key === 'Escape') onEscapeBehind(); }}>
      <button onClick={() => setOuter(true)}>open</button>
      <button>behind</button>
      <div data-outside-modal><button>toast action</button></div>
      {outer && <Modal name="outer" onClose={() => setOuter(false)}><button onClick={() => setInner(true)}>nest</button></Modal>}
      {inner && <Modal name="inner" onClose={() => setInner(false)} />}
    </div>
  );
}
const button = (name: string) => screen.getByRole('button', { name });
const press = (key: string, shiftKey = false) => fireEvent.keyDown(document.activeElement!, { key, shiftKey });
function open(props = {}) {
  render(<Page {...props} />);
  button('open').focus();
  fireEvent.click(button('open'));
}

it('moves focus in, walks only usable controls, wraps, and gives focus back on Escape', () => {
  const behind = vi.fn();
  open({ onEscapeBehind: behind });
  expect(button('outer first')).toHaveFocus();
  press('Tab');
  expect(button('outer last')).toHaveFocus();
  press('Tab');
  press('Tab');
  expect(button('outer first')).toHaveFocus();
  press('Tab', true);
  expect(button('nest')).toHaveFocus();
  press('Escape');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(button('open')).toHaveFocus();
  expect(behind).not.toHaveBeenCalled();
  expect(isModalOpen()).toBe(false);
});

it('pulls focus back when something outside takes it, but leaves notifications usable', () => {
  open();
  press('Tab');
  button('behind').focus();
  expect(button('outer last')).toHaveFocus();
  button('toast action').focus();
  expect(button('toast action')).toHaveFocus();
});

it('lets only the top modal act, then returns to the one below', () => {
  open();
  button('nest').focus();
  fireEvent.click(button('nest'));
  expect(button('inner first')).toHaveFocus();
  press('Tab');
  expect(button('inner last')).toHaveFocus();
  press('Escape');
  expect(screen.getByRole('dialog', { name: 'outer' })).toBeInTheDocument();
  expect(button('nest')).toHaveFocus();
});

it('ignores Escape that ends an input-method composition', () => {
  open();
  fireEvent.keyDown(document.activeElement!, { key: 'Escape', isComposing: true });
  expect(screen.getByRole('dialog')).toBeInTheDocument();
});

it('keeps focus inside when the focused control goes away or is disabled', async () => {
  function Changing({ state }: { state: 'ready' | 'sending' | 'gone' }) {
    const ref = useRef<HTMLDivElement>(null);
    useModalFocus(ref);
    return (
      <div ref={ref} role="dialog" tabIndex={-1}>
        <button>stays</button>
        {state !== 'gone' && <button disabled={state === 'sending'}>answer</button>}
      </div>
    );
  }
  const { rerender } = render(<Changing state="ready" />);
  button('answer').focus();
  rerender(<Changing state="sending" />);
  await waitFor(() => expect(button('stays')).toHaveFocus());
  rerender(<Changing state="ready" />);
  button('answer').focus();
  rerender(<Changing state="gone" />);
  await waitFor(() => expect(button('stays')).toHaveFocus());
});
