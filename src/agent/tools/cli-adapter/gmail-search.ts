/** Cross-mailbox message search. Never deduplicate message IDs across sources. */
import type { ToolResult } from '../../providers/shared/tool-result.js';
import { CLI_OUTPUT_CAP_BYTES } from './executor.js';

const CONCURRENCY = 3;

type GmailFailure = { reason: string; message: string };
export type GmailResponse = { account: string; data: unknown } | { failure: GmailFailure; exitCode?: number; truncated?: boolean };

type Message = Record<string, unknown>;
function isObject(value: unknown): value is Message {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** --results-only normally emits an array; some versions keep the envelope. */
function messages(data: unknown): Message[] | undefined {
  const rows = isObject(data) ? data['messages'] : data;
  if (rows === null) return [];
  return Array.isArray(rows) && rows.every(isObject) ? rows : undefined;
}

/** Keep whole, source-labelled rows, even when truncating the aggregate. */
export async function searchMailboxes(
  accounts: string[],
  run: (account: string) => Promise<GmailResponse>,
  signal: AbortSignal,
): Promise<ToolResult> {
  let next = 0;
  let truncated = false;
  let remaining = CLI_OUTPUT_CAP_BYTES;
  const sources: string[] = [];
  const failures: Array<GmailFailure & { account: string }> = [];
  const hits: Message[][] = [];

  async function worker(): Promise<void> {
    while (!signal.aborted && next < accounts.length) {
      const index = next++;
      const account = accounts[index]!;
      const response = await run(account);
      if ('failure' in response) {
        failures.push({ account, ...response.failure });
        if (response.truncated) truncated = true;
        continue;
      }
      const rows = messages(response.data);
      if (!rows) {
        failures.push({ account, reason: 'invalid-response', message: 'Unexpected Gmail search response.' });
        continue;
      }
      sources[index] = response.account;
      const batch: Message[] = [];
      for (const row of rows) {
        // Avoid retaining entire large subprocess outputs across batches.
        const hit = { ...row, account: response.account };
        const size = Buffer.byteLength(JSON.stringify(hit)) + 1;
        if (size > remaining) {
          truncated = true;
          break;
        }
        batch.push(hit);
        remaining -= size;
      }
      hits[index] = batch;
    }
  }

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, accounts.length) }, worker));
  if (signal.aborted) return { content: 'Tool execution was cancelled.', isError: true };
  const metadata = { accounts: sources.filter(Boolean), failures };
  const results = hits.flat();
  // Reserve space for the envelope, including errors, before admitting rows.
  remaining -= Buffer.byteLength(JSON.stringify({ ...metadata, truncated: false, results: [] }));
  while (remaining < 0 && results.length) {
    remaining += Buffer.byteLength(JSON.stringify(results.pop())) + 1;
    truncated = true;
  }
  if (remaining < 0) {
    return { content: 'Too many mailboxes to report. Search one account at a time.', isError: true, truncated: true };
  }
  const content = JSON.stringify({ ...metadata, truncated, results });
  return { content, isError: !metadata.accounts.length, truncated };
}
