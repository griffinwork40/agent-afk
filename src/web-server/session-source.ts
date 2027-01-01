/**
 * Session source for the `afk web` UI.
 *
 * Enumerates agent sessions the web UI can show. Sessions created inside
 * THIS `afk web` process ("owned") get full duplex access — the UI can
 * render approve/answer controls for them because `elicitationRouter` is a
 * single-slot, process-wide singleton and can only resolve elicitations for
 * sessions this process itself owns. Every other session discovered on disk
 * ("foreign") is attach-only: the UI can tail its ledger and render it
 * read-only, but any approve button for it could never resolve. Getting the
 * owned/foreign discriminator wrong means rendering controls that silently
 * hang forever — so `owned` membership is authoritative and is never
 * inferred from disk state.
 *
 * @module web-server/session-source
 */

import * as fsp from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import { getSessionLedgerPath, getSessionsDir, isSafeLedgerSessionId } from '../paths.js';
import { readLedger } from '../agent/session-ledger.js';
import { readLivePresenceFiles } from '../agent/awareness/presence.js';
import { isPreamble, extractUserContent, extractPreDrainUserContent, isPreDrainPreamble } from '../agent/session/preamble-strip.js';
import { readSidecarNameInfo } from './session-name-head.js';
import { readSessionMeta } from '../agent/session/session-meta.js';

export type WebSessionMode = 'live' | 'attached' | 'readonly';

/** One agent session as the web UI's session list can render it. */
export interface WebSessionSummary {
  id: string;
  /**
   * 'live' iff `id` was a member of the `owned` set passed to {@link listWebSessions};
   * 'attached' for an alive foreign REPL whose presence advertises `attachSocket`
   * (driven through the attach socket); everything else 'readonly'.
   */
  mode: WebSessionMode;
  cwd?: string;
  /** Originating surface if known (cli/telegram/daemon). */
  surface?: string;
  /** ISO 8601 timestamp — the session ledger file's mtime. */
  updatedAt?: string;
  /**
   * The session's sidecar `name` (the same name `/resume` lists and `/name`
   * sets) when it has one; otherwise the first user message, truncated to
   * ~80 chars.
   */
  title?: string;
  /**
   * True when `title` is a name the user chose (`/name`): surfaces show it
   * verbatim. Absent when it was derived (an auto slug or the first message),
   * which a surface may humanize for display.
   */
  titleExplicit?: boolean;
  /** Liveness from presence records. Set for foreign sessions only. */
  alive?: boolean;
  /**
   * A turn is in flight. Owned sessions: the owner's turn count. Foreign
   * ones: the turn state their process publishes, and absent when it does not,
   * so a client can tell "idle" from "unknown".
   */
  busy?: boolean;
  /** Owned sessions: the newest turn ended in an error. Absent when unknown. */
  lastTurnFailed?: boolean;
  /** The model the session was started with (from the ledger meta record or sidecar). */
  model?: string;
}

/** ~80-char cap on derived titles — matches {@link WebSessionSummary.title}. */
const TITLE_MAX_LEN = 80;

/**
 * How many leading ledger records to inspect when deriving `cwd`/`surface`/
 * `title`. The `meta` record is written once at ledger-open time (first line
 * in practice) and the first `user` turn typically follows within a handful
 * of records, so this window is generous without ever reading an entire
 * ledger just to build a list-row preview — ledgers can grow arbitrarily
 * large over a long session.
 */
const HEAD_RECORD_SCAN_LIMIT = 20;

function truncateTitle(text: string): string {
  const flat = text.trim().replace(/\s+/g, ' ');
  return flat.length > TITLE_MAX_LEN ? `${flat.slice(0, TITLE_MAX_LEN)}…` : flat;
}

/**
 * Best-effort identity read: `cwd`/`surface`/`model` from session-meta.json
 * (O(1)) when present, falling back to a head-of-ledger scan for pre-sidecar
 * sessions. `title` always comes from the ledger `user` record (session-meta
 * does not store it). Stops the ledger scan once both `title`, `cwd`, and
 * `model` are found, or after {@link HEAD_RECORD_SCAN_LIMIT} records.
 *
 * Never throws. `readLedger` re-throws non-ENOENT filesystem errors (e.g. a
 * permission error), and a session's ledger content can be malformed or
 * truncated — either way this returns whatever was gathered before the
 * failure (possibly nothing) rather than failing the caller's whole listing.
 */
