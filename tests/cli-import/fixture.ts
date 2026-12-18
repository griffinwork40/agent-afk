import { appendFileSync, copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Corpus } from './corpus.js';

export type Scenario = 'normal' | 'hostile' | 'malformed' | 'denied' | 'hang' | 'oversized';

// Invoke process.execPath with [script, ...argv]. Fingerprint the disposable script, never Node.
export function createFixture(corpus: Corpus, scenario: Scenario = 'normal') {
  const dir = mkdtempSync(join(tmpdir(), 'cli import-'));
  const script = join(dir, 'fake.cjs');
  const log = join(dir, 'calls.jsonl');
  const sends = join(dir, 'sends');
  const dispose = () => rmSync(dir, { recursive: true, force: true });
  try {
    copyFileSync(new URL('./fake.cjs', import.meta.url), script);
    writeFileSync(join(dir, 'data.json'), JSON.stringify({ corpus, scenario }));
    writeFileSync(log, '');
    writeFileSync(sends, '');
  } catch (error) {
    dispose();
    throw error;
  }
  return {
    script,
    calls: (): string[][] => readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)),
    sendCount: () => readFileSync(sends).length,
    changeBinary: () => appendFileSync(script, '\n// New build\n'),
    dispose,
  };
}
