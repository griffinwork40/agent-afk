/**
 * Unit tests for the fetch-first scraper (src/http-client/scrape.ts).
 *
 * Strategy: inject `fetchFn` and `renderFn` so neither a real network nor a
 * real browser is touched. The behaviors under test are the escalation
 * decision (thin fetch → render), graceful degradation (render fails but we
 * keep thin fetch content), content-type handling, and abort propagation.
 */

import { describe, it, expect, vi } from 'vitest';
import { scrapeToMarkdown, binaryContentError } from './scrape.js';
import type { RenderFn } from './types.js';

/** A content-rich, server-rendered article (extracted text well over thin). */
function richHtml(marker = 'rich fetched body'): string {
  const paras = Array.from(
    { length: 6 },
    (_, i) =>
      `<p>Paragraph ${i + 1}: ${marker}. This sentence pads the article so the ` +
      `Readability heuristic selects it as the main content region of the page.</p>`,
  ).join('');
  return `<!DOCTYPE html><html><head><title>Article</title></head><body><article>
    <h1>Article</h1>${paras}</article></body></html>`;
}

/** A JS-gated shell — almost no server-rendered text. */
const SHELL_HTML = '<!DOCTYPE html><html><head><title>App</title></head><body><div id="root">Loading…</div></body></html>';

function makeResponse(opts: {
  status?: number;
  contentType?: string;
  body?: string;
  url?: string;
  headers?: Record<string, string>;
}): Response {
  const status = opts.status ?? 200;
  const headers = new Headers();
  if (opts.contentType !== undefined) headers.set('content-type', opts.contentType);
  for (const [k, v] of Object.entries(opts.headers ?? {})) headers.set(k, v);
  return {
    ok: status >= 200 && status < 300,
    status,
    url: opts.url ?? '',
    headers,
    text: async (): Promise<string> => opts.body ?? '',
  } as unknown as Response;
}

function freshSignal(): AbortSignal {
  return new AbortController().signal;
}

/**
 * Hermetic DNS seam for the SSRF egress guard (issue #575): resolves every
 * hostname to a fixed PUBLIC address so these tests never issue real DNS and
 * never depend on network reachability. Guard behaviour is covered in
 * `src/http-client/egress-guard.test.ts`; the guard's integration with this module is
 * covered by the `egress guard` describe block at the bottom of this file.
 */
const publicLookup = async (): Promise<readonly { address: string }[]> => [
  { address: '93.184.216.34' },
];

describe('scrapeToMarkdown — fetch-first happy path', () => {
  it('uses the fetch result and does NOT render when content is rich', async () => {
    const fetchFn = vi.fn(async () => makeResponse({ contentType: 'text/html', body: richHtml() }));
    const renderFn = vi.fn<RenderFn>(async () => ({ html: '', finalUrl: '', httpStatus: 200 }));

    const out = await scrapeToMarkdown('https://example.com/a', {
      fetchFn: fetchFn as unknown as typeof fetch,
      renderFn,
      timeoutMs: 5000,
      signal: freshSignal(),
      lookupFn: publicLookup,
    });

    expect(out.usedRender).toBe(false);
    expect(out.markdown).toContain('rich fetched body');
    expect(out.title).toBe('Article');
    expect(out.diagnostics).toEqual({
      fetch: {
        httpStatus: 200, finalUrl: 'https://example.com/a', contentType: 'text/html',
        rawBodyBytes: Buffer.byteLength(richHtml(), 'utf8'),
      },
      render: 'not-run',
    });
    expect(renderFn).not.toHaveBeenCalled();
  });
});

describe('scrapeToMarkdown — render escalation', () => {
  it('escalates to render when the fetched page is a thin JS shell', async () => {
    const fetchFn = vi.fn(async () => makeResponse({ contentType: 'text/html', body: SHELL_HTML }));
    const renderFn = vi.fn<RenderFn>(async () => ({
      html: richHtml('rendered after JS'),
      finalUrl: 'https://example.com/a',
      httpStatus: 200,
    }));

    const out = await scrapeToMarkdown('https://example.com/a', {
      fetchFn: fetchFn as unknown as typeof fetch,
      renderFn,
      timeoutMs: 5000,
      signal: freshSignal(),
      lookupFn: publicLookup,
    });

    expect(renderFn).toHaveBeenCalledOnce();
    expect(out.usedRender).toBe(true);
    expect(out.markdown).toContain('rendered after JS');
    expect(out.diagnostics).toMatchObject({
      fetch: { httpStatus: 200, rawBodyBytes: Buffer.byteLength(SHELL_HTML, 'utf8') },
      render: 'succeeded', renderHttpStatus: 200, renderFinalUrl: 'https://example.com/a',
    });
  });

  it('escalates to render when the plain fetch throws a network error', async () => {
    const fetchFn = vi.fn(async () => {
      throw new Error('ECONNRESET');
    });
    const renderFn = vi.fn<RenderFn>(async () => ({
      html: richHtml('rendered fallback'),
      finalUrl: 'https://example.com/a',
      httpStatus: 200,
    }));

    const out = await scrapeToMarkdown('https://example.com/a', {
      fetchFn: fetchFn as unknown as typeof fetch,
      renderFn,
      timeoutMs: 5000,
      signal: freshSignal(),
      lookupFn: publicLookup,
    });

    expect(renderFn).toHaveBeenCalledOnce();
    expect(out.usedRender).toBe(true);
    expect(out.markdown).toContain('rendered fallback');
    expect(out.diagnostics?.fetch).toBeUndefined();
    expect(out.diagnostics?.render).toBe('succeeded');
  });
});

