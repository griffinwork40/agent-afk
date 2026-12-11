/**
 * Unit tests for the tool-call classifier.
 */

import { describe, it, expect } from 'vitest';
import { classifyToolCall } from './classifier.js';

// ---------------------------------------------------------------------------
// Always-external tools
// ---------------------------------------------------------------------------

describe('classifyToolCall — always-external tools', () => {
  it('send_telegram is always external', () => {
    const c = classifyToolCall('send_telegram', { message: 'hi' });
    expect(c.isExternal).toBe(true);
    expect(c.operationType).toBe('send_telegram');
  });

  it('remote_agent is always external', () => {
    const c = classifyToolCall('remote_agent', { host: 'box', prompt: 'do something' });
    expect(c.isExternal).toBe(true);
    expect(c.operationType).toBe('remote_agent');
  });

  it('remote_agent with a lost connection is still external (isError result recorded as unknown)', () => {
    // The post-hook sees isError=true from a dropped-connection outcome and
    // records status='unknown'. Verify the classifier marks it external so the
    // hook layer is reached at all.
    const c = classifyToolCall('remote_agent', { host: 'box', prompt: 'do something', resume: 'abc-123' });
    expect(c.isExternal).toBe(true);
    expect(c.operationType).toBe('remote_agent');
  });

  it('mcp__ prefixed tools are external', () => {
    const c = classifyToolCall('mcp__github__create_issue', {});
    expect(c.isExternal).toBe(true);
    expect(c.operationType).toBe('mcp_write:mcp__github__create_issue');
  });

  it('MCP__ prefixed tools are external (uppercase)', () => {
    const c = classifyToolCall('MCP__someserver__write', {});
    expect(c.isExternal).toBe(true);
    expect(c.operationType).toBe('mcp_write:MCP__someserver__write');
  });

  it('artifact_publish is always external (durable store write)', () => {
    const c = classifyToolCall('artifact_publish', { content: 'hello', media_type: 'text/plain' });
    expect(c.isExternal).toBe(true);
    expect(c.operationType).toBe('artifact_publish');
  });

  it('artifact_publish with identical args produces the same operationType (idempotency-key collision path)', () => {
    // Two calls with the same input must classify identically so the hook layer
    // can detect the collision and block or warn on the duplicate.
    const args = { content: 'hello', media_type: 'text/plain', retention: 'session' };
    const c1 = classifyToolCall('artifact_publish', args);
    const c2 = classifyToolCall('artifact_publish', args);
    expect(c1.isExternal).toBe(true);
    expect(c2.isExternal).toBe(true);
    expect(c1.operationType).toBe(c2.operationType);
  });

  it('image_generate is always external (paid OpenAI API call)', () => {
    const c = classifyToolCall('image_generate', { prompt: 'a cat', model: 'gpt-image-1' });
    expect(c.isExternal).toBe(true);
    expect(c.operationType).toBe('image_generate');
  });

  it('image_edit is always external (paid OpenAI API call)', () => {
    const c = classifyToolCall('image_edit', { prompt: 'make it blue', image_paths: ['/tmp/img.png'] });
    expect(c.isExternal).toBe(true);
    expect(c.operationType).toBe('image_edit');
  });
});

// ---------------------------------------------------------------------------
// Bash — external patterns
// ---------------------------------------------------------------------------

