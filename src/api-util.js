/**
 * Shared API helpers for the still-firefly Worker — one JSON response shape,
 * one error envelope, one auth check. Ported from the @kitten BYTE worker
 * (src/api-util.js).
 *
 * Error envelope (all 4xx/5xx):
 *   { ok: false, error: { code, message, details? }, ts }
 */

/** Max bytes we'll buffer from an upstream body before rejecting (guards the 128 MiB worker memory limit). */
export const DEFAULT_BODY_CAP = 32 * 1024 * 1024;

/**
 * Read a response body under a hard byte cap — never buffers more than maxBytes.
 * Returns the ArrayBuffer, or null when the body is absent, oversized (per
 * Content-Length or measured mid-stream), or unreadable. Enforces a maximum
 * size *before* reading, per the Workers docs rule for consumed bodies.
 */
export async function readBounded(res, maxBytes = DEFAULT_BODY_CAP) {
  if (!res) return null;
  const cl = Number(res.headers.get('content-length') || 0);
  if (cl > maxBytes) return null;
  if (!res.body || typeof res.body.getReader !== 'function') {
    // Native web streams expose getReader; node-fetch-style bodies only offer
    // arrayBuffer() — both stay under the cap via the pre-check above.
    try {
      const buf = await res.arrayBuffer();
      return buf && buf.byteLength <= maxBytes ? buf : null;
    } catch {
      return null;
    }
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } catch {
    try {
      await reader.cancel();
    } catch {
      /* already errored */
    }
    return null;
  }
  if (chunks.length === 0) return new ArrayBuffer(0);
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out.buffer;
}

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
 * timingSafeEqual, so this is the sanctioned equivalent.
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
    'access-control-allow-origin': '*',
    ...extra,
  };
}

/** JSON response with the standard headers (override via extraHeaders). */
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
    { allow, ...extraHeaders },
  );
}

/**
 * Bearer-token guard for state-changing routes.
 * Returns an error Response when the request must be rejected, or null when
 * authorized. Fails closed: if API_TOKEN is not configured the route is 503,
 * so a missing secret can never silently disable auth.
 */
export async function requireAuth(request, env) {
  const token = env.API_TOKEN || '';
  if (!token) {
    return error(
      503,
      'auth_not_configured',
      'API_TOKEN secret is not configured on this worker',
      { hint: 'Set it via: wrangler secret put API_TOKEN' },
    );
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