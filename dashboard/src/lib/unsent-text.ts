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

export function returnUnsentText(sessionId: string, message: string, draft: { load: () => string; save: (text: string) => void }): void {
  const merge = (typed: string) => (typed.trim() ? `${message}\n${typed}` : message);
  const edit = fields.get(sessionId);
  if (edit) edit(merge);
  else draft.save(merge(draft.load()));
}
