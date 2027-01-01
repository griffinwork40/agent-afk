import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { json } from 'node:stream/consumers';

/** What the scripted model answers: text, a tool call, or nothing (the request stays open). */
export type ScriptedReply =
  | { text: string }
  | { tool: string; input: Record<string, unknown> }
  | 'hang';

export interface ScriptedServer {
  url: string;
  close(): Promise<void>;
}

/**
 * Loopback Anthropic Messages endpoint for tests that spawn the real CLI.
 * `reply` receives the JSON text of the request's last message and decides the
 * answer; an exception in it becomes a 400 so a script gap fails the run.
 */
export async function startScriptedAnthropicServer(
  reply: (lastMessage: string) => ScriptedReply,
): Promise<ScriptedServer> {
  const server = createServer((request, response) => {
    void (async () => {
      if (request.method !== 'POST' || request.url?.split('?')[0] !== '/v1/messages') {
        response.writeHead(404).end();
        return;
      }
      const body = await json(request) as { model: string; messages: Array<{ content: unknown }> };
      const scripted = reply(JSON.stringify(body.messages.at(-1)?.content));
      if (scripted !== 'hang') sendStream(response, body.model, scripted);
    })().catch((err: unknown) => {
      response.writeHead(400, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: { type: 'invalid_request_error', message: String(err) } }));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise((resolve) => {
      server.close(() => { resolve(); });
      server.closeAllConnections();
    }),
  };
}

function sendStream(
  response: ServerResponse, model: string, reply: Exclude<ScriptedReply, 'hang'>,
): void {
  const isTool = 'tool' in reply;
  const events = [
    {
      type: 'message_start',
      message: {
        id: 'msg_scripted', type: 'message', role: 'assistant', model, content: [],
        stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 0 },
      },
    },
    {
      type: 'content_block_start', index: 0,
      content_block: isTool
        ? { type: 'tool_use', id: 'toolu_scripted', name: reply.tool, input: {} }
        : { type: 'text', text: '' },
    },
    {
      type: 'content_block_delta', index: 0,
      delta: isTool
        ? { type: 'input_json_delta', partial_json: JSON.stringify(reply.input) }
        : { type: 'text_delta', text: reply.text },
    },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: isTool ? 'tool_use' : 'end_turn', stop_sequence: null },
      usage: { output_tokens: 1 },
    },
    { type: 'message_stop' },
  ];
  response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  response.end(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''));
}
