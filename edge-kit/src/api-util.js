/**
 * api-util.js — one JSON response shape, one error envelope, one auth check.
 *
 * Needed by the WAF control plane and useful to any API routes you drop
 * alongside it. Ported from the htp.sh Worker (src/api-util.js).
 *
 * Error envelope (all 4xx/5xx):
 *   { ok: false, error: { code, message, details? }, ts }
 */

import { readBounded, DEFAULT_BODY_CAP } from './shared.js';

export { readBounded, DEFAULT_BODY_CAP };

/** Constant-time XOR fold over two equal-length byte arrays. */
function digestEq(a, b) {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/**
 * Timing-safe comparison of two bearer tokens: hash both with SHA-256, then
 * compare the digests. Digests are always 32 bytes (no length leak) and the
 * XOR fold is constant-time over them — Workers Web Crypto has no
 * `timingSafeEqual`, so this is the sanctioned equivalent.
 */
async function tokenEq(supplied, expected) {
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(supplied)),
    crypto.subtle.digest('SHA-256', enc.encode(expected)),
  ]);
  return digestEq(new Uint8Array(a), new Uint8Array(b));
}

function baseHeaders(extra = {}) {
  return {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...extra,
  };
}

/**
 * JSON response with the standard headers.
 *
 * CORS: intentionally NOT defaulting to `access-control-allow-origin: *`.
 * The upstream project did, but a WAF status route that is world-readable
 * should not also be world-*callable* from arbitrary pages. Add the header
 * yourself via `extraHeaders` if you need browser access, and restrict the
 * control plane with `SITE_WAF_STATUS_ORIGIN` — see docs/SECURITY.md.
 */
export function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: baseHeaders(extraHeaders),
  });
}

/** Standard error envelope: { ok: false, error: { code, message, details? }, ts }. */
export function error(status, code, message, details = null, extraHeaders = {}) {
  const body = {
    ok: false,
    error: { code, message },
    ts: new Date().toISOString(),
  };
  if (details != null) body.error.details = details;
  return json(body, status, extraHeaders);
}

/** 204 with no body (CORS preflight, deletes) — must not carry a body. */
export function noContent(extraHeaders = {}) {
  return new Response(null, { status: 204, headers: baseHeaders(extraHeaders) });
}

/** 405 with an Allow header. */
export function methodNotAllowed(allow, extraHeaders = {}) {
  return error(
    405,
    'method_not_allowed',
    `Method not allowed — use ${allow}`,
    { allow },
    { allow: Array.isArray(allow) ? allow.join(', ') : allow, ...extraHeaders },
  );
}

/**
 * Bearer-token guard for state-changing routes.
 * Returns an error Response when the request must be rejected, or `null` when
 * authorized. Fails closed: if the token is not configured the route is 503, so
 * a missing secret can never silently disable auth.
 */
export async function requireAuth(request, env) {
  const token = env.API_TOKEN || '';
  if (!token) {
    return error(503, 'auth_not_configured', 'API_TOKEN secret is not configured', {
      hint: 'Set it via: wrangler secret put API_TOKEN',
    });
  }
  // Scheme is case-insensitive per RFC 7235; token is a single non-space value.
  const m = String(request.headers.get('authorization') || '')
    .trim()
    .match(/^bearer\s+(\S+)\s*$/i);
  const supplied = m ? m[1] : '';
  if (!supplied || !(await tokenEq(supplied, token))) {
    return error(401, 'unauthorized', 'Bearer token required', {
      hint: 'Authorization: Bearer <API_TOKEN>',
    });
  }
  return null;
}