describe('scrapeToMarkdown — graceful degradation', () => {
  it('returns the thin fetch content when render fails', async () => {
    const fetchFn = vi.fn(async () => makeResponse({ contentType: 'text/html', body: SHELL_HTML }));
    const renderFn = vi.fn<RenderFn>(async () => {
      throw new Error('Cannot find package playwright');
    });

    const out = await scrapeToMarkdown('https://example.com/a', {
      fetchFn: fetchFn as unknown as typeof fetch,
      renderFn,
      timeoutMs: 5000,
      signal: freshSignal(),
      lookupFn: publicLookup,
    });

    expect(out.usedRender).toBe(false);
    expect(out.markdown).toContain('Loading');
    expect(out.diagnostics?.render).toBe('failed');
  });

  it('throws when both fetch and render fail (no content at all)', async () => {
    const fetchFn = vi.fn(async () => {
      throw new Error('ENOTFOUND');
    });
    const renderFn = vi.fn<RenderFn>(async () => {
      throw new Error('Cannot find package playwright');
    });

    await expect(
      scrapeToMarkdown('https://example.com/a', {
        fetchFn: fetchFn as unknown as typeof fetch,
        renderFn,
        timeoutMs: 5000,
        signal: freshSignal(),
        lookupFn: publicLookup,
      }),
    ).rejects.toThrow(/could not retrieve/i);
  });

  it('does NOT label a missing unrelated package as a Playwright failure (issue #6103)', async () => {
    // A missing `sharp` (or any non-Playwright optional dep on the render path)
    // must not produce the "Playwright package not installed" or
    // "Playwright chromium binary not installed" labels — scrape.ts labels only
    // when isPlaywrightMissing / isChromiumBinaryMissing match.
    //
    // Fetch returns HTTP 403 with no body so `fetched` is null and the scraper
    // is forced to throw through the render-failure label path (scrape.ts:329-332).
    // That is the only code path that can attach a Playwright label; without a
    // fetch fallback the scraper must reject, and the rejection must NOT carry a
    // Playwright label because `isPlaywrightMissing` requires the word "playwright"
    // in the error message, which the `sharp` error does not contain.
    const fetchFn = vi.fn(async () =>
      makeResponse({ status: 403, contentType: 'text/html', body: '' }),
    );
    const renderFn = vi.fn<RenderFn>(async () => {
      throw new Error("Cannot find package 'sharp' imported from /node_modules/some-renderer/index.js");
    });

    await expect(
      scrapeToMarkdown('https://example.com/a', {
        fetchFn: fetchFn as unknown as typeof fetch,
        renderFn,
        timeoutMs: 5000,
        signal: freshSignal(),
        lookupFn: publicLookup,
      }),
    ).rejects.toSatisfy((err: unknown) => {
      if (!(err instanceof Error)) return false;
      const msg = err.message;
      // Must reject (both paths failed) but must NOT carry a Playwright label.
      return !msg.includes('Playwright package not installed') &&
             !msg.includes('Playwright chromium binary not installed') &&
             !/playwright/i.test(msg);
    });

    // Render was invoked (fetch failed so escalation fired immediately).
    expect(renderFn).toHaveBeenCalledOnce();
  });
});

