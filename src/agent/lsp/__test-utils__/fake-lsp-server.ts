/**
 * Test-only fake LSP server: writes a small Node script (spawned via
 * `process.execPath`) that speaks Content-Length framed JSON-RPC and is
 * driven by an embedded JSON config. Every received message and every spawn
 * is appended to a log file so tests can count spawns / inspect traffic.
 *
 * @module agent/lsp/__test-utils__/fake-lsp-server
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs';

export interface FakeServerConfig {
  /** Append-only JSONL log of spawns and received messages. */
  logFile?: string;
  /** Never answer anything, including initialize. */
  silent?: boolean;
  /** Exit with code 1 immediately at startup. */
  crashOnStart?: boolean;
  /** Exit with code 1 when a definition/references request arrives. */
  crashOnRequest?: boolean;
  /** Result for definition/references requests. */
  locations?: unknown[];
  /** Answer definition/references with a JSON-RPC error. */
  requestError?: boolean;
  /** Never answer definition/references (cancel still answered). */
  hangRequests?: boolean;
  /** Publish these diagnostics after every didOpen/didChange. */
  diagnostics?: unknown[];
  /** Include `version` in publishDiagnostics. Default true. */
  publishVersion?: boolean;
  /** After `initialized`, send workspace/configuration for these sections. */
  configurationSections?: string[];
  /** Publish `[{ message: <document text> }]` instead of `diagnostics`. */
  echoText?: boolean;
  /** Delay (ms) before publishing for a given document version. */
  publishDelays?: Record<string, number>;
  /** Spawn a long-lived grandchild at startup and log its pid as `grandchild`. */
  spawnGrandchild?: boolean;
  /** Exit immediately after spawning the grandchild (simulate crash-first). */
  exitAfterGrandchild?: boolean;
  /** Definition result echoes this file's open copy, falling back to disk. */
  readFileUri?: string;
  capabilities?: Record<string, unknown>;
  workspaceEdit?: unknown;
  /**
   * Like a real server: stamp each `documentChanges[].textDocument.version` in
   * the rename result with the last version this server received for that uri.
   */
  stampVersions?: boolean;
  prepareRename?: unknown;
  documentSymbols?: unknown[];
  workspaceSymbols?: unknown[];
  codeActions?: unknown[];
  resolvedCodeAction?: unknown;
  /** Result for textDocument/hover. null means no hover info. */
  hoverResult?: unknown;
  /** workspace/applyEdit sent during executeCommand; command completes after its reply. */
  commandEdit?: unknown;
  /**
   * Like `commandEdit` but several: sent one at a time as `apply-1`, `apply-2`,
   * ..., each after the previous reply; the command answers after the last one.
   */
  commandEdits?: unknown[];
  /** Delay (ms) between receiving executeCommand and pushing the first edit. */
  commandDelayMs?: number;
  /**
   * Path to a file the server polls for (100 ms interval) before pushing the
   * first edit. Use instead of `commandDelayMs` for deterministic tests: the
   * test creates the file once the concurrent work it needs to complete is done.
   * When both `commandHoldFile` and `commandDelayMs` are set, `commandHoldFile`
   * takes precedence.
   * @see commandDelayMs
   */
  commandHoldFile?: string;
}

