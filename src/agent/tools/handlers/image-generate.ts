/**
 * Handler for the `image_generate` tool.
 *
 * Calls the OpenAI Images API to generate images from text prompts.
 * Returns the generated image as a file on disk plus JSON metadata in the
 * tool result. The base64 image is NOT injected into ToolResult.image by
 * default to avoid a context-window bomb (~333K-484K tokens per 1024x1024
 * PNG). The model can read the saved file via read_file if it needs to
 * inspect the image in a follow-up turn.
 *
 * Auth resolution (highest wins):
 *   1. `AFK_IMAGE_API_KEY` env var (dedicated billing separation)
 *   2. `resolveOpenAIAuth()` from the openai-compatible provider, which
 *      covers OPENAI_API_KEY, CODEX_API_KEY, ~/.codex/auth.json (API-key
 *      mode), and ChatGPT-subscription OAuth (the last-resort tier). ChatGPT OAuth tokens route through the ChatGPT backend
 *      Responses API (see image-generate.chatgpt.ts) instead of the standard
 *      Images API, which rejects the OAuth token's limited scopes.
 *
 * Safety layers:
 * - Registered in the effect ledger as ALWAYS_EXTERNAL (classifier.ts).
 * - riskClass: 'caution' + concurrencySafe: false in the schema.
 * - Per-session generation cap via AFK_IMAGE_SESSION_LIMIT (default 10).
 * - Daemon/cron sessions blocked unless AFK_IMAGE_ALLOW_DAEMON=1.
 *
 * @module agent/tools/handlers/image-generate
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { env } from '../../../config/env.js';
import { resolveOpenAIAuth } from '../../providers/openai-compatible/auth.js';
import { generateImageViaChatGpt } from './image-generate.chatgpt.js';
import type { ToolHandler, ToolHandlerContext } from '../types.js';
import type { ToolResult } from '../../providers/shared/tool-result.js';
import { makeSessionCounter } from './_image-operation.js';
import { h1ModelFetch } from '../../providers/shared/h1-fetch.js';
import { resolveGenSavePath, callImagesApi } from './image-generate.api.js';
import { IMAGE_MAX_DIMENSION } from './_image-limits.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

// Pixel ceiling sourced from _image-limits.ts so it stays in sync with every
// other image-handling path (browser-screenshot, view-image, etc.).
const MAX_IMAGE_DIMENSION = IMAGE_MAX_DIMENSION;

// Base64 byte cap for inline tool-result images (inspect:true): 2 MiB of
// base64 ≈ 1.5 MiB binary, well within Anthropic's 5 MiB sidecar limit.
// Intentionally smaller than IMAGE_MAX_BYTES (5 MiB house cap) — the
// tool-result rides in the conversation context window.
const MAX_BASE64_BYTES = 2 * 1024 * 1024; // 2 MiB — see IMAGE_MAX_BYTES note above

/** Models available on the OpenAI Images API (Sept 2026). */
const VALID_MODELS = new Set([
  'gpt-image-1',
  'gpt-image-1-mini',
  'gpt-image-1.5',
  'gpt-image-2',
]);

const DEFAULT_MODEL = 'gpt-image-1';

const VALID_SIZES = new Set([
  '1024x1024',
  '1024x1536',
  '1536x1024',
  'auto',
]);

const VALID_QUALITIES = new Set(['low', 'medium', 'high', 'auto']);

const VALID_FORMATS = new Set(['png', 'webp', 'jpeg']);

const DEFAULT_SESSION_LIMIT = 10;

// ---------------------------------------------------------------------------
// Per-session generation counter (module-scope, keyed by session id)
// ---------------------------------------------------------------------------

const generateCounter = makeSessionCounter();

// ---------------------------------------------------------------------------
// Input parsing
// ---------------------------------------------------------------------------

interface ParsedInput {
  prompt: string;
  model: string;
  size: string;
  quality: string;
  output_format: string;
  output_path?: string;
  inspect: boolean;
}

