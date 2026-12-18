/**
 * The one path call sites use to tell the user a request failed.
 *
 * Contract: describes the thrown value with `describeFailure`, stays silent on
 * a deliberate abort, and otherwise shows an error toast that lives long
 * enough to read, can be dismissed, and offers Retry when the caller passes a
 * retry function and the failure is retryable. Returns the description (or
 * null for an abort) so callers can also show it inline.
 */

import { useCallback } from 'react';
import { useOptionalToast } from '@/components/toast';
import { describeFailure, failureText, type DescribeOptions, type FailureDescription } from '@/lib/describe-failure';

export interface ReportOptions extends DescribeOptions {
  /** Short lead-in such as "Could not send". */
  prefix?: string;
  /** Offered as a Retry button when the failure is retryable. */
  retry?: () => void;
}

export type ReportFailure = (err: unknown, options?: ReportOptions) => FailureDescription | null;

/**
 * @param fallback used only outside a `<ToastProvider>` (isolated component
 *   tests, embeds) so a failure is still reported somewhere.
 */
export function useReportFailure(fallback?: (text: string) => void): ReportFailure {
  const toast = useOptionalToast()?.toast;
  return useCallback((err, options = {}) => {
    const desc = describeFailure(err, options);
    if (desc.aborted) return null;
    const text = failureText(desc, options.prefix);
    if (toast) {
      const action = options.retry && desc.retryable
        ? { label: 'Retry', onClick: options.retry }
        : undefined;
      toast(text, 'error', { action });
    } else if (fallback) {
      fallback(text);
    } else {
      console.warn('[afk web]', text);
    }
    return desc;
  }, [toast, fallback]);
}
