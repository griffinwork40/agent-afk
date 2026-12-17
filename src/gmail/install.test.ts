import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { deflateRawSync, gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getGogBinPath, getManagedGogBinPath } from '../paths.js';
import { installGog } from './install.js';
import { extractGogTar, extractGogZip } from './install-archive.js';
import { gogRelease } from './install-release.js';

vi.mock('../paths.js', async importOriginal => ({
  ...await importOriginal<typeof import('../paths.js')>(), getGogBinPath: vi.fn(),
}));
vi.mock('./install-release.js', { spy: true });

const binary = Buffer.from('test-only gog fixture');
function tarEntry(name: string, type = '0'): Buffer {
  const entry = Buffer.alloc(1024);
  entry.write(name);
  entry.write(binary.length.toString(8).padStart(11, '0'), 124);
  entry.write(type, 156);
  entry.write('ustar', 257);
  binary.copy(entry, 512);
  return entry;
}

function zipEntry(name: string, mode = 0o100755): Buffer {
  const payload = deflateRawSync(binary);
  const local = Buffer.alloc(30 + name.length);
  local.writeUInt32LE(0x04034b50);
  local.writeUInt16LE(8, 6);
  local.writeUInt16LE(8, 8);
  local.writeUInt16LE(name.length, 26);
  local.write(name, 30);
  const cd = Buffer.alloc(46 + name.length);
  cd.writeUInt32LE(0x02014b50);
  cd.writeUInt16LE(8, 8);
  cd.writeUInt16LE(8, 10);
  cd.writeUInt32LE(payload.length, 20);
  cd.writeUInt32LE(binary.length, 24);
  cd.writeUInt16LE(name.length, 28);
  cd.writeUInt16LE(mode, 40);
  cd.write(name, 46);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(local.length + payload.length, 16);
  return Buffer.concat([local, payload, cd, end]);
}

describe('pinned gog releases', () => {
  it('maps six targets to distinct versioned archives with fixed SHA-256 pins', () => {
    const hashes = new Set<string>();
    for (const os of ['darwin', 'linux', 'win32'] as const) {
      for (const arch of ['x64', 'arm64']) {
        const { url, sha256, zip } = gogRelease(os, arch);
        const platform = os === 'win32' ? 'windows' : os;
        const target = `${platform}_${arch === 'x64' ? 'amd64' : arch}`;
        expect(zip).toBe(os === 'win32');
        expect(url).toBe(`https://github.com/openclaw/gogcli/releases/download/v0.49.0/gogcli_0.49.0_${target}.${zip ? 'zip' : 'tar.gz'}`);
        expect(sha256).toMatch(/^[a-f0-9]{64}$/);
        hashes.add(sha256);
      }
    }
    expect(hashes.size).toBe(6);
    expect(() => gogRelease('linux', 'ia32')).toThrow('Unsupported');
  });
  it('reads only exact top-level regular files, not links, duplicates or traversal', () => {
    expect(extractGogTar(gzipSync(tarEntry('gog')))).toEqual(binary);
    expect(extractGogZip(zipEntry('gog.exe'))).toEqual(binary);
    const duplicate = Buffer.concat([tarEntry('gog'), tarEntry('gog')]);
    for (const entry of [tarEntry('../gog'), tarEntry('gog', '2'), tarEntry('gog', '1'), duplicate]) {
      expect(() => extractGogTar(gzipSync(entry))).toThrow();
    }
    expect(() => extractGogZip(zipEntry('../gog.exe'))).toThrow();
    expect(() => extractGogZip(zipEntry('gog.exe', 0o120777))).toThrow();
    const misleading = zipEntry('gog.exe');
    misleading.write('../evil', 30);
    expect(() => extractGogZip(misleading)).toThrow();
  });
});

