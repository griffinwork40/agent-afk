/**
 * Async query bootstrap for SuperGrok OAuth (refresh + 402/403 rewrite).
 *
 * @module agent/providers/xai/query-bootstrap
 */

import type { BeforeTurnEndFn, ProviderQuery, ProviderQueryArgs } from '../../provider.js';
import {
  formatXaiAuthDiagnostic,
  resolveXaiAuth,
  type XaiAuthForceMode,
  type XaiAuthResolverDeps,
} from './auth.js';
import type { XaiAuthMode } from './endpoints.js';
import { ensureFreshAccessToken } from './oauth.js';
import type { XaiAuthStoreDeps } from './auth-store.js';
import { ensureError } from '../../../utils/errors.js';
import {
  isAccessTokenExpired,
  rewriteXaiHttpError,
} from './query-helpers.js';

export interface XaiQueryBootstrapArgs {
  args: ProviderQueryArgs;
  forceMode: XaiAuthForceMode;
  authDeps: XaiAuthResolverDeps;
  getLastMode: () => XaiAuthMode;
  delegate: (args: ProviderQueryArgs, apiKey: string, mode: XaiAuthMode) => ProviderQuery;
}

/** Prefer forced/resolved mode for diagnostics before first successful delegate. */
function diagnosticMode(
  forceMode: XaiAuthForceMode,
  getLastMode: () => XaiAuthMode,
): XaiAuthMode {
  if (forceMode === 'oauth' || forceMode === 'apikey') return forceMode;
  return getLastMode();
}

/**
 * Build a ProviderQuery that refreshes OAuth when needed, then pumps the
 * inner query and rewrites 402/403 errors into SuperGrok remediation text.
 */
