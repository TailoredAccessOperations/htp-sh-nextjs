import { describe, it, expect } from 'vitest';
import {
  bodyEtag,
  etagMatches,
  setVaryEncoding,
  refreshRewrittenValidator,
  VARY_ENCODING,
} from '../src/http-cache.js';

const hex = async (bytes: Uint8Array) => {
  const d = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(d)].slice(0, 8).map((b) => b.toString(16).padStart(2, '0')).join('');
};

describe('http-cache bodyEtag', () => {
  it('is the quoted sha256 prefix of exactly the bytes it was given', async () => {
    const bytes = new TextEncoder().encode('<html>original</html>');
    expect(await bodyEtag(bytes)).toBe(`"${await hex(bytes)}"`);
  });

  it('treats a string and its utf-8 bytes as the same body', async () => {
    expect(await bodyEtag('héllo')).toBe(await bodyEtag(new TextEncoder().encode('héllo')));
  });

  it('changes when a single byte of the body changes', async () => {
    expect(await bodyEtag('a')).not.toBe(await bodyEtag('b'));
  });
});

describe('http-cache etagMatches', () => {
  const etag = '"abc123"';

  it('matches a bare tag, a list, and the weak form', () => {
    expect(etagMatches(etag, etag)).toBe(true);
    expect(etagMatches('"x", "abc123"', etag)).toBe(true);
    expect(etagMatches('W/"abc123"', etag)).toBe(true);
    expect(etagMatches('*', etag)).toBe(true);
  });

  it('does not match an unrelated or absent tag', () => {
    expect(etagMatches('"other"', etag)).toBe(false);
    expect(etagMatches('', etag)).toBe(false);
    expect(etagMatches(etag, '')).toBe(false);
    expect(etagMatches(undefined, etag)).toBe(false);
  });
});

describe('http-cache setVaryEncoding', () => {
  it('sets the Vary when absent', () => {
    const h = new Headers();
    setVaryEncoding(h);
    expect(h.get('vary')).toBe(VARY_ENCODING);
  });

  it('merges instead of clobbering an existing Vary list', () => {
    const h = new Headers({ vary: 'Cookie' });
    setVaryEncoding(h);
    expect(h.get('vary')).toBe('Cookie, Accept-Encoding');
  });

  it('is idempotent and case-insensitive on an existing entry', () => {
    const h = new Headers({ vary: 'accept-encoding' });
    setVaryEncoding(h);
    setVaryEncoding(h);
    expect(h.get('vary')).toBe('accept-encoding');
  });
});

describe('http-cache refreshRewrittenValidator', () => {
  // The regression this exists for: Workers Assets stamps an ETag on the source
  // file, the optimizer rewrites the body, and the inherited tag then describes
  // bytes we are no longer sending.
  const inherited = {
    etag: '"stale-asset-tag"',
    'content-encoding': 'gzip',
    'cache-control': 'public, max-age=0, s-maxage=60, must-revalidate',
  };

  it('replaces the stale inherited ETag with one over the final body', async () => {
    const final = '<html>rewritten</html>';
    const h = new Headers(inherited);
    await refreshRewrittenValidator(h, final);
    expect(h.get('etag')).toBe(await bodyEtag(final));
    expect(h.get('etag')).not.toBe('"stale-asset-tag"');
  });

  it('drops the content-encoding that described the pre-rewrite body', async () => {
    const h = new Headers(inherited);
    await refreshRewrittenValidator(h, '<html>x</html>');
    expect(h.get('content-encoding')).toBeNull();
  });

  it('vary the rewritten body on Accept-Encoding', async () => {
    const h = new Headers(inherited);
    await refreshRewrittenValidator(h, '<html>x</html>');
    expect(h.get('vary')).toMatch(/accept-encoding/i);
  });

  it('leaves an existing cache-control intact', async () => {
    const h = new Headers(inherited);
    await refreshRewrittenValidator(h, '<html>x</html>');
    expect(h.get('cache-control')).toBe(inherited['cache-control']);
  });

  it('gives two different rewritten bodies two different tags', async () => {
    const a = new Headers(inherited);
    const b = new Headers(inherited);
    await refreshRewrittenValidator(a, '<html>one</html>');
    await refreshRewrittenValidator(b, '<html>two</html>');
    expect(a.get('etag')).not.toBe(b.get('etag'));
  });

  it('is stable across identical rewrites, so revalidation can 304', async () => {
    const a = new Headers(inherited);
    const b = new Headers(inherited);
    await refreshRewrittenValidator(a, '<html>same</html>');
    await refreshRewrittenValidator(b, '<html>same</html>');
    expect(a.get('etag')).toBe(b.get('etag'));
    // the tag it emits is one a client can echo back to get a 304
    expect(etagMatches(a.get('etag'), a.get('etag'))).toBe(true);
  });

  it('accepts a Uint8Array body as well as a string', async () => {
    const s = new Headers();
    const u = new Headers();
    await refreshRewrittenValidator(s, '<html>same</html>');
    await refreshRewrittenValidator(u, new TextEncoder().encode('<html>same</html>'));
    expect(s.get('etag')).toBe(u.get('etag'));
  });
});
