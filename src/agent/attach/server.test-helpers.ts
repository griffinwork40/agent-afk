/**
 * Test-only NDJSON client for the attach server: event-driven `next(type)`
 * waits (no polling, no sleeps).
 */
import * as net from 'node:net';
import { AttachLineDecoder, encodeAttachMessage, type AttachClientMessage, type AttachServerMessage } from './protocol.js';

export class TestAttachClient {
  readonly received: AttachServerMessage[] = [];
  private readonly waiters: { pred: (m: AttachServerMessage) => boolean; resolve: (m: AttachServerMessage) => void }[] = [];
  private cursor = 0;
  readonly closed: Promise<void>;
  /** Raw bytes received from the server (zero-bytes assertions for unauthenticated sockets). */
  bytes = 0;

  private constructor(readonly sock: net.Socket) {
    const decoder = new AttachLineDecoder();
    sock.setEncoding('utf8');
    sock.on('data', (chunk: string) => {
      this.bytes += Buffer.byteLength(chunk);
      for (const m of decoder.push(chunk)) {
        this.received.push(m as AttachServerMessage);
        this.flush();
      }
    });
    this.closed = new Promise((resolve) => sock.on('close', () => resolve()));
  }

  /** Connect; with a `token`, immediately send an authenticated hello (omit it to send nothing). */
  static connect(path: string, token?: string): Promise<TestAttachClient> {
    return new Promise((resolve, reject) => {
      const sock = net.connect(path);
      sock.once('error', reject);
      sock.once('connect', () => {
        const c = new TestAttachClient(sock);
        if (token !== undefined) c.send({ t: 'hello', v: 2, client: 'test', token });
        resolve(c);
      });
    });
  }

  send(msg: AttachClientMessage): void { this.sock.write(encodeAttachMessage(msg)); }

  /** Resolve with the next not-yet-consumed message of type `t`. */
  next<T extends AttachServerMessage['t']>(t: T): Promise<Extract<AttachServerMessage, { t: T }>> {
    return new Promise((resolve) => {
      this.waiters.push({ pred: (m) => m.t === t, resolve: resolve as (m: AttachServerMessage) => void });
      this.flush();
    });
  }

  private flush(): void {
    while (this.waiters.length > 0) {
      const w = this.waiters[0]!;
      let idx = -1;
      for (let i = this.cursor; i < this.received.length; i++) if (w.pred(this.received[i]!)) { idx = i; break; }
      if (idx === -1) return;
      this.cursor = idx + 1;
      this.waiters.shift();
      w.resolve(this.received[idx]!);
    }
  }

  close(): void { this.sock.destroy(); }
}
