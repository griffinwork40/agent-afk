/**
 * HTTP request body reader for `afk web` / `afk serve`.
 *
 * Extracted from `server.ts` to keep that file within the 350-code-line
 * ceiling. Single-concern: read a bounded request body and parse it as JSON.
 */

import type { IncomingMessage } from 'node:http';

/** Cap on a request body; prompts are text, so this is generous. */
const MAX_BODY_BYTES = 1_000_000;

export async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    total += buf.byteLength;
    if (total > MAX_BODY_BYTES) throw new Error('request body too large');
    chunks.push(buf);
  }
  if (chunks.length === 0) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    // Return sentinel so callers can distinguish 'no body' from 'bad JSON' (fix #13).
    return { _parseError: true, message: 'invalid JSON' };
  }
}
