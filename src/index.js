/**
 * still-firefly-7b67ebk — EDGE ASSET OPTIMIZER + SECURITY LAYER (htp.sh / workers.dev)
 *
 * Serves this worker's own ASSETS binding in-process (no network subrequest —
 * Cloudflare blocks a Worker from fetching its own hostname).
 *
 * Per-response pipeline (single pass, every layer ported from the @kitten BYTE
 * worker where noted):
 *   1. enrichRequest  (src/security.js)  — request-layer security headers
 *      carried on ASSETS subrequests (mTLS, visitor geo, IP hygiene).
 *   2. media          (src/media.js)     — RFC 7233 single-range policy for
 *      every video/audio/image path: Accept-Ranges, 206/416, immutable cache.
 *   3. optimizeResponse (src/optimizer.js) — HTML catalog + rewrite once
 *      (preconnect/dns-prefetch, Link: preloads, real <script
 *      type="speculationrules">, lazy/eager images, idle cleanup, stream-boost),
 *      non-HTML gets a cache policy and passes through.
 *   4. applyResponseSecurity (src/security.js) — CSP (nonce-spliced for the
 *      injected inline scripts), HSTS, nosniff, XFO, Referrer-Policy,
 *      Permissions-Policy, COOP/CORP, X-Robots-Tag; strips fingerprint headers.
 *   5. Header overlay — htp cache-control classes, content-type hints, E8 × Pi
 *      metrics, Vary, Server/Alt-Svc, Server-Timing.
 *
 * Same code serves the origin hostname (still-firefly-7b67ebk.doxbin.workers.dev)
 * without the edge Cache API layer. Local wrangler dev proxies to the ASSETS
 * binding via http://127.0.0.1 so the full optimized pipeline is what displays.
 */

import { applyResponseSecurity, enrichRequest } from './security.js';
import { applyE8Headers as stampE8 } from './e8-metrics.js';
import { optimizeResponse } from './optimizer.js';
import { mediaMime, wrapMediaResponse } from './media.js';
import { handleOsint } from './osint.js';
import { handleChat } from './chat.js';
import { handleAiGateway } from './ai-gateway.js';
import { wafRequest, wafBlockResponse } from './waf.js';
import { challengePage, challengeSecretFor } from './waf-challenge.js';
import { handleWafApi } from './waf-api.js';
import { ipKey } from './ai.js';
import { setVaryEncoding } from './http-cache.js';
import { handleTelegramVideo, parseTelegramVideoRequest } from './telegram-video.js';
import { handleArchivedSpark, isArchivedSpark } from './spark-archive.js';
import { handleMoneyApi } from './spend-control.js';
import { handleAbilities, handleVitals } from './abilities.js';

// Origin-phase guard: direct requests to this worker's own workers.dev host
// serve the ASSETS binding without the edge Cache API layer.
// `cat.htp.sh` is claimed by the separate @kitten BYTE archive worker, and
// Workers cannot fetch their own hostname, so assets are served in-process.
//
// SECURITY: the bypass is keyed on `Host` alone, which the Cloudflare edge
// validates against real routing. It was previously also keyed on an inbound
// `x-htp-origin: 1` header, which any client could set — that turned the edge
// cache into a no-cache mode for the whole site (skips both cache.match and
// cache.put) at zero cost to the sender. Never derive this from a
// client-controllable header.
const ORIGIN_HOST = "still-firefly-7b67ebk.doxbin.workers.dev";

