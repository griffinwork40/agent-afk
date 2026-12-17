/** Only invoked by the explicit, consent-gated Gmail install command. */
import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, mkdir, open, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { env } from '../config/env.js';
import { getGogBinPath, getManagedGogBinPath, trustedGogInstallDir } from '../paths.js';
import { extractGogTar, extractGogZip } from './install-archive.js';
import { gogRelease } from './install-release.js';

const downloadLimit = 24 * 1024 * 1024;

async function download(url: string): Promise<Buffer> {
  const options = { signal: AbortSignal.timeout(60_000), redirect: 'manual' } as const;
  let response = await fetch(url, options);
  if (response.status === 302) {
    await response.body?.cancel();
    const redirect = new URL(response.headers.get('location') ?? '', url);
    if (redirect.origin !== 'https://release-assets.githubusercontent.com') {
      throw new Error('Unexpected gog download redirect');
    }
    response = await fetch(redirect, options);
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(`gog download failed (HTTP ${response.status})`);
  }
  if (Number(response.headers.get('content-length')) > downloadLimit) {
    await response.body.cancel();
    throw new Error('gog download exceeds size limit');
  }
  // A hard cap even when Content-Length is absent or lies. Do not retain
  // unbounded chunk metadata or oversized backing buffers from the stream.
  const bytes = Buffer.alloc(downloadLimit);
  let size = 0;
  for await (const chunk of response.body) {
    if (size + chunk.length > downloadLimit) throw new Error('gog download exceeds size limit');
    bytes.set(chunk, size);
    size += chunk.length;
  }
  return bytes.subarray(0, size);
}

function assertNoOverride(): void {
  if (env.AFK_GOG_BIN) throw new Error('AFK_GOG_BIN is set; refusing to override it');
}

function assertDestination(path: string): void {
  assertNoOverride();
  if (path !== getManagedGogBinPath() || !trustedGogInstallDir(dirname(path))) {
    throw new Error('Unsafe managed gog directory');
  }
}

/** Hard-link publication is atomic and no-clobber even if another installer
 * or the user creates the destination during the download. */
async function publish(path: string, binary: Buffer): Promise<void> {
  const dir = dirname(path);
  assertDestination(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  assertDestination(path);
  const temp = join(dir, `.gog-${randomUUID()}.tmp`);
  const file = await open(temp, 'wx', 0o600);
  try {
    try {
      await file.writeFile(binary);
      await file.chmod(0o700);
    } finally {
      await file.close();
    }
    assertDestination(path);
    await link(temp, path);
  } finally {
    await unlink(temp);
  }
}

export async function installGog(): Promise<string> {
  assertNoOverride();
  const existing = getGogBinPath();
  if (existing) return existing;
  const path = getManagedGogBinPath();
  assertDestination(path);
  const occupied = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (occupied) throw new Error('Refusing to replace existing managed gog path');

  const release = gogRelease(process.platform, process.arch);
  const archive = await download(release.url);
  if (createHash('sha256').update(archive).digest('hex') !== release.sha256) {
    throw new Error('gog archive SHA-256 mismatch');
  }
  const binary = release.zip ? extractGogZip(archive) : extractGogTar(archive);
  await publish(path, binary);
  return path;
}