describe('scrapeToMarkdown — content-type handling', () => {
  it('returns non-HTML text (JSON) verbatim without rendering', async () => {
    const fetchFn = vi.fn(async () =>
      makeResponse({ contentType: 'application/json', body: '{"hello":"world"}' }),
    );
    const renderFn = vi.fn<RenderFn>(async () => ({ html: '', finalUrl: '', httpStatus: 200 }));

    const out = await scrapeToMarkdown('https://api.example.com/x', {
      fetchFn: fetchFn as unknown as typeof fetch,
      renderFn,
      timeoutMs: 5000,
      signal: freshSignal(),
      lookupFn: publicLookup,
    });

    expect(out.markdown).toBe('{"hello":"world"}');
    expect(out.usedRender).toBe(false);
    expect(renderFn).not.toHaveBeenCalled();
  });

  it('throws a clear error for binary content', async () => {
    const fetchFn = vi.fn(async () =>
      makeResponse({ contentType: 'application/pdf', body: '%PDF-1.7…' }),
    );

    await expect(
      scrapeToMarkdown('https://example.com/doc.pdf', {
        fetchFn: fetchFn as unknown as typeof fetch,
        timeoutMs: 5000,
        signal: freshSignal(),
        lookupFn: publicLookup,
      }),
    ).rejects.toThrow(/binary content/i);
  });

  it('recommends extract_document for PDF binary content', async () => {
    const fetchFn = vi.fn(async () =>
      makeResponse({ contentType: 'application/pdf', body: '%PDF-1.7…' }),
    );

    await expect(
      scrapeToMarkdown('https://example.com/doc.pdf', {
        fetchFn: fetchFn as unknown as typeof fetch,
        timeoutMs: 5000,
        signal: freshSignal(),
        lookupFn: publicLookup,
      }),
    ).rejects.toThrow(/extract_document/);
  });

  it('recommends view_image for image binary content', async () => {
    const fetchFn = vi.fn(async () =>
      makeResponse({ contentType: 'image/png', body: '\x89PNG…' }),
    );

    await expect(
      scrapeToMarkdown('https://example.com/photo.png', {
        fetchFn: fetchFn as unknown as typeof fetch,
        timeoutMs: 5000,
        signal: freshSignal(),
        lookupFn: publicLookup,
      }),
    ).rejects.toThrow(/view_image/);
  });

  it('falls back to generic advice for unsupported image formats', async () => {
    // image/svg+xml, image/avif, image/tiff etc. are not supported by view_image
    // (which accepts only .png/.jpg/.gif/.webp) — they must NOT get the
    // view_image-specific hint; the generic branch mentions extract_document
    // conditionally and view_image for supported types only.
    const fetchFn = vi.fn(async () =>
      makeResponse({ contentType: 'image/svg+xml', body: '<svg/>' }),
    );

    await expect(
      scrapeToMarkdown('https://example.com/icon.svg', {
        fetchFn: fetchFn as unknown as typeof fetch,
        timeoutMs: 5000,
        signal: freshSignal(),
        lookupFn: publicLookup,
      }),
    ).rejects.toThrow(/For \.pdf.*extract_document/);
  });

  it('recommends bash download for audio binary content', async () => {
    const fetchFn = vi.fn(async () =>
      makeResponse({ contentType: 'audio/mpeg', body: 'ID3…' }),
    );

    await expect(
      scrapeToMarkdown('https://example.com/track.mp3', {
        fetchFn: fetchFn as unknown as typeof fetch,
        timeoutMs: 5000,
        signal: freshSignal(),
        lookupFn: publicLookup,
      }),
      // The generic branch's distinctive wording — not present in the
      // extractable or supported-image branches.
    ).rejects.toThrow(/For \.pdf.*extract_document/);
  });

  it('strips Content-Type parameters before classifying binary content', async () => {
    // A server can send `application/pdf; charset=utf-8` — the bare type
    // must still be classified as extractable after stripping the parameter.
    const fetchFn = vi.fn(async () =>
      makeResponse({ contentType: 'application/pdf; charset=utf-8', body: '%PDF-1.7…' }),
    );

    await expect(
      scrapeToMarkdown('https://example.com/doc.pdf', {
        fetchFn: fetchFn as unknown as typeof fetch,
        timeoutMs: 5000,
        signal: freshSignal(),
        lookupFn: publicLookup,
      }),
    ).rejects.toThrow(/extract_document/);
  });

  it('classifies binary content case-insensitively', async () => {
    // RFC 2045 says media types are case-insensitive; some servers capitalise.
    const fetchFn = vi.fn(async () =>
      makeResponse({ contentType: 'Image/PNG', body: '\x89PNG…' }),
    );

    await expect(
      scrapeToMarkdown('https://example.com/photo.PNG', {
        fetchFn: fetchFn as unknown as typeof fetch,
        timeoutMs: 5000,
        signal: freshSignal(),
        lookupFn: publicLookup,
      }),
    ).rejects.toThrow(/view_image/);
  });
});

