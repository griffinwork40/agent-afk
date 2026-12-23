import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { getAttachSocketDir, getAttachSocketPath, isAttachSocketPath } from './paths.attach.js';

describe('isAttachSocketPath', () => {
  it('accepts paths minted by getAttachSocketPath', () => {
    expect(isAttachSocketPath(getAttachSocketPath('abc'))).toBe(true);
  });

  it('rejects endpoints outside the attach dir or pipe prefix', () => {
    const dir = getAttachSocketDir();
    const outside = [
      '\\\\.\\pipe\\someone-else',
      path.join(dir, '..', 'evil.sock'),
      path.join(dir, 'nested', 'x.sock'),
      'relative/x.sock',
      path.join(path.dirname(dir), 'evil.sock'),
    ];
    for (const p of outside) expect(isAttachSocketPath(p)).toBe(false);
  });

  it('rejects paths with trailing slashes', () => {
    const dir = getAttachSocketDir();
    // path.normalize preserves trailing slashes on Node, so dirname/basename
    // would still match the expected values without the explicit trailing-slash
    // guard in isAttachSocketPath.
    expect(isAttachSocketPath(getAttachSocketPath('abc') + '/')).toBe(false);
    expect(isAttachSocketPath(dir + '/')).toBe(false);
  });

  it('rejects paths containing . or .. segments', () => {
    const dir = getAttachSocketDir();
    // path.join normalises these away, so construct raw strings to keep the segments.
    expect(isAttachSocketPath(`${dir}/./x.sock`)).toBe(false);
    expect(isAttachSocketPath(`${dir}/../${path.basename(dir)}/x.sock`)).toBe(false);
  });
});
