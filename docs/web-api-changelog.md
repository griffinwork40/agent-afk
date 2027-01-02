# Web API Changelog

Wire-format additions and semantic changes to the web server HTTP API.
Breaking changes are called out explicitly; additive changes are backwards-compatible
(new fields, new response shapes) and existing clients can ignore them.

## 2027-01-01 — models this server cannot run (PR #6228)

### `422 model_not_supported` added

- `POST /api/sessions` and `POST /api/sessions/:id/resume` answer 422
  `{ "error": "model_not_supported", "message": "…" }` when the model cannot run
  in a browser chat on this server, for example one that needs another provider.
  No session is created. `message` is written for the user and can be shown as is.
- **Before**: such a session was created, and its prompts went to the wrong provider.

### `GET /api/models` lists only usable models

- `models` and `groups` leave out every model that create would refuse. Both can
  be empty.
- `default` is still the server's launch model, even when it is not in the list.

## 2027-01-01 — what background chats are doing

### `GET /api/sessions` — `busy` and `lastTurnFailed` added (additive)

- `busy?: boolean` is true while a turn is running, including while it waits for
  an answer. Sessions this server owns always carry it. Sessions of another
  process carry it only when that process publishes its turn state; absent means
  unknown, not idle.
- `lastTurnFailed?: boolean` is true from the end of a turn that ended in an
  error until the next turn starts. Owned sessions only. It is kept in memory, so
  a server restart forgets it.

### Failed tool calls

A `tool_error` record with a `toolUseId` now marks its own tool call as failed.
Clients that use the shared ledger adapter no longer get a second row for it.

## 2026-12-24 — web error envelope follow-ups (PR #6032)

No error codes or statuses are renamed. Only `message` texts change; clients
should match on `error`, not `message`.

- `GET /api/sessions/:id/tool-results/:toolUseId` (`500 journal_read_failed`)
  and `POST /api/sessions/:id/rewind` (`500 rewind_failed`) no longer send the
  internal error text. Both send a fixed generic message and log the error
  server-side.
- The choices route's `404 unknown_choice` and `409 wrong_session` messages are
  now fixed strings that no longer repeat the ids from the URL.
- `Retry-After` on every `429` is now at least 1 second, never 0. This covers
  the `/auth/*` limiter and the failed-auth limiter on `/api/*` and `/ws`.
- An upload that runs past the drain limit (8 MB beyond the 1 MB body limit)
  still has its connection closed without a response, and the request is now
  abandoned: no route handler acts on it.

## 2026-12-24 — PR #6086

### `GET /api/models` — `groups[].rows[].has1m` replaced by `oneMId` (**breaking**)

- **Before**: `has1m: boolean`; clients built the 1M id as `<row.id>_1m`. That id
  did not resolve when a tier owned the row (`large_1m`).
- **After**: `oneMId?: string` is the selectable 1M id (for example `opus_1m`),
  absent when the row has no 1M variant.

## 2026-12-18 — `afk/web-resume-stream` (stacked on PR #5907)

### `GET /api/sessions/:id/stream` — a `closed` record ends the stream only when it is the last record

- **Before**: the stream ended (`{ end: true, reason: "session_closed" }`) at
  the FIRST `closed` record. A session resumed in the browser keeps its id and
  appends new turns after that record, so those turns were never replayed or
  streamed.
- **After**: records after an earlier `closed` replay and stream normally. The
  end frame is sent only when the ledger's last record is `closed` (a session
  that is really closed still ends its stream).

### Ledger record `reopened` (additive)

- `POST /api/sessions/:id/resume` (and `/resume <id>`) appends
  `{ kind: "reopened", model?: string }` to the stored session's ledger before
  the session takes new turns. Readers that do not know the kind skip it.
  The dashboard renders it as a notice naming the model the session resumed on
  (the stored model, as in the terminal `/resume`) and the cold prompt cache.

### Unauthenticated browser navigation gets an HTML help page (status unchanged)

- A static-path request that fails authentication and is a navigation
  (`Sec-Fetch-Mode: navigate`, or no fetch metadata and `Accept` listing
  `text/html`) now gets a 401 HTML page explaining that the server restarted or
  the token is wrong, and to reopen the URL `afk web` printed. It carries no
  token, no script and no session data. Other static requests keep the
  plain-text 401; `/api/*` keeps the JSON envelope `{ error: "unauthorized" }`.

## 2026-12-18 — `afk/web-err-server` (stacked on PR #5897)

### Unified error envelope (additive — no existing codes or statuses renamed)