// Bump CACHE_VERSION whenever the cached-response shape (headers/body) changes
// so stale pre-refactor entries in caches.default are discarded, not served.
// 2→3: rewritten HTML/CSS now carry an ETag recomputed from the final body plus
// Vary: Accept-Encoding, instead of inheriting the source file's tag. Entries
// cached under "2" still carry that stale tag, so they must be discarded rather
// than served until they age out on their own.
// 3→4: the cache key is the request URL alone, so a body edit to
// public/index.html, money.html, osint/index.html or chat/index.html is
// invisible to an entry already sitting in caches.default — the next visitor
// would get the pre-banner markup with a 200 and no indication anything had
// changed. Bumping is what forces those four documents to be re-fetched.
// 4→5: same reason as 3→4. The Access section now carries the registration panel
// and /js/cf-register.js, so public/index.html's body and its script list both
// changed again.
// 5→6: the / document now loads /js/live-tv.js (TV logic externalized so the
// strict CSP's script-src 'self' lets it run), and every HTML response carries a
// new Content-Security-Policy that allows the YouTube embed in frame-src.
// 6→7: the / document now loads /js/live-tv-<hash>.js (TV player switched to the
// plain no-IFrame-API embed to dodge YouTube's bot-check overlay; the JS asset is
// content-hashed so the edge cache can never serve a stale player build).
// 7→8: CRT plays /cdn/{1,2,3}/ebkpablo/68.mp4. The previous player build asked
// /telegram/video for a file URL; that response must not stay cached.
// 8→9: caption on the set no longer claims post 68 when the stream is the pin.
// 9→10: homepage is the 1.3.3.7 document again, with the television above it.
// 14→15: the homepage photograph frame is videos/777.mp4. The money_dreams
// mp3 element is gone, so a cached document would still start the old bed.
// 15→16: the photograph index shares the frame evenly, and a thumb seek holds
// the highlight until the new picture is reached. The player scripts are
// query-busted so a cached /js/htp-app.js cannot keep the old seek.
// 16→17: 777.mp4 is the first frame on the homepage and the default song.
// A cached document still had the player below the television, muted.
// 17→18: the homepage terminal is a python3 interpreter with an editor.
// A cached document still had the old tty and no repl.py.
const CACHE_VERSION = "18";
const CACHE_MARKER = "x-htp-cache-v";

/** @param {string} pathname */
function cacheControlFor(pathname) {
  const p = pathname.toLowerCase();
  if (p === "/" || p.endsWith(".html") || p.endsWith("/")) {
    return "public, max-age=0, s-maxage=60, must-revalidate, stale-while-revalidate=600";
  }
  if (
    p.startsWith("/imgs/satoshi/") ||
    p.startsWith("/btc/") ||
    p.startsWith("/money-team/") ||
    p === "/bitcoin.pdf" ||
    p === "/wallet.dat" ||
    /\/js\/(satoshi-21e8|btc-verify|btc-message)(\.js)?$/.test(p) ||
    p.startsWith("/js/vendor/noble-secp")
  ) {
    return "public, max-age=0, s-maxage=60, must-revalidate, stale-while-revalidate=600";
  }
  if (/\.(jpe?g|png|gif|webp|avif|ico|svg)$/.test(p)) {
    return "public, max-age=31536000, s-maxage=31536000, immutable";
  }
  if (/\.(mp3|ogg|wav|m4a|mp4|webm)$/.test(p)) {
    return "public, max-age=31536000, s-maxage=31536000, immutable";
  }
  if (/\.(pdf|dat|woff2?|ttf|otf|eot)$/.test(p)) {
    return "public, max-age=2592000, s-maxage=31536000, immutable";
  }
  if (/\.(js|css|map)$/.test(p)) {
    return "public, max-age=3600, s-maxage=86400, must-revalidate";
  }
  if (p.endsWith("robots.txt") || p.endsWith("favicon.ico")) {
    return "public, max-age=86400, s-maxage=604800";
  }
  return "public, max-age=300, s-maxage=3600";
}

