import { expect, it } from 'vitest';
import type { AuthResolverDeps } from './auth.js';
import { resolveOpenAIAuthForEndpoint } from './endpoint-auth.js';
import { CHATGPT_BACKEND_BASE_URL } from './responses-config.js';

const GATEWAY = 'http://127.0.0.1:9/v1';
const jwt = (exp: number): string => `h.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.s`;
const LIVE = jwt(Math.floor(Date.now() / 1000) + 3600);
const deps = (token: string, env: Record<string, string> = {}): AuthResolverDeps => ({
  readEnv: (key) => env[key],
  homedir: () => 'home',
  readFile: () => JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: token } }),
});

const stored: AuthResolverDeps = { ...deps(LIVE), readFile: () => JSON.stringify({ OPENAI_API_KEY: 'STORED' }) };

it.each<[string, Parameters<typeof resolveOpenAIAuthForEndpoint>, string | null, string]>([
  ['gateway', [undefined, GATEWAY, deps(LIVE)], 'local', 'config'],
  ['gateway, expired login', [undefined, GATEWAY, deps(jwt(1))], 'local', 'config'],
  ['lookalike host', [undefined, 'https://chatgpt.com.evil.test/v1', deps(LIVE)], 'local', 'config'],
  ['gateway, API key in the Codex file', [undefined, GATEWAY, stored], 'local', 'config'],
  ['no endpoint, API key in the Codex file', [undefined, undefined, stored], 'STORED', 'codex-cli'],
  ['no endpoint', [undefined, undefined, deps(LIVE)], LIVE, 'chatgpt-oauth'],
  ['ChatGPT backend', [undefined, CHATGPT_BACKEND_BASE_URL, deps(LIVE)], LIVE, 'chatgpt-oauth'],
  ['tier that names the login', [undefined, GATEWAY, deps(LIVE), true], LIVE, 'chatgpt-oauth'],
  ['explicit key', ['K', GATEWAY, deps(LIVE)], 'K', 'config'],
  ['OPENAI_API_KEY', [undefined, GATEWAY, deps(LIVE, { OPENAI_API_KEY: 'E' })], 'E', 'env'],
  ['CODEX_API_KEY', [undefined, GATEWAY, deps(LIVE, { CODEX_API_KEY: 'C' })], 'C', 'env'],
])('%s', (_name, args, apiKey, source) => {
  expect(resolveOpenAIAuthForEndpoint(...args)).toMatchObject({ apiKey, source });
});
