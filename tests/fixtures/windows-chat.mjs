import { once } from 'node:events';
import { createServer } from 'node:http';
import { json } from 'node:stream/consumers';

// The SDK uses a dedicated HTTP dispatcher, not global fetch. Start before CLI boot.
const server = createServer(async (request, response) => {
  if (request.method !== 'POST' || request.url.split('?')[0] !== '/v1/messages') {
    response.writeHead(404).end();
    return;
  }
  try {
    const { model, messages, stream } = await json(request);
    if (!JSON.stringify(messages.at(-1).content).includes('respond with exactly the word OK')) {
      response.writeHead(400, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: 'Missing smoke prompt' }));
      return;
    }
    const message = {
      id: 'msg_smoke', type: 'message', role: 'assistant', model, content: [],
      stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 0 },
    };
    const usage = { output_tokens: 1 };
    const delta = { stop_reason: 'end_turn', stop_sequence: null };
    if (!stream) {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ ...message, ...delta, usage: { ...message.usage, ...usage }, content: [{ type: 'text', text: 'OK' }] }));
      return;
    }
    const events = [
      { type: 'message_start', message },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'OK' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta, usage },
      { type: 'message_stop' },
    ];
    const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.end(body);
  } catch (err) {
    response.writeHead(500, { 'Content-Type': 'application/json' });
    // codeql[js/stack-trace-exposure] loopback-only CI fixture — not user-facing
    response.end(JSON.stringify({ error: String(err) }));
  }
});
server.on('error', (err) => {
  // Surface a clear diagnostic when the port is already in use so CI logs
  // name the problem immediately rather than showing a cryptic unhandled exception.
  const hint = err.code === 'EADDRINUSE'
    ? ' — port 41893 is already in use; kill the other process or change SMOKE_CHAT_PORT'
    : '';
  console.error(`windows-chat fixture: server error${hint}: ${err.message}`);
  process.exit(1);
});
server.listen(41893, '127.0.0.1');
await once(server, 'listening');
server.unref();
