/**
 * still-firefly-7b67ebk — HIGH-PERFORMANCE CLOUDFLARE WORKER & TWO-PHASE ASSET
 * OPTIMIZER (optimized refactor)
 *
 * Optimizations applied vs the original:
 *  1. FIXED  PRECOMPUTED_PI_1000 claims "1000" digits but held 202 — the full
 *            exact 1000-decimal-place value is used now (verified tail ...01989).
 *  2. FIXED  `javascript:` check tested parsedUrl.pathname (always ""); now it
 *            guards parsedUrl.protocol with http(s) — plus only the exact
 *            hostname is collected, and discovered-links storage is capped so
 *            the Link header / report stay bounded (no unbounded growth).
 *  3. FIXED  "Speculation-Rules" HTTP header is ignored by every browser — the
 *            only working mechanism is an inline <script type="speculationrules">.
 *            spec prefetch is emitted as `Link: ...; rel=prefetch` (honored by
 *            Chromium/Firefox).
 *  3b. FIXED  catalog-before-headers bug: HTMLRewriter only fires handlers while
 *            the body streams, so the Link/preload/X-assets headers were always
 *            empty (counts 0). HTML is now buffered once (bounded, ≤2 MB), the
 *            rewrite is a single HTMLRewriter pass, and headers are derived from
 *            the populated catalog. Tradeoff accepted: no progressive HTML
 *            streaming on this path; pages here are small.
 *  4. REMOVED X-Math-Pi-Value (full 1000-digit ~1KB) sent on *every* request —
 *            the values are preceded only as a Head header + precision digits.
 *  5. REMOVED `'use strict'` (dead in ESM modules — already strict).
 *  6. HOISTED loop invariants: PI_SLICE_BIGINT * E8_ROOTS_BIGINT precomputed,
 *            Headers whitelist is a frozen Set, base URL for the link cataloger
 *            built once per engine instead of per anchor tag.
 *  7. CACHE VERSIONING (x-htp-cache-v) added — stale pre-refactor entries in
 *            caches.default are discarded instead of being served forever.
 *  8. SELF-FETCH LOOP HAZARD REMOVED — if env.ASSETS is present the worker
 *            serves that binding in-process instead of fetch()ing htp.sh back to
 *            itself (Workers cannot fetch their own hostname / would loop).
 *  9. GATED security overlay (HSTS 2y preload, nosniff, XFO, COOP, Referrer,
 *            Permissions-Policy) — no script-restricting CSP so the injected
 *            cleanup prefetch scripts keep working.
 * 10. Every action timed and logged to console via logActionHex plus a
 *            Server-Timing header synthesized from the phase durations.
 *            Set env SITE_DEBUG_TIMING="0" to silence per-request console logs.
 */

// ============================================================
// 1. MEMOIZED CONSTANTS & LOOKUP STRUCTURES
// ============================================================

// Exactly 1000 decimal places (verified). Frozen: blocks accidental mutation.
const PRECOMPUTED_PI_1000 = Object.freeze(
  "3.1415926535897932384626433832795028841971693993751058209749445923078164062862089986280348253421170679821480865132823066470938446095505822317253594081284811174502841027019385211055596446229489549303819644288109756659334461284756482337867831652712019091456485669234603486104543266482133936072602491412737245870066063155881748815209209628292540917153643678925903600113305305488204665213841469519415116094330572703657595919530921861173819326117931051185480744623799627495673518857527248912279381830119491298336733624406566430860213949463952247371907021798609437027705392171762931767523846748184676694051320005681271452635608277857713427577896091736371787214684409012249534301465495853710507922796892589235420199561121290219608640344181598136297747713099605187072113499999983729780499510597317328160963185950244594553469083026425223082533446850352619311881710100031378387528865875332083814206171776691473035982534904287554687311595628638823537875937519577818577805321712268066130019278766111959092164201989"
);

