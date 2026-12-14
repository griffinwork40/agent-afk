/**
 * Tests for clipboard image reader.
 *
 * Covers:
 *   - Non-darwin platform → null without spawning
 *   - Finder-copied file URL (`«class furl»`) probing: image files used,
 *     HEIC converted via sips, non-image files rejected WITHOUT falling
 *     through to the icon, probe errors fall through to PNGf/TIFF
 *   - PNG, JPEG, GIF, WebP magic byte detection (via TIFF/PNGf coercion paths)
 *   - TIFF clipboard data → transcoded to PNG via `sips` and returned as image/png
 *   - Empty file → null
 *   - Unknown magic bytes → null
 *   - osascript exits nonzero → null
 *   - osascript prints `no` (no image on clipboard) → null
 *   - spawn error → null
 *   - Ingestion limits: over-cap bytes rejected on non-darwin; compliant
 *     bytes pass through untouched
 *   - AFK_DEBUG_CLIPBOARD=1 → structured stderr output at each probe stage
 *   - AFK_DEBUG_CLIPBOARD unset → zero writes to stderr
 *
 * The reader spawns `osascript` to coerce the pasteboard to PNG/TIFF binary
 * and writes to a temp file. We mock both `child_process.spawn` (osascript
 * invocation) and `fs/promises` (file readback + cleanup).
 *
 * The darwin flow now starts with a `«class furl»` probe (Finder-copied
 * files), so EVERY darwin probe adds one osascript spawn up front; the
 * spawn-order assertions below account for it deliberately.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import type { ChildProcess } from 'child_process';

vi.mock('child_process', () => ({ spawn: vi.fn() }));
// Mock fs/promises. Note: factory runs once, but vi.resetAllMocks() in
// beforeEach wipes implementations, so we re-stub readFile/unlink before
// each test via stubReadFile() and the beforeEach hook.
vi.mock('fs/promises', () => ({
  readFile: vi.fn(),
  unlink: vi.fn(),
  writeFile: vi.fn(),
  stat: vi.fn(),
}));

import { readClipboardImage, readClipboardImageProbe } from './clipboard-image.js';
import { spawn } from 'child_process';
import { readFile, unlink, writeFile, stat } from 'fs/promises';

const mockedSpawn = vi.mocked(spawn);
const mockedReadFile = vi.mocked(readFile);
const mockedUnlink = vi.mocked(unlink);
const mockedWriteFile = vi.mocked(writeFile);
const mockedStat = vi.mocked(stat);

/**
 * The furl probe resolves `POSIX path of (the clipboard as «class furl»)` and
 * writes it into a temp file, then the reader stats the path. Default test
 * stub: the furl probe MISSES (osascript prints 'no', the expected case for a
 * clipboard holding only an image), and any writeFile/stat that does happen
 * resolves with a missing-file shape. Individual tests override per call.
 */
function stubFurlMiss(): void {
  mockedStat.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
  mockedWriteFile.mockResolvedValue(undefined);
}

/**
 * Mock osascript child. `stdout` is the script's printed return value
 * ("ok" or "no"). `exitCode` defaults to 0. `shouldError` triggers an
 * 'error' event before close.
 */
function createOsaChild(options: {
  stdout?: string;
  exitCode?: number;
  shouldError?: boolean;
}): ChildProcess {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
  };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();

  setImmediate(() => {
    if (options.shouldError) {
      child.emit('error', new Error('spawn failed'));
      return;
    }
    if (options.stdout) {
      child.stdout.emit('data', Buffer.from(options.stdout, 'utf8'));
    }
    child.emit('close', options.exitCode ?? 0);
  });

  return child as unknown as ChildProcess;
}

/** Make `readFile` return the given bytes for any path. */
function stubReadFile(bytes: Buffer): void {
  mockedReadFile.mockResolvedValue(bytes as unknown as Buffer);
}

/**
 * Make osascript spawn return a fresh OsaChild on every call so multiple
 * attempts (PNGf → TIFF fallback) each get their own EventEmitter and don't
 * share already-fired setImmediate callbacks.
 */
function stubOsa(options: Parameters<typeof createOsaChild>[0]): void {
  mockedSpawn.mockImplementation(() => createOsaChild(options));
}

/**
 * Stub the full TIFF→PNG pipeline. Sequence of mocked side effects:
 *   spawn #1: osascript (PNGf coerce) → exit 0 with stdout 'ok'
 *   readFile #1: returns `tiffBytes` (TIFF magic-byte branch fires)
 *   spawn #2: sips transcode → exit 0
 *   readFile #2: returns `pngBytes` (the transcoded PNG)
 *
 * The createOsaChild helper happens to also model `sips` since both are
 * spawn() processes whose only signal we read is `close(code)`. Both
 * osascript and sips paths in clipboard-image.ts treat code === 0 as
 * success and any stdout output as informational; createOsaChild covers
 * both.
 */
