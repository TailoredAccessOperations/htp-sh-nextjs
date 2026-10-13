/**
 * E8 × π metrics engine + request/response observability headers (Hex_Benchmark).
 * Ported from worker-optimized.js: Number path hash, memoized long paths,
 * hoisted π×roots projection base. All values computed once per request.
 */
export const PI_DIGITS = '3.14159265358979323846264338327950288419716939937510582097494459230781640628620899862803482534211706798214808651328230664709384460955058223172535940812848111745028410270193852110555964462294895493038196';
export const PI_PRECISION_DIGITS = String(PI_DIGITS.length - 2);
export const PI_HEAD = PI_DIGITS.slice(0, 50) + '...';
const PI_SLICE = BigInt(PI_DIGITS.slice(2, 18));
export const E8_DIMENSION = 248n;
export const E8_ROOTS = 240n;
export const E8_WEYL_GROUP_ORDER = 696729600n;
const MASK_64 = 0xffffffffffffffffn;
export const E8_DIM_HEX = '0x' + E8_DIMENSION.toString(16);
export const E8_ROOTS_HEX = '0x' + E8_ROOTS.toString(16);
const PROJECTION_BASE = PI_SLICE * E8_ROOTS; // invariant, hoisted
const HASH_INLINE_MAX = 64, CACHE_LIMIT = 1024, MAX_LATENCY_MS = 3_600_000, MAX_PATH_HEADER = 256;

const pathCache = new Map();
export function hashPath(path) {
  const memo = path.length > HASH_INLINE_MAX;
  if (memo) { const hit = pathCache.get(path); if (hit !== undefined) return hit; }
  let h = 0;
  for (let i = 0; i < path.length; i++) h = ((h << 5) - h + path.charCodeAt(i)) | 0;
  const scaled = BigInt(h >>> 0) * E8_WEYL_GROUP_ORDER;
  if (memo) { if (pathCache.size >= CACHE_LIMIT) pathCache.clear(); pathCache.set(path, scaled); }
  return scaled;
}

export function computeE8PiMetrics(latencyMs, requestPath) {
  let ms = Number(latencyMs);
  if (!Number.isFinite(ms) || ms < 0) ms = 0; else if (ms > MAX_LATENCY_MS) ms = MAX_LATENCY_MS;
  const us = BigInt(Math.round(ms * 1000));
  const sig = (hashPath(requestPath == null ? '' : String(requestPath)) + us * 1000n) & MASK_64;
  const proj = PROJECTION_BASE ^ (sig * E8_DIMENSION);
  return {
    latencyMs: ms.toFixed(4),
    latencyHex: '0x' + us.toString(16),
    e8SignatureHex: '0x' + sig.toString(16).padStart(16, '0'),
    piRootProjectionHex: '0x' + proj.toString(16).padStart(16, '0'),
  };
}

export const benchEnabled = (env) => String(env?.HEX_BENCH) === '1';
/** Console perf logs need HEX_BENCH=1 AND LOG_PERF=1 (headers need neither). */
export const perfLogEnabled = (env) => benchEnabled(env) && String(env?.LOG_PERF) === '1';

/**
 * Stamp E8 + request/response-type headers onto the outgoing response, once.
 * Returns the same Response when headers are mutable, else a cheap re-wrap.
 */
export function applyE8Headers(response, request, env, startMs, pathname) {
  if (!response || response.status === 101 || response.webSocket) return response;
  const t = performance.now();
  const ms = t - startMs;
  const m = computeE8PiMetrics(ms, pathname);
  let res = response;
  const set = (h) => {
    const ct = h.get('content-type');
    h.set('X-Request-Method', request.method);
    h.set('X-Request-Path', pathname.length > MAX_PATH_HEADER ? pathname.slice(0, MAX_PATH_HEADER) : pathname);
    h.set('X-Request-Time-Ms', m.latencyMs);
    h.set('X-Request-Time-Hex', m.latencyHex);
    h.set('X-Response-Status', String(response.status));
    h.set('X-Response-Content-Type', ct || 'none');
    h.set('X-Cache-Policy', h.get('cache-control') || 'none');
    h.set('X-E8-Dimension-Hex', E8_DIM_HEX);
    h.set('X-E8-Roots-Hex', E8_ROOTS_HEX);
    h.set('X-E8-Signature-Hex', m.e8SignatureHex);
    h.set('X-E8-Pi-Projection-Hex', m.piRootProjectionHex);
    h.set('X-Math-Pi-Precision-Digits', PI_PRECISION_DIGITS);
    h.set('X-Math-Pi-Value-Head', PI_HEAD);
    h.set('X-Hex-Benchmark', benchEnabled(env) ? 'on' : 'off');
    const e8 = `e8;dur=${(performance.now() - t).toFixed(3)}, worker;dur=${ms.toFixed(3)}`;
    const st = h.get('server-timing');
    h.set('Server-Timing', st ? `${st}, ${e8}` : e8);
  };
  try { set(res.headers); } catch {
    res = new Response(response.body, { status: response.status, statusText: response.statusText, headers: new Headers(response.headers) });
    set(res.headers);
  }
  if (perfLogEnabled(env)) console.log(`[HEX BENCH] ${request.method} ${pathname} ${response.status} ${m.latencyMs}ms ${m.latencyHex} sig=${m.e8SignatureHex}`);
  return res;
}
