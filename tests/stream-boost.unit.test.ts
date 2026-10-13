import { describe, it, expect } from 'vitest';
import { streamBoostScript, streamBoostBlock } from '../src/stream-boost.js';

/**
 * The injected loader is a single pre-minified string, so these assertions are
 * about the contract it must keep, not about readable source: a valid IIFE, a
 * CSP nonce it can actually be granted, and the fixed-position exclusion that
 * keeps background backdrops out of the IntersectionObserver.
 */
describe('stream-boost', () => {
  const script = (nonce = 'abc123') => streamBoostScript(nonce);

  it('emits a nonce-carrying script tag', () => {
    const out = script('n0nce');
    expect(out.startsWith('<script id="htp-stream-boost" nonce="n0nce">')).toBe(true);
    expect(out.trimEnd().endsWith('</script>')).toBe(true);
  });

  it('is a syntactically valid single IIFE', () => {
    const body = script().replace(/^<script[^>]*>/, '').replace(/<\/script>$/, '');
    expect(() => new Function(body)).not.toThrow();
    // No globals escape the IIFE: nothing is assigned to window/globalThis.
    expect(/window\.[A-Za-z_$]+\s*=/.test(body)).toBe(false);
  });

  it('excludes fixed-position layers from the observer', () => {
    const body = script().replace(/^<script[^>]*>/, '').replace(/<\/script>$/, '');
    // A fixed backdrop is intersecting by definition, so observing it fires on
    // the first callback and downloads the whole file during first paint.
    expect(body).toContain('function fixed(');
    expect(body).toMatch(/if\(!fixed\(r\)\)io\.observe\(r\)/);
    expect(body).toMatch(/if\(!fixed\(q\[i\]\)\)io\.observe\(q\[i\]\)/);
  });

  it('walks ancestors when deciding fixity', () => {
    const body = script().replace(/^<script[^>]*>/, '').replace(/<\/script>$/, '');
    // A video inside a fixed wrapper is equally permanent; a self-only check
    // would miss it.
    expect(body).toMatch(/for\(;e&&e!==document\.documentElement;e=e\.parentElement\)/);
  });

  it('keeps offscreen media cold and honours save-data / reduced-motion', () => {
    const body = script().replace(/^<script[^>]*>/, '').replace(/<\/script>$/, '');
    expect(body).toContain('r.preload="none"');
    expect(body).toContain('prefers-reduced-motion: reduce');
    expect(body).toContain('conn.saveData');
    expect(body).toContain('IntersectionObserver');
    // Must bail out rather than throw on old browsers.
    expect(body).toContain('!("IntersectionObserver"in window)');
  });

  it('is disabled by the env toggle', () => {
    expect(streamBoostBlock({ SITE_STREAM_SCRIPT: '0' })).toBe('');
    expect(streamBoostBlock({ SITE_STREAM_SCRIPT: '1' }, 'n')).toContain('htp-stream-boost');
    // Unset means on.
    expect(streamBoostBlock({}, '')).toContain('htp-stream-boost');
  });
});
