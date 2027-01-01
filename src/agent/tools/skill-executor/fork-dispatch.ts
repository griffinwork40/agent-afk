/**
 * Forked execution strategies for the `skill` tool.
 *
 * Re-export barrel — original path preserved per convention (extract concerns
 * OUT, original stays). Implementation split below the 350-LOC ceiling:
 *
 * - `fork-dispatch-registry.ts` — `executeForkedRegistrySkill` + the shared
 *   `buildSkillForkManager` factory (registry skills, `context: fork`).
 * - `fork-dispatch-plugin.ts`   — `executePluginSkill` (plugin SKILL.md).
 * - `fork-dispatch-runner.ts`   — `runForkedSkillToResult` + the private
 *   `skillForkModelFallback` helper (shared run/teardown driver).
 *
 * Permission wiring lives in `fork-child-config.ts`;
 * `$ARGUMENT` substitution comes from `load-mode.ts`.
 *
 * @module agent/tools/skill-executor/fork-dispatch
 */

export { executeForkedRegistrySkill } from './fork-dispatch-registry.js';
export { executePluginSkill } from './fork-dispatch-plugin.js';
export { runForkedSkillToResult } from './fork-dispatch-runner.js';