export function buildOAuthRefreshQuery(opts: XaiQueryBootstrapArgs): ProviderQuery {
  const { args, forceMode, authDeps, getLastMode, delegate } = opts;
  let innerQuery: ProviderQuery | undefined;
  let initError: Error | undefined;
  /** Single-flight init: concurrent iterators join one promise (no double delegate). */
  let initPromise: Promise<ProviderQuery> | undefined;
  /**
   * Invariant: buffered setCwd/setSystemPrompt values set before innerQuery
   * exists are replayed immediately after the delegate is constructed so they
   * are never silently dropped.
   */
  let bufferedCwd: string | undefined;
  let bufferedTurnEnd: BeforeTurnEndFn | null | undefined;
  let bufferedSystemPrompt: string | undefined | null; // null = explicitly set to undefined

  const ensureInner = async (): Promise<ProviderQuery> => {
    if (initError) throw initError;
    if (innerQuery) return innerQuery;
    if (initPromise) return initPromise;
    // Assign before any await so a second concurrent caller joins this flight.
    initPromise = (async () => {
      try {
        // Refresh OAuth when needed; skip pure apikey construction mode.
        if (forceMode !== 'apikey') {
          await ensureFreshAccessToken({
            store: authDeps.store as XaiAuthStoreDeps | undefined,
          });
        }
        const resolution = resolveXaiAuth(args.config.apiKey, forceMode, authDeps);
        if (resolution.apiKey === null || !resolution.mode) {
          throw new Error(formatXaiAuthDiagnostic(resolution));
        }
        if (resolution.mode === 'oauth' && isAccessTokenExpired(resolution.expiresAt)) {
          throw new Error(
            'SuperGrok OAuth access token expired and refresh failed. Re-run `afk provider auth xai login`.',
          );
        }
        innerQuery = delegate(args, resolution.apiKey, resolution.mode);
        // Replay buffered setCwd/setSystemPrompt values now that the inner
        // query exists. This prevents silently dropped calls made before the
        // first iterator pull (the lazy-init point).
        if (bufferedTurnEnd !== undefined) innerQuery.setBeforeTurnEnd?.(bufferedTurnEnd ?? undefined);
        if (bufferedCwd !== undefined) innerQuery.setCwd?.(bufferedCwd);
        if (bufferedSystemPrompt !== undefined)
          innerQuery.setSystemPrompt?.(
            bufferedSystemPrompt === null ? undefined : bufferedSystemPrompt,
          );
        return innerQuery;
      } catch (e) {
        initError = ensureError(e);
        throw initError;
      } finally {
        initPromise = undefined;
      }
    })();
    return initPromise;
  };

  return {
    async *[Symbol.asyncIterator]() {
      try {
        const q = await ensureInner();
        for await (const ev of q) {
          if (ev.type === 'error') {
            yield {
              type: 'error',
              error: rewriteXaiHttpError(ev.error, diagnosticMode(forceMode, getLastMode)),
            };
          } else {
            yield ev;
          }
        }
      } catch (e) {
        const err = ensureError(e);
        yield {
          type: 'error',
          error: rewriteXaiHttpError(err, diagnosticMode(forceMode, getLastMode)),
        };
      }
    },
    async interrupt(reason) {
      const q = innerQuery ?? (await ensureInner().catch(() => undefined));
      await q?.interrupt(reason);
    },
    async setModel(model) {
      const q = innerQuery ?? (await ensureInner().catch(() => undefined));
      await q?.setModel(model);
    },
    async setPermissionMode(mode) {
      const q = innerQuery ?? (await ensureInner().catch(() => undefined));
      await q?.setPermissionMode(mode);
    },
    setBeforeTurnEnd(cb) {
      bufferedTurnEnd = cb ?? null;
      innerQuery?.setBeforeTurnEnd?.(cb);
    },
    setCwd(cwd: string) {
      bufferedCwd = cwd;
      innerQuery?.setCwd?.(cwd);
    },
    setSystemPrompt(basePrompt: string | undefined) {
      // null sentinel distinguishes "explicitly set to undefined" from "never called".
      bufferedSystemPrompt = basePrompt === undefined ? null : basePrompt;
      return innerQuery?.setSystemPrompt?.(basePrompt) ?? false;
    },
    async supportedCommands() {
      const q = innerQuery ?? (await ensureInner().catch(() => undefined));
      return (await q?.supportedCommands()) ?? [];
    },
    async supportedModels() {
      const q = innerQuery ?? (await ensureInner().catch(() => undefined));
      return (await q?.supportedModels()) ?? [];
    },
    async supportedAgents() {
      const q = innerQuery ?? (await ensureInner().catch(() => undefined));
      return (await q?.supportedAgents()) ?? [];
    },
    async getContextUsage() {
      const q = innerQuery ?? (await ensureInner().catch(() => undefined));
      return (await q?.getContextUsage()) ?? {};
    },
    async mcpServerStatus() {
      const q = innerQuery ?? (await ensureInner().catch(() => undefined));
      return (await q?.mcpServerStatus()) ?? [];
    },
    async accountInfo() {
      const q = innerQuery ?? (await ensureInner().catch(() => undefined));
      return (await q?.accountInfo()) ?? {};
    },
    async rewindFiles(userMessageId, options) {
      const q = innerQuery ?? (await ensureInner().catch(() => undefined));
      if (!q) return { canRewind: false, error: 'xAI provider not initialized' };
      return q.rewindFiles(userMessageId, options);
    },
    async compact() {
      const q = innerQuery ?? (await ensureInner().catch(() => undefined));
      if (q?.compact) return q.compact();
      return {
        compacted: false,
        reason: 'provider does not support compaction',
        messagesBefore: 0,
        messagesAfter: 0,
      };
    },
    advertisedToolNames() {
      return innerQuery?.advertisedToolNames?.();
    },
    listRewindTargets() {
      return innerQuery?.listRewindTargets?.() ?? [];
    },
    journalSnapshot() {
      return innerQuery?.journalSnapshot?.();
    },
    async rewindConversation(turnIndex) {
      const q = innerQuery ?? (await ensureInner().catch(() => undefined));
      if (q?.rewindConversation) return q.rewindConversation(turnIndex);
      return {
        rewound: false,
        reason: 'not-supported',
        messagesBefore: 0,
        messagesAfter: 0,
      };
    },
    async close() {
      await innerQuery?.close();
    },
  };
}