/** Write the fake server script to `scriptPath`. */
export function writeFakeLspServer(scriptPath: string, config: FakeServerConfig = {}): void {
  const script = `
const fs = require('fs');
const cfg = ${JSON.stringify(config)};
const log = (o) => { if (cfg.logFile) fs.appendFileSync(cfg.logFile, JSON.stringify(o) + '\\n'); };
log({ spawn: process.pid });
if (cfg.crashOnStart) process.exit(1);
if (cfg.spawnGrandchild) {
  const gc = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  log({ grandchild: gc.pid });
  if (cfg.exitAfterGrandchild) process.exit(0);
}
const texts = new Map();
const versions = new Map();
const stamped = (edit) => !cfg.stampVersions || !edit || !edit.documentChanges ? edit
  : Object.assign({}, edit, { documentChanges: edit.documentChanges.map((d) => Object.assign({}, d, {
    textDocument: Object.assign({}, d.textDocument, { version: versions.has(d.textDocument.uri) ? versions.get(d.textDocument.uri) : null }),
  })) });
const send = (o) => {
  const body = JSON.stringify(Object.assign({ jsonrpc: '2.0' }, o));
  process.stdout.write('Content-Length: ' + Buffer.byteLength(body) + '\\r\\n\\r\\n' + body);
};
let buf = Buffer.alloc(0);
let commandId;
const commandEdits = cfg.commandEdits || (cfg.commandEdit === undefined ? undefined : [cfg.commandEdit]);
const pushEdit = (n) => send({ id: 'apply-' + n, method: 'workspace/applyEdit', params: { edit: commandEdits[n - 1] } });
const handle = (m) => {
  log({ msg: m });
  if (cfg.silent) return;
  if (m.method === 'initialize') return send({ id: m.id, result: { capabilities: cfg.capabilities || {} } });
  const applied = !m.method && typeof m.id === 'string' && /^apply-(\\d+)$/.exec(m.id);
  if (applied) {
    const n = Number(applied[1]);
    return n < commandEdits.length ? pushEdit(n + 1) : send({ id: commandId, result: m.result });
  }
  const results = {
    'textDocument/prepareRename': cfg.prepareRename === undefined ? { defaultBehavior: true } : cfg.prepareRename,
    'textDocument/rename': cfg.workspaceEdit === undefined ? null : stamped(cfg.workspaceEdit),
    'textDocument/documentSymbol': cfg.documentSymbols || [],
    'workspace/symbol': cfg.workspaceSymbols || [],
    'textDocument/codeAction': cfg.codeActions || [],
    'codeAction/resolve': cfg.resolvedCodeAction || null,
    'textDocument/hover': cfg.hoverResult === undefined ? null : cfg.hoverResult,
  };
  if (Object.prototype.hasOwnProperty.call(results, m.method) || m.method === 'workspace/executeCommand') {
    if (cfg.crashOnRequest) process.exit(1);
    if (cfg.hangRequests) return;
    if (cfg.requestError) return send({ id: m.id, error: { code: -32601, message: 'nope' } });
    if (m.method === 'workspace/executeCommand' && commandEdits) {
      commandId = m.id;
      if (cfg.commandHoldFile) {
        const poll = () => fs.existsSync(cfg.commandHoldFile) ? pushEdit(1) : setTimeout(poll, 100);
        return void setTimeout(poll, 0);
      }
      return cfg.commandDelayMs ? void setTimeout(() => pushEdit(1), cfg.commandDelayMs) : pushEdit(1);
    }
    return send({ id: m.id, result: results[m.method] === undefined ? null : results[m.method] });
  }
  if (m.method === 'initialized' && cfg.configurationSections) {
    return send({ id: 'cfg-1', method: 'workspace/configuration',
      params: { items: cfg.configurationSections.map((section) => ({ section })) } });
  }
  if (m.method === 'shutdown') return send({ id: m.id, result: null });
  if (m.method === 'exit') return process.exit(0);
  if (m.method === '$/cancelRequest') return send({ id: m.params.id, error: { code: -32800, message: 'cancelled' } });
  if (m.method === 'textDocument/didClose') return texts.delete(m.params.textDocument.uri);
  if (m.method === 'textDocument/didOpen' || m.method === 'textDocument/didChange') {
    const td = m.params.textDocument;
    const text = m.method === 'textDocument/didOpen' ? td.text : m.params.contentChanges[0].text;
    texts.set(td.uri, text);
    versions.set(td.uri, td.version);
    if (!cfg.diagnostics && !cfg.echoText) return;
    const params = { uri: td.uri, diagnostics: cfg.echoText ? [{ message: text }] : cfg.diagnostics };
    if (cfg.publishVersion !== false) params.version = td.version;
    const delay = (cfg.publishDelays || {})[String(td.version)] || 0;
    const publish = () => send({ method: 'textDocument/publishDiagnostics', params });
    return delay > 0 ? void setTimeout(publish, delay) : publish();
  }
  if (m.method === 'textDocument/definition' || m.method === 'textDocument/references') {
    if (cfg.crashOnRequest) process.exit(1);
    if (cfg.hangRequests) return;
    if (cfg.requestError) return send({ id: m.id, error: { code: -32601, message: 'nope' } });
    if (cfg.readFileUri) {
      const text = texts.has(cfg.readFileUri) ? texts.get(cfg.readFileUri)
        : fs.readFileSync(require('url').fileURLToPath(cfg.readFileUri), 'utf8');
      return send({ id: m.id, result: [{ text }] });
    }
    return send({ id: m.id, result: cfg.locations || [] });
  }
};
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const h = buf.indexOf('\\r\\n\\r\\n');
    if (h < 0) return;
    const len = parseInt(/Content-Length:\\s*(\\d+)/i.exec(buf.subarray(0, h).toString())[1], 10);
    if (buf.length < h + 4 + len) return;
    const body = buf.subarray(h + 4, h + 4 + len).toString();
    buf = buf.subarray(h + 4 + len);
    handle(JSON.parse(body));
  }
});
process.stdin.on('end', () => process.exit(0));
`;
  writeFileSync(scriptPath, script, 'utf8');
}

/** Entries of a fake server log file (empty when absent). */
export function readFakeLog(logFile: string): Array<{ spawn?: number; grandchild?: number; msg?: { id?: unknown; method?: string; params?: any; result?: unknown } }> {
  if (!existsSync(logFile)) return [];
  return readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

/** Number of times the fake server process started. */
export function spawnCount(logFile: string): number {
  return readFakeLog(logFile).filter((e) => e.spawn !== undefined).length;
}

/** Received messages with the given method. */
export function messagesWithMethod(logFile: string, method: string) {
  return readFakeLog(logFile).map((e) => e.msg).filter((m) => m?.method === method);
}

/** True while a process with `pid` exists (signal 0 probe; portable). */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Server command for `writeFakeLspServer` output. */
export function fakeServerCmd(scriptPath: string): readonly string[] {
  return [process.execPath, scriptPath];
}
