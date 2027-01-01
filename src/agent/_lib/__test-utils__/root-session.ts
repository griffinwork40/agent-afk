/** A real root AgentSession on a stub provider, for tests that act inside a turn. */
import { AgentSession } from '../../session/agent-session.js';
import type { ModelProvider, ProviderEvent, ProviderQuery, ProviderQueryArgs } from '../../provider.js';

/** A provider whose every turn runs `work` and then answers "ok". */
function rootProvider(work: () => void | Promise<void>): ModelProvider {
  return {
    name: 'stub',
    query(args: ProviderQueryArgs): ProviderQuery {
      async function* events(): AsyncGenerator<ProviderEvent> {
        yield {
          type: 'session.init',
          info: {
            sessionId: 'root-session', model: 'sonnet', permissionMode: 'bypassPermissions', cwd: process.cwd(),
            tools: [], mcpServers: [], slashCommands: [], skills: [], plugins: [],
            apiKeySource: 'user', version: 'test', outputStyle: 'default',
          },
        } as ProviderEvent;
        for await (const _message of args.prompt as AsyncIterable<unknown>) {
          await work();
          yield { type: 'assistant.message', text: 'ok' };
          yield {
            type: 'turn.completed', sessionId: 'root-session',
            usage: { resultSubtype: 'success', stopReason: 'end_turn', durationMs: 1, totalCostUsd: 0, inputTokens: 1, outputTokens: 1, raw: {} },
          } as ProviderEvent;
        }
      }
      return {
        interrupt: async () => undefined,
        close: () => undefined,
        [Symbol.asyncIterator]: () => events(),
      } as unknown as ProviderQuery;
    },
  };
}

export const rootSession = (work: () => void | Promise<void>): AgentSession =>
  new AgentSession({ model: 'sonnet', apiKey: 'test-key', provider: rootProvider(work) });