function stubTiffToPngPipeline(tiffBytes: Buffer, pngBytes: Buffer): void {
  let spawnCall = 0;
  mockedSpawn.mockImplementation(() => {
    spawnCall++;
    // spawn #1: furl probe → 'no' (miss). spawn #2: osascript PNGf coerce →
    // 'ok'. spawn #3: sips transcode. Both succeed.
    return createOsaChild({ stdout: spawnCall === 2 ? 'ok' : '', exitCode: 0 });
  });
  let readCall = 0;
  mockedReadFile.mockImplementation(async () => {
    readCall++;
    return (readCall === 1 ? tiffBytes : pngBytes) as unknown as Buffer;
  });
}

describe('readClipboardImage', () => {
  const originalPlatform = process.platform;

  beforeEach(() => {
    vi.resetAllMocks();
    // Re-stub unlink → resolved noop (resetAllMocks clears the factory default).
    mockedUnlink.mockResolvedValue(undefined);
    stubFurlMiss();
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  });

  afterEach(() => {
    vi.resetAllMocks();
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
  });

  describe('platform check', () => {
    it('linux: routes through the Linux path (not darwin no-op)', async () => {
      // Linux now has its own clipboard path via wl-paste/xclip.
      // Neither tool is available in the test env (spawn ENOENT), so the
      // result is null — but spawn IS called for the availability probe.
      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
      mockedSpawn.mockImplementation(() => createOsaChild({ shouldError: true }));
      const result = await readClipboardImage();
      expect(result).toBeNull();
    });

    it('returns null on win32 without spawning', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      const result = await readClipboardImage();
      expect(result).toBeNull();
      expect(mockedSpawn).not.toHaveBeenCalled();
    });
  });

  describe('magic byte detection (PNGf class path)', () => {
    it('detects PNG bytes returned via PNGf coercion', async () => {
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe]);
      stubOsa({ stdout: 'ok' });
      stubReadFile(png);

      const result = await readClipboardImage();
      expect(result).not.toBeNull();
      expect(result?.mediaType).toBe('image/png');
      expect(result?.bytes).toEqual(png);
      expect(result?.sizeBytes).toBe(png.length);
      expect(result?.id).toMatch(/^[0-9a-f-]{36}$/i);
    });

    it('detects JPEG via fallback chain', async () => {
      const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
      // First call (PNGf) succeeds and returns JPEG bytes — the detector
      // sniffs magic bytes independent of which apple-class we asked for.
      stubOsa({ stdout: 'ok' });
      stubReadFile(jpeg);

      const result = await readClipboardImage();
      expect(result?.mediaType).toBe('image/jpeg');
    });

    it('detects GIF magic bytes', async () => {
      const gif = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);
      stubOsa({ stdout: 'ok' });
      stubReadFile(gif);
      const result = await readClipboardImage();
      expect(result?.mediaType).toBe('image/gif');
    });

    it('detects WebP magic bytes (RIFF....WEBP)', async () => {
      const webp = Buffer.from([
        0x52, 0x49, 0x46, 0x46,
        0x00, 0x01, 0x02, 0x03,
        0x57, 0x45, 0x42, 0x50,
        0xff, 0xfe, 0xfd,
      ]);
      stubOsa({ stdout: 'ok' });
      stubReadFile(webp);
      const result = await readClipboardImage();
      expect(result?.mediaType).toBe('image/webp');
    });

    // TIFF clipboard data is transcoded to PNG via `sips` because the
    // Anthropic API only accepts png/jpeg/gif/webp. The reader spawns
    // osascript first (clipboard coerce), then sips (TIFF→PNG transcode);
    // readFile is called twice — once for the TIFF buffer, once for the
    // PNG output of sips.
    it('detects TIFF little-endian magic bytes (II*\\0) and transcodes to PNG', async () => {
      const tiffLE = Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00]);
      const transcodedPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xaa, 0xbb]);
      stubTiffToPngPipeline(tiffLE, transcodedPng);
      const result = await readClipboardImage();
      expect(result).not.toBeNull();
      expect(result?.mediaType).toBe('image/png');
      expect(result?.bytes).toEqual(transcodedPng);
    });

    it('detects TIFF big-endian magic bytes (MM\\0*) and transcodes to PNG', async () => {
      const tiffBE = Buffer.from([0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08]);
      const transcodedPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xcc, 0xdd]);
      stubTiffToPngPipeline(tiffBE, transcodedPng);
      const result = await readClipboardImage();
      expect(result).not.toBeNull();
      expect(result?.mediaType).toBe('image/png');
      expect(result?.bytes).toEqual(transcodedPng);
    });

    it('returns null when TIFF transcode (sips) fails', async () => {
      const tiffLE = Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00]);
      // furl probe (call 1) misses; osascript succeeds for both the PNGf
      // attempt and the TIFF attempt; sips fails (exit 1) each time TIFF is
      // detected. readFile returns TIFF bytes on every readback.
      let spawnCall = 0;
      mockedSpawn.mockImplementation(() => {
        spawnCall++;
        // call 1: furl probe → 'no' (handled by the generic 'ok'/'no' branch
        //         below, which only matters when stdout is inspected)
        // calls 2 & 4: osascript (PNGf attempt, then TIFF attempt) → ok
        // call 3: sips after first TIFF detection → exit 1
        // call 5: sips after second TIFF detection → exit 1
        if (spawnCall === 1) return createOsaChild({ stdout: 'no' });
        if (spawnCall === 3 || spawnCall === 5) {
          return createOsaChild({ exitCode: 1 });
        }
        return createOsaChild({ stdout: 'ok' });
      });
      mockedReadFile.mockResolvedValue(tiffLE as unknown as Buffer);
      const result = await readClipboardImage();
      expect(result).toBeNull();
    });

    it('returns null for unknown magic bytes', async () => {
      const unknown = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x00]);
      stubOsa({ stdout: 'ok' });
      stubReadFile(unknown);
      const result = await readClipboardImage();
      expect(result).toBeNull();
    });
  });

  describe('fallback PNGf → TIFF', () => {
    it('falls back to TIFF coercion when PNGf attempt yields no image', async () => {
      // First spawn (PNGf) returns "no"; second spawn (TIFF) returns "ok"
      // with PNG bytes (the apple-class label is independent of the
      // detected magic bytes — the pasteboard sometimes returns PNG-form
      // data even when coerced as TIFF in older flows).
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      mockedSpawn
        .mockImplementationOnce(() => createOsaChild({ stdout: 'no' })) // furl probe miss
        .mockImplementationOnce(() => createOsaChild({ stdout: 'no' })) // PNGf miss
        .mockImplementationOnce(() => createOsaChild({ stdout: 'ok' })); // TIFF hit
      // readFile is only called on the "ok" attempt (the misses short-circuit
      // before readback). One queued value.
      mockedReadFile.mockResolvedValueOnce(png as unknown as Buffer);

      const result = await readClipboardImage();
      expect(result).not.toBeNull();
      // furl probe + PNGf + TIFF attempts.
      expect(mockedSpawn).toHaveBeenCalledTimes(3);
    });

    it('returns null when both PNGf and TIFF attempts fail', async () => {
      mockedSpawn
        .mockImplementation(() => createOsaChild({ stdout: 'no' }));
      const result = await readClipboardImage();
      expect(result).toBeNull();
      // furl probe + PNGf + TIFF attempts, all missing.
      expect(mockedSpawn).toHaveBeenCalledTimes(3);
    });
  });

  describe('edge cases', () => {
    it('returns null when osascript exits nonzero', async () => {
      stubOsa({ stdout: 'ok', exitCode: 1 });
      const result = await readClipboardImage();
      expect(result).toBeNull();
    });

    it('returns null when osascript prints "no"', async () => {
      stubOsa({ stdout: 'no' });
      const result = await readClipboardImage();
      expect(result).toBeNull();
    });

    it('returns null when spawn errors', async () => {
      stubOsa({ shouldError: true });
      const result = await readClipboardImage();
      expect(result).toBeNull();
    });

    it('returns null when temp file readback is empty', async () => {
      stubOsa({ stdout: 'ok' });
      stubReadFile(Buffer.alloc(0));
      const result = await readClipboardImage();
      expect(result).toBeNull();
    });
  });

  describe('spawn invocation', () => {
    // Darwin flow: spawn #0 is the «class furl» probe, then the PNGf and
    // TIFF coercion attempts follow. Assertions index the flow explicitly.

    it('spawns osascript with -e and an AppleScript body', async () => {
      stubOsa({ stdout: 'no' });
      await readClipboardImage();
      expect(mockedSpawn).toHaveBeenCalled();
      const [cmd, args] = mockedSpawn.mock.calls[0];
      expect(cmd).toBe('osascript');
      expect(args?.[0]).toBe('-e');
      expect(typeof args?.[1]).toBe('string');
      expect(args?.[1]).toContain('clipboard');
    });

    it('probes «class furl» before the PNGf coercion', async () => {
      stubOsa({ stdout: 'no' });
      await readClipboardImage();
      const furlScript = mockedSpawn.mock.calls[0][1]?.[1] as string;
      expect(furlScript).toContain('furl');
      const pngScript = mockedSpawn.mock.calls[1][1]?.[1] as string;
      expect(pngScript).toContain('PNGf');
    });

    it('embeds «class PNGf» in the first coercion attempt', async () => {
      stubOsa({ stdout: 'no' });
      await readClipboardImage();
      const firstScript = mockedSpawn.mock.calls[1][1]?.[1] as string;
      expect(firstScript).toContain('PNGf');
    });

    it('embeds «class TIFF» in the second coercion attempt', async () => {
      stubOsa({ stdout: 'no' });
      await readClipboardImage();
      const secondScript = mockedSpawn.mock.calls[2][1]?.[1] as string;
      expect(secondScript).toContain('TIFF');
    });
  });

  describe('id generation', () => {
    it('generates a uuid id for each successful read', async () => {
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      stubOsa({ stdout: 'ok' });
      stubReadFile(png);

      const r1 = await readClipboardImage();
      stubOsa({ stdout: 'ok' });
      stubReadFile(png);
      const r2 = await readClipboardImage();

      expect(r1?.id).toMatch(/^[0-9a-f-]{36}$/i);
      expect(r2?.id).toMatch(/^[0-9a-f-]{36}$/i);
      expect(r1?.id).not.toBe(r2?.id);
    });
  });
});

