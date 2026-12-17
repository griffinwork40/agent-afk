/**
 * AFK home / state-tier path overrides. A contiguous slice of `ENV_REGISTRY`.
 *
 * Extracted from `env.ts` to keep that file within its file-size baseline,
 * following the `env.browser.ts` / `env.display.ts` precedent (#2206). `env.ts`
 * spreads this tuple into `ENV_REGISTRY` at the same position the entries used
 * to occupy, so registry order, the derived `EnvObject` / `EnvVarName` types,
 * and the rendered `docs/env-registry.*` are all unchanged.
 *
 * Contract: this file declares data only. It must never read `process.env`
 * (the single read-point stays `env.ts`, enforced by `pnpm audit:env:check`),
 * and it imports `EnvVarMeta` as a type only so there is no runtime cycle.
 *
 * @module config/env.paths
 */

import type { EnvVarMeta } from './env.js';

export const PATHS_ENV_REGISTRY = [
  {
    name: 'CODEX_HOME',
    description: 'Codex configuration, plugin, and skill directory used for imports. Defaults to ~/.codex.',
    type: 'string',
    required: false,
    category: 'paths',
  },
  {
    name: 'HERMES_HOME',
    description: 'Hermes configuration and skill directory used for imports. Defaults to ~/.hermes.',
    type: 'string',
    required: false,
    category: 'paths',
  },
  {
    name: 'AFK_HOME',
    description: 'Override the AFK home directory. Default: ~/.afk/.',
    type: 'string',
    required: false,
    default: '~/.afk',
    example: '/opt/afk',
    category: 'paths',
  },
  {
    name: 'AFK_STATE_DIR',
    description: 'Override the entire AFK state tier (sessions/, todos/, transcripts/, memory/, daemon/, etc.), not just one subdirectory. Must be an absolute path (not /). Default: $AFK_HOME/state/.',
    type: 'string',
    required: false,
    category: 'paths',
  },
  {
    name: 'AFK_FRAMEWORK_DIR',
    description: 'Override the AFK agent-framework directory used for telemetry and briefs. Default: $AFK_HOME/agent-framework/.',
    type: 'string',
    required: false,
    category: 'paths',
  },
  {
    name: 'AFK_NATIVE_CACHE_DIR',
    description: 'Override the directory holding cached copies of native addons (better-sqlite3) and the per-process binding markers used by `afk update` on native Windows. Must be an absolute path (not /). Default: $AFK_HOME/native/. Every AFK process that should be recognised by the update guard must see the same value.',
    type: 'string',
    required: false,
    category: 'paths',
  },
  {
    name: 'AFK_COMPANION_PRIMER',
    description: 'Opt-in: absolute path to a single companion-primer file. When set, its content is bounded (capped, fenced as <companion-primer>) and appended to the system prompt at session start for top-level sessions (chat/REPL/telegram/daemon), as lower-authority "reflections, not facts" context. Unset (default) = no-op. Only the one named file is ever read — never a directory or repo walk.',
    type: 'string',
    required: false,
    example: '/Users/me/Projects/afk-companion/PRIMER.md',
    category: 'paths',
  },
  // ── OS / process path conventions ─────────────────────────────────────────
  {
    name: 'HOME',
    description: 'Standard Unix home directory. Used as the fallback when AFK_HOME is unset.',
    type: 'string',
    required: false,
    category: 'process',
  },
  {
    name: 'PATH',
    description: 'System PATH. Read for executable resolution (git, gh, etc.) in tool handlers.',
    type: 'string',
    required: false,
    category: 'process',
  },
  {
    name: 'APPDATA',
    description: 'Windows %APPDATA% (Roaming). Used for VS Code/Cursor settings discovery and credential denylist paths.',
    type: 'string',
    required: false,
    category: 'process',
  },
  {
    name: 'LOCALAPPDATA',
    description: 'Windows %LOCALAPPDATA%. Used for browser credential denylist paths (Chrome, Firefox, Edge, etc.).',
    type: 'string',
    required: false,
    category: 'process',
  },
  {
    name: '__CFBundleIdentifier',
    description:
      'macOS-only, set by the OS: bundle id of the app that launched this process (e.g. the terminal). ' +
      'Read by the real-Chrome probe to name the app that needs Files & Folders access to Google Chrome ' +
      'on macOS 27+. A hint only — under tmux it reflects the app that started the tmux server.',
    type: 'string',
    required: false,
    example: 'com.apple.Terminal',
    category: 'process',
  },
  {
    name: 'USERPROFILE',
    description: 'Windows %USERPROFILE%. Used for credential denylist paths (.ssh, .aws, .gnupg) on win32.',
    type: 'string',
    required: false,
    category: 'process',
  },
  {
    name: 'USER',
    description: 'Unix login name of the current user. Used as a default approver identity in improve/approve.',
    type: 'string',
    required: false,
    category: 'process',
  },
  {
    name: 'USERNAME',
    description: 'Windows login name of the current user. Fallback after USER when identifying the approver.',
    type: 'string',
    required: false,
    category: 'process',
  },
  {
    name: 'SystemRoot',
    description: 'Windows system root directory (typically C:\\Windows). Used to identify WSL bash.exe shim paths in resolve-shell.ts.',
    type: 'string',
    required: false,
    category: 'process',
  },
  {
    name: 'MSYSTEM',
    description: 'Set by Git Bash environments (e.g. MINGW64). Signals that bash.exe is already on PATH in resolve-shell.ts.',
    type: 'string',
    required: false,
    category: 'process',
  },
  {
    name: 'CHROME_CONFIG_HOME',
    description:
      'Linux only. When set, Chrome stores its profile under $CHROME_CONFIG_HOME/<channel-dir> instead of ' +
      '$XDG_CONFIG_HOME/<channel-dir>. Mirrors the override that chrome-devtools-mcp/Puppeteer apply when ' +
      'locating DevToolsActivePort so the real-Chrome probe checks the same path.',
    type: 'string',
    required: false,
    category: 'process',
  },
  {
    name: 'XDG_CONFIG_HOME',
    description:
      'Linux XDG base-dir spec override for per-user config files. When set (and CHROME_CONFIG_HOME is not), ' +
      'Chrome stores its profile under $XDG_CONFIG_HOME/<channel-dir>. Mirrors the override that ' +
      'chrome-devtools-mcp/Puppeteer apply when locating DevToolsActivePort.',
    type: 'string',
    required: false,
    category: 'process',
  },
] as const satisfies readonly EnvVarMeta[];
