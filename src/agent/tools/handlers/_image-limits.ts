/**
 * Shared image size limits used across every code path that ingests or emits
 * images: tool handlers, MCP client, subagent attachments, browser witness,
 * Telegram handlers, and the CLI clipboard reader.
 *
 * Defining each limit here, once, prevents the class of bug in PR #5761 where
 * a new ingestion path was added without any byte cap.
 *
 * @module agent/tools/handlers/_image-limits
 */

/**
 * Anthropic's per-side pixel ceiling for requests with ≤20 image blocks.
 * Inclusive: exactly 8 000 px is accepted; one pixel more is a guaranteed
 * HTTP 400. Mirrors `MAX_DIMENSION_SINGLE_IMAGE` in `_many-image-guard.ts`.
 */
export const IMAGE_MAX_DIMENSION = 8000;

/**
 * House byte cap for a single image forwarded to the model (raw / decoded
 * bytes, NOT base64 characters). Set to 5 MiB — the sidecar size limit used
 * by the browser witness — so that every ingestion path enforces the same
 * ceiling before the Anthropic request-build guard runs.
 *
 * Paths that deliberately use a smaller cap for the tool-result inline image
 * (view-image, image-generate, desktop-screenshot — 2 MiB base64) must
 * document the reason next to their local constant.
 */
export const IMAGE_MAX_BYTES = 5 * 1024 * 1024; // 5 MiB

/**
 * Anthropic's hard per-image request cap, measured on the BASE64 STRING
 * LENGTH (the API error reads "image exceeds 10 MB maximum: 15792748 bytes >
 * 10485760 bytes" — about 7.86 MiB of raw bytes). Inclusive: exactly
 * 10 485 760 chars is accepted; one char more is a guaranteed HTTP 400.
 * Independent of media type and of pixel dimensions.
 *
 * Mirrors `MAX_IMAGE_BASE64_CHARS` in `_many-image-guard.ts`, which is kept
 * in that file so the guard's self-contained contract doc remains accurate;
 * both constants must stay equal.
 */
export const IMAGE_MAX_BASE64_CHARS = 10 * 1024 * 1024;
