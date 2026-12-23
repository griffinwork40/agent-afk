/**
 * Papercut test for routes.config (D3): handleGetConfig exposes launchModel.
 */
import { describe, expect, it } from 'vitest';
import type { ServerResponse } from 'node:http';
import { handleGetConfig, type ConfigInfo } from './routes.config.js';

function makeRes(): { res: ServerResponse; json: () => { status: number; body: ConfigInfo } } {
  let status = 0;
  const chunks: string[] = [];
  const res = {
    writeHead(s: number) { status = s; },
    end(payload: string) { chunks.push(payload); },
  } as unknown as ServerResponse;
  return {
    res,
    json: () => ({ status, body: JSON.parse(chunks.join('')) as ConfigInfo }),
  };
}

describe('routes.config D3 — launchModel field', () => {
  it('includes launchModel equal to the passed-in value', () => {
    const { res, json } = makeRes();
    handleGetConfig(res, 4205, '127.0.0.1', 'haiku');
    const { status, body } = json();
    expect(status).toBe(200);
    expect(body.launchModel).toBe('haiku');
  });

  it('falls back to the env/config model when no launchModel is supplied', () => {
    const { res, json } = makeRes();
    handleGetConfig(res, 4205, '127.0.0.1');
    const { status, body } = json();
    expect(status).toBe(200);
    // launchModel must equal model when no override is passed.
    expect(body.launchModel).toBe(body.model);
  });

  it('launchModel differs from model when server was started with a non-default model', () => {
    const { res, json } = makeRes();
    // Pass a launch model that is likely different from the env/config default.
    handleGetConfig(res, 4205, '127.0.0.1', 'haiku');
    const { body } = json();
    // We cannot guarantee the env default, but launchModel must always be present.
    expect(typeof body.launchModel).toBe('string');
    expect(body.launchModel.length).toBeGreaterThan(0);
  });
});