describe('classifyToolCall — bash external patterns', () => {
  it('gh pr create is external', () => {
    const c = classifyToolCall('bash', { command: 'gh pr create --title "My PR"' });
    expect(c.isExternal).toBe(true);
    expect(c.operationType).toBe('bash_external');
  });

  it('gh issue create is external', () => {
    const c = classifyToolCall('bash', { command: 'gh issue create --title "Bug"' });
    expect(c.isExternal).toBe(true);
  });

  it('gh release create is external', () => {
    const c = classifyToolCall('bash', { command: 'gh release create v1.0.0' });
    expect(c.isExternal).toBe(true);
  });

  it('git push is external', () => {
    const c = classifyToolCall('bash', { command: 'git push origin main' });
    expect(c.isExternal).toBe(true);
  });

  it('git push --force is external', () => {
    const c = classifyToolCall('bash', { command: 'git push --force origin my-branch' });
    expect(c.isExternal).toBe(true);
  });

  it('curl POST is external', () => {
    const c = classifyToolCall('bash', { command: 'curl -X POST https://api.example.com/webhook -d \'{"event":"test"}\'' });
    expect(c.isExternal).toBe(true);
  });

  it('curl --data is external', () => {
    const c = classifyToolCall('bash', { command: 'curl --data \'payload\' https://api.example.com/' });
    expect(c.isExternal).toBe(true);
  });

  it('curl -XPOST (no space) is external', () => {
    const c = classifyToolCall('bash', { command: 'curl -XPOST https://api.example.com/hook' });
    expect(c.isExternal).toBe(true);
  });

  it('curl --request POST is external', () => {
    const c = classifyToolCall('bash', { command: 'curl --request POST https://api.example.com/submit' });
    expect(c.isExternal).toBe(true);
  });

  it('curl -F (multipart form) is external', () => {
    const c = classifyToolCall('bash', { command: 'curl -F file=@photo.jpg https://api.example.com/upload' });
    expect(c.isExternal).toBe(true);
  });

  it('pnpm publish is external', () => {
    const c = classifyToolCall('bash', { command: 'pnpm publish --access public' });
    expect(c.isExternal).toBe(true);
  });

  it('npm publish is external', () => {
    const c = classifyToolCall('bash', { command: 'npm publish' });
    expect(c.isExternal).toBe(true);
  });

  it('docker push is external', () => {
    const c = classifyToolCall('bash', { command: 'docker push myimage:latest' });
    expect(c.isExternal).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Bash — NOT external
// ---------------------------------------------------------------------------

describe('classifyToolCall — bash not external', () => {
  it('git commit is not external', () => {
    const c = classifyToolCall('bash', { command: 'git commit -m "feat: add tests"' });
    expect(c.isExternal).toBe(false);
  });

  it('git status is not external', () => {
    const c = classifyToolCall('bash', { command: 'git status' });
    expect(c.isExternal).toBe(false);
  });

  it('ls command is not external', () => {
    const c = classifyToolCall('bash', { command: 'ls -la' });
    expect(c.isExternal).toBe(false);
  });

  it('curl GET (no -d / -X POST) is not external', () => {
    const c = classifyToolCall('bash', { command: 'curl https://api.example.com/status' });
    expect(c.isExternal).toBe(false);
  });

  it('pnpm test is not external', () => {
    const c = classifyToolCall('bash', { command: 'pnpm test' });
    expect(c.isExternal).toBe(false);
  });

  it('handles missing command field gracefully', () => {
    const c = classifyToolCall('bash', { notCommand: 'foo' });
    expect(c.isExternal).toBe(false);
  });

  it('handles null input gracefully', () => {
    const c = classifyToolCall('bash', null);
    expect(c.isExternal).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// browser_act
// ---------------------------------------------------------------------------

describe('classifyToolCall — browser_act', () => {
  it('click is external', () => {
    const c = classifyToolCall('browser_act', { action: 'click', target: { kind: 'semantic', text: 'Submit' } });
    expect(c.isExternal).toBe(true);
    expect(c.operationType).toBe('browser_act_external');
  });

  it('fill is external', () => {
    const c = classifyToolCall('browser_act', { action: 'fill', target: { kind: 'semantic', text: 'Email' }, value: 'test@example.com' });
    expect(c.isExternal).toBe(true);
  });

  it('scroll_to is not external', () => {
    const c = classifyToolCall('browser_act', { action: 'scroll_to', target: { kind: 'semantic', text: 'Footer' } });
    expect(c.isExternal).toBe(false);
  });

  it('hover is not external', () => {
    const c = classifyToolCall('browser_act', { action: 'hover', target: { kind: 'semantic', text: 'Menu' } });
    expect(c.isExternal).toBe(false);
  });

  it('wait_for is not external', () => {
    const c = classifyToolCall('browser_act', { action: 'wait_for', target: { kind: 'semantic', text: 'Spinner' } });
    expect(c.isExternal).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Read/write/shell tools — not external
// ---------------------------------------------------------------------------

describe('classifyToolCall — web_request', () => {
  it.each(['POST', 'PATCH', 'PUT', 'DELETE', 'post'])('%s is external', (method) => {
    expect(classifyToolCall('web_request', { method, url: 'https://example.test' })).toEqual({
      isExternal: true, operationType: 'web_request_mutation',
    });
  });
  it.each(['GET', 'HEAD', 'OPTIONS'])('%s is read-only', (method) => {
    expect(classifyToolCall('web_request', { method }).isExternal).toBe(false);
  });
});

describe('classifyToolCall — non-external tools', () => {
  it('read_file is not external', () => {
    expect(classifyToolCall('read_file', { file_path: '/tmp/foo.ts' }).isExternal).toBe(false);
  });

  it('write_file is not external', () => {
    expect(classifyToolCall('write_file', { file_path: '/tmp/foo.ts', content: '' }).isExternal).toBe(false);
  });

  it('edit_file is not external', () => {
    expect(classifyToolCall('edit_file', {}).isExternal).toBe(false);
  });

  it('glob is not external', () => {
    expect(classifyToolCall('glob', { pattern: '**/*.ts' }).isExternal).toBe(false);
  });

  it('agent is not external', () => {
    expect(classifyToolCall('agent', { prompt: 'do something' }).isExternal).toBe(false);
  });

  it('unknown tool is not external', () => {
    expect(classifyToolCall('some_custom_tool', {}).isExternal).toBe(false);
  });
});
