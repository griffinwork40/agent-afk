/**
 * Fork-time construction of a handle's default-tier model fallback (see
 * ./handle.model-fallback.ts for the run-time half and the full contract).
 *
 * Contract: returns `undefined` (no fallback) when the caller did not declare
 * one, when the fallback model equals the child's model, or when the child's
 * pre-built provider belongs to a different provider family than the
 * fallback model and the caller supplied no `buildProvider` to rebuild it —
 * reusing a foreign-family provider would route the retry to the wrong
 * backend, so we fail closed rather than guess.
 *
 * The replacement config is the already-assembled child config with ONLY the
 * model-bound fields replaced: model, credential (resolved for the fallback
 * model's OWN provider, with the same parent-credential anti-leak gates as a
 * normal fork), baseUrl, provider, and the journal meta. The abort signal,
 * budgets, preambles, cwd/read/write scopes and subagentId are inherited, so
 * the retry stays inside the same delegation budget and abort graph.
 *
 * @module agent/subagent/fork-model-fallback
 */

import { AgentSession } from '../session.js';
import type { AgentConfig } from '../types.js';
import type { ModelProvider } from '../provider.js';
import type { ProviderId } from '../providers/index.js';
import { providerForModel } from '../providers/index.js';
import { resolveCredentialForModel } from '../auth/credential-resolver.js';
import type { EndpointKeys } from '../auth/endpoint-keys.js';
import { withoutStartupSlot } from '../session/slot-credentials.js';
import { applyManagerApiKeyFallback, applyParentCredentialFallback } from '../tools/child-credential.js';
import { buildPhaseRestrictedProvider } from '../tools/nesting.js';
import type { ForkSubagentOptions } from './fork-types.js';
import type { WorkspaceStore } from '../workspace/workspace-store.js';
import { tryCredentialSourceForModel } from '../auth/credential-source.js';
import type { HandleModelFallback } from './handle.model-fallback.js';

export interface BuildForkModelFallbackArgs<T> {
  options: ForkSubagentOptions<T>;
  childConfig: AgentConfig;
  id: string;
  parentApiKey: string | undefined;
  parentBaseUrl: string | undefined;
  /** Set only by surfaces that keep a session on its own endpoint (`afk web`, ACP). */
  endpointKeys?: EndpointKeys | undefined;
  parentProvider: ProviderId | undefined;
  workspaceStore: WorkspaceStore | undefined;
}

export function buildForkModelFallback<T>(args: BuildForkModelFallbackArgs<T>): HandleModelFallback | undefined {
  const { options, childConfig, id } = args;
  const spec = options.modelFallback;
  if (spec === undefined) return undefined;
  const fromModel = String(childConfig.model);
  const toModel = spec.model;
  if (toModel === '' || toModel === fromModel) return undefined;
  const sameFamily = providerForModel(fromModel) === providerForModel(toModel);
  // How the retry gets its provider: a read-only phase rebuilds the phase
  // provider; a caller-built provider is rebuilt via `buildProvider`, or reused
  // only when it is the same family; no provider → the session routes itself.
  const rebuildProvider: (() => ModelProvider | undefined) | undefined =
    options.phaseRole === 'read-only'
      ? () => buildPhaseRestrictedProvider('read-only', toModel, args.workspaceStore, ...(options.config.canUseTool !== undefined ? [options.config.canUseTool] : []))
      : childConfig.provider === undefined
        ? () => undefined
        : spec.buildProvider !== undefined
          ? () => spec.buildProvider!(toModel)
          : sameFamily
            ? () => childConfig.provider
            : undefined;
  // Foreign-family pre-built provider with no rebuild: fail closed (no fallback).
  if (rebuildProvider === undefined) return undefined;
  let lastConfig: AgentConfig | undefined;
  const createSession = (): AgentSession => {
    const resolved = applyParentCredentialFallback({
      childModel: toModel,
      // The ambient Anthropic key belongs to api.anthropic.com, not to a session's own endpoint.
      resolved: args.endpointKeys !== undefined ? args.endpointKeys.resolve(toModel) : resolveCredentialForModel(toModel),
      parentApiKey: args.parentApiKey,
    });
    const rebuilt = rebuildProvider();
    const toOpenAI = providerForModel(toModel) === 'openai-compatible';
    const config: AgentConfig = {
      // The first attempt's session applied the child's slot to this config.
      ...withoutStartupSlot(childConfig),
      model: toModel,
      apiKey: applyManagerApiKeyFallback({
        childModel: toModel,
        configApiKey: resolved,
        parentApiKey: args.parentApiKey,
        parentProvider: args.parentProvider,
      }),
      baseUrl: toOpenAI ? undefined : args.endpointKeys?.baseUrl ?? args.parentBaseUrl,
      provider: rebuilt,
      messageJournal: options.parent.messageJournal?.forSubagent(id, {
        model: toModel,
        provider: rebuilt?.name ?? providerForModel(toModel),
        ...(options.parentId !== undefined ? { parentToolUseId: options.parentId } : {}),
      }),
    };
    if (rebuilt === undefined) delete config.provider;
    lastConfig = config;
    return new AgentSession(config);
  };
  // #4882: the re-run's credential id, from the config createSession built.
  const credentialSource = (): string | undefined => lastConfig === undefined
    ? undefined
    : tryCredentialSourceForModel(toModel, undefined, {
      noStoreRead: true,
      ...(lastConfig.apiKey !== undefined ? { configApiKey: lastConfig.apiKey } : {}),
      ...(lastConfig.baseUrl !== undefined ? { configBaseUrl: lastConfig.baseUrl } : {}),
    });
  return { fromModel, toModel, createSession, credentialSource };
}
