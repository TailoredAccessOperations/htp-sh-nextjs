import { describe, expect, it } from 'vitest';
import worker from '../src/index.js';

const ctx = { waitUntil() {}, passThroughOnException() {} };

describe('chat body cap', () => {
  it('rejects a body over 384 KiB before it is parsed', async () => {
    const res = await worker.fetch(new Request('https://htp.sh/chat/api/ask', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'a'.repeat(400 * 1024),
    }), { IS_LOCAL_DEV: '1' }, ctx);
    expect(res.status).toBe(413);
  });

  it('still rejects a small body that has no messages', async () => {
    const res = await worker.fetch(new Request('https://htp.sh/chat/api/ask', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    }), { IS_LOCAL_DEV: '1' }, ctx);
    expect(res.status).toBe(400);
  });
});
