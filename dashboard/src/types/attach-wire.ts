/**
 * Browser-safe mirror of src/web-server/shared/attach-wire.ts. Keep in sync.
 *
 * Id-less `attach_state` SSE frames carry the input-side state of a REPL
 * session running in a terminal (mode 'attached'): busy/idle/blocked and the
 * REPL's own queue, so terminal and browser show the same queue.
 */
export interface AttachStatePayload {
  type: 'attach_state';
  connected: boolean;
  turnState: 'idle' | 'busy' | 'blocked';
  queued: string[];
  /** Id of the prompt the terminal waits on; answerable via POST /api/approve. */
  promptId?: string;
}

export function isAttachStatePayload(value: unknown): value is AttachStatePayload {
  return typeof value === 'object' && value !== null && (value as { type?: unknown }).type === 'attach_state';
}
