/**
 * Plugin updater.
 *
 * For git-sourced plugins: fetch tags, re-run the latest-semver picker, and
 * only checkout if the new ref differs from the one in the index. For local
 * (symlinked) plugins: no-op with a clear message, since the symlink target
 * IS the source of truth. For marketplace-sourced plugins: delegate to the
 * marketplace updater so the underlying catalog clone is refreshed, since
 * "updating" such a plugin means re-syncing the marketplace that owns it.
 *
 * @module agent/plugins/update
 */

import { existsSync } from 'fs';
import { join } from 'path';
import { getPluginsDir, getPluginsIndexPath } from '../../paths.js';
import * as git from './git.js';
import {
  readIndex,
  upsertPlugin,
  isPinnedRef,
  type PluginIndex,
  type PluginIndexEntry,
} from './index-store.js';
import { readPluginManifest } from './plugin-manifest.js';
import { advanceCachedCheckout } from './checkout-lifecycle.js';

// Invalidate the process-lifetime scan cache after any update attempt so
// the running session sees freshly-pulled SKILL.md files (or edits to a
// symlink target for local plugins) without a restart. (F2)
import { _resetPluginScanCache } from '../plugins-scanner.js';
import {
  updateMarketplace,
  type UpdateMarketplaceDeps,
} from '../marketplaces/update.js';
import { errorMessage } from '../../utils/errors.js';

export interface UpdateOptions {
  /** Pin to an explicit ref instead of picking the latest tag. */
  ref?: string;
}

export interface UpdateDeps {
  pluginsDir?: string;
  indexPath?: string;
  /** Override for the marketplace cache root (used in tests). */
  cacheDir?: string;
  gitRunner?: git.GitRunner;
  now?: () => Date;
}

export type UpdateOutcome =
  | {
      name: string;
      status: 'updated';
      fromRef: string | null;
      toRef: string;
      commit: string;
      /** Manifest `version` after checkout, when the plugin.json carries one. */
      version: string | null;
    }
  | { name: string; status: 'up-to-date'; ref: string; commit: string; version: string | null }
  | { name: string; status: 'skipped-local' }
  | {
      name: string;
      status: 'skipped-marketplace';
      /** The marketplace name that owns this plugin. */
      marketplace: string;
    }
  | { name: string; status: 'missing-dir'; dir: string }
  | {
      name: string;
      status: 'removed-by-marketplace';
      /** The marketplace whose updated manifest no longer lists this plugin. */
      marketplace: string;
    };