// ---------------------------------------------------------------------------
// Direct unit tests for binaryContentError
// ---------------------------------------------------------------------------
describe('binaryContentError', () => {
  it('extractable branch: PDF returns extract_document hint', () => {
    const err = binaryContentError('application/pdf');
    expect(err.message).toMatch(/binary content \(application\/pdf\)/);
    expect(err.message).toContain('extract_document');
    expect(err.message).not.toContain('view_image');
  });

  it('extractable branch: ZIP returns extract_document hint', () => {
    const err = binaryContentError('application/zip');
    expect(err.message).toContain('extract_document');
    expect(err.message).not.toContain('view_image');
  });

  it('supported-image branch: image/png returns view_image hint', () => {
    const err = binaryContentError('image/png');
    expect(err.message).toMatch(/binary content \(image\/png\)/);
    expect(err.message).toContain('view_image');
    expect(err.message).not.toContain('extract_document');
  });

  it('supported-image branch: image/jpeg returns view_image hint', () => {
    const err = binaryContentError('image/jpeg');
    expect(err.message).toContain('view_image');
  });

  it('generic branch: unsupported image type returns generic hint mentioning both tools', () => {
    const err = binaryContentError('image/svg+xml');
    expect(err.message).toMatch(/binary content \(image\/svg\+xml\)/);
    expect(err.message).toContain('extract_document');
    expect(err.message).toContain('view_image');
    // Generic branch mentions both; must NOT use the view_image-only wording
    expect(err.message).not.toMatch(/use view_image to inspect it instead/);
  });

  it('generic branch: audio type returns generic hint', () => {
    const err = binaryContentError('audio/mpeg');
    expect(err.message).toMatch(/binary content \(audio\/mpeg\)/);
    expect(err.message).toContain('extract_document');
    expect(err.message).toContain('view_image');
  });
});

describe('scrapeToMarkdown — cancellation', () => {
  it('propagates an abort that occurs during fetch', async () => {
    const ac = new AbortController();
    const fetchFn = vi.fn(async () => {
      ac.abort(new Error('cancelled'));
      throw new Error('The operation was aborted');
    });

    await expect(
      scrapeToMarkdown('https://example.com/a', {
        fetchFn: fetchFn as unknown as typeof fetch,
        timeoutMs: 5000,
        signal: ac.signal,
        lookupFn: publicLookup,
      }),
    ).rejects.toThrow();
  });

  it('propagates an abort that occurs during render (Phase 3 signal.aborted guard)', async () => {
    // Branch: scrape.ts ~L170 — signal is aborted when the render catch block
    // runs. The renderFn fires the abort and then throws so the catch branch
    // sees signal.aborted === true and re-throws rather than degrading.
    const ac = new AbortController();
    const fetchFn = vi.fn(async () =>
      makeResponse({ contentType: 'text/html', body: SHELL_HTML }),
    );
    const renderFn = vi.fn<RenderFn>(async () => {
      ac.abort(new Error('render aborted'));
      throw new Error('render aborted');
    });

    await expect(
      scrapeToMarkdown('https://example.com/a', {
        fetchFn: fetchFn as unknown as typeof fetch,
        renderFn,
        timeoutMs: 5000,
        signal: ac.signal,
        lookupFn: publicLookup,
      }),
    ).rejects.toThrow(/render aborted/);
  });

  it('honors an abort that fires during the fetch-path extraction await', async () => {
    // Regression for the lazy-jsdom async boundary (PR #587): safeExtract /
    // extractReadableMarkdown do not observe the signal, so an abort landing
    // while the fetched HTML is being extracted must be caught by the post-await
    // guard. Here fetch resolves normally with rich (non-thin) HTML but the
    // signal aborts as the body is read; without the guard scrapeToMarkdown
    // would return a successful result after cancellation.
    const ac = new AbortController();
    const fetchFn = vi.fn(async () => {
      const res = makeResponse({ contentType: 'text/html', body: richHtml() });
      (res as { text: () => Promise<string> }).text = async () => {
        ac.abort(new Error('cancelled during extraction'));
        return richHtml();
      };
      return res;
    });
    const renderFn = vi.fn<RenderFn>(async () => ({ html: '', finalUrl: '', httpStatus: 200 }));

    await expect(
      scrapeToMarkdown('https://example.com/a', {
        fetchFn: fetchFn as unknown as typeof fetch,
        renderFn,
        timeoutMs: 5000,
        signal: ac.signal,
        lookupFn: publicLookup,
      }),
    ).rejects.toThrow();
    // The abort must short-circuit before any render escalation.
    expect(renderFn).not.toHaveBeenCalled();
  });

  it('honors an abort that fires during the render-path extraction await', async () => {
    // Regression for the lazy-jsdom async boundary (PR #587), Phase 3: the thin
    // fetch escalates to render, render resolves normally with rich HTML, but
    // the signal aborts around the render/extraction boundary. Only the
    // post-await guard catches this — the existing catch fires solely when
    // render or extraction throws. Without the guard the rich render result
    // would be returned as a success after cancellation.
    const ac = new AbortController();
    const fetchFn = vi.fn(async () => makeResponse({ contentType: 'text/html', body: SHELL_HTML }));
    const renderFn = vi.fn<RenderFn>(async () => {
      ac.abort(new Error('cancelled during render extraction'));
      return { html: richHtml('rendered'), finalUrl: 'https://example.com/a', httpStatus: 200 };
    });

    await expect(
      scrapeToMarkdown('https://example.com/a', {
        fetchFn: fetchFn as unknown as typeof fetch,
        renderFn,
        timeoutMs: 5000,
        signal: ac.signal,
        lookupFn: publicLookup,
      }),
    ).rejects.toThrow();
    expect(renderFn).toHaveBeenCalledOnce();
  });
});

