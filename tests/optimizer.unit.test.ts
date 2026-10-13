import { describe, it, expect } from 'vitest';
import {
  imageDimensions,
  stripImageMetadata,
  sniffImageType,
} from '../src/image-probe.js';
import { rewriteHtml, tokenizeHtml, minifyCss, unquoteTag } from '../src/html-pagespeed.js';
import { optimizeHtml } from '../src/optimizer.js';

// ---------------------------------------------------------------- image-probe

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function u8(...bytes) {
  return new Uint8Array(bytes);
}

/**
 * Minimal PNG: sig + IHDR(w x h) + tEXt("hello") + IDAT + IEND.
 * CRCs are intentionally blank (the probe reads offsets, never validates CRC).
 */
function miniPng(width = 16, height = 13) {
  const u32 = (v) => new Uint8Array([(v >> 24) & 0xff, (v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff]);
  const ihdr = new Uint8Array([
    ...u32(width), ...u32(height), 8, 6, 0, 0, 0,
  ]);
  const parts = [
    u8(...PNG_SIG),
    u32(13), u8(...'IHDR'.split('').map((c) => c.charCodeAt(0))), ihdr, u8(0, 0, 0, 0),
    u32(5), u8(...'tEXt'.split('').map((c) => c.charCodeAt(0))), u8(...'hello'), u8(0, 0, 0, 0),
    u32(2), u8(...'IDAT'.split('').map((c) => c.charCodeAt(0))), u8(0x78, 0x9c), u8(0, 0, 0, 0),
    u32(0), u8(...'IEND'.split('').map((c) => c.charCodeAt(0))), u8(0xae, 0x42, 0x60, 0x82),
  ];
  const out = new Uint8Array(parts.reduce((a, b) => a + b.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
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
  for (const p of all) { out.set(p, o); o += p.length; }
  return out;
}

const GIF = u8(0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x10, 0x00, 0x0f, 0x00, 0x80, 0x00);
// VP8L bit-packed: bits 0..13 = width-1 (1), bits 14..27 = height-1 (0).
const WEBP_L = u8(0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x4c, 0, 0, 0, 0, 0x2f, 0x01, 0x00, 0x00, 0x00);

describe('image-probe dimensions', () => {
  it('reads PNG IHDR', () => {
    expect(imageDimensions(miniPng(640, 480))).toEqual({ width: 640, height: 480 });
  });
  it('reads JPEG SOFn', () => {
    expect(imageDimensions(miniJpeg())).toEqual({ width: 320, height: 240 });
  });
  it('reads GIF logical screen', () => {
    expect(imageDimensions(GIF)).toEqual({ width: 16, height: 15 });
  });
  it('reads WebP lossless (VP8L)', () => {
    expect(imageDimensions(WEBP_L)).toEqual({ width: 2, height: 1 });
  });
  it('returns null for non-images', () => {
    expect(imageDimensions(new TextEncoder().encode('hello world 1234'))).toBeNull();
  });
});

describe('image-probe sniff', () => {
  it('identifies each supported format', () => {
    expect(sniffImageType(miniJpeg())).toBe('jpeg');
    expect(sniffImageType(miniPng())).toBe('png');
    expect(sniffImageType(GIF)).toBe('gif');
    expect(sniffImageType(WEBP_L)).toBe('webp');
  });
});

describe('image-probe metadata strip', () => {
  it('drops JPEG APP1 EXIF without touching pixels or dims', () => {
    const src = miniJpeg();
    const res = stripImageMetadata(src);
    expect(res).not.toBeNull();
    expect(res.removed).toBeGreaterThan(0);
    const text = String.fromCharCode(...res.stripped);
    expect(text).not.toContain('Exif');
    expect(imageDimensions(res.stripped)).toEqual({ width: 320, height: 240 });
  });
  it('drops PNG tEXt text chunks', () => {
    const src = miniPng();
    const res = stripImageMetadata(src);
    expect(res).not.toBeNull();
    expect(String.fromCharCode(...res.stripped)).not.toContain('tEXt');
  });
  it('returns null when there is nothing to strip', () => {
    expect(stripImageMetadata(u8(0, 1, 2, 3, 4, 5, 6, 7, 8, 9))).toBeNull();
    expect(stripImageMetadata(GIF)).toBeNull(); // GIF/webp unsupported
  });
});

// ------------------------------------------------------------ html-pagespeed

describe('html-pagespeed rewriteHtml', () => {
  it('removes comments and collapses text whitespace outside raw text', () => {
    const html = `<html>  <head>\n <title>  hi  </title> </head>\n<body>a  b <!--c-->\n<script>if (a < b) { x(); }</script>\n <p>  spaced  out  </p>  </body>`;
    const out = rewriteHtml(html, {});
    expect(out).toContain('<script>if (a < b) { x(); }</script>');
    expect(out).not.toContain('<!--c-->');
    expect(out).toContain('<p> spaced out </p>');
  });

  it('preserves <pre> and <textarea> bodies verbatim', () => {
    const html = `<pre>keep   this\n\n  exact</pre><textarea>  a  b </textarea>`;
    const out = rewriteHtml(html, {});
    expect(out).toContain('<pre>keep   this\n\n  exact</pre>');
    expect(out).toContain('<textarea>  a  b </textarea>');
  });

  it('keeps license comments and CDATA when configured', () => {
    const html = `<body><!--x--><![CDATA[  keep  ]]></body>`;
    const out = rewriteHtml(html, { removeComments: false });
    expect(out).toContain('<!--x-->');
    expect(out).toContain('<![CDATA[  keep  ]]>');
  });

  it('add_head inserts <head> after <html>', () => {
    const out = rewriteHtml(`<html><body>x</body></html>`, {});
    expect(out).toMatch(/<html><head><\/head><body>/);
  });

  it('does not add_head when a head exists or when disabled', () => {
    expect(rewriteHtml(`<html><head><title>t</title></head></html>`, {})).toContain('<head><title>');
    expect(rewriteHtml(`<body>x</body>`, { addHead: false })).not.toContain('<head>');
  });
});

describe('html-pagespeed unquoteTag', () => {
  it('unquotes only attr values without whitespace or specials', () => {
    expect(unquoteTag(`<img src="a.png" alt="a b" data-x="1" />`)).toBe('<img src=a.png alt="a b" data-x=1 />');
  });
});

describe('html-pagespeed minifyCss', () => {
  it('collapses whitespace and drops comments, keeping /*! licenses', () => {
    const css = `/*! keep me */\nbody {\n  color: red; /* drop */ width: 100px;\n}\n@media (min-width: 600px) { .a , .b { float: left; } }`;
    const out = minifyCss(css);
    expect(out).toBe(`/*! keep me */body{color:red;width:100px}@media (min-width:600px){.a,.b{float:left}}`);
  });
  it('does not touch quoted strings or url() payloads', () => {
    const css = `a { content: "a : b"; background: url( 'x y.png' ); }`;
    const out = minifyCss(css);
    expect(out).toContain(`"a : b"`);
    expect(out).toContain(`url('x y.png')`);
  });
});

// ----------------------------------------------------------------- optimizer

const O = 'https://htp.sh';

function stubAssets(map) {
  return {
    ASSETS: {
      fetch: async (url) => {
        const p = new URL(url).pathname;
        const entry = map[p];
        if (entry === undefined) return new Response(null, { status: 404 });
        const bytes = typeof entry === 'string' ? new TextEncoder().encode(entry) : new Uint8Array(entry);
        return new Response(bytes.buffer, {
          status: 200,
          headers: {
            'content-type': 'application/octet-stream',
            'content-length': String(bytes.length),
          },
        });
      },
    },
  };
}

const envEmpty = {};
const req = () => new Request(`${O}/money`);

describe('optimizer optimizeHtml (no ASSETS)', () => {
  it('applies text rewrites and injects nonce scripts without ASSETS', async () => {
    const html = `<html><head><title>  t  </title></head><body><p>a  b</p><!--c--><img src="/av/money.png"></body></html>`;
    const { html: out, preloads, usedNonce } = await optimizeHtml(html, req(), envEmpty);
    expect(out).not.toContain('<!--c-->');
    expect(out).toContain('<p>a b</p>');
    expect(out).toContain('<title> t </title>');
    expect(out).toMatch(/<script nonce="[A-Za-z0-9_-]{16}">/); // cleanup script
    expect(out).toMatch(/loading="eager"/); // single-img page → first two stay eager
    expect(preloads).toEqual([]);
    expect(usedNonce).toBe(true); // cleanup script always present
  });
});

describe('optimizer optimizeHtml (with ASSETS)', () => {
  it('inserts dims, inlines small images/css/js, and skips cross-origin srcs', async () => {
    const tinyPng = miniPng(64, 48);
    const env = stubAssets({
      '/img/a.png': tinyPng,
      '/css/s.css': 'body{ color: red; }\n',
      '/js/i.js': 'window.x=1;',
      '/js/big.js': 'export const a=1;', // module-ish, not inline-safe
    });
    const html = `<html><head><link rel="stylesheet" href="/css/s.css"><link rel="stylesheet" href="https://cdn.example/style.css"></head><body><img src="/img/a.png"><script src="/js/i.js"></script><script src="/js/big.js"></script></body></html>`;
    const { html: out, preloads } = await optimizeHtml(html, req(), env);

    // dims inserted from the PNG probe
    expect(out).toMatch(/<img src="data:image\/png;base64,[A-Za-z0-9+/=]+" width="64" height="48"[^>]*>/);
    // inlined css dropped the link; i.js inlined; big.js (has export) stays external
    // remove_quotes strips quotes, so unquoted attrs are what's on the wire.
    expect(out).toContain('<style data-htp-inline>body{ color: red; }');
    expect(out).toContain('window.x=1;');
    expect(out).toContain('<script src=/js/big.js>');
    // preloads keep the module script + external css, drop inlined ones
    const pl = preloads.join(' ');
    expect(pl).toContain('/js/big.js');
    expect(pl).toContain('https://cdn.example/style.css');
    expect(pl).not.toContain('/css/s.css');
    expect(pl).not.toContain('/img/a.png');
  });

  it('adds defer when SITE_OPT_DEFER_JS=1 (classic scripts only)', async () => {
    const html = `<html><head></head><body><script src="/js/i.js"></script><script src="/js/b.js" async></script><script>inline();</script></body></html>`;
    const env = { ...stubAssets({ '/js/i.js': 'x=1;', '/js/b.js': 'y=1;' }), SITE_OPT_INLINE_JS: '0', SITE_OPT_DEFER_JS: '1' };
    // remove_quotes strips quotes first, so the unquoted attr form is expected.
    for (const [tag, has] of [
      ['<script src=/js/i.js defer>', true],
      ['<script src=/js/b.js async>', true], // async survives untouched
      ['<script>inline();</script>', true],  // inline (no src) keeps order
    ]) {
      const res = await optimizeHtml(html, req(), env);
      expect(res.html.includes(tag), tag).toBe(has);
    }
  });

  it('tokenizer protects script raw text from whitespace collapse', async () => {
    const html = `<html><body><script>const s = "  x  ";</script></body></html>`;
    const { html: out } = await optimizeHtml(html, req(), stubAssets({}));
    expect(out).toContain('const s = "  x  ";');
  });
});

// ------------------------------------------------------------- tokenize smoke

describe('tokenizeHtml', () => {
  it('splits text/tag/rawtext/comment segments', () => {
    const html = `a<!--c-->b<script>if(a<b){}</script>c<p>x</p>`;
    const types = tokenizeHtml(html).map((t) => t.type);
    expect(types).toContain('text');
    expect(types).toContain('comment');
    expect(types).toContain('tag');
    expect(types).toContain('rawclose');
  });
});
describe('optimizer LCP hints never contradict explicit loading=lazy', () => {
  // Regression: `eager` was built as imgs.slice(0, 2) with no regard for the
  // author's own loading attribute, so the second image in the document got
  // fetchpriority="high" bolted onto a tag that still said loading="lazy".
  // Contradictory hints make the browser's scheduling undefined and spend LCP
  // budget on a below-fold image.
  const threeImgs =
    '<img src="/img/hero.png"><img src="/img/second.png" loading="lazy"><img src="/img/third.png">';

  it('does not add fetchpriority=high to an explicitly lazy image', async () => {
    const { html: out } = await optimizeHtml(`<html><body>${threeImgs}</body></html>`, req(), envEmpty);
    const second = /<img[^>]*second\.png[^>]*>/i.exec(out)?.[0] ?? '';
    // Quotes are stripped by SITE_OPT_REMOVE_QUOTES, so match either form.
    expect(second).toMatch(/loading=["']?lazy/i);
    expect(second).not.toContain('fetchpriority');
  });

  it('still gives fetchpriority=high to the real first image', async () => {
    const { html: out } = await optimizeHtml(`<html><body>${threeImgs}</body></html>`, req(), envEmpty);
    const first = /<img[^>]*hero\.png[^>]*>/i.exec(out)?.[0] ?? '';
    expect(first).toContain('fetchpriority="high"');
  });

  it('produces no image with both loading=lazy and fetchpriority=high', async () => {
    const { html: out } = await optimizeHtml(`<html><body>${threeImgs}</body></html>`, req(), envEmpty);
    for (const tag of out.match(/<img\b[^>]*>/gi) ?? []) {
      const lazy = /loading=["']?lazy/i.test(tag);
      const high = /fetchpriority=["']?high/i.test(tag);
      expect(lazy && high, tag).toBe(false);
    }
  });
});
