import { rm } from 'node:fs/promises';

/**
 * Async directory removal for teardown of tests that spawn real processes.
 *
 * Windows terminates processes asynchronously (`taskkill` / TerminateProcess
 * return before the process is gone), so a just-killed child can still hold
 * the directory as its cwd and `rmdir` fails with `EBUSY`. On Node 22,
 * `rmSync` does not retry an `EBUSY` from the initial `rmdir` (see
 * `rmSyncRetry`), while async `rm` retries EBUSY/EPERM/ENOTEMPTY with linear
 * backoff: 10 retries x 100 ms bounds the wait at about 5.5 s.
 *
 * @param path - Directory (or file) to remove.
 */
export async function rmRetry(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
