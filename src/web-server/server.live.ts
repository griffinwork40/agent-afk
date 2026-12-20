/**
 * Live-text + warm-MCP wiring for `startWebServer` (extracted: server.ts sits at
 * the 350-code-line ceiling).
 *
 * @module web-server/server.live
 */
import { LiveBroker } from './live-broker.js';
import { AttachManager } from './attach-manager.js';
import type { RouteContext } from './routes.js';
import type { SessionOwner } from './session-owner.js';
import { isLoopbackHost } from './auth.js';

/** Route context plus server-scoped brokers that only server.ts wires. */
export type ServerContext = RouteContext & { liveBroker?: LiveBroker; attach?: AttachManager | undefined };

/** Why attach was refused for this server, or undefined when it may attach. */
export function attachRefusal(attach: boolean | undefined, host: string, jwtAuth: boolean): string | undefined {
  if (attach !== true) return undefined;
  if (!isLoopbackHost(host)) return `attach to terminal REPLs requires a loopback bind (got "${host}")`;
  if (jwtAuth) return 'attach to terminal REPLs is unavailable while JWT auth (AFK_JWT_SECRET) is on';
  return undefined;
}

/**
 * Create the server-scoped live broker, tap it into the owner's turns, and
 * start the owner's warm MCP spare. `stop` reverses all (teardown first).
 *
 * Invariant (attach authority): the attach manager drives the host user's
 * terminal REPLs, so it is created only when `attach` is true. Callers decide
 * that with {@link attachRefusal}: only `afk web` asks for it, and never on a
 * non-loopback bind or with JWT multi-user logins, where a token holder is not
 * necessarily the OS user who owns those REPLs.
 */
export function wireLive(owner: SessionOwner | undefined, attach = false): { liveBroker: LiveBroker; attach: AttachManager | undefined; stop: () => Promise<void> } {
  const liveBroker = new LiveBroker();
  const manager = attach ? new AttachManager(liveBroker) : undefined;
  owner?.setLiveSink?.(liveBroker);
  const disposeWarmMcp = owner?.prewarm?.();
  return {
    liveBroker,
    attach: manager,
    stop: async () => {
      manager?.stop();
      liveBroker.cancelAll();
      owner?.setLiveSink?.(undefined);
      await disposeWarmMcp?.().catch(() => {});
    },
  };
}
