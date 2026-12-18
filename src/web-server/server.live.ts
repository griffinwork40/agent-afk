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

/** Route context plus server-scoped brokers that only server.ts wires. */
export type ServerContext = RouteContext & { liveBroker?: LiveBroker; attach?: AttachManager };

/**
 * Create the server-scoped live broker, tap it into the owner's turns, and
 * start the owner's warm MCP spare. The attach manager feeds REPL sessions in
 * other processes into the same broker. `stop` reverses all (teardown first).
 */
export function wireLive(owner: SessionOwner | undefined): { liveBroker: LiveBroker; attach: AttachManager; stop: () => Promise<void> } {
  const liveBroker = new LiveBroker();
  const attach = new AttachManager(liveBroker);
  owner?.setLiveSink?.(liveBroker);
  const disposeWarmMcp = owner?.prewarm?.();
  return {
    liveBroker,
    attach,
    stop: async () => {
      attach.stop();
      liveBroker.cancelAll();
      owner?.setLiveSink?.(undefined);
      await disposeWarmMcp?.().catch(() => {});
    },
  };
}
