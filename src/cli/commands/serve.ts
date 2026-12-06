import { Command } from 'commander';
import { env } from '../../config/env.js';
import { palette } from '../palette.js';
import { handleCommandError } from '../errors/index.js';
import { startWebServer } from '../../web-server/server.js';
import { resolveWebHost, resolveWebPort, resolveWebToken } from '../web-options.js';
import { loadConfig } from '../config.js';

/**
 * `afk serve` — hosted-mode HTTP + SSE server for the AFK iOS backend.
 *
 * Thin wrapper around `afk web` with hosted-mode defaults:
 *   - Binds 0.0.0.0:8080 (container-friendly, not loopback)
 *   - Requires an explicit --token (non-loopback bind needs operator intent)
 *   - Always enables bypassPermissions (hosted sessions are pre-authorised)
 *   - Sets AFK_BASH_SANDBOX=workspace-write before starting the server
 *   - No browser auto-open (headless server)
 *   - Logs connection events to stderr
 *
 * Contract: this command owns the process for as long as the server runs. It
 * registers SIGINT/SIGTERM handlers so the elicitation handler is uninstalled
 * on the way out; leaving it installed would strand any in-flight approval.
 */
export function registerServeCommand(program: Command): void {
  program
    .command('serve')
    .description('Run AFK in hosted server mode')
    .option('-p, --port <port>', 'port to listen on (default: 8080, or AFK_WEB_PORT)')
    .option('-H, --host <host>', 'bind address (default: 0.0.0.0, or AFK_WEB_HOST)')
    .requiredOption('--token <token>', 'bearer token (required: non-loopback bind needs an explicit token)')
    .option('-m, --model <model>', 'model for sessions started from the server')
    .action(
      async (options: {
        port?: string;
        host?: string;
        token: string;
        model?: string;
      }) => {
        try {
          // Contract: flag → env → serve-specific default (8080/0.0.0.0, not
          // afk web's 4141/127.0.0.1). Commander no longer supplies a default,
          // so options.port/host are undefined when no flag is passed — letting
          // the env var be checked before falling back to the serve defaults.
          const SERVE_PORT = 8080;
          const SERVE_HOST = '0.0.0.0';
          const port = options.port !== undefined
            ? resolveWebPort(options.port)
            : env.AFK_WEB_PORT ? resolveWebPort() : SERVE_PORT;
          const host = options.host !== undefined
            ? resolveWebHost(options.host)
            : env.AFK_WEB_HOST ? resolveWebHost() : SERVE_HOST;
          // token is required via .requiredOption(); resolveWebToken picks it up.
          const { token, explicit: tokenExplicit } = resolveWebToken(options.token);

          // Invariant: AFK_BASH_SANDBOX is set before the server starts so every
          // session it creates inherits the workspace-write sandbox policy. The
          // lazy getter in env.AFK_BASH_SANDBOX (src/config/env.ts) re-reads
          // process.env on each access, so this write is visible to all callers.
          // Idempotent: an explicit AFK_BASH_SANDBOX in the operator's environment
          // is left untouched. This write lives here — the one place that knows
          // the hosted-mode contract — rather than in a helper, keeping the causal
          // link between `afk serve` and sandbox activation visible in code review.
          if (!env.AFK_BASH_SANDBOX) {
            // audit-env-allowlist: setting, not reading — hosted-mode runtime config
            process.env['AFK_BASH_SANDBOX'] = 'workspace-write'; // audit-env-access: allow
          }

          // Invariant: imported LAZILY. SessionOwner pulls in AgentSession and the
          // whole memory/hook stack; importing it at module scope would load that
          // graph on EVERY `afk` invocation just to register this command, and it
          // breaks `src/cli/index.test.ts`, which partially mocks ../paths.js and
          // has no reason to satisfy the agent runtime's path surface.
          const { SessionOwner } = await import('../../web-server/session-owner.js');
          const cfg = loadConfig();
          const model = options.model ?? String(cfg.model);
          const owner = new SessionOwner({
            model,
            cwd: process.cwd(),
            // Hosted mode always bypasses permission prompts.
            permissionMode: 'bypassPermissions' as const,
            // Default on; `fileCheckpoints: false` in afk.config.json opts out (#4271).
            ...(cfg.fileCheckpoints === false ? { fileCheckpoints: false } : {}),
          });

          const handle = await startWebServer({
            port,
            host,
            owner,
            tokenExplicit,
            ...(token !== undefined ? { token } : {}),
          });

          process.stderr.write(`[serve] listening on http://${handle.host}:${handle.port}\n`);
          console.log(palette.success(`✔ afk serve listening on http://${handle.host}:${handle.port}`));
          if (handle.port !== port) {
            console.log(palette.warning(`  (port ${port} was busy; using ${handle.port})`));
          }
          console.log(palette.warning(`  Bound to a non-loopback address. Keep the token secret and prefer a tunnel over exposing the port directly.`));
          console.log(palette.meta(`  New sessions run in ${process.cwd()} on ${model}.`));
          console.log(palette.warning('  bypassPermissions: sessions run tools with NO approval step.'));
          console.log(palette.meta('  Press Ctrl+C to stop.'));

          // Invariant: teardown is registered BEFORE the process is allowed to
          // idle, so a signal arriving immediately after listen() still unwinds
          // the elicitation handler rather than leaving it installed.
          let stopping = false;
          const shutdown = (): void => {
            if (stopping) return;
            stopping = true;
            process.stderr.write('[serve] shutting down\n');
            // Sessions close BEFORE the bridge uninstalls: closing a session can
            // raise a final elicitation, and a handler already torn down would
            // strand it. `stop()` declines anything still outstanding after.
            void owner
              .closeAll()
              .catch(() => {})
              .then(() => handle.stop())
              .then(() => process.exit(0));
          };
          process.on('SIGINT', shutdown);
          process.on('SIGTERM', shutdown);

          // Hold the event loop open.
          await new Promise<void>(() => {});
        } catch (error) {
          handleCommandError(error);
        }
      },
    );
}
