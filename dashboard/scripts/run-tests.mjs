#!/usr/bin/env node
// Contract: run vitest once and pass its exit code through unchanged. A run
// that never exits is a FAILURE: it is killed at the hard ceiling and this
// wrapper exits non-zero, naming the hang.
//
// History: this wrapper used to treat 5 s of stdout silence as "the tests are
// done", kill vitest, and exit 0 unless a failure marker had been printed. It
// was written for a "vitest hangs after the tests finish" symptom. That hang
// was a real bug: an endless render loop in use-transcript.ts that stalled
// four test files, which this wrapper then reported as a pass for two months
// while the chat pane showed no messages. Never bring the silence heuristic
// back; a hang is information.

import { spawn } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HARD_CEILING_MS = 300_000;

const here = dirname(fileURLToPath(import.meta.url));
const vitestBin = resolve(here, '..', 'node_modules', '.bin', 'vitest');

const child = spawn(vitestBin, ['run', ...process.argv.slice(2)], { stdio: 'inherit' });

const ceiling = setTimeout(() => {
  process.stderr.write(
    `\n[run-tests] vitest did not exit within ${HARD_CEILING_MS / 1000}s. Treating the hang as a failure.\n` +
    '[run-tests] A test file that never reports usually means a render or timer loop in the code under test.\n',
  );
  child.kill('SIGKILL');
  process.exit(1);
}, HARD_CEILING_MS);

child.on('error', (err) => {
  clearTimeout(ceiling);
  process.stderr.write(`[run-tests] could not start vitest: ${err.message}\n`);
  process.exit(1);
});

child.on('close', (code, signal) => {
  clearTimeout(ceiling);
  if (signal) process.stderr.write(`[run-tests] vitest was killed by ${signal}\n`);
  process.exit(code ?? 1);
});
