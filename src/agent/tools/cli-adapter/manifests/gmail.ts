/**
 * Gmail manifest for the CLI adapter layer.
 *
 * Describes the five Gmail tools backed by the `gog` CLI:
 *   gmail_search, gmail_read, gmail_send, gmail_reply, gmail_forward
 *
 * The manifest is consumed by `buildCliToolSchemas` (schema-builder.ts) and
 * `createCliToolHandlers` (handler-factory.ts) to produce ready-to-use
 * AnthropicToolDef schemas and ToolHandler functions.
 *
 * @module agent/tools/cli-adapter/manifests/gmail
 */

import type { CliToolManifest } from '../types.js';

export const GMAIL_MANIFEST: CliToolManifest = {
  defaultBinary: '/opt/homebrew/bin/gog',
  entries: [
    // ── gmail_search ────────────────────────────────────────────────────────
    {
      name: 'gmail_search',
      description:
        "Search Gmail messages using Gmail query syntax (e.g. 'from:alice newer_than:7d has:attachment'). " +
        'Use each result’s account and message id together for reads, replies and forwards. Check failures before concluding no matches.',
      cmd: ['gmail', 'messages', 'search'],
      risk: 'read',
      forcedFlags: ['--json', '--results-only', '--wrap-untrusted', '--no-input'],
      args: {
        query: {
          type: 'string',
          description: 'Gmail search query string.',
          required: true,
          positional: true,
        },
        account: {
          type: 'string',
          description: "Approved email or alias (defaults to the configured account), or 'all' to search all approved mailboxes.",
          required: false,
        },
        max_results: {
          type: 'number',
          description: 'Maximum messages per mailbox (integer 1–100, default 10).',
          required: false,
          flag: '--max',
        },
      },
    },

    // ── gmail_read ──────────────────────────────────────────────────────────
    {
      name: 'gmail_read',
      description:
        'Read a Gmail message by ID. Returns full message content including headers and body.',
      cmd: ['gmail', 'get'],
      risk: 'read',
      forcedFlags: ['--json', '--no-input', '--wrap-untrusted'],
      args: {
        message_id: {
          type: 'string',
          description: 'Gmail message id from gmail_search, not a thread id.',
          required: true,
          positional: true,
        },
        account: {
          type: 'string',
          description: 'Source email or alias from gmail_search. Omit only to use the configured default.',
          required: false,
        },
        format: {
          type: 'string',
          description: "Message format: 'full' (default) includes body; 'metadata' returns headers only.",
          required: false,
          flag: '--format',
          default: 'full',
          enum: ['full', 'metadata'],
        },
      },
    },

    // ── gmail_send ──────────────────────────────────────────────────────────
    {
      name: 'gmail_send',
      description:
        'Send a new email. This is an IRREVERSIBLE action — the email is delivered immediately with no recall. ' +
        'Requires AFK_GMAIL_ALLOW_SEND=1.',
      cmd: ['gmail', 'send'],
      risk: 'send',
      forcedFlags: ['--json', '--no-input'],
      args: {
        to: {
          type: 'string',
          description: 'Recipient email address.',
          required: true,
          flag: '--to',
        },
        subject: {
          type: 'string',
          description: 'Email subject line.',
          required: true,
          flag: '--subject',
        },
        body: {
          type: 'string',
          description: 'Plain-text email body.',
          required: true,
          flag: '--body',
        },
        account: {
          type: 'string',
          description: 'Approved sender email or alias. Defaults to the configured account; requires send permission.',
          required: false,
        },
        cc: {
          type: 'string',
          description: 'CC recipient(s), comma-separated.',
          required: false,
          flag: '--cc',
        },
        bcc: {
          type: 'string',
          description: 'BCC recipient(s), comma-separated.',
          required: false,
          flag: '--bcc',
        },
      },
    },

    // ── gmail_reply ─────────────────────────────────────────────────────────
    {
      name: 'gmail_reply',
      description:
        'Reply to a Gmail message. This is an IRREVERSIBLE action — the reply is sent immediately. ' +
        'Requires AFK_GMAIL_ALLOW_SEND=1. Set reply_all=true to reply to all recipients.',
      cmd: ['gmail', 'reply'],
      risk: 'send',
      forcedFlags: ['--json', '--no-input'],
      args: {
        message_id: {
          type: 'string',
          description: 'ID of the Gmail message to reply to.',
          required: true,
          positional: true,
        },
        body: {
          type: 'string',
          description: 'Plain-text reply body.',
          required: true,
          flag: '--body',
        },
        account: {
          type: 'string',
          description: 'Source email or alias for this message. Required with multiple accounts, even with a default. Must have send permission.',
          required: false,
        },
        reply_all: {
          type: 'boolean',
          description: 'When true, replies to all recipients (uses gmail reply-all subcommand).',
          required: false,
          executorOnly: true,
        },
      },
    },

    // ── gmail_forward ───────────────────────────────────────────────────────
    {
      name: 'gmail_forward',
      description:
        'Forward a Gmail message. This is an IRREVERSIBLE action — the forward is sent immediately. ' +
        'Requires AFK_GMAIL_ALLOW_SEND=1.',
      cmd: ['gmail', 'forward'],
      risk: 'send',
      forcedFlags: ['--json', '--no-input'],
      args: {
        message_id: {
          type: 'string',
          description: 'ID of the Gmail message to forward.',
          required: true,
          positional: true,
        },
        to: {
          type: 'string',
          description: 'Forward recipient email address.',
          required: true,
          flag: '--to',
        },
        account: {
          type: 'string',
          description: 'Source email or alias for this message. Required with multiple accounts, even with a default. Must have send permission.',
          required: false,
        },
        note: {
          type: 'string',
          description: 'Optional introductory note prepended to the forwarded message.',
          required: false,
          flag: '--note',
        },
      },
    },
  ],
};