async function readLedgerHead(
  sessionId: string,
): Promise<{ cwd?: string; surface?: string; title?: string; model?: string }> {
  const out: { cwd?: string; surface?: string; title?: string; model?: string } = {};

  // Fast path: read identity fields from the sidecar (#4429). Pre-sidecar
  // sessions return null and fall through to the JSONL scan below.
  const sideMeta = readSessionMeta(sessionId);
  if (sideMeta !== null) {
    if (sideMeta.cwd !== undefined) out.cwd = sideMeta.cwd;
    if (sideMeta.surface !== undefined) out.surface = sideMeta.surface;
    out.model = sideMeta.model;
  }

  // Always scan the ledger for `title` (not stored in session-meta). `cwd`
  // and `surface` are optional on SessionMeta so a sidecar may provide `model`
  // only — the ledger `meta` record backfills whatever fields are still absent.
  // All guards use live `out` field checks (not snapshot consts) so the break
  // condition and the assignment guards are consistent: once a field is set it
  // is never overwritten by a later record.
  try {
    let seen = 0;
    for await (const rec of readLedger(sessionId)) {
      seen += 1;
      if (rec.kind === 'meta' && (out.cwd === undefined || out.surface === undefined || out.model === undefined)) {
        if (out.cwd === undefined && rec.cwd !== undefined) out.cwd = rec.cwd;
        if (out.surface === undefined && rec.surface !== undefined) out.surface = rec.surface;
        if (out.model === undefined && rec.model !== undefined) out.model = rec.model;
      } else if (rec.kind === 'user' && out.title === undefined) {
        // Prefer `input` (the caller's own message, recorded when framework
        // context was prepended). Older ledgers lack it, so fall back to
        // `text`, which concatenates the plugin preamble, bridge context,
        // and the real user message. Skipping the whole record (the
        // pre-2026-09 behavior) left every plugin session untitled; instead,
        // peel the preamble and extract whatever the user actually typed.
        // `input` is recorded before the drain, so it can hold no harness
        // envelope; only `text` gets the envelope strategy.
        const content = rec.input !== undefined
          ? (isPreDrainPreamble(rec.input) ? extractPreDrainUserContent(rec.input) : rec.input)
          : (isPreamble(rec.text) ? extractUserContent(rec.text) : rec.text);
        if (content) out.title = truncateTitle(content);
        // If extraction returned nothing (pure-boilerplate record), fall
        // through and let a subsequent user record supply the title.
      }
      if (out.title !== undefined && out.cwd !== undefined && out.model !== undefined) break;
      if (seen >= HEAD_RECORD_SCAN_LIMIT) break;
    }
  } catch {
    // Malformed/partial/unreadable ledger — degrade to whatever was
    // gathered so far. This entry must not take down the whole listing.
  }
  return out;
}

/**
 * Scan the sessions dir for subdirectories holding an `events.jsonl` ledger,
 * returning `id -> ledger mtime` for every one that is readable.
 *
 * Never throws: an unreadable sessions root, a directory entry whose name
 * fails the session-id safety check, or a per-entry stat failure all degrade
 * to "not a listable session" rather than aborting the scan.
 */
