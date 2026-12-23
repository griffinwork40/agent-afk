/**
 * `afk browser` command group — give the agent web hands.
 *
 * Subcommands:
 *   afk browser connect      — wire Google's `chrome-devtools-mcp` (--autoConnect)
 *                              into ~/.afk/config/mcp.json + print setup steps
 *   afk browser disconnect   — remove the chrome-devtools server entry
 *   afk browser login <url>  — open a headed browser, let the human log in, and
 *                              save the session to a vault profile the agent's
 *                              native browser tools reuse across unattended runs
 *   afk browser profiles     — list saved session-vault profiles
 *
 * Why an MCP server and not a native browser provider:
 *   Driving the user's real, logged-in default Chrome profile is impossible via
 *   Playwright. Chrome 136+ refuses --remote-debugging-port on the default
 *   profile, and Chrome M144's sanctioned `--autoConnect` consent flow needs
 *   Puppeteer's `handleDevToolsAsPage` option, which Playwright lacks
 *   (microsoft/playwright#40027). Google's `chrome-devtools-mcp` vendors
 *   Puppeteer and implements exactly this flow, so we wire it in via the
 *   existing MCP client rather than reimplementing it. The agent then drives
 *   the real tab through `mcp__chrome-devtools__*` tools.
 *
 * Security model (intentionally human-gated — we cannot bypass it):
 *   The user must enable remote debugging once at chrome://inspect, then click
 *   "Allow" on a per-session prompt; Chrome shows a "being controlled" banner
 *   while active. This command only writes config + prints the steps.
 *
 * @module cli/commands/browser
 */

import { Command } from 'commander';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import { createInterface } from 'node:readline';
import { atomicWriteFile } from '../../utils/atomic-write.js';
import { palette } from '../palette.js';
import { handleCommandError } from '../errors/index.js';
import { decoratePlaywrightLaunchError } from '../../browser/playwright-missing.js';
import { GuardedEgress } from '../../browser/playwright/egress-launch.js';
import { launchGuardedChromium, launchWithAutoInstall } from '../../browser/playwright/auto-install.js';
import { getMcpConfigPath, type McpConfigFile } from '../../agent/mcp/index.js';
import type { McpServerConfig } from '../../agent/mcp/types.js';
import { errorMessage } from '../../utils/errors.js';
import {
  CHROME_DEVTOOLS_SERVER_NAME,
  REAL_CHROME_CHANNELS,
  type RealChromeChannel,
} from '../../browser/real-chrome-probe.js';
import {
  CHROME_DEVTOOLS_MCP_FALLBACK_VERSION,
  printConnectDiagnosis,
  resolveChromeDevtoolsMcpVersion,
} from './browser.connect-diagnosis.js';
import {
  assertSafeBrowserProfile,
  getBrowserProfileStateDir,
  getBrowserStateRoot,
  getBrowserStorageStatePath,
} from '../../paths.js';

/**
 * Block until the operator presses Enter. Used by `login` to know the human has
 * finished authenticating before we capture the session. We capture from the
 * live context (the human must NOT close the window themselves).
 */
function waitForEnter(prompt: string): Promise<void> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise<void>((resolve) => {
    rl.question(prompt, () => {
      rl.close();
      resolve();
    });
  });
}

/** MCP server key written into mcpServers. Stable so connect/disconnect agree. */
export { CHROME_DEVTOOLS_SERVER_NAME };

const VALID_CHANNELS = REAL_CHROME_CHANNELS;
type ChromeChannel = RealChromeChannel;

/**
 * Build the mcpServers entry for chrome-devtools-mcp.
 *
 * Runs via `npx chrome-devtools-mcp@<version> --autoConnect`, pinned to an
 * exact version (resolved once by `connect`) rather than `@latest`. A
 * non-stable channel is appended as `--channel <channel>` so autoConnect
 * attaches to that channel's running profile (autoConnect targets the
 * channel's default user-data-dir).
 */
export function buildChromeDevtoolsEntry(
  channel: ChromeChannel = 'stable',
  version: string = CHROME_DEVTOOLS_MCP_FALLBACK_VERSION,
): McpServerConfig {
  const args = [`chrome-devtools-mcp@${version}`, '--autoConnect'];
  if (channel !== 'stable') {
    args.push('--channel', channel);
  }
  return { command: 'npx', args };
}