export async function updatePlugin(
  name: string,
  options: UpdateOptions = {},
  deps: UpdateDeps = {},
): Promise<UpdateOutcome> {
  const pluginsDir = deps.pluginsDir ?? getPluginsDir();
  const indexPath = deps.indexPath ?? getPluginsIndexPath();
  const now = deps.now ?? (() => new Date());
  const gitOpts = deps.gitRunner ? { runner: deps.gitRunner } : {};

  const index = readIndex(indexPath);
  const entry = index.plugins[name];
  if (!entry) throw new Error(`plugin "${name}" is not installed`);

  // Marketplace plugins live in the catalog cache, not the flat plugins dir.
  // Delegate to the marketplace updater, which knows the correct path and
  // update semantics. If the index entry is missing the marketplace field
  // (corrupt/legacy entry), fall through to the missing-dir path.
  if (entry.sourceType === 'marketplace') {
    const mpName = entry.marketplace;
    if (!mpName) {
      // Corrupt index entry — treat as missing so the user gets a clear error
      // rather than a misleading "plugin dir missing" for the wrong path.
      const dir = join(pluginsDir, name);
      return { name, status: 'missing-dir', dir };
    }
    const mpDeps: UpdateMarketplaceDeps = {
      indexPath,
      ...(deps.cacheDir ? { cacheDir: deps.cacheDir } : {}),
      ...(deps.gitRunner ? { gitRunner: deps.gitRunner } : {}),
      ...(deps.now ? { now: deps.now } : {}),
    };
    // Forward the caller-supplied ref so an explicit `--ref` pin is honoured
    // for marketplace plugins instead of being silently ignored. (P2)
    const mpOutcome = await updateMarketplace(mpName, { ref: options.ref }, mpDeps);
    // Refresh the scan cache — the marketplace clone may have pulled new
    // SKILL.md files that the running session should see immediately. (F2)
    _resetPluginScanCache();
    // The bare plugin name inside the marketplace (the part after the colon,
    // e.g. "plg-a" from "my-mp:plg-a") is what removedPlugins contains. (P2)
    const barePluginName = name.includes(':') ? name.split(':').slice(1).join(':') : name;
    // Translate UpdateMarketplaceOutcome → UpdateOutcome using the plugin
    // name (not the marketplace name) as the identity.
    switch (mpOutcome.status) {
      case 'updated':
        // The updated manifest may have dropped this specific plugin. Detect
        // the removal and report it so the caller gets an accurate outcome
        // instead of a misleading "updated" status. (P2)
        if (mpOutcome.removedPlugins.includes(barePluginName)) {
          return { name, status: 'removed-by-marketplace', marketplace: mpName };
        }
        // Stamp lastCheckedAt so the staleness advisory resets after a
        // marketplace update — the up-to-date case below already does this,
        // but this path returned without it. (PR#5492)
        upsertPlugin(
          name,
          { ...entry, lastCheckedAt: now().toISOString() },
          indexPath,
        );
        return {
          name,
          status: 'updated',
          fromRef: mpOutcome.fromRef,
          toRef: mpOutcome.toRef,
          commit: mpOutcome.commit,
          version: null,
        };
      case 'up-to-date':
        upsertPlugin(
          name,
          { ...entry, lastCheckedAt: now().toISOString() },
          indexPath,
        );
        return {
          name,
          status: 'up-to-date',
          ref: mpOutcome.ref,
          commit: mpOutcome.commit,
          version: null,
        };
      case 'skipped-local':
        return { name, status: 'skipped-local' };
      case 'missing-dir':
        return { name, status: 'missing-dir', dir: mpOutcome.dir };
    }
  }

  const dir = join(pluginsDir, name);
  if (!existsSync(dir)) {
    return { name, status: 'missing-dir', dir };
  }

  // Invariant: any update attempt against a present plugin dir must refresh
  // the scan cache, even on the up-to-date or skipped-local fast paths —
  // the symlink target or working tree may have changed since the cache was
  // populated. Cheap re-scan beats stale discovery. (F2)
  _resetPluginScanCache();

  if (entry.sourceType === 'local') {
    return { name, status: 'skipped-local' };
  }

  await git.fetch(dir, gitOpts);

  const result = await advanceCachedCheckout(
    dir,
    {
      explicitRef: options.ref,
      storedRef: entry.ref,
      pinnedRef: entry.pinnedRef,
      isPinned: (defaultBranch) => isPinnedRef(entry, defaultBranch),
    },
    gitOpts,
    'plugin',
    name,
  );

  if (!result.changed) {
    upsertPlugin(
      name,
      {
        ...entry,
        ref: result.targetRef,
        commit: result.commit,
        lastCheckedAt: now().toISOString(),
        ...(options.ref !== undefined ? { pinnedRef: true, updatedAt: now().toISOString() } : {}),
      },
      indexPath,
    );
    return {
      name,
      status: 'up-to-date',
      ref: result.targetRef,
      commit: result.commit,
      version: readPluginManifest(dir).version,
    };
  }

  const version = readPluginManifest(dir).version;
  const ts = now().toISOString();
  const updated: PluginIndexEntry = {
    ...entry,
    ref: result.targetRef,
    commit: result.commit,
    updatedAt: ts,
    lastCheckedAt: ts,
    ...(options.ref !== undefined ? { pinnedRef: true } : {}),
  };
  upsertPlugin(name, updated, indexPath);
  return { name, status: 'updated', fromRef: entry.ref, toRef: result.targetRef, commit: result.commit, version };
}