/**
 * Part B-Linux: Linux clipboard image support (wl-paste / xclip).
 *
 * The Linux path lives in clipboard-image-linux.ts and is invoked by
 * readClipboardImage() when process.platform === 'linux'. All spawns (both the
 * isCommandAvailable probe and the actual clipboard read) go through the same
 * mocked `child_process.spawn`.
 *
 * Probe sequence for wl-paste path:
 *   spawn #1: wl-paste --version          (availability probe) → emit close(0)
 *   spawn #2: xclip -version              (availability probe) → emit error ENOENT
 *   spawn #3: wl-paste --type image/png … (data read)          → emit stdout bytes + close(0)
 *
 * For xclip fallback: spawn #1 ENOENT (no wl-paste), spawn #2 close(0), spawn #3 data.
 */
describe('Linux clipboard (Part B-Linux)', () => {
  const originalPlatform = process.platform;

  beforeEach(() => {
    vi.resetAllMocks();
    mockedUnlink.mockResolvedValue(undefined);
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
  });

  afterEach(() => {
    vi.resetAllMocks();
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
  });



  /** Build a child that closes with a given exit code, optionally emitting stdout data. */
  function createChild(exitCode: number, data?: Buffer): ChildProcess {
    const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    setImmediate(() => {
      if (data) child.stdout.emit('data', data);
      child.emit('close', exitCode);
    });
    return child as unknown as ChildProcess;
  }

  it('returns null when neither wl-paste nor xclip is available', async () => {
    // Both availability probes emit ENOENT.
    mockedSpawn.mockImplementation(() => createEnoentChild());
    const result = await readClipboardImage();
    expect(result).toBeNull();
  });

  it('reads PNG from wl-paste when available', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xaa, 0xbb]);
    let call = 0;
    mockedSpawn.mockImplementation(() => {
      call++;
      // call 1: wl-paste --version probe → available (close 0)
      if (call === 1) return createChild(0);
      // call 2: xclip -version probe → not available (ENOENT)
      if (call === 2) return createEnoentChild();
      // call 3: wl-paste actual data read
      return createChild(0, png);
    });
    const result = await readClipboardImage();
    expect(result).not.toBeNull();
    expect(result?.mediaType).toBe('image/png');
    expect(result?.bytes).toEqual(png);
  });

  it('falls back to xclip when wl-paste is absent', async () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    let call = 0;
    mockedSpawn.mockImplementation(() => {
      call++;
      // call 1: wl-paste probe → ENOENT
      if (call === 1) return createEnoentChild();
      // call 2: xclip probe → available (close 0)
      if (call === 2) return createChild(0);
      // call 3: xclip actual data read
      return createChild(0, jpeg);
    });
    const result = await readClipboardImage();
    expect(result).not.toBeNull();
    expect(result?.mediaType).toBe('image/jpeg');
  });

  it('returns null when wl-paste is available but clipboard holds no image (exit 1)', async () => {
    let call = 0;
    mockedSpawn.mockImplementation(() => {
      call++;
      if (call === 1) return createChild(0);     // wl-paste probe ok
      if (call === 2) return createEnoentChild(); // xclip absent
      return createChild(1);                      // wl-paste data read → exit 1 (no image)
    });
    const result = await readClipboardImage();
    expect(result).toBeNull();
  });

  it('returns null when the data is unrecognised magic bytes', async () => {
    const unknown = Buffer.from([0x00, 0x01, 0x02, 0x03]);
    let call = 0;
    mockedSpawn.mockImplementation(() => {
      call++;
      if (call === 1) return createChild(0);
      if (call === 2) return createEnoentChild();
      return createChild(0, unknown);
    });
    const result = await readClipboardImage();
    expect(result).toBeNull();
  });

  it('returns a valid uuid id on success', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    let call = 0;
    mockedSpawn.mockImplementation(() => {
      call++;
      if (call === 1) return createChild(0);
      if (call === 2) return createEnoentChild();
      return createChild(0, png);
    });
    const result = await readClipboardImage();
    expect(result?.id).toMatch(/^[0-9a-f-]{36}$/i);
  });

  it('win32 still returns null without spawning', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    const result = await readClipboardImage();
    expect(result).toBeNull();
    expect(mockedSpawn).not.toHaveBeenCalled();
  });
});

