import { describe, it, expect } from 'vitest';
import { extractBlocks, detectStructured, planJson, planXml, planText, apiFailureReason } from '../public/chat/chat-parser.js';

describe('extractBlocks', () => {
  it('pulls fenced json blocks out of markdown-ish replies', () => {
    const text = 'Here:\n```json\n{"a":1}\n```\nand\n```xml\n<b>x</b>\n```\ndone.';
    const blocks = extractBlocks(text);
    expect(blocks.length).toBe(2);
    expect(blocks[0].kind).toBe('json');
    expect(blocks[1].kind).toBe('xml');
  });
  it('detects a whole-response JSON object when no fence exists', () => {
    const d = detectStructured('{"lat":1,"lon":2}');
    expect(d.kind).toBe('json');
    expect(JSON.parse(d.raw).lat).toBe(1);
  });
});

describe('planJson', () => {
  it('renders uniform object arrays as a table plan', () => {
    const plan = planJson([{ a: 1, b: 'x' }, { a: 2, b: 'y' }]);
    expect(plan.type).toBe('table');
    expect(plan.rows.length).toBe(2);
    expect(plan.rows[0].a).toBe(1);
  });
  it('renders objects as cards with typed scalars', () => {
    const plan = planJson({ name: 'tip', on: true, n: null });
    expect(plan.type).toBe('cards');
    const entries = plan.entries;
    expect(entries.find((e) => e.key === 'name').kind).toBe('str');
    expect(entries.find((e) => e.key === 'on').kind).toBe('bool');
    expect(entries.find((e) => e.key === 'n').kind).toBe('nil');
  });
  it('marks http(s) values as links', () => {
    const plan = planJson({ url: 'https://htp.sh/' });
    expect(plan.entries.find((e) => e.key === 'url').link).toBe('https://htp.sh/');
  });
});

describe('planXml', () => {
  it('returns null for non-XML', () => {
    expect(planXml('just words')).toBeNull();
  });
  it('detects xml via the pure detector (DOM-dependent planXml exercised in browser)', () => {
    const d = detectStructured('<intel sev="4"><item>T</item></intel>');
    expect(d.kind).toBe('xml');
  });
});

describe('planText', () => {
  it('keeps plain text as text plan', () => {
    expect(planText('hello').type).toBe('text');
  });
});

describe('apiFailureReason', () => {
  const res = (status, headers, statusText = '') => ({
    status,
    statusText,
    headers: { get: (k) => headers[k.toLowerCase()] ?? null },
  });

  it('names the WAF rule when the worker answers an HTML block page', () => {
    const msg = apiFailureReason(
      res(403, { 'content-type': 'text/html; charset=utf-8', 'x-htp-waf-rule': 'post:post#13' }, 'Forbidden'),
      '<!doctype html><html><body>403 Forbidden</body></html>',
    );
    expect(msg).toContain('403 Forbidden');
    expect(msg).toContain('WAF');
    expect(msg).toContain('post:post#13');
    expect(msg).not.toContain('Unexpected token');
  });

  it('flags an HTML page with no WAF rule as an edge/challenge error', () => {
    const msg = apiFailureReason(res(502, { 'content-type': 'text/html' }), '<!DOCTYPE HTML>\n<html>');
    expect(msg).toContain('502');
    expect(msg).toContain('HTML');
  });

  it('snippets a non-HTML non-JSON body and names the content type', () => {
    const msg = apiFailureReason(res(500, { 'content-type': 'text/plain' }, 'Internal Server Error'), 'upstream exploded');
    expect(msg).toContain('500');
    expect(msg).toContain('text/plain');
    expect(msg).toContain('upstream exploded');
  });

  it('survives an empty body and a response without headers', () => {
    expect(apiFailureReason(res(204, {}), '')).toContain('204');
    expect(apiFailureReason({ status: 0 }, '')).toContain('no response');
  });
});