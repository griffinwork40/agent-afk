import { Command } from 'commander';
import { palette } from '../palette.js';
import { handleCommandError } from '../errors/index.js';
import { openInBrowser } from '../../insights/open.js';
import { startWebServer } from '../../web-server/server.js';
import { resolveWebHost, resolveWebPort, resolveWebToken } from '../web-options.js';
import { loadConfig } from '../config.js';
import { isLoopbackHost } from '../../web-server/auth.js';
import { isJwtAuthEnabled } from '../../web-server/auth-jwt.js';

/**
 * `afk web` — serve the browser surface for live agent sessions.
 *
 * Contract: this command owns the process for as long as the server runs. It
 * registers SIGINT/SIGTERM handlers so the elicitation handler is uninstalled
 * on the way out; leaving it installed would strand any in-flight approval.
 */
export function registerWebCommand(program: Command): void {
  program
    .command('web')
    .description('Serve a local web UI for live agent sessions')
    .option('-p, --port <port>', 'port to listen on (default 4141, or AFK_WEB_PORT)')
    .option('-H, --host <host>', 'bind address (default 127.0.0.1, or AFK_WEB_HOST)')
    .option('--token <token>', 'bearer token (default: randomly minted per run)')
    .option('--no-open', 'do not open a browser window')
    .option('-m, --model <model>', 'model for sessions started from the browser')
    .option(
      '--bypass-permissions',
      'force unrestricted mode for browser-started sessions, overriding afk.config.json permissionMode',
    )
    .action(
      async (options: {
        port?: string;
        host?: string;
        token?: string;
        open?: boolean;
        model?: string;
        bypassPermissions?: boolean;
      }) => {
      try {
        const port = resolveWebPort(options.port);
        const host = resolveWebHost(options.host);
        const { token, explicit: tokenExplicit } = resolveWebToken(options.token);

        // Invariant: the owner is what makes this surface more than a viewer.
        // Without it `owned` stays empty, every session reports read-only, and
        // POST /api/sessions answers 501 — see startWebServer's `owner` option.
        const cfg = loadConfig();
        const model = options.model ?? String(cfg.model);
        // Invariant: imported LAZILY. SessionOwner pulls in AgentSession and the
        // whole memory/hook stack; importing it at module scope would load that
        // graph on EVERY `afk` invocation just to register this command, and it
        // breaks `src/cli/index.test.ts`, which partially mocks ../paths.js and
        // has no reason to satisfy the agent runtime's path surface.
        const { SessionOwner } = await import('../../web-server/session-owner.js');
        // Follow the operator's configured permissionMode exactly like the REPL
        // (`options.permissionMode ?? cliConfig.permissionMode`). `loadConfig()`
        // always returns a value: DEFAULT_CLI_PERMISSION_MODE='bypassPermissions'
        // is the new-install default, overridable via afk.config.json. The flag
        // wins over config when present, matching `--permission-mode` semantics.
        const permissionMode = options.bypassPermissions === true
          ? 'bypassPermissions' as const
          : cfg.permissionMode;
        const owner = new SessionOwner({
          model,
          cwd: process.cwd(),
          permissionMode,
          // Default on; `fileCheckpoints: false` in afk.config.json opts out (#4271).
          ...(cfg.fileCheckpoints === false ? { fileCheckpoints: false } : {}),
        });

        const handle = await startWebServer({
          port,
          host,
          owner,
          // Terminal REPL attach: only for a loopback, single-user `afk web`.
          attach: isAttachAllowed(host),
          tokenExplicit,
          ...(token !== undefined ? { token } : {}),
        });

        console.log(palette.success(`✔ afk web listening on http://${handle.host}:${handle.port}`));
        console.log(palette.info(`  ${handle.url}`));
        if (handle.port !== port) {
          console.log(palette.warning(`  (port ${port} was busy; using ${handle.port})`));
        }
        if (handle.host !== '127.0.0.1' && handle.host !== 'localhost') {
          console.log(palette.warning(`  Bound to a non-loopback address. This surface can run tools and edit files — keep the token secret and prefer a tunnel over exposing the port.`));
        }
        if (!isAttachAllowed(host)) console.log(palette.meta('  Terminal REPLs are read-only here: attach needs a loopback bind and no JWT auth.'));
        console.log(palette.meta(`  New sessions run in ${process.cwd()} on ${model}.`));
        const refusal = owner.modelRefusal(model);
        if (refusal !== undefined) console.log(palette.warning(`  New chats on ${model} will be refused. ${refusal}`));
        if (options.bypassPermissions === true) {
          console.log(palette.warning('  --bypass-permissions: browser-started sessions run tools with NO approval step.'));
        }
        console.log(palette.meta('  Press Ctrl+C to stop.'));

        // Invariant: `openUrl`, never `url`. `openInBrowser` exec's the URL as
        // an argument, and process arguments are readable by every local user
        // via `ps` — so the opened URL carries a single-use handoff nonce
        // rather than the live bearer token the printed URL carries.
        if (options.open !== false) openInBrowser(handle.openUrl);

        // Invariant: teardown is registered BEFORE the process is allowed to
        // idle, so a signal arriving immediately after listen() still unwinds
        // the elicitation handler rather than leaving it installed.
        let stopping = false;
        const shutdown = (): void => {
          if (stopping) return;
          stopping = true;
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

/**
 * Whether `afk web` asks for terminal REPL attach. A non-loopback bind or JWT
 * logins would let a non-owner drive this user's REPLs, so those run without
 * attach (REPLs list read-only) instead of failing to start.
 */
export function isAttachAllowed(host: string): boolean {
  return isLoopbackHost(host) && !isJwtAuthEnabled();
}
