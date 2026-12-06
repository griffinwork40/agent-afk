/**
 * One-shot programmatic entry points — the library-friendly façade over
 * {@link AgentSession}, mirroring the shape of the Claude Agent SDK's `query()`.
 *
 * `query()` returns an async-iterable of {@link OutputEvent}s and owns the full
 * session lifecycle (construct → stream → close), so library callers do not have
 * to manage `new AgentSession(...)` / `close()` themselves. `queryText()` is the
 * non-streaming convenience that resolves to the final assistant text. `run()`
 * is the zero-config convenience that works out of the box with agent/skill/compose
 * tools auto-wired.
 *
 * All entry points auto-wire executors (agent/skill/compose tools) when the
 * caller omits `executors` from options. Pass a custom `executors` bundle from
 * {@link createWiredExecutors} to override, or pass `autoWireExecutors: false`
 * to get a bare session without subagent/skill/compose capabilities.
 *
 * @module agent/query
 */

import type { ZodType } from 'zod';
import { AgentSession } from './session.js';
import { createWiredExecutors } from './session/create-wired-executors.js';
import type {
  AgentConfig,
  AgentModelInput,
  Message,
  OutputEvent,
  StructuredMessageOptions,
} from './types.js';
import type { TraceWriter } from './trace/index.js';

/** Default model when a caller omits one (the `medium` capability-tier alias). */
const DEFAULT_QUERY_MODEL: AgentModelInput = 'sonnet';

/**
 * Options for {@link query} / {@link queryText} / {@link run}. Every
 * {@link AgentConfig} field is accepted; `model` is optional here (defaults to
 * {@link DEFAULT_QUERY_MODEL}) whereas it is required on the bare config.
 *
 * By default, executors (agent/skill/compose tools) are auto-wired when omitted.
 * Pass a custom `executors` bundle from {@link createWiredExecutors} to override,
 * or set `autoWireExecutors: false` to get a bare session without subagent
 * dispatch capabilities.
 */
export type QueryOptions = Partial<Omit<AgentConfig, 'model'>> & {
  model?: AgentModelInput;
  /** Owner-only trace handle; forwarded as the 2nd `AgentSession` constructor arg. */
  ownedTraceWriter?: TraceWriter;
  /**
   * When `true` (the default), auto-wire agent/skill/compose executors if the
   * caller does not supply `executors`. Set to `false` for a bare session that
   * cannot spawn subagents or invoke skills.
   */
  autoWireExecutors?: boolean;
};

/**
 * Build a fresh session, auto-wiring executors when the caller omits them.
 * Returns the session plus an optional `dispose` for auto-wired executor cleanup.
 */
async function sessionFor(options: QueryOptions): Promise<{ session: AgentSession; dispose?: () => Promise<void> }> {
  const { model = DEFAULT_QUERY_MODEL, ownedTraceWriter, autoWireExecutors = true, ...rest } = options;

  // Contract: auto-wire executors when the caller omits them and hasn't opted out.
  // Skip when a custom provider or providerFactory is injected — the provider owns
  // its own executors, and AgentSession throws if both `executors` and `provider`
  // (or `providerFactory`) are set.
  // Uses `unattended: true` so no hook registry is required from SDK consumers.
  // Invariant: exactly one `new AgentSession` call — the surface-capability-census
  // scanner counts AST constructor sites and a duplicate breaks the census.
  let dispose: (() => Promise<void>) | undefined;
  if (
    rest.executors === undefined &&
    autoWireExecutors &&
    rest.provider === undefined &&
    rest.providerFactory === undefined
  ) {
    const wired = createWiredExecutors(
      { model, ...rest },
      { unattended: true, agent: true, skill: true, compose: true },
    );
    rest.executors = wired.executors;
    dispose = () => wired.dispose();
  }

  let session: AgentSession;
  try {
    session = new AgentSession({ model, ...rest }, ownedTraceWriter);
  } catch (err) {
    await dispose?.();
    throw err;
  }
  return { session, dispose };
}

