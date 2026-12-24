/**
 * Tests for the base64 BYTE ceiling in enforceImageLimits: the cap is checked
 * FIRST, before any dimension probe and regardless of media type, so a block
 * over MAX_IMAGE_BASE64_CHARS is replaced even when its media type is unknown
 * or its dimensions undeterminable. Pixel-ceiling behaviour is covered by
 * _many-image-guard.ceiling.test.ts.
 *
 * Oversized payloads are built with 'A'.repeat(n) — the guard only ever looks
 * at `source.data.length` for the byte cap, so a fake payload keeps the test
 * fast and free of real image data.
 */

import { describe, it, expect } from 'vitest';
import type { MessageParam } from '@anthropic-ai/sdk/resources';
import {
  enforceImageLimits,
  MAX_IMAGE_BASE64_CHARS,
  type ImageLimitReport,
} from './_many-image-guard.js';
import { imageOmittedNoticeText } from './round-request.image-guard.js';

function base64Image(data: string, mediaType = 'image/png'): MessageParam {
  return {
    role: 'user',
    content: [
      { type: 'image', source: { type: 'base64', media_type: mediaType as 'image/png', data } },
    ] as MessageParam['content'],
  };
}

function toolResultWithImage(data: string, mediaType = 'image/png'): MessageParam {
  return {
    role: 'user',
    content: [
      {
        type: 'tool_result' as const,
        tool_use_id: 'tu_1',
        content: [
          { type: 'image', source: { type: 'base64', media_type: mediaType as 'image/png', data } },
        ],
      },
    ],
  };
}

function topBlock(msg: MessageParam): Record<string, unknown> {
  return (msg.content as unknown[])[0] as Record<string, unknown>;
}

function innerBlock(msg: MessageParam): Record<string, unknown> {
  const tr = (msg.content as unknown[])[0] as Record<string, unknown>;
  return (tr['content'] as unknown[])[0] as Record<string, unknown>;
}

