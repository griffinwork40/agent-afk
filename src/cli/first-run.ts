import type { Command } from 'commander';
import { config as loadEnv } from 'dotenv';
import { getEnvConfigPath } from '../paths.js';
import { loadConfig, loadCredential } from './config.js';
import { getModel } from './shared-helpers.js';
import { providerForModel } from '../agent/providers/index.js';
import { cliProviderFamily } from './provider-selection.js';
import { preloadClaudeKeychainOAuth } from '../agent/auth/credential-resolver.js';
import { runAuthWizard } from './auth-wizard.js';
import { canPromptForAuth } from './auth-wizard.guided.js';
import { palette } from './palette.js';
import { credentialGateMessage, isUnusableStoredLogin, unusableLoginExplanation } from './first-run.credential-gate.js';
import { resolveResumeTarget } from './resume-session.js';
import { debugLog } from '../utils/debug.js';

const AUTH_GATED_COMMANDS = new Set(['chat', 'interactive', 'daemon', 'farm']);

/** Commander canonicalizes aliases and dispatches bare invocations to interactive. */
export function needsCredentialGate(command: Command): boolean {
  return AUTH_GATED_COMMANDS.has(command.name());
}

/** Runs after Commander parsing but before any command action side effects. */
export async function runFirstRunDetector(command: Command): Promise<void> {
  if (!needsCredentialGate(command)) return;
  // Install JSON + env slot bindings BEFORE routing. getModel() is the command
  // default (AFK_MODEL > CLAUDE_MODEL > project/user afk.config.json model >
  // large), so the gate checks the same model the command will construct.
  const config = loadConfig();
  const options = command.opts<{
    model?: string; provider?: string; resume?: string; continue?: boolean;
  }>();
  let model = options.model ?? String(getModel());
  if (command.name() === 'interactive') {
    try {
      model = resolveResumeTarget(options)?.stored?.model ?? model;
    } catch (err) {
      // resolveResumeTarget throws Error for two expected validation cases:
      //   1. Both --resume and --continue supplied (conflicting flags).
      //   2. No saved sessions found for --continue (missing session).
      // These are user-facing validation issues re-thrown by the command action;
      // retain the default model so the credential gate can complete first.
      // Any other error (fs permission failure, corrupt session store, JSON
      // parse error) is unexpected — log it at debug level so it is visible
      // under AFK_DEBUG=1 without surfacing raw stack traces to all users.
      const isExpected =
        err instanceof Error &&
        (err.message.startsWith('Use either --resume') ||
          err.message.startsWith('No saved sessions found') ||
          err.message.startsWith('Could not load latest saved session'));
      if (!isExpected) {
        debugLog('[first-run] resolveResumeTarget failed unexpectedly:', err);
      }
    }
  }
  // chat's provider is currently built from options.model even for a resume;
  // mirror it here rather than silently changing that existing behavior.
  const provider = command.name() === 'chat' || command.name() === 'interactive'
    ? cliProviderFamily(options.provider, {
        model,
        ...(config.openaiBaseUrl !== undefined ? { openaiBaseUrl: config.openaiBaseUrl } : {}),
      })
    : providerForModel(model, {
        ...(config.openaiBaseUrl !== undefined ? { openaiBaseUrl: config.openaiBaseUrl } : {}),
      });
  // No gate-owned refresh, Anthropic credential lookup, or wizard for a
  // non-Anthropic route. loadConfig() retains its own default-model behavior;
  // missing credentials for the selected route remain provider-specific.
  if (provider !== 'anthropic') return;
  // A local server never receives the Anthropic credential, so do not ask for
  // one. `farm` is not wired to AFK_LOCAL_BASE_URL and still needs it.
  if (config.baseUrl && command.name() !== 'farm') return;
  // Keep the full refresh result, not just `.token`: its status is the only
  // record of WHY no token came back, and the gate below needs it to tell a
  // damaged stored login apart from a genuine first run.
  const refreshResult = await preloadClaudeKeychainOAuth(provider);
  const refreshedToken = refreshResult?.token;
  const credential = refreshedToken ?? loadCredential();
  if (credential) return;
  // A stored Claude Code login exists but is unusable (damaged, empty,
  // expired with nothing to renew it, or its refresh failed): the first-time
  // wizard is the wrong screen here. It claims auto-detection without saying
  // it was tried, and pasting an API key it asks for silently moves the user
  // onto paid API billing. Explain the case and stop; see the module header.
  // Contract: the refresh-status source is this invocation's own result, never
  // the process-global lastClaudeLoginStatus() (multi-session processes).
  if (refreshResult !== undefined && isUnusableStoredLogin(refreshResult.status)) {
    const status = refreshResult.status;
    if (!canPromptForAuth()) {
      process.stderr.write(credentialGateMessage(status));
      process.exit(1);
      return;
    }
    for (const line of unusableLoginExplanation(status)) {
      console.log(palette.info(line));
    }
    process.exit(1);
    return;
  }
  // Daemon/farm are unattended even when launched from a terminal. Service
  // launchers have no common marker, but redirect stdout to their log files.
  if (!canPromptForAuth() || command.name() === 'daemon' || command.name() === 'farm') {
    process.stderr.write(credentialGateMessage(refreshResult?.status));
    process.exit(1);
    return;
  }
  try {
    await runAuthWizard();
    loadEnv({ path: getEnvConfigPath(), override: true, quiet: true });
  } catch {
    // Preserve the existing wizard cancellation behavior: provider handles auth.
  }
}

/** Help/version/parse errors never reach preAction; utility actions are skipped. */
export function installCredentialGate(program: Command): void {
  program.hook('preAction', async (_root, actionCommand) => {
    await runFirstRunDetector(actionCommand);
  });
}
