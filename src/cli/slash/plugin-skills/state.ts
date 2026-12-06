/**
 * Shared module-scope state for the plugin-skills command family.
 *
 * Invariant: `state` is a SINGLE module-level instance shared by the
 * dispatch, listing, and reload siblings. It must never be duplicated
 * across modules — consumers read the latest value through this module's
 * ES-module live binding, and reassignment happens only here via
 * `setState()` (ESM importers cannot reassign an imported binding).
 */

import type { SkillManifestEntry } from '../../../agent/tools/skill-bridge.js';

export interface DiscoveredSkill {
  /** Name as reported by `session.supportedCommands()` — may include a `<plugin>:` namespace. */
  name: string;
  description: string;
  argumentHint?: string;
  source?: SkillManifestEntry['source'];
  /** Job-to-be-done category authored in SKILL.md frontmatter. */
  category?: string;
  /**
   * Long-form CLI flags, carried from discovery (`ProviderCommandInfo.flags`)
   * so registration needs no second SKILL.md parse (#3332).
   */
  flags?: readonly string[];
  /** Job-to-be-done hint authored in SKILL.md frontmatter `when-to-use` field. */
  whenToUse?: string;
  /** Alternative slash names that resolve to this skill. */
  aliases?: readonly string[];
}

/** Track collisions detected at registration time so /skills can render alts and boot can notify. */
export interface PluginCollision {
  /** Bare name shared between vendored/user winner and the plugin alt. */
  bare: string;
  /** Slash form of the surviving plugin alt (e.g. `/example-plugin:mint`). */
  altSlash: string;
  /** Origin of the shadowed entry, so an alt row labels a command as such. */
  source?: SkillManifestEntry['source'];
}

export interface PluginSkillsState {
  discovered: DiscoveredSkill[];
  collisions: PluginCollision[];
  /** Set of bare names whose plugin form was registered under a fallback (collision). */
  shadowedBareNames: Set<string>;
}

export let state: PluginSkillsState = {
  discovered: [],
  collisions: [],
  shadowedBareNames: new Set(),
};

/** Replace the module-scope state. Only this module may reassign the binding. */
export function setState(next: PluginSkillsState): void {
  state = next;
}

// ---------------------------------------------------------------------------
// Init barrier — lets the REPL await plugin registration when a slash command
// is typed before autoRegisterPluginPassthroughs has completed.
// ---------------------------------------------------------------------------
let initBarrier: Promise<void> | null = null;

/**
 * Store the promise produced by the init + autoRegisterPluginPassthroughs
 * chain. Cleared automatically when the promise settles (resolve or reject).
 */
export function setInitBarrier(promise: Promise<void>): void {
  initBarrier = promise;
  promise.then(
    () => { initBarrier = null; },
    () => { initBarrier = null; },
  );
}

/** Whether plugin skill registration is still in flight. */
export function isPluginInitPending(): boolean {
  return initBarrier !== null;
}

/**
 * Await plugin skill registration with a bounded timeout. Resolves
 * immediately when init has already completed (or was never started).
 */
export async function awaitPluginInit(timeoutMs: number): Promise<void> {
  if (initBarrier === null) return;
  const timer = new Promise<void>((resolve) => {
    const id = setTimeout(resolve, timeoutMs);
    // Unref so the timer never keeps the process alive on teardown.
    if (typeof id === 'object' && 'unref' in id) (id as NodeJS.Timeout).unref();
  });
  await Promise.race([initBarrier, timer]);
}

/**
 * True when a discovered entry is one of the skill registry's own skills
 * (built-in, user, project, or imported) rather than a plugin candidate.
 *
 * Contract: `session.supportedCommands()` returns registry skills and plugin
 * skills in one list, so the dispatch and listing siblings must both ask this
 * one question the same way. An entry with no `source` is NOT a registry
 * entry: it keeps the plugin handling it has always had.
 */
export function isRegistrySource(source: SkillManifestEntry['source'] | undefined): boolean {
  return source === 'builtin' || source === 'user' || source === 'project' || source === 'imported';
}

/** Strip the `<plugin>:` namespace prefix from a skill name. */
export function bareName(name: string): string {
  return name.includes(':') ? name.split(':').pop()! : name;
}