function parseInput(
  input: unknown,
): ParsedInput | { error: string } {
  if (!input || typeof input !== 'object') {
    return { error: 'Invalid input: expected an object with at least a "prompt" field.' };
  }

  const obj = input as Record<string, unknown>;
  const prompt = obj['prompt'];
  if (typeof prompt !== 'string' || prompt.trim().length === 0) {
    return { error: 'Invalid input: "prompt" must be a non-empty string.' };
  }

  const model = typeof obj['model'] === 'string' ? obj['model'] : DEFAULT_MODEL;
  if (!VALID_MODELS.has(model)) {
    return {
      error: `Invalid model "${model}". Valid models: ${[...VALID_MODELS].join(', ')}.`,
    };
  }

  const size = typeof obj['size'] === 'string' ? obj['size'] : '1024x1024';
  if (!VALID_SIZES.has(size)) {
    return {
      error: `Invalid size "${size}". Valid sizes: ${[...VALID_SIZES].join(', ')}.`,
    };
  }

  const quality = typeof obj['quality'] === 'string' ? obj['quality'] : 'auto';
  if (!VALID_QUALITIES.has(quality)) {
    return {
      error: `Invalid quality "${quality}". Valid values: ${[...VALID_QUALITIES].join(', ')}.`,
    };
  }

  const output_format =
    typeof obj['output_format'] === 'string' ? obj['output_format'] : 'png';
  if (!VALID_FORMATS.has(output_format)) {
    return {
      error: `Invalid output_format "${output_format}". Valid values: ${[...VALID_FORMATS].join(', ')}.`,
    };
  }

  const output_path =
    typeof obj['output_path'] === 'string' ? obj['output_path'] : undefined;

  const inspect = obj['inspect'] === true;

  return { prompt, model, size, quality, output_format, output_path, inspect };
}

// ---------------------------------------------------------------------------
// Dimension reading (header-only, no external deps)
// ---------------------------------------------------------------------------

// Extracted to a sibling file so view-image.ts can import it without pulling
// in this handler's auth, API, and session concerns. Imported here for the
// dimension guard below; re-exported so all existing importers keep working.
import { readImageDimensions } from './_image-dimensions.js';
import { errorMessage } from '../../../utils/errors.js';
export { readImageDimensions };

// ---------------------------------------------------------------------------
// Auth resolution helper
// ---------------------------------------------------------------------------

interface ResolvedAuth {
  apiKey: string;
  authSource: string;
  extraHeaders: Record<string, string> | undefined;
}

/**
 * Resolve OpenAI auth for image operations.
 *
 * Invariant: AFK_IMAGE_API_KEY takes highest precedence; the full
 * openai-compatible auth chain (OPENAI_API_KEY, CODEX_API_KEY,
 * ~/.codex/auth.json API-key mode, ChatGPT-subscription OAuth) is the
 * fallback. Returns `{ errorResult }` on any terminal auth failure so the
 * caller can return it directly without branching on individual error cases.
 */
function resolveImageAuth(): { auth: ResolvedAuth } | { errorResult: ToolResult } {
  const dedicatedKey = env.AFK_IMAGE_API_KEY;
  if (dedicatedKey) {
    return {
      auth: { apiKey: dedicatedKey, authSource: 'AFK_IMAGE_API_KEY', extraHeaders: undefined },
    };
  }

  const resolved = resolveOpenAIAuth(undefined);
  if (resolved.apiKey) {
    let extraHeaders: Record<string, string> | undefined;
    // ChatGPT OAuth tokens need the account id header for billing.
    if (resolved.source === 'chatgpt-oauth' && resolved.accountId) {
      extraHeaders = { 'chatgpt-account-id': resolved.accountId };
    }
    return { auth: { apiKey: resolved.apiKey, authSource: resolved.source, extraHeaders } };
  }

  if (resolved.source === 'chatgpt-oauth-expired') {
    return {
      errorResult: {
        content:
          'ChatGPT subscription token from ~/.codex/auth.json is expired. ' +
          'Re-run `codex` to refresh the token, then retry. ' +
          '(AFK reads the token but does not refresh it.)',
        isError: true,
      },
    };
  }

  return {
    errorResult: {
      content:
        'image_generate requires OpenAI auth. Options (checked in order):\n' +
        '  1. AFK_IMAGE_API_KEY in ~/.afk/config/afk.env (dedicated image billing)\n' +
        '  2. OPENAI_API_KEY env var\n' +
        '  3. `codex login --api-key` (writes ~/.codex/auth.json)\n' +
        '  4. ChatGPT subscription OAuth (run `codex login`)\n\n' +
        'No usable auth was found from any source.',
      isError: true,
    },
  };
}

