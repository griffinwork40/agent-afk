/**
 * Registration + metadata tests for the `gmail-setup` skill.
 *
 * The skill is `context: 'fork'` so the real flow is exercised end-to-end by
 * SkillExecutor's fork pathway. Here we verify:
 *
 *   1. Importing the module registers the skill in the global registry.
 *   2. Metadata is shaped correctly: fork context, no flags, has whenToUse.
 *   3. The handler throws if accidentally called (defense against a future
 *      executor regression that bypasses the fork branch).
 *   4. Description surface-checks credential safety language.
 */

import { describe, test, expect } from 'vitest';
import { getSkill, listSkills } from '../index.js';

// Import for registration side-effect.
import './index.js';

describe('gmail-setup skill registration', () => {
  test('is registered with name "gmail-setup"', () => {
    expect(listSkills()).toContain('gmail-setup');
  });

  test('is a fork skill', () => {
    const skill = getSkill('gmail-setup');
    expect(skill.context).toBe('fork');
  });

  test('has whenToUse guidance for the model', () => {
    const skill = getSkill('gmail-setup');
    expect(skill.whenToUse).toBeDefined();
    expect(skill.whenToUse).toMatch(/gmail/i);
  });

  test('description mentions credential/token safety', () => {
    const skill = getSkill('gmail-setup');
    expect(skill.description).toMatch(/token|credential|keychain|never/i);
  });

  test('handler throws if invoked directly (fork-only contract)', async () => {
    const skill = getSkill('gmail-setup');
    await expect(skill.handler(undefined)).rejects.toThrow(/fork/i);
  });

  test('no flags declared (skill takes no positional args)', () => {
    const skill = getSkill('gmail-setup');
    expect(skill.flags).toBeUndefined();
  });

  test('category is "Setup & ops"', () => {
    const skill = getSkill('gmail-setup');
    expect(skill.category).toBe('Setup & ops');
  });
});
