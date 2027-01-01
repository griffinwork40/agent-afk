import { Command } from 'commander';
import { env } from '../../config/env.js';
import { palette } from '../palette.js';
import ora from 'ora';
import { handleCommandError } from '../errors/index.js';
import { AgentSession } from '../../agent/session.js';
import { providerForModel } from '../../agent/providers/index.js';
import { statusPanel } from '../render.js';
import { getApiKeyForModel, getModel, getCodexApiKey } from '../shared-helpers.js';
import { resolveCliPermissionMode } from '../config.js';
import { describeCredentialSource } from '../auth-wizard.describe-source.js';
import { loadXaiApiKey, resolveAnthropicCredential } from '../../agent/auth/credential-resolver.js';

export function registerStatusCommand(program: Command): void {
  program
    .command('status')
    .description('Check agent connection status')
    .option('-f, --format <format>', 'Output format (text|json)', 'text')
    .action(async (options: { format: string }) => {
      const spinner = ora('Checking status...').start();

      try {
        const model = getModel();
        const provider = providerForModel(model as string);
        const apiKey = getApiKeyForModel(model as string);

        // Quick test: create and close a session using the resolved provider.
        // Both openai-compatible and anthropic-direct construct synchronously
        // — no real wire call happens before close().
        const isOpenAI = provider === 'openai-compatible';
        const isXai = provider === 'xai' || provider === 'xai-oauth';
        const session = new AgentSession({
          // Use the fastest model per provider for the check.
          // Note: isXai not branched here — session.close() fires immediately
          // and the model string is only used for provider routing, not a live
          // call, so haiku is a safe default for Anthropic and xAI alike.
          model: isOpenAI ? 'gpt-4o-mini' : 'haiku',
          ...(apiKey !== undefined ? { apiKey } : {}),
          ...(env.AFK_LOCAL_BASE_URL ? { baseUrl: env.AFK_LOCAL_BASE_URL } : {}),
          maxTurns: 1,
        });

        await session.close();

        spinner.succeed(`${provider} provider reachable`);

        // Effective new-install/default permission mode for the CLI surfaces
        // (afk chat / interactive). Read once; both output formats reflect it
        // instead of hardcoding bypass-on.
        const permissionMode = resolveCliPermissionMode();

        // Anthropic-only loader hoisted above the if/else so both text and JSON
        // paths share one resolve call; provenance is always a loader output (#4817).
        const anthropic = resolveAnthropicCredential();

        if (options.format === 'json') {
          const anthropicApiKey = anthropic?.token;
          const codexApiKey = getCodexApiKey();
          const xaiApiKey = loadXaiApiKey();

          const anthropicSource: string | null = anthropic?.source ?? null;

          const codexSource = codexApiKey
            ? env.OPENAI_API_KEY
              ? 'OPENAI_API_KEY'
              : 'CODEX_API_KEY'
            : null;

          const xaiSource: string | null = xaiApiKey ? 'XAI_API_KEY' : null;

          console.log(JSON.stringify({
            providers: {
              anthropic: {
                ok: !!anthropicApiKey,
                source: anthropicSource,
              },
              codex: {
                ok: !!codexApiKey,
                source: codexSource,
              },
              xai: {
                ok: !!xaiApiKey,
                source: xaiSource,
              },
            },
            model: String(model),
            permissionMode,
            bypass: permissionMode === 'bypassPermissions',
          }, null, 2));
        } else {
          const bypassRow = permissionMode === 'bypassPermissions'
            ? { label: 'Permissions', value: 'Unrestricted — path containment off (read/write anywhere)', kind: 'warn' as const }
            : { label: 'Permissions', value: `Contained — mode: ${permissionMode}`, kind: 'info' as const };
          console.log(palette.info(
            '\n' +
              statusPanel('Agent AFK · Status', [
                { label: 'Provider', value: provider, kind: 'info' },
                {
                  label: 'Auth',
                  value: isOpenAI
                    ? apiKey
                      ? 'Found (OPENAI_API_KEY / CODEX_API_KEY)'
                      : 'Reading ~/.codex/auth.json (run `afk provider auth diagnose`)'
                    : isXai
                      ? apiKey
                        ? 'Found (XAI_API_KEY)'
                        : 'No XAI_API_KEY set'
                      : apiKey
                        ? `Found (${describeCredentialSource(anthropic?.source ?? null)})`
                        : env.AFK_LOCAL_BASE_URL
                          ? 'Local server (AFK_LOCAL_BASE_URL); no Anthropic credential is sent'
                          : 'Falling back to Claude OAuth',
                  kind: apiKey || (!isOpenAI && !isXai && env.AFK_LOCAL_BASE_URL) ? 'ok' : 'warn',
                },
                { label: 'Model', value: String(model), kind: 'info' },
                bypassRow,
              ]) +
              '\n'),
          );
        }
      } catch (error) {
        spinner.fail('Connection failed');
        handleCommandError(error);
      }
    });
}
