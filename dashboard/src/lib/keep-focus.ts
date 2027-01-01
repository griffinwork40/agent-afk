/**
 * Run an action whose button disables itself meanwhile, without losing focus.
 *
 * A browser drops focus to the page when the focused control becomes disabled
 * or leaves the page, and the keyboard user starts again from the top. When
 * the action settles and nothing else has taken focus, it goes back to that
 * control, or to `fallback` when the control is gone.
 */
export async function keepFocus<T>(action: () => Promise<T>, fallback?: () => HTMLElement | null | undefined): Promise<T> {
  const before = document.activeElement;
  try {
    return await action();
  } finally {
    // After React has re-enabled or removed the control.
    setTimeout(() => {
      if (document.activeElement && document.activeElement !== document.body) return;
      if (before instanceof HTMLElement && before !== document.body && before.isConnected) before.focus();
      else if (before !== document.body) fallback?.()?.focus();
    }, 0);
  }
}