describe('scrapeToMarkdown — render produces fewer chars than thin fetch', () => {
  it('returns the fetched content with usedRender:false when render yields less text', async () => {
    // Branch: scrape.ts ~L160 — render succeeds but renderedContent.textLength
    // is strictly less than fetched.textLength. The condition
    // `renderedContent.textLength >= fetched.textLength` is false so we fall
    // through to Phase 4 and return the thin fetched content with usedRender:false.
    //
    // Setup: the thin shell HTML has a visible "Loading…" word (a few chars of
    // text). The render returns a completely empty document — even fewer chars —
    // so the comparison flips and we keep the fetch result.
    const fetchFn = vi.fn(async () =>
      makeResponse({ contentType: 'text/html', body: SHELL_HTML }),
    );
    const emptyHtml = '<html><head><title></title></head><body></body></html>';
    const renderFn = vi.fn<RenderFn>(async () => ({
      html: emptyHtml,
      finalUrl: 'https://example.com/a',
      httpStatus: 200,
    }));

    const out = await scrapeToMarkdown('https://example.com/a', {
      fetchFn: fetchFn as unknown as typeof fetch,
      renderFn,
      timeoutMs: 5000,
      signal: freshSignal(),
      lookupFn: publicLookup,
    });

    // Render was invoked (thin fetch triggered escalation)…
    expect(renderFn).toHaveBeenCalledOnce();
    // …but the render produced less content, so we fell back to the fetch result.
    expect(out.usedRender).toBe(false);
    // The thin fetched content should be present (the "Loading" text from SHELL_HTML).
    expect(out.markdown).toContain('Loading');
    expect(out.diagnostics?.render).toBe('succeeded');
  });
});

