/**
 * Default tool handler registry.
 *
 * Builds a `Map<string, ToolHandler>` wiring every built-in tool name to its
 * handler function. The `SessionToolDispatcher` uses this map for routing.
 *
 * @module agent/tools/handlers
 */

import type { ToolHandler } from '../types.js';
import { bashHandler, createBashHandler } from './bash.js';
import { createArtifactHandlers } from './artifact.js';
import { readFileHandler, createReadFileHandler } from './read-file.js';
import { extractDocumentHandler, createExtractDocumentHandler } from './extract-document.js';
import { writeFileHandler, createWriteFileHandler } from './write-file.js';
import { editFileHandler, createEditFileHandler } from './edit-file.js';
import { globHandler, createGlobHandler } from './glob.js';
import { grepHandler, createGrepHandler } from './grep.js';
import { listDirectoryHandler, createListDirectoryHandler } from './list-directory.js';
import { sendTelegramHandler } from './send-telegram.js';
import { webScrapeHandler } from './web-scrape.js';
import { webRequestHandler } from './web-request.js';
import { imageGenerateHandler } from './image-generate.js';
import { imageEditHandler, createImageEditHandler } from './image-edit.js';
import { viewImageHandler, createViewImageHandler } from './view-image.js';
import {
  createScheduleHandler,
  updateScheduleHandler,
  listSchedulesHandler,
  getScheduleHistoryHandler,
  cancelScheduleHandler,
} from './schedules.js';
import { createTerminalFontSizeHandler, terminalFontSizeHandler } from './terminal-font-size.js';
import { createWorktreeHandler } from './worktree.js';
import { configGetHandler, configSetHandler } from './config-ops.js';
import { readWitnessHandler, searchWitnessHandler } from './witness.js';
import { readJournalHandler } from './journal.js';
// below for trivial re-enable.
import { askQuestionHandler } from './ask-question.js';
// Browser-control handlers. The provider behind them lazy-loads Playwright on
// first invocation — see `src/browser/registry.ts`. Users who never call a
// browser tool never load chromium or the playwright package.
import { browserOpenHandler } from './browser-open.js';
import { desktopScreenshotHandler } from './desktop-screenshot.js';
import { desktopMouseMoveHandler } from './desktop-mouse-move.js';
import { desktopMouseClickHandler } from './desktop-mouse-click.js';
import { desktopMouseDragHandler } from './desktop-mouse-drag.js';
import { desktopScrollHandler } from './desktop-scroll.js';
import { desktopKeyHandler } from './desktop-key.js';
import { desktopTypeHandler } from './desktop-type.js';
import { desktopCursorPositionHandler } from './desktop-cursor-position.js';
import { browserObserveHandler } from './browser-observe.js';
import { browserActHandler } from './browser-act.js';
import { browserScreenshotHandler } from './browser-screenshot.js';
import { browserCloseHandler } from './browser-close.js';
import { waitForHandler } from './wait-for.js';
import { patchApplyHandler, createPatchApplyHandler } from './patch-apply.js';
import { testRunHandler } from './test-run.js';
import { getFacetHandler } from './get-facet.js';
import { jsonQueryHandler, createJsonQueryHandler } from './json-query.js';
import { modelCompleteHandler, createModelCompleteHandler } from './model-complete.js';
import { remoteAgentHandler } from './remote-agent.js';
import {
  clipboardWriteHandler,
  clipboardReadHandler,
  createClipboardWriteHandler,
  createClipboardReadHandler,
} from './clipboard.js';
import { listSessionsHandler, sendToSessionHandler } from './peer.js';
import { createGitReadHandler } from './git-read.js';
import { isReadOnlyGitToolEnabled, GIT_READ_TOOL_NAME } from '../readonly-git-surface.js';
import { createCodeSymbolsHandler, LSP_SYMBOLS_TOOL_NAME } from '../lsp-symbols-surface.js';
import { createCliToolHandlers } from '../cli-adapter/handler-factory.js';
import { GMAIL_MANIFEST } from '../cli-adapter/manifests/gmail.js';

/**
 * Build the built-in tool handler map for a session.
 *
 * @param permissionMode - The session's permission mode. When supplied,
 *   the bash handler is created with the correct mode via closure so that
 *   concurrent sessions with different modes do not clobber each other's
 *   state through `process.env`.
 * @param cwd - The session's working directory (typically a worktree path
 *   from `afk interactive -w`). When supplied, bash/grep spawn child
 *   processes with this cwd, and glob/grep use it as the default search
 *   path when the model omits one. read_file/write_file/edit_file/
 *   list_directory close over it as their last resolve-base tier (issue
 *   #434), so a context-less invocation still anchors and confines relative
 *   paths to this tree instead of the host launch dir. Without this,
 *   concurrent sessions in different worktrees all spawn against the host's
 *   `process.cwd()` — causing `git stash`, `git checkout`, etc. to clobber
 *   each other. The Node process's `process.cwd()` is never mutated.
 */
