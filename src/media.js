/**
 * media.js — streaming/range policy for every video, audio, and image byte
 * the Worker returns.
 *
 * Ported from the @kitten BYTE worker (src/media.js).
 *
 * Guarantees for media responses (RFC 7233 single-range):
 *   · Accept-Ranges: bytes on every media body
 *   · 206 + Content-Range + exact Content-Length for satisfiable ranges
 *   · 416 + Content-Range: bytes *&#47;<size> for unsatisfiable ones
 *   · immutable edge caching + CORS
 *   · bodies are always passthrough streams (buffered only for in-worker
 *     slicing when the upstream cannot do ranges itself — Cache branch)
 */

/** Immutable: archived media never changes once written. */
export const IMMUTABLE_CACHE = 'public, max-age=31536000, immutable';

import { stripImageMetadata } from './image-probe.js';
import { readBounded } from './api-util.js';

const MIME_BY_EXT = {
  mp4: 'video/mp4',
  webm: 'video/webm',
  m4v: 'video/x-m4v',
  mov: 'video/quicktime',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  // RFC 7587 registers Opus as audio/opus; audio/ogg is the container type and
  // is wrong for a bare .opus file. Only .ogg is audio/ogg.
  opus: 'audio/opus',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  avif: 'image/avif',
  image: 'image/jpeg', // archive cover thumbs stored with .image (JPEG)
};

/** Content-type for a media path ('' when not a known media type). */
export function mediaMime(path) {
  const lower = String(path || '').toLowerCase();
  const dot = lower.lastIndexOf('.');
  const ext = dot >= 0 ? lower.slice(dot + 1) : '';
  return MIME_BY_EXT[ext] || '';
}

/** Shared policy headers for media responses. */
export function mediaPolicy(path = '') {
  return {
    contentType: mediaMime(path),
    cacheControl: IMMUTABLE_CACHE,
    acceptRanges: 'bytes',
    cors: '*',
  };
}

/**
 * Parse a single-range Range header against a known total size.
 * Returns:
 *   null                    → no/unsupported Range (serve full 200)
 *   { start, end, length }  → satisfiable → 206 slice
 *   { unsatisfiable: true } → present but outside the body → 416
 *
 * Supported: bytes=a-b, bytes=a-, bytes=-n. Multi-range / other units are
 * valid HTTP but rare for media playback — served as a full 200 instead.
 */
export function parseRange(header, size) {
  if (!header || !Number.isFinite(size) || size <= 0) return null;
  const m = String(header).trim().match(/^bytes=(\d*)-(\d*)$/);
  if (!m) return null;
  const [, a, b] = m;
  if (a === '' && b === '') return null;

  let start;
  let end;
  if (a === '') {
    // suffix: bytes=-n (last n bytes)
    const n = Number(b);
    if (!Number.isFinite(n) || n <= 0) return { unsatisfiable: true };
    start = Math.max(size - n, 0);
    end = size - 1;
  } else {
    start = Number(a);
    if (!Number.isFinite(start) || start >= size) return { unsatisfiable: true };
    end = b === '' ? size - 1 : Number(b);
    if (!Number.isFinite(end) || end < start) return { unsatisfiable: true };
    end = Math.min(end, size - 1);
  }
  return { start, end, length: end - start + 1 };
}

/** Apply media policy headers onto a Headers object in place. */
export function applyMediaHeaders(headers, path = '') {
  const p = mediaPolicy(path);
  if (p.contentType) headers.set('content-type', p.contentType);
  headers.set('cache-control', p.cacheControl);
  headers.set('accept-ranges', p.acceptRanges);
  headers.set('access-control-allow-origin', p.cors);
  return headers;
}

/** Build a 206 response from a sized in-memory body (ArrayBuffer/Uint8Array). */
export function sliceBody(body, range) {
  const buf = body instanceof Uint8Array ? body : new Uint8Array(body);
  return buf.subarray(range.start, range.end + 1);
}

/** Range headers for 206 (or 416) responses. */
export function rangeHeaders(range, size, path) {
  const h = new Headers();
  applyMediaHeaders(h, path);
  if (range && range.unsatisfiable) {
    h.set('content-range', `bytes */${size}`);
    return h;
  }
  if (range) {
    h.set('content-range', `bytes ${range.start}-${range.end}/${size}`);
    h.set('content-length', String(range.length));
  }
  return h;
}

