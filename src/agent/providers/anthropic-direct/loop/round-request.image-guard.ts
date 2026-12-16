/**
 * Request-build image size-ceiling step for `openRound`.
 *
 * Runs {@link enforceImageLimits} over the round's history, and when it
 * replaced any image (pixel ceiling or base64 byte cap): records a
 * `many_image_degraded` trace phase with the ceiling and count that actually
 * applied, asks the journal to re-append from the earliest mutated message (the
 * replacement was made IN PLACE, which the by-reference journal diff cannot
 * see), and returns ONE operator-facing `notice` event for the caller to yield.
 * Never throws.
 *
 * @module agent/providers/anthropic-direct/loop/round-request.image-guard
 */

import type { ProviderEvent } from '../../../provider.js';
import type { RunTurnInput } from '../types.js';
import { emitSessionPhase } from '../../../trace/emit.js';
import { enforceImageLimits, MANY_IMAGE_THRESHOLD, MAX_IMAGE_BASE64_CHARS, type ImageLimitReport } from './_many-image-guard.js';

type NoticeEvent = Extract<ProviderEvent, { type: 'notice' }>;

const BYTE_CAP_MB = MAX_IMAGE_BASE64_CHARS / (1024 * 1024);

/** Operator-facing summary of one round's image repairs (pixel and/or byte omissions). */
export function imageOmittedNoticeText(report: ImageLimitReport): string {
  const n = report.omitted.length;
  const byteCount = report.omitted.filter((o) => o.reason === 'byte').length;
  const pixelCount = n - byteCount;
  const clauses: string[] = [];
  if (pixelCount > 0) {
    const limit = report.manyImage
      ? `the ${report.maxDimension}px per-side limit for requests with more than ${MANY_IMAGE_THRESHOLD} images`
      : `the ${report.maxDimension}px per-side image limit`;
    const sizes = report.omitted
      .filter((o) => o.reason === 'pixel')
      .map((o) => `${o.width}x${o.height}`)
      .join(', ');
    clauses.push(`${pixelCount} image${pixelCount === 1 ? '' : 's'} (${sizes}) exceeded ${limit}`);
  }
  if (byteCount > 0) {
    clauses.push(`${byteCount} image${byteCount === 1 ? ' was' : 's were'} over the ${BYTE_CAP_MB} MB base64 per-image limit`);
  }
  const was = n === 1 ? 'was' : 'were';
  return `${clauses.join('; ')} and ${was} replaced with a text note so the request would not fail. ` +
    'Ask for a viewport-size or single-element screenshot, or a cropped or smaller image, to show it to the model.';
}

/**
 * Enforce the per-image size ceilings on `input.messages` (in place) and
 * return the notice to yield, or null when nothing changed. Must run BEFORE
 * the round's `journalSync.sync`.
 */
export function applyImageLimitGuard(
  input: Pick<RunTurnInput, 'messages' | 'traceWriter' | 'journalSync' | 'model' | 'ctx'>,
): NoticeEvent | null {
  let report: ImageLimitReport;
  try {
    report = enforceImageLimits(input.messages);
  } catch {
    // Contract: the guard must never fail a request.
    return null;
  }
  if (report.omitted.length === 0 || report.earliestMessageIndex === null) return null;

  input.journalSync?.invalidateFrom(report.earliestMessageIndex);
  void emitSessionPhase(input.traceWriter, {
    phase: 'many_image_degraded',
    resolvedModel: input.model,
    metadata: {
      degradedCount: report.omitted.length,
      imageCount: report.imageCount,
      threshold: MANY_IMAGE_THRESHOLD,
      maxDimension: report.maxDimension,
      manyImage: report.manyImage,
    },
  });
  return {
    type: 'notice',
    text: imageOmittedNoticeText(report),
    kind: 'image-omitted',
    sessionId: input.ctx.sessionId,
  };
}
