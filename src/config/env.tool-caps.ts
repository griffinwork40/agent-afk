/**
 * Tool publish / generation cap env vars. A contiguous slice of `ENV_REGISTRY`.
 *
 * Extracted from `env.misc.ts` to keep that file within the 350-code-line ceiling.
 * `env.ts` spreads this tuple into `ENV_REGISTRY` at the appropriate position.
 *
 * Contract: this file declares data only. It must never read `process.env`
 * (the single read-point stays `env.ts`, enforced by `pnpm audit:env:check`),
 * and it imports `EnvVarMeta` as a type only so there is no runtime cycle.
 *
 * @module config/env.tool-caps
 */

import type { EnvVarMeta } from './env.js';

export const TOOL_CAPS_ENV_REGISTRY = [
  // ── Tool publish / generation caps ───────────────────────────────────────
  {
    name: 'AFK_ARTIFACT_SESSION_LIMIT',
    description: 'Maximum number of artifacts the artifact_publish tool may register per session. Prevents unbounded storage growth in autonomous loops. Default: 50.',
    type: 'string',
    required: false,
    category: 'misc',
  },
  {
    name: 'AFK_IMAGE_SESSION_LIMIT',
    description: 'Maximum number of images the image_generate tool may produce per session. Prevents runaway spend in autonomous loops. Default: 10.',
    type: 'string',
    required: false,
    category: 'misc',
  },
  {
    name: 'AFK_IMAGE_ALLOW_DAEMON',
    description: 'Set to "1" to allow image_generate in daemon/cron sessions. Blocked by default to prevent unattended API spend.',
    type: 'string',
    required: false,
    category: 'misc',
  },
  {
    name: 'AFK_INLINE_IMAGES',
    description:
      'Controls inline terminal image rendering after image_generate, image_edit, and ' +
      'browser_screenshot tool calls. When set to "0" or "false", rendering is disabled and ' +
      'only the file path is logged (the existing behaviour). When unset (default), the hook ' +
      'auto-detects terminal support: Kitty graphics protocol for kitty/ghostty/wezterm, ' +
      'iTerm2 inline images protocol for iTerm2, and plain path logging as a fallback. ' +
      'Set to "0" to suppress all inline rendering.',
    type: 'string',
    required: false,
    default: '',
    example: '0',
    category: 'misc',
  },
] as const satisfies readonly EnvVarMeta[];