/**
 * Full-response builder for buffered media (Cache branch / range fallback):
 * honors the request's Range against `buf` and returns a complete Response
 * with 200/206/416 + policy headers.
 */
export function bufferedMediaResponse(buf, path, request, knownSize = null) {
  const total = knownSize || buf.byteLength;
  let range = parseRange(request.headers.get('range'), total);
  // If the slice falls past the buffered region (file larger than the buffer
  // cap), serve the whole buffer as a 200 rather than a corrupt 206.
  if (range && !range.unsatisfiable && range.end >= buf.byteLength) range = null;
  const headers = range ? rangeHeaders(range, total, path) : rangeHeaders(null, total, path);
  if (!range) headers.set('content-length', String(total));
  if (range && range.unsatisfiable) {
    return new Response(null, { status: 416, headers });
  }
  if (range) {
    return new Response(sliceBody(buf, range), { status: 206, headers });
  }
  return new Response(request.method === 'HEAD' ? null : buf, { status: 200, headers });
}

/**
 * Wrap an upstream media Response (ASSETS) with policy + range handling.
 *
 * - Upstream 206/416 (native ranges) → pass status/Content-Range through,
 *   apply policy on top, never rewrap to 200.
 * - Upstream 200 + request Range present → slice in-worker (buffered, capped).
 * - Upstream 200, no Range → pass the stream through untouched (fast path:
 *   zero buffering, edge compresses nothing over media — browser streams it).
 */
export async function wrapMediaResponse(upstream, path, request, env, knownSize = 0, stripMeta = true) {
  if (!upstream) return null;
  const size = Number(upstream.headers.get('content-length') || 0) || knownSize;
  const rangeHdr = request.headers.get('range');

  if (upstream.status === 206 || upstream.status === 416) {
    const headers = new Headers(upstream.headers);
    applyMediaHeaders(headers, path);
    return new Response(upstream.body, { status: upstream.status, headers });
  }

  if (rangeHdr) {
    // readBounded lives at module scope (see top imports).
    // Reservations: unsupported multi-range / bad units → `rangeHdr` parse
    // yields null below and we still buffer once — fine, it degrades to 200.
    const range = size ? parseRange(rangeHdr, size) : null;
    if (range && range.unsatisfiable) {
      // Known size → answer 416 without buffering the (now-unused) body.
      return bufferedMediaResponse(new Uint8Array(0), path, request, size);
    }
    // When ASSETS gives no content-length (it doesn't in-worker), fall back to
    // the buffered length itself as the size — the guard in
    // bufferedMediaResponse keeps slices honest if the file exceeds the cap.
    const buf = await readBounded(upstream, 32 * 1024 * 1024);
    if (buf) return bufferedMediaResponse(buf, path, request, size || buf.byteLength);
    // Unreadable body: fall through to the pass-through below with a 200.
  }

  // PageSpeed strip_image_meta_data + strip_image_color_profile: JPEG/PNG
  // full-GET responses are wiped of EXIF/XMP/ICC/comments (lossless byte
  // surgery — pixels untouched, cache-stable). Bounded by SITE_OPT_IMAGE_META_
  // CAP so multi-MB uploads stream untouched. HEAD and Range skip the work.
  const mime = mediaMime(path);
  const metaOn = stripMeta && env.SITE_OPT_IMAGE_META !== '0';
  if (metaOn && request.method === 'GET' && upstream.status === 200 &&
      !rangeHdr && (mime === 'image/jpeg' || mime === 'image/png')) {
    const cap = Math.max(1024, Number(env.SITE_OPT_IMAGE_META_CAP || (1024 * 1024)));
    const buf = await readBounded(upstream, cap);
    if (buf) {
      const clean = stripImageMetadata(buf);
      const bytes = clean ? clean.stripped : new Uint8Array(buf);
      const headers = new Headers(upstream.headers);
      applyMediaHeaders(headers, path);
      headers.set('content-length', String(bytes.byteLength));
      if (clean) headers.set('x-htp-image-meta', 'stripped');
      return new Response(bytes, { status: 200, headers });
    }
  }

  const headers = new Headers(upstream.headers);
  applyMediaHeaders(headers, path);
  if (!headers.get('content-length') && size) headers.set('content-length', String(size));
  return new Response(request.method === 'HEAD' ? null : upstream.body, {
    status: upstream.status,
    headers,
  });
}