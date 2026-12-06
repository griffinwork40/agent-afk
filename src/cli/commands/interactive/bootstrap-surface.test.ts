import { describe, it, expect } from 'vitest';
import { createReplSurface } from './bootstrap-surface.js';
import type { CliConfig } from '../../config.js';
import type { CliOptions } from './shared.js';
import { createDefaultTraceWriter } from '../../../agent/trace/factory.js';

/** Minimal stubs for the args createReplSurface needs. */
function makeArgs(overrides: {
  optionPermissionMode?: CliOptions['permissionMode'];
  configPermissionMode?: CliConfig['permissionMode'];
  dangerouslySkipPermissions?: boolean;
} = {}) {
  const options: CliOptions = {
    model: 'sonnet',
    maxTurns: '100',
    permissionMode: overrides.optionPermissionMode,
    ...(overrides.dangerouslySkipPermissions !== undefined
      ? { dangerouslySkipPermissions: overrides.dangerouslySkipPermissions }
      : {}),
  };
  const cliConfig = {
    permissionMode: 'configPermissionMode' in overrides
      ? overrides.configPermissionMode
      : 'bypassPermissions',
  } as CliConfig;
  return {
    options,
    cliConfig,
    sessionModel: 'sonnet',
    resumeTarget: undefined,
    effectiveCwd: undefined,
    extrasCwd: undefined,
    trace: createDefaultTraceWriter(),
  };
}

describe('createReplSurface — initialPermissionMode precedence', () => {
  it('uses --permission-mode flag over config', () => {
    const result = createReplSurface(makeArgs({
      optionPermissionMode: 'acceptEdits',
      configPermissionMode: 'bypassPermissions',
    }));
    expect(result.initialPermissionMode).toBe('acceptEdits');
  });

  it('falls back to config when --permission-mode is absent', () => {
    const result = createReplSurface(makeArgs({
      configPermissionMode: 'plan',
    }));
    expect(result.initialPermissionMode).toBe('plan');
  });

  it('leaves initialPermissionMode undefined when neither flag nor config is set', () => {
    const result = createReplSurface(makeArgs({
      configPermissionMode: undefined,
    }));
    expect(result.initialPermissionMode).toBeUndefined();
  });
});

describe('createReplSurface — --dangerously-skip-permissions precedence', () => {
  it('forces bypassPermissions when dangerouslySkipPermissions is true, overriding config', () => {
    const result = createReplSurface(makeArgs({
      dangerouslySkipPermissions: true,
      configPermissionMode: 'plan',
    }));
    expect(result.initialPermissionMode).toBe('bypassPermissions');
    expect(result.stats.permissionMode).toBe('bypassPermissions');
  });

  it('forces bypassPermissions when dangerouslySkipPermissions is true, overriding --permission-mode', () => {
    const result = createReplSurface(makeArgs({
      dangerouslySkipPermissions: true,
      optionPermissionMode: 'acceptEdits',
      configPermissionMode: 'plan',
    }));
    expect(result.initialPermissionMode).toBe('bypassPermissions');
  });

  it('does not force bypassPermissions when dangerouslySkipPermissions is false', () => {
    const result = createReplSurface(makeArgs({
      dangerouslySkipPermissions: false,
      configPermissionMode: 'plan',
    }));
    expect(result.initialPermissionMode).toBe('plan');
  });
});