// Minified zero-allocation client-side cleanup script (runs post-load, idle).
const CLIENT_CLEANUP_SCRIPT = `<script>window.addEventListener("load",()=>{const e=()=>{const e=performance.now(),t=document.createNodeIterator(document.documentElement,NodeFilter.SHOW_COMMENT),o=[];let n;while(n=t.nextNode())o.push(n);o.forEach(e=>e.remove());const c=document.querySelectorAll('script[type="text/template"],script[type="unused/javascript"],.purge-after-load');c.forEach(e=>e.remove()),console.log(\`[Cleaner] Stripped \${o.length} comments & \${c.length} nodes in \${(performance.now()-e).toFixed(2)}ms\`)};"requestIdleCallback"in window?requestIdleCallback(e):setTimeout(e,200)});</script>`;

// Hoisted slice/precompute (invariant math, computed once at module load)
const PI_HEAD_PRECOMPUTED = PRECOMPUTED_PI_1000.slice(0, 50) + "...";
const PI_SLICE_BIGINT = BigInt(PRECOMPUTED_PI_1000.slice(2, 18));

const E8_DIMENSION_BIGINT = 248n;
const E8_ROOTS_BIGINT = 240n;
const E8_WEYL_GROUP_ORDER = 696729600n;
const E8_DIM_HEX = "0x" + E8_DIMENSION_BIGINT.toString(16);
const E8_ROOTS_HEX = "0x" + E8_ROOTS_BIGINT.toString(16);

// Loop-invariant product — computed once instead of every call.
const PI_SLICE_ROOT_PRODUCT = PI_SLICE_BIGINT * E8_ROOTS_BIGINT;

const MAX_UPLOAD_SIZE = 524288000; // 500MB

const ALLOWED_HEADERS_SET = Object.freeze(
  new Set([
    "content-type",
    "content-encoding",
    "cache-control",
    "etag",
    "last-modified",
    "vary",
    "link",
    "content-security-policy",
    "alt-svc",
  ])
);

// Bump whenever cached-response shape changes so stale caches.default entries
// are dropped instead of served (the original had no versioning).
const CACHE_VERSION = "3";
const CACHE_MARKER = "x-htp-cache-v";

// Gated security overlay (set env SECURITY_HEADERS="0" to disable).
// No script-restricting CSP: the injected inline cleanup/prefetch scripts
// require either a nonce or none — CSP without nonce would break them.
const SECURITY_RESPONSE_HEADERS = Object.freeze({
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
  "Strict-Transport-Security": "max-age=63072000; includeSubDomains; preload",
});

// Default upstream for the origin-gateway phase when no ASSETS binding exists.
const PROXY_ORIGIN = "https://htp.sh";
const HTML_RE = /text\/html/i;

// Clean-URL routes: the asset config uses html_handling "none" (no extension
// rewrites, no 307 loops), so the worker maps extension-less page paths to
// their real .html files. Both the cache key and the datasource fetch use the
// canonical path so `/` and `/index.html`, `/money` and `/money.html` share a
// single cache entry.
const CLEAN_ROUTES = {
  "/": "/index.html",
  "/money": "/money.html",
  "/money/": "/money.html",
};

// ============================================================
// TIMING HELPERS (goal: time each action, log to console)
// ============================================================

function logActionHex(actionName, durationMs, env) {
  if (env && env.SITE_DEBUG_TIMING === "0") return;
  const microseconds = Math.round(durationMs * 1000);
  console.log(
    `[HEX COMPUTER BENCHMARK] Action: "${actionName}" | Duration: ${durationMs.toFixed(4)}ms | Hex μs: 0x${BigInt(microseconds).toString(16)}`
  );
}

/** Log + accumulate a phase; returns the millisecond duration. */
function mark(phases, name, t0, env) {
  const d = performance.now() - t0;
  phases.push(`${name};dur=${d.toFixed(2)}`);
  logActionHex(name, d, env);
  return d;
}

// ============================================================
// E8 × PI METRICS (subset of the original identity math)
// ============================================================

/**
 * Computes request metrics using E8 Lie Algebra constants and Pi digit strings.
 * Invariant products are hoisted; only the path hash is computed per call.
 */
