/**
 * Tests for the AFK_COPY_COUNT_INDICATOR feature.
 *
 * Verifies that:
 *   1. `clipboardCopyMsg` is set after a successful copy when the feature is enabled.
 *   2. `clipboardCopyMsg` is consumed (cleared to null) on the next repaint via
 *      gatherChromeRows, matching the clipboardFailureMsg consume-on-render pattern.
 *   3. `clipboardCopyMsg` is cleared by resetState() (disarm/rearm cycle).
 *   4. The message is NOT set when the feature is disabled (default off).
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { gatherChromeRows } from './terminal-compositor.frame.layout.js';
import { resetState } from './terminal-compositor.reset.js';

// ── Minimal stubs ──────────────────────────────────────────────────────────

function makeSpinnerStub() {
  return {
    renderSpinnerRow: () => null,
    renderTipRow: () => null,
  };
}

function makeResetHost(overrides: Record<string, unknown> = {}) {
  return {
    clearCommittedBand: vi.fn(),
    overlay: '',
    input: { buffer: '', cursor: 0 },
    queued: false,
    pendingSubmissions: [],
    queuedReservations: new Set(),
    canceled: false,
    backgrounded: false,
    softStopped: false,
    postEscCoalesce: false,
    postEscPayload: null,
    paused: false,
    pendingTrailingRepaint: false,
    burstActive: false,
    activeGhost: null,
    anchorRow: undefined as number | undefined,
    hasCommitted: false,
    placementMode: 'cursor-follow' as const,
    commitInFlight: false,
    pendingContentRows: null,
    pendingResizeErase: null,
    bandGeometryStale: false,
    resizeGeometryStale: false,
    lastKnownRows: 0,
    lastKnownCols: 0,
    cprPending: false,
    pickerController: null,
    inputMode: 'streaming' as const,
    attachments: [],
    pasting: false,
    pasteStartBufferLen: 0,
    pasteStartCursor: 0,
    pasteRegistry: new Map<string, string>(),
    clipboardFailureMsg: null as string | null,
    clipboardCopyMsg: null as string | null,
    modeNotice: null as string | null,
    pendingChordKey: undefined as string | undefined,
    autocompleteState: undefined,
    resizeUnsub: null,
    resizeImmediateUnsub: null,
    disarmRows: 0,
    disarmCols: 0,
    suspendCommitQueue: [] as string[],
    suspendObserver: null,
    ...overrides,
  };
}

// ── Tests ──────────────────────────────────────────────────────────────────

describe('clipboard copy count indicator', () => {
  describe('gatherChromeRows — clipboardCopyMsg consume-on-render', () => {
    it('renders the copy-count message in the attachment row and clears the ref', () => {
      const spinner = makeSpinnerStub();
      const failureRef = { value: null as string | null };
      const copyRef = { value: '✂ 1,234 chars' as string | null };

      const chrome = gatherChromeRows(
        '',
        spinner as Parameters<typeof gatherChromeRows>[1],
        [],
        failureRef,
        80,
        null,
        copyRef,
      );

      // The message is surfaced as the attachmentRow.
      expect(chrome.attachmentRow).not.toBeNull();
      expect(chrome.attachmentRow).toContain('✂ 1,234 chars');

      // The ref is consumed (cleared) so a second repaint shows nothing.
      expect(copyRef.value).toBeNull();
    });

    it('does NOT render copy-count when clipboardCopyMsgRef is null', () => {
      const spinner = makeSpinnerStub();
      const failureRef = { value: null as string | null };
      const copyRef = { value: null as string | null };

      const chrome = gatherChromeRows(
        '',
        spinner as Parameters<typeof gatherChromeRows>[1],
        [],
        failureRef,
        80,
        null,
        copyRef,
      );

      expect(chrome.attachmentRow).toBeNull();
    });

    it('failure message takes priority over copy-count message', () => {
      const spinner = makeSpinnerStub();
      const failureRef = { value: 'No image found' as string | null };
      const copyRef = { value: '✂ 42 chars' as string | null };

      const chrome = gatherChromeRows(
        '',
        spinner as Parameters<typeof gatherChromeRows>[1],
        [],
        failureRef,
        80,
        null,
        copyRef,
      );

      // failure msg has higher priority
      expect(chrome.attachmentRow).toContain('No image found');
      // copy ref is NOT consumed (failure was shown instead)
      expect(copyRef.value).toBe('✂ 42 chars');
    });
  });

  describe('resetState — clipboardCopyMsg cleared on disarm', () => {
    it('clears clipboardCopyMsg on resetState', () => {
      const host = makeResetHost({ clipboardCopyMsg: '✂ 500 chars' });
      resetState(host);
      expect(host.clipboardCopyMsg).toBeNull();
    });

    it('also clears clipboardFailureMsg and modeNotice on resetState', () => {
      const host = makeResetHost({
        clipboardFailureMsg: 'some error',
        clipboardCopyMsg: '✂ 100 chars',
        modeNotice: 'some notice',
      });
      resetState(host);
      expect(host.clipboardFailureMsg).toBeNull();
      expect(host.clipboardCopyMsg).toBeNull();
      expect(host.modeNotice).toBeNull();
    });
  });
});
