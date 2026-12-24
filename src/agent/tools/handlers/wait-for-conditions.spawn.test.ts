/**
 * evaluateCommand against REAL child processes: pins the outcomes the previous
 * `execSync` implementation gave for spawn failure and `maxBuffer` overflow.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { evaluateCommand } from './wait-for-conditions.js';

const MIB = 1024 * 1024;
const miss = { met: false, detail: 'command exited -1', data: { exitCode: -1 } };

describe('evaluateCommand with real processes', () => {
  let dir: string;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wait-for-spawn-'));
    fs.writeFileSync(path.join(dir, 'exact.txt'), 'a'.repeat(MIB));
    fs.writeFileSync(path.join(dir, 'over.txt'), 'a'.repeat(MIB + 1));
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('reports a miss when cwd does not exist', async () => {
    const result = await evaluateCommand({ type: 'command', command: 'true', cwd: path.join(dir, 'missing') });
    expect(result).toMatchObject(miss);
  });

  it('reports a miss, not an abort, when cwd is a file', async () => {
    const result = await evaluateCommand({ type: 'command', command: 'true', cwd: path.join(dir, 'exact.txt') });
    expect(result).toMatchObject(miss);
    expect(result.data?.['timedOut']).toBeUndefined();
  });

  it('accepts exactly 1 MiB of stdout', async () => {
    const result = await evaluateCommand({ type: 'command', command: 'cat exact.txt', cwd: dir });
    expect(result.met).toBe(true);
  });

  it('reports a miss when stdout exceeds 1 MiB', async () => {
    const result = await evaluateCommand({ type: 'command', command: 'cat over.txt', cwd: dir });
    expect(result).toMatchObject(miss);
  });
});
