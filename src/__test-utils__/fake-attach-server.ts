/**
 * Fake REPL attach server for tests: a real local socket (unix socket in the
 * attach socket dir, named pipe on Windows) speaking the attach NDJSON protocol.
 * Tests script it: set `welcome`, push messages with `broadcast`, inspect
 * `received`, answer sends via `onSend`. Like the real server it requires
 * `hello.token === fake.token` (else it destroys the connection silently).
 */
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  AttachLineDecoder,
  encodeAttachMessage,
  type AttachClientMessage,
  type AttachServerMessage,
} from '../agent/attach/protocol.js';
import { getAttachSocketPath } from '../paths.attach.js';

export function tempAttachSocketPath(): string {
  // A real attach path (inside the owner-only attach dir / pipe prefix): the
  // AttachManager refuses presence records pointing anywhere else.
  const socketPath = getAttachSocketPath(`test-${randomUUID()}`);
  if (process.platform !== 'win32') fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
  return socketPath;
}

export interface FakeAttachServer {
  socketPath: string;
  /** Token a client must present; advertise it as `attachToken`. */
  token: string;
  received: AttachClientMessage[];
  connections: number;
  welcome: Extract<AttachServerMessage, { t: 'welcome' }>;
  /** Reply to a `send`; default ok + not queued. */
  onSend: (msg: Extract<AttachClientMessage, { t: 'send' }>) => { ok: boolean; queued?: boolean; error?: string };
  /** Reply to an `answer`; default ok. */
  onAnswer: (msg: Extract<AttachClientMessage, { t: 'answer' }>) => { ok: boolean; error?: string };
  broadcast(msg: AttachServerMessage): void;
  /** Destroy every client socket (simulates a dropped connection). */
  dropClients(): void;
  close(): Promise<void>;
  listen(): Promise<void>;
}

export async function startFakeAttachServer(sessionId: string, socketPath = tempAttachSocketPath()): Promise<FakeAttachServer> {
  const sockets = new Set<net.Socket>();
  let server: net.Server | undefined;
  const fake: FakeAttachServer = {
    socketPath,
    token: `tok-${randomUUID()}`,
    received: [],
    connections: 0,
    welcome: { t: 'welcome', v: 2, sessionId, state: { turnState: 'idle', queued: [] } },
    onSend: () => ({ ok: true, queued: false }),
    onAnswer: () => ({ ok: true }),
    broadcast(msg) {
      for (const s of sockets) s.write(encodeAttachMessage(msg));
    },
    dropClients() {
      for (const s of sockets) s.destroy();
      sockets.clear();
    },
    close() {
      fake.dropClients();
      return new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    },
    listen() {
      server = net.createServer((socket) => {
        sockets.add(socket);
        fake.connections += 1;
        socket.setEncoding('utf8');
        socket.on('close', () => sockets.delete(socket));
        socket.on('error', () => undefined);
        const decoder = new AttachLineDecoder();
        socket.on('data', (chunk: string) => {
          for (const raw of decoder.push(chunk)) {
            const msg = raw as AttachClientMessage;
            fake.received.push(msg);
            if (msg.t === 'hello') {
              if (msg.token !== fake.token) { socket.destroy(); return; }
              socket.write(encodeAttachMessage(fake.welcome));
            }
            else if (msg.t === 'send') socket.write(encodeAttachMessage({ t: 'ack', id: msg.id, ...fake.onSend(msg) }));
            else if (msg.t === 'answer') socket.write(encodeAttachMessage({ t: 'ack', id: msg.id, ...fake.onAnswer(msg) }));
            else if (msg.t === 'interrupt') socket.write(encodeAttachMessage({ t: 'ack', id: msg.id, ok: true }));
          }
        });
      });
      const srv = server;
      return new Promise<void>((resolve, reject) => {
        srv.once('error', reject);
        srv.listen(socketPath, () => resolve());
      });
    },
  };
  await fake.listen();
  return fake;
}