describe('scrapeToMarkdown — SSRF egress guard (issue #575)', () => {
  /** Resolves every hostname to loopback — the DNS-rebinding scenario. */
  const rebindLookup = async (): Promise<readonly { address: string }[]> => [
    { address: '127.0.0.1' },
  ];

  it('passes a pre-request guard to the renderer for redirects and subresources', async () => {
    const fetchFn = vi.fn(async () => makeResponse({ contentType: 'text/html', body: SHELL_HTML }));
    const renderFn = vi.fn<RenderFn>(async (_url, renderOpts) => {
      await renderOpts.requestGuard?.('http://169.254.169.254/latest/meta-data/');
      return { html: richHtml('unreachable'), finalUrl: 'https://example.com/', httpStatus: 200 };
    });

    await expect(
      scrapeToMarkdown('https://example.com/', {
        fetchFn: fetchFn as unknown as typeof fetch,
        renderFn,
        timeoutMs: 5000,
        signal: freshSignal(),
        lookupFn: publicLookup,
      }),
    ).rejects.toThrow(/internal\/private address 169\.254\.169\.254/);
  });

  it('refuses an internal IP literal without fetching or rendering', async () => {
    const fetchFn = vi.fn(async () => makeResponse({ contentType: 'text/html', body: richHtml() }));
    const renderFn = vi.fn<RenderFn>(async () => ({
      html: richHtml('rendered'),
      finalUrl: 'http://169.254.169.254/',
      httpStatus: 200,
    }));

    await expect(
      scrapeToMarkdown('http://169.254.169.254/latest/meta-data/', {
        fetchFn: fetchFn as unknown as typeof fetch,
        renderFn,
        timeoutMs: 5000,
        signal: freshSignal(),
        lookupFn: publicLookup,
      }),
    ).rejects.toThrow(/internal\/private address 169\.254\.169\.254/);

    expect(fetchFn).not.toHaveBeenCalled();
    // Critical: the refusal must NOT degrade into the render escalation, which
    // is a second, independent egress path.
    expect(renderFn).not.toHaveBeenCalled();
  });

  it('refuses a hostname that resolves to loopback (DNS rebinding) and does NOT escalate to render', async () => {
    const fetchFn = vi.fn(async () => makeResponse({ contentType: 'text/html', body: richHtml() }));
    const renderFn = vi.fn<RenderFn>(async () => ({
      html: richHtml('rendered'),
      finalUrl: 'https://safe-looking.example/',
      httpStatus: 200,
    }));

    await expect(
      scrapeToMarkdown('https://safe-looking.example/', {
        fetchFn: fetchFn as unknown as typeof fetch,
        renderFn,
        timeoutMs: 5000,
        signal: freshSignal(),
        lookupFn: rebindLookup,
      }),
    ).rejects.toThrow(/internal\/private address 127\.0\.0\.1/);

    expect(fetchFn).not.toHaveBeenCalled();
    expect(renderFn).not.toHaveBeenCalled();
  });

  it('refuses a redirect hop that lands on internal space', async () => {
    const fetchFn = vi.fn(async () =>
      makeResponse({ status: 302, headers: { location: 'http://169.254.169.254/latest/' } }),
    );
    const renderFn = vi.fn<RenderFn>(async () => ({
      html: richHtml('rendered'),
      finalUrl: 'https://example.com/a',
      httpStatus: 200,
    }));

    await expect(
      scrapeToMarkdown('https://example.com/a', {
        fetchFn: fetchFn as unknown as typeof fetch,
        renderFn,
        timeoutMs: 5000,
        signal: freshSignal(),
        lookupFn: publicLookup,
      }),
    ).rejects.toThrow(/internal\/private address 169\.254\.169\.254/);

    // Only the first (public) hop was requested.
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(renderFn).not.toHaveBeenCalled();
  });

  it('refuses when the RENDER path redirects to internal space (post-navigation re-check)', async () => {
    // Fetch yields thin content → escalation fires; the render then reports a
    // finalUrl inside link-local space, which the post-check must catch.
    const fetchFn = vi.fn(async () => makeResponse({ contentType: 'text/html', body: SHELL_HTML }));
    const renderFn = vi.fn<RenderFn>(async () => ({
      html: richHtml('rendered from internal'),
      finalUrl: 'http://169.254.169.254/latest/meta-data/',
      httpStatus: 200,
    }));

    await expect(
      scrapeToMarkdown('https://example.com/a', {
        fetchFn: fetchFn as unknown as typeof fetch,
        renderFn,
        timeoutMs: 5000,
        signal: freshSignal(),
        lookupFn: publicLookup,
      }),
    ).rejects.toThrow(/internal\/private address 169\.254\.169\.254/);

    expect(renderFn).toHaveBeenCalledOnce();
  });

  it('allows an internal target when AFK_WEB_ALLOW_PRIVATE_HOSTS=1', async () => {
    vi.stubEnv('AFK_WEB_ALLOW_PRIVATE_HOSTS', '1');
    const fetchFn = vi.fn(async () => makeResponse({ contentType: 'text/html', body: richHtml('localhost body') }));

    const out = await scrapeToMarkdown('http://127.0.0.1:3000/', {
      fetchFn: fetchFn as unknown as typeof fetch,
      timeoutMs: 5000,
      signal: freshSignal(),
      lookupFn: publicLookup,
    });

    expect(out.markdown).toContain('localhost body');
    expect(fetchFn).toHaveBeenCalledOnce();
    vi.unstubAllEnvs();
  });
});