describe('enforceImageLimits — base64 byte ceiling', () => {
  it('replaces a base64 image of MAX+4 chars with an imageOmitted text block', () => {
    const over = 'A'.repeat(MAX_IMAGE_BASE64_CHARS + 4);
    const msgs: MessageParam[] = [base64Image(over)];

    const report = enforceImageLimits(msgs);

    expect(report.omitted).toEqual([
      { width: null, height: null, mediaType: 'image/png', messageIndex: 0, reason: 'byte' },
    ]);
    expect(report.earliestMessageIndex).toBe(0);

    const block = topBlock(msgs[0]!);
    expect(block['type']).toBe('text');
    const parsed = JSON.parse(block['text'] as string);
    expect(typeof parsed.imageOmitted).toBe('string');
    expect(parsed.imageOmitted).toContain((MAX_IMAGE_BASE64_CHARS + 4).toLocaleString('en-US'));
    expect(parsed.base64Length).toBe(MAX_IMAGE_BASE64_CHARS + 4);
    expect(parsed.maxBase64Chars).toBe(MAX_IMAGE_BASE64_CHARS);
    expect(parsed.mediaType).toBe('image/png');
  });

  it('keeps a base64 image of exactly MAX chars (cap is inclusive)', () => {
    const atCap = 'A'.repeat(MAX_IMAGE_BASE64_CHARS);
    const msgs: MessageParam[] = [base64Image(atCap)];

    const report = enforceImageLimits(msgs);

    expect(report.omitted).toHaveLength(0);
    expect(report.earliestMessageIndex).toBeNull();
    // The block is untouched (dimension probe of 'A'-payload yields nothing).
    const block = topBlock(msgs[0]!);
    expect(block['type']).toBe('image');
    expect(((block['source'] as Record<string, unknown>)['data'] as string).length).toBe(MAX_IMAGE_BASE64_CHARS);
  });

  it('replaces an over-cap block with an unknown media type', () => {
    // The pixel pass deliberately skips unknown types; the byte cap does not.
    const over = 'A'.repeat(MAX_IMAGE_BASE64_CHARS + 1);
    const msgs: MessageParam[] = [base64Image(over, 'image/heic')];

    const report = enforceImageLimits(msgs);

    expect(report.omitted).toEqual([
      { width: null, height: null, mediaType: 'image/heic', messageIndex: 0, reason: 'byte' },
    ]);
    const parsed = JSON.parse(topBlock(msgs[0]!)['text'] as string);
    expect(parsed.mediaType).toBe('image/heic');
  });

  it('replaces an over-cap image nested in a tool_result', () => {
    const over = 'A'.repeat(MAX_IMAGE_BASE64_CHARS + 2);
    const msgs: MessageParam[] = [
      { role: 'assistant', content: 'ok' },
      toolResultWithImage(over),
    ];

    const report = enforceImageLimits(msgs);

    expect(report.imageCount).toBe(1);
    expect(report.omitted).toEqual([
      { width: null, height: null, mediaType: 'image/png', messageIndex: 1, reason: 'byte' },
    ]);
    expect(report.earliestMessageIndex).toBe(1);

    const block = innerBlock(msgs[1]!);
    expect(block['type']).toBe('text');
    const parsed = JSON.parse(block['text'] as string);
    expect(typeof parsed.imageOmitted).toBe('string');
    expect(parsed.base64Length).toBe(MAX_IMAGE_BASE64_CHARS + 2);
  });

  it('earliestMessageIndex is the smallest mutated message index across pixel and byte omissions', () => {
    // 29-char PNG headers parse: (3000,3000) is within the 8000px ceiling,
    // (9000,10) breaches it. The over-cap block sits in the FIRST message so
    // earliestMessageIndex must report the byte omission's index.
    const header = (w: number, h: number): string => {
      const buf = Buffer.alloc(29);
      buf.write('\x89PNG\r\n\x1a\n', 0, 'binary');
      buf.writeUInt32BE(13, 8);
      buf.write('IHDR', 12, 'ascii');
      buf.writeUInt32BE(w, 16);
      buf.writeUInt32BE(h, 20);
      return buf.toString('base64');
    };
    const msgs: MessageParam[] = [
      base64Image('A'.repeat(MAX_IMAGE_BASE64_CHARS + 4)), // index 0 — byte
      { role: 'assistant', content: 'ok' },
      base64Image(header(9000, 10)), // index 2 — pixel
    ];

    const report = enforceImageLimits(msgs);

    const byte = report.omitted.find((o) => o.reason === 'byte');
    const pixel = report.omitted.find((o) => o.reason === 'pixel');
    expect(byte).toBeDefined();
    expect(pixel).toBeDefined();
    expect(byte!.messageIndex).toBe(0);
    expect(pixel!.messageIndex).toBe(2);
    expect(pixel!.width).toBe(9000);
    expect(pixel!.height).toBe(10);
    expect(report.earliestMessageIndex).toBe(0);
  });
});

describe('imageOmittedNoticeText — byte and pixel clauses', () => {
  function report(omitted: ImageLimitReport['omitted']): ImageLimitReport {
    return {
      imageCount: omitted.length,
      maxDimension: 8000,
      manyImage: false,
      omitted,
      earliestMessageIndex: omitted.length > 0 ? omitted[0]!.messageIndex : null,
    };
  }

  it('byte-only omission renders one byte clause with correct grammar', () => {
    const text = imageOmittedNoticeText(
      report([
        { width: null, height: null, mediaType: 'image/png', messageIndex: 0, reason: 'byte' },
      ]),
    );
    expect(text).toContain('1 image was over the 10 MB base64 per-image limit');
    expect(text).toContain('was replaced with a text note');
    expect(text).not.toContain('per-side');
  });

  it('pixel + byte omissions render both clauses', () => {
    const text = imageOmittedNoticeText(
      report([
        { width: 9000, height: 10, mediaType: 'image/png', messageIndex: 0, reason: 'pixel' },
        { width: null, height: null, mediaType: 'image/jpeg', messageIndex: 1, reason: 'byte' },
      ]),
    );
    expect(text).toContain('1 image (9000x10) exceeded the 8000px per-side image limit');
    expect(text).toContain('1 image was over the 10 MB base64 per-image limit');
    expect(text).toContain('were replaced with a text note');
  });

  it('plural grammar for multiple byte omissions', () => {
    const text = imageOmittedNoticeText(
      report([
        { width: null, height: null, mediaType: 'image/png', messageIndex: 0, reason: 'byte' },
        { width: null, height: null, mediaType: 'image/png', messageIndex: 1, reason: 'byte' },
      ]),
    );
    expect(text).toContain('2 images were over the 10 MB base64 per-image limit');
  });
});