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
 * backgroundConnection: a single BackgroundChatConnection is created lazily on
 * the first /global open and kept alive for the session. The view calls
 * onViewClose when it closes; the connection stays open so unread messages
 * accumulate in the UnreadChatCounter. Disposed via registerCleanup at session
 * exit so the WebSocket and heartbeat timer never keep the process alive.
 *
 * @module cli/slash/commands/global-wiring
 */

import { env } from '../../../config/env.js';
import { FileIdentityStore } from '../../../global-chat/identity.js';
import { FileMuteStore } from '../../../global-chat/mute-store.js';
import { GlobalChatClient } from '../../../global-chat/client.js';
import { BackgroundChatConnection } from '../../../global-chat/background-connection.js';
import { registerCleanup } from '../../../utils/cleanupRegistry.js';
import { pauseTtyTrace, resumeTtyTrace } from '../../tty-trace.js';
import { createGlobalCommand, type GlobalCommandDeps } from './global.js';
import type { IdentityStore } from '../../../global-chat/client-types.js';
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
  // bgConn is lazily created on the first /global open. It is never created if
  // the user never opens /global in this session, so presence is never revealed
  // to the relay before the user explicitly opts in.
  let bgConn: BackgroundChatConnection | null = null;

  function getOrCreate(url: string, identityStore: IdentityStore): BackgroundChatConnection {
    if (!bgConn) {
      bgConn = new BackgroundChatConnection({
        // GlobalChatClient takes an IdentityStore for key ops; ChatIdentity is
        // used only for the display name in the view — not needed here.
        createClient: () => new GlobalChatClient({ url, identity: identityStore }),
      });
      registerCleanup(async () => { bgConn?.dispose(); });
    }
    return bgConn;
  }

  return {
    get relayUrl() { return env.AFK_GLOBAL_CHAT_URL ?? DEFAULT_RELAY_URL; },
    createIdentityStore: () => new FileIdentityStore(),
    createMuteStore: () => new FileMuteStore(),
    createClient: ({ url, identity, identityStore }) => {
      // open() connects on first call and reuses the live client on subsequent
      // calls, keeping the WebSocket alive between /global view opens.
      return getOrCreate(url, identityStore).open(identity).client;
    },
    onViewClose: () => { bgConn?.closeView(); },
    pauseRecording: pauseTtyTrace,
    resumeRecording: resumeTtyTrace,
    // External ordering constraint: pendingWorkProvider is set by
    // setupFooterSubsystems before the first /global invocation. The lazy
    // closure captures the module-level ref so any update is visible immediately.
    hasPendingWork: () => pendingWorkProvider?.() ?? false,
  };
}

export const globalCmd: SlashCommand = createGlobalCommand(buildDeps());
