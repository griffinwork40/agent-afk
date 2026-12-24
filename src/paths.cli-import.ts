/** User config, never project config or the relocatable state tier. Both file-tool floors protect it. */
import { join } from 'node:path';
import { getAfkConfigDir } from './paths.js';

export function getCliImportDir(): string {
  return join(getAfkConfigDir(), 'cli-import');
}

export function getCliImportPaths(namespace: string) {
  if (typeof namespace !== 'string' || !/^[a-z][a-z0-9_]{0,47}$/.test(namespace)) {
    throw new Error('Invalid CLI import namespace');
  }
  // Prefix even validated names: CON, AUX, etc. are Windows devices.
  const base = join(getCliImportDir(), `cli-${namespace}`);
  return {
    definition: `${base}.manifest.json`,
    lastGood: `${base}.last-good.json`,
    grant: `${base}.grant.json`,
    key: `${base}.key`,
    head: `${base}.head.json`,
    lock: `${base}.lock`,
  };
}