async function scanLedgerSessions(): Promise<Map<string, Date>> {
  const found = new Map<string, Date>();
  let entries: Dirent[];
  try {
    entries = await fsp.readdir(getSessionsDir(), { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !isSafeLedgerSessionId(entry.name)) continue;
    try {
      const stat = await fsp.stat(getSessionLedgerPath(entry.name));
      if (stat.isFile()) found.set(entry.name, stat.mtime);
    } catch {
      // No events.jsonl, or unreadable — not a listable session. Skip it.
    }
  }
  return found;
}

/**
 * Live-presence session ids, or `null` if presence could not be read at all
 * (e.g. a misconfigured AFK_HOME throwing before the read-dir try/catch in
 * `readPresenceFiles` is even reached). `null` tells the caller to leave
 * every foreign session's `alive` field undefined rather than guessing.
 */
async function readAliveIds(): Promise<{ alive: Set<string>; attachable: Set<string>; busy: Map<string, boolean> } | null> {
  try {
    const records = await readLivePresenceFiles();
    return {
      alive: new Set(records.map((r) => r.sessionId)),
      busy: new Map(records.flatMap((r) => (r.turnState === undefined ? [] : [[r.sessionId, r.turnState !== 'idle'] as const]))),
      attachable: new Set(records.filter((r) => typeof r.attachSocket === 'string' && r.attachSocket.length > 0 && typeof r.attachToken === 'string' && r.attachToken.length > 0).map((r) => r.sessionId)),
    };
  } catch {
    return null;
  }
}

/**
 * Rank for a session with no `updatedAt`. An owned (`live`) session without a
 * ledger was created moments ago and has not run its first turn, so it is the
 * NEWEST thing in the list and sorts first; anything else without a timestamp
 * is unknown-age and sorts last.
 */
function undatedRank(s: WebSessionSummary): number {
  return s.mode === 'live' ? -1 : 1;
}

/**
 * Newest-first comparator. Brand-new owned sessions (no ledger yet) sort
 * first; other sessions with no `updatedAt` sort last, stably.
 */
function compareByUpdatedAtDesc(a: WebSessionSummary, b: WebSessionSummary): number {
  if (a.updatedAt === undefined && b.updatedAt === undefined) return undatedRank(a) - undatedRank(b);
  if (a.updatedAt === undefined) return undatedRank(a);
  if (b.updatedAt === undefined) return -undatedRank(b);
  if (a.updatedAt > b.updatedAt) return -1;
  if (a.updatedAt < b.updatedAt) return 1;
  return 0;
}

/**
 * Default cap on foreign sessions returned by {@link listWebSessions}.
 * Sized for a sidebar, not an archive browser.
 */
export const DEFAULT_SESSION_LIMIT = 100;

/**
 * Enumerate agent sessions the web UI can show.
 *
 * `limit` caps how many FOREIGN (on-disk) sessions are returned, newest first;
 * owned sessions are always included regardless. A long-lived install
 * accumulates tens of thousands of session dirs, and an uncapped listing is
 * both slow and useless in a sidebar.
 *
 * `owned` are session ids created inside this process: they get
 * `mode: 'live'` (full duplex — elicitations can resolve here). Every other
 * session id — whether discovered on disk or absent from it — is
 * `mode: 'readonly'` (attach-only via ledger tail). Sorted newest-first by
 * `updatedAt`.
 *
 * Fully defensive: a malformed, partial, or unreadable ledger, a stat/scan
 * failure, or an unreadable presence directory degrades that one entry's
 * fields (or the `alive` annotation) — it never fails the whole listing.
 */
export async function listWebSessions(
  owned: Set<string>,
  limit: number = DEFAULT_SESSION_LIMIT,
): Promise<WebSessionSummary[]> {
  const [onDisk, aliveIds] = await Promise.all([scanLedgerSessions(), readAliveIds()]);

  // Invariant: select BEFORE reading ledger heads, not after. Head-reading is a
  // file open per session; ordering by the mtime already gathered during the
  // cheap stat scan and truncating first turns an O(all sessions) cost into
  // O(limit). On a real machine this is the difference between ~810ms and a
  // 2.4MB payload (10.5k sessions) and a few ms — and the history only grows.
  // Owned sessions are exempt from the cap: they are live and always listable.
  const ownedIds = [...owned];
  const foreignIds = [...onDisk.keys()]
    .filter((id) => !owned.has(id))
    .sort((a, b) => {
      const at = onDisk.get(a)?.getTime() ?? 0;
      const bt = onDisk.get(b)?.getTime() ?? 0;
      return bt - at;
    })
    .slice(0, Math.max(0, limit));

  const ids = new Set<string>([...ownedIds, ...foreignIds]);

  const summaries = await Promise.all(
    [...ids].map(async (id): Promise<WebSessionSummary> => {
      const mode: WebSessionMode = owned.has(id) ? 'live' : aliveIds?.attachable.has(id) ? 'attached' : 'readonly';
      const [head, sidecar] = await Promise.all([readLedgerHead(id), readSidecarNameInfo(id)]);
      const mtime = onDisk.get(id);

      const summary: WebSessionSummary = { id, mode };
      if (head.cwd !== undefined) summary.cwd = head.cwd;
      if (head.surface !== undefined) summary.surface = head.surface;
      const title = sidecar.name ?? head.title;
      if (title !== undefined) summary.title = title;
      if (sidecar.name !== undefined && sidecar.explicit) summary.titleExplicit = true;
      if (mtime !== undefined) summary.updatedAt = mtime.toISOString();
      if (mode !== 'live' && aliveIds !== null) summary.alive = aliveIds.alive.has(id);
      const busy = mode === 'live' ? undefined : aliveIds?.busy.get(id);
      if (busy !== undefined) summary.busy = busy;
      const model = head.model;
      if (model !== undefined) summary.model = model;
      return summary;
    }),
  );

  summaries.sort(compareByUpdatedAtDesc);
  return summaries;
}
