import { describe, expect, it } from 'vitest';
import {
  appendAssistant, buildNarrationUser, emptyEvidence, pushTool, redactNarrationText,
  validateNarration, NARRATE_TOOL_INPUT_MAX,
} from './narration-context.js';
import { NARRATE_SCAN_MAX } from './narration-redact.js';

// A realistic-looking PEM body: 64-char base64 lines of mixed case and digits.
const PEM_LINE = 'MIIEowIBAAKCAQEAx9Jq3Lk2Rz8VbT4nWp7Hy1Qe5Ud6Mf0Gc9Sa2Xt3Ko4Pi5Lu';
const PEM_BODY = Array.from({ length: 6 }, (_, i) => PEM_LINE.slice(i) + PEM_LINE.slice(0, i)).join('\n');
const PEM = `-----BEGIN RSA PRIVATE KEY-----\n${PEM_BODY}\n-----END RSA PRIVATE KEY-----`;

/** True when any 8-char window of `secret` appears in `msg`. */
function leaks(msg: string, secret: string): boolean {
  for (let i = 0; i + 8 <= secret.length; i++) {
    if (msg.includes(secret.slice(i, i + 8))) return true;
  }
  return false;
}

describe('narration redaction at window edges (A1)', () => {
  it('PEM block whose BEGIN line is cut off at the head of the assistant window', () => {
    const ev = emptyEvidence('read the key');
    appendAssistant(ev, 'filler '.repeat(40) + PEM + ' then I will continue reading the rest of the configuration');
    const msg = buildNarrationUser(ev);
    expect(msg).not.toContain('BEGIN RSA');
    for (const line of PEM_BODY.split('\n')) expect(leaks(msg, line)).toBe(false);
  });

  it('PEM block whose END line is cut off by the tool-input bound', () => {
    const ev = emptyEvidence('x');
    const input = JSON.stringify({ path: 'k.pem', content: PEM + '\n' + 'padding '.repeat(80) });
    pushTool(ev, { id: 't1', name: 'write_file', input });
    const msg = buildNarrationUser(ev);
    for (const line of PEM_BODY.split('\n')) expect(leaks(msg, line)).toBe(false);
  });

  it('PEM block longer than the scan window is redacted to the cut edge', () => {
    const ev = emptyEvidence('x');
    const longBody = Array.from({ length: 60 }, () => PEM_LINE).join('\n');
    pushTool(ev, { id: 't1', name: 'write_file', input: '{"content":"-----BEGIN PRIVATE KEY-----\n' + longBody + '\n-----END PRIVATE KEY-----"}' });
    expect(leaks(buildNarrationUser(ev), PEM_LINE)).toBe(false);
  });

  it('sk-ant- token cut short by the tool-input bound', () => {
    const ev = emptyEvidence('x');
    const token = 'sk-ant-api03-Zx9Qw2Er7Ty4Ui1Op8As5Df3Gh6Jk';
    const prefix = '{"command":"echo' + ' '.repeat(NARRATE_TOOL_INPUT_MAX * 4 - 30) + ' ';
    pushTool(ev, { id: 't1', name: 'bash', input: prefix + token + '"}' });
    const msg = buildNarrationUser(ev);
    expect(msg).not.toContain('sk-ant');
    expect(leaks(msg, token.slice(7))).toBe(false);
  });

  it('ghp_ token whose prefix is cut off at the head of the assistant window', () => {
    const ev = emptyEvidence('x');
    const body = 'Ab1Cd2Ef3Gh4Ij5Kl6Mn7Op8Qr9St0Uv1Wx2Yz';
    // Whitespace collapses after redaction, so the fragment survives into the tail.
    appendAssistant(ev, 'see ghp_' + body + '\n'.repeat(480 - body.length + 6) + 'done');
    const msg = buildNarrationUser(ev);
    expect(leaks(msg, body)).toBe(false);
    expect(msg).toContain('done');
  });

  it('cuts at the scan window drop the partial token and an orphaned PEM tail', () => {
    const ev = emptyEvidence('x');
    const body = 'Ab1Cd2Ef3Gh4Ij5Kl6Mn7Op8Qr9St0Uv1Wx2Yz';
    appendAssistant(ev, 'ghp_' + body + ' ' + PEM.slice(0, 120));
    appendAssistant(ev, 'z'.repeat(NARRATE_SCAN_MAX - 30 - 120 - 10));
    // Fill until the window head lands inside the token and the PEM BEGIN line is gone.
    appendAssistant(ev, PEM.slice(120) + ' tail text');
    const msg = buildNarrationUser(ev);
    expect(leaks(msg, body)).toBe(false);
    for (const line of PEM_BODY.split('\n')) expect(leaks(msg, line)).toBe(false);
  });

  it('scrubs long opaque runs but keeps ordinary file paths', () => {
    const out = redactNarrationText('read /Users/someone/Projects/open_source/agent-afk/src/cli/narration/live-narrator.ts and Zx9Qw2Er7Ty4Ui1Op8As5Df3Gh6Jk2Lm');
    expect(out).toContain('/Users/someone/Projects/open_source/agent-afk/src/cli/narration/live-narrator.ts');
    expect(out).not.toContain('Zx9Qw2Er7Ty4Ui1Op8As5Df3Gh6Jk2Lm');
  });

  it('scrubs a long lowercase-hex token that sits in a URL path', () => {
    const hex = '3f2a9c0b7d1e4f6a8b5c2d9e0f1a3b4c5d6e7f80';
    const out = redactNarrationText(`curl https://hooks.example.com/services/${hex} -d ok`);
    expect(out).not.toContain(hex);
    expect(out).not.toContain(hex.slice(0, 12));
    expect(out).toContain('curl');
  });

  it('bounds the work per tool event for very large inputs', () => {
    const ev = emptyEvidence('x');
    pushTool(ev, { id: 't1', name: 'write_file', input: 'y '.repeat(100_000) });
    expect(ev.tools[0]?.input.length).toBeLessThanOrEqual(NARRATE_TOOL_INPUT_MAX * 4 + 1);
    appendAssistant(ev, 'w '.repeat(100_000));
    expect(ev.assistantTail.length).toBeLessThanOrEqual(NARRATE_SCAN_MAX);
  });
});

describe('narration reply redaction (A2)', () => {
  it('redacts secrets in the model reply before any sink sees it', () => {
    const token = 'sk-ant-api03-' + 'Zx9Qw2Er7Ty4Ui1Op8As5Df3Gh6Jk';
    const out = validateNarration(`Using ${token} to call the API`);
    expect(out).toBeDefined();
    expect(out).not.toContain(token);
    expect(out).not.toContain('Zx9Qw2Er');
  });
});