export function createBuiltinHandlers(
  permissionMode?: string,
  cwd?: string,
): Map<string, ToolHandler> {
  const bash = permissionMode !== undefined
    ? createBashHandler(permissionMode, cwd)
    : (cwd !== undefined ? createBashHandler('default', cwd) : bashHandler);
  const glob = cwd !== undefined ? createGlobHandler(cwd) : globHandler;
  const grep = cwd !== undefined ? createGrepHandler(cwd) : grepHandler;
  // read/write/edit/list close over cwd as their resolve-base fallback tier
  // (issue #434) — parity with glob/grep. No-op on the dispatcher path, where
  // context.resolveBase already carries this same value.
  const readFile = cwd !== undefined ? createReadFileHandler(cwd) : readFileHandler;
  const viewImage = cwd !== undefined ? createViewImageHandler(cwd) : viewImageHandler;
  const extractDocument = cwd !== undefined ? createExtractDocumentHandler(cwd) : extractDocumentHandler;
  const writeFile = cwd !== undefined ? createWriteFileHandler(cwd) : writeFileHandler;
  const editFile = cwd !== undefined ? createEditFileHandler(cwd) : editFileHandler;
  const listDirectory = cwd !== undefined ? createListDirectoryHandler(cwd) : listDirectoryHandler;
  const terminalFontSize = createTerminalFontSizeHandler();
  const worktree = createWorktreeHandler(cwd);
  const patchApply = cwd !== undefined ? createPatchApplyHandler(cwd) : patchApplyHandler;
  const jsonQuery = cwd !== undefined ? createJsonQueryHandler(cwd) : jsonQueryHandler;
  const modelComplete = cwd !== undefined ? createModelCompleteHandler(cwd) : modelCompleteHandler;
  const handlers = new Map<string, ToolHandler>([
    ['bash', bash],
    ['read_file', readFile],
    ['view_image', viewImage],
    ['extract_document', extractDocument],
    ['write_file', writeFile],
    ['edit_file', editFile],
    ['glob', glob],
    ['grep', grep],
    ['list_directory', listDirectory],
    ['send_telegram', sendTelegramHandler],
    ['web_scrape', webScrapeHandler],
    ['web_request', webRequestHandler],
    ['image_generate', imageGenerateHandler],
    ['image_edit', imageEditHandler],
    ['create_schedule', createScheduleHandler],
    ['update_schedule', updateScheduleHandler],
    ['list_schedules', listSchedulesHandler],
    ['get_schedule_history', getScheduleHistoryHandler],
    ['cancel_schedule', cancelScheduleHandler],
    ['read_witness', readWitnessHandler],
    ['search_witness', searchWitnessHandler],
    ['read_journal', readJournalHandler],
    ['worktree', worktree],
    ['terminal_font_size', terminalFontSize],
    ['config_get', configGetHandler],
    ['config_set', configSetHandler],
    ['ask_question', askQuestionHandler],
    ['wait_for', waitForHandler],
    ['browser_open', browserOpenHandler],
    ['desktop_screenshot', desktopScreenshotHandler],
    ['desktop_mouse_move', desktopMouseMoveHandler],
    ['desktop_mouse_click', desktopMouseClickHandler],
    ['desktop_mouse_drag', desktopMouseDragHandler],
    ['desktop_scroll', desktopScrollHandler],
    ['desktop_key', desktopKeyHandler],
    ['desktop_type', desktopTypeHandler],
    ['desktop_cursor_position', desktopCursorPositionHandler],
    ['browser_observe', browserObserveHandler],
    ['browser_act', browserActHandler],
    ['browser_screenshot', browserScreenshotHandler],
    ['browser_close', browserCloseHandler],
    ['patch_apply', patchApply],
    ['test_run', testRunHandler],
    ['get_facet', getFacetHandler],
    ['json_query', jsonQuery],
    ['model_complete', modelComplete],
    ['remote_agent', remoteAgentHandler],
    ['clipboard_write', clipboardWriteHandler],
    ['clipboard_read', clipboardReadHandler],
    ['list_sessions', listSessionsHandler],
    ['send_to_session', sendToSessionHandler],
  ]);
  for (const [name, handler] of createArtifactHandlers({ cwd })) handlers.set(name, handler);
  // Gmail / CLI-adapter tools
  for (const [name, handler] of createCliToolHandlers(GMAIL_MANIFEST)) {
    handlers.set(name, handler);
  }
  // Opt-in structured read-only git tool (#3754); absent unless AFK_READONLY_GIT_TOOL is on.
  if (isReadOnlyGitToolEnabled()) handlers.set(GIT_READ_TOOL_NAME, createGitReadHandler(cwd));
  // Opt-in LSP symbol lookup (#3904 phase 2); absent unless AFK_LSP_DIAGNOSTICS is on.
  const codeSymbolsHandler = createCodeSymbolsHandler(cwd);
  if (codeSymbolsHandler) handlers.set(LSP_SYMBOLS_TOOL_NAME, codeSymbolsHandler);
  return handlers;
}

export {
  bashHandler,
  readFileHandler,
  extractDocumentHandler,
  writeFileHandler,
  editFileHandler,
  globHandler,
  grepHandler,
  listDirectoryHandler,
  sendTelegramHandler,
  webScrapeHandler,
  webRequestHandler,
  imageGenerateHandler,
  imageEditHandler,
  createImageEditHandler,
  viewImageHandler,
  createViewImageHandler,
  createScheduleHandler,
  updateScheduleHandler,
  listSchedulesHandler,
  getScheduleHistoryHandler,
  cancelScheduleHandler,
  terminalFontSizeHandler,
  createWorktreeHandler,
  configGetHandler,
  configSetHandler,
  askQuestionHandler,
  waitForHandler,
  patchApplyHandler,
  desktopScreenshotHandler,
  desktopMouseMoveHandler,
  desktopMouseClickHandler,
  desktopMouseDragHandler,
  desktopScrollHandler,
  desktopKeyHandler,
  desktopTypeHandler,
  desktopCursorPositionHandler,
  browserOpenHandler,
  browserObserveHandler,
  browserActHandler,
  browserScreenshotHandler,
  browserCloseHandler,
  testRunHandler,
  getFacetHandler,
  jsonQueryHandler,
  modelCompleteHandler,
  remoteAgentHandler,
  createJsonQueryHandler,
  clipboardWriteHandler,
  clipboardReadHandler,
  createClipboardWriteHandler,
  createClipboardReadHandler,
  listSessionsHandler,
  sendToSessionHandler,
  readJournalHandler,
};