/**
 * Part C: AFK_DEBUG_CLIPBOARD env-var gating.
 *
 * Because `const DEBUG = !!process.env.AFK_DEBUG_CLIPBOARD` is evaluated at
 * module load time, each sub-test must reset modules and re-import the module
 * with the desired env state. We use vi.stubEnv + vi.resetModules() +
 * dynamic import for this.
 *
 * The child_process and fs/promises mocks are registered at the top of the
 * file with vi.mock() (hoisted), so they remain active across module resets.
 * We re-configure the spawn/readFile stubs via the already-mocked references.
 */
describe('AFK_DEBUG_CLIPBOARD logging (Part C)', () => {
  const originalPlatform = process.platform;

  beforeEach(() => {
    vi.resetAllMocks();
    mockedUnlink.mockResolvedValue(undefined);
    stubFurlMiss();
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
  });

  it('AFK_DEBUG_CLIPBOARD unset → zero writes to process.stderr', async () => {
    vi.unstubAllEnvs();
    vi.resetModules();

    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    // Stub osascript → no image; both PNGf and TIFF return "no"
    mockedSpawn.mockImplementation(() => createOsaChild({ stdout: 'no' }));

    const { readClipboardImage: readFresh } = await import('./clipboard-image.js');
    await readFresh();

    expect(stderrSpy).not.toHaveBeenCalled();
  });

  it('AFK_DEBUG_CLIPBOARD=1 → writes [afk-clipboard] lines to stderr on no-image probe', async () => {
    vi.stubEnv('AFK_DEBUG_CLIPBOARD', '1');
    vi.resetModules();

    const stderrLines: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrLines.push(typeof chunk === 'string' ? chunk : chunk.toString());
      return true;
    });

    // Both PNGf and TIFF return "no" → null result
    mockedSpawn.mockImplementation(() => createOsaChild({ stdout: 'no' }));

    const { readClipboardImage: readFresh } = await import('./clipboard-image.js');
    await readFresh();

    // Must have written at least: entry log + per-class result logs + final null log
    expect(stderrLines.length).toBeGreaterThanOrEqual(3);
    const joined = stderrLines.join('');
    expect(joined).toContain('[afk-clipboard]');
    expect(joined).toContain('probing');
    expect(joined).toContain('class=PNGf');
    expect(joined).toContain('no image found');
  });

  it('AFK_DEBUG_CLIPBOARD=1 → logs magic-byte detection outcome on success', async () => {
    vi.stubEnv('AFK_DEBUG_CLIPBOARD', '1');
    vi.resetModules();

    const stderrLines: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrLines.push(typeof chunk === 'string' ? chunk : chunk.toString());
      return true;
    });

    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe]);
    mockedSpawn.mockImplementation(() => createOsaChild({ stdout: 'ok' }));
    mockedReadFile.mockResolvedValue(png as unknown as Buffer);

    const { readClipboardImage: readFresh } = await import('./clipboard-image.js');
    const result = await readFresh();

    expect(result).not.toBeNull();
    const joined = stderrLines.join('');
    // Must log the magic-byte result and probe success
    expect(joined).toContain('image/png');
    expect(joined).toContain('probe success');
  });

  it('AFK_DEBUG_CLIPBOARD=1 → includes exitCode and stderr in per-class log', async () => {
    vi.stubEnv('AFK_DEBUG_CLIPBOARD', '1');
    vi.resetModules();

    const stderrLines: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrLines.push(typeof chunk === 'string' ? chunk : chunk.toString());
      return true;
    });

    mockedSpawn.mockImplementation(() => createOsaChild({ stdout: 'no', exitCode: 0 }));

    const { readClipboardImage: readFresh } = await import('./clipboard-image.js');
    await readFresh();

    const joined = stderrLines.join('');
    // Per-class log must include exitCode field
    expect(joined).toContain('exitCode=0');
    expect(joined).toContain('ok=false');
  });
});
/**
 * Part D: Finder-copied file URLs («class furl»).
 *
 * The darwin reader probes the pasteboard for a file URL BEFORE the PNGf/TIFF
 * coercion. The furl probe is `osascript -e 'POSIX path of (the clipboard as
 * «class furl»)'`: exit 0 → stdout minus one trailing newline is the path,
 * then `stat().isFile()` must pass. A named file is terminal — its outcome
 * (attachment or specific rejection) replaces the icon fallthrough. The probe
 * misses (non-zero exit, non-file path, unreadable path) only when the reader
 * continues to the PNGf/TIFF coercion.
 *
 * `wireFlow` routes spawn by call order (call 1 = furl probe, later calls =
 * PNGf/TIFF coercion, `sips` by command) and `stat`/`readFile` by path.
 */