/** @param {string} pathname */
function contentTypeHint(pathname) {
  const p = pathname.toLowerCase();
  if (p.endsWith(".html") || p === "/" || p.endsWith("/")) return "text/html; charset=utf-8";
  if (p.endsWith(".json")) return "application/json; charset=utf-8";
  if (p.endsWith(".txt") || p.endsWith("robots.txt")) return "text/plain; charset=utf-8";
  if (p.endsWith(".css")) return "text/css; charset=utf-8";
  if (p.endsWith(".js") || p.endsWith(".mjs")) return "text/javascript; charset=utf-8";
  if (p.endsWith(".svg")) return "image/svg+xml";
  if (p.endsWith(".ico")) return "image/x-icon";
  if (p.endsWith(".jpg") || p.endsWith(".jpeg")) return "image/jpeg";
  if (p.endsWith(".png")) return "image/png";
  if (p.endsWith(".webp")) return "image/webp";
  if (p.endsWith(".avif")) return "image/avif";
  if (p.endsWith(".mp3")) return "audio/mpeg";
  if (p.endsWith(".pdf")) return "application/pdf";
  if (p.endsWith("bitcoin.dat") || p.endsWith(".dat")) return "application/octet-stream";
  return null;
}

// ============================================================
// E8 × PI MATH (memoized constants)
// ============================================================

// Exactly 1000 decimal places (verified: slot 995-999 = ...01989) — the old
// short string claimed "1000" precision but carried only ~200 digits.
const PRECOMPUTED_PI_1000 = Object.freeze(
  "3.1415926535897932384626433832795028841971693993751058209749445923078164062862089986280348253421170679821480865132823066470938446095505822317253594081284811174502841027019385211055596446229489549303819644288109756659334461284756482337867831652712019091456485669234603486104543266482133936072602491412737245870066063155881748815209209628292540917153643678925903600113305305488204665213841469519415116094330572703657595919530921861173819326117931051185480744623799627495673518857527248912279381830119491298336733624406566430860213949463952247371907021798609437027705392171762931767523846748184676694051320005681271452635608277857713427577896091736371787214684409012249534301465495853710507922796892589235420199561121290219608640344181598136297747713099605187072113499999983729780499510597317328160963185950244594553469083026425223082533446850352619311881710100031378387528865875332083814206171776691473035982534904287554687311595628638823537875937519577818577805321712268066130019278766111959092164201989"
);

const PI_HEAD_PRECOMPUTED = PRECOMPUTED_PI_1000.slice(0, 50) + "...";
const PI_SLICE_BIGINT = BigInt(PRECOMPUTED_PI_1000.slice(2, 18));

const E8_DIMENSION_BIGINT = 248n;
const E8_ROOTS_BIGINT = 240n;
const E8_WEYL_GROUP_ORDER = 696729600n;
const E8_DIM_HEX = "0x" + E8_DIMENSION_BIGINT.toString(16);
const E8_ROOTS_HEX = "0x" + E8_ROOTS_BIGINT.toString(16);

// Must stay at or below the platform request-body cap (100 MB on workerd).
// Set above it, the 413 branch is unreachable and every oversized upload
// instead fails inside formData() and is misreported as "Malformed multipart
// body" — a misleading diagnostic during exactly the incident the limit exists
// for. Lowering the plan's cap does not break the app; the upload never worked
// at those sizes anyway.
const MAX_UPLOAD_SIZE = 100 * 1024 * 1024; // 100MB (workerd hard cap)

/**
 * Computes request metrics using E8 Lie Algebra constants and Pi digit strings.
 */
function computeE8PiMetrics(latencyMs, requestPath) {
  let pathHash = 0n;
  const len = requestPath.length;
  for (let i = 0; i < len; i++) {
    pathHash = (pathHash << 5n) - pathHash + BigInt(requestPath.charCodeAt(i));
  }
  if (pathHash < 0n) pathHash = -pathHash;

  const latencyMicroseconds = Math.round(latencyMs * 1000);
  const latencyNs = BigInt(latencyMicroseconds) * 1000n;
  const e8Signature = (pathHash * E8_WEYL_GROUP_ORDER + latencyNs) & 0xffffffffffffffffn;
  const rootProjection = (PI_SLICE_BIGINT * E8_ROOTS_BIGINT) ^ (e8Signature * E8_DIMENSION_BIGINT);

  return {
    latencyMs: latencyMs.toFixed(4),
    latencyHex: "0x" + BigInt(latencyMicroseconds).toString(16),
    e8SignatureHex: "0x" + e8Signature.toString(16).padStart(16, "0"),
    piRootProjectionHex: "0x" + rootProjection.toString(16).padStart(16, "0"),
  };
}

