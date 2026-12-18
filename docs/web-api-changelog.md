# Web API Changelog

Additive changes to the `afk web` REST API surface.

## `GET /api/config` — added `launchModel` field (web-papercuts)

**Change:** The response now includes a `launchModel` string field alongside the
existing `model` field.

| Field | Meaning |
|---|---|
| `model` | The env/config default model (`AFK_MODEL`, `afk.config.json`, etc.) |
| `launchModel` | The model the server was actually started with (`--model` flag). Falls back to `model` when no flag was passed. |

**Motivation (D3):** Settings was showing "Default model: opus" while the server
was started with `--model haiku`. The two fields can differ: `model` reflects the
env/config hierarchy; `launchModel` is the value the owner process actually uses.
Clients should display `launchModel` as the active model and may show `model` as
the configured default when they differ.

**Compatibility:** Additive; the field is `string | undefined` in the client type
(`dashboard/src/types/api.ts`) so older clients that do not read it are unaffected.
