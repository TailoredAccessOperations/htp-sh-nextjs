/**
 * waf-data.test.ts — the rule corpus is data, so its integrity is testable.
 *
 * This suite is the guard rail on `data/waf/*.json`. It catches the two ways
 * rule data goes wrong in practice: someone hand-edits a generated file, or an
 * upstream ruleset is updated without re-running the generator.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const readWaf = (name: string) => JSON.parse(readFileSync(join('data', 'waf', `${name}.json`), 'utf8'));

/** Expected rule counts — these are the numbers the parity script produces. */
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

describe('waf rule data (ngx_waf port)', () => {
  it('matches expected rule counts', () => {
    for (const [name, count] of Object.entries(COUNTS)) {
      expect(readWaf(name), name).toHaveLength(count);
    }
  });

  it('compiles every rule as a JS RegExp and labels it', () => {
    for (const name of Object.keys(COUNTS)) {
      for (const r of readWaf(name)) {
        expect(r.rule, name).toBeTypeOf('string');
        // Upstream rules are PCRE: a bare leading `(?i)` inline flag, which JS
        // RegExp rejects. Data stays byte-identical; strip only the flag
        // before compiling so the rule body is validated.
        const jsSafe = r.rule.replace(/^\(\?i\)/, '');
        expect(() => new RegExp(jsSafe), `${name}: ${r.rule}`).not.toThrow();
        expect(r.note, name).toMatch(/^[a-z-]+#\d+$/);
        expect(r.level, name).toBe('high');
      }
    }
  });

  it('gives every post rule an explicit numeric weight', () => {
    // scoreBody() reads the weight off the compiled matcher. A missing weight
    // silently defaults to the max (3), which is exactly the "everything looks
    // like an attack" failure this field exists to prevent.
    for (const r of readWaf('post')) {
      expect(typeof r.weight, r.note).toBe('number');
      expect([1, 3], r.note).toContain(r.weight);
    }
  });

  it('weights bare-word vocabulary at 1 and attack syntax at 3', () => {
    const bare = readWaf('post').filter((r: { weight: number }) => r.weight === 1).map((r: { note: string }) => r.note);
    expect(bare).toEqual(['post#13', 'post#16']);
  });

  it('names every header rule (either a specific header or the all-header scan)', () => {
    for (const r of readWaf('header')) {
      expect(r.name, r.note).toBeTypeOf('string');
      expect(r.name === '*' || /^[a-z-]+$/.test(r.name), r.note).toBe(true);
    }
  });

  it('ships empty exception lists wired for operator use', () => {
    for (const name of ['white-url', 'white-referer', 'ip-black', 'ip-white']) {
      expect(readWaf(name), name).toEqual([]);
    }
  });

  it('ships the rate-limit defaults for both gate-13 classes', () => {
    expect(readWaf('cc')).toEqual({
      ratePerMinute: 100,
      blockMs: 30000,
      windowMs: 60000,
      // Asset class: large budget, short block (see ccClass in src/waf.js).
      assetRatePerMinute: 1200,
      assetBlockMs: 5000,
    });
  });
});

// ── the local rule overlay ────────────────────────────────────────────────────

/**
 * Upstream line counts at the pinned commit, mirroring UPSTREAM_LINES in
 * scripts/build-waf-rules.mjs. Anything past these indices is a local rule.
 */
const UPSTREAM_COUNTS: Record<string, number> = {
  url: 6,
  args: 22,
  post: 19,
  cookie: 20,
  referer: 6,
  'user-agent': 28,
};

describe('local rule overlay', () => {
  it('appends local rules after the upstream prefix in every generated file', () => {
    // The counts above are already asserted elsewhere, so this is specifically
    // about WHERE the extra rules sit: they must be a suffix, not interleaved.
    // A generator that reordered or inserted into the middle would renumber
    // every note and silently repoint the WEIGHTS map.
    for (const [name, upstream] of Object.entries(UPSTREAM_COUNTS)) {
      const rules = readWaf(name);
      expect(rules.length, name).toBeGreaterThan(upstream);
      expect(rules[upstream]?.note, name).toBe(`${name}#${upstream + 1}`);
    }
  });

  it('retains the load-bearing local rules', () => {
    // The specific thing that was lost: an earlier generator overwrote the
    // committed JSON from upstream alone and silently deleted all 59 local
    // rules — traversal, webshell, SSRF and scanner coverage — while every
    // other test still passed. These are the ones whose absence would be a
    // real vulnerability, pinned by content rather than by count.
    const all = ['url', 'args', 'post', 'cookie', 'referer', 'user-agent']
      .flatMap((f) => readWaf(f).map((r) => r.rule))
      .join('\n');

    const required: [string, string][] = [
      ['VCS metadata', String.raw`\.git/`],
      ['secret files', String.raw`\.env`],
      ['directory traversal', String.raw`\.\./`],
      ['encoded traversal', '%2e%2e'],
      ['webshells', 'webshell'],
      ['phpinfo', 'phpinfo'],
      ['WordPress admin', 'wp-admin'],
      ['cgi-bin', 'cgi-bin'],
      ['SQL DDL', String.raw`\b(?:insert|update|delete|drop|alter|truncate|create|replace)\b`],
      ['stacked statements', String.raw`;\s*(?:drop|delete|insert`],
      ['schema enumeration', 'sqlite_master'],
      ['AWS metadata SSRF', String.raw`169\.254\.169\.254`],
      ['GCP metadata SSRF', String.raw`metadata\.google\.internal`],
      ['command execution', String.raw`whoami`],
      ['command substitution', String.raw`\$\(`],
      ['cookie exfiltration', String.raw`document\.cookie`],
      ['scanner UA: sqlmap-style', 'sqlmap'],
      ['scanner UA: masscan', 'masscan'],
      ['scanner UA: nuclei', 'nuclei'],
      ['scanner UA: shodan', 'shodan'],
    ];

    for (const [label, needle] of required) {
      expect(all.includes(needle), `missing local coverage: ${label} (${needle})`).toBe(true);
    }
  });
});
