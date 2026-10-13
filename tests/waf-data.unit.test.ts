import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const readWaf = (name: string) => JSON.parse(readFileSync(join('data', 'waf', name), 'utf8'));

describe('waf rule data (ngx_waf port)', () => {
  const COUNTS: Record<string, number> = {
    url: 18,
    method: 8,
    args: 31,
    post: 26,
    cookie: 25,
    referer: 14,
    'user-agent': 46,
    header: 6,
  };

  it('matches upstream rule counts', () => {
    for (const [name, count] of Object.entries(COUNTS)) {
      expect(readWaf(`${name}.json`), name).toHaveLength(count);
    }
  });

  it('compiles every deny rule as a RegExp', () => {
    for (const name of Object.keys(COUNTS)) {
      for (const r of readWaf(`${name}.json`)) {
        expect(r.rule, name).toBeTypeOf('string');
        // Upstream rules are PCRE: a bare leading `(?i)` inline-flag, which JS
        // RegExp rejects. The data is kept byte-identical; strip only that
        // flag before compiling so the rule body is validated as a RegExp.
        const jsSafe = r.rule.replace(/^\(\?i\)/, '');
        expect(() => new RegExp(jsSafe), `${name}: ${r.rule}`).not.toThrow();
        expect(r.note, name).toMatch(/^[a-z-]+#\d+$/);
        expect(r.level, name).toBe('high');
      }
    }
  });

  it('ships empty exception lists wired for operator use', () => {
    for (const name of ['white-url', 'white-referer', 'ip-black', 'ip-white']) {
      expect(readWaf(`${name}.json`), name).toEqual([]);
    }
  });

  it('cc defaults are present', () => {
    expect(readWaf('cc.json')).toEqual({
      ratePerMinute: 100,
      blockMs: 30000,
      windowMs: 60000,
      // Gate 13 asset class: large budget, short block (see src/waf.js ccClass).
      assetRatePerMinute: 1200,
      assetBlockMs: 5000,
    });
  });
});