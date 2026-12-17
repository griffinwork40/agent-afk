/** User-local CLI bindings. No CLI registration, process launch, or per-invocation consent here. */
import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import type { ManifestEntry } from '../manifest/index.js';
import { matchesExecutable, type ReviewedIdentity } from './identity.js';
import {
  checkSelection, compareRevision, disable, enable, forgetGrant, portable, reconcile, reviewSchema,
  type ActiveImport, type LocalDefinition, type Reason,
} from './records.js';
import { discard, locked, persist, storeDirectory } from './storage.js';

export type { ReviewedIdentity } from './identity.js';
export type { ActiveImport, CliGrant, LocalDefinition, Reason } from './records.js';

export interface ImportSnapshot {
  active: ActiveImport[];
  disabled: LocalDefinition[];
  diagnostics: { namespace?: string; reason: Reason; revision?: string }[];
}

/** Only `active` is eligible for registration, and only its grant.commands (unqualified entry names). */
export function loadCliImports(): ImportSnapshot {
  const result: ImportSnapshot = { active: [], disabled: [], diagnostics: [] };
  const namespaces = new Set<string>();
  try {
    const dir = storeDirectory(false);
    if (!dir) return result;
    for (const name of readdirSync(dir).sort()) {
      const match = /^cli-([a-z][a-z0-9_]{0,47})\.(manifest|grant|head|last-good)\.json$/.exec(name);
      if (match?.[1]) namespaces.add(match[1]);
    }
  } catch {
    result.diagnostics.push({ reason: 'store-unavailable' });
    return result;
  }
  for (const namespace of namespaces) {
    try {
      const state = locked(namespace, (paths, store) => reconcile(namespace, paths, store));
      if ('active' in state) result.active.push(state.active);
      else {
        if (state.disabled) result.disabled.push(state.disabled);
        result.diagnostics.push({ namespace, reason: state.reason, revision: state.revision });
      }
    } catch {
      result.diagnostics.push({ namespace, reason: 'store-unavailable' });
    }
  }
  return result;
}

/** Import is never approval, even for identical content. Pass null for create, current revision for replace. */
export function importDefinition(raw: unknown, expectedRevision: string | null): LocalDefinition {
  const manifest = portable(raw);
  return locked(manifest.namespace, paths => {
    compareRevision(paths, expectedRevision);
    // Revoke first: interruption between any two atomic renames must not leave an enabled replacement.
    const local = disable(paths, manifest);
    persist(paths.definition, manifest);
    persist(paths.lastGood, manifest);
    return local;
  });
}

type Binding = Pick<LocalDefinition, 'namespace' | 'revision' | 'definitionDigest'> & { readonly scope: 'user' };
export type Approval = Binding & {
  readonly identity: ReviewedIdentity;
  readonly commands: readonly string[];
  /** Separate human attestation: these specific operations are bounded, non-mutating reads. */
  readonly persistentReads?: readonly string[];
};

/** Trusted human-review surface ONLY. Never pass a portable document, model input or project config as approval. */
export function approveCliImport(approval: Approval): ActiveImport {
  const review = reviewSchema.safeParse(approval);
  if (!review.success) throw new Error('Invalid CLI approval');
  const { namespace, revision, definitionDigest, commands, identity, persistentReads } = review.data;
  return locked(namespace, (paths, store) => {
    compareRevision(paths, revision);
    const state = reconcile(namespace, paths, store);
    const local = 'active' in state ? state.active : state.disabled;
    if (!local || revision !== local.revision || definitionDigest !== local.definitionDigest ||
        !checkSelection(local.manifest, commands, persistentReads) || !matchesExecutable(identity)) {
      throw new Error('CLI approval mismatch; review again');
    }
    return enable(paths, local.manifest, {
      schemaVersion: 1, store, revision: randomUUID(), namespace, definitionDigest, commands, identity, scope: review.data.scope,
      ...(persistentReads ? { persistentReads } : {}),
    });
  });
}

export function disableCliImport(namespace: string, revision: string): LocalDefinition {
  return locked(namespace, (paths, store) => {
    compareRevision(paths, revision);
    const state = reconcile(namespace, paths, store);
    // Even an already-disabled definition may have a concurrent review outstanding.
    const local = 'active' in state ? state.active : state.disabled;
    if (local) return disable(paths, local.manifest);
    throw new Error('Invalid CLI definition');
  });
}

export function removeCliImport(namespace: string, revision: string): void {
  locked(namespace, paths => {
    compareRevision(paths, revision);
    // Invalidate authority before removing either recoverable copy of the definition.
    forgetGrant(paths);
    discard(paths.lastGood);
    discard(paths.definition);
    discard(paths.head);
  });
}

export type DispatchRequest = Binding & { readonly command: string };
export interface VerifiedCommand { readonly canonicalPath: string; readonly entry: ManifestEntry }

/**
 * Final gate AFTER all asynchronous work and exact mutation consent. Throws before launch on denial.
 * Launch must synchronously start the process using canonicalPath (it can return the resulting Promise).
 * Keep the lock through spawn, not child completion. Never reuse a previously authorized command.
 */
export function withCliImportDispatch<T>(request: DispatchRequest, launch: (verified: VerifiedCommand) => T): T {
  const { namespace, revision, definitionDigest, command, scope } = request;
  return locked(namespace, (paths, store) => {
    const state = reconcile(namespace, paths, store);
    if (!('active' in state)) throw new Error(`CLI dispatch denied: ${state.reason}`);
    const { grant, manifest } = state.active;
    const entry = manifest.entries.find(item => item.name === command);
    if (!entry || grant.revision !== revision || grant.definitionDigest !== definitionDigest ||
        grant.scope !== scope || !grant.commands.includes(command)) throw new Error('CLI dispatch denied');
    return launch({ canonicalPath: grant.identity.canonicalPath, entry });
  });
}
