/**
 * shared.js — the only platform primitives edge-kit needs from the host Worker.
 *
 * Everything here is deliberately dependency-free (Fetch API + WebCrypto only)
 * so that `src/` can be dropped into any Workers project without dragging in
 * the host's application modules. The upstream project factored these across
 * two app files (`src/ai.js` for `ipKey`, `src/api-util.js` for `readBounded`);
 * they are consolidated here to keep the drop-in surface minimal.
 */

/**
 * Default hard ceiling for any buffered body. Cloudflare Workers cap isolate
 * memory at 128 MiB, so nothing in this package ever buffers without a bound.
 * Override per call site (the WAF uses 32 KiB, the optimizer 2 MiB).
 */
export const DEFAULT_BODY_CAP = 32 * 1024 * 1024;

/** Max ledger entries before the oldest are dropped (per-isolate, not global). */
export const LEDGER_CAP = 512;

/**
 * Client IP for ledger keys — first value of the first present header,
 * truncated to 64 chars.
 *
 * Trust note: `CF-Connecting-IP` is set by Cloudflare and cannot be spoofed by
 * the client. `x-forwarded-for` IS client-controlled, so on Cloudflare always
 * prefer `CF-Connecting-IP` (it is first in the chain below). Behind another
 * proxy that overwrites the header, swap this function for your trusted value.
 * See docs/SECURITY.md § "Client IP trust".
 */
export function ipKey(request) {
  return (
    request.headers.get('CF-Connecting-IP') ||
    request.headers.get('x-forwarded-for') ||
    request.headers.get('true-client-ip') ||
    'anon'
  )
    .split(',')[0]
    .trim()
    .slice(0, 64);
}

/**
 * Read a body under a hard byte cap — never buffers more than `maxBytes`.
 * Returns the ArrayBuffer, or `null` when the body is absent, oversized
 * (per Content-Length or measured mid-stream), or unreadable.
 *
 * The size is checked *before* reading, and re-checked on every chunk, so an
 * oversized or lying Content-Length cannot be used to exhaust isolate memory.
 *
 * Handles both native web streams (`getReader`) and node-fetch-style bodies
 * (only `arrayBuffer()`), so the same code runs in workerd and under vitest.
 */
export async function readBounded(res, maxBytes = DEFAULT_BODY_CAP) {
  if (!res) return null;
  const cl = Number(res.headers.get('content-length') || 0);
  if (cl > maxBytes) return null;
  if (!res.body || typeof res.body.getReader !== 'function') {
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
      /* stream already errored */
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

/** Drop the oldest ledger entries down to half capacity, then stop. */
export function trimLedger(map, cap = LEDGER_CAP) {
  if (map.size <= cap) return;
  for (const key of map.keys()) {
    map.delete(key);
    if (map.size <= cap / 2) break;
  }
}