Every error response now carries `{ error, message }` at minimum. Additional
optional fields: `hint`, `retryAfterMs`. Existing extra fields (`suggestion`,
`reason`) are preserved where routes already add them.

#### New: `413 payload_too_large` (was `500 internal`)

- **Route**: any route that calls `readBody` (prompt, commands, choices, session
  create, approve, resume, handoffs, schedules).
- **Before**: oversized body threw a plain `Error` caught by the top-level
  handler and reflected as `500 { error: 'internal', message: '...' }`.
- **After**: `413 { error: 'payload_too_large', message: '…1,000,000 byte limit…', hint: '…' }`.
- Remaining body bytes are drained before the response is sent so the client
  can read the 413 without a connection reset.

#### Changed: `500` responses no longer reflect internal error text

- `POST /api/sessions` (`session_start_failed`) and
  `POST /api/sessions/:id/interrupt` (`interrupt_failed`) previously sent
  `message: errorMessage(err)` to the browser. Both now send a generic safe
  string and log the full error server-side.
- The top-level dispatch catch (`500 internal`) likewise never reflects the
  thrown message. `HttpError` instances thrown by route helpers still map
  directly to their status and envelope.

#### New: `HttpError` typed error (server-internal)

- `src/web-server/http-error.ts` exports `HttpError` and `ErrorEnvelope`.
- Any route helper can `throw new HttpError(status, { error, message, hint?,
  retryAfterMs? })` and the top-level catch maps it to that status/envelope.
  Any other thrown value becomes a generic `500 internal`.

#### Fixed: `routes.choices.ts` — all error responses now carry `message`

- `409 session_not_owned`, `501 choices_not_supported`, `404 unknown_choice`,
  `409 wrong_session`, `400 invalid_choice` previously had no `message` field.

#### Fixed: `429` auth rate-limit response carries `Retry-After` and `retryAfterMs`

- **Route**: all `/auth/*` routes (enforced by `server.auth-routes.ts`).
- **New header**: `Retry-After: <seconds>` (integer, ceiling of window remainder).
- **New body field**: `retryAfterMs: <number>` — milliseconds until the fixed
  window resets for the client's IP.

#### Fixed: in-band stream fault frame shape

- **Route**: `GET /api/sessions/:id/stream`.
- **Before**: `{ error: "<message>" }` with no `type` field (dropped by client).
- **After**: `{ type: "stream_error", message: "<safe text>" }`. Internal error
  details are logged server-side only.

## 2026-10-23 — `afk/web-chat-fanin` (PR #4334)

### `GET /api/sessions` — title semantics change (additive)

- `title` is now a **humanized slug** (e.g. `"Web Chat Fanin"` instead of
  `"web-chat-fanin"`). Clients that displayed the raw value need no change;
  clients that parsed the slug format should use the new `titleExplicit` field
  to distinguish explicit `/name` titles from auto-derived ones.
- **New field**: `titleExplicit?: boolean` — `true` when the title was set via
  an explicit `/name` command. When absent or `false`, the title is
  auto-derived from the session label slug and may change across versions.

### `POST /api/sessions/:id/commands` — `CommandResponse.session` (additive)

- **New field**: `session.nameExplicit?: boolean` — mirrors `titleExplicit`
  from the sessions list. `true` when the session name was set explicitly via
  `/name`; absent or `false` when auto-derived.

### `GET /api/models` — structured catalogue (additive)

- **New field**: `groups: ModelGroup[]` — models organised into labelled groups
  (e.g. `"Anthropic"`, `"OpenAI"`, `"Local"`) for picker UI rendering. Each group
  carries `{ label, rows: ModelRow[] }`.
- **New field**: `default?: string` — the model id the server launched with.
  Clients can pre-select this in the model picker without a separate config
  endpoint.
- `POST /api/sessions` and `POST /api/sessions/:id/prompt`: the `model` field
  is now **optional** (was required). When omitted, the server uses its launch
  default. Existing clients that always send `model` are unaffected.

## 2026-12-18 — `afk/web-papercuts` (stacked on PR #5910)

### `GET /api/config` — `launchModel` (additive)

- **New field**: `launchModel: string` — the model this server uses for new
  sessions (the `--model` flag, or its default). The existing `model` field is
  unchanged: it is the env/config default (`AFK_MODEL`, `afk.config.json`), and
  the two can differ. Settings used to show `model`, so a server started with
  `--model haiku` displayed "Default model: opus".
- Clients should show `launchModel` as the active model and fall back to
  `model` when the field is absent (older servers).
