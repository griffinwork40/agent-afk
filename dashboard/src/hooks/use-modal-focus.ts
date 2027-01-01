/**
 * Keyboard focus for modal surfaces: move it in, keep it in, give it back.
 *
 * Contract:
 * - On open, focus goes to `initialFocus` (or the first control) and the
 *   element that had focus before is remembered.
 * - Tab and Shift+Tab walk the modal's own controls and wrap. The hook moves
 *   focus itself on every Tab rather than only at the ends, because Safari
 *   skips buttons by default and would otherwise step out of the modal.
 * - When the focused control disappears or is disabled (a list reloads, an
 *   answer is being sent), focus moves to another control inside.
 * - Escape calls `onEscape` wherever focus is inside the modal.
 * - On close, focus returns to where it was, unless `restoreFocus` says no or
 *   something else has already taken it.
 *
 * Invariant: only the topmost open modal acts. Two traps that both pulled
 * focus back (command palette over a choice dialog) would fight forever.
 */
import { useEffect, useRef, type RefObject } from 'react';

const FOCUSABLE = [
  'a[href]', 'button:not([disabled])', 'input:not([disabled])', 'select:not([disabled])',
  'textarea:not([disabled])', 'summary', '[tabindex]',
].join(',');

/** Controls Tab should visit, in document order. */
export function tabbable(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) =>
    el.tabIndex >= 0 && !el.closest('[inert]') && getComputedStyle(el).display !== 'none'
    && getComputedStyle(el).visibility !== 'hidden');
}

const openModals: object[] = [];

/** True while any modal surface is open. */
export function isModalOpen(): boolean {
  return openModals.length > 0;
}

interface ModalFocusOptions {
  /** Whether the modal is open. Default true, for modals mounted only while open. */
  active?: boolean;
  onEscape?: () => void;
  initialFocus?: () => HTMLElement | null | undefined;
  /** Read once, on close. Return false when the close itself moves focus. */
  restoreFocus?: () => boolean;
}

export function useModalFocus(ref: RefObject<HTMLElement | null>, options: ModalFocusOptions = {}): void {
  const { active = true } = options;
  const latest = useRef(options);
  latest.current = options;

  useEffect(() => {
    const root = ref.current;
    if (!active || !root) return;
    const token = {};
    openModals.push(token);
    const isTop = () => openModals[openModals.length - 1] === token;
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    let last: HTMLElement | null = null;

    const focusInside = () => {
      const usable = (el: HTMLElement | null | undefined): el is HTMLElement =>
        !!el && root.contains(el) && !el.matches(':disabled');
      const first = latest.current.initialFocus?.();
      (usable(last) ? last : usable(first) ? first : tabbable(root)[0] ?? root).focus();
    };
    focusInside();
    const observer = new MutationObserver(() => {
      const now = document.activeElement;
      const lost = now === null || now === document.body || now === root || (root.contains(now) && now.matches(':disabled'));
      if (isTop() && lost) focusInside();
    });
    observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled'] });

    const onFocusIn = (event: FocusEvent) => {
      if (!isTop()) return;
      const target = event.target as HTMLElement;
      if (root.contains(target)) { if (target !== root) last = target; return; }
      // Notifications stay usable while a modal is open.
      if (target.closest?.('[data-outside-modal]')) return;
      focusInside();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isTop() || event.isComposing) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        latest.current.onEscape?.();
        return;
      }
      if (event.key !== 'Tab') return;
      event.preventDefault();
      event.stopPropagation();
      const stops = tabbable(root);
      if (stops.length === 0) { root.focus(); return; }
      const at = stops.indexOf(document.activeElement as HTMLElement);
      const next = at < 0 ? (event.shiftKey ? stops.length - 1 : 0)
        : (at + (event.shiftKey ? -1 : 1) + stops.length) % stops.length;
      stops[next]!.focus();
    };
    // Capture phase: ahead of app-level handlers that also use Escape.
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('keydown', onKeyDown, true);

    return () => {
      observer.disconnect();
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('keydown', onKeyDown, true);
      openModals.splice(openModals.indexOf(token), 1);
      if (latest.current.restoreFocus?.() === false) return;
      const now = document.activeElement;
      const lost = now === null || now === document.body || root.contains(now);
      if (lost && before?.isConnected) before.focus();
    };
  }, [active, ref]);
}
