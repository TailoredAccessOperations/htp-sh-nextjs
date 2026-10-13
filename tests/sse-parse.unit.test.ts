import { describe, it, expect } from 'vitest';
import { createSseParser } from '../public/chat/sse-parse.js';

/** Collect every (event, data) pair a parser emits. */
function collector() {
  const seen: Array<[string, any]> = [];
  const p = createSseParser((event, data) => seen.push([event, data]));
  return { seen, p };
}

const frame = (event: string, data: object) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

describe('createSseParser', () => {
  it('dispatches a single complete frame', () => {
    const { seen, p } = collector();
    p.feed(frame('delta', { text: 'hi' }));
    expect(seen).toEqual([['delta', { text: 'hi' }]]);
  });

  // The core reason this module exists: TCP frames split mid-JSON, and a naive
  // JSON.parse per chunk would throw and lose the reply.
  it('reassembles a frame split across chunks', () => {
    const { seen, p } = collector();
    const whole = frame('delta', { text: 'hello world' });
    p.feed(whole.slice(0, 12));
    expect(seen).toHaveLength(0); // nothing complete yet
    p.feed(whole.slice(12));
    expect(seen).toEqual([['delta', { text: 'hello world' }]]);
  });

  it('reassembles a frame split mid-JSON-payload', () => {
    const { seen, p } = collector();
    p.feed('event: delta\ndata: {"text":"abc');
    p.feed('def"}\n\n');
    expect(seen).toEqual([['delta', { text: 'abcdef' }]]);
  });

  it('dispatches several frames arriving in one chunk', () => {
    const { seen, p } = collector();
    p.feed(frame('delta', { text: 'a' }) + frame('delta', { text: 'b' }) + frame('done', { ok: true }));
    expect(seen).toEqual([
      ['delta', { text: 'a' }],
      ['delta', { text: 'b' }],
      ['done', { ok: true }],
    ]);
  });

  it('preserves order across mixed chunk boundaries', () => {
    const { seen, p } = collector();
    const all = frame('delta', { text: '1' }) + frame('delta', { text: '2' }) + frame('delta', { text: '3' });
    for (let i = 0; i < all.length; i += 7) p.feed(all.slice(i, i + 7));
    expect(seen.map((s) => s[1].text)).toEqual(['1', '2', '3']);
  });

  it('handles CRLF frame terminators', () => {
    const { seen, p } = collector();
    p.feed('event: delta\r\ndata: {"text":"crlf"}\r\n\r\n');
    expect(seen).toEqual([['delta', { text: 'crlf' }]]);
  });

  it('joins multi-line data payloads', () => {
    const { seen, p } = collector();
    p.feed('event: delta\ndata: {"a":\ndata: 1}\n\n');
    expect(seen).toEqual([['delta', { a: 1 }]]);
  });

  it('ignores keep-alive comments', () => {
    const { seen, p } = collector();
    p.feed(': keep-alive\n\n' + frame('delta', { text: 'x' }));
    expect(seen).toEqual([['delta', { text: 'x' }]]);
  });

  it('drops a frame whose payload is not valid JSON rather than throwing', () => {
    const { seen, p } = collector();
    p.feed('event: delta\ndata: {oops\n\n');
    p.feed(frame('done', { ok: true }));
    expect(seen).toEqual([['done', { ok: true }]]);
  });

  it('defaults the event name to message when absent', () => {
    const { seen, p } = collector();
    p.feed('data: {"text":"anon"}\n\n');
    expect(seen).toEqual([['message', { text: 'anon' }]]);
  });

  // A truncated response must not lose the tokens that did arrive.
  it('flushes an unterminated trailing frame', () => {
    const { seen, p } = collector();
    p.feed('event: delta\ndata: {"text":"partial"}');
    expect(seen).toHaveLength(0);
    p.flush();
    expect(seen).toEqual([['delta', { text: 'partial' }]]);
  });

  it('flush is a no-op when the buffer is empty', () => {
    const { seen, p } = collector();
    p.feed(frame('done', { ok: true }));
    p.flush();
    expect(seen).toHaveLength(1);
  });

  it('keeps working after a flush', () => {
    const { seen, p } = collector();
    p.feed('event: delta\ndata: {"text":"one"}');
    p.flush();
    p.feed(frame('delta', { text: 'two' }));
    expect(seen.map((s) => s[1].text)).toEqual(['one', 'two']);
  });

  it('ignores empty feeds', () => {
    const { seen, p } = collector();
    p.feed('');
    p.feed(undefined as any);
    expect(seen).toHaveLength(0);
  });
});
