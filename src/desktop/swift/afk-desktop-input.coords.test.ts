/**
 * Coordinate-space contract for the macOS input helper.
 *
 * Contract: input-tool x/y are display POINTS relative to the selected
 * display. CGDisplayBounds and CGEvent locations are both global points, so
 * `toGlobalCoords` must add the display origin with no scale multiply, and the
 * bounds guard must accept every point up to (width-1, height-1) — including
 * on a 2x Retina display, where the bug this pins doubled the coordinates and
 * rejected the right/bottom half of the screen.
 *
 * The first block always runs: it checks the helper source. The second block
 * compiles the real `toGlobalCoords` into a tiny harness and runs it. It only
 * runs where swiftc and CoreGraphics exist, because the helper posts real CGEvents.
 *
 * @module desktop/swift/afk-desktop-input.coords.test
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { fileURLToPath } from 'node:url';

const SOURCE = nodePath.join(nodePath.dirname(fileURLToPath(import.meta.url)), 'afk-desktop-input.swift');
const src = readFileSync(SOURCE, 'utf8');

function slice(from: string, to: string): string {
  const start = src.indexOf(from);
  const end = src.indexOf(to, start);
  if (start < 0 || end < 0) throw new Error(`marker not found: ${from} / ${to}`);
  return src.slice(start, end);
}

// A 2x Retina display: 3456x2234 physical pixels, 1728x1117 points. Only the
// point bounds reach the helper; the pixel size must never scale the input.
const RETINA_W = 1728;
const RETINA_H = 1117;

describe('afk-desktop-input.swift coordinate space (source)', () => {
  const toGlobal = slice('func toGlobalCoords', 'func checkAccessibility');
  const cursor = slice('func doCursorPosition', '// Entry point');

  it('offsets by the display origin in points, with no scale multiply', () => {
    expect(toGlobal).toContain('CGPoint(x: disp.bounds.origin.x + x, y: disp.bounds.origin.y + y)');
    expect(toGlobal).not.toMatch(/\.scale\b/);
  });

  it('reports cursor position in the same display-relative point space', () => {
    expect(cursor).toContain('localX = globalPt.x - disp.bounds.origin.x');
    expect(cursor).toContain('localY = globalPt.y - disp.bounds.origin.y');
    expect(cursor).not.toMatch(/\.scale\b/);
  });

  it('never applies a pixel scale factor to input coordinates anywhere', () => {
    expect(src).not.toMatch(/\bdisp\.scale\b|CGDisplayPixelsWide|logicalOrigin/);
  });
});

function swiftcAvailable(): boolean {
  if (!existsSync('/System/Library/Frameworks/CoreGraphics.framework')) return false;
  return spawnSync('swiftc', ['--version'], { stdio: 'ignore' }).status === 0;
}

const CAN_COMPILE = swiftcAvailable();

describe.skipIf(!CAN_COMPILE)('afk-desktop-input.swift toGlobalCoords (compiled)', () => {
  let dir = '';
  let bin = '';

  beforeAll(() => {
    dir = mkdtempSync(nodePath.join(os.tmpdir(), 'afk-coords-'));
    bin = nodePath.join(dir, 'coords');
    const harness = [
      'import Foundation',
      'import CoreGraphics',
      slice('func fail(', 'func succeed('),
      slice('struct DisplayInfo', 'func getDisplays'),
      slice('/// Convert display-relative', '/// Check whether CGEvent'),
      'let a = CommandLine.arguments',
      `let displays = [`,
      `  DisplayInfo(id: 1, bounds: CGRect(x: 0, y: 0, width: ${RETINA_W}, height: ${RETINA_H})),`,
      `  DisplayInfo(id: 2, bounds: CGRect(x: ${RETINA_W}, y: 0, width: 1920, height: 1080)),`,
      ']',
      'let p = toGlobalCoords(CGFloat(Double(a[1])!), CGFloat(Double(a[2])!), displayIndex: Int(a[3])!, displays: displays)',
      'print("\\(Int(p.x)),\\(Int(p.y))")',
    ].join('\n');
    const file = nodePath.join(dir, 'coords.swift');
    writeFileSync(file, harness);
    const res = spawnSync('swiftc', ['-o', bin, file], { encoding: 'utf8' });
    if (res.status !== 0) throw new Error(`swiftc failed: ${res.stderr}`);
  }, 120_000);

  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const run = (x: number, y: number, display = 0) =>
    spawnSync(bin, [String(x), String(y), String(display)], { encoding: 'utf8' });

  it('accepts (width-1, height-1) in points on a 2x display and posts it unscaled', () => {
    const res = run(RETINA_W - 1, RETINA_H - 1);
    expect(res.status).toBe(0);
    expect(res.stdout.trim()).toBe(`${RETINA_W - 1},${RETINA_H - 1}`);
  });

  it('accepts a right/bottom-half point that the scaled math used to reject', () => {
    const res = run(1200, 900);
    expect(res.status).toBe(0);
    expect(res.stdout.trim()).toBe('1200,900');
  });

  it('rejects a point just past the display edge', () => {
    const res = run(RETINA_W, 0);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('outside display 0');
  });

  it('offsets a secondary display by its origin in points', () => {
    const res = run(10, 20, 1);
    expect(res.status).toBe(0);
    expect(res.stdout.trim()).toBe(`${RETINA_W + 10},20`);
  });
});