describe('Finder file-url probe (Part D)', () => {
  const originalPlatform = process.platform;
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xaa, 0xbb]);
  const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]);
  // ISO-BMFF ftyp box with heic major brand (what iPhone photos usually are).
  const HEIC = Buffer.concat([
    Buffer.from([0x00, 0x00, 0x00, 0x20]),
    Buffer.from('ftypheic', 'ascii'),
    Buffer.from([0x00, 0x00, 0x02, 0x00]),
    Buffer.from('heicmif1', 'ascii'),
    Buffer.alloc(12),
  ]);
  const PDF = Buffer.from('%PDF-1.4 remainder of file content here.');

  beforeEach(() => {
    vi.resetAllMocks();
    mockedUnlink.mockResolvedValue(undefined);
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  });

  afterEach(() => {
    vi.resetAllMocks();
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
  });

  /** osascript/stdout for the furl probe: exit 0 with `path + '\n'`. */
  function furlHit(stdout: string): void {
    mockedSpawn
      .mockImplementationOnce(() => createOsaChild({ stdout }))
      .mockImplementation(() => createOsaChild({ stdout: 'ok' }));
  }

  /** The furl probe's osascript exits non-zero (ordinary image/text clipboard). */
  function furlMissThenCoerce(coerceOk: boolean): void {
    mockedSpawn
      .mockImplementationOnce(() => createOsaChild({ exitCode: 1 }))
      .mockImplementation(() => createOsaChild({ stdout: coerceOk ? 'ok' : 'no' }));
  }

  /** Every stat call resolves with the given shape. */
  function stubStat(shape: { isFile: () => boolean; size: number }): void {
    mockedStat.mockResolvedValue(shape as unknown as Awaited<ReturnType<typeof stat>>);
  }

  it('uses a Finder-copied PNG file directly, without the icon fallthrough', async () => {
    furlHit('/Users/me/photo.png\n');
    stubStat({ isFile: () => true, size: PNG.length });
    mockedReadFile.mockResolvedValue(PNG as unknown as Buffer);

    const result = await readClipboardImage();
    expect(result).not.toBeNull();
    expect(result?.mediaType).toBe('image/png');
    expect(result?.bytes).toEqual(PNG);
    // Terminal hit: only the furl probe spawned — no PNGf/TIFF coercion.
    expect(mockedSpawn).toHaveBeenCalledTimes(1);
    expect(mockedSpawn.mock.calls[0][1]?.[1] as string).toContain('furl');
  });

  it('uses a Finder-copied JPEG file directly', async () => {
    furlHit('/Users/me/scan.jpeg\n');
    stubStat({ isFile: () => true, size: JPEG.length });
    mockedReadFile.mockResolvedValue(JPEG as unknown as Buffer);

    const result = await readClipboardImage();
    expect(result?.mediaType).toBe('image/jpeg');
    expect(mockedSpawn).toHaveBeenCalledTimes(1);
  });

  it('converts a HEIC file to JPEG via sips without -Z', async () => {
    furlHit('/Users/me/IMG_1234.HEIC\n');
    stubStat({ isFile: () => true, size: HEIC.length });
    mockedReadFile.mockImplementation(async (path) => {
      const s = String(path);
      if (s.includes('.jpg')) return JPEG as unknown as Buffer; // sips output readback
      return HEIC as unknown as Buffer;
    });
    mockedSpawn
      .mockImplementationOnce(() => createOsaChild({ stdout: '/Users/me/IMG_1234.HEIC\n' }))
      .mockImplementationOnce(() => createOsaChild({ exitCode: 0 })); // sips

    const result = await readClipboardImage();
    expect(result).not.toBeNull();
    expect(result?.mediaType).toBe('image/jpeg');
    expect(result?.bytes).toEqual(JPEG);
    // furl probe + sips conversion — no PNGf/TIFF coercion.
    expect(mockedSpawn).toHaveBeenCalledTimes(2);
    expect(mockedSpawn.mock.calls[1][0]).toBe('sips');
    const sipsArgs = mockedSpawn.mock.calls[1][1] as string[];
    expect(sipsArgs).toContain('jpeg');
    expect(sipsArgs).toContain('85');
    // Full-size conversion: no resampling flag (sips -Z would upscale small images).
    expect(sipsArgs).not.toContain('-Z');
    expect(sipsArgs).toContain('/Users/me/IMG_1234.HEIC');
  });

  it('rejects a non-image copied file without falling through to the icon', async () => {
    // A PDF: sniff fails, extension is not sips-convertible → unsupported-file.
    furlHit('/Users/me/report.pdf\n');
    stubStat({ isFile: () => true, size: PDF.length });
    mockedReadFile.mockResolvedValue(PDF as unknown as Buffer);

    const probe = await readClipboardImageProbe();
    expect(probe.ok).toBe(false);
    if (!probe.ok) {
      expect(probe.reason).toBe('unsupported-file');
      expect(probe.message).toBe('[clipboard: the copied file is not a supported image]');
    }
    // Terminal rejection: the icon coercion never runs — one spawn (the furl
    // probe) and no sips conversion attempt.
    expect(mockedSpawn).toHaveBeenCalledTimes(1);
  });

  it('rejects a copied file over COPIED_FILE_MAX_BYTES by stat, without reading it', async () => {
    const over = 64 * 1024 * 1024 + 1;
    furlHit('/Users/me/huge.png\n');
    stubStat({ isFile: () => true, size: over });
    mockedReadFile.mockResolvedValue(PNG as unknown as Buffer);

    const probe = await readClipboardImageProbe();
    expect(probe.ok).toBe(false);
    if (!probe.ok) {
      expect(probe.reason).toBe('over-size');
      expect(probe.message).toBe('[clipboard: the copied file is 64 MB, too large to attach]');
    }
    expect(mockedReadFile).not.toHaveBeenCalled();
    expect(mockedSpawn).toHaveBeenCalledTimes(1);
  });

  it('falls through to PNGf when the furl probe exits non-zero', async () => {
    furlMissThenCoerce(true);
    mockedReadFile.mockResolvedValue(PNG as unknown as Buffer);

    const result = await readClipboardImage();
    expect(result).not.toBeNull();
    expect(result?.mediaType).toBe('image/png');
    expect(result?.bytes).toEqual(PNG);
    expect(mockedSpawn.mock.calls[0][1]?.[1] as string).toContain('furl');
    // furl probe + PNGf coercion: the fallthrough ran.
    expect(mockedSpawn).toHaveBeenCalledTimes(2);
  });

  it('falls through to PNGf when the furl path is a directory', async () => {
    furlHit('/Users/me/some-folder\n');
    stubStat({ isFile: () => false, size: 0 });
    mockedReadFile.mockResolvedValue(PNG as unknown as Buffer);

    const result = await readClipboardImage();
    expect(result).not.toBeNull();
    expect(result?.mediaType).toBe('image/png');
    // furl probe + PNGf coercion after the stat miss.
    expect(mockedSpawn).toHaveBeenCalledTimes(2);
  });

  it('falls through to PNGf when the furl file cannot be read', async () => {
    furlHit('/Users/me/gone.png\n');
    stubStat({ isFile: () => true, size: 10 });
    // stat passes but the read itself fails (EACCES) → fall through.
    mockedReadFile
      .mockRejectedValueOnce(Object.assign(new Error('EACCES'), { code: 'EACCES' }))
      .mockResolvedValue(PNG as unknown as Buffer);

    const result = await readClipboardImage();
    expect(result).not.toBeNull();
    expect(result?.mediaType).toBe('image/png');
    expect(mockedSpawn).toHaveBeenCalledTimes(2);
  });
});

