/**
 * Contract: a provider-reported token count is usable for pricing only when it
 * is a finite, nonnegative safe integer. Absent or malformed counts must not be
 * coerced to zero before pricing, or a partial usage payload would look free and
 * let persistent mode run past its spend cap (#5762).
 */
export function validTokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
