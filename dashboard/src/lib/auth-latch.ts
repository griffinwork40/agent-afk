/**
 * Page-wide "this page's access token is dead" latch.
 *
 * Contract: the token is fixed for the life of the page (the server writes it
 * into the HTML, and `afk web` mints a new one per run), so one 401 is final
 * until the page is reopened. After it, no request leaves this page. That is
 * not only noise reduction: the server counts failed auth per IP and then
 * answers 429 to everyone at that address, so a tab left open across a restart
 * that keeps polling locks out the new, valid tab beside it.
 *
 * 403 and 429 never latch: neither says the token is wrong.
 */
let rejected = false;
const listeners = new Set<() => void>();

export function isAuthRejected(): boolean {
  return rejected;
}

/** Record a 401. Listeners run once, on the first one. */
export function markAuthRejected(): void {
  if (rejected) return;
  rejected = true;
  for (const listener of [...listeners]) listener();
}

/** Run `listener` when the token is rejected. Returns the unsubscribe. */
export function onAuthRejected(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Test-only: a real page only recovers by being reopened. */
export function resetAuthLatchForTests(): void {
  rejected = false;
  listeners.clear();
}