describe('installGog with mocked downloads', () => {
  let root: string;
  let path: string;
  const request = vi.fn<typeof fetch>();
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'gog-install-'));
    vi.stubEnv('AFK_HOME', join(root, 'home'));
    vi.stubEnv('AFK_GOG_BIN', '');
    vi.stubGlobal('fetch', request.mockReset());
    vi.mocked(getGogBinPath).mockReturnValue('');
    path = getManagedGogBinPath();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.mocked(gogRelease).mockReset();
    rmSync(root, { recursive: true, force: true });
  });

  function pin(data: Buffer, zip = false): Response {
    const sha256 = createHash('sha256').update(data).digest('hex');
    vi.mocked(gogRelease).mockReturnValue({ url: 'https://github.com/fixture', sha256, zip });
    return new Response(new Uint8Array(data));
  }

  it.each([true, false])('publishes a verified executable without leftovers (zip=%s)', async zip => {
    request.mockResolvedValueOnce(Response.redirect('https://release-assets.githubusercontent.com/fixture'));
    request.mockResolvedValueOnce(pin(zip ? zipEntry('gog.exe') : gzipSync(tarEntry('gog')), zip));
    expect(await installGog()).toBe(path);
    expect(readFileSync(path)).toEqual(binary);
    expect(readdirSync(dirname(path))).toHaveLength(1);
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o700);
    expect(request.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
    expect(request.mock.calls[0]?.[1]?.redirect).toBe('manual');
  });
  it('verifies before decompression and writes nothing on mismatch or malformed archive', async () => {
    request.mockResolvedValueOnce(new Response('not gzip'));
    await expect(installGog()).rejects.toThrow('SHA-256');
    request.mockResolvedValueOnce(pin(gzipSync(tarEntry('gog', '2'))));
    await expect(installGog()).rejects.toThrow('archive');
    expect(existsSync(dirname(path))).toBe(false);
  });
  it('bounds responses and rejects non-GitHub redirects', async () => {
    request.mockResolvedValueOnce(Response.redirect('https://example.org/bad'));
    await expect(installGog()).rejects.toThrow('redirect');
    request.mockResolvedValueOnce(new Response('large', { headers: { 'Content-Length': '999999999' } }));
    await expect(installGog()).rejects.toThrow('size limit');
    request.mockResolvedValueOnce(new Response(new ReadableStream({
      start(controller) {
        const chunk = new Uint8Array(1024 * 1024);
        for (let i = 0; i < 25; i++) controller.enqueue(chunk);
        controller.close();
      },
    })));
    await expect(installGog()).rejects.toThrow('size limit');
    request.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await expect(installGog()).rejects.toThrow('404');
    expect(existsSync(dirname(path))).toBe(false);
  });
  it('never shadows an override or existing installation', async () => {
    vi.stubEnv('AFK_GOG_BIN', 'relative');
    await expect(installGog()).rejects.toThrow('AFK_GOG_BIN');
    vi.stubEnv('AFK_GOG_BIN', '');
    const existing = join(root, 'custom');
    vi.mocked(getGogBinPath).mockReturnValueOnce(existing);
    expect(await installGog()).toBe(existing);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, 'user');
    await expect(installGog()).rejects.toThrow('replace');
    expect(request).not.toHaveBeenCalled();
    expect(readFileSync(path, 'utf8')).toBe('user');
  });
  it('rejects a preexisting bin junction', async () => {
    mkdirSync(dirname(dirname(path)));
    symlinkSync(root, dirname(path), 'junction');
    await expect(installGog()).rejects.toThrow('Unsafe');
    expect(request).not.toHaveBeenCalled();
  });
  it('never clobbers a competing writer, cleaning up only its own staging file', async () => {
    const response = pin(gzipSync(tarEntry('gog')));
    request.mockImplementationOnce(async () => {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileSync(path, 'concurrent');
      return response;
    });
    await expect(installGog()).rejects.toMatchObject({ code: 'EEXIST' });
    expect(readFileSync(path, 'utf8')).toBe('concurrent');
    expect(readdirSync(dirname(path))).toHaveLength(1);
  });
});