// ---------------------------------------------------------------------------
// Result-building helper
// ---------------------------------------------------------------------------

/**
 * Build the final ToolResult after a successful generation and disk save.
 *
 * Invariant: when `inspect` is true, two guards gate the inline image
 * attachment -- a base64 byte cap (MAX_BASE64_BYTES) and a pixel dimension
 * cap (MAX_IMAGE_DIMENSION). Either guard sets `imageOmitted` on the metadata
 * and returns content-only, matching the behaviour of browser-screenshot.ts.
 */
function buildGenerateResult(opts: {
  savePath: string;
  parsedModel: string;
  parsedSize: string;
  parsedQuality: string;
  parsedFormat: string;
  parsedInspect: boolean;
  imageBuffer: Buffer;
  imageData: string;
  revisedPrompt: string | null;
  authSource: string | undefined;
  sessionCount: number;
  limit: number;
}): ToolResult {
  const {
    savePath,
    parsedModel,
    parsedSize,
    parsedQuality,
    parsedFormat,
    parsedInspect,
    imageBuffer,
    imageData,
    revisedPrompt,
    authSource,
    sessionCount,
    limit,
  } = opts;

  const meta: Record<string, unknown> = {
    path: savePath,
    model: parsedModel,
    size: parsedSize,
    quality: parsedQuality,
    format: parsedFormat,
    bytes: imageBuffer.length,
    revised_prompt: revisedPrompt ?? null,
    auth_source: authSource,
    session_images_used: sessionCount,
    session_images_limit: limit,
  };

  if (!parsedInspect) {
    return { content: JSON.stringify(meta, null, 2) };
  }

  const formatToMediaType: Record<string, 'image/png' | 'image/jpeg' | 'image/webp'> = {
    png: 'image/png',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
  };
  const mediaType = formatToMediaType[parsedFormat] ?? 'image/png';

  // Byte cap guard -- 2 MiB base64 to bound worst-case context consumption.
  if (imageData.length > MAX_BASE64_BYTES) {
    meta['imageOmitted'] =
      `inspect:true requested but base64 payload (${imageData.length} bytes) exceeds the ` +
      `${MAX_BASE64_BYTES}-byte cap; image saved to disk only. Use a smaller size or lower quality.`;
    return { content: JSON.stringify(meta, null, 2) };
  }

  // Dimension guard -- mirrors browser-screenshot.ts MAX_IMAGE_DIMENSION check.
  const dims = readImageDimensions(imageBuffer, parsedFormat);
  if (dims !== null && (dims.width > MAX_IMAGE_DIMENSION || dims.height > MAX_IMAGE_DIMENSION)) {
    meta['imageOmitted'] =
      `inspect:true requested but image dimensions ${dims.width}x${dims.height}px exceed ` +
      `the ${MAX_IMAGE_DIMENSION}px model-vision limit; image saved to disk only.`;
    return { content: JSON.stringify(meta, null, 2) };
  }

  return {
    content: JSON.stringify(meta, null, 2),
    image: { mediaType, data: imageData },
  };
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

export function createImageGenerateHandler(
  fetchFn: typeof globalThis.fetch = h1ModelFetch,
): ToolHandler {
  return async (
    input: unknown,
    signal: AbortSignal,
    context?: ToolHandlerContext,
  ): Promise<ToolResult> => {
    // 1. Resolve auth -- prefer dedicated AFK_IMAGE_API_KEY, then fall through
    //    to the full openai-compatible auth chain (OPENAI_API_KEY, CODEX_API_KEY,
    //    ~/.codex/auth.json API-key mode, and ChatGPT-subscription OAuth).
    const authResult = resolveImageAuth();
    if ('errorResult' in authResult) return authResult.errorResult;
    const { apiKey, authSource, extraHeaders } = authResult.auth;

    // 2. Daemon gate -- AFK_DAEMON_TASK_ID is set when running inside a
    //    daemon/cron scheduled task (see src/config/env.ts).
    const allowDaemon = env.AFK_IMAGE_ALLOW_DAEMON;
    const isDaemon = Boolean(env.AFK_DAEMON_TASK_ID);
    if (isDaemon && allowDaemon !== '1') {
      return {
        content:
          'image_generate is blocked in daemon/cron sessions to prevent unattended API spend. ' +
          'Set AFK_IMAGE_ALLOW_DAEMON=1 to allow autonomous image generation.',
        isError: true,
      };
    }

    // 3. Per-session rate limit.
    // F-3: Fail closed when sessionId is absent -- no shared 'unknown' bucket.
    const sessionId = context?.sessionId;
    if (!sessionId) {
      return {
        content: 'image_generate requires a session context (sessionId missing)',
        isError: true,
      };
    }
    const limitStr = env.AFK_IMAGE_SESSION_LIMIT;
    // F-2: Guard against NaN from non-numeric AFK_IMAGE_SESSION_LIMIT values.
    const parsedLimit = limitStr ? parseInt(limitStr, 10) : NaN;
    const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : DEFAULT_SESSION_LIMIT;

    // 4. Optimistically increment before the API call to close the TOCTOU race
    //    (F-4); decrement on any failure path so the counter stays accurate.
    generateCounter.increment(sessionId);
    if (generateCounter.get(sessionId) > limit) {
      generateCounter.decrement(sessionId);
      return {
        content:
          `Image generation limit reached (${limit} per session). ` +
          `Set AFK_IMAGE_SESSION_LIMIT to increase the cap, ` +
          `or start a new session.`,
        isError: true,
      };
    }

    // 5. Parse input.
    const parsed = parseInput(input);
    if ('error' in parsed) {
      generateCounter.decrement(sessionId);
      return { content: parsed.error, isError: true };
    }

    // 6. Generate image -- route through ChatGPT subscription backend when
    //    auth is chatgpt-oauth (the standard Images API rejects the token),
    //    otherwise use the public OpenAI Images API.
    let imageData: string;
    let revisedPrompt: string | null;

    if (authSource === 'chatgpt-oauth' && extraHeaders?.['chatgpt-account-id']) {
      const chatgptResult = await generateImageViaChatGpt({
        prompt: parsed.prompt,
        size: parsed.size,
        quality: parsed.quality,
        output_format: parsed.output_format,
        apiKey,
        accountId: extraHeaders['chatgpt-account-id'],
        signal,
        fetchFn,
      });
      if ('error' in chatgptResult) {
        generateCounter.decrement(sessionId);
        return { content: chatgptResult.error, isError: true };
      }
      imageData = chatgptResult.b64_json;
      revisedPrompt = chatgptResult.revised_prompt;
    } else {
      const result = await callImagesApi(fetchFn, apiKey, parsed, extraHeaders, signal);
      if ('error' in result) {
        generateCounter.decrement(sessionId);
        return { content: result.error, isError: true };
      }
      imageData = result.b64_json;
      revisedPrompt = result.revised_prompt;
    }

    // 7. Save to disk.
    const imageId = crypto.randomUUID().slice(0, 8);
    const ext = parsed.output_format;
    const cwd = context?.resolveBase ?? process.cwd();
    const savePathResult = await resolveGenSavePath(parsed.output_path, context, cwd, imageId, ext);
    if ('error' in savePathResult) {
      generateCounter.decrement(sessionId);
      return { content: savePathResult.error, isError: true };
    }
    const { savePath } = savePathResult;

    const imageBuffer = Buffer.from(imageData, 'base64');
    try {
      await fs.mkdir(path.dirname(savePath), { recursive: true });
      await fs.writeFile(savePath, imageBuffer);
    } catch (err: unknown) {
      generateCounter.decrement(sessionId);
      return {
        content: `Image generated successfully but failed to save to disk: ${errorMessage(err)}`,
        isError: true,
      };
    }

    // 8. Build and return result (metadata + optional inline image attachment).
    //    Session counter was incremented optimistically before the API call (F-4).
    return buildGenerateResult({
      savePath,
      parsedModel: parsed.model,
      parsedSize: parsed.size,
      parsedQuality: parsed.quality,
      parsedFormat: parsed.output_format,
      parsedInspect: parsed.inspect,
      imageBuffer,
      imageData,
      revisedPrompt,
      authSource,
      sessionCount: generateCounter.get(sessionId),
      limit,
    });
  };
}

export const imageGenerateHandler = createImageGenerateHandler();