/**
 * Read + normalize the user-global mcp.json. Returns `{ mcpServers: {} }` when
 * absent. Throws a clear error on malformed JSON rather than clobbering a file
 * the user may have hand-edited.
 */
export function readMcpConfigFile(path: string): McpConfigFile {
  if (!existsSync(path)) return { mcpServers: {} };

  let raw: string;
  try {
    raw = readFileSync(path, 'utf-8');
  } catch (err) {
    throw new Error(`Failed to read MCP config at ${path}: ${errorMessage(err)}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`MCP config at ${path} is not valid JSON. Fix or remove it, then retry.`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`MCP config at ${path} must be a JSON object.`);
  }

  const cfg = parsed as McpConfigFile;
  // An array passes `typeof === 'object'`, so guard it explicitly: a string-keyed
  // assignment onto an array is silently dropped by JSON.stringify, which would make
  // `connect` report success while persisting nothing. Refuse rather than clobber a
  // hand-edited file (mirrors the top-level array check above).
  if (Array.isArray(cfg.mcpServers)) {
    throw new Error(`MCP config at ${path} has an invalid "mcpServers" (must be a JSON object, not an array).`);
  }
  if (cfg.mcpServers === undefined || typeof cfg.mcpServers !== 'object' || cfg.mcpServers === null) {
    cfg.mcpServers = {};
  }
  return cfg;
}

/**
 * Atomically persist mcp.json (temp-file + POSIX rename) so a crash mid-write
 * never leaves a truncated config. Mirrors the pattern in schedule-store.ts.
 *
 * New configs use 0o644 (not the atomicWriteFile default of 0o600) because
 * external MCP tooling may need to read them. Rewrites preserve the existing
 * mode because operators may deliberately restrict configs containing secrets.
 */
export function writeMcpConfigFileAtomic(path: string, cfg: McpConfigFile): void {
  const mode = existsSync(path) ? statSync(path).mode & 0o777 : 0o644;
  atomicWriteFile(path, `${JSON.stringify(cfg, null, 2)}\n`, { mode });
}

/**
 * Best-effort detection of the installed Chrome major version, so `connect`
 * can warn when autoConnect (Chrome ≥ 144) won't work. Returns null when no
 * Chrome is found — a soft note, never a hard failure.
 */
function detectChromeMajorVersion(): number | null {
  const candidates =
    process.platform === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta',
          '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
        ]
      : ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'];

  for (const bin of candidates) {
    try {
      const out = execFileSync(bin, ['--version'], {
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 5000,
      });
      const m = out.match(/(\d+)\.\d+\.\d+/);
      if (m !== null && m[1] !== undefined) return parseInt(m[1], 10);
    } catch {
      // Try the next candidate.
    }
  }
  return null;
}

function printSetupGuidance(): void {
  const major = detectChromeMajorVersion();

  console.log(''); // console-ok
  console.log(palette.heading('Drive your real Chrome — one-time setup:'));
  if (major === null) {
    console.log(palette.meta('  • Chrome not detected. autoConnect requires Chrome ≥ 144.'));
  } else if (major < 144) {
    console.log(palette.warning(`  • Detected Chrome ${major} — autoConnect requires ≥ 144. Please update Chrome.`));
  } else {
    console.log(palette.meta(`  • Detected Chrome ${major} ✓ (autoConnect needs ≥ 144)`));
  }
  console.log(palette.meta('  1. In Chrome, open chrome://inspect/#remote-debugging and enable it (one time).'));
  console.log(palette.meta('  2. macOS 27+: System Settings > Privacy & Security > Files & Folders > your terminal app >'));
  console.log(palette.meta('     enable "Google Chrome" (one time; otherwise the agent sees "Could not find DevToolsActivePort").'));
  console.log(palette.meta('  3. The first time the agent drives Chrome, click "Allow" on the prompt.'));
  console.log(palette.meta('  4. Chrome shows a "being controlled by automated test software" banner while active.'));
  console.log(''); // console-ok
  console.log(palette.meta('The agent gains mcp__chrome-devtools__* tools (navigate, click, fill, take_snapshot, …)'));
  console.log(palette.meta('driving your REAL, logged-in profile. Run `/mcp` in the REPL to confirm it connected.'));
  console.log(palette.meta('Undo anytime with `afk browser disconnect`.'));
}

export function registerBrowserCommand(program: Command): void {
  const browser = program
    .command('browser')
    .description('Give the agent web hands: connect your real Chrome, or save a login it reuses');

  browser
    .command('connect')
    .description('Wire chrome-devtools-mcp (--autoConnect) so the agent can drive your real, logged-in Chrome')
    .option('--channel <channel>', `Chrome channel autoConnect targets (${VALID_CHANNELS.join('|')})`, 'stable')
    .option('--no-open', 'Do not open chrome://inspect or System Settings when a setup step is missing')
    .action((opts: { channel?: string; open?: boolean }) => {
      try {
        const channel = (opts.channel ?? 'stable').toLowerCase();
        if (!(VALID_CHANNELS as readonly string[]).includes(channel)) {
          throw new Error(`--channel must be one of ${VALID_CHANNELS.join(', ')} (got "${opts.channel}")`);
        }

        const path = getMcpConfigPath();
        const cfg = readMcpConfigFile(path);
        if (cfg.mcpServers === undefined) cfg.mcpServers = {};

        const entry = buildChromeDevtoolsEntry(channel as ChromeChannel, resolveChromeDevtoolsMcpVersion());
        const existing = cfg.mcpServers[CHROME_DEVTOOLS_SERVER_NAME];

        if (existing !== undefined && JSON.stringify(existing) === JSON.stringify(entry)) {
          console.log(palette.success(`✓ "${CHROME_DEVTOOLS_SERVER_NAME}" already configured`));
          console.log(palette.meta(`  Config: ${path}`));
        } else {
          cfg.mcpServers[CHROME_DEVTOOLS_SERVER_NAME] = entry;
          writeMcpConfigFileAtomic(path, cfg);
          const verb = existing === undefined ? 'Added' : 'Updated';
          console.log(palette.success(`✓ ${verb} "${CHROME_DEVTOOLS_SERVER_NAME}" MCP server`));
          console.log(palette.meta(`  Config: ${path}`));
          console.log(palette.meta(`  Runs:   npx ${entry.args?.join(' ') ?? ''}`));
        }

        printSetupGuidance();
        printConnectDiagnosis(channel as ChromeChannel, opts.open !== false);
      } catch (err) {
        handleCommandError(err);
      }
    });

  browser
    .command('disconnect')
    .description('Remove the chrome-devtools server from your MCP config')
    .action(() => {
      try {
        const path = getMcpConfigPath();
        if (!existsSync(path)) {
          console.log(palette.warning(`⚠ No MCP config at ${path} — nothing to remove.`));
          return;
        }
        const cfg = readMcpConfigFile(path);
        if (cfg.mcpServers === undefined || cfg.mcpServers[CHROME_DEVTOOLS_SERVER_NAME] === undefined) {
          console.log(palette.warning(`⚠ "${CHROME_DEVTOOLS_SERVER_NAME}" is not configured — nothing to remove.`));
          return;
        }
        delete cfg.mcpServers[CHROME_DEVTOOLS_SERVER_NAME];
        writeMcpConfigFileAtomic(path, cfg);
        console.log(palette.success(`✓ Removed "${CHROME_DEVTOOLS_SERVER_NAME}" from ${path}`));
      } catch (err) {
        handleCommandError(err);
      }
    });

  browser
    .command('login <url>')
    .description("Open a headed browser, log in manually, and save the session to a vault profile the agent's native browser tools reuse")
    .option('--profile <name>', 'Vault profile name to save the session under', 'default')
    .action(async (url: string, opts: { profile?: string }) => {
      // Hoisted so the catch block can always call stop() regardless of where
      // the error occurs relative to guardedEgress construction (#3720).
      const guardedEgress = new GuardedEgress();
      try {
        const profile = (opts.profile ?? 'default').trim();
        assertSafeBrowserProfile(profile);

        let parsed: URL;
        try {
          parsed = new URL(url);
        } catch {
          throw new Error(`Invalid URL: ${url}`);
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          throw new Error(`login URL must be http(s), got: ${parsed.protocol}`);
        }

        const statePath = getBrowserStorageStatePath(profile);

        // Dynamic import: Playwright is heavy; only load it when login actually runs.
        const { chromium } = await import('playwright');
        console.log(palette.meta(`Launching a browser for profile "${profile}"…`));
        // This launch bypasses BrowserLauncher (and therefore its hint
        // decoration), so apply the same decorator here. `headless: false` is
        // hardcoded above, making this the one path that ALWAYS needs the full
        // `chromium-*` build — a cache holding only the headless shell fails
        // here while satisfying every agent-facing browser tool.
        //
        // Route through GuardedEgress so the login browser respects the same
        // egress policy as agent-facing browser tools (#3720). A redirect during
        // login could otherwise reach private/link-local addresses that the
        // proxy would block. AFK_WEB_ALLOW_PRIVATE_HOSTS opts out, matching the
        // existing behaviour for web_scrape / browser_open / browser_act.
        //
        // A missing chromium binary is installed once via the bundled
        // Playwright CLI and the launch retried once (#5878); the proxy is
        // restarted per attempt by launchGuardedChromium. Status lines print
        // only around the real install, and "done" only after it succeeded.
        const browserInstance = await launchWithAutoInstall(() => launchGuardedChromium(chromium, guardedEgress, false), {
          onInstallStart: () => console.log(palette.meta('Chromium is not installed; downloading it now (one time, may take a few minutes)…')),
          onInstallDone: () => console.log(palette.meta('Chromium installed; retrying the launch.')),
        }).catch((err: unknown) => {
          throw decoratePlaywrightLaunchError(err, false);
        });
        // Restore an existing session if present, so re-running login refreshes
        // the same profile rather than starting from a logged-out state.
        const context = await browserInstance.newContext(
          existsSync(statePath) ? { storageState: statePath } : {},
        );
        const page = await context.newPage();
        await page.goto(url, { waitUntil: 'load' }).catch(() => {
          // Non-fatal — the user can navigate manually if the initial load fails.
        });

        console.log(''); // console-ok
        console.log(palette.heading('Log in to the site in the opened browser window.'));
        console.log(palette.meta('When fully logged in, return here and press Enter to save the session.'));
        console.log(palette.meta('(Do NOT close the browser window yourself — this command closes it for you.)'));
        await waitForEnter('Press Enter to save the session… ');

        const state = await context.storageState();
        mkdirSync(getBrowserProfileStateDir(profile), { recursive: true });
        // Atomic 0600 write (temp in the same dir → no EXDEV, then POSIX rename):
        // the vault is never observed truncated or at looser perms, closing the
        // write-then-chmod window on freshly-written credentials.
        atomicWriteFile(statePath, JSON.stringify(state), { mode: 0o600, mkdirp: false });
        await browserInstance.close().catch(() => undefined);
        await guardedEgress.stop();

        console.log(palette.success(`✓ Saved session for profile "${profile}"`));
        console.log(palette.meta(`  Vault: ${statePath} (0600 — treat as a credential)`));
        console.log(palette.meta('  Point the agent at it:'));
        console.log(palette.meta(`    export AFK_BROWSER_DEFAULT_PROFILE=${profile}`));
      } catch (err) {
        // stop() is idempotent — safe even if already called on the success path.
        await guardedEgress.stop();
        handleCommandError(err);
      }
    });

  browser
    .command('profiles')
    .description('List saved browser session-vault profiles')
    .action(() => {
      try {
        const root = getBrowserStateRoot();
        const dirs = existsSync(root)
          ? readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory())
          : [];
        if (dirs.length === 0) {
          console.log(palette.meta('No saved profiles. Create one with `afk browser login <url> --profile <name>`.'));
          return;
        }
        console.log(palette.heading('Saved browser profiles:'));
        for (const d of dirs) {
          const hasState = existsSync(join(root, d.name, 'storageState.json'));
          const marker = hasState ? palette.success('●') : palette.meta('○');
          const note = hasState ? '' : palette.meta(' (no saved session)');
          console.log(palette.info(`  ${marker} ${d.name}${note}`));
        }
        console.log(''); // console-ok
        console.log(palette.meta('Use one:  export AFK_BROWSER_DEFAULT_PROFILE=<name>'));
      } catch (err) {
        handleCommandError(err);
      }
    });
}
