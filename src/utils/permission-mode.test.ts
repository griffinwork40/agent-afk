/**
 * Sync guard: VALID_PERMISSION_MODE_SET (Foundation) must have identical members
 * to VALID_PERMISSION_MODES (Core/sdk-types). Adding a mode to one but not the
 * other will fail this test.
 *
 * Foundation cannot import from Core/Infra (agent/), so the sets are duplicated
 * by necessity. This test is the only enforcement that keeps them in sync.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { VALID_PERMISSION_MODES } from '../agent/types/sdk-types.js';
import {
  VALID_PERMISSION_MODE_SET,
  CONFIG_PERMISSION_MODES,
  classifyPermissionMode,
  warnPermissionModeNotConfigurable,
  _resetPermissionModeWarnCache,
} from './permission-mode.js';

describe('classifyPermissionMode', () => {
  it.each([
    ['plan', 'valid'],
    ['bypassPermissions', 'valid'],
    ['acceptEdits', 'valid'],
    ['dontAsk', 'valid'],
    ['auto', 'valid'],
    ['default', 'removed'],
    ['autonomous', 'removed'],
    ['garbage', 'unknown'],
    ['', 'unknown'],
  ] as const)('classifyPermissionMode(%j) → %j', (input, expected) => {
    expect(classifyPermissionMode(input)).toBe(expected);
  });
});

describe('warnPermissionModeNotConfigurable — warn-once per (value, source)', () => {
  beforeEach(() => {
    _resetPermissionModeWarnCache();
  });

  it('same value, different sources → warns twice', () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      warnPermissionModeNotConfigurable('acceptEdits', 'afk.config.json');
      warnPermissionModeNotConfigurable('acceptEdits', 'hosts.json');
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      spy.mockRestore();
    }
  });

  it('same value, same source → warns once', () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      warnPermissionModeNotConfigurable('acceptEdits', 'afk.config.json');
      warnPermissionModeNotConfigurable('acceptEdits', 'afk.config.json');
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('permission-mode sync guard', () => {
  it('VALID_PERMISSION_MODE_SET matches VALID_PERMISSION_MODES exactly', () => {
    const fromSdk = [...VALID_PERMISSION_MODES].sort();
    const fromUtils = [...VALID_PERMISSION_MODE_SET].sort();
    expect(fromUtils).toEqual(fromSdk);
  });

  it('CONFIG_PERMISSION_MODES is a strict subset of VALID_PERMISSION_MODE_SET', () => {
    for (const mode of CONFIG_PERMISSION_MODES) {
      expect(VALID_PERMISSION_MODE_SET.has(mode)).toBe(true);
    }
  });

  it('CONFIG_PERMISSION_MODES contains exactly plan and bypassPermissions', () => {
    expect([...CONFIG_PERMISSION_MODES].sort()).toEqual(['bypassPermissions', 'plan']);
  });
});