/** Build an EventEmitter child that closes with `exitCode`, emitting optional data. */
function createChildLike(exitCode: number, data?: Buffer): ChildProcess {
  const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  setImmediate(() => {
    if (data) child.stdout.emit('data', data);
    child.emit('close', exitCode);
  });
  return child as unknown as ChildProcess;
}

/**
 * Part E: ingestion normalization — byte-cap check, pixel-breach check, and
 * the darwin-only sips shrink.
 *
 * `sips -Z` upscales small images (verified against the real binary), so the
 * normalize path must only shrink when the buffer is actually over the caps;
 * compliant images pass through byte-for-byte — the very same Buffer object,
 * with no spawn beyond the pasteboard reads.
 */
describe('ingestion normalization (Part E)', () => {
  const originalPlatform = process.platform;

  beforeEach(() => {
    vi.resetAllMocks();
    mockedUnlink.mockResolvedValue(undefined);
    mockedStat.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    mockedWriteFile.mockResolvedValue(undefined);
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  });

  afterEach(() => {
    vi.resetAllMocks();
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
  });

  /**
   * Darwin flow: furl probe misses, then the PNGf coercion returns `bytes`.
   * `readFile` keys on the path: the furl probe never reads, the coercion
   * read yields `bytes`, and a sips readback of the `.jpg` temp output yields
   * `sipsOut`.
   */
  function stubDarwinPaste(bytes: Buffer, sipsExit?: number, sipsOut?: Buffer): void {
    let osa = 0;
    mockedSpawn.mockImplementation((cmd) => {
      if (cmd === 'sips') return createOsaChild({ exitCode: sipsExit ?? 0 });
      osa++;
      if (osa === 1) return createOsaChild({ stdout: 'no' }); // furl probe miss
      return createOsaChild({ stdout: 'ok' }); // PNGf coerce ok
    });
    mockedReadFile.mockImplementation(async (path) => {
      const s = String(path);
      if (s.endsWith('.jpg')) return (sipsOut ?? Buffer.alloc(0)) as unknown as Buffer;
      return bytes as unknown as Buffer;
    });
  }

  /** A PNG header with the given dimensions and the stated total length. */
  function pngHeader(width: number, height: number, totalBytes: number): Buffer {
    const buf = Buffer.alloc(totalBytes, 0x00);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
    buf.writeUInt32BE(width, 16);
    buf.writeUInt32BE(height, 20);
    return buf;
  }

  it('under-limit bytes pass through byte-for-byte (same Buffer, no sips)', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
    stubDarwinPaste(png);

    const probe = await readClipboardImageProbe();
    expect(probe.ok).toBe(true);
    if (probe.ok) {
      expect(probe.attachment.bytes).toBe(png); // identity, not just equality
      expect(probe.attachment.mediaType).toBe('image/png');
    }
    // No sips spawn happened: exactly furl + PNGf.
    expect(mockedSpawn).toHaveBeenCalledTimes(2);
    expect(mockedSpawn.mock.calls.every(([cmd]) => cmd === 'osascript')).toBe(true);
  });

  it('over-5-MiB bytes are shrunk to JPEG via sips on darwin', async () => {
    const huge = pngHeader(100, 100, 5 * 1024 * 1024 + 4096);
    const shrunkJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
    stubDarwinPaste(huge, 0, shrunkJpeg);

    const result = await readClipboardImage();
    expect(result).not.toBeNull();
    expect(result?.mediaType).toBe('image/jpeg');
    expect(result?.bytes).toEqual(shrunkJpeg);
    const sipsCall = mockedSpawn.mock.calls[2];
    expect(sipsCall[0]).toBe('sips');
    const sipsArgs = sipsCall[1] as string[];
    expect(sipsArgs).toContain('jpeg');
    expect(sipsArgs).toContain('85');
    expect(sipsArgs).toContain('-Z');
    expect(sipsArgs).toContain('2000');
  });

  it('a pixel breach on a small PNG triggers the shrink', async () => {
    // Tiny byte count but the IHDR declares a 9000 px side — over the 8000 px
    // per-side limit, so the image must still be re-encoded.
    const bigSide = pngHeader(9000, 100, 32);
    const shrunkJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
    stubDarwinPaste(bigSide, 0, shrunkJpeg);

    const result = await readClipboardImage();
    expect(result?.mediaType).toBe('image/jpeg');
    expect(result?.bytes).toEqual(shrunkJpeg);
    const sipsArgs = mockedSpawn.mock.calls[2][1] as string[];
    expect(sipsArgs).toContain('-Z');
    expect(sipsArgs).toContain('2000');
  });

  it('shrink failure → over-size rejection with the exact byte-breach message', async () => {
    const huge = pngHeader(100, 100, 5 * 1024 * 1024 + 4096);
    stubDarwinPaste(huge, 1); // sips FAILS

    const probe = await readClipboardImageProbe();
    expect(probe.ok).toBe(false);
    if (!probe.ok) {
      expect(probe.reason).toBe('over-size');
      expect(probe.message).toBe(
        '[clipboard: image is 5.0 MB, over the 5.0 MB limit and could not be shrunk]',
      );
    }
  });

  it('pixel breach that cannot be shrunk → the px-limit message variant', async () => {
    const bigSide = pngHeader(9000, 100, 32);
    stubDarwinPaste(bigSide, 1); // sips fails

    const probe = await readClipboardImageProbe();
    expect(probe.ok).toBe(false);
    if (!probe.ok) {
      expect(probe.reason).toBe('over-size');
      expect(probe.message).toBe(
        '[clipboard: image is 9000x100 px, over the 8000 px per-side limit and could not be shrunk]',
      );
    }
  });

  it('shrink result still over the cap → over-size rejection', async () => {
    const huge = pngHeader(100, 100, 5 * 1024 * 1024 + 4096);
    const stillHuge = Buffer.alloc(5 * 1024 * 1024 + 1, 0x80);
    stubDarwinPaste(huge, 0, stillHuge);

    const probe = await readClipboardImageProbe();
    expect(probe.ok).toBe(false);
    if (!probe.ok) {
      expect(probe.reason).toBe('over-size');
      expect(probe.message).toBe(
        '[clipboard: image is 5.0 MB, over the 5.0 MB limit and could not be shrunk]',
      );
    }
  });

});

