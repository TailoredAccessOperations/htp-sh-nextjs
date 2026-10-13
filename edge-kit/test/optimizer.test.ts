/**
 * optimizer.test.ts — the binary probes, the HTML/CSS filters, and the
 * optimizer's rewrite pipeline.
 *
 * The image tests build real (tiny) files byte by byte rather than shipping
 * fixtures, so the expected offsets in image-probe.js are asserted directly.
 * CRCs are intentionally blank: the probe reads offsets and never validates.
 */
import { describe, it, expect } from 'vitest';
import { imageDimensions, stripImageMetadata, sniffImageType } from '../src/image-probe.js';
import { rewriteHtml, tokenizeHtml, minifyCss, unquoteTag } from '../src/html-pagespeed.js';
import { optimizeHtml, optimizeResponse } from '../src/optimizer.js';
import { applyResponseSecurity, DEFAULT_CSP, NONCE_HEADER } from '../src/security.js';
import { streamBoostBlock } from '../src/stream-boost.js';

// ── fixtures ───────────────────────────────────────────────────────────────
const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function u8(...bytes: number[]) {
  return new Uint8Array(bytes);
}

/** Minimal PNG: sig + IHDR(w x h) + tEXt("hello") + IDAT + IEND. */
function miniPng(width = 16, height = 13) {
  const u32 = (v: number) => new Uint8Array([(v >> 24) & 0xff, (v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff]);
  const ihdr = new Uint8Array([...u32(width), ...u32(height), 8, 6, 0, 0, 0]);
  const fourcc = (s: string) => u8(...s.split('').map((c) => c.charCodeAt(0)));
  const parts = [
    u8(...PNG_SIG),
    u32(13), fourcc('IHDR'), ihdr, u8(0, 0, 0, 0),
    u32(5), fourcc('tEXt'), fourcc('hello'), u8(0, 0, 0, 0),
    u32(2), fourcc('IDAT'), u8(0x78, 0x9c), u8(0, 0, 0, 0),
    u32(0), fourcc('IEND'), u8(0xae, 0x42, 0x60, 0x82),
  ];
  const out = new Uint8Array(parts.reduce((a, b) => a + b.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** Minimal JPEG: SOI + APP0(JFIF) + APP1(EXIF) + SOF0(320x240) + EOI. */
function miniJpeg(width = 320, height = 240) {
  const sof = new Uint8Array([
    0xff, 0xc0, 0x00, 0x11, 8,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    3, 1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0,
  ]).slice(0, 19);
  const app0 = u8(0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 1, 1, 0, 0, 1, 0, 1, 0, 0);
  const app1 = u8(0xff, 0xe1, 0x00, 0x0a, 0x45, 0x78, 0x69, 0x66, 0x00, 0, 0, 0);
  const all = [u8(0xff, 0xd8), app0, app1, sof, u8(0xff, 0xd9)];
  const out = new Uint8Array(all.reduce((a, b) => a + b.length, 0));
  let o = 0;
  for (const p of all) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

const GIF = u8(0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x10, 0x00, 0x0f, 0x00, 0x80, 0x00);
// VP8L bit-packed: bits 0..13 = width-1 (1), bits 14..27 = height-1 (0).
const WEBP_L = u8(0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x4c, 0, 0, 0, 0, 0x2f, 0x01, 0x00, 0x00, 0x00);

// ── image-probe ────────────────────────────────────────────────────────────
describe('imageDimensions', () => {
  it('reads PNG IHDR', () => expect(imageDimensions(miniPng(640, 480))).toEqual({ width: 640, height: 480 }));
  it('reads JPEG SOFn', () => expect(imageDimensions(miniJpeg())).toEqual({ width: 320, height: 240 }));
  it('reads the GIF logical screen', () => expect(imageDimensions(GIF)).toEqual({ width: 16, height: 15 }));
  it('reads WebP lossless (VP8L)', () => expect(imageDimensions(WEBP_L)).toEqual({ width: 2, height: 1 }));
  it('returns null for non-images', () =>
    expect(imageDimensions(new TextEncoder().encode('hello world 1234'))).toBeNull());
});

describe('sniffImageType', () => {
  it('identifies every supported format', () => {
    expect(sniffImageType(miniJpeg())).toBe('jpeg');
    expect(sniffImageType(miniPng())).toBe('png');
    expect(sniffImageType(GIF)).toBe('gif');
    expect(sniffImageType(WEBP_L)).toBe('webp');
    expect(sniffImageType(u8(0x3c, 0x3f, 0x78, 0x6d))).toBe('svg');
  });
});

describe('stripImageMetadata', () => {
  it('drops JPEG APP1 EXIF without touching pixels or dimensions', () => {
    const res = stripImageMetadata(miniJpeg());
    expect(res).not.toBeNull();
    expect(res!.removed).toBeGreaterThan(0);
    expect(String.fromCharCode(...res!.stripped)).not.toContain('Exif');
    // The point of segment-stripping (vs re-encoding) is that it is lossless.
    expect(imageDimensions(res!.stripped)).toEqual({ width: 320, height: 240 });
  });

  it('drops PNG tEXt chunks', () => {
    const res = stripImageMetadata(miniPng());
    expect(res).not.toBeNull();
    expect(String.fromCharCode(...res!.stripped)).not.toContain('tEXt');
  });

  it('returns null when there is nothing to strip', () => {
    expect(stripImageMetadata(u8(0, 1, 2, 3, 4, 5, 6, 7, 8, 9))).toBeNull();
    expect(stripImageMetadata(GIF)).toBeNull(); // GIF/WebP not supported
  });
});

// ── html-pagespeed ─────────────────────────────────────────────────────────
describe('tokenizeHtml', () => {
  it('splits text / tag / rawtext / comment segments', () => {
    const types = tokenizeHtml('a<!--c-->b<script>if(a<b){}</script>c<p>x</p>').map((t) => t.type);
    expect(types).toContain('text');
    expect(types).toContain('comment');
    expect(types).toContain('tag');
    expect(types).toContain('rawclose');
  });
});

describe('rewriteHtml', () => {
  it('removes comments and collapses text whitespace OUTSIDE raw text', () => {
    const html =
      `<html>  <head>\n <title>  hi  </title> </head>\n<body>a  b <!--c-->\n` +
      `<script>if (a < b) { x(); }</script>\n <p>  spaced  out  </p>  </body>`;
    const out = rewriteHtml(html, {});
    // The whole point of the tokenizer: a regex pass would have eaten the
    // `if (a < b)` comparison as if it were a tag.
    expect(out).toContain('<script>if (a < b) { x(); }</script>');
    expect(out).not.toContain('<!--c-->');
    expect(out).toContain('<p> spaced out </p>');
  });

  it('preserves <pre> and <textarea> bodies verbatim', () => {
    const out = rewriteHtml('<pre>keep   this\n\n  exact</pre><textarea>  a  b </textarea>', {});
    expect(out).toContain('<pre>keep   this\n\n  exact</pre>');
    expect(out).toContain('<textarea>  a  b </textarea>');
  });

  it('keeps comments and CDATA when configured', () => {
    const out = rewriteHtml('<body><!--x--><![CDATA[  keep  ]]></body>', { removeComments: false });
    expect(out).toContain('<!--x-->');
    expect(out).toContain('<![CDATA[  keep  ]]>');
  });

  it('add_head inserts <head> right after <html>', () => {
    expect(rewriteHtml('<html><body>x</body></html>', {})).toMatch(/<html><head><\/head><body>/);
  });

  it('never adds a second <head>, and addHead:false disables it', () => {
    expect(rewriteHtml('<html><head><title>t</title></head></html>', {})).toContain('<head><title>');
    expect(rewriteHtml('<body>x</body>', { addHead: false })).not.toContain('<head>');
  });
});

describe('unquoteTag', () => {
  it('unquotes only values that cannot gain whitespace or meaning', () => {
    expect(unquoteTag('<img src="a.png" alt="a b" data-x="1" />')).toBe('<img src=a.png alt="a b" data-x=1 />');
  });
});

describe('minifyCss', () => {
  it('collapses whitespace, drops comments, keeps /*! licenses', () => {
    const css =
      `/*! keep me */\nbody {\n  color: red; /* drop */ width: 100px;\n}\n` +
      `@media (min-width: 600px) { .a , .b { float: left; } }`;
    expect(minifyCss(css)).toBe(
      `/*! keep me */body{color:red;width:100px}@media (min-width:600px){.a,.b{float:left}}`,
    );
  });

  it('never touches quoted strings or url() payloads', () => {
    const out = minifyCss(`a { content: "a : b"; background: url( 'x y.png' ); }`);
    expect(out).toContain('"a : b"');
    expect(out).toContain("url('x y.png')");
  });
});

// ── optimizer ──────────────────────────────────────────────────────────────
const O = 'https://example.test';

function stubAssets(map: Record<string, string | Uint8Array>) {
  return {
    ASSETS: {
      fetch: async (url: URL | string) => {
        const p = new URL(url).pathname;
        const entry = map[p];
        if (entry === undefined) return new Response(null, { status: 404 });
        const bytes = typeof entry === 'string' ? new TextEncoder().encode(entry) : entry;
        return new Response(bytes.buffer as ArrayBuffer, {
          status: 200,
          headers: { 'content-type': 'application/octet-stream', 'content-length': String(bytes.length) },
        });
      },
    },
  };
}

const req = () => new Request(`${O}/page`);

describe('optimizeHtml (no ASSETS binding)', () => {
  it('applies text rewrites and injects nonce-carrying scripts anyway', async () => {
    const html =
      `<html><head><title>  t  </title></head><body><p>a  b</p><!--c--><img src="/a.png"></body></html>`;
    const { html: out, preloads, usedNonce } = await optimizeHtml(html, req(), {});
    expect(out).not.toContain('<!--c-->');
    expect(out).toContain('<p>a b</p>');
    expect(out).toContain('<title> t </title>');
    expect(out).toMatch(/<script nonce="[A-Za-z0-9_-]{16}">/);
    expect(out).toMatch(/loading="eager"/);
    expect(preloads).toEqual([]);
    // The cleanup script is always injected, so the nonce is always used.
    expect(usedNonce).toBe(true);
  });
});

describe('optimizeHtml (with ASSETS binding)', () => {
  it('inserts dims, inlines small images/css/js, and skips cross-origin srcs', async () => {
    const env = stubAssets({
      '/img/a.png': miniPng(64, 48),
      '/css/s.css': 'body{ color: red; }\n',
      '/js/i.js': 'window.x=1;',
      '/js/big.js': 'export const a=1;', // module-ish → not inline-safe
    });
    const html =
      `<html><head><link rel="stylesheet" href="/css/s.css">` +
      `<link rel="stylesheet" href="https://cdn.example/style.css"></head>` +
      `<body><img src="/img/a.png"><script src="/js/i.js"></script><script src="/js/big.js"></script></body></html>`;
    const { html: out, preloads } = await optimizeHtml(html, req(), env);

    expect(out).toMatch(/<img src="data:image\/png;base64,[A-Za-z0-9+/=]+" width="64" height="48"/);
    expect(out).toContain('<style data-inline-css>body{ color: red; }');
    expect(out).toContain('window.x=1;');
    // remove_quotes runs first, so the unquoted attr form is what ships.
    expect(out).toContain('<script src=/js/big.js>');

    // Preloads cover exactly what was NOT inlined.
    const pl = preloads.join(' ');
    expect(pl).toContain('/js/big.js');
    expect(pl).toContain('https://cdn.example/style.css');
    expect(pl).not.toContain('/css/s.css');
  });

  it('adds defer when SITE_OPT_DEFER_JS=1, but only to plain classic scripts', async () => {
    const html =
      `<html><head></head><body><script src="/js/i.js"></script>` +
      `<script src="/js/b.js" async></script><script>inline();</script></body></html>`;
    const env = {
      ...stubAssets({ '/js/i.js': 'x=1;', '/js/b.js': 'y=1;' }),
      SITE_OPT_INLINE_JS: '0',
      SITE_OPT_DEFER_JS: '1',
    };
    const { html: out } = await optimizeHtml(html, req(), env);
    expect(out).toContain('<script src=/js/i.js defer>');
    // async wins: adding defer to an async script is a no-op at best.
    expect(out).toContain('<script src=/js/b.js async>');
    expect(out).toContain('<script>inline();</script>');
  });

  it('protects script raw text from whitespace collapse', async () => {
    const { html: out } = await optimizeHtml(
      '<html><body><script>const s = "  x  ";</script></body></html>',
      req(),
      stubAssets({}),
    );
    expect(out).toContain('const s = "  x  ";');
  });

  it('never inlines a stylesheet whose relative url() would rebase', async () => {
    // Regression: the guard was a single negative lookahead after `url(`, which
    // only matched `scheme:`, `#` and `var(`. A plain relative `url(img/x.png)`
    // sailed through, got inlined, and silently resolved against the document
    // instead of the stylesheet — a broken image with no error anywhere.
    // NOTE: the asset prefix cache is keyed by URL and lives for the isolate,
    // so each case below uses a distinct path rather than a shared one.
    const env = stubAssets({ '/css/relative.css': 'body{background:url(img/x.png)}' });
    const html = '<html><head><link rel="stylesheet" href="/css/relative.css"></head><body></body></html>';
    const { html: out } = await optimizeHtml(html, req(), env);
    expect(out).toContain('<link rel=stylesheet href=/css/relative.css>');
    expect(out).not.toContain('<style');
  });

  it('does inline a stylesheet whose url() targets are all absolute', async () => {
    const env = stubAssets({
      '/css/absolute.css': 'body{background:url("https://cdn.example/x.png")} a{background:url(#grad)}',
    });
    const html = '<html><head><link rel="stylesheet" href="/css/absolute.css"></head><body></body></html>';
    const { html: out } = await optimizeHtml(html, req(), env);
    expect(out).toContain('<style data-inline-css>');
  });

  it('does not inline a stylesheet carrying @import', async () => {
    const env = stubAssets({ '/css/imports.css': '@import "other.css";body{color:red}' });
    const html = '<html><head><link rel="stylesheet" href="/css/imports.css"></head><body></body></html>';
    const { html: out } = await optimizeHtml(html, req(), env);
    expect(out).not.toContain('<style');
  });
});

describe('LCP hints never contradict an explicit loading="lazy"', () => {
  // Regression: `eager` was positional (imgs.slice(0, 2)) with no regard for
  // the author's own loading attribute, so the second image ended up carrying
  // BOTH loading="lazy" and fetchpriority="high". Contradictory hints make the
  // browser's scheduling undefined and spend LCP budget on a below-fold image.
  const three =
    '<img src="/img/hero.png"><img src="/img/second.png" loading="lazy"><img src="/img/third.png">';
  const run = async () => (await optimizeHtml(`<html><body>${three}</body></html>`, req(), {})).html;

  it('does not bolt fetchpriority=high onto an explicitly lazy image', async () => {
    const second = /<img[^>]*second\.png[^>]*>/i.exec(await run())?.[0] ?? '';
    expect(second).toMatch(/loading=["']?lazy/i);
    expect(second).not.toContain('fetchpriority');
  });

  it('still promotes the real first image', async () => {
    expect(/<img[^>]*hero\.png[^>]*>/i.exec(await run())?.[0] ?? '').toContain('fetchpriority="high"');
  });

  it('emits no image with both loading=lazy and fetchpriority=high', async () => {
    for (const tag of (await run()).match(/<img\b[^>]*>/gi) ?? []) {
      expect(/loading=["']?lazy/i.test(tag) && /fetchpriority=["']?high/i.test(tag), tag).toBe(false);
    }
  });
});

describe('optimizeResponse', () => {
  const html = '<html><head><title>  t  </title></head><body><p>a  b</p></body></html>';

  it('rewrites HTML, drops content-encoding, and sets the nonce header', async () => {
    const res = new Response(html, {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8', 'content-encoding': 'gzip', 'content-length': '99' },
    });
    const out = await optimizeResponse(res, req(), {});
    // The body was rebuilt, so a stale encoding/length would corrupt it.
    expect(out.headers.get('content-encoding')).toBeNull();
    expect(out.headers.get('content-length')).toBeNull();
    expect(out.headers.get('cache-control')).toContain('s-maxage');
    expect(out.headers.get(NONCE_HEADER)).toMatch(/^[A-Za-z0-9_-]{16}$/);
    expect(out.headers.get('server-timing')).toContain('edgeTotal');
    expect(await out.text()).toContain('<p>a b</p>');
  });

  it('gives a cache policy to an unpoliced static passthrough', async () => {
    const res = new Response('body', { status: 200, headers: { 'content-type': 'image/png' } });
    const out = await optimizeResponse(res, req(), {});
    expect(out.headers.get('cache-control')).toContain('max-age=86400');
    expect(await out.text()).toBe('body');
  });

  it('leaves an error response body alone', async () => {
    const res = new Response('nope', { status: 404, headers: { 'content-type': 'text/html' } });
    const out = await optimizeResponse(res, req(), {});
    expect(out.status).toBe(404);
    expect(await out.text()).toBe('nope');
  });

  it('minifies CSS only when it actually saves bytes', async () => {
    const css = 'body {\n  color: red;   /* drop */\n}\n';
    const res = new Response(css, { status: 200, headers: { 'content-type': 'text/css' } });
    const out = await optimizeResponse(res, req(), {});
    expect(await out.text()).toBe('body{color:red}');
    expect(Number(out.headers.get('content-length'))).toBeLessThan(css.length);
  });
});

describe('the CSP nonce handoff', () => {
  it('the nonce lands in script-src, and script-src keeps no unsafe-inline', async () => {
    const env = { SITE_SECURITY_RES_SECURITY_HEADERS: '1' };
    const res = new Response('<html><body></body></html>', {
      status: 200,
      headers: { 'content-type': 'text/html', [NONCE_HEADER]: 'abc123' },
    });
    const out = applyResponseSecurity(res, req(), env);
    const csp = out.headers.get('content-security-policy')!;
    expect(csp).toContain('default-src \'self\'');
    // style-src may legitimately allow unsafe-inline; script-src may not.
    const scriptSrc = /script-src[^;]*/.exec(csp)![0];
    expect(scriptSrc).toContain("'nonce-abc123'");
    expect(scriptSrc).not.toContain('unsafe-inline');
    // The internal handoff header is consumed, never sent to the client.
    expect(out.headers.get(NONCE_HEADER)).toBeNull();
  });

  it('the default CSP locks down the classic injection escalations', () => {
    expect(DEFAULT_CSP).toContain("object-src 'none'");
    expect(DEFAULT_CSP).toContain("base-uri 'self'");
    expect(DEFAULT_CSP).toContain("frame-ancestors 'none'");
  });

  it('is a no-op when every toggle is off', () => {
    const res = new Response('x', { status: 200, headers: { 'x-powered-by': 'php' } });
    const out = applyResponseSecurity(res, req(), {});
    expect(out.headers.get('x-powered-by')).toBe('php');
  });
});

describe('streamBoostBlock', () => {
  it('injects a nonce-carrying IIFE by default', () => {
    const out = streamBoostBlock({}, 'n0nce');
    expect(out).toContain('nonce="n0nce"');
    expect(out).toContain('IntersectionObserver');
  });

  it('is disabled with SITE_STREAM_SCRIPT=0', () => {
    expect(streamBoostBlock({ SITE_STREAM_SCRIPT: '0' }, 'n')).toBe('');
  });
});