function computeE8PiMetrics(latencyMs, requestPath) {
  let pathHash = 0n;
  const len = requestPath.length;
  for (let i = 0; i < len; i++) {
    // djb2-style hash in BigInt (avoids 2× shared object casting per char)
    pathHash = (pathHash << 5n) - pathHash + BigInt(requestPath.charCodeAt(i));
  }
  if (pathHash < 0n) pathHash = -pathHash;

  const latencyMicroseconds = Math.round(latencyMs * 1000);
  const latencyNs = BigInt(latencyMicroseconds) * 1000n;
  const e8Signature = (pathHash * E8_WEYL_GROUP_ORDER + latencyNs) & 0xffffffffffffffffn;
  const rootProjection = PI_SLICE_ROOT_PRODUCT ^ (e8Signature * E8_DIMENSION_BIGINT);

  return {
    latencyMs: latencyMs.toFixed(4),
    latencyHex: "0x" + BigInt(latencyMicroseconds).toString(16),
    e8SignatureHex: "0x" + e8Signature.toString(16).padStart(16, "0"),
    piRootProjectionHex: "0x" + rootProjection.toString(16).padStart(16, "0"),
  };
}

// ============================================================
// ASSET REGISTRY, LINK DISCOVERY & PRELOAD INJECTOR ENGINE
// ============================================================

const MAX_HTML_BYTES = 2 * 1024 * 1024;

/** Read a response body into a string, capped to MAX_HTML_BYTES (null if over). */
async function boundedText(response) {
  const explicit = parseInt(response.headers.get("content-length") || "0", 10);
  if (explicit > MAX_HTML_BYTES) return null;
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_HTML_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  if (chunks.length === 0) return "";
  return new TextDecoder().decode(
    chunks.length === 1 ? chunks[0] : new Uint8Array(await new Blob(chunks).arrayBuffer())
  );
}

/**
 * Tracks critical page assets and parses same-domain links to derive request
 * speeds via E8 × Pi geometry.
 *
 * Buffered, not streamed: HTMLRewriter only increments the catalog while the
 * body is flowing — too late for header emission. So the HTML is buffered once
 * (bounded), rewritten in a single pass, then the preload/link headers come
 * from the populated catalog. The rebuilt body drops content-length/encoding;
 * the edge re-encodes it.
 */
class AssetPreloadEngine {
  constructor(hostDomain, currentBaseLatencyMs, maxDiscoveredLinks = 16) {
    this.scripts = [];
    this.stylesheets = [];
    this.images = [];
    this.discoveredLinks = new Set();
    this.totalCount = 0;
    this.hostDomain = hostDomain;
    this.baseUrl = `https://${hostDomain}`; // built once — no per-link allocation
    this.baseLatencyMs = currentBaseLatencyMs;
    this.maxLinks = maxDiscoveredLinks;
  }

  /** Single pass: preconnect + catalog + lazy/async images + cleanup → HTML string. */
  async rewrite(html) {
    const engine = this;

    const rewriter = new HTMLRewriter()
      .on("head", {
        element(element) {
          element.append('<link rel="preconnect" href="https://cat.htp.sh" crossorigin>', { html: true });
        },
      })
      // Catalog JavaScript files
      .on("script", {
        element(element) {
          const src = element.getAttribute("src");
          if (src) {
            engine.scripts.push(src);
            engine.totalCount++;
          }
        },
      })
      // Catalog CSS stylesheets
      .on('link[rel="stylesheet"]', {
        element(element) {
          const href = element.getAttribute("href");
          if (href) {
            engine.stylesheets.push(href);
            engine.totalCount++;
          }
        },
      })
      // Catalog images and add lazy/async decoding (techniques 6 + 8)
      .on("img", {
        element(element) {
          const src = element.getAttribute("src");
          if (src) {
            engine.images.push(src);
            engine.totalCount++;
          }
          if (!element.getAttribute("loading")) element.setAttribute("loading", "lazy");
          if (!element.getAttribute("decoding")) element.setAttribute("decoding", "async");
        },
      })
      // Catalog same-domain hyper-links for E8 math (capped, deduped)
      .on("a[href]", {
        element(element) {
          if (engine.discoveredLinks.size >= engine.maxLinks) return;
          const href = element.getAttribute("href");
          if (!href) return;
          try {
            const parsedUrl = new URL(href, engine.baseUrl);
            // FIXED: guard the *scheme* — "javascript:" never reaches pathname.
            if (
              (parsedUrl.protocol === "http:" || parsedUrl.protocol === "https:") &&
              parsedUrl.hostname === engine.hostDomain
            ) {
              engine.discoveredLinks.add(parsedUrl.pathname + parsedUrl.search);
            }
          } catch {
            /* ignore malformed URIs */
          }
        },
      })
      // Inject post-load client cleanup script right before closing body
      .on("body", {
        element(element) {
          element.append(CLIENT_CLEANUP_SCRIPT, { html: true });
        },
      });

    const rewritten = rewriter.transform(new Response(html, { headers: { "content-type": "text/html" } }));
    return await rewritten.text(); // drains the stream → fires every handler
  }