describe('scrapeToMarkdown — extraction advisory', () => {
  /**
   * A page whose visible text is dominated by regions Readability discards
   * (nav/aside/footer), so extraction succeeds and looks healthy while most of
   * the page's words never reach the model. This is the shape that produced the
   * silent-gap retry storm: rich enough to skip the render escalation, lossy
   * enough that a section the caller wanted can be missing.
   */
  function lossyHtml(): string {
    const filler = (label: string, n: number): string =>
      Array.from(
        { length: n },
        (_, i) =>
          `<p>${label} row ${i + 1}: this text exists in the source document and a human ` +
          `reading the page in a browser would see it rendered on screen.</p>`,
      ).join('');
    return (
      '<!DOCTYPE html><html><head><title>Docs</title></head><body>' +
      `<nav>${filler('nav', 40)}</nav>` +
      '<article><h1>Docs</h1><p>The one short paragraph Readability keeps as the article ' +
      'body, padded just enough to clear the thin-content floor and skip the render.</p>' +
      '<p>A second sentence of genuine article prose so extraction has a real region.</p>' +
      '</article>' +
      `<aside>${filler('aside', 40)}</aside><footer>${filler('footer', 40)}</footer>` +
      '</body></html>'
    );
  }

  it('attaches an advisory when extraction keeps little of the visible text', async () => {
    const fetchFn = vi.fn(async () => makeResponse({ contentType: 'text/html', body: lossyHtml() }));
    const renderFn = vi.fn<RenderFn>(async () => ({ html: '', finalUrl: '', httpStatus: 200 }));

    const out = await scrapeToMarkdown('https://example.com/docs', {
      fetchFn: fetchFn as unknown as typeof fetch,
      renderFn,
      timeoutMs: 5000,
      signal: freshSignal(),
      lookupFn: publicLookup,
    });

    // Behavior is unchanged: still a successful fetch-path result, no render.
    expect(out.usedRender).toBe(false);
    expect(renderFn).not.toHaveBeenCalled();
    expect(out.markdown.length).toBeGreaterThan(0);
    expect(out.advisory).toBeDefined();
    expect(out.advisory).toContain('mode: "raw"');
  });

  it('checks a rich rendered page for extraction loss', async () => {
    const fetchFn = vi.fn(async () => makeResponse({ contentType: 'text/html', body: SHELL_HTML }));
    const renderFn = vi.fn<RenderFn>(async () => ({
      html: lossyHtml(),
      finalUrl: 'https://example.com/docs',
      httpStatus: 200,
    }));

    const out = await scrapeToMarkdown('https://example.com/docs', {
      fetchFn: fetchFn as unknown as typeof fetch,
      renderFn,
      timeoutMs: 5000,
      signal: freshSignal(),
      lookupFn: publicLookup,
    });

    expect(out.usedRender).toBe(true);
    expect(out.advisory).toContain('mode: "raw"');
  });

  it('attaches no advisory to an ordinary article', async () => {
    const fetchFn = vi.fn(async () => makeResponse({ contentType: 'text/html', body: richHtml() }));
    const renderFn = vi.fn<RenderFn>(async () => ({ html: '', finalUrl: '', httpStatus: 200 }));

    const out = await scrapeToMarkdown('https://example.com/a', {
      fetchFn: fetchFn as unknown as typeof fetch,
      renderFn,
      timeoutMs: 5000,
      signal: freshSignal(),
      lookupFn: publicLookup,
    });

    expect(out.advisory).toBeUndefined();
  });

  it('attaches no advisory to a non-html body (no extraction ran)', async () => {
    const fetchFn = vi.fn(async () =>
      makeResponse({ contentType: 'application/json', body: JSON.stringify({ a: 1 }) }),
    );
    const renderFn = vi.fn<RenderFn>(async () => ({ html: '', finalUrl: '', httpStatus: 200 }));

    const out = await scrapeToMarkdown('https://example.com/api', {
      fetchFn: fetchFn as unknown as typeof fetch,
      renderFn,
      timeoutMs: 5000,
      signal: freshSignal(),
      lookupFn: publicLookup,
    });

    expect(out.advisory).toBeUndefined();
  });
});

