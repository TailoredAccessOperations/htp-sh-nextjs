/**
 * Conditional requests and cache policy for Worker-rewritten responses.
 *
 * Why this exists: the HTML and CSS this Worker serves is rebuilt on the way out
 * (minified, preloads and speculation rules injected), but it inherits the
 * validator that Workers Assets stamped on the *source* file. That tag describes
 * bytes we are no longer sending, so a client revalidating against it can be
 * answered 304 for a document whose content actually changed. That is a
 * correctness bug, not a missed optimisation.
 *
 * Two rules follow, and both are enforced here rather than at each call site:
 *   1. never trust an inherited ETag on a body we rebuilt — recompute it from
 *      the final bytes;
 *   2. any body a shared cache may store must vary on Accept-Encoding, because
 *      the edge gzips/brotli on the way out and the stored representation
 *      therefore depends on the request's codings.
 *
 * Ported from the @kitten BYTE worker (src/http-cache.js).
 */

const enc = new TextEncoder();

/** SHA-256, first 16 hex chars — 64 bits of collision resistance per origin. */
export async function bodyEtag(body) {
  const bytes = typeof body === 'string' ? enc.encode(body) : body;
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const view = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < 8; i++) hex += view[i].toString(16).padStart(2, '0');
  return `"${hex}"`;
}

const stripWeak = (tag) => String(tag).trim().replace(/^W\//i, '');

/**
 * Match an `If-None-Match` header against an etag, per RFC 9110 §13.1.2.
 * Handles the comma-separated list, `*`, and the `W/` weak prefix. Comparison is
 * case-insensitive on the opaque tag; `W/` is not significant for GET/HEAD
 * revalidation.
 *
 * Used by the tests that pin the validator contract, and available to any future
 * route that needs to answer a conditional request itself. Note that the HTML
 * path must NOT do that: index.js stores a body clone in caches.default, so
 * returning a bodiless 304 from the Worker would put an empty body in the cache
 * and every later hit would serve nothing. `s-maxage=60` already lets the
 * Cloudflare edge revalidate against the stored ETag without invoking us.
 */
export function etagMatches(ifNoneMatch, etag) {
  if (!ifNoneMatch || !etag) return false;
  const header = String(ifNoneMatch).trim();
  if (header === '*') return true;
  const target = stripWeak(etag);
  return header
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .some((candidate) => stripWeak(candidate) === target);
}

/**
 * `Vary: Accept-Encoding` for any response a shared cache is allowed to store.
 *
 * Without it a shared cache may hand a brotli body to a client that only accepts
 * gzip, which fails the page outright. This is only a real obligation once a
 * response carries `s-maxage`; before that, caches were not allowed to store it.
 */
export const VARY_ENCODING = 'Accept-Encoding';

/** Set `Vary: Accept-Encoding` without clobbering an existing Vary list. */
export function setVaryEncoding(headers) {
  const existing = headers instanceof Headers ? headers.get('vary') : headers.vary ?? headers.Vary;
  if (existing) {
    const parts = existing
      .split(',')
      .map((v) => v.trim())
      .filter(Boolean);
    if (!parts.some((v) => v.toLowerCase() === 'accept-encoding')) {
      const merged = `${existing}, ${VARY_ENCODING}`;
      if (headers instanceof Headers) headers.set('vary', merged);
      else headers.vary = merged;
    }
    return headers;
  }
  if (headers instanceof Headers) headers.set('vary', VARY_ENCODING);
  else headers.vary = VARY_ENCODING;
  return headers;
}

/**
 * Re-stamp `headers` for a body this Worker just rebuilt: recompute the ETag
 * from the final bytes, drop the inherited content-encoding/content-length, and
 * ensure the encoding Vary. Returns the same Headers instance for chaining.
 *
 * Call this *instead of* manually deleting `content-encoding` on a rewrite path.
 * Deleting it without replacing the ETag leaves the two out of sync.
 */
export async function refreshRewrittenValidator(headers, bytes) {
  const payload = typeof bytes === 'string' ? enc.encode(bytes) : bytes;
  headers.delete('etag');
  headers.delete('content-encoding');
  headers.set('etag', await bodyEtag(payload));
  return setVaryEncoding(headers);
}