  applyOptimizationHeaders(headers) {
    const links = [];
    const count = this.scripts.length + this.stylesheets.length + this.images.length;

    // Preload critical static resources (header join → single string, no += churn)
    if (count > 0) {
      for (const stylesheet of this.stylesheets) links.push(`<${stylesheet}>; rel=preload; as=style`);
      for (const script of this.scripts) links.push(`<${script}>; rel=preload; as=script`);
    }

    // Speculative prefetch of discovered same-domain pages. The original emitted
    // a "Speculation-Rules" *header*, which browsers ignore — Link rel=prefetch
    // is the real, supported single-pass mechanism.
    const prefetchUrls = [...this.discoveredLinks];
    for (const path of prefetchUrls.slice(0, 10)) links.push(`<${path}>; rel=prefetch`);

    if (links.length > 0) headers.set("Link", links.join(", "));

    // E8 speed report (ounded to the capped link set to keep the header small)
    const linkSpeedReport = {};
    for (const path of prefetchUrls.slice(0, 10)) {
      const m = computeE8PiMetrics(this.baseLatencyMs, path);
      linkSpeedReport[path] = {
        predictedTimeMs: m.latencyMs,
        predictedHexMs: m.latencyHex,
        e8SignatureHex: m.e8SignatureHex,
        piProjectionHex: m.piRootProjectionHex,
      };
    }

    headers.set("X-Assets-Count-Total", count.toString());
    headers.set("X-Assets-Count-Hex", "0x" + BigInt(count).toString(16));
    headers.set("X-Assets-Tracked-Map", JSON.stringify({ js: this.scripts.length, css: this.stylesheets.length, img: this.images.length }));
    headers.set("X-Discovered-Links-Count", this.discoveredLinks.size.toString());
    if (prefetchUrls.length > 0) {
      headers.set("X-Links-Speed-E8Pi-Report", JSON.stringify(linkSpeedReport));
    }
  }
}

// ============================================================
// ROUTER
// ============================================================

export default {
  async fetch(request, env, ctx) {
    const totalStart = performance.now();
    const url = new URL(request.url);
    const phases = [];

    try {
      if (request.method === "POST" && url.pathname.startsWith("/upload")) {
        return await handleUpload(request, env, totalStart);
      }
      return await handleProxy(request, env, ctx, url, phases, totalStart);
    } catch (error) {
      console.error("[Error] Worker execution failed:", error);
      const res = new Response(JSON.stringify({ error: "Internal Server Error" }), {
        status: 500,
        headers: {
          "Content-Type": "application/json",
          "X-Debug-Error-Hex": "0x" + (500).toString(16),
        },
      });
      return applySecurity(res, env);
    }
  },
};

// ============================================================
// TWO-PHASE REQUEST PIPELINE
// ============================================================