// Contract: render-failure error trimming (issue #5878)
// When both fetch AND render fail, the combined error must be ONE line.
// Playwright's missing-browser failure emits a multi-line ASCII-art banner;
// the scraper must not forward it verbatim into the tool result.
describe('render-failure error message trimming', () => {
  // The exact banner text Playwright 1.x emits when the chromium executable is absent.
  const PLAYWRIGHT_BANNER_ERROR =
    "browserType.launch: Executable doesn't exist at /root/.cache/ms-playwright/chromium_headless_shell-1260/chrome-headless-shell-linux64/chrome-headless-shell\n" +
    '╔════════════════════════════════════════════════════════════╗\n' +
    '║ Looks like Playwright was just installed or updated.       ║\n' +
    '║ Please run the following command to download new browsers: ║\n' +
    '║                                                            ║\n' +
    '║     npx playwright install                                 ║\n' +
    '║                                                            ║\n' +
    '║ <3 Playwright Team                                         ║\n' +
    '╚════════════════════════════════════════════════════════════╝';

  it('trims the Playwright banner to one line and includes fetch status and install guidance', async () => {
    // fetch returns 403 — no body, falls through to render escalation
    const fetchFn = vi.fn(async () =>
      makeResponse({ status: 403, contentType: 'text/html', body: '' }),
    );
    const renderFn: RenderFn = async () => {
      throw new Error(PLAYWRIGHT_BANNER_ERROR);
    };

    await expect(
      scrapeToMarkdown('https://example.com/', {
        fetchFn: fetchFn as unknown as typeof fetch,
        renderFn,
        timeoutMs: 5000,
        signal: freshSignal(),
        lookupFn: publicLookup,
      }),
    ).rejects.toSatisfy((err: unknown) => {
      if (!(err instanceof Error)) return false;
      const msg = err.message;
      // Must be a single line
      if (msg.includes('\n')) return false;
      // Must contain box-drawing-free text — no ASCII art characters
      if (/[╔╗╚╝║═]/.test(msg)) return false;
      // Must reference the fetch failure
      if (!msg.includes('fetch failed') && !msg.includes('HTTP 403') && !msg.includes('403')) return false;
      // Must say render failed
      if (!msg.includes('render failed')) return false;
      return true;
    });
  });

  it('result message contains no box-drawing characters from the Playwright banner', async () => {
    const fetchFn = vi.fn(async () =>
      makeResponse({ status: 403, contentType: 'text/html', body: '' }),
    );
    const renderFn: RenderFn = async () => {
      throw new Error(PLAYWRIGHT_BANNER_ERROR);
    };

    let caughtMsg = '';
    try {
      await scrapeToMarkdown('https://example.com/', {
        fetchFn: fetchFn as unknown as typeof fetch,
        renderFn,
        timeoutMs: 5000,
        signal: freshSignal(),
        lookupFn: publicLookup,
      });
    } catch (err) {
      caughtMsg = err instanceof Error ? err.message : String(err);
    }

    expect(caughtMsg).not.toMatch(/[╔╗╚╝║═]/);
    expect(caughtMsg).not.toContain('\n');
  });

  it('a non-banner render failure keeps its first line intact', async () => {
    const fetchFn = vi.fn(async () =>
      makeResponse({ status: 403, contentType: 'text/html', body: '' }),
    );
    const renderFn: RenderFn = async () => {
      throw new Error('net::ERR_CONNECTION_REFUSED at https://example.com/');
    };

    let caughtMsg = '';
    try {
      await scrapeToMarkdown('https://example.com/', {
        fetchFn: fetchFn as unknown as typeof fetch,
        renderFn,
        timeoutMs: 5000,
        signal: freshSignal(),
        lookupFn: publicLookup,
      });
    } catch (err) {
      caughtMsg = err instanceof Error ? err.message : String(err);
    }

    expect(caughtMsg).toContain('net::ERR_CONNECTION_REFUSED');
    expect(caughtMsg).not.toContain('\n');
  });
});

// Contract: scrape.ts labels for Playwright-missing render failures (#5935 / #5970)
// The label is set at scrape.ts:329-332 and must use the correct wording for
// each of the two distinct failure modes.  These cases are NOT covered by
// web-scrape.test.ts (that file exercises the handler layer, not the scrape
// label itself — the handler's assertions pass regardless of the label because
// they match against `playwrightMissingHint` output appended by the handler).
describe('render-failure Playwright label (scrape.ts labels — issue #5970)', () => {
  it('labels a chromium-binary-missing render failure correctly', async () => {
    // "Executable doesn't exist" → isChromiumBinaryMissing → compact label
    const fetchFn = vi.fn(async () =>
      makeResponse({ status: 403, contentType: 'text/html', body: '' }),
    );
    const renderFn: RenderFn = async () => {
      throw new Error(
        "browserType.launch: Executable doesn't exist at /root/.cache/ms-playwright/chromium-1234/chrome",
      );
    };

    let caughtErr: unknown;
    try {
      await scrapeToMarkdown('https://example.com/', {
        fetchFn: fetchFn as unknown as typeof fetch,
        renderFn,
        timeoutMs: 5000,
        signal: freshSignal(),
        lookupFn: publicLookup,
      });
    } catch (err) {
      caughtErr = err;
    }

    expect(caughtErr).toBeInstanceOf(Error);
    const msg = (caughtErr as Error).message;
    // The compact label for binary-missing (scrape.ts:330)
    expect(msg).toContain('Playwright chromium binary not installed');
    // Must NOT use the package-missing label
    expect(msg).not.toContain('Playwright package not installed');
  });

  it('labels a package-missing render failure correctly', async () => {
    // "Cannot find package playwright" → isPlaywrightMissing (not binary) → package label
    const fetchFn = vi.fn(async () =>
      makeResponse({ status: 403, contentType: 'text/html', body: '' }),
    );
    const renderFn: RenderFn = async () => {
      throw new Error('Cannot find package playwright');
    };

    let caughtErr: unknown;
    try {
      await scrapeToMarkdown('https://example.com/', {
        fetchFn: fetchFn as unknown as typeof fetch,
        renderFn,
        timeoutMs: 5000,
        signal: freshSignal(),
        lookupFn: publicLookup,
      });
    } catch (err) {
      caughtErr = err;
    }

    expect(caughtErr).toBeInstanceOf(Error);
    const msg = (caughtErr as Error).message;
    // The compact label for package-missing (scrape.ts:332)
    expect(msg).toContain('Playwright package not installed');
    // Must NOT use the binary-missing label
    expect(msg).not.toContain('Playwright chromium binary not installed');
  });
});
