/**
 * Tests for the Gmail manifest and schema builder.
 *
 * @module agent/tools/cli-adapter/manifests/gmail.test
 */

import { describe, it, expect } from 'vitest';
import { GMAIL_MANIFEST } from './gmail.js';
import { buildCliToolSchemas } from '../schema-builder.js';

describe('GMAIL_MANIFEST', () => {
  it('has exactly 5 tool entries', () => {
    expect(GMAIL_MANIFEST.entries).toHaveLength(5);
  });

  it('contains all expected tool names', () => {
    const names = GMAIL_MANIFEST.entries.map((e) => e.name);
    expect(names).toContain('gmail_search');
    expect(names).toContain('gmail_read');
    expect(names).toContain('gmail_send');
    expect(names).toContain('gmail_reply');
    expect(names).toContain('gmail_forward');
  });

  it('gmail_search has correct risk and forcedFlags', () => {
    const entry = GMAIL_MANIFEST.entries.find((e) => e.name === 'gmail_search')!;
    expect(entry.risk).toBe('read');
    expect(entry.forcedFlags).toContain('--json');
    expect(entry.forcedFlags).toContain('--results-only');
    expect(entry.forcedFlags).toContain('--wrap-untrusted');
    expect(entry.forcedFlags).toContain('--no-input');
  });

  it('gmail_send has risk=send', () => {
    const entry = GMAIL_MANIFEST.entries.find((e) => e.name === 'gmail_send')!;
    expect(entry.risk).toBe('send');
  });

  it('gmail_reply has reply_all boolean arg that is not positional', () => {
    const entry = GMAIL_MANIFEST.entries.find((e) => e.name === 'gmail_reply')!;
    const replyAllDef = entry.args['reply_all'];
    expect(replyAllDef).toBeDefined();
    expect(replyAllDef!.type).toBe('boolean');
    expect(replyAllDef!.positional).toBeUndefined();
    expect(replyAllDef!.required).toBe(false);
  });

  it('gmail_reply default cmd is reply (not reply-all)', () => {
    const entry = GMAIL_MANIFEST.entries.find((e) => e.name === 'gmail_reply')!;
    expect(entry.cmd).toEqual(['gmail', 'reply']);
  });

  it('gmail_forward requires to flag', () => {
    const entry = GMAIL_MANIFEST.entries.find((e) => e.name === 'gmail_forward')!;
    const toDef = entry.args['to'];
    expect(toDef).toBeDefined();
    expect(toDef!.required).toBe(true);
    expect(toDef!.flag).toBe('--to');
  });
});

describe('buildCliToolSchemas(GMAIL_MANIFEST)', () => {
  const schemas = buildCliToolSchemas(GMAIL_MANIFEST);

  it('produces 5 AnthropicToolDef objects', () => {
    expect(schemas).toHaveLength(5);
  });

  it('each schema has a valid input_schema with type object', () => {
    for (const schema of schemas) {
      expect(schema.input_schema.type).toBe('object');
      expect(schema.input_schema.properties).toBeDefined();
    }
  });

  it('gmail_search schema marks query as required', () => {
    const schema = schemas.find((s) => s.name === 'gmail_search')!;
    expect(schema.input_schema.required).toContain('query');
    expect(schema.input_schema.required).not.toContain('account');
  });

  it('gmail_search is concurrencySafe (read risk)', () => {
    const schema = schemas.find((s) => s.name === 'gmail_search')!;
    expect(schema.concurrencySafe).toBe(true);
  });

  it('gmail_send is not concurrencySafe (send risk)', () => {
    const schema = schemas.find((s) => s.name === 'gmail_send')!;
    expect(schema.concurrencySafe).toBe(false);
  });

  it('gmail_send riskClass is destructive', () => {
    const schema = schemas.find((s) => s.name === 'gmail_send')!;
    expect(schema.riskClass).toBe('destructive');
  });

  it('gmail_read format arg has enum values', () => {
    const schema = schemas.find((s) => s.name === 'gmail_read')!;
    const formatProp = (schema.input_schema.properties as Record<string, Record<string, unknown>>)['format'];
    expect(formatProp).toBeDefined();
    expect(formatProp!['enum']).toEqual(['full', 'metadata']);
  });

  it('gmail_send marks to, subject, body as required', () => {
    const schema = schemas.find((s) => s.name === 'gmail_send')!;
    expect(schema.input_schema.required).toContain('to');
    expect(schema.input_schema.required).toContain('subject');
    expect(schema.input_schema.required).toContain('body');
  });
});
