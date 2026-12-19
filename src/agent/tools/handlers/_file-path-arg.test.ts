import { describe, expect, it } from 'vitest';
import { filePathArgWithPathAlias } from './_file-path-arg.js';
import { extractCandidatePath } from '../hooks/path-approval-hook.js';
import { extractDeniedReadPath } from '../denial-circuit-breaker.js';

describe('filePathArgWithPathAlias', () => {
  it('returns file_path when present', () => {
    expect(filePathArgWithPathAlias({ file_path: '/a' })).toBe('/a');
  });

  it('falls back to a string path when file_path is absent', () => {
    expect(filePathArgWithPathAlias({ path: '/b', limit: 5 })).toBe('/b');
  });

  it('file_path wins over path, even when file_path has the wrong type', () => {
    expect(filePathArgWithPathAlias({ file_path: '/a', path: '/b' })).toBe('/a');
    expect(filePathArgWithPathAlias({ file_path: 42, path: '/b' })).toBe(42);
    expect(filePathArgWithPathAlias({ file_path: null, path: '/b' })).toBeNull();
  });

  it('ignores a non-string path', () => {
    expect(filePathArgWithPathAlias({ path: 42 })).toBeUndefined();
    expect(filePathArgWithPathAlias({})).toBeUndefined();
  });
});

// The handler, the approval hook and the denial message must agree on which
// key names the file. If the hook ignored `path`, it would skip a call that
// read_file then executes.
describe('read_file path alias is seen by every layer', () => {
  it('path-approval hook extracts the aliased path', () => {
    expect(extractCandidatePath('read_file', { path: '/outside/secret.txt' })).toBe('/outside/secret.txt');
  });

  it('path-approval hook still prefers file_path', () => {
    expect(extractCandidatePath('read_file', { file_path: '/a', path: '/b' })).toBe('/a');
  });

  it('the alias is not extended to write tools', () => {
    expect(extractCandidatePath('write_file', { path: '/b' })).toBeUndefined();
    expect(extractCandidatePath('edit_file', { path: '/b' })).toBeUndefined();
  });

  it('denial circuit breaker names the aliased path', () => {
    expect(extractDeniedReadPath({ id: 't1', name: 'read_file', input: { path: '/outside/x' }, signal: new AbortController().signal })).toBe('/outside/x');
  });
});
