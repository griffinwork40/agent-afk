/**
 * Wiring for the /global slash command.
 *
 * Builds the real GlobalCommandDeps from production modules:
 *   - relay URL from env.AFK_GLOBAL_CHAT_URL
 *   - FileIdentityStore and FileMuteStore backed by their default paths
 *   - GlobalChatClient wired to the identity store (not the ChatIdentity)
 *   - TTY recording pause/resume from tty-trace
 *
 * Interface note: GlobalCommandDeps.createClient receives
 * { url, identity: ChatIdentity, identityStore: IdentityStore }.
 * GlobalChatClient takes { url, identity: IdentityStore }.
 * The bridge here ignores the ChatIdentity argument and passes identityStore
 * as the client's identity, which is the correct type.
 *
 * hasPendingWork: wired via setPendingWorkProvider, called by
 * setupFooterSubsystems after all three notifiers are constructed. The
 * provider returns true when any of bgResultNotifier, processJobNotifier, or
 * peerNotifier has injections queued. Mirrors the setNamePeerNotifier /
 * setShellPassthrough pattern used by /name and /sh.
 *
 * @module cli/slash/commands/global-wiring
 */

import { env } from '../../../config/env.js';
import { FileIdentityStore } from '../../../global-chat/identity.js';
import { FileMuteStore } from '../../../global-chat/mute-store.js';
import { GlobalChatClient } from '../../../global-chat/client.js';
import { pauseTtyTrace, resumeTtyTrace } from '../../tty-trace.js';
import { createGlobalCommand, type GlobalCommandDeps } from './global.js';
import type { SlashCommand } from '../types.js';

const DEFAULT_RELAY_URL = 'wss://afk-global-chat-relay.griffinwork40.workers.dev/v1/room/global';

/** Module-scoped provider wired by setupFooterSubsystems (see footer-subsystems.ts). */
let pendingWorkProvider: (() => boolean) | undefined;

/**
 * Wire the REPL's pending-work provider so the global chat view can surface
 * the 'results waiting' banner. Called from `setupFooterSubsystems` after all
 * three notifiers (bgResultNotifier, processJobNotifier, peerNotifier) are
 * constructed. Mirrors the `setNamePeerNotifier` pattern used by `/name`.
 */
export function setPendingWorkProvider(fn: () => boolean): void {
  pendingWorkProvider = fn;
}

function buildDeps(): GlobalCommandDeps {
  return {
    get relayUrl() { return env.AFK_GLOBAL_CHAT_URL ?? DEFAULT_RELAY_URL; },
    createIdentityStore: () => new FileIdentityStore(),
    createMuteStore: () => new FileMuteStore(),
    createClient: ({ url, identityStore }) =>
      new GlobalChatClient({ url, identity: identityStore }),
    pauseRecording: pauseTtyTrace,
    resumeRecording: resumeTtyTrace,
    // External ordering constraint: pendingWorkProvider is set by
    // setupFooterSubsystems before the first /global invocation. The lazy
    // closure captures the module-level ref so any update is visible immediately.
    hasPendingWork: () => pendingWorkProvider?.() ?? false,
  };
}

export const globalCmd: SlashCommand = createGlobalCommand(buildDeps());
