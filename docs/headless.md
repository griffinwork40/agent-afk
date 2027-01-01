# Headless / Machine-Readable Output

`afk chat` supports a structured streaming output format for headless consumers — CI pipelines, shell scripts, or wrapper programs that need to process AFK's response programmatically rather than read a human-formatted terminal display.

There are two machine formats: `json` (one result object at the end) and `stream-json` (events as they happen).

## Stdout and stderr

In both machine formats, stdout carries the machine output and nothing else. Everything meant for a human goes to stderr: the spinner, subagent completion lines, worktree notices, the receipt path, debug logs, `console.log` output from plugins, and error messages.

| | `-f json` | `--format stream-json` |
|---|---|---|
| Exit 0 | Stdout is exactly one JSON object followed by a newline, written in full unless the reader had already closed the pipe. | Every stdout line is one JSON object; the last is the `done` event. |
| Any other exit code | No result to rely on. Stdout is normally empty. It can hold the result object if the run failed or was stopped after writing it, or part of it if the write failed. | Every complete line is still one JSON object, but the stream may end without `done`. An `error` event is written when the run itself fails, not when it is stopped by a signal or rejected before it starts. |

- Check the exit code first, then parse stdout. Do not merge the streams (`2>&1`).
- `-f json` never writes a failure document. There is no `"success": false` object: the reason for a failure is on stderr.
- A failed write, such as a full disk behind `> result.json`, makes the run fail. A reader that closes the pipe early does not fail a `json` run, but it does fail a `stream-json` run.
- Once the session exists, SIGINT exits 130 and SIGTERM exits 143, provided stderr is not a terminal. Before that (reading stdin, connecting tools) the signal itself terminates the process, so a parent process sees a signal instead of an exit code.

Console output stays on stderr until the process ends, so nothing printed through `console.*` can follow the result. These cases are not covered:

- Code that writes to stdout directly is not redirected, for example a plugin that calls `process.stdout.write` or starts a child process with inherited stdio. Use `console.*` or stderr in plugins.
- When stdout is a terminal, AFK may draw images from image tools there.
- The update check runs before options are parsed and can print one debug line to stdout: `[update-checker] auto-update skipped: npm CLI entrypoint not found`. This needs all of: `AFK_DEBUG=1` or `DEBUG=1`; `updatePolicy` set to `auto`; a newer release with the same major version; no pending update; and no npm installed alongside the running Node. `--no-update-check`, `NO_UPDATE_NOTIFIER`, or `CI` turns the check off.

The default `text` format is for people and mixes these lines into stdout.

## `--format stream-json`

```
afk chat "<message>" --format stream-json
```

Writes the raw `OutputEvent` stream to **stdout** as [NDJSON](https://ndjson.org/) (newline-delimited JSON) — one event object per line. No spinner, no ANSI colour codes, no markdown rendering.

### OutputEvent schema

The canonical type definition lives in two files:

- **`src/agent/types/session-types.ts:82`** — `OutputEvent` discriminated union
- **`src/agent/types/message-types.ts:121`** — `MessageChunk` discriminated union (payload of `chunk` events)

Summary of event shapes:

| `type`       | Additional fields                                          | Notes                                            |
|--------------|------------------------------------------------------------|--------------------------------------------------|
| `chunk`      | `chunk: MessageChunk`                                      | Streaming text/tool fragment                     |
| `message`    | `message: { content: string; timestamp: string }`          | Complete assistant message                       |
| `done`       | `metadata?: ResponseMetadata`                              | Always the final event in a successful turn      |
| `error`      | `error: { message: string; ... }`                          | Fatal error; process exits with code 1           |
| `progress`   | `progress: { taskId, description, totalTokens, ... }`      | Subagent progress (may be absent on simple turns)|
| `suggestion` | `suggestion: string`                                       | Prompt suggestion from the model                 |
| `panel`      | `spec: { kind, title?, body }`                             | Skill-emitted card/panel                         |
| `paused`     | `reason: 'usage-limit'; resetsAt?: string; accountId?`     | OAuth usage-limit hit; `resetsAt` is ISO-8601    |
| `resumed`    | `hotSwapped: boolean; accountId?`                          | Resumed after pause                              |

`Date` fields (e.g. `paused.resetsAt`) are serialized as ISO-8601 strings.

### Example NDJSON transcript

A minimal single-turn exchange:

```ndjson
{"type":"chunk","chunk":{"type":"content","content":"Hello"}}
{"type":"chunk","chunk":{"type":"content","content":", world!"}}
{"type":"message","message":{"content":"Hello, world!","timestamp":"2024-06-01T12:00:01.234Z"}}
{"type":"done","metadata":{"durationMs":812,"usage":{"input_tokens":14,"output_tokens":5}}}
```

A turn that hits a usage-limit pause:

```ndjson
{"type":"paused","reason":"usage-limit","resetsAt":"2024-06-01T13:00:00.000Z"}
{"type":"resumed","hotSwapped":false}
{"type":"chunk","chunk":{"type":"content","content":"Continuing after the pause."}}
{"type":"done"}
```

### Consumer guide

**Reading with `jq`:**

```bash
# Print only the text content of chunk events
afk chat "summarise this repo" --format stream-json \
  | jq -r 'select(.type == "chunk" and .chunk.type == "content") | .chunk.content'

# Extract final token usage
afk chat "count words" --format stream-json \
  | jq 'select(.type == "done") | .metadata.usage'

# Detect tool-use events in the stream
afk chat "list files" --format stream-json \
  | jq 'select(.type == "chunk" and .chunk.type == "tool_use")'

# Exit-code-aware pipeline: stream-json exits 1 on error, 0 on done
afk chat "build the project" --format stream-json | tee run.ndjson
echo "exit: $?"
```

**Parsing in Node/TypeScript:**

```typescript
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';

const proc = spawn('afk', ['chat', 'say hi', '--format', 'stream-json']);
const rl = createInterface({ input: proc.stdout });

for await (const line of rl) {
  const event = JSON.parse(line); // type: OutputEvent
  if (event.type === 'chunk' && event.chunk.type === 'content') {
    process.stdout.write(event.chunk.content);
  }
  if (event.type === 'done') break;
  if (event.type === 'error') {
    console.error('AFK error:', event.error.message);
    process.exit(1);
  }
}
```

### What is NOT in scope

- **stream-json input** — the format affects output only; the `<message>` argument is still a plain string.
- **Session resume** — `--format stream-json` supports session persistence and resume; pass `--resume`, `--continue`, or `--session-id` exactly as with text output.
- **claude-cli wire format compatibility** — the NDJSON shape is AFK-native; it is not translated to any external streaming protocol.
