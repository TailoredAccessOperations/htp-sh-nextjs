/**
 * PerfEdge — asset-optimization & cache-policy layer for the still-firefly Worker.
 *
 * Ported from the @kitten BYTE worker (src/optimizer.js). Correct, single-pass
 * engine: reads the (≤2 MiB) built HTML once, catalogues it in a single regex
 * pass, rewrites the document, and only then assembles headers — so every
 * optimization is real and measurable.
 *
 * Applied techniques (tagged in the trace output):
 *   1. cache policy headers (Cache-Control / stale-while-revalidate)
 *   2. <link rel=preconnect> + dns-prefetch before </head>
 *   3. Link: <…>; rel=preload for render-blocking styles/scripts
 *   4. Speculation-Rules prefetch list for top same-origin destinations,
 *      emitted as the real <script type="speculationrules"> element
 *   5. <img loading="lazy" decoding="async"> below the fold, eager LCP
 *   6. post-load idle cleanup script (comment nodes + .purge-after-load)
 *   7. stream-boost video preload/play injection (src/stream-boost.js)
 *   8. body rebuilt as text/html without content-encoding, so Cloudflare's
 *      edge auto-gzips/brotli-compresses it (Vary survives from upstream)
 *
 * The worker's CSP is strict (no 'unsafe-inline' for scripts), so every
 * injected inline <script> carries a per-response nonce that
 * applyResponseSecurity (src/security.js) splices into script-src.
 */

import { readBounded } from './api-util.js';
import { refreshRewrittenValidator } from './http-cache.js';
import { streamBoostBlock } from './stream-boost.js';
import { NONCE_HEADER } from './security.js';
import { rewriteHtml, minifyCss } from './html-pagespeed.js';
import { imageDimensions, sniffImageType } from './image-probe.js';

/** HTML per page is ≤ ~66 KB built; hard cap guards the 128 MiB worker limit. */
const MAX_HTML_BYTES = 2 * 1024 * 1024;

/** Cache class for worker-rewritten HTML. The caller (index.js) may override. */
const DEFAULT_HTML_CACHE = 'public, max-age=0, s-maxage=60, must-revalidate, stale-while-revalidate=600';

/** Cap on Link: preload entries so the header stays well under 8 KB. */
const MAX_PRELOADS = 8;

/** Cap on speculation-rule prefetch URLs passed to the browser hint queue. */
const MAX_PREFETCH_URLS = 10;