// Per-action console benchmark. Gated by env: SITE_DEBUG_TIMING="0" silences
// the per-request logs in production; Server-Timing headers are always emitted.
function logActionHex(actionName, durationMs, env) {
  if (env && env.SITE_DEBUG_TIMING === "0") return;
  const microseconds = Math.round(durationMs * 1000);
  const hexMicroseconds = "0x" + BigInt(microseconds).toString(16);
  console.log(`[HEX COMPUTER BENCHMARK] Action: "${actionName}" | Duration: ${durationMs.toFixed(4)}ms | Hex μs: ${hexMicroseconds}`);
}

/** Compact Server-Timing value for the current worker duration. */
function serverTiming(t0) {
  return `worker;dur=${(performance.now() - t0).toFixed(1)}`;
}

// Clean-URL map (module scope — no per-request reallocation)
// Bytes covered by /btc/PGP-ATTESTATION.json. The HTML optimizer and the
// JPEG/PNG metadata strip would change these hashes, so they are served raw.
const SIGNED_RAW_PATHS = new Set([
  "/money.html",
  "/imgs/satoshi/21e8.jpeg",
  "/av/money.png",
]);

const CLEAN_ROUTES = {
  "/": "/index.html",
  "/money": "/money.html",
  "/money/": "/money.html",
  "/love": "/love.html",
  "/love/": "/love.html",
  "/osint": "/osint/index.html",
  "/osint/": "/osint/index.html",
  "/chat": "/chat/index.html",
  "/chat/": "/chat/index.html",
  "/waf": "/waf.html",
  "/waf/": "/waf.html",
  "/money/pixelman": "/money/pixelman/web/index.html",
  "/money/pixelman/": "/money/pixelman/web/index.html",
  "/money/pixelman/web": "/money/pixelman/web/index.html",
  "/money/pixelman/web/": "/money/pixelman/web/index.html",
  "/maps": "/maps/index.html",
  "/maps/": "/maps/index.html",
  "/place": "/place/index.html",
  "/place/": "/place/index.html",
  "/directions": "/directions/index.html",
  "/directions/": "/directions/index.html",
  "/malware": "/malware.html",
  "/malware/": "/malware.html",
  "/linux": "/linux/index.html",
  "/linux/": "/linux/index.html",
  "/spy-kids": "/spy-kids/index.html",
  "/spy-kids/": "/spy-kids/index.html",
  "/1.3.3.7": "/1.3.3.7/index.html",
  "/1.3.3.7/": "/1.3.3.7/index.html",
  "/lulz": "/lulz/index.html",
  "/lulz/": "/lulz/index.html",
   };

function resolveAssetPath(pathname) {
  if (pathname === "") pathname = "/";
  if (CLEAN_ROUTES[pathname]) return CLEAN_ROUTES[pathname];
  // The stair is a client-routed app. Extensionless paths stay on its shell.
  if (pathname.startsWith("/lulz/") && !pathname.slice("/lulz/".length).includes(".")) {
    return "/lulz/index.html";
  }
  return pathname;
}

function applyE8Headers(headers, totalDurationMs, pathname) {
  const metrics = computeE8PiMetrics(totalDurationMs, pathname);
  headers.set("X-Request-Time-Ms", metrics.latencyMs);
  headers.set("X-Request-Time-Hex", metrics.latencyHex);
  headers.set("X-E8-Dimension-Hex", E8_DIM_HEX);
  headers.set("X-E8-Roots-Hex", E8_ROOTS_HEX);
  headers.set("X-E8-Signature-Hex", metrics.e8SignatureHex);
  headers.set("X-E8-Pi-Projection-Hex", metrics.piRootProjectionHex);
  headers.set("X-Math-Pi-Precision-Digits", "1000");
  headers.set("X-Math-Pi-Value-Head", PI_HEAD_PRECOMPUTED);
  return metrics;
}

