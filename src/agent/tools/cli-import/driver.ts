import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { elicitationRouter } from '../../elicitation-router.js';
import { EffectStore } from '../../effect-ledger/store.js';
import { computeIdempotencyKey } from '../../effect-ledger/idempotency.js';
import type { ToolHandler, ToolResult } from '../types.js';
import { spawnBounded } from './discovery/probe.js';
import type { CompiledTool } from './manifest/index.js';
import { containsCredential } from './manifest/credentials.js';
import { allowedBinary, importsEnabled, invocation } from './policy.js';
import { withCliImportDispatch, type CliGrant } from './trust/index.js';

export const disclosure = 'Results go to the model and session journal.';
const denied = (): ToolResult => ({ isError: true, content: 'CLI import denied. Check arguments, user approval and local policy.' });
const uncertain = (): ToolResult => ({ isError: true, content: 'CLI outcome unknown or output withheld. Verify independently; do not retry.' });
// Close the in-process race between asynchronous ledger lookup and writing intent.
const admitting = new Set<string>();

async function admit(operationType: string, sessionId: string, argv: string[], grant: CliGrant) {
  const store = new EffectStore();
  const idempotencyKey = computeIdempotencyKey('cli-import', [grant.identity.sha256, ...argv]);
  if (admitting.has(idempotencyKey)) return;
  admitting.add(idempotencyKey);
  try {
    const prior = await store.findByIdempotencyKey(idempotencyKey, sessionId, { strict: true });
    if (prior && ['pending', 'unknown', 'ambiguous'].includes(prior.status)) return;
    const { id } = store.writePending({ idempotencyKey, operationType, args: '[redacted]', sessionId });
    return { store, id };
  } finally {
    admitting.delete(idempotencyKey);
  }
}

async function execute(grant: CliGrant, command: string, argv: string[], cwd: string, signal: AbortSignal,
  sessionId: string, permitted: () => boolean): Promise<ToolResult> {
  const record = await admit(`cli-import:${grant.namespace}_${command}`, sessionId, argv, grant);
  if (!record) return uncertain();
  let started = false;
  try {
    // External constraint: lock spans synchronous spawn, NOT a promise continuation.
    // Consent, cwd creation and durable effect admission have all completed here.
    const output = await withCliImportDispatch({ ...grant, command }, ({ canonicalPath }) => {
      if (!importsEnabled() || !permitted() || signal.aborted || !allowedBinary(grant.identity)) throw new Error('Denied');
      started = true;
      return spawnBounded({ canonicalPath, argv, timeoutMs: 15_000, maxOutputBytes: 32 * 1024 }, cwd, signal);
    });
    const success = output.exitCode === 0 && !output.timedOut && !output.truncated && !signal.aborted;
    await record.store.updateStatus({ id: record.id, status: success ? 'executed' : 'unknown', result: '[redacted]' });
    if (!success || containsCredential(output.stdout) || Buffer.byteLength(output.stdout) > 32 * 1024) return uncertain();
    return { content: output.stdout || 'CLI completed without output.' };
  } catch {
    await record.store.updateStatus({ id: record.id, status: started ? 'unknown' : 'failed', result: '[redacted]' }).catch(() => {});
    return started ? uncertain() : denied();
  }
}

export function cliHandler(grant: CliGrant, command: string, tool: CompiledTool, permitted: () => boolean): ToolHandler {
  return async (input, signal, context) => {
    try {
      const sessionId = context?.sessionId;
      const argv = invocation(tool, input);
      if (!argv || !sessionId || signal.aborted || !importsEnabled() || !permitted()) return denied();
      if (!grant.persistentReads?.includes(command)) {
        const sessionKey = context.elicitationKey ?? sessionId;
        // The REPL also installs a synchronous handler for pipes. Never route exact argv there.
        if (!process.stdin.isTTY || !process.stdout.isTTY || !elicitationRouter.hasLiveHandler(sessionKey)) return denied();
        const { result, waitedForHuman } = await elicitationRouter.routeWithMeta({
          serverName: 'agent', origin: 'agent', type: 'confirm', title: 'Approve one CLI invocation?', questionDefault: false,
          message: `May change external state. ${disclosure}\nExecutable: ${JSON.stringify(grant.identity.canonicalPath)}\nExact argv: ${JSON.stringify(argv)}`,
        }, { signal, sessionId, sessionKey });
        if (!waitedForHuman || result.action !== 'accept' || result.content?.['value'] !== true || signal.aborted) return denied();
      }
      const cwd = await mkdtemp(join(tmpdir(), 'afk-cli-run-'));
      try {
        return await execute(grant, command, argv, cwd, signal, sessionId, permitted);
      } finally {
        await rm(cwd, { recursive: true, force: true }).catch(() => {});
      }
    } catch { return denied(); }
  };
}