/**
 * Run a single prompt and stream the resulting {@link OutputEvent}s. The
 * underlying session is torn down when iteration finishes — whether it completes
 * normally, the caller `break`s early, or an error propagates (the `finally`
 * runs on generator return). Cancel mid-stream by passing `abortSignal` in
 * `options`.
 *
 * Agent/skill/compose tools are auto-wired unless the caller supplies `executors`
 * or sets `autoWireExecutors: false`.
 *
 * @example
 * for await (const event of query('Summarize README.md', { model: 'sonnet' })) {
 *   if (event.type === 'delta.text') process.stdout.write(event.text);
 * }
 */
export async function* query(
  prompt: string,
  options: QueryOptions = {},
): AsyncGenerator<OutputEvent, void, void> {
  const { session, dispose } = await sessionFor(options);
  try {
    yield* session.sendMessageStream(prompt);
  } finally {
    await session.close();
    await dispose?.();
  }
}

/**
 * Run a single prompt and resolve to the final assistant message text, owning
 * the session lifecycle like {@link query}. Use this for the common
 * "ask once, get the answer" case where streaming is not needed.
 *
 * Agent/skill/compose tools are auto-wired unless the caller supplies `executors`
 * or sets `autoWireExecutors: false`.
 *
 * @example
 * const answer = await queryText('What is 2 + 2?', { model: 'haiku' });
 */
export async function queryText(
  prompt: string,
  options: QueryOptions = {},
): Promise<string> {
  const { session, dispose } = await sessionFor(options);
  try {
    const message: Message = await session.sendMessage(prompt);
    return message.content;
  } finally {
    await session.close();
    await dispose?.();
  }
}

/**
 * Zero-config convenience: run a single prompt with full agent capabilities
 * and resolve to the final assistant text. Equivalent to {@link queryText}
 * but named for discoverability — `run()` communicates "this is a fully
 * capable agent" rather than "this is a text query."
 *
 * @example
 * import { run } from 'agent-afk';
 * const answer = await run('Fix the bug in auth.ts');
 */
export async function run(
  prompt: string,
  options: QueryOptions = {},
): Promise<string> {
  return queryText(prompt, options);
}

/**
 * Run a single prompt and resolve to its response parsed against a Zod schema,
 * owning the session lifecycle like {@link query}. Mirrors the Claude Agent
 * SDK's `outputFormat: json_schema`: the assistant's JSON payload is extracted
 * and validated, with bounded re-prompting on a schema mismatch (see
 * {@link StructuredMessageOptions.maxRetries}). Throws if the schema is never
 * satisfied within the retry budget.
 *
 * Agent/skill/compose tools are auto-wired unless the caller supplies `executors`
 * or sets `autoWireExecutors: false`.
 *
 * @example
 * const schema = z.object({ sentiment: z.enum(['pos', 'neg']) });
 * const out = await queryStructured('Classify: "great!"', schema, { model: 'sonnet' });
 * //    ^? { sentiment: 'pos' | 'neg' }
 */
export async function queryStructured<T>(
  prompt: string,
  schema: ZodType<T>,
  options: QueryOptions & { maxRetries?: number; injectSchemaPrompt?: boolean } = {},
): Promise<T> {
  const { maxRetries, injectSchemaPrompt, ...rest } = options;
  const { session, dispose } = await sessionFor(rest);
  const structuredOpts: StructuredMessageOptions = {};
  if (maxRetries !== undefined) structuredOpts.maxRetries = maxRetries;
  if (injectSchemaPrompt !== undefined) structuredOpts.injectSchemaPrompt = injectSchemaPrompt;
  try {
    return await session.sendMessageStructured(prompt, schema, structuredOpts);
  } finally {
    await session.close();
    await dispose?.();
  }
}
