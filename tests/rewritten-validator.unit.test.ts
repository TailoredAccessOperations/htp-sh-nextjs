import { describe, it, expect } from 'vitest';
import { optimizeResponse } from '../src/optimizer.js';
import { bodyEtag } from '../src/http-cache.js';

/**
 * Wiring tests for the rewritten-body validator.
 *
 * tests/http-cache.unit.test.ts pins the helper in isolation; these prove
 * optimizeResponse actually routes both of its rebuild paths through it. The
 * regression is a silent one — if the call were removed, every helper test would
 * still pass while rewritten documents went back to advertising the source
 * file's ETag.
 */

const req = () => new Request('https://htp.sh/');

/** A response as Workers Assets would hand it over: source bytes + its own tag. */
function asset(body: string, contentType: string, etag: string) {
  return new Response(body, {
    status: 200,
    headers: {
      'content-type': contentType,
      etag,
      'cache-control': 'public, max-age=0, s-maxage=60, must-revalidate',
    },
  });
}

describe('optimizeResponse — HTML rewrite', () => {
  const html = `<!doctype html><html><head><title>x</title></head><body>
    <img src="/a.png"><img src="/b.png"><img src="/c.png"><img src="/d.png">
    </body></html>`;

  it('replaces the source file ETag with one over the bytes actually sent', async () => {
    const res = await optimizeResponse(
      asset(html, 'text/html; charset=utf-8', '"source-file-tag"'),
      req(),
      {},
    );
    const body = await res.text();
    expect(res.headers.get('etag')).toBe(await bodyEtag(body));
    expect(res.headers.get('etag')).not.toBe('"source-file-tag"');
  });

  it('varies the rewritten document on Accept-Encoding', async () => {
    const res = await optimizeResponse(
      asset(html, 'text/html; charset=utf-8', '"source-file-tag"'),
      req(),
      {},
    );
    expect(res.headers.get('vary')).toMatch(/accept-encoding/i);
  });

  it('drops a content-encoding inherited from the source file', async () => {
    const up = new Response(html, {
      status: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        etag: '"source-file-tag"',
        'content-encoding': 'gzip',
      },
    });
    const res = await optimizeResponse(up, req(), {});
    expect(res.headers.get('content-encoding')).toBeNull();
  });

  it('keeps the document cache policy it was given', async () => {
    const res = await optimizeResponse(
      asset(html, 'text/html; charset=utf-8', '"t"'),
      req(),
      {},
    );
    expect(res.headers.get('cache-control')).toMatch(/s-maxage=60/);
  });
});

describe('optimizeResponse — CSS minify rewrite', () => {
  // Comfortably minifiable, so the rebuild branch is definitely taken.
  const css = `body {\n  color: #ff0000;\n  margin: 0px;\n}\n\nh1 {\n  color: #00ff00;\n}\n`;

  it('replaces the source ETag after minifying', async () => {
    const res = await optimizeResponse(asset(css, 'text/css', '"source-css-tag"'), req(), {});
    expect(res.headers.get('etag')).toBe(await bodyEtag(await res.text()));
    expect(res.headers.get('etag')).not.toBe('"source-css-tag"');
  });

  it('varies the minified stylesheet on Accept-Encoding', async () => {
    const res = await optimizeResponse(asset(css, 'text/css', '"source-css-tag"'), req(), {});
    expect(res.headers.get('vary')).toMatch(/accept-encoding/i);
  });

  it('is skipped entirely when CSS_MINIFY is off, leaving the source tag valid', async () => {
    const res = await optimizeResponse(asset(css, 'text/css', '"source-css-tag"'), req(), {
      SITE_OPT_CSS_MINIFY: '0',
    });
    // body untouched → the inherited tag still describes it, so it must survive
    expect(res.headers.get('etag')).toBe('"source-css-tag"');
  });
});

describe('optimizeResponse — untouched bodies', () => {
  it('leaves a binary passthrough ETag alone (body was not rebuilt)', async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    const up = new Response(png, {
      status: 200,
      headers: { 'content-type': 'image/png', etag: '"real-png-tag"' },
    });
    const res = await optimizeResponse(up, req(), {});
    expect(res.headers.get('etag')).toBe('"real-png-tag"');
  });
});