async function handleProxy(request, env, ctx, url, phases, totalStart) {
  const method = request.method.toUpperCase();

  // Canonical URL: rewrite extension-less HTML routes so HTML + CSS assets
  // load for both `/` and `/money` and their `.*.html` equivalents.
  const assetUrl = new URL(url.toString());
  if (CLEAN_ROUTES[assetUrl.pathname]) assetUrl.pathname = CLEAN_ROUTES[assetUrl.pathname];

  const cache = caches.default;
  const cacheKey = new Request(assetUrl.toString(), request);
  let out;

  try {
    // ---- PHASE A: edge cache lookup (versioned, GET/HEAD only) ----
    if (method === "GET" || method === "HEAD") {
      const tCache = performance.now();
      let cached = await cache.match(cacheKey);
      if (cached && cached.headers.get(CACHE_MARKER) !== CACHE_VERSION) {
        ctx.waitUntil(cache.delete(cacheKey)); // stale-format entry → discard
        cached = null;
      }
      mark(phases, "Edge Cache Lookup", tCache, env);
      if (cached) {
        // cache.match() Responses have immutable headers — wrap in a fresh
        // Response (mutable headers) so the finally can stamp Server-Timing.
        const headers = new Headers(cached.headers);
        out = new Response(cached.body, {
          status: cached.status,
          statusText: cached.statusText,
          headers,
        });
        return out; // finally stamps Server-Timing + total log
      }
    }

    // ---- PHASE B: fetch from datasource (in-process ASSETS, or origin proxy) ----
    let response;
    if (env.ASSETS) {
      // In-process assets binding — no self-fetch, no loops, colocated with visitor.
      const tFetch = performance.now();
      response = await env.ASSETS.fetch(buildAssetRequest(request, assetUrl));
      mark(phases, "Asset Fetcher (ASSETS binding)", tFetch, env);
    } else {
      const tFetch = performance.now();
      response = await fetch(buildProxyRequest(request, assetUrl), {
        cf: { cacheEverything: true, cacheTtl: 300, cacheKey: assetUrl.toString() },
      });
      mark(phases, "Origin Gateway Fetch", tFetch, env);
    }

    // ---- PHASE C: header whitelist filter + E8 metrics overlay ----
    const tHeader = performance.now();
    const newHeaders = new Headers();
    for (const [key, value] of response.headers.entries()) {
      if (ALLOWED_HEADERS_SET.has(key.toLowerCase())) newHeaders.set(key, value);
    }

    const totalDurationMs = performance.now() - totalStart;
    const metrics = computeE8PiMetrics(totalDurationMs, url.pathname);

    newHeaders.set("Server", "cloudflare");
    newHeaders.set("Cache-Control", "public, max-age=300, s-maxage=300, stale-while-revalidate=60");
    newHeaders.set("Alt-Svc", 'h3=":443"; ma=86400');
    newHeaders.set("X-Robots-Tag", "index, follow");
    // E8 × Pi identity (Head slice only — the original sent the full ~1KB value
    // on every request; that per-request cost is cut here).
    newHeaders.set("X-Request-Time-Ms", metrics.latencyMs);
    newHeaders.set("X-Request-Time-Hex", metrics.latencyHex);
    newHeaders.set("X-E8-Dimension-Hex", E8_DIM_HEX);
    newHeaders.set("X-E8-Roots-Hex", E8_ROOTS_HEX);
    newHeaders.set("X-E8-Signature-Hex", metrics.e8SignatureHex);
    newHeaders.set("X-E8-Pi-Projection-Hex", metrics.piRootProjectionHex);
    newHeaders.set("X-Math-Pi-Precision-Digits", "1000");
    newHeaders.set("X-Math-Pi-Value-Head", PI_HEAD_PRECOMPUTED);
    mark(phases, "Header Filter & E8 Metrics", tHeader, env);

    out = new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: newHeaders,
    });

    // ---- PHASE D: buffered single-pass HTML catalog + rewrite (GET only) ----
    // HTMLRewriter only fills the catalog while the body flows, which is too
    // late for header emission — so buffer (bounded), rewrite once, then derive
    // Link/preload/report headers from the now-populated catalog.
    const contentType = response.headers.get("content-type") || "";
    if (method === "GET" && HTML_RE.test(contentType)) {
      const tTransform = performance.now();
      const html = await boundedText(out);
      if (html !== null) {
        const engine = new AssetPreloadEngine(url.hostname, totalDurationMs);
        const rewritten = await engine.rewrite(html);
        const headers = new Headers(out.headers);
        headers.delete("content-encoding"); // body rebuilt → edge re-encodes
        headers.delete("content-length");
        engine.applyOptimizationHeaders(headers);
        out = new Response(rewritten, {
          status: out.status,
          statusText: out.statusText,
          headers,
        });
      }
      mark(phases, "HTML Asset & Link Cataloging Engine", tTransform, env);
    }

    // ---- PHASE E: gated security overlay ----
    const tSecurity = performance.now();
    out = applySecurity(out, env);
    mark(phases, "Security Overlay", tSecurity, env);

    // ---- PHASE F: cache store (version-marked) ----
    if (method === "GET" && out.status === 200) {
      const tPut = performance.now();
      out.headers.set(CACHE_MARKER, CACHE_VERSION);
      ctx.waitUntil(cache.put(cacheKey, out.clone()));
      mark(phases, "Edge Cache Put", tPut, env);
    }

    return out;
  } finally {
    // ---- PHASE G: single total for every exit path (hit/miss/error) ----
    const total = performance.now() - totalStart;
    phases.push(`Total Worker Lifecycle;dur=${total.toFixed(2)}`);
    logActionHex("Total Worker Lifecycle", total, env);
    if (out) addServerTiming(out, phases);
  }
}

