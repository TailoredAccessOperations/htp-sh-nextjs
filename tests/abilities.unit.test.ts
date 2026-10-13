import { describe, expect, it, vi } from 'vitest';
import worker from '../src/index.js';
import { handleAbilities, handleVitals } from '../src/abilities.js';
import { handleAiGateway } from '../src/ai-gateway.js';

const ctx = { waitUntil() {}, passThroughOnException() {} };

const get = (path: string) => handleAbilities(new Request(`https://htp.sh${path}`), {});

describe('ability catalog', () => {
  it('lists every mounted ability', async () => {
    const res = await get('/api/abilities');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.count).toBe(body.abilities.length);
    expect(body.abilities.map((item: { id: string }) => item.id)).toEqual(
      expect.arrayContaining(['assets', 'chat', 'osint', 'waf', 'money', 'vitals']),
    );
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('filters by area and rejects an unknown area', async () => {
    const ai = await get('/api/abilities?area=ai');
    const aiBody = await ai.json();
    expect(aiBody.abilities.every((item: { area: string }) => item.area === 'ai')).toBe(true);
    expect(aiBody.abilities.some((item: { id: string }) => item.id === 'chat')).toBe(true);

    const bad = await get('/api/abilities?area=azure');
    expect(bad.status).toBe(400);
  });

  it('returns one ability and 404s an unknown id', async () => {
    const res = await get('/api/abilities/chat');
    const body = await res.json();
    expect(body.ability.path).toBe('/chat/api/ask');

    const missing = await get('/api/abilities/not-a-route');
    expect(missing.status).toBe(404);
  });

  it('reports binding presence without echoing configured URLs', async () => {
    const res = handleAbilities(new Request('https://htp.sh/api/abilities/health'), {
      AI: {},
      MCP_API_GATEWAY_URL: 'http://127.0.0.1:9/secret',
    });
    const body = await res.json();
    expect(body.bindings).toEqual({ assets: true, ai: true, mcpGateway: true });
    expect(JSON.stringify(body)).not.toContain('127.0.0.1');
  });

  it('allows GET only', async () => {
    const res = handleAbilities(new Request('https://htp.sh/api/abilities', { method: 'POST' }), {});
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('GET');
  });
});

describe('web vitals beacon', () => {
  it('accepts one measurement and logs it', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const res = await handleVitals(new Request('https://htp.sh/api/vitals', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ metric: 'LCP', value: 1800, path: '/money', rating: 'good' }),
    }));
    expect(res.status).toBe(204);
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('"event":"web-vital"'));
    spy.mockRestore();
  });

  it('rejects a metric the page cannot report', async () => {
    const res = await handleVitals(new Request('https://htp.sh/api/vitals', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ metric: 'DOM', value: 1, path: '/' }),
    }));
    expect(res.status).toBe(400);
  });

  it('rejects an off-origin path and an oversized body', async () => {
    const off = await handleVitals(new Request('https://htp.sh/api/vitals', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ metric: 'CLS', value: 0.1, path: 'https://evil.example/' }),
    }));
    expect(off.status).toBe(400);

    const huge = await handleVitals(new Request('https://htp.sh/api/vitals', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ metric: 'LCP', value: 1, path: '/', pad: 'x'.repeat(3000) }),
    }));
    expect(huge.status).toBe(413);
  });
});

describe('worker routing', () => {
  it('serves the catalog and the vitals beacon through fetch', async () => {
    const catalog = await worker.fetch(new Request('https://htp.sh/api/abilities'), { IS_LOCAL_DEV: '1' }, ctx);
    expect(catalog.status).toBe(200);
    const body = await catalog.json();
    expect(body.abilities.some((item: { id: string }) => item.id === 'vitals')).toBe(true);

    const beacon = await worker.fetch(new Request('https://htp.sh/api/vitals', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ metric: 'FCP', value: 900, path: '/' }),
    }), { IS_LOCAL_DEV: '1' }, ctx);
    expect(beacon.status).toBe(204);
  });
});

describe('local AI gateway abilities', () => {
  it('serves the catalog from /ai/capabilities and health from /ai/health', async () => {
    const caps = await handleAiGateway(new Request('https://htp.sh/ai/capabilities'), {});
    const capsBody = await caps.json();
    expect(capsBody.ok).toBe(true);
    expect(capsBody.abilities.some((item: { id: string }) => item.id === 'chat')).toBe(true);

    const health = await handleAiGateway(new Request('https://htp.sh/ai/health'), {});
    const healthBody = await health.json();
    expect(healthBody.bindings.ai).toBe(false);
    expect(healthBody.bindings.mcpGateway).toBe(false);
  });

  it('points the local /ai index at the live chat and abilities routes', async () => {
    const res = await handleAiGateway(new Request('https://htp.sh/ai'), {});
    const body = await res.json();
    expect(body.endpoints.chat).toBe('/chat/api/ask');
    expect(body.endpoints.abilities).toBe('/api/abilities');
    expect(body.endpoints.vitals).toBe('/api/vitals');
  });
});