/**
 * Part E2: Linux ingestion limits.
 *
 * The Linux path (clipboard-image-linux.ts) pipes its result through the same
 * normalizeClipboardImage: on a non-darwin platform an over-limit image is
 * rejected with the byte-breach message and sips is NEVER spawned (the shrink
 * is darwin-only).
 */
describe('Linux ingestion limits (Part E2)', () => {
  const originalPlatform = process.platform;

  beforeEach(() => {
    vi.resetAllMocks();
    mockedUnlink.mockResolvedValue(undefined);
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
  });

  afterEach(() => {
    vi.resetAllMocks();
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
  });

  /** Build a child that immediately errors with ENOENT (tool not installed). */
  function createEnoentChild(): ChildProcess {
    const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    setImmediate(() => { child.emit('error', Object.assign(new Error('not found'), { code: 'ENOENT' })); });
    return child as unknown as ChildProcess;
  }

  /** Build a child that closes with `exitCode`, emitting optional data. */
  function createChild(exitCode: number, data?: Buffer): ChildProcess {
    const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    setImmediate(() => {
      if (data) child.stdout.emit('data', data);
      child.emit('close', exitCode);
    });
    return child as unknown as ChildProcess;
  }

  it('over-limit PNG from wl-paste → over-size result, no sips', async () => {
    const huge = Buffer.alloc(5 * 1024 * 1024 + 4096, 0x80);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(huge, 0);
    let call = 0;
    mockedSpawn.mockImplementation(() => {
      call++;
      if (call === 1) return createChild(0); // wl-paste availability probe
      if (call === 2) return createEnoentChild(); // xclip absent
      return createChild(0, huge); // wl-paste data read
    });

    const probe = await readClipboardImageProbe();
    expect(probe.ok).toBe(false);
    if (!probe.ok) {
      expect(probe.reason).toBe('over-size');
      expect(probe.message).toBe(
        '[clipboard: image is 5.0 MB, over the 5.0 MB limit and could not be shrunk]',
      );
    }
    expect(mockedSpawn.mock.calls.every(([cmd]) => cmd !== 'sips')).toBe(true);
  });
});

/** Build a child that immediately errors with ENOENT (tool not installed). */
function createEnoentChild(): ChildProcess {
  const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  setImmediate(() => { child.emit('error', Object.assign(new Error('not found'), { code: 'ENOENT' })); });
  return child as unknown as ChildProcess;
}
