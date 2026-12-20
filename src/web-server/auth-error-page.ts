/**
 * The page a browser NAVIGATION gets when it fails authentication.
 *
 * Contract: decided by request type, never by path alone. A request is a
 * navigation when `Sec-Fetch-Mode: navigate` is present, or, for browsers that
 * omit fetch metadata, when its `Accept` header lists `text/html`. Navigations
 * get this explanatory HTML page; every other unauthenticated request to a
 * static path keeps the plain-text 401, and `/api/*` keeps its JSON envelope
 * (that branch never reaches static serving). Status stays 401 either way.
 * The page carries no token, no session data and no script: it is the same
 * information the plain-text body already gave, made readable.
 */

import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

const STYLE =
  'body{font:15px/1.5 system-ui,sans-serif;background:#0b0b0c;color:#e6e6e6;margin:0;display:flex;min-height:100vh;align-items:center;justify-content:center}' +
  'main{max-width:34rem;padding:2rem}h1{font-size:1.25rem;margin:0 0 .75rem}p{margin:.5rem 0;color:#b8b8b8}code{background:#1d1d20;padding:.1rem .35rem;border-radius:4px;color:#e6e6e6}';

/** CSP hash for the one inline style block, so `'unsafe-inline'` is never needed. */
const STYLE_HASH = `'sha256-${createHash('sha256').update(STYLE).digest('base64')}'`;

/** CSP for the error page: no script, no connections, only the hashed style. */
export const AUTH_ERROR_PAGE_CSP = `default-src 'none'; style-src ${STYLE_HASH}; img-src data:`;

export const AUTH_ERROR_PAGE_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>afk web: sign-in link expired</title><style>${STYLE}</style></head>
<body><main>
<h1>This page's sign-in link is no longer valid</h1>
<p>The <code>afk web</code> server was restarted (or this tab was opened with a wrong or missing token). Each server run issues a new token, so this tab's saved credential no longer matches.</p>
<p>Open the URL that <code>afk web</code> printed in its terminal when it started. It includes the new token.</p>
</main></body></html>
`;

/** True when the request is a top-level browser page load rather than a fetch or subresource. */
export function isNavigationRequest(req: IncomingMessage): boolean {
  const mode = req.headers['sec-fetch-mode'];
  if (typeof mode === 'string') return mode === 'navigate';
  const accept = req.headers.accept;
  return typeof accept === 'string' && accept.toLowerCase().includes('text/html');
}
