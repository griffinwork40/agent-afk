/**
 * Handlers for the `config_get` / `config_set` built-in tools — the agent's
 * sanctioned path to read and edit its OWN config (`~/.afk/config/afk.env` and
 * `~/.afk/config/afk.config.json`).
 *
 * Both delegate to the validated mutation engine (`src/config/mutate.ts`). The
 * engine enforces the sensitivity tiers; these handlers NEVER opt past the
 * `allowSecret` / `allowHumanOnly` gates, so:
 *   - secret env vars (API keys, tokens) and human-tier config keys
 *     (systemPrompt, hooks, …) are REFUSED — the engine throws an error whose
 *     message tells the agent a human must run the `afk config` CLI;
 *   - the agent may freely read (masked) and set non-secret behavioural knobs.
 *
 * Invariant: the engine writes only the two canonical config files via
 * `src/paths.ts` and never goes through `write_file`/`edit_file`, so the S4
 * write-denylist on `~/.afk/config` stays intact for every other path.
 *
 * Effects take place on the NEXT session/daemon restart — config is cached at
 * process start. Every successful `config_set` result says so.
 *
 * @module agent/tools/handlers/config-ops
 */

import type { ToolHandler, ToolResult } from '../types.js';
import { errorMessage } from '../../../utils/errors.js';
import {
  setEnvVar,
  unsetEnvVar,
  getEnvVar,
  listEnv,
  setConfigValue,
  unsetConfigValue,
  getConfigValue,
  listConfig,
  RESTART_NOTE,
} from '../../../config/mutate.js';
import { loadHosts } from '../../../remote/hosts.js';

type Target = 'env' | 'config' | 'hosts';

function asRecord(input: unknown): Record<string, unknown> | undefined {
  return input !== null && typeof input === 'object' && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : undefined;
}

function parseTarget(raw: unknown): Target | undefined {
  return raw === 'env' || raw === 'config' || raw === 'hosts' ? raw : undefined;
}

function errResult(message: string): ToolResult {
  return { content: message, isError: true };
}

/** Read config/env (read-class). Secrets are always masked. */
export const configGetHandler: ToolHandler = async (input) => {
  const obj = asRecord(input);
  if (!obj) return errResult('config_get: expected an object input');
  const target = parseTarget(obj['target']);
  if (!target) return errResult("config_get: `target` must be 'env', 'config', or 'hosts'");
  const key = typeof obj['key'] === 'string' ? (obj['key'] as string) : undefined;
  const all = obj['all'] === true;

  try {
    if (target === 'hosts') {
      // Expose registered host names and whether a cwd is configured.
      // Deliberately omits `ssh`, `afkPath`, `unlockKeychain`, and
      // `permissionMode` — those carry user@host addresses and credentials
      // the agent does not need to see in order to dispatch remote_agent.
      // `key` and `all` are ignored for this target.
      const hosts = await loadHosts();
      const summary = Object.values(hosts).map((h) => ({
        name: h.name,
        hasCwd: h.cwd !== undefined,
      }));
      return { content: JSON.stringify(summary, null, 2) };
    }
    if (target === 'env') {
      if (key) {
        const v = getEnvVar(key);
        return { content: JSON.stringify(v, null, 2) };
      }
      return { content: JSON.stringify(listEnv({ all }), null, 2) };
    }
    // target === 'config'
    if (key) {
      // Contract: hook commands must use the safe inventory even if persisted
      // in the primary config. Other arbitrary stored dotted paths remain readable.
      if (key === 'hooks' || key.startsWith('hooks.')) {
        return errResult(`config_get: hooks are not readable via config_get (key ${JSON.stringify(key)}). Hooks may be defined in settings.json or afk.config.json (user-global or project-local); use get_runtime_state with view 'hooks' for a safe inventory.`);
      }
      const v = getConfigValue(key);
      if (v.class === 'unknown' && v.value === undefined) {
        return errResult(`config_get: unknown config key ${JSON.stringify(key)}. Omit key to list configuration or check the documented afk.config.json keys.`);
      }
      return { content: JSON.stringify(v, null, 2) };
    }
    // Contract: the whole-config listing must honour the same "never echoed"
    // rule — afk.config.json is a hook source (hooks/config-loader.ts), so its
    // raw `hooks` block (commands, possibly with embedded secrets) is stripped
    // here. listConfig() itself stays raw because the human CLI needs it.
    const { hooks: _omittedHooks, ...safeConfig } = listConfig();
    return { content: JSON.stringify(safeConfig, null, 2) };
  } catch (err) {
    return errResult(`config_get: ${errorMessage(err)}`);
  }
};

/** Write config/env (write-class). Refuses secrets and human-tier keys. */
export const configSetHandler: ToolHandler = async (input) => {
  const obj = asRecord(input);
  if (!obj) return errResult('config_set: expected an object input');
  const target = parseTarget(obj['target']);
  if (!target) return errResult("config_set: `target` must be 'env' or 'config'");
  if (target === 'hosts') return errResult("config_set: 'hosts' is read-only. Edit ~/.afk/config/hosts.json directly to add or remove remote hosts.");
  const key = typeof obj['key'] === 'string' ? (obj['key'] as string) : undefined;
  if (!key) return errResult('config_set: `key` is required');
  const action = obj['action'] === 'unset' ? 'unset' : 'set';
  const value = obj['value'];

  try {
    if (action === 'unset') {
      if (target === 'env') {
        const r = unsetEnvVar(key); // no allowSecret → secrets refused
        return {
          content: r.removed
            ? `Removed ${r.key} from afk.env (${r.persistedTo}). ${RESTART_NOTE}.`
            : `${r.key} was not set in afk.env; nothing to remove.`,
        };
      }
      const r = unsetConfigValue(key); // no allowHumanOnly → human keys refused
      return {
        content: r.removed
          ? `Removed ${r.path} from afk.config.json (${r.persistedTo}). ${RESTART_NOTE}.`
          : `${r.path} was not set in afk.config.json; nothing to remove.`,
      };
    }

    // action === 'set'
    if (value === undefined || value === null) {
      return errResult(`config_set: \`value\` is required to set ${key}`);
    }

    if (target === 'env') {
      if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
        return errResult('config_set: env values must be a string, number, or boolean');
      }
      const r = setEnvVar(key, String(value)); // no allowSecret → secrets refused
      return {
        content: `Set ${r.key} = ${r.display} in afk.env (${r.persistedTo}). ${RESTART_NOTE}.`,
      };
    }

    // target === 'config'
    const r = setConfigValue(key, value); // no allowHumanOnly → human keys refused
    return {
      content: `Set ${r.path} = ${JSON.stringify(r.value)} in afk.config.json (${r.persistedTo}). ${RESTART_NOTE}.`,
    };
  } catch (err) {
    // Engine errors (SecretWriteRefused, HumanOnlyKeyRefused, UnknownKeyError,
    // ConfigValidationError, MalformedConfigError) carry agent-actionable
    // guidance in their message — surface it verbatim.
    return errResult(`config_set: ${errorMessage(err)}`);
  }
};