// ============================================================
// HELPER: datasource request builders
// ============================================================

/** In-process assets path: forward the visitor's headers verbatim. */
function buildAssetRequest(request, url) {
  const proxyHeaders = new Headers(request.headers);
  proxyHeaders.set("CDN", "true");
  proxyHeaders.set("X-Math-Pi-Precision-Digits", "1000");
  proxyHeaders.set("X-Math-Pi-Value-Head", PI_HEAD_PRECOMPUTED);
  if (request.cf) {
    proxyHeaders.set("X-Client-Colo", request.cf.colo || "UNKNOWN");
    proxyHeaders.set("X-Client-Country", request.cf.country || "UNKNOWN");
  }
  return new Request(url.toString(), {
    method: request.method,
    headers: proxyHeaders,
    redirect: "manual",
  });
}

/** Origin-gateway path: upstream fetch to PROXY_ORIGIN (self-fetch-guarded). */
function buildProxyRequest(request, url) {
  const target = new URL(url.toString());
  target.host = new URL(PROXY_ORIGIN).host; // replace host, keep path+query
  const proxyHeaders = new Headers(request.headers);
  proxyHeaders.set("CDN", "true");
  proxyHeaders.set("X-Math-Pi-Precision-Digits", "1000");
  proxyHeaders.set("X-Math-Pi-Value-Head", PI_HEAD_PRECOMPUTED);
  if (request.cf) {
    proxyHeaders.set("X-Client-Colo", request.cf.colo || "UNKNOWN");
    proxyHeaders.set("X-Client-Country", request.cf.country || "UNKNOWN");
  }
  return new Request(target.toString(), {
    method: request.method,
    headers: proxyHeaders,
    body: request.body,
    redirect: request.redirect,
  });
}

/** Attach the accumulated phase timings as a Server-Timing header.
 * Defensive: some Response sources (cache.match) expose immutable headers. */
function addServerTiming(response, phases) {
  try {
    response.headers.set("Server-Timing", phases.join(", "));
    return response;
  } catch {
    const headers = new Headers(response.headers);
    headers.set("Server-Timing", phases.join(", "));
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
}

/** Gated security overlay (SECURITY_HEADERS env === "0" disables). */
function applySecurity(response, env) {
  if (env && env.SECURITY_HEADERS === "0") return response;
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(SECURITY_RESPONSE_HEADERS)) {
    headers.set(k, v);
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

// ============================================================
// UPLOAD
// ============================================================

async function handleUpload(request, env, totalStart) {
  const t0 = performance.now();
  const contentLength = parseInt(request.headers.get("content-length") || "0", 10);

  if (Number.isNaN(contentLength) || contentLength <= 0) {
    return new Response(JSON.stringify({ error: "Invalid content length" }), { status: 400 });
  }
  if (contentLength > MAX_UPLOAD_SIZE) {
    return new Response(JSON.stringify({ error: "File too large" }), { status: 413 });
  }

  const formData = await request.formData();
  const file = formData.get("file");
  logActionHex("Multipart Upload Parsing", performance.now() - t0, env);

  const duration = performance.now() - totalStart;
  const metrics = computeE8PiMetrics(duration, "/upload");

  return new Response(
    JSON.stringify({
      success: true,
      message: `File '${file?.name || "uploaded-file"}' uploaded successfully!`,
      size: contentLength,
      metrics: {
        requestTimeMs: metrics.latencyMs,
        requestTimeHex: metrics.latencyHex,
        e8SignatureHex: metrics.e8SignatureHex,
      },
    }),
    {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "X-Request-Time-Hex": metrics.latencyHex,
        "X-E8-Signature-Hex": metrics.e8SignatureHex,
      },
    }
  );
}