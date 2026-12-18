/**
 * Browser-safe attach-state sideband (mirrored in dashboard/src/types/attach-wire.ts).
 *
 * For sessions in mode 'attached' (a live REPL in another process), the
 * stream route writes id-less `attach_state` frames whenever the REPL's
 * input-side state changes. `connected: false` means `afk web` currently has
 * no attach connection (the REPL is reconnecting or gone); `queued` are the
 * messages waiting behind the in-flight turn, exactly as the terminal shows.
 */
export interface AttachStatePayload {
  type: 'attach_state';
  connected: boolean;
  turnState: 'idle' | 'busy' | 'blocked';
  queued: string[];
  /** Id of the prompt the terminal waits on; answerable via POST /api/approve. */
  promptId?: string;
}
