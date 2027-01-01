/**
 * Put a refused message back where its author will find it.
 *
 * The send can fail after the user has moved to another chat, when the field
 * it came from no longer exists. Then the text goes to the field that chat has
 * now, or to its saved draft, always in front of anything typed since.
 */
type Edit = (change: (typed: string) => string) => void;
const fields = new Map<string, Edit>();

/** The mounted field of a chat. Returns the unregister function. */
export function registerField(sessionId: string, edit: Edit): () => void {
  fields.set(sessionId, edit);
  return () => { if (fields.get(sessionId) === edit) fields.delete(sessionId); };
}

/** A message in front of whatever was typed after it. */
export function inFrontOf(message: string, typed: string): string {
  if (!message) return typed;
  return typed.trim() ? `${message}\n${typed}` : message;
}

/** What is left in the field once `sent` has gone out. Later typing stays. */
export function withoutSent(field: string, sent: string): string {
  if (sent && field.startsWith(sent)) return field.slice(sent.length).trimStart();
  return field.trim() === sent.trim() ? '' : field;
}

export function returnUnsentText(sessionId: string, message: string, draft: { load: () => string; save: (text: string) => void }): void {
  const merge = (typed: string) => inFrontOf(message, typed);
  const edit = fields.get(sessionId);
  if (typeof edit === 'function') edit(merge);
  else draft.save(merge(draft.load()));
}