export async function updateAll(
  deps: UpdateDeps = {},
): Promise<UpdateOutcome[]> {
  const indexPath = deps.indexPath ?? getPluginsIndexPath();
  const now = deps.now ?? (() => new Date());
  const idx: PluginIndex = readIndex(indexPath);
  const results: UpdateOutcome[] = [];

  // Collect marketplace plugins grouped by marketplace name so each
  // marketplace clone is fetched only once even when multiple plugins are
  // sourced from the same catalog. The per-plugin outcome is derived from
  // the single marketplace-level result.
  const marketplacePlugins = new Map<string, string[]>();
  const regularPlugins: string[] = [];

  for (const [name, entry] of Object.entries(idx.plugins)) {
    if (entry.sourceType === 'marketplace' && entry.marketplace) {
      const group = marketplacePlugins.get(entry.marketplace) ?? [];
      group.push(name);
      marketplacePlugins.set(entry.marketplace, group);
    } else {
      regularPlugins.push(name);
    }
  }

  // Update git/github/local plugins.
  for (const name of regularPlugins) {
    try {
      results.push(await updatePlugin(name, {}, deps));
    } catch (err) {
      const msg = errorMessage(err);
      results.push({ name, status: 'missing-dir', dir: msg });
    }
  }

  // Update each marketplace once, then emit one outcome per plugin.
  const mpDeps: UpdateMarketplaceDeps = {
    indexPath,
    ...(deps.cacheDir ? { cacheDir: deps.cacheDir } : {}),
    ...(deps.gitRunner ? { gitRunner: deps.gitRunner } : {}),
    ...(deps.now ? { now: deps.now } : {}),
  };
  for (const [mpName, pluginNames] of marketplacePlugins) {
    let mpOutcome;
    try {
      mpOutcome = await updateMarketplace(mpName, {}, mpDeps);
    } catch (err) {
      const msg = errorMessage(err);
      for (const name of pluginNames) {
        results.push({ name, status: 'missing-dir', dir: msg });
      }
      continue;
    }
    // Refresh scan cache once per marketplace update. (F2)
    _resetPluginScanCache();
    // Re-read the index after updateMarketplace so per-plugin upserts use
    // the on-disk entry (which updateMarketplace may have mutated with new
    // ref/commit/updatedAt) instead of the stale snapshot. (PR#5492)
    const freshIdx = readIndex(indexPath);
    for (const name of pluginNames) {
      const barePluginName = name.includes(':') ? name.split(':').slice(1).join(':') : name;
      switch (mpOutcome.status) {
        case 'updated':
          // Detect plugins removed by the updated manifest. (P2)
          if (mpOutcome.removedPlugins.includes(barePluginName)) {
            results.push({ name, status: 'removed-by-marketplace', marketplace: mpName });
          } else {
            const pluginEntry: PluginIndexEntry =
              freshIdx.plugins[name] ?? idx.plugins[name]!;
            upsertPlugin(name, { ...pluginEntry, lastCheckedAt: now().toISOString() }, indexPath);
            results.push({
              name,
              status: 'updated',
              fromRef: mpOutcome.fromRef,
              toRef: mpOutcome.toRef,
              commit: mpOutcome.commit,
              version: null,
            });
          }
          break;
        case 'up-to-date': {
          const pluginEntry: PluginIndexEntry =
            freshIdx.plugins[name] ?? idx.plugins[name]!;
          upsertPlugin(name, { ...pluginEntry, lastCheckedAt: now().toISOString() }, indexPath);
          results.push({
            name,
            status: 'up-to-date',
            ref: mpOutcome.ref,
            commit: mpOutcome.commit,
            version: null,
          });
          break;
        }
        case 'skipped-local':
          results.push({ name, status: 'skipped-local' });
          break;
        case 'missing-dir':
          results.push({ name, status: 'missing-dir', dir: mpOutcome.dir });
          break;
      }
    }
  }

  return results;
}