/** Minimal plain 404 when asset missing / path blocked. */
function notFound(t0) {
  const body = "Not Found\n";
  return new Response(body, {
    status: 404,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=60",
      "X-Content-Type-Options": "nosniff",
      "Server-Timing": serverTiming(t0),
    },
  });
}

/** 405 for non-GET/HEAD on asset routes. */
function methodNotAllowed(allow = "GET, HEAD") {
  return new Response("Method Not Allowed", {
    status: 405,
    headers: {
      Allow: allow,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/** 502 when the ASSETS binding itself throws. */
function badGateway(t0) {
  return new Response("Bad Gateway", {
    status: 502,
    headers: {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Server-Timing": serverTiming(t0),
    },
  });
}

/**
 * Fetch the requested asset from the ASSETS binding with the request-layer
 * security headers applied, and stamp htp's cache class + content-type hint.
 * Error/4xx responses are handled here; 2xx pass through for media/HTML
 * composition in composeResponse.
 */
async function fetchBase(request, env, t0, devOrigin) {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") return methodNotAllowed();

  let pathname = resolveAssetPath(url.pathname);

  const base = pathname.split("/").pop() || "";
  if (
    base === ".DS_Store" ||
    base.startsWith("._") ||
    base === "backup.html" ||
    base.includes(" 2.") ||
    base.startsWith("_")
  ) {
    return notFound(t0);
  }

  if (
    pathname.startsWith("/btc/.venv") ||
    pathname.startsWith("/btc/gnupg") ||
    pathname.startsWith("/btc/docker-wallet") ||
    pathname.startsWith("/btc/bin") ||
    pathname.startsWith("/btc/cache") ||
    pathname.startsWith("/btc/full-verify") ||
    pathname.includes("/__pycache__/")
  ) {
    return notFound(t0);
  }

  const tFetch = performance.now();
  let assetReq;
  if (devOrigin) {
    const devUrl = new URL(`http://127.0.0.1${pathname}${url.search}`);
    assetReq = new Request(devUrl, {
      method: request.method,
      headers: request.headers,
      redirect: "manual",
    });
  } else {
    // The ASSETS binding routes by URL path and (with html_handling "none")
    // does NO extension/index resolution — so the subrequest MUST carry the
    // clean-URL-mapped pathname (/index.html) or /, /money, /love 404 live.
    const assetsUrl = new URL(pathname + url.search, "https://assets.local");
    assetReq = new Request(assetsUrl, {
      method: request.method,
      headers: request.headers,
      redirect: "manual",
    });
  }

  let res;
  try {
    res = await env.ASSETS.fetch(enrichRequest(assetReq, env));
  } catch {
    return badGateway(t0);
  }
  logActionHex("Asset Fetcher (ASSETS binding)", performance.now() - tFetch, env);

  if (res.status === 404) {
    const accept = request.headers.get("Accept") || "";
    if (!accept.includes("text/html") && pathname !== "/") {
      return notFound(t0);
    }
  }

  if (res.status >= 400) {
    const headers = new Headers(res.headers);
    headers.set("Cache-Control", "no-store");
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("Server-Timing", serverTiming(t0));
    setVaryEncoding(headers);
    const out = new Response(res.body, { status: res.status, statusText: res.statusText, headers });
    if (method === "HEAD") return new Response(null, { status: out.status, headers: out.headers });
    return out;
  }

  const headers = new Headers(res.headers);
  headers.set("Cache-Control", cacheControlFor(pathname));
  headers.set("Server-Timing", serverTiming(t0));
  setVaryEncoding(headers);

  const hint = contentTypeHint(pathname);
  const existing = headers.get("Content-Type") || "";
  if (hint && (!existing || hint.includes("charset"))) {
    headers.set("Content-Type", hint);
  } else if (existing.startsWith("text/html") && !existing.includes("charset")) {
    headers.set("Content-Type", "text/html; charset=utf-8");
  }

  const out = new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
  if (method === "HEAD") return new Response(null, { status: out.status, headers: out.headers });
  return out;
}

/**
 * Compose the per-asset response: media paths get the RFC 7233 range policy,
 * HTML (GET) gets the single-pass PerfEdge rewrite. Everything else passes
 * through with its fetchBase headers. Then the security + E8 + transport
 * overlay is applied once.
 */
async function composeResponse(res, pathname, request, env, t0) {
  const method = request.method.toUpperCase();
  const contentType = (res.headers.get("content-type") || "").toLowerCase();
  const isHtml = contentType.includes("text/html");

  let out = res;
  const media = mediaMime(pathname);
  if (media) {
    const tWrap = performance.now();
    const wrapped = await wrapMediaResponse(res, pathname, request, env, 0, !SIGNED_RAW_PATHS.has(pathname));
    if (wrapped) out = wrapped;
    logActionHex("Media Range Wrap", performance.now() - tWrap, env);
  } else if (isHtml && method === "GET" && res.body && !SIGNED_RAW_PATHS.has(pathname) && pathname !== "/lulz/index.html") {
    const tOpt = performance.now();
    out = await optimizeResponse(res, request, env);
    logActionHex("HTML Optimizer (PerfEdge)", performance.now() - tOpt, env);
  }

  const tHead = performance.now();
  res = out;
  setVaryEncoding(res.headers);
  res.headers.set("Server", "cloudflare");
  res.headers.set("Alt-Svc", 'h3=":443"; ma=86400');
  { const st = res.headers.get("Server-Timing"); res.headers.set("Server-Timing", st ? `${st}, ${serverTiming(t0)}` : serverTiming(t0)); }
  logActionHex("Header Overlay (E8 + transport)", performance.now() - tHead, env);

  const tSec = performance.now();
  const secured = applyResponseSecurity(res, request, env);
  logActionHex("Security Layer (CSP/headers)", performance.now() - tSec, env);

  return secured;
}

/**
 * Shared entry for both phases. `useCache=false` (origin host) skips the edge
 * Cache API layer; `devOrigin` proxies to localhost for wrangler dev.
 */
async function serveAssets(request, env, ctx, t0, { useCache, devOrigin }) {
  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") return applyResponseSecurity(methodNotAllowed(), request, env);

  const url = new URL(request.url);
  const pathname = resolveAssetPath(url.pathname);

  const cache = caches.default;
  const cacheKey = new Request(request.url, request);
  if (useCache && !devOrigin) {
    const tLookup = performance.now();
    const cached = await cache.match(cacheKey);
    if (cached) {
      if (cached.headers.get(CACHE_MARKER) === CACHE_VERSION) {
        logActionHex("Edge Cache Hit", performance.now() - tLookup, env);
        logActionHex("Total Worker Lifecycle", performance.now() - t0, env);
        return cached;
      }
      ctx.waitUntil(cache.delete(cacheKey)); // stale-format entry → discard
    }
    logActionHex("Edge Cache Miss", performance.now() - tLookup, env);
  }

  const base = devOrigin ? await fetchBase(request, env, t0, true) : await fetchBase(request, env, t0, false);
  const response = await composeResponse(base, pathname, request, env, t0);

  if (response.status === 200) {
    response.headers.set(CACHE_MARKER, CACHE_VERSION);
    if (useCache && method === "GET") {
      const tPut = performance.now();
      ctx.waitUntil(cache.put(cacheKey, response.clone()));
      logActionHex("Edge Cache Put", performance.now() - tPut, env);
    }
  }
  logActionHex("Total Worker Lifecycle", performance.now() - t0, env);
  return response;
}

// ============================================================
// UPLOAD (kept from the original handler)
// ============================================================

async function handleUpload(request, env, t0) {
  const contentLength = parseInt(request.headers.get("content-length") || "0", 10);

  if (Number.isNaN(contentLength) || contentLength <= 0) {
    return new Response(JSON.stringify({ error: "Invalid content length" }), { status: 400 });
  }
  if (contentLength > MAX_UPLOAD_SIZE) {
    return new Response(JSON.stringify({ error: "File too large" }), { status: 413 });
  }

  // The handler only understands multipart/form-data. Anything else (JSON,
  // raw text) would throw inside formData() and bubble up as a 500 — reject
  // it at the door with a clean 400 instead.
  const contentType = (request.headers.get("content-type") || "").toLowerCase();
  if (!contentType.startsWith("multipart/form-data")) {
    return new Response(JSON.stringify({ error: "Expected multipart/form-data" }), { status: 400 });
  }

  let formData;
  try {
    formData = await request.formData();
  } catch (err) {
    return new Response(JSON.stringify({ error: "Malformed multipart body" }), { status: 400 });
  }
  const file = formData.get("file");
  logActionHex("Multipart Upload Parsing", performance.now() - t0, env);

  const metrics = computeE8PiMetrics(performance.now() - t0, "/upload");

  return new Response(JSON.stringify({
    success: true,
    message: `File '${file?.name || "uploaded-file"}' uploaded successfully!`,
    size: contentLength,
    metrics: {
      requestTimeMs: metrics.latencyMs,
      requestTimeHex: metrics.latencyHex,
      e8SignatureHex: metrics.e8SignatureHex,
    },
  }), {
    status: 200,
    headers: {
      "X-HTP-47": "1.3.3.7",
      "X-APPLE": "17.0.0.1",
      "Content-Type": "application/json",
      "X-Request-Time-Hex": metrics.latencyHex,
      "X-E8-Signature-Hex": metrics.e8SignatureHex,
    },
  });
}

// ============================================================
// ROUTER
// ============================================================

export default {
  async fetch(request, env, ctx) {
    const t0 = performance.now();
    const res = await handleFetch(request, env, ctx, t0);
    let pathname = "/";
    try { pathname = new URL(request.url).pathname; } catch {}
    return stampE8(res, request, env, t0, pathname);
  },
};

const _innerHandler = {
  async fetch(request, env, ctx, t0) {
    const totalStart = t0 ?? performance.now();
    const url = new URL(request.url);
    const host = url.hostname.toLowerCase();
    // wrangler dev rewrites the request URL to the route host (e.g. htp.sh),
    // but leaves the true `Host:` header alone — use it to detect local dev
    // so localhost preview flows through the full edge-proxy pipeline.
    const incomingHost = (request.headers.get("host") || url.host).toLowerCase().replace(/:\d+$/, "");
    // wrangler dev rewrites BOTH the request URL and `Host:` header to the
    // route host (htp.sh), so host-based detection is useless there — use the
    // dev-only IS_LOCAL_DEV var (defined in gitignored .env, never deployed).
    const isDev = env.IS_LOCAL_DEV === "1" || incomingHost === "localhost" || incomingHost === "127.0.0.1" || incomingHost === "[::1]" || incomingHost.endsWith(".localhost");
    // Host is edge-validated routing state, so this is not client-spoofable.
    const isOrigin = host === ORIGIN_HOST;

    // WAF choke point — first gate for every request, before any dispatch.
    const waf = await wafRequest(request, env);
    if (waf.action === "block") {
      return applyResponseSecurity(
        wafBlockResponse(waf.status, waf.rule, waf.remainingMs ? { 'Retry-After': String(Math.max(1, Math.ceil(waf.remainingMs / 1000))) } : {}),
        request,
        env,
      );
    }
    if (waf.action === "challenge") {
      // Under-Attack interstitial: served WITHOUT the strict site CSP (it needs
      // inline JS to reload after stamping the cookie) — the page sets its own.
      return challengePage({
        ip: ipKey(request),
        secret: challengeSecretFor(env),
        now: Date.now(),
      });
    }

    try {
      const res = await route(request, env, ctx, totalStart, url, host, isOrigin, isDev);
      if (waf.action === "pass" && waf.monitorRule) {
        res.headers.set("x-htp-waf-monitor", waf.monitorRule);
      }
      return res;
    } catch (error) {
      console.error("[Error] Worker execution failed:", error);
      const res = new Response(JSON.stringify({ error: "Internal Server Error" }), {
        status: 500,
        headers: {
          "Content-Type": "application/json",
          "X-Debug-Error-Hex": "0x" + (500).toString(16),
        },
      });
      return applyResponseSecurity(res, request, env);
    }
  },
};

function handleFetch(request, env, ctx, t0) { return _innerHandler.fetch(request, env, ctx, t0); }

/**
 * Dispatch one request to the correct handler. Extracted from fetch() so the
 * WAF gate + monitor header can wrap it uniformly.
 */
async function route(request, env, ctx, totalStart, url, host, isOrigin, isDev) {
  logActionHex("Router & Method Guard", performance.now() - totalStart, env);
  if (request.method === "POST" && url.pathname.startsWith("/upload") && !isOrigin) {
    return await handleUpload(request, env, totalStart);
  }

  // Visual AI GEOINT API — /osint/api/analyze (POST), /osint/api/reverse (GET).
  // Handled before the static pipeline: no edge cache, no HTML rewrite.
  if (url.pathname.startsWith("/osint/api/")) {
    return await handleOsint(request, env, ctx);
  }

  // Ephemeral AI chat — /chat/api/ask (POST). Handled before the static
  // pipeline: no edge cache, no HTML rewrite.
  if (url.pathname.startsWith("/chat/api/")) {
    return await handleChat(request, env, ctx);
  }

  // AI API Gateway — /ai/* routes proxy to local MCP stack via API Gateway
  // Provides: models, chat, tools, compose, route, capabilities, health, metrics
  if (url.pathname.startsWith("/ai/") || url.pathname === "/ai") {
    // Public: minimal liveness only. Everything else requires Cloudflare Access.
    if (url.pathname.replace(/\/+$/, "") === "/ai/health" && request.method === "GET") {
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
    }
    return await handleAiGateway(request, env);
  }

  // WAF control plane — /api/waf/status, /api/waf/self-test.
  if (url.pathname.startsWith("/api/waf/")) {
    return await handleWafApi(request, env);
  }

  // Public ability catalog and one Core Web Vital beacon. Both are no-store.
  if (url.pathname === "/api/abilities" || url.pathname.startsWith("/api/abilities/")) {
    return applyResponseSecurity(handleAbilities(request, env), request, env);
  }
  if (url.pathname === "/api/vitals") {
    return applyResponseSecurity(await handleVitals(request), request, env);
  }

  // Operator-wallet spend control. Signatures only; private keys are refused.
  if (url.pathname === "/api/money/spend-control" || url.pathname === "/api/money/wallet" || url.pathname === "/api/money/wallet/import") {
    return await handleMoneyApi(request, env);
  }

  // Telegram video proxy. Bytes only — the bot token never leaves the worker.
  // /cdn/1|2|3/<channel>/<id>.mp4 are same-origin cache nodes the page round-robins.
  if (parseTelegramVideoRequest(url)) {
    return applyResponseSecurity(await handleTelegramVideo(request, env, ctx), request, env);
  }

  // 2016 spark.mp4 (~59 MB) streamed from Archive.org's cached object.
  if (isArchivedSpark(url)) {
    return applyResponseSecurity(await handleArchivedSpark(request, env), request, env);
  }

  return await serveAssets(request, env, ctx, totalStart, { useCache: !isOrigin, devOrigin: isDev });
}

// Migration-compat stub: keeps the Htp47Container Durable Object class alive
// (previous Container deploy) so no deleted_classes migration is needed.
// No traffic is routed here; the main fetch handler serves the site.
export class Htp47Container {
  constructor(state, env) { this.state = state; this.env = env; }
  async fetch() { return new Response('Htp47Container disabled', { status: 503 }); }
}