const DEFAULT_STATIC_CACHE = 'public, max-age=86400, stale-while-revalidate=3600';
const SKIP_SCHEMES = /^(?:#|data:|blob:|javascript:|mailto:|tel:|about:)/i;
const HTTP = /^https?:\/\//i;

// ── PageSpeed filter defaults (override per-page via env SITE_OPT_*). ────────
// image/metadata stripping happens in src/media.js. Transcoding filters
// (recompress/convert/resize/sprites/responsive) are N/A here by design.
const ASSET_CAP = 16384; // dims live in the first bytes; inline caps are ≤ 4 KiB
const assetCache = new Map();
const MAX_ASSET_CACHE = 256; // bounded per-isolate cache, first-in evicted
const on = (v, d) => v !== undefined ? v !== '0' : d;

// Precompiled tag/attribute matchers (built once — hot path avoids recompiles).
const TAG_RE = /<(script|link|img|a)\b[^>]*>/gi;
const INLINE_SCRIPT_RE = /<script(?![^>]*\bsrc=)[\s\S]*?<\/script>/gi;
const STYLE_BODY_RE = /<style[\s\S]*?<\/style>/gi;

// Attr regexes are built lazily per name; each matches quoted (single/double)
// unquoted values — required because remove_quotes runs before this pass.
const ATTR_CACHE = Object.create(null);

/** CSP-safe nonce: 16 random URL-safe chars. */
const NONCE_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
function genNonce() {
  const b = crypto.getRandomValues(new Uint8Array(16));
  let s = '';
  for (let i = 0; i < b.length; i++) s += NONCE_CHARS[b[i] & 63];
  return s;
}

/**
 * Idle-time DOM cleanup injected before </body>: strips comment nodes and any
 * `.purge-after-load` elements after load so the browser drops that memory
 * without competing with initial paint. Minified, single allocation, no globals.
 */
function cleanupScript(nonce) {
  return `<script nonce="${nonce}">addEventListener("load",()=>{const clean=()=>{const t=performance.now(),c=[];const it=document.createNodeIterator(document.documentElement,NodeFilter.SHOW_COMMENT);let n;while(n=it.nextNode())c.push(n);c.forEach(e=>e.remove());document.querySelectorAll(".purge-after-load").forEach(e=>e.remove());console.log("[Cleaner] stripped "+c.length+" comments in "+(performance.now()-t).toFixed(1)+"ms")};"requestIdleCallback"in window?requestIdleCallback(clean):setTimeout(clean,200)});</script>`;
}

/** Timed+hex console trace — kept one-shot-per-phase. */
function trace(name, ms) {
  console.log(`[PERF] ${name}: ${ms.toFixed(2)}ms (0x${Math.round(ms * 1000).toString(16)}µs)`);
}

/** Pull an attribute out of a raw tag string ('' when absent). */
function attr(tagHtml, name) {
  let re = ATTR_CACHE[name];
  if (!re) {
    re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
    ATTR_CACHE[name] = re;
  }
  const m = re.exec(tagHtml);
  return m ? (m[1] ?? m[2] ?? m[3]) : '';
}

/**
 * Fetch a page-referenced asset through the ASSETS binding (bounded), caching
 * the prefix per isolate. Returns a Uint8Array of the first ≤ maxBytes, or
 * null when missing/oversized/unreadable. Local reads power insert_image_
 * dimensions and the inline_* filters without extra network round-trips.
 */
async function fetchAsset(env, absUrl, maxBytes = ASSET_CAP) {
  if (!env || !env.ASSETS) return null;
  if (assetCache.has(absUrl)) return assetCache.get(absUrl);
  let bytes = null;
  try {
    const res = await env.ASSETS.fetch(new URL(absUrl), {
      headers: { 'accept-encoding': 'identity' },
    });
    if (res && res.status === 200) {
      const ab = await readBounded(res, maxBytes);
      if (ab) bytes = ab.byteLength <= maxBytes ? new Uint8Array(ab) : null;
    }
  } catch {
    bytes = null;
  }
  if (assetCache.size >= MAX_ASSET_CACHE && !assetCache.has(absUrl)) {
    assetCache.delete(assetCache.keys().next().value);
  }
  assetCache.set(absUrl, bytes);
  return bytes;
}

/** Standard base64 (worker-safe — no Buffer). */
function toBase64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

/** PNG/JPEG/GIF/WebP/SVG → data: URL for inline_images, or '' when unknown. */
function dataUriFor(bytes) {
  const type = sniffImageType(bytes);
  if (!type) return '';
  const mime = type === 'svg' ? 'image/svg+xml' : `image/${type}`;
  return `data:${mime};base64,${toBase64(bytes)}`;
}

/** Resolve a URL attribute to an absolute URL, or '' for unlinkable schemes. */
function resolve(raw, origin) {
  if (!raw || SKIP_SCHEMES.test(raw)) return '';
  return HTTP.test(raw) ? raw : origin + (raw.startsWith('/') ? '' : '/') + raw;
}

/**
 * A single pass over the document catalogue: stylesheets, scripts, images and
 * same-origin navigation links. Inline <script>/<style> bodies are elided
 * first so tag-shaped strings inside JS/CSS never become "assets".
 */
function catalog(html) {
  const styles = [];
  const scripts = [];
  const imgs = [];
  const links = new Set();
  const seen = new Set();
  const clean = html
    .replace(INLINE_SCRIPT_RE, '')
    .replace(STYLE_BODY_RE, '');
  let m;
  while ((m = TAG_RE.exec(clean))) {
    const raw = m[0];
    if (m[1] === 'script') {
      const src = attr(raw, 'src');
      if (src && !seen.has(src)) {
        seen.add(src);
        scripts.push(src);
      }
    } else if (m[1] === 'link') {
      if ((attr(raw, 'rel') || '').toLowerCase() === 'stylesheet') {
        const href = attr(raw, 'href');
        if (href && !seen.has(href)) {
          seen.add(href);
          styles.push(href);
        }
      }
    } else if (m[1] === 'img') {
      const src = attr(raw, 'src');
      if (src && !seen.has(src)) {
        seen.add(src);
        imgs.push(src);
      }
    } else if (m[1] === 'a') {
      const href = attr(raw, 'href');
      if (href && !seen.has(href)) {
        seen.add(href);
        links.add(href);
      }
    }
  }
  return { styles, scripts, imgs, links };
}

/** First `n` same-origin, self-hosted URLs from a link set (deduped order). */
function prefetchCandidates(links, origin) {
  const out = [];
  const seen = new Set();
  for (const href of links) {
    const url = resolve(href, origin);
    if (!url || !HTTP.test(url)) continue;
    let hostOrigin;
    try {
      hostOrigin = new URL(url).origin;
    } catch {
      continue;
    }
    if (hostOrigin !== origin || seen.has(url)) continue; // exact same-origin only
    seen.add(url);
    out.push(url);
    if (out.length >= MAX_PREFETCH_URLS) break;
  }
  return out;
}

/** `<link rel=preconnect|dns-prefetch>` block for external origins. */
function preconnectBlock(origins) {
  if (!origins || !origins.length) return '';
  const links = [];
  for (const o of new Set(origins)) {
    if (!HTTP.test(o)) continue;
    links.push(`<link rel="preconnect" href="${o}" crossorigin>`);
    links.push(`<link rel="dns-prefetch" href="${o}">`);
  }
  return links.join('\n    ') + '\n    ';
}

/** Insert attributes before the closing `>` (or `/>`), preserving self-closing. */
function insertAttrs(tag, attrs) {
  return tag.replace(/\s*\/?>$/, (m) => {
    const slash = m.trim() === '/';
    return ` ${attrs}${slash ? ' />' : '>'}`;
  }).replace(/\s{2,}/, ' ');
}

/**
 * Rewrite images: eager/LCP imgs stay eager, the rest lazy; insert_image_
 * dimensions + prioritize_critical_images add width/height (from the cached
 * header probe) and fetchpriority=high on the first eager image; inline_images
 * swaps small same-origin images for data: URLs.
 */
async function decorateImages(html, imgs, origin, env) {
  if (!imgs.length) return html;
  const eager = new Set(imgs.slice(0, 2)); // first two = above the fold / LCP
  const seen = new Set();
  const insertDims = on(env.SITE_OPT_INSERT_DIMS, true);
  const inlineImages = on(env.SITE_OPT_INLINE_IMAGES, true);
  const lcpHigh = on(env.SITE_OPT_PRIORITIZE_LCP, true);
  const inlineCap = Math.max(0, Number(env.SITE_OPT_INLINE_IMAGES_CAP || 2048)) || 2048;

  // Precompute per-unique-src dims + data: for each same-origin image asset.
  const unique = new Map();
  for (const raw of imgs) {
    const abs = resolve(raw, origin);
    if (abs) unique.set(abs, null);
  }
  await Promise.all(
    [...unique.keys()].map(async (abs) => {
      unique.set(abs, { data: '', dims: null });
      const bytes = await fetchAsset(env, abs);
      if (!bytes) return;
      if (insertDims) unique.get(abs).dims = imageDimensions(bytes);
      if (inlineImages && bytes.byteLength <= inlineCap) {
        unique.get(abs).data = dataUriFor(bytes);
      }
    }),
  );

  return html.replace(/<img\b[^>]*?>/gi, (tag) => {
    const src = attr(tag, 'src');
    if (!src) return tag;
    const abs = resolve(src, origin);
    // An explicit loading="lazy" is the author telling us this image is below
    // the fold. It must win over the positional guess, or the tag ends up
    // carrying loading="lazy" AND fetchpriority="high" — contradictory hints
    // whose resolution is browser-defined, and which spend LCP budget on an
    // image that was meant to stay off the critical path.
    const explicitLazy = /loading\s*=\s*(?:"lazy"|'lazy'|lazy)/i.test(tag);
    const lcp = !explicitLazy && eager.has(src) && !seen.has(src);
    seen.add(src);
    let rebuilt = tag;
    const entry = abs ? unique.get(abs) : null;
    if (entry && entry.data) {
      rebuilt = rebuilt.replace(/\bsrc\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i, `src="${entry.data}"`);
    }
    if (entry && entry.dims && !(rebuilt.includes('width=') && rebuilt.includes('height='))) {
      rebuilt = insertAttrs(rebuilt, `width="${entry.dims.width}" height="${entry.dims.height}"`);
    }
    const extra =
      (rebuilt.includes('loading=') ? '' : lcp ? ' loading="eager"' : ' loading="lazy"') +
      (rebuilt.includes('decoding=') ? '' : ' decoding="async"') +
      (lcpHigh && lcp && !rebuilt.includes('fetchpriority=') ? ' fetchpriority="high"' : '');
    return extra ? insertAttrs(rebuilt, extra.trim()) : rebuilt;
  });
}

/**
 * inline_css / inline_javascript / defer_javascript: fold small same-origin
 * stylesheets into <style>, small scripts into a nonce-tagged inline <script>
 * (the CSP nonce is spliced into script-src by applyResponseSecurity), and
 * optionally (`SITE_OPT_DEFER_JS=1`, off by default due to load-order risk)
 * postpone classic scripts with defer.
 */
async function inlineExternal(html, info, origin, env, nonce) {
  const cssInline = on(env.SITE_OPT_INLINE_CSS, true);
  const cssCap = Math.max(0, Number(env.SITE_OPT_INLINE_CSS_BYTES || 2048)) || 2048;
  const jsInline = on(env.SITE_OPT_INLINE_JS, true);
  const jsCap = Math.max(0, Number(env.SITE_OPT_INLINE_JS_BYTES || 4096)) || 4096;
  const deferJs = on(env.SITE_OPT_DEFER_JS, false);
  const inlined = new Set();
  if (!env.ASSETS) return { html, inlined };

  const cssProbe = new Map();
  if (cssInline) {
    for (const raw of info.styles) {
      const abs = resolve(raw, origin);
      if (!abs) continue;
      const bytes = await fetchAsset(env, abs);
      if (!bytes || bytes.byteLength > cssCap) continue;
      const css = new TextDecoder().decode(bytes);
      // Only inline self-contained stylesheets: relative url() paths and
      // @import would break when the base URL moves into the document.
      if (!/@import\b/i.test(css) && !/url\(\s*["']?(?![a-z]+:|#|var\()/i.test(css)) {
        cssProbe.set(abs, css);
      }
    }
    for (const abs of cssProbe.keys()) inlined.add(abs);
  }

  const jsProbe = new Map();
  if (jsInline) {
    for (const raw of info.scripts) {
      const abs = resolve(raw, origin);
      if (!abs) continue;
      const bytes = await fetchAsset(env, abs);
      if (!bytes || bytes.byteLength > jsCap) continue;
      const js = new TextDecoder().decode(bytes);
      if (!/\b(?:import|export)\b/.test(js) && !/\bimport\s*\(/.test(js)) {
        jsProbe.set(abs, js);
      }
    }
    for (const abs of jsProbe.keys()) inlined.add(abs);
  }

  const cssTgts = new Set([...cssProbe.keys()]);
  const jsTgts = new Set([...jsProbe.keys()]);

  let out = html;
  if (cssTgts.size) {
    out = out.replace(/<link\b[^>]*?>/gi, (tag) => {
      if ((attr(tag, 'rel') || '').toLowerCase() !== 'stylesheet') return tag;
      const abs = resolve(attr(tag, 'href'), origin);
      const css = cssProbe.get(abs);
      if (css === undefined) return tag;
      if (!css) return tag;
      // A stylesheet is same-origin CSS we fetched ourselves, but a
      // "</style>" sequence inside it would still close the element early and
      // let the remainder be parsed as markup. Neutralise it for the same
      // reason the script path does.
      return `<style data-htp-inline>${css.replace(/<\/(style)/gi, '<\\/$1')}</style>`;
    });
  }
  if (jsTgts.size || deferJs) {
    out = out.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, (tok) => {
      const tag = tok.slice(0, tok.indexOf('</'));
      const src = attr(tag, 'src');
      const abs = resolve(src, origin);
      const js = jsProbe.get(abs);
      if (js !== undefined) {
        const typeM = /\btype=(?:(["'])(.*?)\1|([^\s>]+))/i.exec(tag);
        const type = typeM ? (typeM[2] ?? typeM[3]) : '';
        if (/^module$/i.test(type)) return tok; // module semantics don't inline
        return `<script nonce="${nonce}" data-htp-inline>${js.replace(/<\/script/gi, '<\\/script')}</script>`;
      }
      if (deferJs && !src) return tok; // inline (no src) scripts keep order
      if (deferJs && !/(?:\btype=|async|defer|nomodule)/i.test(tag)) {
        const rewritten = insertAttrs(tag, 'defer');
        return rewritten + tok.slice(tag.length);
      }
      return tok;
    });
  }

  return { html: out, inlined };
}

/**
 * Optimize the built HTML: catalogue, rewrite, and inject hint/cleanup nodes.
 * Returns the rewritten document plus the preload lines for the Link header and
 * the CSP nonce granted to the injected inline scripts.
 */
export async function optimizeHtml(html, request, env = {}) {
  const t0 = performance.now();
  const origin = new URL(request.url).origin;
  const nonce = genNonce();

  // PageSpeed HTML text filters (tokenizer-based, raw-text safe).
  const base = rewriteHtml(html, {
    removeComments: on(env.SITE_OPT_REMOVE_COMMENTS, true),
    collapseWhitespace: on(env.SITE_OPT_COLLAPSE_WS, true),
    removeQuotes: on(env.SITE_OPT_REMOVE_QUOTES, true),
    addHead: on(env.SITE_OPT_ADD_HEAD, true),
  });
  const info = catalog(base);

  const imaged = await decorateImages(base, info.imgs, origin, env);
  const { html: afterExt, inlined } = await inlineExternal(imaged, info, origin, env, nonce);

  const preloads = [];
  for (const u of info.styles.slice(0, MAX_PRELOADS)) {
    const abs = resolve(u, origin);
    if (abs && !inlined.has(abs)) preloads.push(`<${abs}>; rel=preload; as=style`);
  }
  for (const u of info.scripts.slice(0, MAX_PRELOADS)) {
    const abs = resolve(u, origin);
    if (abs && !inlined.has(abs)) preloads.push(`<${abs}>; rel=preload; as=script`);
  }

  const specUrls = prefetchCandidates(info.links, origin);
  // JSON.stringify does NOT escape <, > or /. A URL containing "</script>"
  // would close this element early, and because the tag carries a valid CSP
  // nonce the injected markup would execute INSIDE the policy. Escape the
  // same way the inline-JS path does at ~line 371.
  const specJson = JSON.stringify(specUrls).replace(/<\/(script)/gi, '<\\/$1');
  const specBlock = specUrls.length
    ? `<script type="speculationrules" nonce="${nonce}">{"prefetch":[{"source":"list","urls":${specJson}}]}</script>`
    : '';

  const preconnectOrigins = (env.PRECONNECT_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const pc = preconnectBlock(preconnectOrigins);

  let out = afterExt;
  const headBlock = pc;
  if (headBlock && out.includes('</head>')) {
    out = out.replace('</head>', `${headBlock}</head>`);
  }
  const bodyBlock = `${specBlock}${cleanupScript(nonce)}${streamBoostBlock(env, nonce)}`;
  if (out.includes('</body>')) {
    out = out.replace('</body>', `${bodyBlock}\n  </body>`);
  }

  trace('optimizeHtml rewrite+inline', performance.now() - t0);
  // The cleanup script (always present) is nonce-gated itself.
  return { html: out, preloads, specUrls, nonce, usedNonce: true };
}

/**
 * Response-level optimizer. HTML is optimized truly (catalogue + rewrite +
 * hint headers, tagged with the CSP nonce); every other asset gets a cache
 * policy and passes through.
 */
export async function optimizeResponse(response, request, env = {}) {
  const t0 = performance.now();
  const type = (response.headers.get('content-type') || '').toLowerCase();
  const isText = type.includes('text/html');

  // rewrite_css: conservative minify of text/css responses (bytes re-derived,
  // so cache policy is unchanged — hashed/immutable URLs stay deterministic).
  if (!isText && type.includes('text/css') && response.status === 200 && on(env.SITE_OPT_CSS_MINIFY, true)) {
    const buf = await readBounded(response, MAX_HTML_BYTES);
    if (buf) {
      const minified = new TextEncoder().encode(minifyCss(new TextDecoder().decode(buf)));
      if (minified.byteLength < buf.byteLength) {
        const headers = new Headers(response.headers);
        // The body changed, so the inherited ETag (and the encoding it was
        // measured under) no longer describe it. Recompute rather than just
        // dropping content-encoding, or revalidation can 304 the wrong bytes.
        await refreshRewrittenValidator(headers, minified);
        headers.set('content-length', String(minified.byteLength));
        return new Response(minified, { status: 200, statusText: response.statusText, headers });
      }
    }
    return new Response(buf ? new Uint8Array(buf) : response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }

  if (!isText || response.status < 200 || response.status >= 300 || !response.body) {
    const headers = new Headers(response.headers);
    if (!headers.has('cache-control') && response.status === 200) {
      headers.set('Cache-Control', DEFAULT_STATIC_CACHE);
    }
    trace('static passthrough headers', performance.now() - t0);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  const buf = await readBounded(response, MAX_HTML_BYTES);
  if (!buf) return response;
  const html = new TextDecoder().decode(buf);

  const tH = performance.now();
  const { html: optimized, preloads, specUrls, usedNonce, nonce } = await optimizeHtml(html, request, env);

  const headers = new Headers(response.headers);
  headers.delete('content-length');
  await refreshRewrittenValidator(headers, optimized);
  if (!headers.has('content-type')) headers.set('content-type', 'text/html; charset=utf-8');
  if (!headers.has('cache-control')) headers.set('Cache-Control', DEFAULT_HTML_CACHE);
  if (nonce && usedNonce) headers.set(NONCE_HEADER, nonce);
  if (preloads.length) headers.set('Link', preloads.join(', '));
  if (headers.get('cache-control')?.includes('s-maxage')) {
    const v = headers.get('vary');
    if (!v) headers.set('Vary', 'Accept-Encoding');
    else if (!/accept-encoding/i.test(v)) headers.set('Vary', `${v}, Accept-Encoding`);
  }
  try { assetHeaders(headers, catalog(html), preloads.length, specUrls.length); } catch {}

  const edgeDur = performance.now() - t0;
  const timing = [
    `edgeTotal;dur=${edgeDur.toFixed(3)}`,
    `htmlRewrite;dur=${(performance.now() - tH).toFixed(3)}`,
  ].join(', ');
  headers.set('Server-Timing', timing);

  trace('optimizeResponse total', edgeDur);
  if (specUrls.length) {
    trace(`speculation rules → ${specUrls.length} prefetch URLs`, 0);
  }

  return new Response(optimized, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

// Re-export for callers that only need the document rewriter.
export const optimizer = { optimizeHtml, optimizeResponse };
// Kitten AssetPreloadEngine-style catalog headers (bounded JSON).
import { computeE8PiMetrics as _e8 } from './e8-metrics.js';
const MAX_REPORT_LINKS = 8;
function assetHeaders(h, info, preloadCount, prefetchCount) {
  const js = info.scripts.length, css = info.styles.length, img = info.imgs.length;
  const linkSet = info.links instanceof Set ? info.links : new Set(info.links || []);
  const links = linkSet.size;
  h.set('X-Assets-Count', String(js + css + img));
  h.set('X-Assets-Tracked', String(js + css + img + links));
  h.set('X-Assets-Tracked-Map', JSON.stringify({ js, css, img }));
  h.set('X-Discovered-Links-Count', String(links));
  const sample = [];
  for (const l of linkSet) {
    if (sample.length >= MAX_REPORT_LINKS) break;
    if (/^[\x20-\x7e]{1,200}$/.test(l)) sample.push({ href: l, sig: _e8(0, l).e8SignatureHex });
  }
  h.set('X-Links-Speed-E8Pi-Report', JSON.stringify({ preloads: preloadCount, prefetch: prefetchCount, links: sample }));
}
